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
//      2026-12-13 起注入层不再调用 /ac-continue（继续都在会话窗口里发），宿主那边 2026-12-14
//      也去掉了这个接口。桩留着有两个用处：万一注入层又去调它，各场景里“调用 0 次”的断言会当场
//      失败；页面每查一次 /ac-stuck 它记下时刻，场景 8 靠它避开看门狗的下一轮。
//   2. 参数调到最快（起步 0 秒、倍数 1、上限 2、无响应 5 分钟）。整轮跑下来十来分钟（切过去之前多了 15 秒倒计时，三次发送各要等 90 秒核对），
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
//   8. 场景 8e（目标会话的行不在页面里：项目折着，或它排在“显示更多”后面）可以单独跑：
//      AC_UI_REVEAL_ONLY=1 node scripts/test-auto-continue-ui.mjs。整套要五六分钟，虚拟屏有时
//      中途卡死（2026-12-12 实测卡在按键事件上，原因没查到），走不到后面的场景；这个场景的前提
//      由它自己安排，不依赖前面的场景，也不发真实按键。
//   9. 点发送被拦下之后，拦截的代码隔 200 毫秒替应用把输入框清空：应用是发送被接受之后才清的，
//      点击被拦下它不会做。不替它清的话，注入层等 8 秒判成“没发出去”，发完放回草稿这一步
//      （场景 8f 要测的）走不到。所以“输入框里写入了继续”看拦截记下的点之前输入框里的字，
//      点完之后输入框是空的。
//  10. 场景 8f（当前打开的会话有草稿时出失败横幅：倒计时卡 → 发“继续” → 草稿原样放回；点取消
//      不动草稿）可以单独跑：AC_UI_DRAFT_ONLY=1 node scripts/test-auto-continue-ui.mjs。
//      两个小场景各用一个会话（同一个会话点过取消之后要隔一个重发窗口才再处理），也不发真实按键。
//
// 用法：node scripts/test-auto-continue-ui.mjs
// 退出码 0 = 全过。截图与日志留在 $ROOT（默认 /var/tmp/zcp-ac-ui）。

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, openSync, appendFileSync } from 'node:fs';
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

// 桩：只劫 /ac-continue，记下调用。宿主已经没有这个接口，注入层也不调它：记下的调用数在各个
// 场景里都应当是 0。会话号以 sess_uitest_sp_ 开头时回 400 的那一段是 2026-12-13 之前的样子
//（宿主当时拒绝为 Start Plan 会话另起继续进程），现在不会有请求走到那里，留着只为不改桩的形状。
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

// 点发送的拦截：window 的捕获阶段，只拦发送按钮的点击，别的点击照常。装过就不重装。
// 记下点击的时刻、是哪个按钮、点之前输入框里的字（“输入框里写入了继续”看这个：点完之后输入框
// 被清空，事后读不到）。拦下之后隔 200 毫秒替应用把输入框清空，原因见文件头第 9 条
const GUARD_ARM_JS = `(() => {
  if (window.__acGuard) return 'kept';
  window.__acGuard = { clicks: [], targets: new Set(['v4-composer-send']) };
  window.__acGuard.listener = (e) => {
    const btn = e.target instanceof Element ? e.target.closest('button') : null;
    if (!btn || !window.__acGuard.targets.has(btn.getAttribute('data-testid') || '')) return;
    const input = document.querySelector('[data-testid="v4-composer-input"]');
    let text = '';
    try { text = String(input && input.__zcodeLexicalInputE2E ? input.__zcodeLexicalInputE2E.getText() : (input ? input.textContent : '')); } catch { text = ''; }
    window.__acGuard.clicks.push({ at: Date.now(), testid: btn.getAttribute('data-testid'), text });
    e.stopImmediatePropagation();
    e.preventDefault();
    setTimeout(() => {
      const i = document.querySelector('[data-testid="v4-composer-input"]');
      try { if (i && i.__zcodeLexicalInputE2E) i.__zcodeLexicalInputE2E.setText(''); } catch { /* 清不掉就算了 */ }
    }, 200);
  };
  window.addEventListener('click', window.__acGuard.listener, true);
  return 'armed';
})()`;

