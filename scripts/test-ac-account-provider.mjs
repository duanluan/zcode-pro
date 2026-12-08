// 自动继续与「账号型 / 登录态供应商」的测试（宿主的 /ac-state、/ac-continue）。
//
// 覆盖 2026-12-05 修的行为：
// 1) Start Plan 会话不做无头继续。无头进程解析不到 Start Plan（zcode-builtin.json 只认
//    个人套餐，Start Plan 只存在于桌面的登录态里），发出去也是一个回合都不跑
//    （sess_819916f3 实测：进程启动、恢复会话、退出，全程没有回合事件）。宿主明确拒绝
//    （ac-provider-unsupported）并带上 inPage: true，注入层据此改在会话窗口里发“继续”；
//    不启动进程、不写供应商配置、不改会话的模型选择（上一版往配置里写镜像供应商、
//    临时改会话的模型选择，把会话改坏了）。拒绝的原因里不再让用户装补丁（不改 ZCode 本体）。
// 2) Start Plan 在 /ac-state 里同时判为不限次数和“只能在窗口里继续”（unlimited / inPage
//    两张清单）；普通的自定义供应商都不在此列。
// 3) /ac-stuck 带上每个会话最近一次 turn.started 的时间（started）：注入层核对
//    “继续发出后会话到底跑没跑回合”要用它。失败清单里每个会话带 inPage 标志（会话第一次
//    失败时状态文件里还没有它，/ac-state 的清单里查不到）。
//
// 隔离方式：ZCODE_DATA_BASE_DIR 指向 /var/tmp 下的临时目录，helper 的 dataRoot 参数
// 指向同一处——不碰真实 ~/.zcode。ZCODEPRO_ZCODE_CLI 指向一个假的 zcode.cjs：真被
// 启动时它会往 spawned.log 追加一行，据此判断 /ac-continue 有没有启动进程，
// 不依赖本机装没装 ZCode。
//
// 用法：node scripts/test-ac-account-provider.mjs
// 退出码 0 = 全过。

import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';

const ROOT = '/var/tmp/zcp-ac-account';
const DATA_BASE = join(ROOT, 'home');
const DATA_ROOT = join(DATA_BASE, '.zcode');
const FAKE_CLI_DIR = join(ROOT, 'fake-cli');
const FAKE_CLI = join(FAKE_CLI_DIR, 'zcode.cjs');
const SPAWNED_LOG = join(FAKE_CLI_DIR, 'spawned.log');

let failed = 0;
let passed = 0;
const assert = (cond, msg) => {
  if (cond) { passed++; console.log('ok: ' + msg); }
  else { failed++; console.error('FAIL: ' + msg); }
};

const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const reqRaw = (base, token, path, { method = 'GET', body } = {}) => fetch(base + path, {
  method,
  headers: { 'Content-Type': 'application/json', 'X-ZCodePro-Token': token },
  body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, json: await r.json() }));
const req = async (...args) => (await reqRaw(...args)).json;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 目录下所有文件（含子目录）的相对路径
function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p.slice(dir.length + 1));
  }
  return out.sort();
}
// 等假 CLI 写出启动记录（进程是脱离父进程启动的，写入有先后）
async function waitForSpawnedLines(n, timeoutMs = 6000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const lines = existsSync(SPAWNED_LOG) ? readFileSync(SPAWNED_LOG, 'utf8').split('\n').filter(Boolean) : [];
    if (lines.length >= n) return lines;
    if (Date.now() > until) return lines;
    await sleep(100);
  }
}

