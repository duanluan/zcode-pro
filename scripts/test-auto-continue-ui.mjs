#!/usr/bin/env node
// 自动继续的界面级场景测试：虚拟屏 + 真实第二实例 + 真键鼠 + 桩掉 /ac-continue。
//
// 与 scripts/test-auto-continue-e2e.mjs 的分工：
//   - e2e 脚本测宿主的 HTTP 接口与日志扫描（无界面）
//   - 本脚本测注入层的界面行为：设置页控件、记录列表、无响应卡片、上限弹卡、
//     Start Plan 会话在窗口里继续（往输入框写入、点发送；会话不在窗口里时自动切过去发、
//     发完切回来，或者弹卡片、卡片上点“继续”切过去再发）
//
// 关键设计：
//   1. 只桩 /ac-continue 一个端点（页面里替换 fetch），其余全走真实代码路径：
//      不桩的话每个场景都会真的起一个无头模型进程，既慢又会在会话工作目录里干活。
//      这是 2026-12-05 那次的教训：伪造失败后自动继续真的驱动模型改了真实仓库。
//   2. 参数调到最快（起步 0 秒、倍数 1、上限 2、无响应 5 分钟）。整轮跑下来五六分钟，
//      大头是在等卡死看门狗（60 秒一轮）和“点了发送、90 秒内没有回合”的核对。
//   3. 显示号、端口、数据根都独立，跑完清理，不碰正在用的实例。
//   4. Start Plan 场景里点发送按钮一律拦在 window 的捕获阶段，界面收不到这次点击：
//      测试实例的会话是从真实数据根拷来的，真发出去等于让模型在真实目录里接着干活。
//      拦截管不管用，动手前先拿一个无害的按钮（选模型的那个）核对一次。
//      装了 xev 的话另开一个窗口抢走输入焦点，顺便核对“窗口没有焦点时也能发”；没装就只测有焦点的。
//   5. Start Plan 场景用的两个会话要先各打开一次，再给它们写“当前选的模型是 Start Plan”的记录。
//      测试实例的供应商列表里没有 Start Plan，带着这条记录第一次打开的会话会显示“当前使用的
//      模型已不可用”，往输入框写入后发送按钮一直不启用（2026-12-06 实测），就测不到点发送这一步。
//      先打开过的会话再打开时仍然带着它原来选的模型，发送按钮照常启用。
//      “打开过”要等到会话加载完：侧栏选中项变化之后，模型按钮上的字先被清空（约 100 毫秒内），
//      过一会儿才出现这个会话的模型名。选中项一变就去读，读到的是上一个会话的模型名。
//      2026-12-06 第 5 次运行就是这样：第三个会话只打开了 126 毫秒，写完记录重新打开是
//      “模型已不可用”，8d、8c 和后面两张卡片跟着全失败。
//   6. 应用把每个会话输入框里没发出去的文字按会话保存在页面的 localStorage 里
//      （键名 zcode-v4-composer-drafts:v1:<工作区>），实例重启也不丢；本脚本每次运行只重置
//      数据根里的配置和日志，不清它。上一轮测试或探查留在输入框里的“继续”会让下一轮的
//      “输入框是空的”和横幅那一步失败（2026-12-06 第 5 次运行）。所以场景 8 开头把两个会话
//      输入框里的遗留文字清掉，并把清掉的是什么打印出来；收尾时也清一次。
//   7. 场景 8d 顺便核对配置项 inPageSettleMs（切过去之后、读写输入框之前至少等多久）在真实页面里
//      生效：关自动切换的同一次保存里把它写成 2500，量“点卡片上的继续”到“点发送”隔了多久，
//      应当不少于 2500 毫秒；量完改回 800。
//
// 用法：node scripts/test-auto-continue-ui.mjs
// 退出码 0 = 全过。截图与日志留在 $ROOT（默认 /var/tmp/zcp-ac-ui）。

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, openSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.env.AC_UI_ROOT || '/var/tmp/zcp-ac-ui';
const HOME = join(ROOT, 'home');
const DATA = join(HOME, '.zcode');
const DISPLAY = process.env.AC_UI_DISPLAY || ':97';
const CDP_PORT = process.env.AC_UI_CDP_PORT || '9557';
const HELPER_PORT = process.env.AC_UI_HELPER_PORT || '47957';
const REPO = new URL('..', import.meta.url).pathname;

let failed = 0;
let passed = 0;
const assert = (cond, msg) => {
  if (cond) { passed++; console.log('ok: ' + msg); }
  else { failed++; console.error('FAIL: ' + msg); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts });
const xdo = (...args) => run('xdotool', args, { env: { ...process.env, DISPLAY } });
// 访问 CDP 的 HTTP 接口带超时：虚拟屏卡死时浏览器主进程会跟着卡在 X 请求上，
// CDP 不再应答，不带超时的 fetch 会永远挂着
const cdpFetch = (url) => fetch(url, { signal: AbortSignal.timeout(10000) }).then((r) => r.json());

// 停掉测试实例带起来、实例退出后还活着的进程。zcode-pro 的 MCP 桥接守护进程
//（mcp-bridge.mjs --daemon-role）是脱离实例独立运行的，实例退了，它和它手里的 MCP 服务进程
// 还在（2026-12-06 实测：上一轮留下的守护进程带着 7 个服务进程活了半个多小时）。按端口和
// 命令行都找不到它们，按环境变量里的 HOME 认：只有测试实例带起来的进程 HOME 指向测试数据根，
// 真实实例的指向真实的主目录。先发 SIGTERM，2 秒后还在的发 SIGKILL。返回停掉的进程数
async function stopTestDataRootProcesses() {
  const list = () => {
    const out = [];
    for (const name of readdirSync('/proc')) {
      if (!/^[0-9]+$/.test(name) || name === String(process.pid)) continue;
      let env = '';
      try { env = readFileSync(`/proc/${name}/environ`, 'utf8'); } catch { continue; } // 别的用户的进程读不到
      if (env.split('\0').includes(`HOME=${HOME}`)) out.push(Number(name));
    }
    return out;
  };
  let stopped = 0;
  for (const sig of ['SIGTERM', 'SIGKILL']) {
    if (sig === 'SIGKILL') await sleep(2000);
    for (const pid of list()) {
      try { process.kill(pid, sig); if (sig === 'SIGTERM') stopped += 1; } catch { /* 已退出 */ }
    }
  }
  return stopped;
}

// 等条件成立，超时抛错
async function waitFor(fn, { timeoutMs = 30000, stepMs = 500, label = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(stepMs);
  }
}

// —— CDP 小客户端 —— //
// 每条命令 20 秒超时。2026-12-05 实测：跑到一半虚拟屏 :97 整个卡死（xdpyinfo 都不返回，
// 原因没查到），浏览器主进程跟着卡住，CDP 不再应答，不带超时的测试会永远挂在那里
const CDP_TIMEOUT_MS = 20000;
async function cdpConnect() {
  const pages = await cdpFetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  const page = pages.filter((p) => p.type === 'page' && !String(p.url).startsWith('devtools://'))[0];
  if (!page) throw new Error('没有页面 target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`CDP ${method} ${CDP_TIMEOUT_MS / 1000} 秒没有应答（虚拟屏或第二实例可能卡住了）`));
    }, CDP_TIMEOUT_MS);
    pending.set(id, (m) => { clearTimeout(timer); res(m); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error('JS 异常: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result?.result?.value;
  };
  // 截图走 CDP，不走 X（ImageMagick 的 import）：虚拟屏卡住时截图也会跟着卡
  const shot = async (file) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (!r.result || !r.result.data) throw new Error('截图没有返回数据');
    writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  };
  return { ws, send, evalJs, shot };
}

// 桩：只劫 /ac-continue，记下调用、返回成功，不真起无头进程。
// 会话号以 sess_uitest_sp_ 开头的，照宿主拒绝 Start Plan 会话的应答回 400 + 错误码 + inPage 标志
// （原因文字和宿主 /ac-continue 里写的一致，见 helper.mjs 的 ac-provider-unsupported）：
// 模拟“失败清单里没把这个会话标成只能在窗口里继续、宿主到继续请求时才拒绝”的老样子。
// 页面每查一次 /ac-stuck 也记下时刻：注入层的卡死看门狗 60 秒查一轮，测试按它安排时机
const SP_REJECT_ERROR = '这个会话用的是 Start Plan，另起的继续进程里没有它的登录信息，只能在这个会话的窗口里发送“继续”。';
const STUB = `(() => {
  if (window.__acStub) { window.__acStub.calls.length = 0; window.__acStub.stuckQueries.length = 0; return 'reset'; }
  window.__acStub = { calls: [], stuckQueries: [] };
  const orig = window.fetch;
  window.fetch = function (url, opts) {
    const u = String(url);
    if (u.includes('/ac-stuck')) window.__acStub.stuckQueries.push(Date.now());
    if (u.includes('/ac-continue')) {
      let body = null;
      try { body = JSON.parse((opts && opts.body) || '{}'); } catch { body = {}; }
      window.__acStub.calls.push({ at: Date.now(), sessionId: body.sessionId, text: body.text });
      if (String(body.sessionId || '').startsWith('sess_uitest_sp_')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: false, code: 'ac-provider-unsupported', inPage: true, error: ${JSON.stringify(SP_REJECT_ERROR)} }), {
          status: 400, headers: { 'Content-Type': 'application/json' } }));
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, started: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return orig.apply(this, arguments);
  };
  return 'installed';
})()`;

function writeConfig(patch) {
  const base = {
    enabled: true,
    continueText: '',
    // 最快节奏：起步 0 秒、倍数 1，失败后立刻续
    rhythm: 'custom',
    custom: { startSec: 0, factor: 1 },
    maxConsecutive: 2,
    stuckAfterMin: 5, // 最小值，无响应 5 分钟
  };
  writeFileSync(join(DATA, 'auto-continue.json'), JSON.stringify({ ...base, ...patch }, null, 2));
}

