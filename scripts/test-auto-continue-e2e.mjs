// 自动继续端到端测试：在假家目录里起一个隔离的 helper 实例（真 HTTP），
// 把 /auto-continue、/ac-state、/ac-log、/ac-stuck 四个接口的行为跑一遍；
// 再对真实日志跑一遍 findStuckTasks 的等价逻辑，验证「失败后恢复的会话不再待救」。
//
// 隔离方式：ZCODE_DATA_BASE_DIR 指向 /var/tmp 下的临时目录，startHelper 的 dataRoot
// 参数也传这个目录——不碰真实 ~/.zcode。/ac-continue 的类型检查在 spawn 之前，所以
// 「缺参数被拒」「权限模式不支持」这类分支不会真的起无头进程。
//
// 用法：node scripts/test-auto-continue-e2e.mjs
// 退出码 0 = 全过。

import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';

const ROOT = '/var/tmp/zcp-ac-e2e';
const DATA_BASE = join(ROOT, 'home');
const DATA_ROOT = join(DATA_BASE, '.zcode');

let failed = 0;
let passed = 0;
const assert = (cond, msg) => {
  if (cond) { passed++; console.log('ok: ' + msg); }
  else { failed++; console.error('FAIL: ' + msg); }
};

// 找一个空闲端口，避免和应用里正在跑的 helper 撞
const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const req = (base, token, path, { method = 'GET', body } = {}) => fetch(base + path, {
  method,
  headers: { 'Content-Type': 'application/json', 'X-ZCodePro-Token': token },
  body: body ? JSON.stringify(body) : undefined,
}).then((r) => r.json());