// 个人供应商配置：一条普通的自定义供应商（填 API key 的那种，和用户库里的 BigModelMax 同类）
function writePersonalConfig() {
  const cfg = {
    provider: {
      '95e62afc-0000-4000-8000-000000000001': {
        name: 'BigModelMax-Test',
        kind: 'anthropic',
        options: { apiKey: 'test-api-key', baseURL: 'https://example.invalid/api' },
        enabled: true,
        source: 'custom',
        models: { 'glm-5.4': {} },
      },
    },
  };
  const text = JSON.stringify(cfg, null, 2);
  writeFileSync(join(DATA_ROOT, 'v2', 'config.json'), text);
  return text;
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(join(DATA_ROOT, 'v2'), { recursive: true });
  mkdirSync(FAKE_CLI_DIR, { recursive: true });
  writeFileSync(join(DATA_ROOT, 'zcodepro.json'), JSON.stringify({ enabled: true }));
  const configBefore = writePersonalConfig();
  // 假的 zcode.cjs：被启动就把参数记一行（真实的无头继续到这里会恢复会话、跑一个回合）
  writeFileSync(FAKE_CLI, "require('node:fs').appendFileSync(__dirname + '/spawned.log', process.argv.slice(2).join(' ') + '\\n');\n");

  // 会话库：四种会话
  const SP_ACCOUNT = 'sess_test_sp_account_0001';
  const SP_BUILTIN = 'sess_test_sp_builtin_0001';
  const CUSTOM = 'sess_test_custom_000000001';
  const CUSTOM2 = 'sess_test_custom_000000002';
  const PLAIN = 'sess_test_plain_000000001';
  const rows = [
    [SP_ACCOUNT, 'runtime/model_selection', { modelSelection: { providerId: 'account:bigmodel-start-plan', modelId: 'GLM-5.4' } }],
    [SP_ACCOUNT, 'runtime/execution_state', { mode: 'yolo' }],
    [SP_BUILTIN, 'runtime/model_selection', { modelSelection: { providerId: 'builtin:bigmodel-start-plan', modelId: 'GLM-5.4' } }],
    [SP_BUILTIN, 'runtime/execution_state', { mode: 'build' }],
    [CUSTOM, 'runtime/model_selection', { modelSelection: { providerId: '95e62afc-0000-4000-8000-000000000001', modelId: 'glm-5.4' } }],
    [CUSTOM, 'runtime/execution_state', { mode: 'yolo' }],
    // 普通供应商、失败后一直没恢复的会话：/ac-stuck 的失败清单里 inPage 应为 false
    [CUSTOM2, 'runtime/model_selection', { modelSelection: { providerId: '95e62afc-0000-4000-8000-000000000001', modelId: 'glm-5.4' } }],
    // 没有模型选择记录的老会话：照常继续
    [PLAIN, 'runtime/execution_state', { mode: 'edit' }],
  ];
  const dbDir = join(DATA_ROOT, 'cli', 'db');
  mkdirSync(dbDir, { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dbDir, 'db.sqlite'));
  db.exec(`create table session_entry (
    id integer primary key autoincrement,
    session_id text, type text, data text, time_created integer
  )`);
  const ins = db.prepare('insert into session_entry (session_id, type, data, time_created) values (?,?,?,?)');
  rows.forEach(([sid, type, data], i) => ins.run(sid, type, JSON.stringify(data), Date.now() + i));
  db.close();
  const readSelections = () => {
    const d = new DatabaseSync(join(dbDir, 'db.sqlite'), { readOnly: true });
    try {
      return d.prepare("select session_id, type, data from session_entry order by id").all();
    } finally { d.close(); }
  };
  const rowsBefore = JSON.stringify(readSelections());

  const port = await freePort();
  const token = 'test-token-' + Date.now();
  process.env.ZCODE_DATA_BASE_DIR = DATA_BASE;
  process.env.ZCODEPRO_ZCODE_CLI = FAKE_CLI;

  const helper = await import('../src/host/helper.mjs');
  const server = await helper.startHelper({
    port,
    token,
    dataRoot: DATA_ROOT,
    state: {},
    listenTries: 2,
    rolloutDir: join(ROOT, 'rollout'),
    visionFile: join(ROOT, 'vision.json'),
    translateFile: join(ROOT, 'translate.json'),
    agentsFile: join(ROOT, 'agents.json'),
  });
  const base = `http://127.0.0.1:${port}`;
  await sleep(120);

  try {
    // —— 1. /ac-state 的 unlimited 判定 ——
    // 先各记一次失败，让会话出现在 sessions 里
    for (const sid of [SP_ACCOUNT, SP_BUILTIN, CUSTOM, PLAIN]) {
      await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sid, kind: 'failure', failedAt: '2026-12-05T08:00:00.000Z' } });
    }
    const st = await req(base, token, '/ac-state');
    assert(Array.isArray(st.unlimited), 'GET /ac-state 返回 unlimited 数组（实际 ' + typeof st.unlimited + '）');
    assert(st.unlimited.includes(SP_ACCOUNT) && st.unlimited.includes(SP_BUILTIN),
      'account: 和 builtin: 两种前缀的 Start Plan 会话都判为不限次数（unlimited=' + JSON.stringify(st.unlimited) + '）');
    assert(!st.unlimited.includes(CUSTOM) && !st.unlimited.includes(PLAIN), '普通的自定义供应商、没有模型记录的会话不在不限次数清单里');
    assert(Array.isArray(st.inPage), 'GET /ac-state 返回 inPage 数组（实际 ' + typeof st.inPage + '）');
    assert(st.inPage.includes(SP_ACCOUNT) && st.inPage.includes(SP_BUILTIN),
      'account: 和 builtin: 两种前缀的 Start Plan 会话都判为只能在窗口里继续（inPage=' + JSON.stringify(st.inPage) + '）');
    assert(!st.inPage.includes(CUSTOM) && !st.inPage.includes(PLAIN), '普通的自定义供应商、没有模型记录的会话不在 inPage 清单里');

    // —— 2. Start Plan 会话：明确拒绝，不启动进程 ——
    for (const sid of [SP_ACCOUNT, SP_BUILTIN]) {
      for (let i = 0; i < 2; i += 1) { // 发两次：每次都是同样的明确拒绝
        const r = await reqRaw(base, token, '/ac-continue', { method: 'POST', body: { sessionId: sid, text: '继续' } });
        assert(r.status === 400 && r.json.ok === false && r.json.code === 'ac-provider-unsupported',
          sid + '：/ac-continue 回 400 + ac-provider-unsupported（实际 ' + r.status + ' ' + r.json.code + '）');
        const err = String(r.json.error || '');
        assert(r.json.inPage === true, sid + '：拒绝应答带 inPage: true（注入层据此改在会话窗口里发）');
        assert(err.includes('Start Plan') && err.includes('会话的窗口'), sid + '：原因里说明是 Start Plan 会话、只能在它的会话窗口里发（实际 ' + err.slice(0, 40) + '…）');
        assert(!/sudo|patch-start-plan-retry|补丁/.test(err), sid + '：原因里不再让用户装补丁（不改 ZCode 本体）');
      }
    }
    await sleep(600);
    assert(!existsSync(SPAWNED_LOG), 'Start Plan 会话被拒绝时没有启动无头进程（假 CLI 没有启动记录）');

    // —— 3. 没有留下任何改动：供应商配置、会话库都和测试开始时一样 ——
    const configAfter = readFileSync(join(DATA_ROOT, 'v2', 'config.json'), 'utf8');
    assert(configAfter === configBefore, 'v2/config.json 逐字未变（不写镜像供应商）');
    assert(!/ac-mirror:/.test(configAfter) && !existsSync(join(DATA_ROOT, 'v2', 'provider_config.json')), '没有镜像供应商，也没有新生成 provider_config.json');
    assert(JSON.stringify(readSelections()) === rowsBefore, '会话库里的模型选择、权限模式记录逐字未变');
    const files = listFiles(DATA_ROOT);
    assert(!files.some((f) => /\.bak|mirror/.test(f)), '数据根目录下没有留下备份或镜像文件（实际 ' + JSON.stringify(files) + '）');

    // —— 4. 对照：普通供应商的会话照常启动无头继续 ——
    let r = await req(base, token, '/ac-continue', { method: 'POST', body: { sessionId: CUSTOM, text: '继续' } });
    assert(r.ok === true && r.started === true, '自定义供应商的会话：照常启动继续（实际 ' + JSON.stringify(r) + '）');
    r = await req(base, token, '/ac-continue', { method: 'POST', body: { sessionId: PLAIN, text: '继续' } });
    assert(r.ok === true && r.started === true, '没有模型记录的会话：照常启动继续（实际 ' + JSON.stringify(r) + '）');
    const lines = await waitForSpawnedLines(2);
    assert(lines.length === 2, '两次继续各启动了一个无头进程（假 CLI 记录 ' + lines.length + ' 行：' + JSON.stringify(lines) + '）');
    assert(lines.some((l) => l.includes('--resume ' + CUSTOM + ' -p 继续 --surface terminal --mode yolo')), '自定义供应商会话的启动参数：恢复会话、带提示词、沿用会话的权限模式 yolo');
    assert(lines.some((l) => l.includes('--resume ' + PLAIN + ' -p 继续 --surface terminal --mode edit')), '没有模型记录的会话的启动参数：沿用权限模式 edit');
    assert(lines.every((l) => !l.includes(SP_ACCOUNT) && !l.includes(SP_BUILTIN)), '启动记录里没有 Start Plan 会话');

    // —— 5. /ac-stuck 带上每个会话最近一次 turn.started 的时间，失败清单带 inPage 标志 ——
    // 注入层靠它区分“继续发出后会话跑了回合（还在跑）”和“一个回合都没跑”：
    // 2026-12-04 的日志里无头继续发出后 3 秒就有 turn.started，回合跑了 7 分多钟才完成，
    // 只看完成记录会把它误判成没跑起来。这里造一份当天的日志核对
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const logName = `zcode-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.jsonl`;
    mkdirSync(join(DATA_ROOT, 'cli', 'log'), { recursive: true });
    const T0 = Date.now() - 600_000;
    const STALE = 'sess_test_stale_0000000001';
    const FRESH = 'sess_test_fresh_0000000001';
    const line = (ms, sessionId, event, extra) => JSON.stringify({ timestamp: new Date(ms).toISOString(), sessionId, event, ...extra });
    writeFileSync(join(DATA_ROOT, 'cli', 'log', logName), [
      line(T0, CUSTOM, 'turn.started', { turnId: 'turn_1' }),
      line(T0 + 1000, CUSTOM, 'model.request.failed', { context: { statusMessage: '上游超时' } }),
      line(T0 + 2000, CUSTOM, 'turn.failed', { turnId: 'turn_1' }),
      line(T0 + 60_000, CUSTOM, 'turn.started', { turnId: 'turn_2' }),
      line(T0 + 120_000, CUSTOM, 'turn.completed', { turnId: 'turn_2' }),
      line(T0 + 5000, PLAIN, 'turn.started', { turnId: 'turn_3' }), // 起了回合一直没结束
      // Start Plan 会话繁忙失败（2026-12-05 sess_819916f3 的形态）；普通供应商会话失败后没恢复
      line(T0 + 30_000, SP_ACCOUNT, 'model.request.failed', { context: { statusCode: 429, statusMessage: '模型繁忙，请稍后重试或切换模型。' } }),
      line(T0 + 31_000, SP_ACCOUNT, 'turn.failed', { turnId: 'turn_sp' }),
      line(T0 + 40_000, CUSTOM2, 'model.request.failed', { context: { statusCode: 402, statusMessage: 'the organization is out of credit, add more to continue' } }),
      line(T0 + 41_000, CUSTOM2, 'turn.failed', { turnId: 'turn_c2' }),
      // 失败条目只认本次回合内的请求失败。STALE 早先有一次 402，之后回合跑完，再一次没有
      // 请求失败的 turn.failed 不该带着旧的状态码和报错；FRESH 是回合开始后才请求失败
      line(T0 + 70_000, STALE, 'model.request.failed', { turnId: 'turn_s1', context: { statusCode: 402, statusMessage: 'the organization is out of credit' } }),
      line(T0 + 71_000, STALE, 'turn.failed', { turnId: 'turn_s1' }),
      line(T0 + 72_000, STALE, 'turn.started', { turnId: 'turn_s2' }),
      line(T0 + 73_000, STALE, 'turn.completed', { turnId: 'turn_s2' }),
      line(T0 + 74_000, STALE, 'turn.started', { turnId: 'turn_s3' }),
      line(T0 + 75_000, STALE, 'turn.failed', { turnId: 'turn_s3' }), // 这次前面没有请求失败
      line(T0 + 80_000, FRESH, 'turn.started', { turnId: 'turn_f1' }),
      line(T0 + 81_000, FRESH, 'model.request.failed', { turnId: 'turn_f1', context: { statusCode: 401, statusMessage: 'Incorrect API key' } }),
      line(T0 + 82_000, FRESH, 'turn.failed', { turnId: 'turn_f1' }),
    ].join('\n') + '\n');
    const stuck = await req(base, token, '/ac-stuck');
    const startedMap = new Map((Array.isArray(stuck.started) ? stuck.started : []).map((s) => [s.sessionId, s.startedAt]));
    assert(Array.isArray(stuck.started), '/ac-stuck 返回 started 数组（实际 ' + typeof stuck.started + '）');
    assert(Date.parse(startedMap.get(CUSTOM)) === T0 + 60_000, 'started 取会话最近一次 turn.started 的时间（实际 ' + startedMap.get(CUSTOM) + '）');
    assert(Date.parse(startedMap.get(PLAIN)) === T0 + 5000, '回合还没结束的会话也记下 turn.started 的时间');
    assert(!startedMap.has(SP_ACCOUNT) && !startedMap.has(SP_BUILTIN), '没起过回合的会话不在 started 里');
    assert(stuck.started.every((s) => typeof s.sessionId === 'string' && typeof s.startedAt === 'string'), 'started 条目都带 sessionId 与 startedAt');
    // 对照：同一份日志里原有的判定不变
    assert(!stuck.failed.some((f) => f.sessionId === CUSTOM), '失败后又跑完回合的会话不在 failed 里');
    assert(stuck.completed.some((c) => c.sessionId === CUSTOM && Date.parse(c.completedAt) === T0 + 120_000), 'completed 里有跑完的时间');
    assert(stuck.tasks.some((t) => t.kind === 'turn' && t.sessionId === PLAIN), '起了回合一直没结束的会话出现在悬空清单里');
    // 失败清单里每个会话带 inPage 标志（按会话当前选的供应商判定）：注入层在会话第一次
    // 失败时状态文件里还没有它，/ac-state 的清单里查不到，只能从这里拿
    const spFail = (stuck.failed || []).find((f) => f.sessionId === SP_ACCOUNT);
    assert(spFail && spFail.inPage === true && spFail.message === '模型繁忙，请稍后重试或切换模型。',
      'Start Plan 会话的失败条目带 inPage: true（实际 ' + JSON.stringify(spFail ? [spFail.inPage, spFail.message] : null) + '）');
    const customFail = (stuck.failed || []).find((f) => f.sessionId === CUSTOM2);
    assert(customFail && customFail.inPage === false, '普通供应商会话的失败条目 inPage 为 false（实际 ' + JSON.stringify(customFail ? customFail.inPage : null) + '）');
    // 失败条目带请求失败的 HTTP 状态码：供应商换一种说法的欠费/认证失败（“out of credit”
    // 不含任何关键词），注入层靠状态码 401/402/403 判成永久错误，不再白跑一次继续
    assert(customFail && customFail.statusCode === 402, '失败条目带上请求失败的状态码（实际 ' + JSON.stringify(customFail ? customFail.statusCode : null) + '）');
    assert(spFail && spFail.statusCode === 429, '429 也原样带出（注入层按“稍后再试”处理）');
    const staleFail = (stuck.failed || []).find((f) => f.sessionId === STALE);
    assert(staleFail && staleFail.statusCode === 0 && staleFail.message === '',
      '回合开始时清掉上一次请求失败：后来一次没有请求失败的 turn.failed 不带旧的状态码和报错（实际 ' + JSON.stringify(staleFail ? [staleFail.statusCode, staleFail.message] : null) + '）');
    const freshFail = (stuck.failed || []).find((f) => f.sessionId === FRESH);
    assert(freshFail && freshFail.statusCode === 401 && freshFail.message === 'Incorrect API key',
      '本次回合内的请求失败照常带出状态码和报错（实际 ' + JSON.stringify(freshFail ? [freshFail.statusCode, freshFail.message] : null) + '）');
  } finally {
    try { await new Promise((resolve) => server.close(resolve)); } catch { /* 已停止 */ }
    try { helper.dispose?.(); } catch { /* 已停止 */ }
  }

  console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('测试异常:', e && e.stack ? e.stack : e);
  process.exit(1);
});