// 往隔离日志里写一条失败（紧凑分隔符：宿主用 "timestamp":" 精确匹配）
function writeFailure(sessionId, { turnId = 'turn_ui_test', message = 'Provider returned a server error.', offsetMs = 0 } = {}) {
  const logDir = join(DATA, 'cli', 'log');
  mkdirSync(logDir, { recursive: true });
  const now = new Date(Date.now() - offsetMs);
  const d = new Date();
  const name = `zcode-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
  const ts = now.toISOString().replace('Z', 'Z');
  const fail = { timestamp: ts, level: 'error', event: 'turn.failed', module: 'core.runtime', message: 'Turn failed', sessionId, turnId, status: 'failed', context: { turnNumber: 1 }, error: { name: 'Error', message, code: 'PROVIDER_ERROR' } };
  const reqFail = { timestamp: ts, level: 'warn', event: 'model.request.failed', module: 'adapters.model', message: 'Model request attempt failed', sessionId, turnId, status: 'failed', context: { statusMessage: message } };
  const compact = (o) => JSON.stringify(o);
  writeFileSync(join(logDir, name), compact(fail) + '\n' + compact(reqFail) + '\n', { flag: 'a' });
}

// 当天的运行日志文件名（宿主按天扫描，只看当天的）
function todayLogName() {
  const d = new Date();
  return `zcode-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
}

// 往隔离日志里写一次 Start Plan 的繁忙失败，字段照 2026-12-05 的真实日志：
// model.request.failed（429，“模型繁忙，请稍后重试或切换模型。”）排在 turn.failed 前面——
// 宿主从 turn.failed 前面最近的一条请求失败里取失败原因。返回这次失败的 failedAt
function writeBusyFailure(sessionId, turnId, ageMin) {
  const at = new Date(Date.now() - ageMin * 60 * 1000).toISOString();
  const reqFail = { timestamp: at, level: 'warn', event: 'model.request.failed', module: 'adapters.model', message: 'Model request attempt failed', sessionId, turnId, status: 'failed', context: { attempt: 1, maxAttempts: 11, statusCode: 429, statusMessage: '模型繁忙，请稍后重试或切换模型。' } };
  const fail = { timestamp: at, level: 'error', event: 'turn.failed', module: 'core.runtime', message: 'Turn failed', sessionId, turnId, status: 'failed', context: { turnNumber: 0 }, error: { name: 'Error', message: 'Turn execution failed', code: 'UNKNOWN_ERROR', cause: { code: 'model_rate_limited', message: '模型繁忙，请稍后重试或切换模型。' } } };
  writeFileSync(join(DATA, 'cli', 'log', todayLogName()), JSON.stringify(reqFail) + '\n' + JSON.stringify(fail) + '\n', { flag: 'a' });
  return at;
}

// 把上面写进去的失败从当天的日志里去掉（跑完清理，免得留在隔离日志里影响下次打开这个实例）
function removeBusyFailures() {
  try {
    const file = join(DATA, 'cli', 'log', todayLogName());
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.includes('turn_ui_sp_'));
    writeFileSync(file, lines.map((l) => l + '\n').join(''));
  } catch { /* 文件不在就不用清 */ }
}