// 卡片和设置页上的几句文案直接取中文语言文件里的原句（测试实例是中文界面），免得文案改了测试还拿着旧句子。
// zhText 读单引号的值，zhLabel 读双引号的值。定义在最外层：场景 8f 单独跑时（还没走到设置页那一段）也要用
const zhSrc = readFileSync(join(REPO, 'src', 'inject', 'locales', 'zh.js'), 'utf8');
const zhText = (key) => {
  const m = new RegExp(`\\b${key}:\\s*'((?:\\\\.|[^'\\\\])*)'`).exec(zhSrc);
  return m ? m[1].replace(/\\'/g, "'") : '';
};
const zhLabel = (key) => {
  const m = new RegExp(`\\b${key}:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(zhSrc);
  return m ? JSON.parse('"' + m[1] + '"') : '';
};
// 单引号、双引号的值都能读
const zhAny = (key) => zhText(key) || zhLabel(key);
// 设置侧边栏的一级页与“自动继续”二级页文案同样从中文语言文件读，文案改名后测试仍能点到
const SETTINGS_BEHAVIOR_LABEL = zhAny('tabBehavior');
const SETTINGS_AC_SUB_LABEL = zhAny('tabAutoContinue');
// 隔离数据根里当前的自动继续配置（设置页和注入层都是写这个文件）
const readAcConfig = () => JSON.parse(readFileSync(join(DATA, 'auto-continue.json'), 'utf8'));

// 测试造的失败横幅的正文（带“繁忙”，算繁忙类失败）
const MODULE_BANNER_TEXT = '当前系统繁忙，请更换模型、切换到 Coding Plan 订阅，或稍后再试。';
// 造、放开、撤掉测试造的失败横幅。cdp 是连着页面的客户端。
// 应用自己的横幅（应用包里的 P0t 组件）画在输入框区域里、隐藏的文件选择框后面，结构是
// div.mb-6 > div.flex > div[data-testid=chat-error-banner]，这里照这个结构造。
// 先带着处理标记：横幅扫描只找没标记的横幅，等别的准备做好之后再放开。每次造一张新的，
// 前面那张（处理过的、点过取消的）不受影响
const bannerTools = (cdp) => ({
  inject: () => cdp.evalJs(`(() => {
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
    text.textContent = ${JSON.stringify(MODULE_BANNER_TEXT)};
    line.appendChild(text);
    banner.appendChild(line);
    center.appendChild(banner);
    wrap.appendChild(center);
    region.insertBefore(wrap, region.children[1] || null);
    return 'injected';
  })()`),
  // 放开（撤掉处理标记）
  release: () => cdp.evalJs(`(() => { const b = document.querySelector('[data-ac-test-banner] [data-testid="chat-error-banner"]'); if (b) b.removeAttribute('data-zcodepro-ac'); return Boolean(b); })()`),
  // 撤掉测试造的横幅
  removeAll: () => cdp.evalJs(`(() => { for (const w of document.querySelectorAll('[data-ac-test-banner]')) w.remove(); })()`),
});

function writeConfig(patch) {
  const base = {
    enabled: true,
    continueText: '',
    // 最快节奏：起步 0 秒、倍数 1，失败后立刻续（节奏档名 2026-12-14 去掉了，直接填两个数字）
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

// 读隔离数据根里侧栏的任务索引库：每个没归档、没删除的会话属于哪个项目、用的是哪个模型，
// 按更新时间从新到旧排（侧栏里项目下的会话大致按这个顺序排）。只收会话库里也有的会话。
// 放在子进程里做，原因同 setStartPlanModel
function readTasksIndex() {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const [idxFile, dbFile] = process.argv.slice(1);
    const idx = new DatabaseSync(idxFile, { readOnly: true });
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const known = new Set(db.prepare('select id from session').all().map((r) => r.id));
      const rows = idx.prepare('select task_id, project_id, workspace_path, model, title, updated_at from tasks where archived = 0 and deleted = 0 order by updated_at desc').all();
      console.log(JSON.stringify(rows.filter((r) => known.has(r.task_id)).map((r) => ({ taskId: r.task_id, projectId: r.project_id || '', workspacePath: r.workspace_path || '', model: r.model || '', title: r.title || '' }))));
    } finally { idx.close(); db.close(); }
  `;
  return JSON.parse(run(process.execPath, ['--no-warnings', '-e', script, join(DATA, 'v2', 'tasks-index.sqlite'), join(DATA, 'cli', 'db', 'db.sqlite')]));
}

// 隔离数据根的供应商配置里有哪些供应商：会话用的模型属于其中之一时，测试实例里这个会话的
// 发送按钮才会启用
function providerIds() {
  try {
    const pc = JSON.parse(readFileSync(join(DATA, 'v2', 'provider_config.json'), 'utf8'));
    const rules = pc?.config?.providerConfigRules?.providerRules;
    return (Array.isArray(rules) ? rules : []).map((r) => r && r.providerId).filter((x) => typeof x === 'string' && x);
  } catch { return []; }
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
  cfg.features = {
    ...(cfg.features || {}),
    autoUpdatePlugins: false,
    autoUpdateSelf: false,
    idleReclaim: false,
    sandboxReclaim: false,
  };
  cfg.proxyChainEnabled = false;
  cfg.devMode = false;
  writeFileSync(join(DATA, 'zcodepro.json'), JSON.stringify(cfg, null, 2));
  writeConfig({});
  // 清空日志目录：扫描只看我们造的失败
  rmSync(join(DATA, 'cli', 'log'), { recursive: true, force: true });
  mkdirSync(join(DATA, 'cli', 'log'), { recursive: true });
  // 上一轮被中途停掉时，场景 8 临时写进会话库的“当前选的模型是 Start Plan”记录还留着（那个场景的
  // 收尾没跑到）：再打开那两个会话会显示“选择模型”，发送按钮不启用（2026-12-13 实测）。每轮开头先清掉
  try {
    run(process.execPath, ['--no-warnings', '-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1], { timeout: 5000 });
      try { db.prepare("delete from session_entry where id like '%:runtime-model-selection-zcodepro-uitest'").run(); } finally { db.close(); }
    `, join(DATA, 'cli', 'db', 'db.sqlite')]);
  } catch { /* 会话库还没建出来（第一次运行）就不用清 */ }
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
  // 上一轮测试留在各会话输入框里的“继续”（写了之后发送按钮一直不可点、没被替应用清空的那种）：
  // 应用按会话把它存在页面的 localStorage 里，留着的话这些会话不能再当目标（2026-12-13 实测 21 个会话
  // 存着文字，其中 18 个正好是“继续”，8e-2 因此一个目标都挑不到）。只清文字正好是“继续”的那几个
  //（只可能是自动继续写进去的），别的草稿不动。应用每次读写草稿都现读 localStorage，没打开的会话
  // 直接改存储就生效；正开着的那个会话输入框里还显示着，用编辑器接口清掉
  {
    const cleaned = await cdp.evalJs(`(() => {
      let scopes = 0;
      for (const k of Object.keys(localStorage).filter((x) => x.startsWith('zcode-v4-composer-drafts:v1:'))) {
        try {
          const v = JSON.parse(localStorage.getItem(k));
          let changed = false;
          for (const sid of Object.keys((v && v.scopes) || {})) {
            if (/^(继续)+$/.test(String((v.scopes[sid] && v.scopes[sid].text) || '').trim())) { delete v.scopes[sid]; changed = true; scopes += 1; }
          }
          if (changed) localStorage.setItem(k, JSON.stringify(v));
        } catch { /* 这一份坏了就不动它 */ }
      }
      let active = '';
      try {
        const i = document.querySelector('[data-testid="v4-composer-input"]');
        active = String(i.__zcodeLexicalInputE2E.getText() || '').trim();
        if (/^(继续)+$/.test(active)) { i.__zcodeLexicalInputE2E.setText(''); active = '已清'; }
      } catch { /* 输入框还没画出来 */ }
      return JSON.stringify({ scopes, active });
    })()`);
    const cleanedInfo = JSON.parse(cleaned);
    console.log('清掉上一轮留下的“继续”：' + cleanedInfo.scopes + ' 个会话存的，正开着的输入框' + (cleanedInfo.active ? cleanedInfo.active : '是空的'));
  }
  // 直接调宿主接口改自动继续配置之后，替设置页派发一次“配置变了”的事件。页面的自动继续配置缓存
  // 30 秒：设置页保存时会派发这个事件把缓存作废，直接调接口不会。不派发的话，只要接口调用之前
  // 30 秒内页面刚读过一次配置，之后到缓存过期为止页面读到的都还是旧值——2026-12-14 实测：8d 把
  // “继续后切回”关掉之后马上改回来，8c 的倒计时卡仍按旧值写成“发完停在那”，发完也没有切回
  const postAcConfig = async (config) => {
    const res = await helper('/auto-continue', { method: 'POST', body: { config } });
    await cdp.evalJs('window.dispatchEvent(new CustomEvent("zcodepro:config-changed")), true');
    return res;
  };
  // 别的功能的右下角卡片（代理链巡检、插件更新……）一出来就点掉。测试实例的数据根是从真实数据根
  // 拷来的，这些提示照常弹；右下角同时只放一张卡片，它们占着的时候自动继续的卡片只能排队
  //（2026-12-13 实测：一轮里“代理链巡检发现异常”那张正好占着右下角，无响应卡片的几条断言读到了它）。
  // 认自动继续自己的卡片靠文字：标题是“自动继续失败”，或者带着“无响应”
  await cdp.evalJs(`(() => {
    const ours = (t) => /自动继续失败|无响应/.test(t);
    const closeForeign = () => {
      for (const c of document.querySelectorAll('.zcodepro-corner-card')) {
        if (ours(c.innerText || '')) continue;
        const x = c.querySelector('button[aria-label="关闭"]');
        if (x) x.click();
      }
    };
    window.__closeForeign = new MutationObserver(closeForeign);
    window.__closeForeign.observe(document.body, { childList: true, subtree: true });
    closeForeign();
    return 'armed';
  })()`);
  assert((await cdp.evalJs('window.__acStub ? "ok" : "no"')) === 'ok', '桩已安装（/ac-continue 不再起真实模型进程）');

  const helperToken = await cdp.evalJs('(window.__ZCODEPRO__||{}).token');
  const helper = (path, opt = {}) => fetch(`http://127.0.0.1:${HELPER_PORT}${path}`, {
    method: opt.method || 'GET',
    headers: { 'Content-Type': 'application/json', 'X-ZCodePro-Token': helperToken },
    body: opt.body ? JSON.stringify(opt.body) : undefined,
    signal: AbortSignal.timeout(10000),
  }).then((r) => r.json());
  // 自动继续记录要整份读。宿主的这个接口是分页的，不带参数只给最新 10 条（2026-12-13 整套测试实测：
  // 到场景 8f 时记录有 20 条，场景 8 处理过的那个会话的记录排在第 8 条，没读到，被当成没用过的会话
  // 挑了去点“取消”，结果不弹卡——那个会话已经弹过“没跑回合”的卡片，本页内不再自动继续）
  const acLog = () => helper('/ac-log?limit=200');
  // 这次运行里前面的场景已经让自动继续处理过的会话（发过、弹过卡）。后面的场景挑会话时不用它们：
  // 弹过“没跑回合”卡片的会话本页内不再自动继续，在它身上等不到倒计时卡
  const handledSessions = new Set();

  // 造、放开、撤掉测试造的失败横幅（场景 8、8f 用）
  const { inject: injectBusyBanner, release: releaseBanner, removeAll: removeTestBanners } = bannerTools(cdp);

  // 收尾：停掉第二实例和它带起来的进程，打印汇总。整套跑完和只跑场景 8e 都从这里收尾
  async function finish() {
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

  // 点发送的拦截装好了没有、管不管用（场景 8e、8f 用）。没装就装上，并拿输入框右下角选模型的
  // 按钮试一下：点击被拦下时弹层不该出来。返回装拦截之前已经记下的点击数（整套跑的时候是前面的
  // 场景点的）；拦截不管用时返回 null——“继续”会真的发出去（测试实例的会话是从真实数据根拷来的），
  // 不能往下跑。整套跑的时候场景 8 已经装过、核对过，这里只确认它还在。
  // 那个按钮要等它可点再点：会话刚打开、模型还没解析出来时它是不可点的，对它调 click() 不会
  // 派发事件，探查会误判成“没拦住”（2026-12-06 实测）；第一次没记到就等它可点再试一次
  async function ensureGuard(tag) {
    const clicksNow = async () => JSON.parse(await cdp.evalJs('JSON.stringify((window.__acGuard && window.__acGuard.clicks) || [])')).length;
    let sendBase = await clicksNow();
    if ((await cdp.evalJs('Boolean(window.__acGuard)')) !== true) {
      await cdp.evalJs(GUARD_ARM_JS);
      sendBase = 0;
      const triggerState = () => cdp.evalJs(`(() => {
        const b = document.querySelector('[data-testid="chat-model-select-trigger"]');
        return { exists: Boolean(b), disabled: b ? b.disabled === true || b.hasAttribute('disabled') || b.getAttribute('aria-disabled') === 'true' : null };
      })()`);
      const waitClickable = () => waitFor(async () => { const s = await triggerState(); return s.exists && !s.disabled; }, { timeoutMs: 15000, stepMs: 300, label: '选模型按钮可点' }).then(() => true).catch(() => false);
      let probe = { clicks: 0, panel: false };
      for (let attempt = 0; attempt < 2 && !(probe.clicks === 1 && !probe.panel); attempt += 1) {
        const ready = await waitClickable();
        if (!ready) console.log('  诊断: ' + tag + ' 选模型按钮一直不可点，探查不了拦截管不管用');
        await cdp.evalJs(`window.__acGuard.targets.add('chat-model-select-trigger')`);
        await cdp.evalJs(`document.querySelector('[data-testid="chat-model-select-trigger"]').click()`);
        await sleep(800);
        probe = JSON.parse(await cdp.evalJs(`JSON.stringify({ clicks: window.__acGuard.clicks.length, panel: Boolean(document.querySelector('[data-testid="composer-model-panel"]')) })`));
        await cdp.evalJs(`window.__acGuard.targets.delete('chat-model-select-trigger'); window.__acGuard.clicks.length = 0;`);
      }
      // 拦截没弄清之前不往下跑。弹层没被拦住时也不去按 Esc（按键事件会让虚拟屏卡住），直接停
      assert(probe.clicks === 1 && !probe.panel, tag + ' 点发送前的拦截管用：点击被拦在 window 捕获阶段，界面收不到（实际 ' + JSON.stringify(probe) + '）');
      if (!(probe.clicks === 1 && !probe.panel)) return null;
    }
    return sendBase;
  }

  // —— 场景 8e：目标会话的行不在页面里 → 自动切过去之前只展开它所属的那一个分区 ——
  // 侧栏里一个项目只显示最近 5 个会话（每点一次“显示更多”多显示 5 个），项目折起时一个都不显示。
  // 两个小场景：
  //   8e-1 项目开着、会话排在“显示更多”后面：只点它那个分区的“显示更多”，展开着的项目不增不减
  //   8e-2 项目折着（开着的由场景折起来，本来就折着的不动）、会话展开后也不在前 5 个：先展开它，再点“显示更多”，
  //         展开着的项目只多它这一个
  // 前提都由场景自己安排，所以它在场景 8 之后跑、或者单独跑（AC_UI_REVEAL_ONLY=1）都行。
  // 点发送一律被拦下。不发真实按键（2026-12-12 实测整套测试跑到场景 8 时虚拟屏卡死在按键事件上，
  // 原因没查到）；目标会话输入框里没发出去的“继续”由拦截的代码替应用清掉（见 GUARD_ARM_JS）
  async function scenarioReveal() {
    const activeId = () => cdp.evalJs(`(() => {
      const p = document.querySelector('[data-session-id]')?.getAttribute('data-session-id') || '';
      if (/^(?:sess|session)_/.test(p)) return p;
      const k = document.querySelector('[data-task-item-key].bg-selected')?.getAttribute('data-task-item-key') || '';
      return k.includes(':') ? k.slice(k.lastIndexOf(':') + 1) : k;
    })()`);
    // 侧栏现状：每个项目分区开没开、带不带“显示更多”、显示出哪些会话的行；open 是开着的分区（排过序）
    const sidebar = async () => JSON.parse(await cdp.evalJs(`JSON.stringify((() => {
      const secs = [...document.querySelectorAll('section[data-project-id]')].map((s) => ({
        pid: s.getAttribute('data-project-id'),
        name: s.getAttribute('data-project-name'),
        state: s.getAttribute('data-state'),
        more: Boolean(s.querySelector('[data-task-list-show-more]')),
        rows: [...s.querySelectorAll('[data-testid^="task-item-"]')].map((r) => (r.getAttribute('data-testid') || '').slice('task-item-'.length)),
      }));
      return { secs, open: secs.filter((s) => s.state === 'open').map((s) => s.pid).sort() };
    })())`));
    const guardClicks = async () => JSON.parse(await cdp.evalJs('JSON.stringify((window.__acGuard && window.__acGuard.clicks) || [])'));
    const logsFor = async (sid) => { const r = await acLog(); return (r.entries || []).filter((e) => e.sessionId === sid).map((e) => String(e.result || '')); };
    const findLog = (sid, re) => acLog().then((r) => (r.entries || []).find((e) => e.sessionId === sid && re.test(String(e.result || ''))) || null);
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

    // 要有一个“当前打开的会话”：自动继续是从它切过去、发完再切回来
    let active0 = await activeId();
    if (!active0) {
      await cdp.evalJs(`document.querySelector('[data-testid^="task-item-"]').click()`);
      await waitFor(async () => await activeId(), { timeoutMs: 10000, stepMs: 200, label: '打开一个会话' });
      await sleep(1500);
      active0 = await activeId();
    }
    assert(Boolean(active0), '8e 有一个当前打开的会话（' + String(active0).slice(0, 13) + '）');
    if (!active0) return;
    // 点发送的拦截：场景 8 装过就沿用；单独跑这个场景时现在装，并核对它管不管用
    let sendBase = await ensureGuard('8e');
    if (sendBase === null) return;

    const idx = readTasksIndex();
    const providers = providerIds();
    // 能当目标的会话：不是当前打开的那个，用的模型还要在测试实例里解析得出来（它的发送按钮才会
    // 启用；解析不出来时界面上的模型按钮写的是“选择模型”）。当前打开的会话的模型按钮上有模型名时，
    // 和它同一家供应商的会话都认；否则退回“模型属于配置里有的供应商”，这种有的解析得出来、有的不行
    // 模型按钮上的字在选中项变化后约 100 毫秒内会被清空，过一会儿才出现（见文件头第 5 条）：等到它出现再读
    const modelText = () => cdp.evalJs(`(((document.querySelector('[data-testid="chat-model-select-trigger"]') || {}).innerText || '').trim())`);
    await waitFor(async () => { const s = await modelText(); return Boolean(s) && !s.includes('选择模型'); }, { timeoutMs: 15000, stepMs: 300, label: '模型按钮上有模型名' }).catch(() => {});
    const modelShown = String(await modelText());
    const activeModel = (idx.find((t) => t.taskId === active0) || {}).model || '';
    const sameProvider = activeModel.includes('/') && modelShown && !modelShown.includes('选择模型')
      ? activeModel.slice(0, activeModel.indexOf('/') + 1) : '';
    // 上一轮测试或探查留在输入框里的字（应用按会话存在页面的 localStorage 里，实例重启也不丢）：
    // 有的会话不当目标。打开它时输入框里已经有字，自动继续不会往里写，这次场景就测不到点发送
    const withDraft = new Set(JSON.parse(await cdp.evalJs(`JSON.stringify(Object.keys(localStorage).filter((k) => k.startsWith('zcode-v4-composer-drafts:v1:')).flatMap((k) => {
      try { return Object.entries(JSON.parse(localStorage.getItem(k)).scopes || {}).filter(([, v]) => String((v && v.text) || '').trim()).map(([sid]) => sid); } catch { return []; }
    }))`)));
    console.log('8e 输入框里已经有字的会话不当目标：' + withDraft.size + ' 个');
    // usableAny：模型属于配置里有的供应商；usable：再收窄到和当前会话同一家供应商（这一家在测试实例里
    // 肯定解析得出来）。先按 usable 挑，挑不够再放宽到 usableAny
    const usableAny = (t) => t.taskId !== active0 && Boolean(t.model) && !withDraft.has(t.taskId)
      && providers.some((p) => t.model === p || t.model.startsWith(p + '/'));
    const usable = (t) => usableAny(t) && (!sameProvider || t.model.startsWith(sameProvider));
    const snap0 = await sidebar();
    console.log('8e 当前打开的会话的行' + (snap0.secs.some((x) => x.rows.includes(active0)) ? '显示在侧栏里' : '不在侧栏里（切回它时要先让它显示出来）'));
    // 切回原来打开的会话时，它所在的项目一开始是折着的话会被自动继续展开（只展开它这一个）。
    // 之后核对“展开着的项目多了谁”时把它算进去
    const activeSec0 = (() => {
      const byRow = snap0.secs.find((x) => x.rows.includes(active0));
      if (byRow) return byRow;
      const pid = (idx.find((t) => t.taskId === active0) || {}).projectId || '';
      return pid ? snap0.secs.find((x) => x.pid === pid) || null : null;
    })();
    const expectedOpen = (snap) => (activeSec0 && !snap0.open.includes(activeSec0.pid) && snap.open.includes(activeSec0.pid)
      ? [...snap0.open, activeSec0.pid].sort() : snap0.open);

    // 一个会话没发成就换下一个再试：有的会话在测试实例里解析不出模型（模型按钮写的是“选择模型”，发送
    // 按钮一直不可点，见文件头第 5 条；2026-12-12 实测用 new-provider-2 的会话都是这样），会话索引里
    // 记的模型名看不出来，只能试。顺序：和当前打开的会话同一家供应商的会话先试（这一家解析得出来）；
    // 侧栏从上到下每个项目试一个，都试过了再放宽到别家供应商；每个目标最多试 TRIES 个会话。
    // 没发成的会话不再试第二次。点过一次“显示更多”之后，这个项目里排在后面的几个会话都显示出来了，
    // 不再是“没显示出来的会话”，所以同一个项目一般只试得到一个
    const TRIES = 5;
    const tried = new Set();
    // 写一条失败，等自动继续给出结果（发出去了、没发成、跳过）。返回 { at, log }，等不到时 log 为 null。
    // 等待要留够：卡死看门狗 60 秒一轮，写完失败可能正好赶在两轮之间；切过去之前还有 15 秒的倒计时卡
    //（2026-12-13 整套测试实测：等 60 秒时连续 4 个会话被判成“没发成”，记录里它们都在 60 秒过后几秒发出去了）
    const attempt = async (sessionId, tag) => {
      handledSessions.add(sessionId);
      const at = writeBusyFailure(sessionId, 'turn_ui_sp_' + tag + '_' + sessionId.slice(-6), 3);
      const log = await waitFor(() => findLog(sessionId, /自动切到会话窗口发送|窗口内发送没成功|^skip: /), { timeoutMs: 95000, stepMs: 1000, label: '8e 自动切换 ' + sessionId.slice(0, 8) }).catch(() => null);
      return { at, log };
    };
    const sentOk = (r) => Boolean(r && r.log && /自动切到会话窗口发送/.test(r.log.result));
    // 候选会话排一下：和当前打开的会话同一家供应商的排前面，其余按会话索引原来的顺序
    //（最近更新的在前，和侧栏的顺序一致）
    const rank = (list) => list.sort((x, y) => Number(usable(y)) - Number(usable(x)));
    // 找一个能当目标的会话，让自动继续切过去发，直到有一个发出来为止。
    // deep 为真时要的是“项目里排在第 6 个及以后的会话”，并且先把项目折起来；否则要的是“项目开着、
    // 带“显示更多”，会话的行还没显示出来”。exclude：不当目标的项目；foldNote：折项目那一步的断言文案
    const findTarget = async ({ deep = false, exclude = () => false, tag = '', foldNote = '' }) => {
      // 这个项目里还能当目标的会话（行没显示出来、没试过），排好序
      const hiddenIn = (sec, ok) => {
        const all = idx.filter((t) => t.projectId === sec.pid);
        return rank(all.filter((t) => ok(t) && (!deep || all.indexOf(t) >= 5) && !tried.has(t.taskId) && !sec.rows.includes(t.taskId)));
      };
      for (const ok of [usable, usableAny]) {
        for (let n = 0; n < TRIES; n += 1) {
          const sec = (await sidebar()).secs.find((x) => {
            // 不折项目的那种（8e-1）要开着的项目；折项目的那种（8e-2）开着、折着都行——
            // 上一轮测试折过的项目没收回去，一直折着（2026-12-13 整套测试实测：能用的项目都折着，一个目标都挑不到）
            if (x.state !== 'open' && !deep) return false;
            if (exclude(x)) return false;
            if (deep) {
              const total = idx.filter((t) => t.projectId === x.pid).length;
              if (total < 6 || total > 30) return false;
            } else if (!x.more) return false;
            return hiddenIn(x, ok).length > 0;
          });
          if (!sec) break;
          const cand = hiddenIn(sec, ok)[0];
          tried.add(cand.taskId);
          let foldedSnap = null;
          if (deep) {
            // 项目开着的先折起来；本来就折着的不用动
            const wasOpen = sec.state === 'open';
            if (wasOpen) {
              await cdp.evalJs(`document.querySelector('section[data-project-id="${sec.pid}"] [data-testid="virtual-project-toggle"]').click()`);
              await waitFor(async () => {
                const x = (await sidebar()).secs.find((y) => y.pid === sec.pid);
                return x.state !== 'open' && x.rows.length === 0;
              }, { timeoutMs: 10000, stepMs: 300, label: '把项目折起来' }).catch(() => {});
            }
            foldedSnap = await sidebar();
            const folded = foldedSnap.secs.find((x) => x.pid === sec.pid);
            if (folded.state === 'open' || folded.rows.length) {
              assert(false, foldNote + '（项目 ' + sec.name + '）');
              return null;
            }
            if (wasOpen) assert(true, foldNote + '（项目 ' + sec.name + '）');
            else console.log('  诊断: ' + tag + ' 项目“' + sec.name + '”本来就是折着的，不用再折');
          }
          const r = await attempt(cand.taskId, tag);
          if (sentOk(r)) return { P: sec, X: cand, at: r.at, foldedSnap };
          console.log('8e ' + tag + ' 这个会话没发成，换下一个再试：' + cand.taskId.slice(0, 13) + '（项目 ' + sec.name + '）' + JSON.stringify(await logsFor(cand.taskId)));
        }
      }
      return null;
    };

    // —— 8e-1：项目开着、会话排在“显示更多”后面 ——
    const hit1 = await findTarget({ tag: '8e1' });
    const P1 = hit1 ? hit1.P : null;
    const X1 = hit1 ? hit1.X : null;
    assert(Boolean(X1), '8e-1 有一个会话排在“显示更多”后面、不在窗口里：自动切过去，在它的输入框里发了“继续”（开着且带“显示更多”的项目：' + snap0.secs.filter((x) => x.state === 'open' && x.more).map((x) => x.name).join('、') + '）');
    if (X1) {
      // 发完切回之后自动继续会把这轮动过的侧栏收回原样（等它收完再核对侧栏）
      const restore1 = await waitFor(() => findLog(X1.taskId, /恢复原样/), { timeoutMs: 20000, stepMs: 500, label: '8e-1 恢复原样' }).catch(() => null);
      assert(Boolean(restore1), '8e-1 发完把这轮动过的侧栏收回原样（记录 ' + JSON.stringify(await logsFor(X1.taskId)) + '）');
      const snap1 = await sidebar();
      const sec1 = snap1.secs.find((x) => x.pid === P1.pid);
      const rows0 = (snap0.secs.find((x) => x.pid === P1.pid) || { rows: [] }).rows.length;
      assert(sec1.rows.length === rows0, '8e-1 恢复后这个项目显示的行数和开始时一样（' + sec1.rows.length + ' 行）');
      assert(same(snap1.open, expectedOpen(snap1)), '8e-1 展开着的项目没多也没少（之前 ' + snap0.open.length + ' 个，现在 ' + snap1.open.length + ' 个）');
      const reveal1 = await findLog(X1.taskId, /^侧栏: (展开了|点了)/);
      assert(reveal1 && /显示更多/.test(reveal1.result) && !/展开/.test(reveal1.result), '8e-1 记录写明只点了它那个分区的“显示更多”（实际 ' + JSON.stringify(reveal1 && reveal1.result) + '）');
      // 切回原来打开的会话：它的行一开始不在侧栏里时（排在“显示更多”后面、项目折着），
      // 自动继续只展开它所属的那一个分区把它显示出来
      const back1 = await waitFor(async () => (await activeId()) === active0, { timeoutMs: 10000, stepMs: 200, label: '8e-1 切回' }).then(() => true).catch(() => false);
      assert(back1, '8e-1 发完切回原来打开的会话（实际当前 ' + String(await activeId()).slice(0, 13) + '，原来那个的记录 ' + JSON.stringify(await logsFor(active0)) + '）');
      const rec1 = ((await helper('/ac-state')).sessions || {})[X1.taskId];
      assert(rec1 && rec1.sentFor === hit1.at, '8e-1 宿主记下这次继续，对上这次失败的时间（实际 ' + JSON.stringify(rec1 || null) + '）');
      assert((await guardClicks()).length === sendBase + 1, '8e-1 发送按钮被点了一次，点击被拦下（实际 ' + ((await guardClicks()).length - sendBase) + ' 次）');
      sendBase += 1;
    }

    // —— 8e-2：项目折着（这里先把它折起来）、会话展开后也不在前 5 个 ——
    // 换一个项目；当前打开的会话所在的那个不能折（它的行要留着，发完切回来用）
    const hit2 = await findTarget({
      deep: true,
      tag: '8e2',
      exclude: (x) => Boolean(P1 && x.pid === P1.pid) || x.rows.includes(active0),
      foldNote: '8e-2 先把它所在的项目折起来（折起后一个行都不显示）',
    });
    const P2 = hit2 ? hit2.P : null;
    const X2 = hit2 ? hit2.X : null;
    assert(Boolean(X2), '8e-2 它所在的项目折着、会话排在第 6 个及以后：自动切过去，在它的输入框里发了“继续”');
    if (X2) {
      // 发完切回之后它动过的侧栏同样被收回原样：8e-2 折起来的那个项目又被折回去了
      const restore2 = await waitFor(() => findLog(X2.taskId, /恢复原样/), { timeoutMs: 20000, stepMs: 500, label: '8e-2 恢复原样' }).catch(() => null);
      assert(Boolean(restore2), '8e-2 发完把这轮动过的侧栏收回原样（记录 ' + JSON.stringify(await logsFor(X2.taskId)) + '）');
      const snap2 = await sidebar();
      const sec2 = snap2.secs.find((x) => x.pid === P2.pid);
      assert(sec2.state !== 'open' && sec2.rows.length === 0, '8e-2 恢复后它所在的项目又折回去了（项目 ' + P2.name + '）');
      assert(hit2.foldedSnap && same(snap2.open, hit2.foldedSnap.open), '8e-2 展开着的项目和触发前一样（之前 ' + (hit2.foldedSnap ? hit2.foldedSnap.open.length : '?') + ' 个，现在 ' + snap2.open.length + ' 个）');
      const reveal2 = await findLog(X2.taskId, /^侧栏: (展开了|点了)/);
      assert(reveal2 && /^侧栏: 展开了它所在的项目、点了 \d+ 次“显示更多”$/.test(reveal2.result), '8e-2 记录写明先展开了它、再点了几次“显示更多”（实际 ' + JSON.stringify(reveal2 && reveal2.result) + '）');
      const back2 = await waitFor(async () => (await activeId()) === active0, { timeoutMs: 10000, stepMs: 200, label: '8e-2 切回' }).then(() => true).catch(() => false);
      assert(back2, '8e-2 发完切回原来打开的会话（实际当前 ' + String(await activeId()).slice(0, 13) + '）');
      const rec2 = ((await helper('/ac-state')).sessions || {})[X2.taskId];
      assert(rec2 && rec2.sentFor === hit2.at, '8e-2 宿主记下这次继续，对上这次失败的时间（实际 ' + JSON.stringify(rec2 || null) + '）');
      assert((await guardClicks()).length === sendBase + 1, '8e-2 发送按钮被点了一次，点击被拦下（实际 ' + ((await guardClicks()).length - sendBase) + ' 次）');
      sendBase += 1;
    }
    // 做完之后侧栏和触发前一样：这轮动过的都收回去了（8e-2 折起来的那个也被折回去）
    const endOpen = (await sidebar()).open;
    const baseOpen = hit2 && hit2.foldedSnap ? hit2.foldedSnap.open : snap0.open;
    assert(same(endOpen, baseOpen), '8e 做完后展开着的项目和触发前一样（之前 ' + baseOpen.length + ' 个，现在 ' + endOpen.length + ' 个）');
  }

  // —— 场景 8f：当前打开的会话出现失败横幅、输入框里有草稿 → 倒计时卡 → 发“继续” → 草稿原样放回 ——
  //   8f-1 不取消：倒计时期间草稿原样不动；倒计时走完，草稿（两行文字、一个文本附件、一条批注）
  //        整包摘走，发“继续”（被拦下），输入框清空之后草稿原样放回：文字一字不差、附件和批注
  //        各一个，应用也重新把它存成了这个会话的草稿（页面的 localStorage 里按会话存的文字就是
  //        草稿的文字）
  //   8f-2 点“取消”：不发、不动草稿，之后两三轮扫描也不弹卡、不点发送；记录里写明用户点了取消
  // 点发送一律拦下（场景 8 的拦截；单独跑时这里装），拦下之后替应用把输入框清空（见 GUARD_ARM_JS）。
  // 不发真实按键：草稿的文字用应用自带的编辑器接口写进去，附件从隐藏的文件选择框选进来（CDP 给它
  // 指定文件，应用收到的事件和用户自己选了文件一样），批注用应用的“加到对话”窗口事件加进去。
  // 两个小场景各用一个会话：同一个会话点过取消之后要隔一个重发窗口（最少 1 分钟）才再处理。
  // 前提由它自己安排：在场景 8 之后跑、或者单独跑（AC_UI_DRAFT_ONLY=1）都行
  async function scenarioDraft() {
    const activeId = () => cdp.evalJs(`(() => {
      const p = document.querySelector('[data-session-id]')?.getAttribute('data-session-id') || '';
      if (/^(?:sess|session)_/.test(p)) return p;
      const k = document.querySelector('[data-task-item-key].bg-selected')?.getAttribute('data-task-item-key') || '';
      return k.includes(':') ? k.slice(k.lastIndexOf(':') + 1) : k;
    })()`);
    const guardClicks = async () => JSON.parse(await cdp.evalJs('JSON.stringify((window.__acGuard && window.__acGuard.clicks) || [])'));
    const findLog = async (sid, re) => { const r = await acLog(); return (r.entries || []).find((e) => e.sessionId === sid && re.test(String(e.result || ''))) || null; };
    const waitLog = (sid, re, timeoutMs, label) => waitFor(() => findLog(sid, re), { timeoutMs, stepMs: 300, label }).catch(() => null);
    const logsOf = async (sid) => { const r = await acLog(); return (r.entries || []).filter((e) => e.sessionId === sid).map((e) => String(e.result || '')); };
    const modelText = () => cdp.evalJs(`(((document.querySelector('[data-testid="chat-model-select-trigger"]') || {}).innerText || '').trim())`);
    const modelReady = (s) => Boolean(s) && !s.includes('选择模型');
    // 输入框现状：文字、编辑器的内容结构（只比正文那一层）、附件个数、有没有“待发内容”那一行
    const composerState = () => cdp.evalJs(`(() => {
      const input = document.querySelector('[data-testid="v4-composer-input"]');
      const out = { input: Boolean(input), text: '', attachments: document.querySelectorAll('[data-composer-attachment-remove]').length,
        row: Boolean(document.querySelector('[data-composer-context-attachments-row="true"]')), root: '' };
      if (!input) return out;
      try {
        const bridge = input.__zcodeLexicalInputE2E;
        out.text = String(bridge ? bridge.getText() : (input.innerText || ''));
        out.root = JSON.stringify(JSON.parse(JSON.stringify(bridge.getEditorState().toJSON())).root);
      } catch (err) { out.text = '读输入框出错：' + String((err && err.message) || err); }
      return out;
    })()`);
    // 应用自己为这个会话存的草稿文字（页面的 localStorage，按工作区一份、里面按会话存）
    const savedDraftText = (sid) => cdp.evalJs(`(() => {
      for (const k of Object.keys(localStorage).filter((x) => x.startsWith('zcode-v4-composer-drafts:v1:'))) {
        try {
          const v = JSON.parse(localStorage.getItem(k)).scopes || {};
          if (v[${JSON.stringify(sid)}]) return String((v[${JSON.stringify(sid)}] && v[${JSON.stringify(sid)}].text) || '');
        } catch { /* 这一份坏了，看下一份 */ }
      }
      return '';
    })()`);
    const countdownCard = () => cdp.evalJs(`(() => {
      const c = document.getElementById('zcp-switch-countdown');
      return c ? { text: c.innerText || '', buttons: [...c.querySelectorAll('button')].map((b) => b.textContent.trim()) } : null;
    })()`);
    const waitCountdown = (timeoutMs, label) => waitFor(() => countdownCard(), { timeoutMs, stepMs: 150, label }).catch(() => null);
    const clickCountdown = (label) => cdp.evalJs(`(() => {
      const c = document.getElementById('zcp-switch-countdown');
      const b = c && [...c.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
      if (!b) return false;
      b.click();
      return true;
    })()`);
    // 卡片上的会话名：注入层取侧栏那一行里标题元素的文字（应用升级后找不到这个元素时是空的，
    // 那时只核对卡片上别的话）。截到 40 个字，和注入层的取法一样
    const rowTitle = (sid) => cdp.evalJs(`(() => {
      const row = document.querySelector('[data-testid="task-item-${sid}"]');
      const tEl = row && row.querySelector('.min-w-0.flex-1, .flex-1');
      return tEl ? (tEl.textContent || '').trim().slice(0, 40) : '';
    })()`);

    const LABEL_CONTINUE = zhAny('acCardContinue');
    const LABEL_CANCEL = zhAny('acCancelThis');
    const LABEL_OFF = zhAny('acSwitchOff');
    assert(Boolean(LABEL_CONTINUE) && Boolean(LABEL_CANCEL) && Boolean(LABEL_OFF), '8f 从中文语言文件里读到倒计时卡上三个按钮的文案');

    // 点发送的拦截：场景 8 装过就沿用；单独跑这个场景时现在装，并核对它管不管用
    const sendBase = await ensureGuard('8f');
    if (sendBase === null) return;
    // 倒计时改成 3 秒（注入层的配置缓存 30 秒，没读到新值时是默认的 15 秒：下面的等待都按 15 秒留余量）
    const cfgD = await postAcConfig({ switchCountdownSec: 3 });
    assert(cfgD && cfgD.ok && readAcConfig().switchCountdownSec === 3, '8f 倒计时改成 3 秒，配置文件里记下 switchCountdownSec: 3');

    const DRAFT_TEXT = '草稿第一行：这是用户没写完的话\n第二行（场景 8f）';
    const DRAFT_FILE = join(ROOT, 'draft-demo.txt');
    writeFileSync(DRAFT_FILE, '场景 8f 的附件内容\n第二行\n');
    const COMMENT_ID = 'cmt_uitest_8f';
    const idx = readTasksIndex();
    const idxPath = (sid) => String((idx.find((t) => t.taskId === sid) || {}).workspacePath || '');
    // 批注的内容（工作区在造草稿时按会话填）。形状和应用自己发“加到对话”事件时一样。
    // 应用按工作区路径核对这条批注是不是当前工作区的：索引库里记的路径和输入框认的写法可能差
    // 结尾的一个斜杠，两种写法各试一次，记住哪一种被接住了（移除时要带同一种）
    const commentPaths = new Map();
    const pathVariants = (sid) => {
      const p = idxPath(sid);
      return [...new Set([p, p.endsWith('/') ? p.slice(0, -1) : p + '/'])].filter(Boolean);
    };
    const commentDetail = (sid, workspacePath) => ({
      id: COMMENT_ID, workspacePath,
      sourcePath: 'src/draft-demo.js', sourceTitle: 'draft-demo.js', selectedText: 'const demo = 1;',
      comment: '场景 8f 的批注', startLine: 3, endLine: 3,
    });
    // 造草稿：文字 → 附件（从隐藏的文件选择框选进来）→ 批注
    const makeDraft = async (sid) => {
      const r1 = await cdp.evalJs(`(() => {
        const i = document.querySelector('[data-testid="v4-composer-input"]');
        if (!i || !i.__zcodeLexicalInputE2E) return 'no-bridge';
        i.__zcodeLexicalInputE2E.setText(${JSON.stringify(DRAFT_TEXT)});
        return 'set';
      })()`);
      if (r1 !== 'set') return r1;
      const doc = await cdp.send('DOM.getDocument', { depth: 0 });
      const q = await cdp.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '.chat-composer-region > input[type=file]' });
      if (!q.result || !q.result.nodeId) return 'no-file-input';
      await cdp.send('DOM.setFileInputFiles', { files: [DRAFT_FILE], nodeId: q.result.nodeId });
      await sleep(1500);
      let handled = false;
      for (const p of pathVariants(sid)) {
        handled = await cdp.evalJs(`!window.dispatchEvent(new CustomEvent('zcode:code-comment-add-to-chat', { cancelable: true, detail: ${JSON.stringify(commentDetail(sid, p))} }))`);
        if (handled) { commentPaths.set(sid, p); break; }
      }
      await sleep(600);
      return handled ? 'ok' : 'comment-not-handled';
    };
    // 把草稿清掉（批注走应用的“移除”事件，附件点它自己的移除按钮，文字用编辑器接口清空）
    const clearDraft = async (sid) => {
      await cdp.evalJs(`(() => {
        const p = ${JSON.stringify(commentPaths.get(sid) || idxPath(sid))};
        for (const w of [...new Set([p, p.endsWith('/') ? p.slice(0, -1) : p + '/'])]) {
          window.dispatchEvent(new CustomEvent('zcode:code-comment-remove-from-chat', { detail: { id: ${JSON.stringify(COMMENT_ID)}, workspacePath: w } }));
        }
        for (const b of document.querySelectorAll('[data-composer-attachment-remove]')) b.click();
        const i = document.querySelector('[data-testid="v4-composer-input"]');
        if (i && i.__zcodeLexicalInputE2E) i.__zcodeLexicalInputE2E.setText('');
      })()`);
      await sleep(600);
    };
    // 换行：编辑器把两段之间的换行读成一个还是两个，以写进去之后读出来的为准，比较时都算一个
    const norm = (s) => String(s || '').replace(/\n+/g, '\n').trim();
    const draftComplete = (s) => s.input && norm(s.text) === norm(DRAFT_TEXT) && s.attachments === 1 && s.row === true;
    const sameDraft = (a, b) => a.text === b.text && a.attachments === b.attachments && a.row === b.row && a.root === b.root;

    // 挑会话：当前打开的先试，再按侧栏顺序试别的；要模型解析得出来（发送按钮才启用）、输入框是空的。
    // 输入框里已经有字的会话不当目标（应用按会话存在 localStorage 里）
    const withDraft = new Set(JSON.parse(await cdp.evalJs(`JSON.stringify(Object.keys(localStorage).filter((k) => k.startsWith('zcode-v4-composer-drafts:v1:')).flatMap((k) => {
      try { return Object.entries(JSON.parse(localStorage.getItem(k)).scopes || {}).filter(([, v]) => String((v && v.text) || '').trim()).map(([sid]) => sid); } catch { return []; }
    }))`)));
    const sidStart = await activeId();
    if (!sidStart) {
      await cdp.evalJs(`document.querySelector('[data-testid^="task-item-"]').click()`);
      await waitFor(async () => await activeId(), { timeoutMs: 10000, stepMs: 200, label: '打开一个会话' });
    }
    const sideRows = JSON.parse(await cdp.evalJs(`JSON.stringify([...document.querySelectorAll('[data-testid^="task-item-"]')].slice(0, 8).map((r) => r.getAttribute('data-testid').slice('task-item-'.length)))`));
    const order = [...new Set([await activeId(), ...sideRows])].filter((s) => /^sess_[0-9a-f-]+$/.test(s) && !withDraft.has(s));
    const openSession = async (sid) => {
      if ((await activeId()) !== sid) {
        await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sid}"]').click()`);
        await waitFor(async () => (await activeId()) === sid, { timeoutMs: 10000, stepMs: 200, label: '打开会话 ' + sid.slice(0, 13) });
      }
      await sleep(1500);
      // 模型按钮上的字在选中项变化后约 100 毫秒内被清空，等这个会话的模型名出现再读（见文件头第 5 条）
      const shown = await waitFor(async () => modelReady(await modelText()), { timeoutMs: 20000, stepMs: 200, label: '会话的模型显示出来' }).catch(() => false);
      await sleep(1500);
      return shown;
    };
    const picked = [];
    for (const sid of order) {
      if (!(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="task-item-${sid}"]'))`))) continue;
      // 这次运行里前面的场景处理过的会话不当目标（点过取消、弹过卡的会话在冷却窗口里，弹不出倒计时卡）。
      // 先看本脚本自己记的那份，再查自动继续记录兜底
      if (handledSessions.has(sid) || (await logsOf(sid)).length) {
        console.log('  诊断: 8f 跳过会话 ' + sid.slice(0, 13) + '（前面的场景处理过它）');
        continue;
      }
      const shown = await openSession(sid);
      const st = await composerState();
      if (shown && st.input && !st.text.trim() && !st.attachments && !st.row) {
        picked.push(sid);
        handledSessions.add(sid);
        if (picked.length === 2) break;
      } else {
        console.log('  诊断: 8f 跳过会话 ' + sid.slice(0, 13) + '（模型 ' + JSON.stringify(shown ? (await modelText()).slice(0, 30) : '') + '，输入框 ' + JSON.stringify({ text: st.text.slice(0, 30), attachments: st.attachments, row: st.row }) + '）');
      }
    }
    const startAt = await activeId();
    if (!picked.length) {
      assert(false, '8f 没有能用的会话（模型解析得出来、输入框是空的）');
      return;
    }
    if (picked.length < 2) console.log('  诊断: 8f 只找到一个能用的会话，8f-2（点取消）不跑');

    try {
      // 造一次失败并等宿主把它列进失败清单（横幅那条路从清单上取失败时间，和处理时刻拼成一把键：
      // 卡死看门狗那条路用的是同一把键，两边判“处理过”才对得上）
      const failNow = async (sid, tag) => {
        writeBusyFailure(sid, 'turn_ui_sp_' + tag + '_' + sid.slice(-6), 3);
        return waitFor(async () => ((await helper('/ac-stuck')).failed || []).some((f) => f.sessionId === sid), { timeoutMs: 15000, stepMs: 500, label: '宿主列出这次失败' }).then(() => true).catch(() => false);
      };
      // —— 8f-1：不取消，倒计时走完 ——
      const sidA = picked[0];
      await openSession(sidA);
      const madeA = await makeDraft(sidA);
      const beforeA = await composerState();
      assert(madeA === 'ok' && draftComplete(beforeA), '8f-1 造出草稿：两行文字、一个文本附件、一条批注（结果 ' + madeA + '，输入框 ' + JSON.stringify({ text: beforeA.text, attachments: beforeA.attachments, row: beforeA.row }) + '）');
      if (madeA === 'ok' && draftComplete(beforeA)) {
        const clicksA0 = (await guardClicks()).length;
        await removeTestBanners();
        await injectBusyBanner();
        const listedA = await failNow(sidA, '8f1');
        assert(listedA, '8f-1 宿主把这个会话列进失败清单（和真实的失败横幅一样，横幅在、失败日志也在）');
        await releaseBanner();
        const bannerAt = Date.now();
        const cardA = await waitCountdown(20000, '8f-1 的倒计时卡');
        assert(Boolean(cardA), '8f-1 当前打开的会话出现失败横幅、输入框里有草稿：弹出倒计时卡');
        if (cardA) {
          const titleA = await rowTitle(sidA);
          assert(Boolean(titleA) && cardA.text.includes(titleA) && cardA.text.includes('输入框里有草稿') && cardA.text.includes('秒后发“继续”，发完把草稿放回'),
            '8f-1 卡片写明是哪个会话、为什么打扰、发完把草稿放回（实际 ' + cardA.text.replace(/\n/g, ' ').slice(0, 80) + '）');
          assert([LABEL_CONTINUE, LABEL_CANCEL, LABEL_OFF].every((x) => cardA.buttons.includes(x)), '8f-1 卡片上有“继续 / 取消 / 关闭自动继续”三个按钮（实际 ' + cardA.buttons.join('/') + '）');
          // 倒计时期间不动草稿。截图放在这项检查后面：虚拟屏卡住时截图要等满 20 秒才超时，放在前面的话
          // 倒计时早走完、发送也点过了，这项检查一定失败（2026-12-14 实测）
          await sleep(400);
          const duringA = await composerState();
          const clicksDuring = (await guardClicks()).length - clicksA0;
          assert(sameDraft(duringA, beforeA) && clicksDuring === 0, '8f-1 倒计时期间草稿原样不动、没有点发送（实际 输入框 ' + JSON.stringify({ text: duringA.text, attachments: duringA.attachments, row: duringA.row }) + '，发送按钮点了 ' + clicksDuring + ' 次）');
          try { await cdp.shot(join(ROOT, 'draft-countdown-card.png')); } catch { /* 截图失败不影响结论 */ }
          const logBack = await waitLog(sidA, /草稿放回/, 50000, '8f-1 草稿放回');
          const clicksA = await guardClicks();
          const lastA = clicksA[clicksA.length - 1];
          assert(clicksA.length === clicksA0 + 1 && lastA.testid === 'v4-composer-send' && lastA.text === '继续' && lastA.at >= bannerAt,
            '8f-1 倒计时走完点了一次发送，点之前输入框里只有“继续”（实际 ' + (clicksA.length - clicksA0) + ' 次，点之前输入框里是 ' + JSON.stringify(lastA && lastA.text) + '）');
          await sleep(800);
          const afterA = await composerState();
          assert(afterA.text === beforeA.text && afterA.root === beforeA.root, '8f-1 发完草稿的文字原样放回，换行也在（放回后 ' + JSON.stringify(afterA.text) + '，原来 ' + JSON.stringify(beforeA.text) + '）');
          assert(afterA.attachments === 1 && afterA.row === true, '8f-1 发完附件和批注各放回一个（实际 附件 ' + afterA.attachments + ' 个，待发内容那一行' + (afterA.row ? '在' : '不在') + '）');
          const logSent = await findLog(sidA, /在会话窗口里发送/);
          const logProbe = await findLog(sidA, /发送后输入框=已清空（已提交进会话）/);
          assert(Boolean(logSent), '8f-1 记录：在会话窗口里发了“继续”（实际 ' + JSON.stringify(logSent && logSent.result) + '）');
          assert(Boolean(logProbe), '8f-1 记录：发送后输入框已清空，也就是应用接住了这次发送（实际 ' + JSON.stringify(logProbe && logProbe.result) + '）');
          assert(Boolean(logBack) && /草稿放回：文字=原样 图片文件=1\/1 批注=1\/1 网页元素=0\/0/.test(logBack.result), '8f-1 记录：草稿放回，文字原样、图片文件 1/1、批注 1/1（实际 ' + JSON.stringify(logBack && logBack.result) + '）');
          // 两条记录是不等对方就并发写出去的，写到文件里的先后不固定，不能拿记录的顺序证明“先清空、后放回”。
          // 能证明的是：放回之后输入框里是草稿而不是“继续”——放早了的话它会被应用清掉
          assert(Boolean(logProbe) && Boolean(logBack) && afterA.text === beforeA.text, '8f-1 应用接住这次发送、输入框清空之后草稿才放回（放回后输入框里是草稿，不是“继续”）');
          // 应用自己认这份草稿：把放回的文字重新存成了这个会话的草稿
          const saved = await waitFor(async () => norm(await savedDraftText(sidA)) === norm(DRAFT_TEXT), { timeoutMs: 6000, stepMs: 300, label: '应用存草稿' }).then(() => true).catch(() => false);
          assert(saved, '8f-1 应用把放回的文字存成了这个会话的草稿（切走再切回来还在；localStorage 里是 ' + JSON.stringify((await savedDraftText(sidA)).slice(0, 40)) + '）');
          assert((await cdp.evalJs(`Boolean(document.querySelector('[data-testid="v4-stop"]'))`)) === false, '8f-1 没有回合在跑（点击确实没发出去）');
          const callsA = JSON.parse(await cdp.evalJs('JSON.stringify((window.__acStub && window.__acStub.calls) || [])')).filter((c) => c.sessionId === sidA);
          assert(callsA.length === 0, '8f-1 没有向宿主发继续请求');
        }
        try { await cdp.shot(join(ROOT, 'draft-restored.png')); } catch { /* 截图失败不影响结论 */ }
        await clearDraft(sidA);
      }
      await removeTestBanners();

      // —— 8f-2：点“取消” ——
      if (picked.length >= 2) {
        const sidB2 = picked[1];
        await openSession(sidB2);
        const madeB = await makeDraft(sidB2);
        const beforeB = await composerState();
        assert(madeB === 'ok' && draftComplete(beforeB), '8f-2 造出草稿：两行文字、一个文本附件、一条批注（结果 ' + madeB + '，输入框 ' + JSON.stringify({ text: beforeB.text, attachments: beforeB.attachments, row: beforeB.row }) + '）');
        if (madeB === 'ok' && draftComplete(beforeB)) {
          const clicksB0 = (await guardClicks()).length;
          await injectBusyBanner();
          const listedB = await failNow(sidB2, '8f2');
          assert(listedB, '8f-2 宿主把这个会话列进失败清单');
          await releaseBanner();
          const cardB = await waitCountdown(20000, '8f-2 的倒计时卡');
          assert(Boolean(cardB), '8f-2 换一个有草稿的会话出失败横幅：弹出倒计时卡');
          const cancelAt = Date.now();
          const clicked = cardB ? await clickCountdown(LABEL_CANCEL) : false;
          assert(clicked, '8f-2 点了卡片上的“取消”');
          const gone = await waitFor(async () => (await countdownCard()) === null, { timeoutMs: 3000, stepMs: 100, label: '卡片消失' }).then(() => true).catch(() => false);
          assert(gone, '8f-2 点“取消”后倒计时卡关掉了');
          const logCancel = await waitLog(sidB2, /skip: 用户点了取消（输入框里有草稿）/, 10000, '8f-2 取消记录');
          assert(Boolean(logCancel), '8f-2 记录写明用户点了取消、为什么打扰（实际 ' + JSON.stringify(logCancel && logCancel.result) + '）');
          // 过两三轮扫描（每轮 2 秒）：冷却窗口里不弹卡、不点发送、不动草稿
          await sleep(6500);
          const afterB = await composerState();
          assert(sameDraft(afterB, beforeB), '8f-2 点“取消”之后草稿原样没动（实际 ' + JSON.stringify({ text: afterB.text, attachments: afterB.attachments, row: afterB.row }) + '）');
          assert((await guardClicks()).length === clicksB0, '8f-2 没有点发送（实际点了 ' + ((await guardClicks()).length - clicksB0) + ' 次）');
          assert((await countdownCard()) === null, '8f-2 点“取消”之后 6 秒内没有再弹倒计时卡');
          const sentB = (await guardClicks()).some((c) => c.at >= cancelAt && c.testid === 'v4-composer-send');
          assert(!sentB && !(await findLog(sidB2, /窗口里发送/)), '8f-2 没有发出“继续”');
          try { await cdp.shot(join(ROOT, 'draft-cancelled.png')); } catch { /* 截图失败不影响结论 */ }
          await clearDraft(sidB2);
        }
        await removeTestBanners();
      }
      // 回到开始时打开的会话
      if (startAt && startAt !== (await activeId())) await openSession(startAt);
    } finally {
      // 不管跑到哪一步：撤掉测试造的横幅，把两个会话输入框里的草稿清掉（应用会按会话保存草稿，
      // 留到下一轮开场就是“输入框里有草稿”），倒计时改回默认的 15 秒
      await removeTestBanners().catch(() => {});
      for (const sid of picked) {
        try {
          if ((await activeId()) !== sid) await openSession(sid);
          await clearDraft(sid);
        } catch { /* 清不掉就留给下一轮开场处理 */ }
      }
      await postAcConfig({ switchCountdownSec: 15 }).catch(() => {});
    }
  }

  // 只跑场景 8e：整套要五六分钟，虚拟屏有时中途卡死，走不到后面的场景（2026-12-12）。
  // 用法：AC_UI_REVEAL_ONLY=1 node scripts/test-auto-continue-ui.mjs
  if (process.env.AC_UI_REVEAL_ONLY === '1') {
    try { await scenarioReveal(); } finally { removeBusyFailures(); }
    return finish();
  }
  // 只跑场景 8f（当前打开的会话有草稿时的倒计时卡和草稿放回）。
  // 用法：AC_UI_DRAFT_ONLY=1 node scripts/test-auto-continue-ui.mjs
  if (process.env.AC_UI_DRAFT_ONLY === '1') {
    try { await scenarioDraft(); } finally { removeBusyFailures(); }
    return finish();
  }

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
    const b = [...document.querySelectorAll('button[role=tab]')].find((x) => x.textContent.trim() === ${JSON.stringify(SETTINGS_BEHAVIOR_LABEL)});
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
      .filter((b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === ${JSON.stringify(SETTINGS_AC_SUB_LABEL)})[0];
    if (target) { target.click(); return { clicked: true, tabs: all }; }
    return { clicked: false, tabs: all };
  })()`);
  // 二级 tab 可能有记忆：上一次打开就在自动继续页时，按钮可能已不存在于当前可见栏。
  // 判定以「面板内容是否渲染」为准，点击结果只作诊断信息
  console.log('  诊断: 点击前可见 tab = ' + ((subInfo && subInfo.tabs) || []).join(','));
  // 面板内容可能在滚动容器里，用 textContent 兜底（innerText 对隐藏元素返回空）。
  // 内容是切过去之后才渲染的，等到它出现再判断
  // 设置页自动继续那一块现在有的文字（取中文语言文件里的原句）：总开关、继续提示词、失败后等多久、
  // 最多连续次数、取消后多久再试、自动切换那一组（继续后切回、切换前倒计时）、无响应提醒。
  // “继续节奏”的预设档、Start Plan 那一组、记录列表和“清空记录”是 2026-12-13 之前的改动里去掉的，
  // “草稿静置多久后也继续”那一行是 2026-12-14 去掉的；ZCode 的钩子总开关关着时这里多一条提示（场景 1b）。
  // zhText、zhLabel、zhAny、readAcConfig 定义在文件前面：单独跑的场景 8f 也要用
  const AC_LABELS = ['acEnabled', 'acPrompt', 'acRetryDelay', 'acMaxConsecutive', 'acResendAfter', 'acInPageGroup', 'acSwitchBack', 'acSwitchCountdown', 'acStallGroup', 'acStuckAfterMin'].map(zhAny);
  const PANE_MARK = zhAny('acInPageGroup');
  // 只看自动继续页签的面板：各个页签的面板都在页面里（别的藏着），整个页面找会找到别的页签的开关。
  // 自动继续是“行为”下面的二级页签，它的面板套在“行为”的面板里面，两层都显示着、都带着自动继续的
  // 文字：取最里层那一个（页面顺序上里层排在后面）
  const AC_PANE_JS = `([...document.querySelectorAll('[role=tabpanel]')].filter((p) => p.getBoundingClientRect().width > 0 && (p.textContent || '').includes(${JSON.stringify(PANE_MARK)})).pop() || document)`;
  const paneReady = await waitFor(() => cdp.evalJs(`((document.body.textContent || '').includes(${JSON.stringify(PANE_MARK)}))`), { timeoutMs: 15000, stepMs: 500, label: '自动继续页渲染' }).catch(() => false);
  assert(paneReady === true, '自动继续页已渲染（找到“' + PANE_MARK + '”）');

  // —— 场景 1：设置页控件齐全（只看自动继续那个页签的面板） —— //
  const labels = await cdp.evalJs(`(() => {
    const t = ${AC_PANE_JS}.textContent || '';
    return ${JSON.stringify(AC_LABELS)}.filter((k) => t.includes(k));
  })()`);
  assert(labels.length === AC_LABELS.length, '设置页的十项文字都在（缺 ' + AC_LABELS.filter((k) => !labels.includes(k)).join('、') + '）');
  // 两个开关：“启用”（总开关）和“继续后切回原来的会话”，默认都开着。“自动切过去发送”那个开关
  // 2026-12-13 并进了总开关，设置页上没有了。这里点的是“继续后切回”：点一下关掉并写进配置文件，
  // 再点一下恢复。总开关不点——关掉它，后面的场景都不会动
  const ENABLED_LABEL = zhAny('acEnabled');
  const SWITCH_BACK_LABEL = zhAny('acSwitchBack');
  const switches = () => cdp.evalJs(`JSON.stringify([...${AC_PANE_JS}.querySelectorAll('button[role=switch]')]
    .map((b) => ({ on: b.getAttribute('aria-checked') === 'true', label: (b.parentElement && b.parentElement.textContent) || '' }))
    .map((r) => [r.label.includes(${JSON.stringify(SWITCH_BACK_LABEL)}) ? 'back' : 'enabled', r.on]))`);
  const clickSwitch = (label) => cdp.evalJs(`(() => {
    const b = [...${AC_PANE_JS}.querySelectorAll('button[role=switch]')].find((x) => ((x.parentElement && x.parentElement.textContent) || '').includes(${JSON.stringify(label)}));
    if (!b) return false;
    b.click();
    return true;
  })()`);
  const sw0 = JSON.parse(await switches());
  assert(sw0.length === 2 && sw0.every((r) => r[1] === true), '设置页有“启用”“继续后切回原来的会话”两个开关，默认都开着（实际 ' + JSON.stringify(sw0) + '）');
  assert((await clickSwitch(SWITCH_BACK_LABEL)) === true, '点了一下“继续后切回原来的会话”');
  await waitFor(() => readAcConfig().inPageSwitchBack === false, { timeoutMs: 8000, stepMs: 300, label: '开关写进配置文件' }).catch(() => {});
  await sleep(600);
  const sw1 = JSON.parse(await switches());
  assert(readAcConfig().inPageSwitchBack === false && sw1.length === 2 && sw1.find((r) => r[0] === 'back')[1] === false && sw1.find((r) => r[0] === 'enabled')[1] === true,
    '关掉后：配置文件里记下 inPageSwitchBack: false，“启用”没受影响（实际 ' + JSON.stringify(sw1) + '）');
  await clickSwitch(SWITCH_BACK_LABEL);
  await waitFor(() => readAcConfig().inPageSwitchBack === true, { timeoutMs: 8000, stepMs: 300, label: '开关恢复' }).catch(() => {});
  assert(readAcConfig().inPageSwitchBack === true, '再点一下：恢复打开，写进配置文件');

  // —— 场景 1b：ZCode 的钩子总开关关着时设置页有提示，开着时没有；“草稿静置多久后也继续”那一行已经去掉 —— //
  // 空回复续写靠 ZCode 的回合停止钩子，zcode-pro 只往测试实例配置拷贝的 cli/config.json 里登记那一条命令，
  // 不动总开关。总开关是关的时续写不生效，设置页顶部要提示出来。设置内容是弹窗打开时读的，
  // 所以改完文件要关掉弹窗重新打开
  const paneText = () => cdp.evalJs(`(${AC_PANE_JS}.textContent || '')`);
  const reopenAcSettings = async () => {
    await cdp.evalJs(`(() => { const c = document.querySelector('[data-zcodepro-settings] button[aria-label], [data-zcodepro-settings] .zcodepro-dialog-close'); if (c) c.click(); })()`);
    await sleep(900);
    const hit = await cdp.evalJs(`(() => {
      const gear = document.querySelector('[data-testid="task-settings-button"]');
      if (!gear) return 'no-gear';
      gear.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window }));
      return 'dispatched';
    })()`);
    await waitFor(() => cdp.evalJs('!!document.querySelector("[data-zcodepro-settings]")'), { timeoutMs: 20000, label: '设置弹窗再次打开' }).catch(() => {});
    await waitFor(() => cdp.evalJs('[...document.querySelectorAll("button[role=tab]")].some((b) => b.getBoundingClientRect().width > 0)'), { timeoutMs: 15000, label: '设置页签再次出现' }).catch(() => {});
    await cdp.evalJs(`(() => { const b = [...document.querySelectorAll('button[role=tab]')].find((x) => x.textContent.trim() === ${JSON.stringify(SETTINGS_BEHAVIOR_LABEL)}); if (b) b.click(); })()`);
    await sleep(600);
    await cdp.evalJs(`(() => { const t = [...document.querySelectorAll('button[role=tab]')].filter((b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === ${JSON.stringify(SETTINGS_AC_SUB_LABEL)})[0]; if (t) t.click(); })()`);
    await sleep(900);
    return hit;
  };
  // 只改测试实例配置拷贝里的 hooks.enabled，别的一个字不动；不打印文件内容
  const hooksFile = join(DATA, 'cli', 'config.json');
  const setHooksEnabled = (on) => {
    const raw = JSON.parse(readFileSync(hooksFile, 'utf8'));
    raw.hooks = { ...(raw.hooks && typeof raw.hooks === 'object' ? raw.hooks : {}), enabled: on };
    writeFileSync(hooksFile, JSON.stringify(raw, null, 2));
  };
  const HOOKS_HINT = zhAny('acHooksOffHint');
  assert(Boolean(HOOKS_HINT), '从中文语言文件里读到钩子总开关的提示');
  {
    // 配置拷贝里这个开关原来是什么先记下，这一段测完改回去：开关开着时 ZCode 会把拷贝里登记的钩子
    // 都加载进来，测试实例要保持“不加载任何钩子”。也不拿拷贝里的现成值当前提（2026-12-14 实测
    // 它是关的）：第一步先明确写成开，关掉设置弹窗重新打开再往下测
    const hooksOrig = (() => {
      try { const r = JSON.parse(readFileSync(hooksFile, 'utf8')); return Boolean(r.hooks && typeof r.hooks === 'object' && r.hooks.enabled === true); } catch { return false; }
    })();
    const text1 = await paneText();
    assert(!text1.includes('草稿静置'), '设置页不再有“草稿静置多久后也继续”那一行');
    try {
      setHooksEnabled(true);
      await reopenAcSettings();
      let api = await helper('/auto-continue');
      assert(api && api.hooksEnabled === true && !(await paneText()).includes(HOOKS_HINT), '钩子总开关开着：宿主读到开，设置页没有提示（实际 hooksEnabled=' + JSON.stringify(api && api.hooksEnabled) + '）');
      setHooksEnabled(false);
      const reopened = await reopenAcSettings();
      api = await helper('/auto-continue');
      const text2 = await paneText();
      assert(reopened === 'dispatched' && api.hooksEnabled === false && text2.includes(HOOKS_HINT), '钩子总开关关掉：宿主读到关，设置页出现提示（实际 hooksEnabled=' + JSON.stringify(api && api.hooksEnabled) + '，页面上' + (text2.includes(HOOKS_HINT) ? '有' : '没有') + '提示）');
      try { await cdp.shot(join(ROOT, 'hooks-off-hint.png')); } catch { /* 截图失败不影响结论 */ }
      setHooksEnabled(true);
      await reopenAcSettings();
      api = await helper('/auto-continue');
      assert(api && api.hooksEnabled === true && !(await paneText()).includes(HOOKS_HINT), '开关恢复：提示消失');
    } finally {
      setHooksEnabled(hooksOrig);
    }
  }

  // —— 场景 1c（2026-12-16）：总开关开着、自动继续开着，但有会话跑完回合时钩子没有跟着运行 —— //
  // ZCode 只在会话进程启动时读一次钩子登记：登记变了之后，已经在运行的会话每次回合结束钩子都不跑，
  // 也不报错（2026-12-14 主实例里这样断了两天）。测试实例里本来就没有钩子在跑（1b 打开总开关只是
  // 为了看提示，ZCode 那边启动时并没有加载）：往测试实例的运行日志里补一条“某个会话刚跑完回合”，
  // 宿主就该判出来，设置页出现“重启 ZCode”的提示；再往钩子的诊断日志里补一条带这个会话号的记录，
  // 提示消失
  const STALE_HINT = zhAny('acHookStaleHint');
  assert(Boolean(STALE_HINT), '从中文语言文件里读到“钩子没跟着运行”的提示');
  {
    const hooksOrig2 = (() => {
      try { const r = JSON.parse(readFileSync(hooksFile, 'utf8')); return Boolean(r.hooks && typeof r.hooks === 'object' && r.hooks.enabled === true); } catch { return false; }
    })();
    const hookLog = join(DATA, 'stop-hook.log');
    const hadHookLog = existsSync(hookLog);
    const sidStale = 'sess_uitest_hook_stale';
    const day = new Date();
    const zlog = join(DATA, 'cli', 'log', `zcode-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}.jsonl`);
    try {
      setHooksEnabled(true);
      // 自动继续的配置保存之后满 2 秒再补回合结束：保存之前跑完的回合，宿主不看
      await sleep(2300);
      appendFileSync(zlog, JSON.stringify({ timestamp: new Date().toISOString(), sessionId: sidStale, event: 'turn.completed' }) + '\n');
      const reopened = await reopenAcSettings();
      const api = await helper('/auto-continue');
      const text = await paneText();
      assert(reopened === 'dispatched' && api && api.hookStale === true && text.includes(STALE_HINT),
        '有会话跑完回合、钩子没跟着运行：宿主判出来，设置页出现提示（实际 hookStale=' + JSON.stringify(api && api.hookStale) + '，页面上' + (text.includes(STALE_HINT) ? '有' : '没有') + '提示）');
      try { await cdp.shot(join(ROOT, 'hook-stale-hint.png')); } catch { /* 截图失败不影响结论 */ }
      writeFileSync(hookLog, new Date().toISOString() + ' stdin 长度=400 回复长度=300 回复结尾="好了。" toolCallCount=0 会话=' + sidStale + '\n');
      await reopenAcSettings();
      const api2 = await helper('/auto-continue');
      assert(api2 && api2.hookStale === false && !(await paneText()).includes(STALE_HINT), '钩子为这个会话跑过之后：提示消失（实际 hookStale=' + JSON.stringify(api2 && api2.hookStale) + '）');
    } finally {
      setHooksEnabled(hooksOrig2);
      if (!hadHookLog) rmSync(hookLog, { force: true });
    }
  }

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

  // （原来这里有“场景 5：每小时总量兜底”：全局每小时 20 次的上限已经去掉，
  //   状态文件里不再有全局时间戳，这一组没有可测的行为）
  assert(st2 && !('stamps' in st2), '状态接口不再返回全局时间戳（每小时上限已去掉）');
  // 场景 3 把上限调成了 2：从这里起恢复默认配置，后面的场景按默认值跑
  writeConfig({});

  // （原来这里有“场景 6：清空记录按钮”：设置页不再有记录列表和“清空记录”按钮——2026-12-13 之前的
  //   改动里去掉的——这一段删了。记录文件 main() 开头每次运行都会删掉重建，后面的场景照样从空记录开始）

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

  // 注入层的 watchdog 是 60 秒一轮：等卡片出现。按文字找无响应那一张（右下角可能还有别的功能的卡片）
  const stuckCardInfo = () => cdp.evalJs(`(() => {
    const c = [...document.querySelectorAll('.zcodepro-corner-card')].find((x) => /无响应|没有回报|没有进展/.test(x.innerText || ''));
    return c ? JSON.stringify({ text: c.innerText, buttons: [...c.querySelectorAll('button')].map((b) => b.textContent.trim()) }) : '';
  })()`);
  const cardAppeared = await waitFor(async () => JSON.parse(await stuckCardInfo() || 'null'), {
    timeoutMs: 75000, stepMs: 2000, label: '无响应卡片出现',
  }).catch(() => null);
  assert(Boolean(cardAppeared), '无响应卡片弹出（.zcodepro-corner-card）');
  if (cardAppeared) {
    const cardText = String(cardAppeared.text);
    assert(/无响应|没有回报|没有进展/.test(cardText), '卡片文案说的是无响应（实际: ' + String(cardText).slice(0, 60).replace(/\n/g, ' ') + '）');
    assert(/后台|终端|任务/.test(cardText), '卡片点明是后台任务');
    // 卡片上应有跳转 / 继续 / 知道了三个动作按钮，右上角另有 ×
    const btns = cardAppeared.buttons;
    assert(['跳转任务', '继续', '知道了'].every((x) => btns.includes(x)), '卡片有跳转任务 / 继续 / 知道了三个动作按钮（实际: ' + btns.join('/') + '）');
    assert(btns.includes('×'), '卡片右上角有关闭按钮（实际: ' + btns.join('/') + '）');
    // 点「知道了」应关掉卡片
    await cdp.evalJs(`(() => {
      const c = [...document.querySelectorAll('.zcodepro-corner-card')].find((x) => /无响应|没有回报|没有进展/.test(x.innerText || ''));
      const b = c && [...c.querySelectorAll('button')].find((x) => x.textContent.trim() === '知道了');
      if (b) b.click();
    })()`);
    await sleep(1200);
    const stillThere = await stuckCardInfo();
    assert(stillThere === '', '点“知道了”后卡片关闭');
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

  // —— 场景 8：会话不在窗口里时的继续（最早是为 Start Plan 会话做的） ——
  // 2026-12-14 起不再按供应商区分：所有会话都在会话窗口里发，/ac-state、/ac-stuck 里没有
  //“只能在窗口里继续”这个标志了。宿主照样认“当前选的模型是 Start Plan”的会话为不限次数
  //（unlimited），场景 8a、8d 核对的就是这一条。注入层在会话窗口里发“继续”：
  //   8a 会话正开着、收尾处有失败横幅 → 往它的输入框写入“继续”、点发送
  //   8b 侧栏里找不到的会话 → 弹卡片交还用户；点卡片上的“继续”切不过去时卡片上说明原因
  //   8c 会话不在窗口里、“继续后切回”开着（默认）→ 倒计时走完自动切过去发，发完切回原来打开的会话
  //   8d “继续后切回”关着、会话不在窗口里 → 倒计时走完切过去发，停在那个会话里
  //        （“自动切过去发送”那个开关 2026-12-13 并进了总开关，所以没有“关掉自动切换”这一档了）
  // 顺序是 8a、8b、8d、8c：8a、8b、8d 的失败一次造好，8a 由 2 秒一轮的横幅扫描处理，8b、8d 由
  // 60 秒一轮的卡死看门狗在同一轮里处理（所以自动切换要在这一场景开头就关掉）；8d 处理完再把设置
  // 改回开着、另造一次失败，下一轮看门狗走自动切换。
  // 不能先测 8c 再测 8d：8a 的发送 90 秒后会补弹一张“没跑回合”的卡片，时间上落在 8c 那一轮和
  // 再下一轮之间，8d 的卡片会排在它后面出不来
  // 自动切不过去时卡片上的说明（2026-12-14 换了说法：没能自动切过去，点“继续”会再试一次）
  const SP_REASON = zhAny('acInPageAutoSwitchFailed');
  const SP_SWITCH_FAILED = zhAny('acInPageSwitchFailed');
  assert(Boolean(SP_REASON) && Boolean(SP_SWITCH_FAILED), '从中文语言文件里读到自动切不过去时的两句说明');
  const BUSY_MSG = '模型繁忙，请稍后重试或切换模型。';
  const BANNER_TEXT = MODULE_BANNER_TEXT; // 8a 造的横幅正文（带“繁忙”，算繁忙类失败）
  const activeId = () => cdp.evalJs(`(() => { const k = document.querySelector('[data-task-item-key].bg-selected')?.getAttribute('data-task-item-key') || ''; return k.includes(':') ? k.slice(k.lastIndexOf(':') + 1) : k; })()`);
  const composerText = async () => String(await cdp.evalJs(`(document.querySelector('[data-testid="v4-composer-input"]') || {}).textContent || ''`));
  // 模型按钮上的文字：解析不出当前模型的会话，这里写的是“选择模型”（或暂时是空的）
  const modelText = async () => String(await cdp.evalJs(`((document.querySelector('[data-testid="chat-model-select-trigger"]') || {}).innerText || '').trim()`));
  const modelReady = (s) => Boolean(s) && !s.includes('选择模型');
  const cardTexts = async () => JSON.parse(await cdp.evalJs(`JSON.stringify([...document.querySelectorAll('.zcodepro-corner-card')].map((c) => c.innerText || ''))`));
  const stubCalls = async () => JSON.parse(await cdp.evalJs('JSON.stringify(window.__acStub.calls || [])'));
  const guardClicks = async () => JSON.parse(await cdp.evalJs('JSON.stringify((window.__acGuard && window.__acGuard.clicks) || [])'));
  const findLog = async (pred) => { const r = await acLog(); return (r.entries || []).find(pred) || null; };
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
  // 倒计时卡（输入框上方那张）什么时候出来、什么时候消失：页面里的观察者按变化记时刻和卡上的文字。
  // 装过就不重装
  const countdownTl = () => cdp.evalJs(`(() => {
    if (window.__cdObs) return 'kept';
    window.__cdTl = [];
    const rec = () => {
      const c = document.getElementById('zcp-switch-countdown');
      const on = Boolean(c);
      const last = window.__cdTl[window.__cdTl.length - 1];
      if (!last || last.on !== on) window.__cdTl.push({ on, at: Date.now(), text: on ? (c.innerText || '').replace(/\\s+/g, ' ').slice(-40) : '' });
    };
    window.__cdObs = new MutationObserver(rec);
    window.__cdObs.observe(document.body, { childList: true, subtree: true });
    rec();
    return 'armed';
  })()`);
  await countdownTl();
  // 造、放开、撤掉测试造的失败横幅：bannerTools（定义在文件前面），这里已经按本场景的页面连接造好了
  // 点发送的拦截：window 的捕获阶段，只拦发送按钮的点击，别的点击照常（定义在 GUARD_ARM_JS）
  await cdp.evalJs(GUARD_ARM_JS);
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

  const side = JSON.parse(await cdp.evalJs(`JSON.stringify([...document.querySelectorAll('[data-testid^="task-item-"]')].slice(0, 12).map((r) => r.getAttribute('data-testid').slice('task-item-'.length)))`));
  const sidFirst = await activeId();
  const sidOld = 'sess_uitest_sp_0001'; // 侧栏里没有的会话，8b 用
  // 从侧栏里按顺序挑两个模型可用的会话（排除当前正开着的），并先各打开一次等加载完（原因见文件头
  // 第 5 条）。以前直接拿第 2、3 行，碰到引用已删供应商的旧会话时模型按钮上是“选择模型”、发送按钮
  // 不启用，8a 及后面的小场景跟着全败（和 8f 一样跳过模型不可用的会话）
  const picked8 = [];
  if (sendable && /^sess_[0-9a-f-]+$/.test(String(sidFirst))) {
    for (const sid of side.filter((s) => s !== sidFirst && /^sess_[0-9a-f-]+$/.test(s))) {
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sid}"]').click()`);
      await waitFor(async () => (await activeId()) === sid, { timeoutMs: 10000, stepMs: 200, label: '打开会话 ' + sid.slice(0, 13) });
      // 先固定等 1.5 秒：模型按钮上的字在选中项变化后约 100 毫秒内被清空，等过这一段再去读，
      // 读到的才是这个会话的模型名；模型名出现后再留 2.5 秒让会话加载收尾
      await sleep(1500);
      const modelShown = await waitFor(async () => modelReady(await modelText()), { timeoutMs: 10000, stepMs: 200, label: '会话的模型显示出来' }).catch(() => false);
      if (!modelShown) {
        console.log('  诊断: 场景 8 跳过会话 ' + sid.slice(0, 13) + '（模型不可用，实际 ' + JSON.stringify(await modelText()).slice(0, 40) + '）');
        continue;
      }
      await sleep(2500);
      // 上一轮测试或探查留在这个会话输入框里的文字（见文件头第 6 条）：留着的话下面“输入框
      // 是空的”和横幅那一步都会失败。清掉，并把清掉的是什么打印出来
      const leftover = await composerText();
      if (leftover) {
        console.log('  诊断: 会话 ' + sid.slice(0, 13) + ' 的输入框里留着上次的文字 ' + JSON.stringify(leftover).slice(0, 60) + '，已清掉');
        await clearComposer();
      }
      picked8.push(sid);
      if (picked8.length === 2) break;
    }
  }
  const [sidB, sidC] = picked8;
  for (const s of picked8) handledSessions.add(s);
  const ready = picked8.length === 2 && /^sess_[0-9a-f-]+$/.test(String(sidFirst));
  assert(ready, '侧栏里找到两个模型可用的普通会话（实际 ' + picked8.map((s) => String(s).slice(0, 13)).join(',') + '，当前 ' + String(sidFirst).slice(0, 13) + '）');
  if (!(sendable && ready)) {
    console.log('  诊断: 拦截不管用或侧栏会话不够，跳过 Start Plan 的三个小场景');
  }
  if (sendable && ready) {
    await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidFirst}"]').click()`);
    await waitFor(async () => (await activeId()) === sidFirst, { timeoutMs: 10000, stepMs: 200, label: '切回第一个会话' });
    await sleep(1000);
    // 给后两个会话临时记上“当前选的模型是 Start Plan”
    setStartPlanModel([sidB, sidC], true);
    try {
      // 8d（“继续后切回”关着 → 切过去发、停在那里）和 8b 在同一轮看门狗里处理，这个开关要在那一轮之前就关掉。
      // 现在关：下面先等卡死看门狗查完一轮再造失败，处理这些失败的是再下一轮，在 50 多秒之后，
      // 注入层的配置缓存（30 秒）到那时早就重新读过设置了
      // 同一次保存里把“切过去之后至少等多久”写成 2500：8d 量它在真实页面里生不生效
      const cfgOff = await postAcConfig({ inPageSwitchBack: false, inPageSettleMs: 2500 });
      assert(cfgOff && cfgOff.ok && readAcConfig().inPageSwitchBack === false, '8d 设置里关掉“继续后切回”，配置文件里记下 inPageSwitchBack: false');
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
      // 造一张失败横幅（定义见 injectBusyBanner）。先带着处理标记：等失败日志写完、宿主能列出
      // 这次失败之后再放开
      const bannerIn = await injectBusyBanner();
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
        assert(stuckNow.b.message === BUSY_MSG && !('inPage' in stuckNow.b) && !('inPage' in stuckNow.c) && !('inPage' in stuckNow.o),
          '失败清单带上了日志里的失败原因；不再带“只能在窗口里继续”的标志（实际 ' + JSON.stringify({ message: stuckNow.b.message, keys: Object.keys(stuckNow.b) }) + '）');
      }
      // 8a：放开横幅，横幅扫描在当前会话的输入框里发
      await cdp.evalJs(`document.querySelector('[data-ac-test-banner] [data-testid="chat-error-banner"]').removeAttribute('data-zcodepro-ac')`);
      const log8a = await waitFor(() => findLog((e) => e.sessionId === sidB && e.path === 'in-page' && /窗口里发送/.test(String(e.result || ''))), { timeoutMs: 20000, stepMs: 500, label: '窗口内继续发出' }).catch(() => null);
      assert(Boolean(log8a) && /繁忙不计次数/.test(log8a.result), '8a 当前打开的 Start Plan 会话出现失败横幅：在它的输入框里发了“继续”，繁忙类失败不计次数（实际 ' + JSON.stringify(log8a && log8a.result) + '）');
      try { await cdp.shot(join(ROOT, 'start-plan-composer.png')); } catch { /* 截图失败不影响结论 */ }
      const text8a = await composerText();
      const clicks8a = await guardClicks();
      assert(clicks8a.length === 1 && clicks8a[0].testid === 'v4-composer-send' && clicks8a[0].text === '继续',
        '8a 点发送之前输入框里写入的是“继续”，发送按钮被点了一次，点击被拦下（实际 ' + clicks8a.length + ' 次，点之前输入框里是 ' + JSON.stringify(clicks8a[0] && clicks8a[0].text) + '）');
      assert(text8a === '', '8a 点完发送输入框被清空（替应用清的；实际 ' + JSON.stringify(text8a) + '）');
      assert((await cdp.evalJs(`Boolean(document.querySelector('[data-testid="v4-stop"]'))`)) === false, '8a 没有回合在跑（点击确实没发出去）');
      const calls8a = (await stubCalls()).filter((c) => c.sessionId === sidB);
      assert(calls8a.length === 0, '8a 没有向宿主发继续请求（/ac-continue 调用 ' + calls8a.length + ' 次）');
      const st8a = await helper('/ac-state');
      const rec8a = (st8a.sessions || {})[sidB];
      assert(Boolean(rec8a) && rec8a.failures === 0 && rec8a.sentFor === failedB, '8a 宿主记下这次继续、对上这次失败的时间，繁忙类失败不计次数（实际 ' + JSON.stringify(rec8a || null) + '）');
      // /ac-state 只列状态文件里已有的会话：这时第三个会话还没发过继续，不在清单里，8d 发出之后再核对它
      assert(!('inPage' in st8a), '8a /ac-state 不再带“只能在窗口里继续”的清单（实际 inPage=' + JSON.stringify(st8a.inPage) + '）');
      const mark8a = await cdp.evalJs(`(() => { const b = document.querySelector('[data-ac-test-banner] [data-testid="chat-error-banner"]'); return b ? b.getAttribute('data-zcodepro-ac') : 'gone'; })()`);
      assert(mark8a === '1', '8a 横幅做了处理标记，2 秒一轮的扫描不会重复发（实际 ' + JSON.stringify(mark8a) + '）');
      // 8a 的横幅到这里用完了，先撤掉：后面要来回切会话，留着的话切回来时可能被横幅扫描再处理一次
      await cdp.evalJs(`(() => { const w = document.querySelector('[data-ac-test-banner]'); if (w) w.remove(); })()`);
      // 8b、8d：两个不在窗口里的会话，由下一轮看门狗（最多 60 秒后）处理，失败早的先处理。
      // 8b 的会话在侧栏里找不到，弹卡片交还用户；8d 的会话切得过去，按上面关掉的“继续后切回”走
      const cardOld = await waitCard(sidOld, 95000, '8b 的卡片');
      assert(cardOld !== '', '8b 侧栏里找不到这个会话、切不过去：弹出卡片');
      if (cardOld) {
        try { await cdp.shot(join(ROOT, 'start-plan-card.png')); } catch { /* 截图失败不影响结论 */ }
        assert(cardOld.includes('自动继续失败') && cardOld.includes(BUSY_MSG), '8b 卡片标题是“自动继续失败”，写明模型给的失败原因（实际 ' + cardOld.slice(0, 50).replace(/\n/g, ' ') + '）');
        assert(cardOld.includes(SP_REASON), '8b 卡片写明没能自动切过去、点“继续”会再试一次，全文显示（实际 ' + cardOld.slice(-70).replace(/\n/g, ' ') + '）');
        assert((await stubCalls()).filter((c) => c.sessionId === sidOld).length === 0, '8b 没有向宿主发继续请求（另起进程发送 2026-12-13 已经去掉，切不过去直接弹卡片）');
        const btnsOld = JSON.parse(await cdp.evalJs(`JSON.stringify([...document.querySelectorAll('.zcodepro-corner-card')].filter((x) => (x.innerText || '').includes(${JSON.stringify(sidOld)})).flatMap((c) => [...c.querySelectorAll('button')].map((b) => b.textContent.trim())))`));
        assert(['跳转任务', '继续', '知道了', '×'].every((x) => btnsOld.includes(x)), '8b 卡片有跳转任务 / 继续 / 知道了和右上角的 ×（实际 ' + btnsOld.join('/') + '）');
        await clickCardButton(sidOld, '继续');
        await sleep(1500);
        const afterOld = (await cardTexts()).find((t) => t.includes(SP_SWITCH_FAILED)) || '';
        assert(afterOld !== '' && (await stubCalls()).filter((c) => c.sessionId === sidOld).length === 0,
          '8b 点“继续”：这个会话在侧栏里找不到、切不过去，卡片留着并说明原因，没有向宿主发继续请求');
        await clickCardButton(SP_SWITCH_FAILED, '知道了');
        await sleep(1200);
      }
      // 8d：“继续后切回”关着、会话不在窗口里 → 用户正看着别的会话，先弹倒计时卡；倒计时走完切过去发，
      // 发完停在那个会话里、不切回。和 8b 同一轮看门狗处理，排在 8b 的卡片后面（失败早的先处理）。
      //（“自动切换到失败会话中继续”那个开关 2026-12-13 并进了总开关，这里改测“继续后切回”这个开关）
      const logC = await waitFor(() => findLog((e) => e.sessionId === sidC && e.path === 'in-page' && /自动切到会话窗口发送/.test(String(e.result || ''))), { timeoutMs: 95000, stepMs: 500, label: '8d 自动切换发出' }).catch(() => null);
      assert(Boolean(logC), '8d “继续后切回”关着、会话不在窗口里：倒计时走完，切到那个会话，在它的输入框里发了“继续”（实际 ' + JSON.stringify(logC && logC.result) + '）');
      {
        // 倒计时卡什么时候出来、什么时候消失，由页面里的观察者记（countdownTl）。
        // 8b 和 8d 在同一轮看门狗里处理：8b 的卡片弹出后点了“继续”，会把当时正在显示着的 8d 倒计时卡
        // 先收掉（holdInflight，避免卡片按钮和自动切换同时动输入框），下一轮看门狗再弹一张完整的 15 秒
        // 倒计时卡。所以看点发送前最后一张倒计时卡（以前取第一张，因为旧代码点卡片“继续”不收倒计时卡）
        const tl = JSON.parse(await cdp.evalJs('JSON.stringify(window.__cdTl || [])'));
        const sendsC = await guardClicks();
        const sentAtC = sendsC.length ? sendsC[sendsC.length - 1].at : Infinity;
        const shown = [...tl].reverse().find((x) => x.on && x.at < sentAtC && /自动切过去发/.test(x.text));
        const gone = shown ? tl.find((x) => !x.on && x.at > shown.at) : null;
        const gapC = gone && sendsC.length ? sentAtC - gone.at : -1;
        assert(Boolean(shown) && Boolean(gone) && gone.at - shown.at >= 14000, '8d 切过去之前弹了倒计时卡，走完 15 秒才切（' + (shown ? '有卡' : '没弹卡') + '，' + (gone ? '显示了 ' + (gone.at - shown.at) + ' 毫秒' : '没等到它消失') + '，共记 ' + tl.filter((x) => x.on).length + ' 张）');
        // 配置里写的是 2500：切过去之后先等够这个时间才读写输入框，所以从倒计时卡消失（开始切会话）到点发送不少于 2500 毫秒
        assert(gapC >= 2500, '8d 配置项 inPageSettleMs: 2500 在页面里生效：倒计时卡消失到点发送隔了 ' + gapC + ' 毫秒（不少于 2500）');
        assert((await activeId()) === sidC, '8d “继续后切回”关着：发完停在那个会话里，没有切回（实际当前 ' + String(await activeId()).slice(0, 13) + '）');
        const textC = await composerText();
        assert(sendsC.length === 2 && sendsC[1].text === '继续', '8d 点发送之前输入框里写入的是“继续”，发送按钮又被点了一次（共 2 次，都被拦下；实际 ' + sendsC.length + ' 次，点之前输入框里是 ' + JSON.stringify(sendsC[1] && sendsC[1].text) + '）');
        assert(textC === '', '8d 点完发送输入框被清空（替应用清的；实际 ' + JSON.stringify(textC) + '）');
        assert((await stubCalls()).filter((c) => c.sessionId === sidC).length === 0, '8d 始终没有向宿主发继续请求');
        const stC = await helper('/ac-state');
        const recC = (stC.sessions || {})[sidC];
        assert(Boolean(recC) && recC.failures === 0 && recC.sentFor === failedC, '8d 宿主记下这次继续、对上这次失败的时间，繁忙类失败不计次数（实际 ' + JSON.stringify(recC || null) + '）');
        assert(!('inPage' in stC), '8d /ac-state 不再带“只能在窗口里继续”的清单（实际 inPage=' + JSON.stringify(stC.inPage) + '）');
        assert(!(await cardTexts()).some((t) => t.includes(SP_REASON)), '8d 切得过去的会话不弹“没能自动切过去”的卡片');
        try { await cdp.shot(join(ROOT, 'start-plan-switch-stay.png')); } catch { /* 截图失败不影响结论 */ }
      }
      // 设置改回默认（“继续后切回”开着）。postAcConfig 已经让页面丢掉缓存的旧值，下一轮看门狗读到的就是新设置
      const cfgOn = await postAcConfig({ inPageSwitchBack: true, inPageSettleMs: 800 });
      assert(cfgOn && cfgOn.ok && readAcConfig().inPageSwitchBack === true, '设置改回默认，配置文件里记下 inPageSwitchBack: true');
      assert(readAcConfig().inPageSettleMs === 800, '等待时间改回默认的 800，配置文件里记下 inPageSettleMs: 800（实际 ' + JSON.stringify(readAcConfig().inPageSettleMs) + '）');
      // 8d 停在第三个会话上：切回第二个会话，让它回到“不在窗口里”
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidB}"]').click()`);
      await waitFor(async () => (await activeId()) === sidB, { timeoutMs: 10000, stepMs: 200, label: '切回第二个会话' });
      await sleep(1200);

      // 8c：会话不在窗口里、设置里开着自动切换（默认）。另造一次失败，下一轮看门狗（最多 60 秒后）切到
      // 第三个会话、在它的输入框里写“继续”、点发送（被拦下），等界面接住发送（最多 2 秒），再切回第二个会话。
      // 清空输入框发的是真实按键；注入层在用户正在输入时不切（停止按键 3 秒后才切），这里离下一轮
      // 看门狗还有几十秒，不受影响
      const sinceC3 = Date.now();
      const failedC3 = writeBusyFailure(sidC, 'turn_ui_sp_c3', 4);
      // 只认写完这次失败之后的记录：8d 那次发送的记录是同一句话
      const logC3 = await waitFor(() => findLog((e) => e.sessionId === sidC && e.path === 'in-page' && Date.parse(e.at) >= sinceC3 - 1000 && /自动切到会话窗口发送/.test(String(e.result || ''))), { timeoutMs: 100000, stepMs: 500, label: '8c 自动切换发出' }).catch(() => null);
      assert(Boolean(logC3), '8c 会话不在窗口里、“继续后切回”开着：倒计时走完自动切过去，在它的输入框里发了“继续”（实际 ' + JSON.stringify(logC3 && logC3.result) + '）');
      const backOk = await waitFor(async () => (await activeId()) === sidB, { timeoutMs: 10000, stepMs: 200, label: '8c 切回第二个会话' }).then(() => true).catch(() => false);
      assert(backOk, '8c 发完切回原来打开的第二个会话（实际当前 ' + String(await activeId()).slice(0, 13) + '）');
      {
        const tl3 = JSON.parse(await cdp.evalJs('JSON.stringify(window.__cdTl || [])'));
        const lastShown = [...tl3].reverse().find((x) => x.on);
        assert(Boolean(lastShown) && /自动切过去发“继续”，发完切回/.test(lastShown.text), '8c 倒计时卡上写着“发完切回”（实际 ' + JSON.stringify(lastShown && lastShown.text) + '）');
      }
      assert(!(await cardTexts()).some((t) => t.includes(SP_REASON)), '8c 没有弹卡片');
      assert((await stubCalls()).filter((c) => c.sessionId === sidC).length === 0, '8c 没有向宿主发继续请求');
      assert((await guardClicks()).length === 3, '8c 发送按钮被点了一次（共 3 次，都被拦下；实际 ' + (await guardClicks()).length + ' 次）');
      const stC3 = await helper('/ac-state');
      const recC3 = (stC3.sessions || {})[sidC];
      assert(Boolean(recC3) && recC3.failures === 0 && recC3.sentFor === failedC3, '8c 宿主又记下这次继续、对上这次失败的时间，繁忙类失败不计次数（实际 ' + JSON.stringify(recC3 || null) + '）');
      // 切过去看一眼：第三个会话的输入框是空的（点发送之前是“继续”，拦截记下了；点完被替应用清空）。
      // 看完切回第二个会话
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidC}"]').click()`);
      await waitFor(async () => (await activeId()) === sidC, { timeoutMs: 10000, stepMs: 200, label: '打开第三个会话' });
      await sleep(1200);
      const clicksC3 = await guardClicks();
      assert(clicksC3.length === 3 && clicksC3[2].text === '继续', '8c 第三个会话的输入框里写入的是“继续”，发送按钮被点了一次（共 3 次，都被拦下；实际 ' + clicksC3.length + ' 次，点之前输入框里是 ' + JSON.stringify(clicksC3[2] && clicksC3[2].text) + '）');
      const textC3 = await composerText();
      assert(textC3 === '', '8c 点完发送输入框被清空，切回来再看也是空的（替应用清的；实际 ' + JSON.stringify(textC3) + '）');
        await cdp.evalJs('window.__cdTl.length = 0; 1');
      try { await cdp.shot(join(ROOT, 'start-plan-auto-switch.png')); } catch { /* 截图失败不影响结论 */ }
      await clearComposer(); // 已经是空的，这一步不动
      await cdp.evalJs(`document.querySelector('[data-testid="task-item-${sidB}"]').click()`);
      await waitFor(async () => (await activeId()) === sidB, { timeoutMs: 10000, stepMs: 200, label: '切回第二个会话' });
      await sleep(800);

      // 点了发送、90 秒内没有回合（点击被拦下，本来就不会有）：弹卡片告诉用户。
      // 三次发送各一张，按发送先后出，一张关了下一张才出来。繁忙类失败不计次数：没跑回合也不计
      // 8a 那张最早。卡片上的失败原因写的是横幅正文（横幅那条路带过来的是横幅上的文字，不是日志里
      // 供应商的原话），这里按原文找卡片
      const cardNt = await waitCard(BANNER_TEXT, 110000, '没跑回合的卡片');
      assert(cardNt !== '', '点了发送但 90 秒内没有回合：弹出卡片');
      if (cardNt) {
        // 卡片上的失败原因写的是横幅正文（横幅那条路带过来的是横幅上的文字，不是日志里供应商的原话）
        // 标题的取法和产品一致：取行内截断类标题元素，兜底首行。整行 textContent 会把标题和
        // 相对时间直接拼起来，截 30 字后跟卡片上的标题对不上（2026-12-07 实测）
        // 卡片上优先用宿主会话库的标题（截 40 字加省略号），兜底才用侧栏行的文字（截 30 字加省略号）；
        // 标题超过 30 字时两种截法带的省略号位置不同，这里比前 30 字（不带省略号）
        const titleB = await cdp.evalJs(`(() => {
          const row = document.querySelector('[data-testid="task-item-${sidB}"]');
          if (!row) return '';
          const tEl = row.querySelector('[class*="truncate"]');
          const text = ((tEl ? tEl.textContent : (row.innerText || '').split('\\n')[0]) || '').trim();
          return text.slice(0, 30);
        })()`);
        assert(cardNt.includes(titleB) && cardNt.includes(BANNER_TEXT) && cardNt.includes('自动继续失败'), '没跑回合的卡片写明是哪个会话、为什么失败（实际 ' + cardNt.slice(0, 60).replace(/\n/g, ' ') + '）');
        const stNt = await helper('/ac-state');
        const recNt = (stNt.sessions || {})[sidB];
        assert(Boolean(recNt) && recNt.failures === 0 && recNt.sentFor === failedB, '没跑回合：繁忙类失败不计次数（共 0 次），这次失败记成发过（实际 ' + JSON.stringify(recNt || null) + '）');
        assert((await guardClicks()).length === 3, '没有重复点发送');
        assert((await stubCalls()).filter((c) => c.sessionId === sidB).length === 0, '没跑回合也没有改成另起进程去继续');
        await clickCardButton(BANNER_TEXT, '知道了');
        await sleep(1200);
      }
      // 8c 那次发送同样没有回合：再弹一张卡片（原因写的是日志里的失败原因），关掉。
      // 8d 那次不弹：核对的时候这个会话已经有了更新的失败（8c 那次造的），注入层按“继续跑了回合、
      // 只是又失败”处理，交给下一轮扫描（2026-12-13 整套测试实测：记录里只有一条没跑回合）
      const moreNt = await waitCard(BUSY_MSG, 100000, '8c 没跑回合的卡片');
      assert(moreNt !== '', '8c 点了发送但 90 秒内没有回合：弹出卡片');
      if (moreNt) {
        assert(moreNt.includes('自动继续失败'), '没跑回合的卡片标题是“自动继续失败”（实际 ' + moreNt.slice(0, 40).replace(/\n/g, ' ') + '）');
        await clickCardButton(BUSY_MSG, '知道了');
        await sleep(1200);
      }
      {
        const stMore = await helper('/ac-state');
        const recMore = (stMore.sessions || {})[sidC];
        assert(Boolean(recMore) && recMore.failures === 0 && recMore.sentFor === failedC3, '8d、8c 没跑回合也不计次数：繁忙类失败共 0 次，最近一次记成发过（实际 ' + JSON.stringify(recMore || null) + '）');
        assert((await guardClicks()).length === 3, '没跑回合也没有重复点发送');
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

  // —— 场景 8e：目标会话的行不在页面里 → 只展开它所属的那一个分区（定义见前面）——
  try { await scenarioReveal(); } finally { removeBusyFailures(); }

  // —— 场景 8f：当前打开的会话有草稿时出失败横幅 → 倒计时卡 → 发“继续” → 草稿原样放回（定义见前面）——
  try { await scenarioDraft(); } finally { removeBusyFailures(); }

  // —— 场景 9：截断续写（DOM 造一行被截断的回复） ——
  // 判定条件（brokenTail）：最后一行是 assistant、文本 ≥300 字符、代码围栏数为奇数
  // 或结尾是省略号。这里造一行同时满足两个条件，确保真被识别。
  // 在第一个会话上做（上一个场景收尾时已经切回它）：它没有 Start Plan 的模型选择记录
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

  // 等注入层发出截断续写（2 秒一轮扫描）。截断续写也在会话窗口里发（2026-12-13 起只有这一种发法），
  // 不再调用宿主的 /ac-continue：看拦截记下的那次点击——点之前输入框里是专门的截断续写提示词。
  // 当前开着会话，注入层先弹 15 秒的倒计时卡，走完才发
  const clicksBefore9 = (await guardClicks()).length;
  const truncSent = await waitFor(async () => (await guardClicks()).slice(clicksBefore9).find((c) => c.testid === 'v4-composer-send' && String(c.text || '').length > 20) || null,
    { timeoutMs: 45000, stepMs: 500, label: '截断续写发出' }).catch(() => null);
  assert(truncSent !== null, '截断续写已发出（在会话窗口里点了发送，点击被拦下）');
  if (truncSent) {
    assert(!/^\s*继续\s*$/.test(String(truncSent.text)), '截断续写用的是专门的提示词（不是“继续”），长度 ' + String(truncSent.text).length);
  }
  // 记录里应有 truncation 类型的条目。要看的是“发出去了”的那条：被截断额度挡住时写的
  // 也是 truncation 类型（result 是 cap），只看类型会把没发出去也算成通过。
  // 记录是发出去不等结果地写的（logEntry 不 await），桩收到调用时记录可能还没落盘：
  // 等它出现，别只读一次（2026-12-07 实测读早了一次，断言误报）
  const hasTruncLog = await waitFor(async () => {
    const truncLog = await acLog();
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
  await finish();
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