async function main() {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(DATA_ROOT, { recursive: true });
  writeFileSync(join(DATA_ROOT, 'zcodepro.json'), JSON.stringify({ enabled: true }));
  // startHelper 会读 v2/setting.json，缺了也不影响本测试涉及的接口

  const port = await freePort();
  const token = 'test-token-' + Date.now();
  process.env.ZCODE_DATA_BASE_DIR = DATA_BASE;

  const helper = await import('../src/host/helper.mjs');
  const server = await helper.startHelper({
    port,
    token,
    dataRoot: DATA_ROOT,
    state: {},
    listenTries: 2,
    // 三个覆盖项都指向假目录：避免启动补写落到真实 ~/.zcode
    visionFile: join(DATA_ROOT, 'vision.json'),
    translateFile: join(DATA_ROOT, 'translate.json'),
  });
  const base = `http://127.0.0.1:${port}`;

  try {
    // ========== 1. 鉴权 ==========
    const noToken = await fetch(base + '/auto-continue').then((r) => r.json());
    assert(noToken.ok === false, '不带 token 的请求被拒');

    // ========== 2. /auto-continue GET：空配置 + 节奏表 ==========
    let r = await req(base, token, '/auto-continue');
    assert(r.ok === true, 'GET /auto-continue 成功');
    assert(r.rhythms && r.rhythms.standard.startSec === 120 && r.rhythms.standard.factor === 1.5,
      'GET 返回三档节奏表的数字');

    // ========== 3. 写入新结构 ==========
    r = await req(base, token, '/auto-continue', {
      method: 'POST',
      body: { config: { enabled: true, rhythm: 'custom', custom: { startSec: 90, factor: 2 }, maxConsecutive: 4, stuckAfterMin: 45, inPageSettleMs: 1500 } },
    });
    assert(r.ok === true, 'POST 新结构配置成功');
    const onDisk = JSON.parse(readFileSync(join(DATA_ROOT, 'auto-continue.json'), 'utf8'));
    assert(onDisk.rhythm === 'custom' && onDisk.custom.startSec === 90 && onDisk.custom.factor === 2,
      '新结构落盘（rhythm/custom）');
    assert(onDisk.maxConsecutive === 4 && onDisk.stuckAfterMin === 45, '次数与无响应阈值落盘');
    assert(onDisk.inPageSettleMs === 1500, '窗口内发送前等输入框稳定的最短时间落盘');
    r = await req(base, token, '/auto-continue');
    assert(r.config && r.config.inPageSettleMs === 1500, 'GET 把配置文件里的 inPageSettleMs 原样返回');
    assert(!('maxRetries' in onDisk) && !('continueDelaySec' in onDisk), '旧键不会被写回');

    // ========== 4. 非法值收窄 ==========
    r = await req(base, token, '/auto-continue', {
      method: 'POST',
      body: { config: { rhythm: 'bogus', maxConsecutive: 999, custom: { startSec: -10, factor: 99 }, inPageSettleMs: 999999 } },
    });
    const afterClamp = JSON.parse(readFileSync(join(DATA_ROOT, 'auto-continue.json'), 'utf8'));
    assert(afterClamp.rhythm === 'custom', '非法节奏名被丢弃，保留原值');
    assert(afterClamp.maxConsecutive === 20, '次数上限收到 20');
    assert(afterClamp.custom.startSec === 0 && afterClamp.custom.factor === 10, '自定义数字收到边界');
    assert(afterClamp.stuckAfterMin === 45, '未提交的键保持原值');
    assert(afterClamp.inPageSettleMs === 30000, '等待时间上限收到 30 秒');
    // 设置页保存时不带 inPageSettleMs（这个值只在配置文件里改）：文件里已有的值不被冲掉
    r = await req(base, token, '/auto-continue', { method: 'POST', body: { config: { enabled: true } } });
    const afterSave = JSON.parse(readFileSync(join(DATA_ROOT, 'auto-continue.json'), 'utf8'));
    assert(afterSave.inPageSettleMs === 30000, '设置页保存不带这个键：配置文件里的值保持不变');

    // ========== 5. 旧配置迁移（含只有死键的形态） ==========
    const legFile = join(DATA_ROOT, 'auto-continue.json');
    writeFileSync(legFile, JSON.stringify({
      enabled: true,
      maxRetries: 8,
      cooldownBaseSec: 10,
      permanentPatterns: ['billing', '自定义词'],
    }, null, 2));
    r = await req(base, token, '/auto-continue');
    assert(r.ok === true, '旧配置 GET 成功');
    assert(r.config.rhythm === 'custom', '旧配置迁移成自定义档');
    assert(r.config.custom.startSec === 120 && r.config.custom.factor === 1.3,
      '没写过等待参数时按老默认 120 秒 ×1.3（行为不变）');
    assert(r.config.maxConsecutive === 5, '老 maxRetries=8 不照搬，用新默认 5');
    const migrated = JSON.parse(readFileSync(legFile, 'utf8'));
    assert(migrated.rhythm === 'custom' && !('maxRetries' in migrated), '迁移结果已落盘、旧键已清');
    assert(existsSync(legFile + '.bak'), '迁移前留了 .bak');
    const bak = JSON.parse(readFileSync(legFile + '.bak', 'utf8'));
    assert(bak.maxRetries === 8 && Array.isArray(bak.permanentPatterns), '.bak 是迁移前的旧内容');

    // ========== 6. /ac-state：按会话计数、归零、每小时窗口 ==========
    const sidA = 'sess_testaaaa-1111-2222-3333-444444444444';
    const sidB = 'sess_testbbbb-1111-2222-3333-444444444444';
    r = await req(base, token, '/ac-state');
    assert(r.ok === true && Object.keys(r.sessions).length === 0 && r.stamps.length === 0, '初始状态为空');

    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'failure', failedAt: '2026-01-01T00:00:01Z' } });
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'failure', failedAt: '2026-01-01T00:00:02Z' } });
    r = await req(base, token, '/ac-state');
    assert(r.sessions[sidA].failures === 2, '同会话连续两次失败记到 2');
    assert(r.sessions[sidA].sentFor === '2026-01-01T00:00:02Z', 'sentFor 记最后一次失败时间');
    assert(r.stamps.length === 2, '全局时间戳记了两笔');

    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'truncation' } });
    r = await req(base, token, '/ac-state');
    assert(r.sessions[sidA].truncations === 1 && r.sessions[sidA].failures === 2, '截断续写单独计数');

    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'reset', sessionId: sidA } });
    r = await req(base, token, '/ac-state');
    assert(!r.sessions[sidA], '回合正常完成后该会话计数归零');
    assert(r.stamps.length === 3, '归零不动全局时间戳');

    // 两个会话互不影响
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidB, kind: 'failure' } });
    r = await req(base, token, '/ac-state');
    assert(!r.sessions[sidA] && r.sessions[sidB].failures === 1, '会话之间计数独立');

    // 非法 sessionId 被拒
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'reset', sessionId: '../etc/passwd' } });
    assert(r.ok === false && r.code === 'ac-state-invalid', '非法 sessionId 被拒');

    // 未知 op 被拒
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'nope', sessionId: sidB } });
    assert(r.ok === false, '未知 op 被拒');

    // ========== 6b. /ac-state：点过“知道了”的失败记下来，重载后不再弹 ==========
    r = await req(base, token, '/ac-state');
    assert(Array.isArray(r.acked) && r.acked.length === 0, '初始没有已确认的失败');
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'ack', sessionId: sidA, failedAt: '2026-01-01T00:00:01Z' } });
    r = await req(base, token, '/ac-state');
    assert(r.acked.length === 1 && r.acked[0] === sidA + ':2026-01-01T00:00:01Z',
      '确认一条失败：记成 sessionId:failedAt（实际 ' + JSON.stringify(r.acked) + '）');
    // 同一条确认两次只留一条
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'ack', sessionId: sidA, failedAt: '2026-01-01T00:00:01Z' } });
    r = await req(base, token, '/ac-state');
    assert(r.acked.length === 1, '重复确认同一条失败只记一条（实际 ' + r.acked.length + ' 条）');
    // 不同失败时间各记一条：新的失败照样会弹
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'ack', sessionId: sidA, failedAt: '2026-01-01T00:00:02Z' } });
    r = await req(base, token, '/ac-state');
    assert(r.acked.length === 2, '同一个会话不同失败时间各记一条');
    // 空 failedAt 被拒：分不清是哪一次失败，记了会把这个会话之后的新失败也挡掉
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'ack', sessionId: sidA } });
    assert(r.ok === false && r.code === 'ac-state-invalid', '确认时不带 failedAt 被拒');
    // 写进文件后重启 helper 还读得到（注入层每次启动从 GET 读回来）
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'ack', sessionId: sidB, failedAt: '2026-01-01T00:00:03Z' } });
    const stateRaw = JSON.parse(readFileSync(join(DATA_ROOT, 'auto-continue-state.json'), 'utf8'));
    assert(Array.isArray(stateRaw.acked) && stateRaw.acked.length === 3, '确认记录落在状态文件的 acked 里（实际 ' + JSON.stringify(stateRaw.acked) + '）');

    // ========== 7. /ac-log：追加、滚动、清空 ==========
    r = await req(base, token, '/ac-log');
    assert(r.ok === true && r.entries.length === 0, '记录初始为空');

    for (let i = 0; i < 3; i += 1) {
      await req(base, token, '/ac-log', {
        method: 'POST',
        body: { entry: { at: `2026-01-01T00:00:0${i}Z`, sessionId: sidA, kind: 'failure', path: 'headless', result: `第 ${i} 条` } },
      });
    }
    r = await req(base, token, '/ac-log');
    assert(r.entries.length === 3, '三条记录都写进去了');
    assert(r.entries[0].result === '第 2 条', 'GET 返回最新的在前');
    assert(r.total === 3 && r.offset === 0 && r.limit === 10, 'GET 带上总数与分页参数（实际 ' + JSON.stringify({ total: r.total, offset: r.offset, limit: r.limit }) + '）');

    // 分页：offset 从最新一条往后数，limit 控制一页条数
    r = await req(base, token, '/ac-log?offset=1&limit=1');
    assert(r.ok === true && r.entries.length === 1 && r.entries[0].result === '第 1 条', '第二页从这个偏移往后取一条（实际 ' + JSON.stringify(r.entries.map((e) => e.result)) + '）');
    assert(r.total === 3 && r.offset === 1 && r.limit === 1, '分页应答带回实际用的 offset 与 limit');
    r = await req(base, token, '/ac-log?offset=99&limit=10');
    assert(r.ok === true && r.entries.length === 0 && r.total === 3, '偏移超出范围：条目为空，总数照给');
    r = await req(base, token, '/ac-log?offset=abc&limit=-5');
    assert(r.ok === true && r.offset === 0 && r.limit === 10 && r.entries.length === 3, '非法分页参数回落到默认值');

    // 滚动上限 200
    const logFile = join(DATA_ROOT, 'auto-continue-log.json');
    const big = Array.from({ length: 260 }, (_, i) => ({ at: 'x', sessionId: 's', kind: 'failure', path: 'headless', result: `r${i}` }));
    writeFileSync(logFile, JSON.stringify(big));
    await req(base, token, '/ac-log', { method: 'POST', body: { entry: { result: 'newest' } } });
    const trimmed = JSON.parse(readFileSync(logFile, 'utf8'));
    assert(trimmed.length === 200, '记录滚动保留最后 200 条');
    assert(trimmed[trimmed.length - 1].result === 'newest', '最新一条在末尾');
    r = await req(base, token, '/ac-log?offset=190&limit=10');
    assert(r.total === 200 && r.entries.length === 10, '满 200 条时能翻到最后一页（实际 ' + JSON.stringify({ total: r.total, got: r.entries.length }) + '）');
    assert(r.entries[9].result === 'r61', '最后一页的末尾是保留下来的最早一条（260 条加 1 条再截最后 200 条，从 r61 起；实际 ' + JSON.stringify(r.entries[9].result) + '）');

    r = await req(base, token, '/ac-log', { method: 'DELETE' });
    assert(r.ok === true, '清空记录成功');
    r = await req(base, token, '/ac-log');
    assert(r.entries.length === 0, '清空后没有记录');

    // 非法 entry
    r = await req(base, token, '/ac-log', { method: 'POST', body: {} });
    assert(r.ok === false && r.code === 'ac-log-invalid', '缺 entry 被拒');

    // ========== 8. /ac-continue：参数校验（都在 spawn 之前，不会真起进程） ==========
    r = await req(base, token, '/ac-continue', { method: 'POST', body: { sessionId: 'bad id', text: '继续' } });
    assert(r.ok === false && r.code === 'ac-continue-invalid', '非法 sessionId 被拒');
    r = await req(base, token, '/ac-continue', { method: 'POST', body: { sessionId: sidA, text: '   ' } });
    assert(r.ok === false && r.code === 'ac-continue-invalid', '空提示词被拒');

    // ========== 9. /ac-stuck：结构完整 ==========
    r = await req(base, token, '/ac-stuck');
    assert(r.ok === true, '/ac-stuck 可用');
    // started：每个会话最近一次 turn.started 的时间，注入层核对“继续发出后跑没跑回合”要用
    assert(Array.isArray(r.tasks) && Array.isArray(r.failed) && Array.isArray(r.completed) && Array.isArray(r.started),
      '/ac-stuck 返回 tasks / failed / completed / started 四个数组');

    // ========== 10. 真实日志上的待救清单（回归：恢复过的会话不该待救） ==========
    // 把昨天和今天的真实日志复制进假 data root 的 cli/log 下，看 findStuckTasks 的输出；
    // 重点验证：已经 turn.completed 过的会话不出现在 failed 里
    const realLogDir = join(process.env.HOME || '', '.zcode', 'cli', 'log');
    const fakeLogDir = join(DATA_ROOT, 'cli', 'log');
    mkdirSync(fakeLogDir, { recursive: true });
    let copied = 0;
    for (const f of ['zcode-2026-12-04.jsonl', 'zcode-2026-12-05.jsonl']) {
      const src = join(realLogDir, f);
      if (!existsSync(src)) continue;
      const lines = readFileSync(src, 'utf8').split('\n');
      // 只留和自动继续相关的事件，控制体积（原文件几十 MB）
      const keep = lines.filter((l) => l
        && (l.includes('"event":"turn.failed"') || l.includes('"event":"turn.completed"')
          || l.includes('"event":"turn.started"') || l.includes('"event":"model.request.failed"')
          || l.includes('"event":"v4.stop') || l.includes('background_task.tracking.')
          || l.includes('"event":"subagent.')));
      writeFileSync(join(fakeLogDir, f), keep.join('\n') + '\n');
      copied += keep.length;
    }
    assert(copied > 0, '真实日志的自动继续事件已复制（' + copied + ' 条）');
    r = await req(base, token, '/ac-stuck');
    // 已知：2026-12-04T09:36:38 有一条 TURN_CANCELLED 且之后再无回合，会留在 failed 里；
    // 但 07:46、11:09 那些失败后已经 completed 的会话必须不在 failed 里
    const failedSids = new Set(r.failed.map((f) => f.sessionId));
    assert(!failedSids.has('sess_160fe258-a64d-4815-a5e5-32382a035711'),
      '失败后又跑完回合的会话不在待救里（sess_160fe258）');
    assert(!failedSids.has('sess_66a57f45-0174-4236-9ab2-69bd77fd48ff'),
      '失败后又跑完回合的会话不在待救里（sess_66a57f45）');
    assert(!failedSids.has('session_1a862e2711d49974ce8295356db1efc4'),
      '失败后 85 毫秒就重开的会话不在待救里（session_1a862e）');
    // completed 只统计 12 小时内跑完回合的会话，具体有哪些随时间变化，
    // 所以只验证结构与字段，不绑死某个会话（绑死会让测试过几天自己失效）
    assert(Array.isArray(r.completed), 'completed 是数组');
    const badCompleted = r.completed.filter((c) => typeof c.sessionId !== 'string' || !c.completedAt);
    assert(badCompleted.length === 0, 'completed 条目都带 sessionId 与 completedAt（异常 ' + badCompleted.length + ' 条）');
    // 每个 failed 条目都要带 quietSec，注入层靠它判断安静够不够久
    const bad = r.failed.filter((f) => typeof f.quietSec !== 'number' || typeof f.ageSec !== 'number');
    assert(bad.length === 0, 'failed 条目都带 ageSec 与 quietSec（缺 ' + bad.length + ' 条）');

    // ========== 11. 失败清单不按时间筛（2026-12-06 去掉了 12 小时限制） ==========
    // 在当天那份日志里造两个会话：一个 13 小时前失败、之后没有再跑回合（以前超过 12 小时
    // 不进清单，隔夜重启后就没人管）；一个的失败时间比现在还晚（时钟回拨才会出现），仍然不算。
    // 文件名按本地日期算，和 findStuckTasks 找日志的规则一致
    const day = new Date();
    const todayName = `zcode-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}.jsonl`;
    const ago = (ms) => new Date(Date.now() - ms).toISOString();
    const oldSid = 'sess_e2e_failed_13h_ago';
    const futSid = 'sess_e2e_failed_in_future';
    appendFileSync(join(fakeLogDir, todayName), [
      JSON.stringify({ timestamp: ago(13 * 3600e3 + 60e3), sessionId: oldSid, event: 'model.request.failed', context: { statusMessage: '模型繁忙，请稍后重试或切换模型。' } }),
      JSON.stringify({ timestamp: ago(13 * 3600e3), sessionId: oldSid, event: 'turn.failed' }),
      JSON.stringify({ timestamp: ago(-3600e3), sessionId: futSid, event: 'turn.failed' }),
    ].join('\n') + '\n');
    r = await req(base, token, '/ac-stuck');
    const oldF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === oldSid) : null;
    assert(oldF && oldF.ageSec >= 12 * 3600 && String(oldF.message).includes('模型繁忙') && typeof oldF.quietSec === 'number',
      '13 小时前失败的会话在失败清单里，带失败原因和安静时间（实际 ' + JSON.stringify(oldF ? { ageSec: oldF.ageSec, message: oldF.message, quietSec: oldF.quietSec } : null) + '）');
    assert(Array.isArray(r.failed) && !r.failed.some((f) => f.sessionId === futSid), '失败时间比现在还晚的会话不进失败清单');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try { helper.dispose?.(); } catch { /* 已停止 */ }
  }

  console.log('');
  console.log(`通过 ${passed}，失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('测试脚本异常：', err && err.stack || err);
  process.exit(1);
});