// 给隔离库里的会话临时加一条“当前选的模型是 Start Plan”的记录：宿主按 time_created 最新的那条
// 判定会话是不是只能在窗口里继续（见 helper.mjs 的 readSessionModelSelection）。time_created 写成
// 比现在晚一小时：第二实例自己也会给会话写模型选择，晚一小时保证测试期间这一条一直是最新的。
// off 时按 id 删掉。放在子进程里做：node:sqlite 还是实验特性，子进程可以带 --no-warnings 启动
function setStartPlanModel(sessionIds, on) {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const [dbFile, mode, ...ids] = process.argv.slice(1);
    const db = new DatabaseSync(dbFile, { timeout: 5000 });
    try {
      if (mode === 'on') {
        const ts = Date.now() + 3600 * 1000;
        const data = JSON.stringify({ modelSelection: { providerId: 'account:bigmodel-start-plan', modelId: 'GLM-5.3', options: { reasoningLevel: 'max' } } });
        const ins = db.prepare('insert or replace into session_entry (id, session_id, type, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?)');
        for (const sid of ids) ins.run(sid + ':runtime-model-selection-zcodepro-uitest', sid, 'runtime/model_selection', ts, ts, data);
      } else {
        const del = db.prepare('delete from session_entry where id = ?');
        for (const sid of ids) del.run(sid + ':runtime-model-selection-zcodepro-uitest');
      }
    } finally { db.close(); }
  `;
  run(process.execPath, ['--no-warnings', '-e', script, join(DATA, 'cli', 'db', 'db.sqlite'), on ? 'on' : 'off', ...sessionIds]);
}

async function main() {
  // —— 隔离环境 —— //
  // 数据根 4.6G，每次全删重建要几分钟。只清「每次测试必须重置」的部分：
  // 配置、自动继续的状态与记录、隔离日志、单实例锁。home 里的应用数据保留复用。
  mkdirSync(DATA, { recursive: true });
  mkdirSync(join(ROOT, 'run'), { recursive: true });
  const reuse = existsSync(join(DATA, 'zcodepro.json'));
  if (!reuse) {
    // 首次：用真实数据根拷贝（应用启动依赖其中的凭据与配置），排除大缓存
    run('rsync', ['-a',
      '--exclude=v2/checkpoints/', '--exclude=v2/logs/', '--exclude=cli/artifacts/',
      '--exclude=cli/log/', '--exclude=cli/image-cache/', '--exclude=v2/cache/',
      join(process.env.HOME || '', '.zcode') + '/', DATA + '/']);
  }
  for (const f of ['auto-continue.json', 'auto-continue-state.json', 'auto-continue-log.json']) {
    rmSync(join(DATA, f), { force: true });
  }
  // 关掉会动真实东西的开关
  const cfg = JSON.parse(readFileSync(join(DATA, 'zcodepro.json'), 'utf8'));
  cfg.toolNameAuto = false;
  if (cfg.titleGen) cfg.titleGen.enabled = false;
  if (cfg.features) { cfg.features.autoUpdatePlugins = false; cfg.features.idleReclaim = false; cfg.features.sandboxReclaim = false; }
  cfg.proxyChainEnabled = false;
  cfg.devMode = false;
  writeFileSync(join(DATA, 'zcodepro.json'), JSON.stringify(cfg, null, 2));
  writeConfig({});
  // 清空日志目录：扫描只看我们造的失败
  rmSync(join(DATA, 'cli', 'log'), { recursive: true, force: true });
  mkdirSync(join(DATA, 'cli', 'log'), { recursive: true });
  // 清掉可能残留的单实例锁
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    rmSync(join(HOME, '.config', 'ZCode', f), { force: true });
  }

  // 启动前按端口清掉上一轮残留：进程名是 ZCode，pkill -f 匹配不到
  for (const port of [CDP_PORT, HELPER_PORT]) {
    try {
      const out = run('bash', ['-c', `ss -lntp 2>/dev/null | grep ':${port} ' | grep -oP 'pid=\\K[0-9]+' | head -1`]).trim();
      if (out) { run('kill', ['-9', out]); console.log('  清掉占用 ' + port + ' 的旧进程 ' + out); }
    } catch { /* 没占用 */ }
  }
  // 上一轮留下的 MCP 桥接守护进程和 MCP 服务进程（不占上面两个端口）
  {
    const n = await stopTestDataRootProcesses();
    if (n) console.log('  停掉上一轮留下的进程 ' + n + ' 个');
  }
  // 清掉可能残留的单实例锁（进程已死但锁还在会阻止启动）
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    rmSync(join(HOME, '.config', 'ZCode', f), { force: true });
  }

  console.log('环境就绪，数据根 ' + DATA);

  // —— 虚拟屏 —— //
  console.log('启动虚拟屏 ' + DISPLAY + ' …');
  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1600x1000x24', '-nolisten', 'tcp'], { stdio: 'ignore', detached: true });
  xvfb.unref();
  await sleep(2500);
  // AC_UI_NO_WM=1 时不启动动窗口管理器。2026-12-05 实测：带着 twm 连跑三次，虚拟屏都在
  // 第二实例起来后不久整个卡死（Xvfb 空闲地停在 epoll_wait，别的连接上有没读的请求，
  // 像是某个客户端抓着服务器不放），原因没查实；twm 是连着它的客户端里唯一导入了
  // XGrabServer 的。本脚本的场景都用 CDP 点击、不需要真实键鼠焦点，可以不要窗口管理器
  let twm = null;
  if (!process.env.AC_UI_NO_WM) {
    twm = spawn('twm', ['-f', '/dev/null'], { stdio: 'ignore', detached: true, env: { ...process.env, DISPLAY } });
    twm.unref();
    await sleep(800);
  }
  console.log(twm ? '窗口管理器 twm 已启动' : '没启动窗口管理器（AC_UI_NO_WM）');
  assert(xdo('getdisplaygeometry').includes('1600'), '虚拟屏就绪（1600x1000）');

  // —— 第二实例 —— //
  const env = {
    HOME, DISPLAY, PATH: '/usr/bin:/bin', LANG: 'zh_CN.utf8',
  };
  console.log('启动第二实例（CDP ' + CDP_PORT + '）…');
  const zcode = spawn('/opt/ZCode/zcode', [`--remote-debugging-port=${CDP_PORT}`, '--disable-gpu', '--password-store=basic'], {
    stdio: 'ignore', detached: true, env,
  });
  zcode.unref();
  await waitFor(async () => {
    const v = await cdpFetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
    return !!v.Browser;
  }, {
    timeoutMs: 90000, label: 'CDP 就绪',
  });
  assert(true, '第二实例启动，CDP 就绪');

  // —— 注入 zcode-pro —— //
  const injectEnv = { HOME, DISPLAY, PATH: `${process.execPath.replace(/\/node$/, '')}:/usr/bin:/bin`, LANG: 'zh_CN.utf8', ZCODEPRO_DEV: '1' };
  const injectLog = join(ROOT, 'inject.log');
  const injectFd = openSync(injectLog, 'a');
  // 注意：参数要空格分隔，cli.mjs 的解析器不认 --flag=value 形式（会打 usage 后退出）
  console.log('注入 zcode-pro …');
  const injector = spawn(process.execPath, ['cli.mjs', '--inject-only', '--cdp-port', CDP_PORT, '--helper-port', HELPER_PORT], {
    cwd: REPO, stdio: ['ignore', injectFd, injectFd], detached: true, env: injectEnv,
  });
  injector.unref();

  let cdp = null;
  try {
    cdp = await waitFor(async () => {
      const c = await cdpConnect();
      const ok = await c.evalJs('!!document.querySelector("[data-testid=\\"v4-composer-input\\"]")').catch(() => false);
      return ok ? c : null;
    }, { timeoutMs: 90000, label: '注入完成' });
  } catch (e) {
    const tail = existsSync(injectLog) ? readFileSync(injectLog, 'utf8').split('\n').slice(-15).join('\n') : '(无注入日志)';
    throw new Error(e.message + '\n注入日志末尾:\n' + tail);
  }
  assert(true, 'zcode-pro 注入完成');

  // 拿 helper token 并装桩
  await cdp.evalJs(STUB);
  assert((await cdp.evalJs('window.__acStub ? "ok" : "no"')) === 'ok', '桩已安装（/ac-continue 不再起真实模型进程）');

  const helperToken = await cdp.evalJs('(window.__ZCODEPRO__||{}).token');
  const helper = (path, opt = {}) => fetch(`http://127.0.0.1:${HELPER_PORT}${path}`, {
    method: opt.method || 'GET',
    headers: { 'Content-Type': 'application/json', 'X-ZCodePro-Token': helperToken },
    body: opt.body ? JSON.stringify(opt.body) : undefined,
    signal: AbortSignal.timeout(10000),
  }).then((r) => r.json());

  // —— 打开设置页并切到自动继续 —— //
  // 用 CDP 点（Xvfb 下真实鼠标点击对 tab 不稳），截图仍走虚拟屏核对
  // 等齿轮渲染出来（页面刚注入时侧栏可能还没建好）
  await waitFor(() => cdp.evalJs('!!document.querySelector("[data-testid=\\"task-settings-button\\"]")'), {
    timeoutMs: 30000, label: '齿轮按钮出现',
  });
  // 右键交给注入层的真实处理器（contextmenu 事件委托在 document 上）
  const gearHit = await cdp.evalJs(`(() => {
    const gear = document.querySelector('[data-testid="task-settings-button"]');
    if (!gear) return 'no-gear';
    gear.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window }));
    return 'dispatched';
  })()`);
  assert(gearHit === 'dispatched', '齿轮右键已派发');
  await waitFor(() => cdp.evalJs('!!document.querySelector("[data-zcodepro-settings]")'), {
    timeoutMs: 20000, label: '设置弹窗',
  });
  // 弹窗刚挂上时页签还没画出来：等到有可见的页签再点，固定等 600 毫秒不够
  await waitFor(() => cdp.evalJs('[...document.querySelectorAll("button[role=tab]")].some((b) => b.getBoundingClientRect().width > 0)'), {
    timeoutMs: 15000, label: '设置页签出现',
  });
  const tabs = await cdp.evalJs(`(() => {
    const b = [...document.querySelectorAll('button[role=tab]')].find((x) => x.textContent.trim() === '行为');
    if (b) b.click();
    return 'clicked';
  })()`);
  assert(tabs === 'clicked', '切到「行为」页');
  await sleep(600);
  // 二级 tab：优先点可见的那个（一级 tab 全部可见时文本不同）
  const subInfo = await cdp.evalJs(`(() => {
    const all = [...document.querySelectorAll('button[role=tab]')]
      .filter((b) => b.getBoundingClientRect().width > 0)
      .map((b) => b.textContent.trim());
    const target = [...document.querySelectorAll('button[role=tab]')]
      .filter((b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === '自动继续')[0];
    if (target) { target.click(); return { clicked: true, tabs: all }; }
    return { clicked: false, tabs: all };
  })()`);
  // 二级 tab 可能有记忆：上一次打开就在自动继续页时，按钮可能已不存在于当前可见栏。
  // 判定以「面板内容是否渲染」为准，点击结果只作诊断信息
  console.log('  诊断: 点击前可见 tab = ' + ((subInfo && subInfo.tabs) || []).join(','));
  // 面板内容可能在滚动容器里，用 textContent 兜底（innerText 对隐藏元素返回空）。
  // 内容是切过去之后才渲染的，等到它出现再判断
  const paneReady = await waitFor(() => cdp.evalJs(`(() => {
    const t = document.body.textContent || '';
    return /继续节奏/.test(t);
  })()`), { timeoutMs: 15000, stepMs: 500, label: '自动继续页渲染' }).catch(() => false);
  assert(paneReady === true, '自动继续页已渲染（找到「继续节奏」）');

  // 卡片和设置页上的几句文案直接取中文语言文件里的原句（测试实例是中文界面），免得文案改了测试还拿着旧句子。
  // zhText 读单引号的值，zhLabel 读双引号的值
  const zhSrc = readFileSync(join(REPO, 'src', 'inject', 'locales', 'zh.js'), 'utf8');
  const zhText = (key) => {
    const m = new RegExp(`\\b${key}:\\s*'((?:\\\\.|[^'\\\\])*)'`).exec(zhSrc);
    return m ? m[1].replace(/\\'/g, "'") : '';
  };
  const zhLabel = (key) => {
    const m = new RegExp(`\\b${key}:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(zhSrc);
    return m ? JSON.parse('"' + m[1] + '"') : '';
  };

  // —— 场景 1：设置页控件齐全 —— //
  const labels = await cdp.evalJs(`(() => {
    const t = document.body.textContent || '';
    return ['继续节奏', '最多连续自动继续次数', 'Start Plan 会话的继续', '长时间无响应提醒', '自动继续记录'].filter((k) => t.includes(k));
  })()`);
  assert(labels.length === 5, '五组控件都在（实际 ' + labels.join(',') + '）');
  // 两个自动切换的开关：默认都开着；点一下关掉并写进配置文件，再点一下恢复
  const AUTO_SWITCH_LABEL = zhLabel('acAutoSwitch');
  const SWITCH_BACK_LABEL = zhLabel('acSwitchBack');
  const switches = () => cdp.evalJs(`JSON.stringify([...document.querySelectorAll('button[role=switch]')]
    .map((b) => ({ on: b.getAttribute('aria-checked') === 'true', label: (b.parentElement && b.parentElement.textContent) || '' }))
    .filter((r) => r.label.includes(${JSON.stringify(AUTO_SWITCH_LABEL)}) || r.label.includes(${JSON.stringify(SWITCH_BACK_LABEL)}))
    .map((r) => [r.label.includes(${JSON.stringify(SWITCH_BACK_LABEL)}) ? 'back' : 'auto', r.on]))`);
  const clickSwitch = (label) => cdp.evalJs(`(() => {
    const b = [...document.querySelectorAll('button[role=switch]')].find((x) => ((x.parentElement && x.parentElement.textContent) || '').includes(${JSON.stringify(label)}));
    if (!b) return false;
    b.click();
    return true;
  })()`);
  const readAcConfig = () => JSON.parse(readFileSync(join(DATA, 'auto-continue.json'), 'utf8'));
  const sw0 = JSON.parse(await switches());
  assert(sw0.length === 2 && sw0.every((r) => r[1] === true), '设置页有“自动切过去发送”“发完切回”两个开关，默认都开着（实际 ' + JSON.stringify(sw0) + '）');
  assert((await clickSwitch(AUTO_SWITCH_LABEL)) === true, '点了一下“自动切过去发送”');
  await waitFor(() => readAcConfig().inPageAutoSwitch === false, { timeoutMs: 8000, stepMs: 300, label: '开关写进配置文件' }).catch(() => {});
  await sleep(600);
  const sw1 = JSON.parse(await switches());
  assert(readAcConfig().inPageAutoSwitch === false && sw1.length === 2 && sw1.find((r) => r[0] === 'auto')[1] === false && sw1.find((r) => r[0] === 'back')[1] === true,
    '关掉后：配置文件里记下 inPageAutoSwitch: false，另一个开关没受影响（实际 ' + JSON.stringify(sw1) + '）');
  await clickSwitch(AUTO_SWITCH_LABEL);
  await waitFor(() => readAcConfig().inPageAutoSwitch === true, { timeoutMs: 8000, stepMs: 300, label: '开关恢复' }).catch(() => {});
  assert(readAcConfig().inPageAutoSwitch === true, '再点一下：恢复打开，写进配置文件');

  // —— 场景 2：无响应卡片（后台任务悬空） —— //
  // 直接调宿主接口确认阈值生效，再验证卡片能弹（用注入层的队列逻辑）
  writeConfig({ stuckAfterMin: 5 });
  const beforeCard = await cdp.evalJs('document.querySelectorAll("[data-zcodepro-card]").length');
  assert(typeof beforeCard === 'number', '卡片容器可查询（当前 ' + beforeCard + ' 张）');

  // —— 场景 3：连续失败到上限就停 —— //
  // 注入层的 watchdog 60 秒一轮，真等 3 轮要 3 分钟。这里逐轮验证计数语义：
  // 每次「发送」经宿主记一次 failure，达到上限后注入层不再发（该判定已由
  // test-inject-logic.mjs 的决策测试覆盖）。此处验证宿主侧计数与上限的配合。
  const sidA = 'sess_uitest_fail_0001';
  writeConfig({ maxConsecutive: 2 });
  await helper('/ac-state', { method: 'POST', body: { op: 'reset', sessionId: sidA } }).catch(() => {});
  writeFailure(sidA, { turnId: 'turn_ui_cap_1' });
  // 手工模拟两次「已发送」：等价于前两轮 watchdog 各发一次
  for (let i = 1; i <= 2; i += 1) {
    await helper('/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'failure', failedAt: `t${i}` } });
  }
  const st = await helper('/ac-state').catch(() => null);
  assert(st && st.ok, '状态接口可用');
  const rec = st && st.sessions && st.sessions[sidA];
  assert(rec && rec.failures === 2, '连续失败计数达到上限 2（实际 ' + (rec && rec.failures) + '）');
  assert(rec && rec.sentFor === 't2', 'sentFor 跟随最近一次失败（防止同一失败重复发）');

  // 场景 4：截断续写额度（不走 DOM 造行，直接验证状态接口的独立计数）
  const st2 = await helper('/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'truncation' } }).catch(() => null);
  assert(st2 && st2.ok && st2.sessions && st2.sessions[sidA] && st2.sessions[sidA].truncations === 1,
    '截断续写独立计数（truncations=1，failures 不受影响）');

  // 场景 5：每小时总量兜底（灌 20 个时间戳后，下一次应被拒）
  const stamps = Array.from({ length: 20 }, (_, i) => Date.now() - 1000 - i * 1000);
  writeConfig({});
  // 直接写状态文件模拟“这一小时已发 20 次”
  const stFile = join(DATA, 'auto-continue-state.json');
  let disk = {};
  try { disk = JSON.parse(readFileSync(stFile, 'utf8')); } catch { disk = {}; }
  disk.stamps = stamps;
  writeFileSync(stFile, JSON.stringify(disk, null, 2));
  const st3 = await helper('/ac-state');
  assert(st3 && st3.ok && st3.stamps.length === 20, '全局时间戳读回 20 笔（hourly 兜底的前置状态）');
  // 断言完就把这 20 笔清掉：留着的话后面的继续（场景 8 的窗口内继续、场景 9 的截断续写）
  // 都会被每小时上限挡住，发不出去
  disk.stamps = [];
  writeFileSync(stFile, JSON.stringify(disk, null, 2));

  // 场景 6：清空记录按钮（真实点击）
  const clearBtn = await cdp.evalJs(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '清空记录');
    if (!b) return 'not-found';
    b.click();
    return 'clicked';
  })()`);
  assert(clearBtn === 'clicked', '「清空记录」按钮可点');
  await sleep(1200);
  const logFile = join(DATA, 'auto-continue-log.json');
  const logLen = existsSync(logFile) ? JSON.parse(readFileSync(logFile, 'utf8')).length : -1;
  assert(logLen === 0, '清空后记录文件为 0 条（实际 ' + logLen + '）');

  // —— 场景 7：无响应卡片（后台任务真的悬空） —— //
  // 造一条 6 分钟前开始、再没有 terminal 的 exec_ 后台任务（stuckAfterMin=5），
  // 让宿主扫描器把它算成无响应；注入层会在下一轮 watchdog 里弹卡片。
  writeConfig({ stuckAfterMin: 5 });
  const sidStall = 'sess_uitest_stall_0001';
  const logDir2 = join(DATA, 'cli', 'log');
  const today = new Date();
  const logName = `zcode-${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}.jsonl`;
  const startedAt = new Date(Date.now() - 6 * 60 * 1000).toISOString();
  const bgLine = {
    timestamp: startedAt, level: 'info', event: 'background_task.tracking.started',
    module: 'core.runtime', message: 'task started', sessionId: sidStall,
    context: { taskId: 'exec_ui_stall_0001' },
  };
  writeFileSync(join(logDir2, logName), JSON.stringify(bgLine) + '\n', { flag: 'a' });

  // 宿主侧先确认这个任务被识别成无响应
  const stuckRes = await waitFor(async () => {
    const r = await helper('/ac-stuck');
    const hit = (r.tasks || []).find((t) => t.taskId === 'exec_ui_stall_0001');
    return hit || null;
  }, { timeoutMs: 20000, stepMs: 1000, label: '宿主识别无响应任务' });
  assert(stuckRes && stuckRes.ageSec >= 300, '宿主把 6 分钟前开始的后台任务算作无响应（ageSec=' + (stuckRes && stuckRes.ageSec) + '）');

  // 注入层的 watchdog 是 60 秒一轮：等卡片出现
  const cardAppeared = await waitFor(() => cdp.evalJs(`document.querySelectorAll('.zcodepro-corner-card').length > 0`), {
    timeoutMs: 75000, stepMs: 2000, label: '无响应卡片出现',
  }).catch(() => false);
  assert(cardAppeared === true, '无响应卡片弹出（.zcodepro-corner-card）');
  if (cardAppeared) {
    const cardText = await cdp.evalJs(`(() => {
      const c = document.querySelector('.zcodepro-corner-card');
      return c ? c.innerText : '';
    })()`);
    assert(/无响应|没有回报|没有进展/.test(cardText), '卡片文案说的是无响应（实际: ' + String(cardText).slice(0, 60).replace(/\n/g, ' ') + '）');
    assert(/后台|终端|任务/.test(cardText), '卡片点明是后台任务');
    // 卡片上应有跳转 / 继续 / 知道了三个动作按钮，右上角另有 ×
    const btns = await cdp.evalJs(`(() => {
      const c = document.querySelector('.zcodepro-corner-card');
      return c ? [...c.querySelectorAll('button')].map((b) => b.textContent.trim()) : [];
    })()`);
    assert(['跳转任务', '继续', '知道了'].every((x) => btns.includes(x)), '卡片有跳转任务 / 继续 / 知道了三个动作按钮（实际: ' + btns.join('/') + '）');
    assert(btns.includes('×'), '卡片右上角有关闭按钮（实际: ' + btns.join('/') + '）');
    // 点「知道了」应关掉卡片
    await cdp.evalJs(`(() => {
      const c = document.querySelector('.zcodepro-corner-card');
      const b = c && [...c.querySelectorAll('button')].find((x) => x.textContent.trim() === '知道了');
      if (b) b.click();
    })()`);
    await sleep(1200);
    const stillThere = await cdp.evalJs(`document.querySelectorAll('.zcodepro-corner-card').length`);
    assert(stillThere === 0, '点「知道了」后卡片关闭');
  }

  // —— 关掉设置弹窗，选中第一个会话（后面的场景都要有“当前打开的会话”） ——
  // 截断检测也要求有当前打开的会话（activeSessionId 读侧栏选中行）
  await cdp.evalJs(`(() => {
    const close = document.querySelector('[data-zcodepro-settings] button[aria-label], [data-zcodepro-settings] .zcodepro-dialog-close');
    if (close) close.click();
  })()`);
  await sleep(800);
  const picked = await cdp.evalJs(`(() => {
    const row = document.querySelector('[data-testid^="task-item-"]');
    if (!row) return 'no-task-row';
    row.click();
    return 'clicked';
  })()`);
  if (picked === 'no-task-row') {
    console.log('  诊断: 侧栏没有任务行，跳过截断场景');
  }
  assert(picked === 'clicked', '选中了一个会话（截断检测需要当前会话）');
  await sleep(2500); // 等会话流渲染出行

  // —— 场景 8：Start Plan 会话（只能在会话窗口里继续） ——
  // 另起的继续进程里没有 Start Plan 的登录信息，宿主不为它继续：/ac-continue 回 400 并带 inPage 标志，
  // /ac-state、/ac-stuck 按会话当前选的模型把这类会话标出来。注入层改在会话窗口里发“继续”：
  //   8a 会话正开着、收尾处有失败横幅 → 往它的输入框写入“继续”、点发送
  //   8b 失败清单里没标出来、宿主到继续请求时才拒绝（老样子）→ 弹卡片；切不过去时卡片上说明
  //   8c 会话不在窗口里、设置里开着自动切换（默认）→ 自动切过去发，发完切回原来打开的会话
  //   8d 设置里关掉自动切换、会话不在窗口里 → 弹卡片；点卡片上的“继续”切过去发，停在那个会话里
  // 顺序是 8a、8b、8d、8c：8a、8b、8d 的失败一次造好，8a 由 2 秒一轮的横幅扫描处理，8b、8d 由
  // 60 秒一轮的卡死看门狗在同一轮里处理（所以自动切换要在这一场景开头就关掉）；8d 处理完再把设置
  // 改回开着、另造一次失败，下一轮看门狗走自动切换。
  // 不能先测 8c 再测 8d：8a 的发送 90 秒后会补弹一张“没跑回合”的卡片，时间上落在 8c 那一轮和
  // 再下一轮之间，8d 的卡片会排在它后面出不来
  const SP_REASON = zhText('acInPageReason');
  const SP_SWITCH_FAILED = zhText('acInPageSwitchFailed');
  assert(Boolean(SP_REASON) && Boolean(SP_SWITCH_FAILED), '从中文语言文件里读到“只能在窗口里继续”的两句说明');
  const BUSY_MSG = '模型繁忙，请稍后重试或切换模型。';
  const BANNER_TEXT = '当前系统繁忙，请更换模型、切换到 Coding Plan 订阅，或稍后再试。'; // 8a 造的横幅正文（带“繁忙”，算繁忙类失败）
  const activeId = () => cdp.evalJs(`(() => { const k = document.querySelector('[data-task-item-key].bg-selected')?.getAttribute('data-task-item-key') || ''; return k.includes(':') ? k.slice(k.lastIndexOf(':') + 1) : k; })()`);
  const composerText = async () => String(await cdp.evalJs(`(document.querySelector('[data-testid="v4-composer-input"]') || {}).textContent || ''`));
  // 模型按钮上的文字：解析不出当前模型的会话，这里写的是“选择模型”（或暂时是空的）
  const modelText = async () => String(await cdp.evalJs(`((document.querySelector('[data-testid="chat-model-select-trigger"]') || {}).innerText || '').trim()`));
  const modelReady = (s) => Boolean(s) && !s.includes('选择模型');
  const cardTexts = async () => JSON.parse(await cdp.evalJs(`JSON.stringify([...document.querySelectorAll('.zcodepro-corner-card')].map((c) => c.innerText || ''))`));
  const stubCalls = async () => JSON.parse(await cdp.evalJs('JSON.stringify(window.__acStub.calls || [])'));
  const guardClicks = async () => JSON.parse(await cdp.evalJs('JSON.stringify((window.__acGuard && window.__acGuard.clicks) || [])'));
  const findLog = async (pred) => { const r = await helper('/ac-log'); return (r.entries || []).find(pred) || null; };
  const waitCard = (match, timeoutMs, label) => waitFor(
    () => cdp.evalJs(`(() => { const c = [...document.querySelectorAll('.zcodepro-corner-card')].find((x) => (x.innerText || '').includes(${JSON.stringify(match)})); return c ? c.innerText : ''; })()`),
    { timeoutMs, stepMs: 1000, label },
  ).catch(() => '');
  const clickCardButton = (match, label) => cdp.evalJs(`(() => {
    const c = [...document.querySelectorAll('.zcodepro-corner-card')].find((x) => (x.innerText || '').includes(${JSON.stringify(match)}));
    const b = c && [...c.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
    if (!b) return false;
    b.click();
    return true;
  })()`);
  // 给页面发真实按键。清空输入框要用它：Lexical 只认这种删除，脚本选区 + execCommand('delete') 删不掉
  const key = (type, k, code, vk, modifiers = 0) => cdp.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  const clearComposer = async () => {
    if (!((await composerText()) || '').trim()) return;
    await cdp.evalJs(`document.querySelector('[data-testid="v4-composer-input"]').focus()`);
    await key('keyDown', 'a', 'KeyA', 65, 2); // Ctrl+A
    await key('keyUp', 'a', 'KeyA', 65, 2);
    await sleep(150);
    await key('keyDown', 'Backspace', 'Backspace', 8);
    await key('keyUp', 'Backspace', 'Backspace', 8);
    await waitFor(() => cdp.evalJs(`((document.querySelector('[data-testid="v4-composer-input"]') || {}).textContent || '').length === 0`), { timeoutMs: 5000, stepMs: 200, label: '输入框清空' });
  };
  // 点发送的拦截：window 的捕获阶段，只拦发送按钮的点击，别的点击照常
  await cdp.evalJs(`(() => {
    window.__acGuard = { clicks: [], targets: new Set(['v4-composer-send']) };
    window.__acGuard.listener = (e) => {
      const btn = e.target instanceof Element ? e.target.closest('button') : null;
      if (!btn || !window.__acGuard.targets.has(btn.getAttribute('data-testid') || '')) return;
      window.__acGuard.clicks.push({ at: Date.now(), testid: btn.getAttribute('data-testid') });
      e.stopImmediatePropagation();
      e.preventDefault();
    };
    window.addEventListener('click', window.__acGuard.listener, true);
    return 'armed';
  })()`);
  // 拦截管不管用：临时把输入框右下角选模型的按钮（点开是个弹层）也列为拦截对象，点一下，弹层不该出来
  const triggerState = () => cdp.evalJs(`(() => {
    const b = document.querySelector('[data-testid="chat-model-select-trigger"]');
    return JSON.stringify({ exists: Boolean(b), tag: b ? b.tagName : '', disabled: b ? b.disabled === true || b.hasAttribute('disabled') || b.getAttribute('aria-disabled') === 'true' : null, text: b ? (b.innerText || '').trim().slice(0, 30) : '' });
  })()`);
  const guardProbe = async () => {
    await cdp.evalJs(`document.querySelector('[data-testid="chat-model-select-trigger"]').click()`);
    await sleep(800);
    return JSON.parse(await cdp.evalJs(`JSON.stringify({ clicks: window.__acGuard.clicks.length, panel: Boolean(document.querySelector('[data-testid="composer-model-panel"]')) })`));
  };
  await cdp.evalJs(`window.__acGuard.targets.add('chat-model-select-trigger')`);
  const trigBefore = await triggerState();
  let guard = await guardProbe();
  let guardRetried = false;
  if (!(guard.clicks === 1 && !guard.panel)) {
    // 没记到点击也没弹层：先弄清按钮当时是什么状态（2026-12-06 第 7 次运行在这里失败，原因没查到）。
    // 不可点的按钮调 click() 不会派发事件，所以等它可点再点一次
    const focus1 = await cdp.evalJs('document.hasFocus()');
    const after = await triggerState();
    try { await cdp.shot(join(ROOT, 'guard-check-first-click.png')); } catch { /* 截图失败不影响结论 */ }
    if (guard.panel) {
      await key('keyDown', 'Escape', 'Escape', 27);
      await key('keyUp', 'Escape', 'Escape', 27);
      await sleep(500);
    }
    await cdp.evalJs('window.__acGuard.clicks.length = 0');
    const t0 = Date.now();
    const ready = await waitFor(async () => { const s = JSON.parse(await triggerState()); return s.exists && !s.disabled; }, { timeoutMs: 15000, stepMs: 300, label: '选模型按钮可点' }).then(() => true).catch(() => false);
    console.log('  诊断: 第一次点选模型按钮 ' + JSON.stringify(guard) + '；点之前按钮 ' + trigBefore + '，点完 ' + after + '，页面' + (focus1 ? '有' : '没有') + '焦点；等它可点等了 ' + (Date.now() - t0) + ' 毫秒' + (ready ? '' : '（没等到）') + '，现在 ' + (await triggerState()));
    guard = await guardProbe();
    guardRetried = true;
  }
  if (guard.panel) {
    await key('keyDown', 'Escape', 'Escape', 27);
    await key('keyUp', 'Escape', 'Escape', 27);
    await sleep(500);
  }
  await cdp.evalJs(`window.__acGuard.targets.delete('chat-model-select-trigger'); window.__acGuard.clicks.length = 0;`);
  const sendable = guard.clicks === 1 && !guard.panel;
  if (guardRetried) console.log('  诊断: 第二次点选模型按钮 ' + JSON.stringify(guard) + (sendable ? '，拦截管用' : '，拦截仍不管用'));
  if (!sendable) { try { await cdp.shot(join(ROOT, 'guard-check-failed.png')); } catch { /* 截图失败不影响结论 */ } }
  assert(sendable, '点发送前的拦截管用：点击被拦在 window 捕获阶段，界面收不到（实际 ' + JSON.stringify(guard) + '）');

  const side = JSON.parse(await cdp.evalJs(`JSON.stringify([...document.querySelectorAll('[data-testid^="task-item-"]')].slice(0, 3).map((r) => r.getAttribute('data-testid').slice('task-item-'.length)))`));
  const sidFirst = await activeId();
  const sidB = side[1];
  const sidC = side[2];
  const sidOld = 'sess_uitest_sp_0001'; // 侧栏里没有的会话，8b 用
  const ready = side.length === 3 && side[0] === sidFirst && side.every((s) => /^sess_[0-9a-f-]+$/.test(s));
  assert(ready, '侧栏前三行是三个普通会话，第一个正打开着（实际 ' + side.map((s) => String(s).slice(0, 13)).join(',') + '，当前 ' + String(sidFirst).slice(0, 13) + '）');
  if (!(sendable && ready)) {
    console.log('  诊断: 拦截不管用或侧栏会话不够，跳过 Start Plan 的三个小场景');
  }
  if (sendable && ready) {
    // 这两个会话先各打开一次，等它们加载完（原因见文件头第 5 条），再切回第一个会话。
    // 先固定等 1.5 秒：模型按钮上的字在选中项变化后约 100 毫秒内被清空，等过这一段再去读，
    // 读到的才是这个会话的模型名；模型名出现后再留 2.5 秒让会话加载收尾
    for (const sid of [sidB, sidC]) {
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sid}"]').click()`);
      await waitFor(async () => (await activeId()) === sid, { timeoutMs: 10000, stepMs: 200, label: '打开会话 ' + sid.slice(0, 13) });
      await sleep(1500);
      const modelShown = await waitFor(async () => modelReady(await modelText()), { timeoutMs: 20000, stepMs: 200, label: '会话的模型显示出来' }).catch(() => false);
      assert(modelShown === true, '写记录之前先打开过会话 ' + sid.slice(0, 13) + '，它的模型按钮上有模型名（实际 ' + JSON.stringify(await modelText()).slice(0, 40) + '）');
      await sleep(2500);
      // 上一轮测试或探查留在这个会话输入框里的文字（见文件头第 6 条）：留着的话下面“输入框
      // 是空的”和横幅那一步都会失败。清掉，并把清掉的是什么打印出来
      const leftover = await composerText();
      if (leftover) {
        console.log('  诊断: 会话 ' + sid.slice(0, 13) + ' 的输入框里留着上次的文字 ' + JSON.stringify(leftover).slice(0, 60) + '，已清掉');
        await clearComposer();
      }
    }
    await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidFirst}"]').click()`);
    await waitFor(async () => (await activeId()) === sidFirst, { timeoutMs: 10000, stepMs: 200, label: '切回第一个会话' });
    await sleep(1000);
    // 给后两个会话临时记上“当前选的模型是 Start Plan”
    setStartPlanModel([sidB, sidC], true);
    try {
      // 8d（自动切换关着 → 弹卡片）和 8b 在同一轮看门狗里处理，自动切换要在那一轮之前就关掉。
      // 现在关：下面先等卡死看门狗查完一轮再造失败，处理这些失败的是再下一轮，在 50 多秒之后，
      // 注入层的配置缓存（30 秒）到那时早就重新读过设置了
      // 同一次保存里把“切过去之后至少等多久”写成 2500：8d 点卡片上的“继续”时量它在真实页面里生不生效
      const cfgOff = await helper('/auto-continue', { method: 'POST', body: { config: { inPageAutoSwitch: false, inPageSettleMs: 2500 } } });
      assert(cfgOff && cfgOff.ok && readAcConfig().inPageAutoSwitch === false, '8d 设置里关掉自动切换，配置文件里记下 inPageAutoSwitch: false');
      assert(readAcConfig().inPageSettleMs === 2500, '8d 配置文件里记下 inPageSettleMs: 2500（实际 ' + JSON.stringify(readAcConfig().inPageSettleMs) + '）');
      // 8a 的会话：切到侧栏第二个会话
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidB}"]').click()`);
      await waitFor(async () => (await activeId()) === sidB, { timeoutMs: 10000, stepMs: 200, label: '切到第二个会话' });
      await sleep(1500); // 等输入框换过来
      const textB0 = await composerText();
      if (textB0 !== '') {
        // 把实际内容和结构打出来、截一张图：第 5 次运行时这条断言失败，却没留下输入框里是什么的线索
        const htmlB0 = String(await cdp.evalJs(`((document.querySelector('[data-testid="v4-composer-input"]') || {}).innerHTML || '').slice(0, 300)`));
        console.log('  诊断: 第二个会话的输入框里有文字 ' + JSON.stringify(textB0).slice(0, 80) + '，结构 ' + htmlB0);
        try { await cdp.shot(join(ROOT, 'start-plan-composer-leftover.png')); } catch { /* 截图失败不影响结论 */ }
        // 清掉，后面的小场景还能接着测，不然一条失败会带出一串
        await clearComposer().catch(() => {});
      }
      assert(textB0 === '', '第二个会话的输入框是空的（实际 ' + JSON.stringify(textB0).slice(0, 60) + '）');
      // 写了记录之后再打开，模型按钮上应该还是原来的模型。如果变成“选择模型”，说明这个版本的应用
      // 重新打开会话时会重新解析模型，测试实例里它解析不出 Start Plan，发送按钮不会启用
      const model8a = await modelText();
      assert(modelReady(model8a), '8a 会话正开着，模型可用——发送按钮才会启用（模型按钮上写的是 ' + JSON.stringify(model8a).slice(0, 40) + '）');
      // 造一张失败横幅。应用自己的横幅（应用包里的 P0t 组件）画在输入框区域里、隐藏的文件选择框后面，
      // 结构是 div.mb-6 > div.flex > div[data-testid=chat-error-banner]，这里照这个结构造。
      // 先带着处理标记：横幅扫描只找没标记的横幅，等失败日志写完、宿主能列出这次失败之后再放开
      const bannerIn = await cdp.evalJs(`(() => {
        const region = document.querySelector('.chat-composer-region');
        if (!region) return 'no-region';
        const wrap = document.createElement('div');
        wrap.className = 'mb-6 w-full shrink-0';
        wrap.setAttribute('data-ac-test-banner', '1');
        const center = document.createElement('div');
        center.className = 'flex w-full justify-center';
        const banner = document.createElement('div');
        banner.setAttribute('data-testid', 'chat-error-banner');
        banner.setAttribute('data-error-code', 'providerBusiness.3009');
        banner.setAttribute('data-zcodepro-ac', 'wait');
        banner.className = 'w-full flex flex-wrap items-center gap-2 rounded-xl bg-surface backdrop-blur-md border-[0.5px] border-border py-2 pl-3 pr-2';
        const line = document.createElement('div');
        line.className = 'flex min-w-0 flex-1 items-center gap-2 text-ui-base text-foreground';
        const text = document.createElement('div');
        text.className = 'min-w-0 font-medium truncate';
        text.textContent = ${JSON.stringify(BANNER_TEXT)};
        line.appendChild(text);
        banner.appendChild(line);
        center.appendChild(banner);
        wrap.appendChild(center);
        region.insertBefore(wrap, region.children[1] || null);
        return 'injected';
      })()`);
      assert(bannerIn === 'injected', '造出一张失败横幅（画在输入框区域里，和应用自己的横幅同一个位置）');
      // 等卡死看门狗查完一轮（它每 60 秒查一次 /ac-stuck）：接下来写失败日志，横幅扫描 2 秒多钟内就会
      // 发出继续，下一轮看门狗在 56 秒之后，不会抢先处理当前打开的这个会话
      const watch0 = Date.now();
      const watched = await waitFor(() => cdp.evalJs(`(window.__acStub.stuckQueries.some((t) => t >= ${watch0}) ? 1 : 0)`), { timeoutMs: 80000, stepMs: 1000, label: '卡死看门狗查了一轮' }).catch(() => 0);
      assert(watched === 1, '卡死看门狗在轮询 /ac-stuck（60 秒一轮）');
      await sleep(1500); // 让这一轮处理完
      await cdp.evalJs(STUB); // 清空桩的调用记录
      // 造三次失败：8a 的会话 3 分钟前；8b 的会话 8 分钟前；8d 的会话 7 分钟前（失败早的先弹卡片）
      const failedB = writeBusyFailure(sidB, 'turn_ui_sp_b', 3);
      writeBusyFailure(sidOld, 'turn_ui_sp_old', 8);
      const failedC = writeBusyFailure(sidC, 'turn_ui_sp_c', 7);
      const stuckNow = await waitFor(async () => {
        const r = await helper('/ac-stuck');
        const list = r.failed || [];
        const b = list.find((f) => f.sessionId === sidB);
        const c = list.find((f) => f.sessionId === sidC);
        const o = list.find((f) => f.sessionId === sidOld);
        return b && c && o ? { b, c, o } : null;
      }, { timeoutMs: 15000, stepMs: 500, label: '宿主列出三个失败会话' }).catch(() => null);
      assert(Boolean(stuckNow), '宿主把三个失败会话都列进待救清单');
      if (stuckNow) {
        assert(stuckNow.b.inPage === true && stuckNow.c.inPage === true && stuckNow.b.message === BUSY_MSG,
          '选了 Start Plan 模型的两个会话被标成只能在窗口里继续，带上日志里的失败原因（实际 ' + JSON.stringify({ b: stuckNow.b.inPage, c: stuckNow.c.inPage, message: stuckNow.b.message }) + '）');
        assert(stuckNow.o.inPage === false, '没选 Start Plan 模型的会话不带这个标志（实际 inPage=' + JSON.stringify(stuckNow.o.inPage) + '）');
      }
      // 8a：放开横幅，横幅扫描在当前会话的输入框里发
      await cdp.evalJs(`document.querySelector('[data-ac-test-banner] [data-testid="chat-error-banner"]').removeAttribute('data-zcodepro-ac')`);
      const log8a = await waitFor(() => findLog((e) => e.sessionId === sidB && e.path === 'in-page' && /窗口里发送/.test(String(e.result || ''))), { timeoutMs: 20000, stepMs: 500, label: '窗口内继续发出' }).catch(() => null);
      assert(Boolean(log8a) && /连投/.test(log8a.result), '8a 当前打开的 Start Plan 会话出现失败横幅：在它的输入框里发了“继续”（实际 ' + JSON.stringify(log8a && log8a.result) + '）');
      try { await cdp.shot(join(ROOT, 'start-plan-composer.png')); } catch { /* 截图失败不影响结论 */ }
      const text8a = await composerText();
      assert(text8a === '继续', '8a 输入框里写入的是“继续”（实际 ' + JSON.stringify(text8a) + '）');
      const clicks8a = await guardClicks();
      assert(clicks8a.length === 1 && clicks8a[0].testid === 'v4-composer-send', '8a 发送按钮被点了一次，点击被拦下（实际 ' + clicks8a.length + ' 次）');
      assert((await cdp.evalJs(`Boolean(document.querySelector('[data-testid="v4-stop"]'))`)) === false, '8a 没有回合在跑（点击确实没发出去）');
      const calls8a = (await stubCalls()).filter((c) => c.sessionId === sidB);
      assert(calls8a.length === 0, '8a 没有向宿主发继续请求（/ac-continue 调用 ' + calls8a.length + ' 次）');
      const st8a = await helper('/ac-state');
      const rec8a = (st8a.sessions || {})[sidB];
      assert(Boolean(rec8a) && rec8a.failures === 1 && rec8a.sentFor === failedB, '8a 宿主记下一次继续，对上这次失败的时间（实际 ' + JSON.stringify(rec8a || null) + '）');
      // /ac-state 只列状态文件里已有的会话：这时第三个会话还没发过继续，不在清单里，8d 发出之后再核对它
      assert(Array.isArray(st8a.inPage) && st8a.inPage.includes(sidB), '8a /ac-state 把这个 Start Plan 会话列在“只能在窗口里继续”的清单里（实际 ' + JSON.stringify(st8a.inPage).slice(0, 80) + '）');
      const mark8a = await cdp.evalJs(`(() => { const b = document.querySelector('[data-ac-test-banner] [data-testid="chat-error-banner"]'); return b ? b.getAttribute('data-zcodepro-ac') : 'gone'; })()`);
      assert(mark8a === '1', '8a 横幅做了处理标记，2 秒一轮的扫描不会重复发（实际 ' + JSON.stringify(mark8a) + '）');
      // 8a 的横幅到这里用完了，先撤掉：后面要来回切会话，留着的话切回来时可能被横幅扫描再处理一次
      await cdp.evalJs(`(() => { const w = document.querySelector('[data-ac-test-banner]'); if (w) w.remove(); })()`);
      // 8b、8d：两个不在窗口里的会话，下一轮看门狗（最多 60 秒后）各弹一张卡片，失败早的先弹。
      // 这时自动切换是关着的，所以只弹卡片、不切过去
      const cardOld = await waitCard(sidOld, 95000, '8b 的卡片');
      assert(cardOld !== '', '8b 失败清单里没标出来、宿主到继续请求时才拒绝的会话：弹出卡片');
      if (cardOld) {
        try { await cdp.shot(join(ROOT, 'start-plan-card.png')); } catch { /* 截图失败不影响结论 */ }
        assert(cardOld.includes('自动继续失败') && cardOld.includes(BUSY_MSG), '8b 卡片标题是“自动继续失败”，写明模型给的失败原因（实际 ' + cardOld.slice(0, 50).replace(/\n/g, ' ') + '）');
        assert(cardOld.includes(SP_REASON), '8b 卡片写明只能在会话窗口里继续的原因，全文显示');
        assert((await stubCalls()).filter((c) => c.sessionId === sidOld).length === 1, '8b 这一轮只向宿主发了一次继续请求');
        const btnsOld = JSON.parse(await cdp.evalJs(`JSON.stringify([...document.querySelectorAll('.zcodepro-corner-card')].filter((x) => (x.innerText || '').includes(${JSON.stringify(sidOld)})).flatMap((c) => [...c.querySelectorAll('button')].map((b) => b.textContent.trim())))`));
        assert(['跳转任务', '继续', '知道了', '×'].every((x) => btnsOld.includes(x)), '8b 卡片有跳转任务 / 继续 / 知道了和右上角的 ×（实际 ' + btnsOld.join('/') + '）');
        await clickCardButton(sidOld, '继续');
        await sleep(1500);
        const afterOld = (await cardTexts()).find((t) => t.includes(SP_SWITCH_FAILED)) || '';
        assert(afterOld !== '' && (await stubCalls()).filter((c) => c.sessionId === sidOld).length === 1,
          '8b 点“继续”：这个会话在侧栏里找不到、切不过去，卡片留着并说明原因，没有再请求宿主');
        await clickCardButton(SP_SWITCH_FAILED, '知道了');
        await sleep(1200);
      }
      // 8d：自动切换关着、会话不在窗口里 → 弹卡片；点卡片上的“继续”切过去发，停在那个会话里。
      // 和 8b 同一轮看门狗处理，排在 8b 的卡片后面（失败早的先弹）
      const cardC = await waitCard(SP_REASON, 30000, '8d 的卡片');
      assert(cardC !== '' && !cardC.includes(sidOld), '8d 自动切换关着、会话不在窗口里：不请求宿主继续，直接弹卡片');
      if (cardC && !cardC.includes(sidOld)) {
        assert((await activeId()) === sidB, '8d 自动切换关着：没有切到那个会话，还停在原来打开的第二个会话上（实际当前 ' + String(await activeId()).slice(0, 13) + '）');
        assert(cardC.includes(BUSY_MSG), '8d 卡片写明失败原因（实际 ' + String(cardC).replace(/\n/g, ' ').slice(0, 60) + '）');
        assert((await stubCalls()).filter((c) => c.sessionId === sidC).length === 0, '8d 没有为它请求过宿主的继续（/ac-continue 调用 0 次）');
        // 装了 xev 的话另开一个窗口抢走输入焦点，核对窗口没有焦点时也能发（用户切到别的窗口去了的情况）
        let evProc = null;
        let zWin = '';
        let unfocused = false;
        try {
          evProc = spawn('xev', ['-geometry', '300x200+40+40'], { stdio: 'ignore', env: { ...process.env, DISPLAY } });
          evProc.on('error', () => { evProc = null; });
          const evWin = await waitFor(() => { try { return xdo('search', '--onlyvisible', '--name', 'Event Tester').split('\n')[0]; } catch { return ''; } }, { timeoutMs: 6000, stepMs: 300, label: 'xev 窗口' }).catch(() => '');
          try { zWin = xdo('search', '--onlyvisible', '--classname', 'zcode').split('\n')[0]; } catch { zWin = ''; }
          if (evWin && zWin) {
            xdo('windowfocus', evWin);
            await sleep(700);
            unfocused = (await cdp.evalJs('document.hasFocus()')) === false;
          }
        } catch { /* 没装 xev：只测有焦点的 */ }
        console.log('  诊断: 点“继续”之前页面' + (unfocused ? '没有' : '有') + '焦点' + (evProc && !unfocused ? '（没能用 xev 抢走焦点）' : ''));
        const clickAt = Number(await cdp.evalJs('Date.now()'));
        await clickCardButton(SP_REASON, '继续');
        const logC = await waitFor(() => findLog((e) => e.sessionId === sidC && e.path === 'in-page' && /卡片按钮/.test(String(e.result || ''))), { timeoutMs: 20000, stepMs: 500, label: '8d 卡片上的继续发出' }).catch(() => null);
        if (unfocused) { try { xdo('windowfocus', zWin); } catch { /* 窗口没了 */ } }
        if (evProc) { try { evProc.kill(); } catch { /* 已退出 */ } }
        assert(Boolean(logC), '8d 点卡片上的“继续”：切到那个会话，在它的输入框里发了“继续”' + (unfocused ? '（窗口没有焦点时也一样）' : '') + '（实际 ' + JSON.stringify(logC && logC.result) + '）');
        // 配置里写的是 2500：切过去之后先等够这个时间才读写输入框，所以从点卡片到点发送不少于 2500 毫秒
        const sendsC = await guardClicks();
        const gapC = sendsC.length ? sendsC[sendsC.length - 1].at - clickAt : -1;
        assert(gapC >= 2500, '8d 配置项 inPageSettleMs: 2500 在页面里生效：点卡片上的“继续”到点发送隔了 ' + gapC + ' 毫秒（不少于 2500）');
        assert((await activeId()) === sidC, '8d 当前打开的会话切过去了（卡片上点的，不切回）');
        const textC = await composerText();
        assert(textC === '继续', '8d 输入框里写入的是“继续”（实际 ' + JSON.stringify(textC) + '）');
        assert((await guardClicks()).length === 2, '8d 发送按钮又被点了一次（共 2 次，都被拦下；实际 ' + (await guardClicks()).length + ' 次）');
        assert((await stubCalls()).filter((c) => c.sessionId === sidC).length === 0, '8d 始终没有向宿主发继续请求');
        const stC = await helper('/ac-state');
        const recC = (stC.sessions || {})[sidC];
        assert(Boolean(recC) && recC.failures === 1 && recC.sentFor === failedC, '8d 宿主记下一次继续，对上这次失败的时间（实际 ' + JSON.stringify(recC || null) + '）');
        assert(Array.isArray(stC.inPage) && stC.inPage.includes(sidC), '8d /ac-state 把第三个会话列进“只能在窗口里继续”的清单（实际 ' + JSON.stringify(stC.inPage).slice(0, 80) + '）');
        assert(!(await cardTexts()).some((t) => t.includes(SP_REASON)), '8d 继续发出后这张卡片撤掉了');
      }
      // 设置改回默认（自动切换开着）。注入层的配置缓存 30 秒、看门狗 60 秒一轮：下一轮一定读到新设置
      const cfgOn = await helper('/auto-continue', { method: 'POST', body: { config: { inPageAutoSwitch: true, inPageSettleMs: 800 } } });
      assert(cfgOn && cfgOn.ok && readAcConfig().inPageAutoSwitch === true, '设置改回默认，配置文件里记下 inPageAutoSwitch: true');
      assert(readAcConfig().inPageSettleMs === 800, '等待时间改回默认的 800，配置文件里记下 inPageSettleMs: 800（实际 ' + JSON.stringify(readAcConfig().inPageSettleMs) + '）');
      // 8d 停在第三个会话上：清掉输入框里没发出去的“继续”，切回第二个会话，让它回到“不在窗口里”
      await clearComposer(); // 当前打开的是第三个会话
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidB}"]').click()`);
      await waitFor(async () => (await activeId()) === sidB, { timeoutMs: 10000, stepMs: 200, label: '切回第二个会话' });
      await sleep(1200);

      // 8c：会话不在窗口里、设置里开着自动切换（默认）。另造一次失败，下一轮看门狗（最多 60 秒后）切到
      // 第三个会话、在它的输入框里写“继续”、点发送（被拦下），等界面接住发送（最多 2 秒），再切回第二个会话。
      // 清空输入框发的是真实按键；注入层在用户正在输入时不切（停止按键 3 秒后才切），这里离下一轮
      // 看门狗还有几十秒，不受影响
      const failedC3 = writeBusyFailure(sidC, 'turn_ui_sp_c3', 4);
      const logC3 = await waitFor(() => findLog((e) => e.sessionId === sidC && e.path === 'in-page' && /自动切到会话窗口发送/.test(String(e.result || ''))), { timeoutMs: 80000, stepMs: 500, label: '8c 自动切换发出' }).catch(() => null);
      assert(Boolean(logC3), '8c 会话不在窗口里、自动切换开着：自动切过去，在它的输入框里发了“继续”（实际 ' + JSON.stringify(logC3 && logC3.result) + '）');
      const backOk = await waitFor(async () => (await activeId()) === sidB, { timeoutMs: 10000, stepMs: 200, label: '8c 切回第二个会话' }).then(() => true).catch(() => false);
      assert(backOk, '8c 发完切回原来打开的第二个会话（实际当前 ' + String(await activeId()).slice(0, 13) + '）');
      assert(!(await cardTexts()).some((t) => t.includes(SP_REASON)), '8c 没有弹卡片');
      assert((await stubCalls()).filter((c) => c.sessionId === sidC).length === 0, '8c 没有向宿主发继续请求');
      assert((await guardClicks()).length === 3, '8c 发送按钮被点了一次（共 3 次，都被拦下；实际 ' + (await guardClicks()).length + ' 次）');
      const stC3 = await helper('/ac-state');
      const recC3 = (stC3.sessions || {})[sidC];
      assert(Boolean(recC3) && recC3.failures === 2 && recC3.sentFor === failedC3, '8c 宿主又记下一次继续，对上这次失败的时间（实际 ' + JSON.stringify(recC3 || null) + '）');
      // 切过去看一眼：第三个会话的输入框里留着“继续”（点击被拦下，没发出去）。看完清掉，切回第二个会话
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidC}"]').click()`);
      await waitFor(async () => (await activeId()) === sidC, { timeoutMs: 10000, stepMs: 200, label: '打开第三个会话' });
      await sleep(1200);
      const textC3 = await composerText();
      assert(textC3 === '继续', '8c 第三个会话的输入框里写入的是“继续”（实际 ' + JSON.stringify(textC3) + '）');
      try { await cdp.shot(join(ROOT, 'start-plan-auto-switch.png')); } catch { /* 截图失败不影响结论 */ }
      await clearComposer();
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidB}"]').click()`);
      await waitFor(async () => (await activeId()) === sidB, { timeoutMs: 10000, stepMs: 200, label: '切回第二个会话' });
      await sleep(800);

      // 点了发送、90 秒内没有回合（点击被拦下，本来就不会有）：补记一次失败并弹卡片告诉用户。
      // 8a 的发送最早，第一张是第二个会话的。卡片说明里只有错误原文（标题已经说清没接上），
      // 这里按原文找卡片：8a 那张写的是横幅正文，8c 那张写的是日志里的失败原因
      const cardNt = await waitCard(BANNER_TEXT, 110000, '没跑回合的卡片');
      assert(cardNt !== '', '点了发送但 90 秒内没有回合：弹出卡片');
      if (cardNt) {
        // 卡片上的失败原因写的是横幅正文（横幅那条路带过来的是横幅上的文字，不是日志里供应商的原话）
        // 标题的取法和产品一致：取行内截断类标题元素，兜底首行。整行 textContent 会把标题和
        // 相对时间直接拼起来，截 30 字后跟卡片上的标题对不上（2026-12-07 实测）
        const titleB = await cdp.evalJs(`(() => {
          const row = document.querySelector('[data-testid="task-item-${sidB}"]');
          if (!row) return '';
          const tEl = row.querySelector('[class*="truncate"]');
          const text = ((tEl ? tEl.textContent : (row.innerText || '').split('\\n')[0]) || '').trim();
          return text.length > 30 ? text.slice(0, 30) + '…' : text;
        })()`);
        assert(cardNt.includes(titleB) && cardNt.includes(BANNER_TEXT) && cardNt.includes('自动继续失败'), '没跑回合的卡片写明是哪个会话、为什么失败（实际 ' + cardNt.slice(0, 60).replace(/\n/g, ' ') + '）');
        const stNt = await helper('/ac-state');
        const recNt = (stNt.sessions || {})[sidB];
        assert(Boolean(recNt) && recNt.failures === 2 && recNt.sentFor === '', '没跑回合算一次失败（共 2 次），这次失败允许重试（实际 ' + JSON.stringify(recNt || null) + '）');
        assert((await guardClicks()).length === 3, '没有重复点发送');
        assert((await stubCalls()).filter((c) => c.sessionId === sidB).length === 0, '没跑回合也没有改成另起进程去继续');
        await clickCardButton(BANNER_TEXT, '知道了');
        await sleep(1200);
      }
      // 8c 那次发送同样没有回合：再补记一次失败、再弹一张卡片，关掉
      const moreNt = await waitCard(BUSY_MSG, 100000, '8c 没跑回合的卡片');
      assert(moreNt !== '', '8c 点了发送但 90 秒内没有回合：弹出卡片');
      if (moreNt) {
        const stMore = await helper('/ac-state');
        const recMore = (stMore.sessions || {})[sidC];
        assert(Boolean(recMore) && recMore.failures === 3 && recMore.sentFor === '', '8c 没跑回合也算一次失败（共 3 次）（实际 ' + JSON.stringify(recMore || null) + '）');
        assert((await guardClicks()).length === 3, '8c 没跑回合也没有重复点发送');
        await clickCardButton(BUSY_MSG, '知道了');
        await sleep(1200);
      }
      // 收尾：清掉输入框里没发出去的“继续”，切回第一个会话
      await clearComposer(); // 当前打开的是第二个会话
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidFirst}"]').click()`);
      await waitFor(async () => (await activeId()) === sidFirst, { timeoutMs: 10000, stepMs: 200, label: '切回第一个会话' });
      await sleep(1200);
    } finally {
      setStartPlanModel([sidB, sidC], false);
      removeBusyFailures();
      // 没发出去的“继续”应用会按会话保存，留到下一轮开场就是“输入框不是空的”（见文件头第 6 条）
      try { await clearComposer(); } catch { /* 清不掉就留给下一轮开场处理 */ }
    }
  }

  // —— 场景 9：截断续写（DOM 造一行被截断的回复） ——
  // 判定条件（brokenTail）：最后一行是 assistant、文本 ≥300 字符、代码围栏数为奇数
  // 或结尾是省略号。这里造一行同时满足两个条件，确保真被识别。
  // 在第一个会话上做（上一个场景收尾时已经切回它）：它没有 Start Plan 的模型选择记录，走另起进程
  writeConfig({ maxConsecutive: 5 });
  await sleep(3500); // 等配置缓存（3 秒）过期

  const truncInjected = picked === 'clicked' ? await cdp.evalJs(`(() => { try {
    const rows = [...document.querySelectorAll('[data-testid^="v4-row-"]')];
    if (!rows.length) return 'no-rows';
    // 复刻最后一行的标签与类，插到它后面，保证 brokenTail 选中它
    const last = rows[rows.length - 1];
    const clone = last.cloneNode(false);
    // 保证含 assistant（brokenTail 只认这一类）、清掉曾经处理过的标记
    if (!String(clone.className || '').includes('assistant')) clone.className = (last.className || '') + ' assistant';
    clone.removeAttribute('data-zcodepro-ac');
    clone.setAttribute('data-ac-test-trunc', '1'); // 清理时按这个标记删，不靠类名拼字符串
    // 长文本 + 未闭合的代码围栏 + 省略号结尾
    const body = Array.from({ length: 40 }, (_, i) => '第 ' + (i + 1) + ' 行：这是一段用来触发截断续写判定的长文本内容。').join('\\n');
    // 反引号在模板串里转义容易出错，用字符码拼（96 = 反引号）
    const bt = String.fromCharCode(96);
    clone.textContent = body + '\\n\\n' + bt + bt + bt + 'js\\nfunction unfinished() {\\n  // 围栏没有闭合\\n...';
    last.parentNode.insertBefore(clone, last.nextSibling);
    return 'injected';
  } catch (e) { return 'ERR: ' + (e && e.message) + ' | ' + (e && e.stack || '').slice(0, 200); } })()`) : 'skipped';
  assert(truncInjected === 'injected', '已造出一行被截断的回复（' + truncInjected + '）');
  if (truncInjected !== 'injected') {
    console.log('  诊断: 没有可用的会话行，跳过截断检测断言');
  }

  // 判定函数应能看到它；注入层下一轮扫描会发截断续写（已桩，不会真起进程）
  if (truncInjected === 'injected') {
  const truncDetected = await cdp.evalJs(`(() => {
    const rows = [...document.querySelectorAll('[data-testid^="v4-row-"]')];
    const last = rows[rows.length - 1];
    if (!last) return 'no-rows';
    const text = (last.innerText || '').trim();
    const bt = String.fromCharCode(96);
    const fences = (text.match(new RegExp(bt + bt + bt, 'g')) || []).length;
    return JSON.stringify({ isAssistant: last.className.includes('assistant'), len: text.length, fences });
  })()`);
  const truncInfo = JSON.parse(truncDetected);
  assert(truncInfo.isAssistant && truncInfo.len >= 300 && truncInfo.fences % 2 === 1,
    '截断判定条件满足（assistant=' + truncInfo.isAssistant + ', 长度=' + truncInfo.len + ', 围栏=' + truncInfo.fences + '）');

  // 等注入层发出截断续写（2 秒一轮扫描）
  const truncSent = await waitFor(async () => {
    const calls = await cdp.evalJs('JSON.stringify((window.__acStub && window.__acStub.calls) || [])');
    const arr = JSON.parse(calls);
    return arr.find((c) => String(c.text || '').includes('截断')) || null;
  }, { timeoutMs: 30000, stepMs: 1500, label: '截断续写发出' }).catch(() => null);
  assert(truncSent !== null, '截断续写已发出（桩收到调用）');
  if (truncSent) {
    assert(String(truncSent.text).length > 20, '截断续写用的是专门的提示词（不是"继续"），长度 ' + String(truncSent.text).length);
  }
  // 记录里应有 truncation 类型的条目。要看的是“发出去了”的那条：被上限挡住时写的
  // 也是 truncation 类型（result 是 hourly-cap），只看类型会把没发出去也算成通过。
  // 记录是发出去不等结果地写的（logEntry 不 await），桩收到调用时记录可能还没落盘：
  // 等它出现，别只读一次（2026-12-07 实测读早了一次，断言误报）
  const hasTruncLog = await waitFor(async () => {
    const truncLog = await helper('/ac-log');
    return (truncLog.entries || []).some((e) => e.kind === 'truncation' && /sent/.test(String(e.result || '')));
  }, { timeoutMs: 15000, stepMs: 500, label: 'truncation 发出记录' }).catch(() => false);
  assert(hasTruncLog, '自动继续记录里有 truncation 类型的发出记录');
  }

  // 清掉造出来的行，避免影响后续
  await cdp.evalJs(`(() => {
    const el = document.querySelector('[data-ac-test-trunc="1"]');
    if (el) el.remove();
  })()`);

  // —— 存证截图 —— //
  try {
    await cdp.shot(join(ROOT, 'final.png'));
  } catch { /* 截图失败不影响结论 */ }

  // —— 清理 —— //
  try { run('pkill', ['-f', `remote-debugging-port=${CDP_PORT}`]); } catch { /* 已退出 */ }
  try { process.kill(-injector.pid, 'SIGTERM'); } catch { /* 已退出 */ }
  try { run('pkill', ['-x', 'twm']); } catch { /* 已退出 */ }
  try { run('pkill', ['-f', `Xvfb ${DISPLAY}`]); } catch { /* 已退出 */ }
  try { console.log('  收尾停掉测试实例留下的进程 ' + (await stopTestDataRootProcesses()) + ' 个'); } catch { /* 读 /proc 失败不影响结论 */ }

  console.log('');
  console.log(`通过 ${passed}，失败 ${failed}`);
  console.log('截图与日志: ' + ROOT);
  console.log('注意：数据根含凭据拷贝，确认结论后请手动 rm -rf ' + ROOT);
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error('测试异常：', (err && err.stack) || err);
  removeBusyFailures();
  try { run('pkill', ['-f', `remote-debugging-port=${CDP_PORT}`]); } catch { /* ignore */ }
  try { run('pkill', ['-x', 'twm']); } catch { /* ignore */ }
  try { run('pkill', ['-f', `Xvfb ${DISPLAY}`]); } catch { /* ignore */ }
  try { await stopTestDataRootProcesses(); } catch { /* ignore */ }
  process.exit(1);
});
