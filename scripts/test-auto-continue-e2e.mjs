// 自动继续端到端测试：在假家目录里起一个隔离的 helper 实例（真 HTTP），
// 把 /auto-continue、/ac-state、/ac-log、/ac-stuck 四个接口的行为跑一遍；
// 再对真实日志跑一遍 findStuckTasks 的等价逻辑，验证「失败后恢复的会话不再待救」。
// 还覆盖回合停止钩子的登记（跨平台的命令写法、认旧条目、卸载时摘掉）和宿主的进程号文件。
//
// 隔离方式（都不碰真实 ~/.zcode）：
// - ZCODE_DATA_BASE_DIR 指向 /var/tmp 下的临时目录，startHelper 的 dataRoot 参数也传这个目录；
// - ZCODE_LOG_DIR 指向这个目录下的 cli/log：ZCode 的运行日志默认在主目录下，不跟数据根走，
//   测试用 ZCode 自己认的这个变量把它换到假目录；
// - 钩子登记（ZCode 的 cli/config.json）用 startHelper 的 zcodeConfigFile 参数换到假目录里的文件。
//
// 用法：node scripts/test-auto-continue-e2e.mjs
// 退出码 0 = 全过。

import { mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, appendFileSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = '/var/tmp/zcp-ac-e2e';
const DATA_BASE = join(ROOT, 'home');
const DATA_ROOT = join(DATA_BASE, '.zcode');
const FAKE_LOG_DIR = join(DATA_ROOT, 'cli', 'log');
const ZCODE_CONFIG = join(DATA_ROOT, 'cli', 'config.json');
const HOOK_SCRIPT = fileURLToPath(new URL('../hooks/stop-hook.mjs', import.meta.url));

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

// 测试隔离的看守：所有启动宿主的测试脚本都必须把钩子登记（ZCode 的 cli/config.json）换到临时文件。
// startHelper 每次启动都会往那份配置里登记回合停止钩子，测试不传 zcodeConfigFile 的话写的是开发者
// 真实的 ~/.zcode/cli/config.json（2026-12-14 实测：跑 npm test 把它写成了系统 node 的路径，
// 重启 zcode-pro 之前空回复续写一直是坏的）。逐个脚本找 startHelper( 的调用，括号配对取出参数来看
function helpersWithoutConfigOverride() {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const offenders = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
    const text = readFileSync(join(dir, name), 'utf8');
    let at = 0;
    for (;;) {
      const i = text.indexOf('startHelper(', at);
      if (i < 0) break;
      at = i + 'startHelper('.length;
      if (text[i - 1] === "'") continue; // 字符串里的（这个看守函数自己那一处），不是调用
      let depth = 1;
      let j = at;
      for (; j < text.length && depth > 0; j += 1) {
        if (text[j] === '(') depth += 1;
        else if (text[j] === ')') depth -= 1;
      }
      const args = text.slice(at, j - 1);
      if (!/\bzcodeConfigFile\b/.test(args)) offenders.push(name + ': ' + args.replace(/\s+/g, ' ').trim().slice(0, 90));
    }
  }
  return offenders;
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(DATA_ROOT, { recursive: true });
  writeFileSync(join(DATA_ROOT, 'zcodepro.json'), JSON.stringify({ enabled: true }));
  // startHelper 会读 v2/setting.json，缺了也不影响本测试涉及的接口

  const port = await freePort();
  const token = 'test-token-' + Date.now();
  process.env.ZCODE_DATA_BASE_DIR = DATA_BASE;
  process.env.ZCODE_LOG_DIR = FAKE_LOG_DIR;

  const helper = await import('../src/host/helper.mjs');
  const startOne = async (p) => helper.startHelper({
    port: p,
    token,
    dataRoot: DATA_ROOT,
    state: {},
    listenTries: 2,
    // 覆盖项都指向假目录：避免启动补写（视觉配置、划词翻译配置、钩子登记）落到真实 ~/.zcode
    visionFile: join(DATA_ROOT, 'vision.json'),
    translateFile: join(DATA_ROOT, 'translate.json'),
    zcodeConfigFile: ZCODE_CONFIG,
  });
  const server = await startOne(port);
  const base = `http://127.0.0.1:${port}`;

  try {
    // ========== 0. 测试隔离 ==========
    {
      const offenders = helpersWithoutConfigOverride();
      assert(offenders.length === 0, 'scripts 下每一处 startHelper 调用都把钩子登记换到了临时文件（没换的：' + JSON.stringify(offenders) + '）');
    }

    // ========== 1. 鉴权 ==========
    const noToken = await fetch(base + '/auto-continue').then((r) => r.json());
    assert(noToken.ok === false, '不带 token 的请求被拒');

    // ========== 1b. 钩子登记：写进 ZCode 的配置，不改总开关，带上超时 ==========
    {
      assert(existsSync(ZCODE_CONFIG), '启动后在 ZCode 的配置文件里登记了回合停止钩子（文件原先不存在）');
      const zcfg = JSON.parse(readFileSync(ZCODE_CONFIG, 'utf8'));
      const ours = (zcfg.hooks?.events?.Stop || []).flatMap((g) => g.hooks || []);
      // 这个测试跑在系统 node 下：命令就是“加单引号的可执行文件 加单引号的脚本”
      const want = "'" + process.execPath + "' '" + HOOK_SCRIPT + "'";
      assert(ours.length === 1 && ours[0].type === 'command' && ours[0].command === want,
        '登记一条：命令里是运行宿主的那个可执行文件的绝对路径和脚本的绝对路径（实际 ' + JSON.stringify(ours.map((h) => h.command)) + '）');
      assert(ours[0].timeout === 10, '超时 10 秒');
      assert(zcfg.hooks.enabled === undefined, '不打开 ZCode 的钩子总开关');
      let q = await req(base, token, '/auto-continue');
      assert(q.hooksEnabled === false, '总开关没开：GET /auto-continue 的 hooksEnabled 是 false');

      // 配置里已经有旧写法的条目、别的工具的钩子、总开关是用户自己打开的：再启动一次
      const oldCommand = 'node ' + JSON.stringify(HOOK_SCRIPT);
      writeFileSync(ZCODE_CONFIG, JSON.stringify({
        hooks: {
          enabled: true,
          events: {
            Stop: [
              { matcher: '', hooks: [{ type: 'command', command: oldCommand }] },
              { hooks: [{ type: 'command', command: 'echo other-tool' }, { type: 'command', command: oldCommand }] },
            ],
            PreToolUse: [{ hooks: [{ type: 'command', command: 'echo x' }] }],
          },
        },
        model: { default: 'keep-me' },
      }, null, 2));
      const port2 = await freePort();
      const server2 = await startOne(port2);
      await new Promise((resolve) => server2.close(resolve));
      const z2 = JSON.parse(readFileSync(ZCODE_CONFIG, 'utf8'));
      const stopHooks = z2.hooks.events.Stop.flatMap((g) => (g.hooks || []).map((h) => h.command));
      assert(z2.hooks.enabled === true, '总开关是用户自己打开的：不动它');
      assert(stopHooks.length === 2 && stopHooks.includes(want) && stopHooks.includes('echo other-tool') && !stopHooks.includes(oldCommand),
        '旧写法的条目换成现在的，别的工具的钩子保留，没有重复（实际 ' + JSON.stringify(stopHooks) + '）');
      assert(z2.hooks.events.Stop[0].hooks.length === 1 && z2.hooks.events.Stop[1].hooks.length === 1, '只剩我们一条的那个分组被摘掉，别的分组保留');
      assert(z2.model.default === 'keep-me' && Array.isArray(z2.hooks.events.PreToolUse), '配置里别的内容原样保留');
      q = await req(base, token, '/auto-continue');
      assert(q.hooksEnabled === true, '总开关开着：hooksEnabled 是 true');
      // 已经是现在的写法：再启动不重写配置文件
      const before = readFileSync(ZCODE_CONFIG, 'utf8');
      const mtime = statSync(ZCODE_CONFIG).mtimeMs;
      const port3 = await freePort();
      const server3 = await startOne(port3);
      await new Promise((resolve) => server3.close(resolve));
      assert(readFileSync(ZCODE_CONFIG, 'utf8') === before && statSync(ZCODE_CONFIG).mtimeMs === mtime, '登记没有变化时不重写配置文件');
    }
    // ========== 1b-2. 命令写法按运行时和平台分开 ==========
    // 宿主跑在 ZCode 自带的运行时里（ZCode 的可执行文件加 ELECTRON_RUN_AS_NODE=1）时，命令里必须带上这个
    // 环境变量：ZCode 运行命令型钩子时不带它，不带的话拉起的是 ZCode 的图形界面，脚本一行没跑就崩了
    //（2026-12-14 在隔离目录里实测）。路径按平台加引号：Windows 的 cmd 用双引号，POSIX 的 sh 用单引号
    {
      const { stopHookCommand, isOurStopHook } = helper;
      const nodeCmd = stopHookCommand(HOOK_SCRIPT, { electron: false, platform: 'linux' });
      assert(nodeCmd === "'" + process.execPath + "' '" + HOOK_SCRIPT + "'", '系统 node 跑的宿主：不带环境变量，路径加单引号（实际 ' + nodeCmd + '）');
      const electronLinux = stopHookCommand(HOOK_SCRIPT, { electron: true, platform: 'linux' });
      assert(electronLinux === "ELECTRON_RUN_AS_NODE=1 '" + process.execPath + "' '" + HOOK_SCRIPT + "'",
        'ZCode 的运行时跑的宿主（Linux/macOS）：命令前面加“变量=值”（实际 ' + electronLinux + '）');
      const electronWin = stopHookCommand('C:\\Users\\a b\\ZCodePro\\hooks\\stop-hook.mjs', { electron: true, platform: 'win32' });
      assert(electronWin === 'set "ELECTRON_RUN_AS_NODE=1" && "' + process.execPath + '" "C:\\Users\\a b\\ZCodePro\\hooks\\stop-hook.mjs"',
        'Windows：set "变量=值" && 命令，路径加双引号、反斜杠原样（实际 ' + electronWin + '）');
      assert(!electronWin.includes('\\\\'), 'Windows 命令里反斜杠不翻倍（JSON.stringify 那种写法 cmd 不认）');
      const tricky = stopHookCommand("/opt/it's/zcode-pro/hooks/stop-hook.mjs", { electron: false, platform: 'darwin' });
      assert(tricky === "'" + process.execPath + "' '/opt/it'\\''s/zcode-pro/hooks/stop-hook.mjs'", 'POSIX：路径里的单引号按 shell 的写法转义（实际 ' + tricky + '）');

      // 哪些条目算我们登记的
      const pipScript = '/usr/lib/python3/site-packages/zcode_pro/app/hooks/stop-hook.mjs';
      assert(isOurStopHook({ command: 'node ' + pipScript }, '/elsewhere/hooks/stop-hook.mjs'),
        'pip 装的（路径里是 zcode_pro）也算我们的：以前只认 zcode-pro，pip 用户每次启动都多登记一条');
      assert(isOurStopHook({ command: '"C:\\Apps\\ZCode-Pro\\hooks\\stop-hook.mjs"' }, '/elsewhere/hooks/stop-hook.mjs'),
        '目录名大小写不一样也算');
      const own = '/home/me/src/myfork/hooks/stop-hook.mjs';
      assert(isOurStopHook({ command: JSON.stringify('/usr/bin/node') + ' ' + JSON.stringify(own) }, own),
        '仓库放在不叫 zcode-pro 的目录里：按旧写法（JSON 转义）登记的自己那份也认得出来');
      assert(isOurStopHook({ command: "'/usr/bin/node' '" + own + "'" }, own), '按现在的写法登记的自己那份也认得出来');
      assert(!isOurStopHook({ command: 'node /opt/other-tool/hooks/stop-hook.mjs' }, own), '别的工具自己的 stop-hook.mjs 不算我们的');
      assert(!isOurStopHook({ command: 'echo zcode-pro' }, own), '命令里只有目录名、没有脚本名的不算');
      assert(!isOurStopHook({ type: 'command' }, own) && !isOurStopHook(null, own), '没有命令的条目不算，也不报错');

      // 卸载：只摘我们那一条，别的钩子和总开关不动；空了的分组和键去掉
      writeFileSync(ZCODE_CONFIG, JSON.stringify({
        hooks: {
          enabled: true,
          events: {
            Stop: [
              { matcher: '', hooks: [{ type: 'command', command: 'node ' + pipScript }, { type: 'command', command: 'echo keep-me' }] },
              { hooks: [{ type: 'command', command: electronLinux }] },
            ],
            PreToolUse: [{ hooks: [{ type: 'command', command: 'echo x' }] }],
          },
        },
        model: { default: 'keep-me' },
      }, null, 2));
      const removed = helper.removeStopHookRegistration();
      const afterRemove = JSON.parse(readFileSync(ZCODE_CONFIG, 'utf8'));
      assert(removed === 2, '卸载时摘掉两条我们的登记（实际 ' + removed + '）');
      assert(afterRemove.hooks.events.Stop.length === 1 && afterRemove.hooks.events.Stop[0].hooks.length === 1
        && afterRemove.hooks.events.Stop[0].hooks[0].command === 'echo keep-me',
        '别的钩子留着（实际 ' + JSON.stringify(afterRemove.hooks.events.Stop) + '）');
      assert(afterRemove.hooks.enabled === true && Array.isArray(afterRemove.hooks.events.PreToolUse) && afterRemove.model.default === 'keep-me',
        '总开关、别的事件、配置里别的内容都不动');
      assert(helper.removeStopHookRegistration() === 0, '再卸一次：没有可摘的，返回 0');
      // 只剩我们一条时摘完，Stop 这个键和空掉的 events、hooks 一起去掉，不留空壳
      writeFileSync(ZCODE_CONFIG, JSON.stringify({ hooks: { events: { Stop: [{ hooks: [{ type: 'command', command: 'node ' + pipScript }] }] } }, model: { default: 'm' } }));
      helper.removeStopHookRegistration();
      const bare = JSON.parse(readFileSync(ZCODE_CONFIG, 'utf8'));
      assert(!('hooks' in bare) && bare.model.default === 'm', '摘完只剩空壳的 hooks 整个去掉，别的内容不动（实际 ' + JSON.stringify(bare) + '）');
      // 配置文件不存在、不是 JSON、hooks 不是对象：不报错
      unlinkSync(ZCODE_CONFIG);
      assert(helper.removeStopHookRegistration() === 0, '配置文件不存在：返回 0，不报错');
      writeFileSync(ZCODE_CONFIG, 'not json');
      assert(helper.removeStopHookRegistration() === 0, '配置文件不是 JSON：返回 0，不报错');
      writeFileSync(ZCODE_CONFIG, JSON.stringify({ hooks: 'oops' }));
      assert(helper.removeStopHookRegistration() === 0, 'hooks 不是对象：返回 0，不报错');
      // 再启动一份：重新登记上
      const portFix = await freePort();
      const serverFix = await startOne(portFix);
      await new Promise((resolve) => serverFix.close(resolve));
      const fixed = JSON.parse(readFileSync(ZCODE_CONFIG, 'utf8'));
      assert(fixed.hooks && Array.isArray(fixed.hooks.events.Stop) && fixed.hooks.events.Stop.length === 1, '再启动一份：重新登记上');
    }

    // ========== 1c. 宿主的存活文件 ==========
    const PID_FILE = join(DATA_ROOT, 'zcodepro.pid');
    assert(readFileSync(PID_FILE, 'utf8').trim() === String(process.pid),
      '宿主启动时写下自己的进程号（钩子靠它判断 zcode-pro 在不在运行）');
    {
      // 监听没成功的宿主不写：端口被占的那份起来就会退出，先写了会把正在运行的那份的进程号覆盖掉
      unlinkSync(PID_FILE);
      let rejected = false;
      try { await startOne(port); } catch { rejected = true; }
      assert(rejected && !existsSync(PID_FILE), '端口被占、没监听成功的宿主不写进程号文件');
      // 退出时只摘“文件里记的还是自己的进程号”的那份：被别的进程改写过就不是自己的了
      writeFileSync(PID_FILE, '999999999\n');
      helper.releaseHelperPidFiles();
      assert(existsSync(PID_FILE), '文件里是别的进程的进程号：退出时不删');
      // 再启动一份：重新写上自己的进程号。这时退出，文件删掉
      const portPid = await freePort();
      const serverPid = await startOne(portPid);
      assert(existsSync(PID_FILE) && readFileSync(PID_FILE, 'utf8').trim() === String(process.pid), '再启动一份：进程号文件重新写上');
      helper.releaseHelperPidFiles();
      assert(!existsSync(PID_FILE), '文件里是自己的进程号：退出时删掉');
      // 文件已经不在了也不报错
      helper.releaseHelperPidFiles();
      await new Promise((resolve) => serverPid.close(resolve));
    }

    // ========== 2. /auto-continue GET：空配置 ==========
    let r = await req(base, token, '/auto-continue');
    assert(r.ok === true, 'GET /auto-continue 成功');
    assert(r.rhythms === undefined, '不再返回节奏预设表');

    // ========== 3. 写入新结构 ==========
    r = await req(base, token, '/auto-continue', {
      method: 'POST',
      body: { config: { enabled: true, rhythm: 'custom', custom: { startSec: 90, factor: 2 }, maxConsecutive: 4, stuckAfterMin: 45, inPageSettleMs: 1500 } },
    });
    assert(r.ok === true, 'POST 新结构配置成功');
    const onDisk = JSON.parse(readFileSync(join(DATA_ROOT, 'auto-continue.json'), 'utf8'));
    assert(!('rhythm' in onDisk) && onDisk.custom.startSec === 90 && onDisk.custom.factor === 2,
      '两个数字落盘，节奏档名（旧键）不再保存');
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
    assert(!('rhythm' in afterClamp), '节奏档名不再保存（请求里带了也不写）');
    assert(afterClamp.maxConsecutive === 20, '次数上限收到 20');
    assert(afterClamp.custom.startSec === 0 && afterClamp.custom.factor === 10, '自定义数字收到边界');
    assert(afterClamp.stuckAfterMin === 45, '未提交的键保持原值');
    assert(afterClamp.inPageSettleMs === 30000, '等待时间上限收到 30 秒');
    // 设置页保存时不带 inPageSettleMs（这个值只在配置文件里改）：文件里已有的值不被冲掉
    r = await req(base, token, '/auto-continue', { method: 'POST', body: { config: { enabled: true } } });
    const afterSave = JSON.parse(readFileSync(join(DATA_ROOT, 'auto-continue.json'), 'utf8'));
    assert(afterSave.inPageSettleMs === 30000, '设置页保存不带这个键：配置文件里的值保持不变');
    assert(r.config && r.config.maxConsecutive === 20 && r.config.custom.startSec === 0 && r.config.custom.factor === 10 && r.config.inPageSettleMs === 30000,
      'POST 返回的是实际写进文件的配置（收窄、合并之后的），不是请求里送来的那份（实际 ' + JSON.stringify(r.config) + '）');
    // 2026-12-16：数字键给了 null、空串、空白：算“没配置”，整个键不写，磁盘上的旧值保留。
    // 以前先被 Number() 变成 0 再收窄到下限，设置页输入框清空后保存会让这类设置变成最小值
    r = await req(base, token, '/auto-continue', { method: 'POST', body: { config: { maxConsecutive: null, stuckAfterMin: '', resendAfterMin: '   ', switchCountdownSec: true } } });
    const afterNull = JSON.parse(readFileSync(join(DATA_ROOT, 'auto-continue.json'), 'utf8'));
    assert(r.ok === true && afterNull.maxConsecutive === 20 && afterNull.stuckAfterMin === 45,
      '数字键给 null、空串：不覆盖磁盘上的旧值（实际 ' + JSON.stringify([afterNull.maxConsecutive, afterNull.stuckAfterMin]) + '）');
    assert(!('resendAfterMin' in afterNull) && !('switchCountdownSec' in afterNull), '数字键给空白、布尔值：这个键不写进文件（由注入层取默认值）');

    // ========== 4b. 只带一部分键的 POST：缺的按磁盘上的值补，磁盘上也没有用现在的默认值 ==========
    {
      const acFile = join(DATA_ROOT, 'auto-continue.json');
      rmSync(acFile, { force: true });
      rmSync(acFile + '.bak', { force: true });
      r = await req(base, token, '/auto-continue', { method: 'POST', body: { config: { custom: { factor: 2 } } } });
      assert(r.ok === true && r.config.custom.startSec === 30 && r.config.custom.factor === 2,
        '配置文件还没有、只填了倍数：起步等待用现在的默认值 30 秒（以前这里写的是老的 120 秒）（实际 ' + JSON.stringify(r.config && r.config.custom) + '）');
      // 磁盘上还是老结构、请求只带一部分键：先迁移再合并，用户当时选的等待时间不丢
      writeFileSync(acFile, JSON.stringify({ enabled: true, rhythm: 'safe', maxConsecutive: 4 }));
      r = await req(base, token, '/auto-continue', { method: 'POST', body: { config: { enabled: false } } });
      const migratedByPost = JSON.parse(readFileSync(acFile, 'utf8'));
      assert(migratedByPost.enabled === false && !('rhythm' in migratedByPost) && migratedByPost.custom.startSec === 300 && migratedByPost.custom.factor === 2 && migratedByPost.maxConsecutive === 4,
        '老结构 + 只改开关：先按“保守”档换算成 300 秒 ×2 再合并，不把等待时间变成默认值（实际 ' + JSON.stringify(migratedByPost) + '）');
      assert(existsSync(acFile + '.bak') && JSON.parse(readFileSync(acFile + '.bak', 'utf8')).rhythm === 'safe', '迁移前的原件留了 .bak');
      unlinkSync(acFile + '.bak');
    }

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
    assert(!('rhythm' in r.config) && r.config.custom.startSec === 120 && r.config.custom.factor === 1.3,
      '更早的旧配置：等待参数换成两个数字，没写过时按老默认 120 秒 ×1.3（行为不变）');
    assert(r.config.maxConsecutive === 5, '老 maxRetries=8 不照搬，用新默认 5');
    const migrated = JSON.parse(readFileSync(legFile, 'utf8'));
    assert(!('rhythm' in migrated) && !('maxRetries' in migrated), '迁移结果已落盘、旧键已清');
    assert(existsSync(legFile + '.bak'), '迁移前留了 .bak');
    const bak = JSON.parse(readFileSync(legFile + '.bak', 'utf8'));
    assert(bak.maxRetries === 8 && Array.isArray(bak.permanentPatterns), '.bak 是迁移前的旧内容');

    // ========== 5b. 1.14.0 的节奏档迁移成两个数字 ==========
    unlinkSync(legFile + '.bak');
    // 选了预设档：按那一档的数字换算，升级后等待时间不变（选预设时填的自定义数字不生效，所以不沿用）
    writeFileSync(legFile, JSON.stringify({ enabled: true, rhythm: 'safe', custom: { startSec: 60, factor: 2 }, maxConsecutive: 4 }));
    r = await req(base, token, '/auto-continue');
    assert(!('rhythm' in r.config) && r.config.custom.startSec === 300 && r.config.custom.factor === 2 && r.config.maxConsecutive === 4,
      '选了“保守”档的旧配置：换算成 300 秒 ×2，其它设置不变（实际 ' + JSON.stringify(r.config) + '）');
    writeFileSync(legFile, JSON.stringify({ enabled: true, rhythm: 'fast' }));
    r = await req(base, token, '/auto-continue');
    assert(r.config.custom.startSec === 30 && r.config.custom.factor === 1.5, '选了“快”档：换算成 30 秒 ×1.5');
    // 自定义档：两个数字是用户自己填的，原样保留；已删掉的那一行设置（draftPromptSec）顺手清掉
    writeFileSync(legFile, JSON.stringify({ enabled: true, rhythm: 'custom', custom: { startSec: 45, factor: 1.1 }, draftPromptSec: 90 }));
    r = await req(base, token, '/auto-continue');
    assert(!('rhythm' in r.config) && !('draftPromptSec' in r.config) && r.config.custom.startSec === 45 && r.config.custom.factor === 1.1,
      '自定义档：数字原样保留，已删掉的旧键清掉');
    // 只有已删掉的那一行设置、数字也在：只清键，数字不动（不能被换成老默认）
    writeFileSync(legFile, JSON.stringify({ enabled: true, custom: { startSec: 20, factor: 1 }, draftPromptSec: 60 }));
    r = await req(base, token, '/auto-continue');
    assert(!('draftPromptSec' in r.config) && r.config.custom.startSec === 20, '只清掉没人读的键，自己填的数字不动');
    // 已经是当前结构：不迁移、不留 .bak
    unlinkSync(legFile + '.bak');
    writeFileSync(legFile, JSON.stringify({ enabled: true, custom: { startSec: 25, factor: 1.2 } }));
    r = await req(base, token, '/auto-continue');
    assert(r.config.custom.startSec === 25 && !existsSync(legFile + '.bak'), '已经是当前结构的配置不改动');

    // ========== 6. /ac-state：按会话计数、归零、繁忙不计数、撤回计数 ==========
    const sidA = 'sess_testaaaa-1111-2222-3333-444444444444';
    const sidB = 'sess_testbbbb-1111-2222-3333-444444444444';
    r = await req(base, token, '/ac-state');
    assert(r.ok === true && Object.keys(r.sessions).length === 0, '初始状态为空');
    assert(!('stamps' in r), '没有全局时间戳（每小时总量上限已经去掉）');

    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'failure', failedAt: '2026-01-01T00:00:01Z' } });
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'failure', failedAt: '2026-01-01T00:00:02Z' } });
    r = await req(base, token, '/ac-state');
    assert(r.sessions[sidA].failures === 2, '同会话连续两次失败记到 2');
    assert(r.sessions[sidA].sentFor === '2026-01-01T00:00:02Z', 'sentFor 记最后一次失败时间');

    // 繁忙类失败继续后不计数：失败次数不动，但 lastAt 和 sentFor 照记（重发窗口靠它们）
    const before = r.sessions[sidA];
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'failure', failedAt: '2026-01-01T00:00:03Z', noCount: true } });
    r = await req(base, token, '/ac-state');
    assert(r.sessions[sidA].failures === before.failures, '带 noCount 的发送不加失败次数（实际 ' + r.sessions[sidA].failures + '）');
    assert(r.sessions[sidA].sentFor === '2026-01-01T00:00:03Z' && r.sessions[sidA].lastAt >= before.lastAt, '带 noCount 的发送照样记 sentFor 和 lastAt');
    // 截断续写另记，不受 noCount 影响
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'truncation', noCount: true } });
    r = await req(base, token, '/ac-state');
    assert(r.sessions[sidA].truncations === 1 && r.sessions[sidA].failures === 2, '截断续写单独计数');
    // 2026-12-16：截断续写不带失败时间，原来记的那次失败（sentFor）保留。以前清成空串，同一次失败的
    //“已经发过”就认不出来了
    assert(r.sessions[sidA].sentFor === '2026-01-01T00:00:03Z', '截断续写不带失败时间：sentFor 保留原来的值（实际 ' + JSON.stringify(r.sessions[sidA].sentFor) + '）');

    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'reset', sessionId: sidA } });
    r = await req(base, token, '/ac-state');
    assert(!r.sessions[sidA], '回合正常完成后该会话计数归零');

    // 撤回计数：减 1、不低于 0
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidA, kind: 'failure' } });
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'unrecord', sessionId: sidA } });
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'unrecord', sessionId: sidA } });
    r = await req(base, token, '/ac-state');
    assert(r.sessions[sidA].failures === 0, '撤回计数减到 0 为止，不出现负数（实际 ' + r.sessions[sidA].failures + '）');
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'reset', sessionId: sidA } });

    // 两个会话互不影响
    await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: sidB, kind: 'failure' } });
    r = await req(base, token, '/ac-state');
    assert(!r.sessions[sidA] && r.sessions[sidB].failures === 1, '会话之间计数独立');

    // 非法 sessionId 被拒
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'reset', sessionId: '../etc/passwd' } });
    assert(r.ok === false && r.code === 'ac-state-invalid', '非法 sessionId 被拒');

    // 未知 op 被拒（truncation-sent 是旧版留下的，已经没有代码调用）
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'nope', sessionId: sidB } });
    assert(r.ok === false, '未知 op 被拒');
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'truncation-sent', sessionId: sidB } });
    assert(r.ok === false, '已经没人调用的 truncation-sent 按未知操作拒掉');
    // record-send 也要有合法的会话号：以前它例外，拿不到会话号时照样能写，状态文件里会多出一条键是空串的记录
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', kind: 'failure' } });
    assert(r.ok === false && r.code === 'ac-state-invalid', 'record-send 不带会话号被拒');
    r = await req(base, token, '/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: '../etc/passwd', kind: 'failure' } });
    assert(r.ok === false && r.code === 'ac-state-invalid', 'record-send 带非法会话号被拒');
    r = await req(base, token, '/ac-state');
    assert(!('' in r.sessions) && !('../etc/passwd' in r.sessions), '状态里没有键是空串或非法会话号的记录（实际键 ' + JSON.stringify(Object.keys(r.sessions)) + '）');
    assert(r.inPage === undefined, 'GET /ac-state 不再返回“只能在窗口里继续”的清单（inPage）');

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

    // ========== 6c. 状态条目保留 48 小时：要盖得住失败清单读的日志（当天和前一天） ==========
    {
      const stateFile = join(DATA_ROOT, 'auto-continue-state.json');
      const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
      const h30 = 'sess_test_h30_1111-2222-3333-444444444444';
      const h50 = 'sess_test_h50_1111-2222-3333-444444444444';
      raw.sessions[h30] = { failures: 3, truncations: 0, lastAt: Date.now() - 30 * 3600 * 1000, sentFor: 'F-30h' };
      raw.sessions[h50] = { failures: 3, truncations: 0, lastAt: Date.now() - 50 * 3600 * 1000, sentFor: 'F-50h' };
      writeFileSync(stateFile, JSON.stringify(raw));
      await req(base, token, '/ac-state', { method: 'POST', body: { op: 'ack', sessionId: h30, failedAt: 'F-30h' } });
      const kept = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert(kept.sessions[h30] && kept.sessions[h30].sentFor === 'F-30h',
        '30 小时前的条目留着：昨天失败的会话还要靠它认“这次失败已经发过”（以前 24 小时就清）');
      assert(!kept.sessions[h50], '50 小时前的条目清掉：那之前的失败已经不在日志读的范围里');
    }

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
    const big = Array.from({ length: 260 }, (_, i) => ({ at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), sessionId: 's', kind: 'failure', path: 'in-page', result: `r${i}` }));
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

    // ========== 7b. ZCode 回合停止钩子的判定记录合并进列表 ==========
    {
      // 钩子是另一个进程，往单独的文件里一行一条地追加（auto-continue-hook.log）
      writeFileSync(join(DATA_ROOT, 'auto-continue-log.json'), JSON.stringify([
        { at: '2026-01-01T00:00:01Z', sessionId: 's1', kind: 'failure', path: 'in-page', result: '窗口里发的' },
        { at: '2026-01-01T00:00:03Z', sessionId: 's1', kind: 'failure', path: 'in-page', result: '后来的' },
      ]));
      writeFileSync(join(DATA_ROOT, 'auto-continue-hook.log'), [
        JSON.stringify({ at: '2026-01-01T00:00:02Z', sessionId: 's1', kind: 'hook', result: '空回复，钩子发了“继续”' }),
        '写到一半的一行',
        JSON.stringify({ at: '2026-01-01T00:00:04Z', sessionId: 's2', kind: 'hook', result: '最新的一条' }),
      ].join('\n') + '\n');
      r = await req(base, token, '/ac-log');
      assert(r.total === 4 && r.entries.map((e) => e.result).join(' | ') === '最新的一条 | 后来的 | 空回复，钩子发了“继续” | 窗口里发的',
        '两份记录按时间合并，最新的在前，写到一半的行跳过（实际 ' + JSON.stringify(r.entries.map((e) => e.result)) + '）');
      assert(r.entries[0].source === 'hook' && r.entries[0].kind === 'hook' && r.entries[1].source === undefined,
        '钩子的条目带 source=hook，其它条目不带');
      r = await req(base, token, '/ac-log?offset=1&limit=2');
      assert(r.total === 4 && r.entries.length === 2 && r.entries[0].result === '后来的', '分页按合并后的总数算');
      r = await req(base, token, '/ac-log', { method: 'DELETE' });
      r = await req(base, token, '/ac-log');
      // 2026-12-16：清空只清注入层写的记录。钩子的判定记录是钩子另一个进程写的排查记录（哪次续写过、
      // 哪次出过异常），清空操作没有界面入口，留着它却会把这些线索抹掉
      assert(r.total === 2 && r.entries.every((e) => e.source === 'hook') && r.entries[0].result === '最新的一条',
        '清空记录后只剩钩子的判定记录（实际 ' + r.total + ' 条）');
      assert(existsSync(join(DATA_ROOT, 'auto-continue-hook.log')) && readFileSync(join(DATA_ROOT, 'auto-continue-hook.log'), 'utf8').includes('最新的一条'),
        '清空记录不动钩子的判定记录');
    }


    // ========== 9. /ac-stuck：结构完整 ==========
    r = await req(base, token, '/ac-stuck');
    assert(r.ok === true, '/ac-stuck 可用');
    // started：每个会话最近一次 turn.started 的时间，注入层核对“继续发出后跑没跑回合”要用
    assert(Array.isArray(r.tasks) && Array.isArray(r.failed) && Array.isArray(r.completed) && Array.isArray(r.started),
      '/ac-stuck 返回 tasks / failed / completed / started 四个数组');

    // ========== 10. 真实日志上的待救清单（回归：恢复过的会话不该待救） ==========
    // 把昨天和今天的真实日志复制进假目录的 cli/log 下（ZCODE_LOG_DIR 指向它），看 findStuckTasks 的输出；
    // 重点验证：已经 turn.completed 过的会话不出现在 failed 里
    const realLogDir = join(process.env.HOME || '', '.zcode', 'cli', 'log');
    const fakeLogDir = FAKE_LOG_DIR;
    mkdirSync(fakeLogDir, { recursive: true });
    let copied = 0;
    // 取样日期写死：下面几条断言按具体会话号（sess_160fe258 等）核对，那些记录就在这两天里，
    // 换成别的日期这些断言会变成空转（会话不在样本里 → “不包含”永远成立，等于没测）。
    // ZCode 日志按天滚动、只留最近几天，样本被滚掉时整组跳过并明确说明，不假装通过
    const SAMPLE_DAYS = ['zcode-2026-12-04.jsonl', 'zcode-2026-12-05.jsonl'];
    const sampleMissing = SAMPLE_DAYS.filter((f) => !existsSync(join(realLogDir, f)));
    for (const f of SAMPLE_DAYS) {
      if (!existsSync(join(realLogDir, f))) continue;
      const lines = readFileSync(join(realLogDir, f), 'utf8').split('\n');
      // 只留和自动继续相关的事件，控制体积（原文件几十 MB）
      const keep = lines.filter((l) => l
        && (l.includes('"event":"turn.failed"') || l.includes('"event":"turn.completed"')
          || l.includes('"event":"turn.started"') || l.includes('"event":"model.request.failed"')
          || l.includes('"event":"v4.stop') || l.includes('background_task.tracking.')
          || l.includes('"event":"subagent.')));
      writeFileSync(join(fakeLogDir, f), keep.join('\n') + '\n');
      copied += keep.length;
    }
    if (copied === 0 || sampleMissing.length) {
      // 日志已滚动清理（实测 12-04、12-05 已被清掉）：这组断言没有可比样本，跳过。
      // 不换日期取别的两天——那样写死的会话号不在样本里，断言会恒真，等于没测
      console.log('skip: 真实日志样本缺失（' + (sampleMissing.join(', ') || '空') + '），跳过“真实日志上的待救清单”这组断言');
    } else {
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
    }
    // completed 只统计 12 小时内跑完回合的会话，具体有哪些随时间变化，
    // 所以只验证结构与字段，不绑死某个会话（绑死会让测试过几天自己失效）
    r = await req(base, token, '/ac-stuck');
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

    // ========== 12. 失败清单带 stopped：是不是用户点停的由宿主按停止事件判断 ==========
    // 一个会话失败前 1 秒有 v4.stop 事件（用户点的停止），一个没有；两个都列出来、
    // 各带 stopped 标志，由注入层按标志决定跳不跳过（以前宿主直接把用户点停的过滤掉，
    // 注入层只能靠失败文案里有没有 cancelled 猜）
    const stopSid = 'sess_e2e_user_stopped';
    const sysSid = 'sess_e2e_cancelled_no_stop';
    appendFileSync(join(fakeLogDir, todayName), [
      JSON.stringify({ timestamp: ago(20 * 60e3), sessionId: stopSid, event: 'v4.stop.foreground_execution_inspected', context: { runtimeStopKind: 'stopped' } }),
      JSON.stringify({ timestamp: ago(20 * 60e3 - 1000), sessionId: stopSid, event: 'model.request.failed', context: { statusMessage: 'Model request was cancelled.' } }),
      JSON.stringify({ timestamp: ago(20 * 60e3 - 1100), sessionId: stopSid, event: 'turn.failed', status: 'cancelled' }),
      JSON.stringify({ timestamp: ago(18 * 60e3), sessionId: sysSid, event: 'model.request.failed', context: { statusMessage: 'Model request was cancelled.' } }),
      JSON.stringify({ timestamp: ago(18 * 60e3 - 100), sessionId: sysSid, event: 'turn.failed', status: 'cancelled' }),
    ].join('\n') + '\n');
    r = await req(base, token, '/ac-stuck');
    const stopF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === stopSid) : null;
    const sysF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === sysSid) : null;
    assert(stopF && stopF.stopped === true, '失败前 10 秒内有停止事件的：列出来并带 stopped=true（实际 ' + JSON.stringify(stopF) + '）');
    assert(sysF && sysF.stopped === false, '没有停止事件的取消：stopped=false（实际 ' + JSON.stringify(sysF) + '）');
    assert(stopF && String(stopF.message).includes('cancelled'), '用户点停的条目照样带失败原因，两种取消文案相同');
    assert(r.failed.every((f) => typeof f.stopped === 'boolean' && typeof f.retryable === 'boolean'), '失败清单每条都带布尔型的 stopped 和 retryable');

    // ========== 12b. 点停之后马上又发了“继续”、新回合很快失败：不算用户点停的 ==========
    // 卡片上的“继续”就是这么做的（点停悬着的回合，再发继续）。新回合离那次点停不到 10 秒就失败，
    // 只按“失败前 10 秒内有停止事件”判会把它当成用户停的，注入层就不续了
    const reSid = 'sess_e2e_stopped_then_continued';
    appendFileSync(join(fakeLogDir, todayName), [
      { timestamp: ago(15 * 60e3), sessionId: reSid, event: 'turn.started', turnId: 't1' },
      { timestamp: ago(15 * 60e3 - 2000), sessionId: reSid, event: 'v4.stop.foreground_execution_inspected', context: { runtimeStopKind: 'stopped' } },
      { timestamp: ago(15 * 60e3 - 2100), sessionId: reSid, event: 'turn.failed', status: 'cancelled' },
      { timestamp: ago(15 * 60e3 - 5000), sessionId: reSid, event: 'turn.started', turnId: 't2' },
      { timestamp: ago(15 * 60e3 - 9000), sessionId: reSid, event: 'model.request.failed', context: { statusMessage: '模型繁忙，请稍后重试或切换模型。', statusCode: 429, reason: 'rate_limited', retryable: true } },
      { timestamp: ago(15 * 60e3 - 9100), sessionId: reSid, event: 'turn.failed' },
      // ZCode 自己判了不可重试、原因是请求无效：注入层据此不自动继续
      { timestamp: ago(14 * 60e3), sessionId: 'sess_e2e_invalid_request', event: 'model.request.failed', context: { statusMessage: 'Unexpected Something', statusCode: 400, reason: 'invalid_request', retryable: false } },
      { timestamp: ago(14 * 60e3 - 100), sessionId: 'sess_e2e_invalid_request', event: 'turn.failed' },
    ].map((o) => JSON.stringify(o)).join('\n') + '\n');
    r = await req(base, token, '/ac-stuck');
    const reF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === reSid) : null;
    assert(reF && reF.stopped === false, '点停之后起过新回合、新回合失败：stopped=false（实际 ' + JSON.stringify(reF && reF.stopped) + '）');
    assert(reF && reF.reason === 'rate_limited' && reF.retryable === true && reF.statusCode === 429, '失败条目带上 ZCode 给的原因和可否重试（实际 ' + JSON.stringify(reF && { reason: reF.reason, retryable: reF.retryable }) + '）');
    const invF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === 'sess_e2e_invalid_request') : null;
    assert(invF && invF.reason === 'invalid_request' && invF.retryable === false, 'ZCode 判不可重试的失败：retryable=false，原因照带');
    // 新追加的行只读一次也认得出：上面这些条目都是上一次扫描之后追加的，上一节的条目还在
    assert(Array.isArray(r.failed) && r.failed.some((f) => f.sessionId === stopSid), '增量读：之前读过的条目还在清单里');

    // ========== 13. 失败清单带会话属于哪个项目 ==========
    // 侧栏里没显示出这个会话的行时（项目折着，或它排在“显示更多”后面），注入层切过去之前
    // 只展开它所在的那一个分区，靠的是这里带的归属。归属读的是侧栏的任务索引库
    //（v2/tasks-index.sqlite 的 tasks.project_id）：一个会话属于某个项目，一个不属于任何项目
    //（列在“任务”分区里），一个不在索引库里。索引库不存在时（本测试前面的章节）不带这两个字段
    {
      mkdirSync(join(DATA_ROOT, 'v2'), { recursive: true });
      const { DatabaseSync } = await import('node:sqlite');
      const idx = new DatabaseSync(join(DATA_ROOT, 'v2', 'tasks-index.sqlite'));
      try {
        idx.exec('create table tasks (task_id text primary key, archived integer, deleted integer, project_id text)');
        idx.prepare('insert into tasks values (?, 0, 0, ?)').run('sess_e2e_in_project', 'proj-111');
        idx.prepare('insert into tasks values (?, 0, 0, null)').run('sess_e2e_no_project');
        idx.prepare('insert into tasks values (?, 1, 0, ?)').run('sess_e2e_archived', 'proj-111');
        idx.prepare('insert into tasks values (?, 0, 1, ?)').run('sess_e2e_deleted', 'proj-111');
        // 会话库里有标题：/ac-stuck 给失败条目带上，卡片上显示它而不是 sess_xxx。
        // 会话库默认固定在主目录下，这里用 ZCode 自己认的环境变量把它指到假目录，建一个只带 session 表的
        mkdirSync(join(DATA_ROOT, 'cli', 'db'), { recursive: true });
        process.env.ZCODE_SESSION_DB_PATH = join(DATA_ROOT, 'cli', 'db', 'db.sqlite');
        const sdb = new DatabaseSync(process.env.ZCODE_SESSION_DB_PATH);
        try {
          sdb.exec('create table session (id text primary key, title text)');
          sdb.prepare('insert into session values (?, ?)').run('sess_e2e_in_project', '  写了一半的文档  ');
        } finally { sdb.close(); }
      } finally { idx.close(); }
      const projSid = 'sess_e2e_in_project';
      const looseSid = 'sess_e2e_no_project';
      appendFileSync(join(fakeLogDir, todayName), [
        JSON.stringify({ timestamp: ago(17 * 60e3), sessionId: projSid, event: 'model.request.failed', context: { statusMessage: '模型繁忙，请稍后重试或切换模型。' } }),
        JSON.stringify({ timestamp: ago(17 * 60e3 - 100), sessionId: projSid, event: 'turn.failed' }),
        JSON.stringify({ timestamp: ago(16 * 60e3), sessionId: looseSid, event: 'model.request.failed', context: { statusMessage: '模型繁忙，请稍后重试或切换模型。' } }),
        JSON.stringify({ timestamp: ago(16 * 60e3 - 100), sessionId: looseSid, event: 'turn.failed' }),
      ].join('\n') + '\n');
      r = await req(base, token, '/ac-stuck');
      const projF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === projSid) : null;
      const looseF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === looseSid) : null;
      const againSys = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === sysSid) : null;
      assert(projF && projF.projectId === 'proj-111' && projF.indexed === true, '索引库里属于某个项目的会话：带它的项目号（实际 ' + JSON.stringify(projF && { projectId: projF.projectId, indexed: projF.indexed }) + '）');
      assert(looseF && looseF.projectId === '' && looseF.indexed === true, '索引库里不属于任何项目的会话：项目号是空的，照样说明查到了（实际 ' + JSON.stringify(looseF && { projectId: looseF.projectId, indexed: looseF.indexed }) + '）');
      assert(againSys && againSys.projectId === undefined && againSys.indexed === undefined, '索引库里没有的会话：不带归属（实际 ' + JSON.stringify(againSys && { projectId: againSys.projectId, indexed: againSys.indexed }) + '）');
      assert(projF.title === '写了一半的文档' && projF.archived === false && projF.deleted === false,
        '失败条目带会话库里的标题（去掉首尾空白），没归档、没删除（实际 ' + JSON.stringify(projF && [projF.title, projF.archived, projF.deleted]) + '）');
      // 归档、删除过的会话：带上标志，注入层据此直接跳过，不白切一次、不弹没法处理的卡
      appendFileSync(join(fakeLogDir, todayName), [
        JSON.stringify({ timestamp: ago(15 * 60e3), sessionId: 'sess_e2e_archived', event: 'model.request.failed', context: { statusMessage: '模型繁忙，请稍后重试或切换模型。' } }),
        JSON.stringify({ timestamp: ago(15 * 60e3 - 100), sessionId: 'sess_e2e_archived', event: 'turn.failed' }),
        JSON.stringify({ timestamp: ago(14 * 60e3), sessionId: 'sess_e2e_deleted', event: 'turn.failed' }),
      ].join('\n') + '\n');
      r = await req(base, token, '/ac-stuck');
      const archF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === 'sess_e2e_archived') : null;
      const delF = Array.isArray(r.failed) ? r.failed.find((f) => f.sessionId === 'sess_e2e_deleted') : null;
      assert(archF && archF.archived === true && archF.deleted === false, '归档的会话带 archived=true（实际 ' + JSON.stringify(archF && [archF.archived, archF.deleted]) + '）');
      assert(delF && delF.deleted === true && delF.archived === false, '删除过的会话带 deleted=true（以前这个标志查出来了却没带出去）（实际 ' + JSON.stringify(delF && [delF.archived, delF.deleted]) + '）');
    }

    // ========== 12c. 日志文件被整个重写：从头读 ==========
    {
      const onlySid = 'sess_e2e_after_rewrite';
      writeFileSync(join(fakeLogDir, todayName), [
        { timestamp: ago(10 * 60e3), sessionId: onlySid, event: 'model.request.failed', context: { statusMessage: '模型繁忙，请稍后重试或切换模型。' } },
        { timestamp: ago(10 * 60e3 - 100), sessionId: onlySid, event: 'turn.failed' },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n');
      r = await req(base, token, '/ac-stuck');
      assert(r.failed.some((f) => f.sessionId === onlySid) && !r.failed.some((f) => f.sessionId === 'sess_e2e_in_project'),
        '当天的日志被重写：按新的内容从头读，重写之前的会话不再在清单里');
    }

    // ========== 12d. 大文件分块读：块边界落在一行中间、半个多字节字符中间，都不丢行 ==========
    // 每块 8MB。先把文件垫到第 8MB 的前一个字节正好是“占”字的第一个字节（一个字三个字节，
    // 也就是块边界落在这个字中间），边界两边紧挨着放失败的会话，再垫到超过两块
    {
      const CH = 8 * 1024 * 1024;
      const parts = [];
      let bytes = 0;
      const add = (str) => { parts.push(str); bytes += Buffer.byteLength(str, 'utf8'); };
      // 开头几个空格是 JSON 允许的空白，用来对齐字节位置
      const padLine = (spaces, n) => ' '.repeat(spaces) + JSON.stringify({ timestamp: ago(9 * 60e3), sessionId: 'sess_e2e_pad', event: 'tool.call.completed', context: { pad: '占'.repeat(n) } }) + '\n';
      const pair = (sid, ms) => [
        { timestamp: ago(ms), sessionId: sid, event: 'model.request.failed', context: { statusMessage: '模型繁忙，请稍后重试或切换模型。' } },
        { timestamp: ago(ms - 50), sessionId: sid, event: 'turn.failed' },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n';
      const want = new Set();
      const unit = padLine(0, 20);
      // 留出一千多字节给下面那一行（它最长一千字节左右）
      while (bytes < CH - 1100) add(unit);
      // “占”串在那一行里从第 prefix 个字节开始。调空格数，让这一行里某个“占”字正好跨过块边界
      const prefix = Buffer.byteLength(padLine(0, 0).slice(0, -3), 'utf8');
      const spaces = ((CH - 1 - bytes - prefix) % 3 + 3) % 3;
      add(padLine(spaces, 300));
      const lineBytes = Buffer.byteLength(padLine(spaces, 300), 'utf8');
      assert(CH - bytes > 0 && CH - bytes < 300 && (CH - 1 - (bytes - lineBytes) - prefix - spaces) % 3 === 0,
        '垫到块边界附近，有一个“占”字跨过块边界（边界前还剩 ' + (CH - bytes) + ' 字节）');
      // 紧挨着块边界放两对失败的会话：前一对有一行跨过块边界，后一对紧跟在半个字后面
      add(pair('sess_e2e_before_edge', 8 * 60e3));
      add(pair('sess_e2e_after_edge', 8 * 60e3 - 1000));
      want.add('sess_e2e_before_edge'); want.add('sess_e2e_after_edge');
      // 再垫过第二块边界，中间每隔一段放一对
      let i = 0;
      while (bytes < 2 * CH + 1000) {
        add(unit); add(unit); add(unit);
        if (i % 500 === 0) { const sid = 'sess_e2e_big_' + i; add(pair(sid, 7 * 60e3 - i)); want.add(sid); }
        i += 1;
      }
      writeFileSync(join(fakeLogDir, todayName), parts.join(''));
      const t0 = Date.now();
      r = await req(base, token, '/ac-stuck');
      const firstMs = Date.now() - t0;
      const got = new Set(r.failed.map((f) => f.sessionId));
      const missing = [...want].filter((sid) => !got.has(sid));
      assert(missing.length === 0 && got.size === want.size, '分块读不丢行：' + want.size + ' 对失败的会话全部读到（缺 ' + JSON.stringify(missing) + '）');
      // 再问三次取最快的一次：这台机器负载高时单次会无故慢一倍以上（2026-12-14 实测同一轮里 54 和
      // 127 毫秒都出现过），取最快的一次才看得出接口本身的开销
      let secondMs = Infinity;
      for (let k = 0; k < 3; k += 1) {
        const t1 = Date.now();
        await req(base, token, '/ac-stuck');
        secondMs = Math.min(secondMs, Date.now() - t1);
      }
      // 只和首次比，不设固定的毫秒下限：没有新内容时这次接口本身（查会话库等）在负载高的机器上
      // 就要 50 多毫秒，原来“至少 50 毫秒”的下限会把正常的机器判成失败（2026-12-14 实测：首次 217
      // 毫秒时下限是 54 毫秒，第二次 58 毫秒）。首次读的是上面垫的 16 MB 日志，之后如果还在重读
      // 就是和首次差不多，一半足够分开
      assert(secondMs < firstMs / 2, '没有新内容时再问一次不用重读日志（首次 ' + firstMs + ' 毫秒，之后三次里最快 ' + secondMs + ' 毫秒）');
    }

    // ========== 14. 按会话问它属于哪个项目（/ac-task-info） ==========
    // 自动继续切到别的会话发“继续”、发完要切回原来打开的那个时用：原来那个的行可能排在
    // “显示更多”后面，注入层要先知道它属于哪个分区。只读，读的也是上面那个索引库
    {
      r = await req(base, token, '/ac-task-info?sessionId=sess_e2e_in_project');
      assert(r.ok === true && r.projectId === 'proj-111' && r.archived === false && r.deleted === false, '属于某个项目的会话：返回它的项目号（实际 ' + JSON.stringify(r) + '）');
      r = await req(base, token, '/ac-task-info?sessionId=sess_e2e_no_project');
      assert(r.ok === true && r.projectId === '', '不属于任何项目的会话：项目号是空串（实际 ' + JSON.stringify(r) + '）');
      r = await req(base, token, '/ac-task-info?sessionId=sess_e2e_not_in_index');
      assert(r.ok === false && r.projectId === undefined, '索引库里没有的会话：ok 为 false，不带项目号（实际 ' + JSON.stringify(r) + '）');
      r = await req(base, token, '/ac-task-info');
      assert(r.ok === false, '不带会话 id：拒绝（实际 ' + JSON.stringify(r) + '）');
      r = await req(base, token, '/ac-task-info?sessionId=' + encodeURIComponent('../etc/passwd'));
      assert(r.ok === false, '会话 id 里有斜杠：拒绝，不拿去查库（实际 ' + JSON.stringify(r) + '）');
      const noToken = await fetch(base + '/ac-task-info?sessionId=sess_e2e_in_project').then((x) => x.json());
      assert(noToken.ok === false, '没带令牌：和别的接口一样拒绝（实际 ' + JSON.stringify(noToken) + '）');
    }

    // ========== 15. 回合停止钩子有没有跟着回合结束一起运行（GET /auto-continue 的 hookStale） ==========
    // ZCode 只在会话进程启动时读一次钩子登记：登记变了之后，已经在运行的会话每次回合结束钩子都不跑，
    // 也不报错（2026-12-14 实测过一个会话）。钩子每跑一次会在诊断日志 stop-hook.log 里记一行带会话号的
    //“收到什么”；有会话跑完了回合却没有它那一行，就提示重启 ZCode。
    // 放在最后：这里把当天的假日志整个重写，前面的断言都跑完了
    {
      const acFile = join(DATA_ROOT, 'auto-continue.json');
      const hookLog = join(DATA_ROOT, 'stop-hook.log');
      const logToday = join(fakeLogDir, todayName);
      // 宿主这个进程启动头 2 秒内的回合结束不看：等启动满 5 秒再往后造
      if (process.uptime() < 5) await new Promise((resolve) => setTimeout(resolve, (5 - process.uptime()) * 1000 + 200));
      const zPrev = readFileSync(ZCODE_CONFIG, 'utf8');
      // 总开关由这一节自己打开：1b 之后别的步骤可能又改过这个文件，不指望它留着开着的状态
      const zOn = JSON.parse(zPrev);
      zOn.hooks = { ...(zOn.hooks && typeof zOn.hooks === 'object' ? zOn.hooks : {}), enabled: true };
      writeFileSync(ZCODE_CONFIG, JSON.stringify(zOn, null, 2));
      const done = (sid, atMs) => JSON.stringify({ timestamp: new Date(atMs).toISOString(), sessionId: sid, event: 'turn.completed' }) + '\n';
      // 钩子诊断日志里“收到什么”的那一行（新格式行尾带会话号；withSid 为假是升级前的老格式）
      const ran = (sid, atMs, withSid = true) => new Date(atMs).toISOString()
        + ' stdin 长度=400 回复长度=300 回复结尾=' + JSON.stringify('好了。') + ' toolCallCount=0' + (withSid ? ' 会话=' + sid : '') + '\n';
      // 配置文件的修改时间也算起点（保存之前跑完的回合不看）：先把它拨到一小时前，起点就只剩进程启动时间
      writeFileSync(acFile, JSON.stringify({ enabled: true }));
      utimesSync(acFile, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
      rmSync(hookLog, { force: true });
      writeFileSync(logToday, '');
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false, '没有会话跑完回合：不提示');
      // 有会话 1 秒前跑完回合，诊断日志里没有它：提示
      const sA = 'sess_e2e_hook_a';
      const tA = Date.now() - 1000;
      writeFileSync(logToday, done(sA, tA));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === true, '有会话跑完回合、钩子没跟着跑：提示（实际 ' + r.hookStale + '）');
      // 钩子在它回合结束时跑过：不提示。那一行的时间故意放在回合结束之后 3 秒：按时间对不上
      //（老格式的容差只有前后 2 秒），只有读到行尾的会话号才判得出“跑过”
      writeFileSync(hookLog, ran(sA, tA + 3000));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false, '钩子在这个会话回合结束时跑过（那一行带会话号）：不提示');
      // 钩子的那一行比回合结束早了不止 2 秒（是上一个回合的）：仍然算没跑
      writeFileSync(hookLog, ran(sA, tA - 5000));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === true, '钩子的记录是 5 秒前的（上一个回合的），这次回合结束没有：提示');
      // 诊断日志里是升级前的老格式（不带会话号）：按时间对
      writeFileSync(hookLog, ran('', tA - 100, false));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false, '诊断日志里是不带会话号的老格式：时间对得上，不提示');
      writeFileSync(hookLog, ran('', tA - 6000, false));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === true, '老格式、时间是 6 秒前（前 5 秒之内没有）：提示');
      // 回复结尾里恰好出现“会话=”这几个字：会话号按行尾最后一处取，不被它带偏
      writeFileSync(hookLog, new Date(tA + 3000).toISOString() + ' stdin 长度=400 回复长度=300 回复结尾=' + JSON.stringify('请看 会话=sess_fake 结束') + ' toolCallCount=0 会话=' + sA + '\n');
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false, '回复正文里出现“会话=”：会话号照样按行尾取到，不提示');
      // 行尾会话号是别的会话：不替这个会话顶数
      writeFileSync(hookLog, ran('sess_e2e_other', tA + 3000));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === true, '钩子只为别的会话跑过：这个会话照样提示');
      // 另一个会话也跑完了回合、确实没有它：照样提示（别的会话钩子正常挡不住）
      appendFileSync(logToday, done('sess_e2e_hook_c', Date.now() - 600));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === true, '另一个会话跑完回合时钩子没跑：照样提示');
      // 子代理会话本来就不触发钩子：不算
      writeFileSync(logToday, done('sess_subagent_e2e', Date.now() - 500));
      rmSync(hookLog, { force: true });
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false, '子代理会话跑完回合：不提示');
      // 自动继续关着（那时钩子不写日志）：不核对
      writeFileSync(logToday, done('sess_e2e_hook_d', Date.now() - 500));
      writeFileSync(acFile, JSON.stringify({ enabled: false }));
      utimesSync(acFile, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false && r.hooksEnabled === true, '自动继续关着：不核对');
      // 钩子总开关关着：不核对（这一种设置页另有提示）
      writeFileSync(acFile, JSON.stringify({ enabled: true }));
      utimesSync(acFile, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
      writeFileSync(ZCODE_CONFIG, JSON.stringify({ ...zOn, hooks: { ...zOn.hooks, enabled: false } }, null, 2));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false && r.hooksEnabled === false, '钩子总开关关着：不核对');
      writeFileSync(ZCODE_CONFIG, JSON.stringify(zOn, null, 2));
      // 回合结束在配置保存之前：不看（关着自动继续的那段时间钩子不写日志，不算它没跑）
      const savedAt = Date.now();
      writeFileSync(acFile, JSON.stringify({ enabled: true }));
      writeFileSync(logToday, done('sess_e2e_hook_e', savedAt - 300));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === false, '回合结束在这次保存配置之前：不提示（实际 ' + r.hookStale + '）');
      // 保存 2 秒之后又有会话跑完回合、钩子没跑：提示
      while (Date.now() < savedAt + 2300) await new Promise((resolve) => setTimeout(resolve, 100));
      appendFileSync(logToday, done('sess_e2e_hook_f', Date.now()));
      r = await req(base, token, '/auto-continue');
      assert(r.hookStale === true, '保存配置之后又有会话跑完回合、钩子没跑：提示');
      // 这一步改过的 ZCode 配置文件原样放回去
      writeFileSync(ZCODE_CONFIG, zPrev);
    }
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
