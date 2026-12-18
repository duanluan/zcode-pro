// ZCode Pro 自身更新的守护测试：安装方式识别、安装目录推导、版本比较与解析，
// 以及“每次 ZCode 启动只自动更新一次”的领取标记。
// 零依赖，node scripts/test-self-update.mjs（或 npm test）直接跑，全绿退出码 0。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  installMethodFromPath,
  npmPrefixFromPath,
  pypiLayoutFromPath,
  isUserSiteInstall,
  isNewerVersion,
  isVersionString,
  normalizeTagVersion,
  parseAurVersion,
  parsePipLatestVersion,
  parseNpmVersion,
  parsePacmanVersion,
  parsePyProbeOutput,
  quoteCmdArg,
  redactHomePath,
} from '../src/host/self-update.mjs';
import { defaultConfig, ensurePip, selfVerifyScriptPackage } from '../src/host/helper.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0;
const check = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
};

// 1. 安装方式识别
const methodCases = [
  ['/usr/lib/node_modules/zcode-pro/src/host/helper.mjs', 'npm'],
  ['/home/u/.nvm/versions/node/v22.12.0/lib/node_modules/zcode-pro/src/host/helper.mjs', 'npm'],
  ['C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\zcode-pro\\src\\host\\helper.mjs', 'npm'],
  ['C:\\Users\\u\\AppData\\Roaming\\npm\\Node_Modules\\ZCode-Pro\\src\\host\\helper.mjs', 'npm'],
  ['/home/u/.local/share/pnpm/global/5/node_modules/zcode-pro/src/host/helper.mjs', ''],
  ['/home/u/.local/share/pnpm/global/5/node_modules/.pnpm/zcode-pro@1.15.0/node_modules/zcode-pro/src/host/helper.mjs', ''],
  ['/home/u/.config/yarn/global/node_modules/zcode-pro/src/host/helper.mjs', ''],
  ['C:\\Users\\u\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\zcode-pro\\src\\host\\helper.mjs', ''],
  ['/home/u/.bun/install/global/node_modules/zcode-pro/src/host/helper.mjs', ''],
  ['/venv/lib/python3.12/site-packages/zcode_pro/app/src/host/helper.mjs', 'pypi'],
  ['/usr/lib/python3/dist-packages/zcode_pro/app/src/host/helper.mjs', 'pypi'],
  ['/home/u/.local/pipx/venvs/zcode-pro/lib/python3.12/site-packages/zcode_pro/app/src/host/helper.mjs', 'pypi'],
  ['C:\\venv\\Lib\\site-packages\\zcode_pro\\app\\src\\host\\helper.mjs', 'pypi'],
  ['/usr/lib/zcode-pro/src/host/helper.mjs', 'aur'],
  ['/home/u/.local/share/zcode-pro/src/host/helper.mjs', 'script'],
  ['/opt/zcode-pro/share/zcode-pro/src/host/helper.mjs', 'script'],
  ['C:\\Users\\u\\AppData\\Local\\ZCodePro\\src\\host\\helper.mjs', 'script'],
  ['/home/u/workspaces/zcode-pro/src/host/helper.mjs', ''],
  ['/tmp/zcode-pro/src/host/helper.mjs', ''],
  ['', ''],
];
for (const [p, want] of methodCases) {
  const got = installMethodFromPath(p);
  check(got === want, `安装方式 ${JSON.stringify(p)} => ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`);
}

// 2. npm 全局前缀
const prefixCases = [
  ['/usr/lib/node_modules/zcode-pro/src/host/helper.mjs', '/usr'],
  ['/home/u/.nvm/versions/node/v22.12.0/lib/node_modules/zcode-pro/src/host/helper.mjs', '/home/u/.nvm/versions/node/v22.12.0'],
  ['C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\zcode-pro\\src\\host\\helper.mjs', 'C:/Users/u/AppData/Roaming/npm'],
  ['C:\\Users\\u\\AppData\\Roaming\\npm\\Node_Modules\\ZCode-Pro\\src\\host\\helper.mjs', 'C:/Users/u/AppData/Roaming/npm'],
  ['/home/u/.local/share/pnpm/global/5/node_modules/zcode-pro/src/host/helper.mjs', ''],
  ['/home/u/.config/yarn/global/node_modules/zcode-pro/src/host/helper.mjs', ''],
  ['/home/u/.bun/install/global/node_modules/zcode-pro/src/host/helper.mjs', ''],
  ['/home/u/custom/lib/node_modules/zcode-pro/src/host/helper.mjs', '/home/u/custom'],
  ['/home/u/not-npm/src/host/helper.mjs', ''],
];
for (const [p, want] of prefixCases) {
  const got = npmPrefixFromPath(p);
  check(got === want, `npm 前缀 ${JSON.stringify(p)} => ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`);
}

// 3. PyPI 环境推导
{
  const venv = pypiLayoutFromPath('/venv/lib/python3.12/site-packages/zcode_pro/app/src/host/helper.mjs');
  check(venv && venv.prefix === '/venv' && venv.pyVersion === '3.12', 'venv 环境推导正确');
  check(venv && venv.packageRoot === '/venv/lib/python3.12/site-packages/zcode_pro', 'PyPI 包根路径正确');
  const user = pypiLayoutFromPath('/home/u/.local/lib/python3.11/site-packages/zcode_pro/app/src/host/helper.mjs');
  check(user && user.prefix === '/home/u/.local' && user.pyVersion === '3.11', '用户级 site-packages 推导正确');
  const win = pypiLayoutFromPath('C:\\Users\\u\\AppData\\Local\\Programs\\Python\\Python312\\Lib\\site-packages\\zcode_pro\\app\\src\\host\\helper.mjs');
  check(win && win.prefix === 'C:/Users/u/AppData/Local/Programs/Python/Python312' && win.pyVersion === '', 'Windows 环境推导正确');
  const sysDist = pypiLayoutFromPath('/usr/lib/python3/dist-packages/zcode_pro/app/src/host/helper.mjs');
  check(sysDist && sysDist.prefix === '/usr' && sysDist.pyVersion === '3', '系统 dist-packages 推导正确');
  const lib64 = pypiLayoutFromPath('/usr/lib64/python3.12/site-packages/zcode_pro/app/src/host/helper.mjs');
  check(lib64 && lib64.prefix === '/usr' && lib64.pyVersion === '3.12', 'lib64 下的 site-packages 推导正确');
  const optLib64 = pypiLayoutFromPath('/opt/py/lib64/python3.11/site-packages/zcode_pro/app/src/host/helper.mjs');
  check(optLib64 && optLib64.prefix === '/opt/py' && optLib64.pyVersion === '3.11', '自定义前缀 lib64 推导正确');
  const winCase = pypiLayoutFromPath('C:\\Venv\\Lib\\Site-Packages\\zcode_pro\\app\\src\\host\\helper.mjs');
  check(winCase && winCase.prefix === 'C:/Venv' && winCase.pyVersion === '', 'Windows 大小写混合的 site-packages 推导正确');
  const winUser = pypiLayoutFromPath('C:\\Users\\u\\AppData\\Roaming\\Python\\Python312\\site-packages\\zcode_pro\\app\\src\\host\\helper.mjs');
  check(winUser && winUser.prefix === 'C:/Users/u/AppData/Roaming/Python/Python312' && winUser.pyVersion === '' && winUser.winPythonTag === '312', 'Windows 用户级 site-packages 推导正确');
  const macUser = pypiLayoutFromPath('/Users/u/Library/Python/3.12/lib/python/site-packages/zcode_pro/app/src/host/helper.mjs');
  check(macUser && macUser.prefix === '/Users/u/Library/Python/3.12' && macUser.pyVersion === '3.12', 'macOS 用户级 site-packages 推导正确');
  const macFramework = pypiLayoutFromPath('/Library/Frameworks/Python.framework/Versions/3.12/lib/python/site-packages/zcode_pro/app/src/host/helper.mjs');
  check(macFramework && macFramework.prefix === '/Library/Frameworks/Python.framework/Versions/3.12' && macFramework.pyVersion === '3.12', 'macOS 框架 Python 推导正确');
  check(pypiLayoutFromPath('/home/u/not-pypi/src/host/helper.mjs') === null, '非 PyPI 路径返回 null');
}

// 3b. 版本串与 tag 校验、解释器探测输出解析、cmd 参数引号
check(isVersionString('1.15.0') && isVersionString('1.15.0-1') && isVersionString('1.16.0-beta.1') && isVersionString('1.15.0+build.1'), '合法版本号被接受');
check(!isVersionString('') && !isVersionString('v1.15.0') && !isVersionString('release-latest') && !isVersionString('1.15/evil'), '非法版本号被拒绝');
check(normalizeTagVersion('v1.15.0') === '1.15.0', 'tag 去掉 v 前缀');
check(normalizeTagVersion(' 1.15.0-1 ') === '1.15.0-1', 'tag 去空白');
check(normalizeTagVersion('release-latest') === '', '非版本 tag 返回空串');
{
  const parsed = parsePyProbeOutput('/usr/bin/python3\n__ZP_PY_PROBE__/usr/bin/python3\t/venv/lib/python3.12/site-packages/zcode_pro/__init__.py\n');
  check(parsed && parsed.exe === '/usr/bin/python3' && parsed.file.endsWith('/zcode_pro/__init__.py'), '探测输出按前缀解析');
  const withWarn = parsePyProbeOutput('__ZP_PY_PROBE__/usr/bin/python3\t/venv/site-packages/zcode_pro/__init__.py\nDeprecationWarning: something\n');
  check(withWarn && withWarn.exe === '/usr/bin/python3', 'stderr 警告拼在后面时仍能解析');
  check(parsePyProbeOutput('no marker here\n') === null, '没有探测标记返回 null');
  const withUser = parsePyProbeOutput('__ZP_PY_PROBE__/usr/bin/python3\t/venv/lib/python3.12/site-packages/zcode_pro/__init__.py\t/venv/lib/python3.12/site-packages\n');
  check(withUser && withUser.userSite === '/venv/lib/python3.12/site-packages', '探测输出带用户级 site-packages 时一并解析');
  check(parsePyProbeOutput('__ZP_PY_PROBE__/usr/bin/python3\t/file\n').userSite === undefined, '两字段探测输出保持原结构');
  check(isUserSiteInstall('/home/u/.local/lib/python3.12/site-packages/zcode_pro', '/home/u/.local/lib/python3.12/site-packages'), '用户级 site-packages 命中');
  check(!isUserSiteInstall('/venv/lib/python3.12/site-packages/zcode_pro', '/home/u/.local/lib/python3.12/site-packages'), 'venv 不误判为用户级');
  check(isUserSiteInstall('C:\\Users\\u\\AppData\\Roaming\\Python\\Python312\\site-packages\\zcode_pro', 'c:/users/u/appdata/roaming/python/python312/site-packages'), 'Windows 用户级路径大小写不敏感');
  check(redactHomePath('/home/u/a and /home/user/b', '/home/u') === '~/a and /home/user/b', '脱敏只替换完整主目录前缀');
}
check(quoteCmdArg('C:\\Program Files\\nodejs\\npm.cmd') === '"C:\\Program Files\\nodejs\\npm.cmd"', '带空格的 Windows 路径加引号');
check(quoteCmdArg('view') === 'view' && quoteCmdArg('1.15.0') === '1.15.0', '普通参数不加引号');
check(quoteCmdArg('a&b') === '"a&b"', '含 cmd 元字符的参数加引号');

// 4. 版本比较：pkgrel 也要参与（AUR 只升 pkgrel 的补丁）
check(isNewerVersion('1.15.1', '1.15.0'), '1.15.1 比 1.15.0 新');
check(!isNewerVersion('1.15.0', '1.15.0'), '同版本不算更新');
check(!isNewerVersion('v1.15.0', '1.15.0'), 'v 前缀不影响比较');
check(!isNewerVersion('1.14.9', '1.15.0'), '旧版本不算更新');
check(isNewerVersion('1.15.0-2', '1.15.0-1'), 'AUR pkgrel 提升算更新');
check(!isNewerVersion('1.15.0-1', '1.15.0-1'), 'AUR 同版本不算更新');
check(isNewerVersion('1.16.0', '1.15.0-9'), '主版本更高时仍算更新');
check(!isNewerVersion('not-a-version', '1.15.0'), '非法最新版本不算更新');
check(!isNewerVersion('1.15.0', 'not-a-version'), '非法当前版本不算更新');
check(!isNewerVersion('', '1.15.0'), '空最新版本不算更新');

// 5. 包管理器输出解析
check(parsePipLatestVersion('zcode-pro (1.15.1)\nAvailable versions: 1.15.1, 1.15.0, 1.14.0\n') === '1.15.1', '解析 pip index 输出');
check(parsePipLatestVersion('WARNING: something\n') === '', 'pip 输出没有版本列表返回空串');
check(parsePipLatestVersion('Available versions: --upgrade, 1.15.1\n') === '', 'pip 版本列表首项非法时返回空串');
check(parseAurVersion('{"results":[{"Version":"1.15.0-1","Name":"zcode-pro"}]}') === '1.15.0-1', '解析 AUR RPC 输出');
check(parseAurVersion('{"results":[{"Version":"bad version"}]}') === '', 'AUR 版本非法返回空串');
check(parseAurVersion('not json') === '', 'AUR 返回非 JSON 返回空串');
check(parseNpmVersion('1.15.1\n') === '1.15.1', '解析 npm view 输出');
check(parseNpmVersion("npm warn config\nv1.15.1\n") === '1.15.1', '跳过 npm 警告行并去掉 v 前缀');
check(parseNpmVersion('not a version\n') === '', 'npm 输出无效返回空串');
check(parsePacmanVersion('zcode-pro 1.15.0-1\n') === '1.15.0-1', '解析 pacman -Q 输出');
check(parsePacmanVersion('other 1.0.0\n') === '', 'pacman 输出不是本包返回空串');

// 6. 默认开关打开，与插件自动更新一致
check(defaultConfig().features.autoUpdateSelf === true, 'autoUpdateSelf 默认打开');

// 6b. 源码包结构核验与 ensurePip 并发/缓存
{
  const dir = mkdtempSync(join(tmpdir(), 'zcodepro-self-pkg-'));
  const mk = (rel, content = 'x') => {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  for (const rel of ['bin/zcode-pro', 'bin/zcode-pro.cmd', 'bin/zcode-pro.vbs', 'src/host/helper.mjs', 'hooks/stop-hook.mjs',
    'dist/inject.js', 'cli.mjs', 'package.json', 'LICENSE']) mk(rel);
  check(selfVerifyScriptPackage(dir, 'linux').ok, '完整源码包结构核验通过（POSIX）');
  check(selfVerifyScriptPackage(dir, 'win32').ok, '完整源码包结构核验通过（Windows）');
  rmSync(join(dir, 'hooks', 'stop-hook.mjs'));
  const miss = selfVerifyScriptPackage(dir, 'linux');
  check(!miss.ok && miss.missing.includes('hooks/stop-hook.mjs'), '缺少必需文件时结构核验拒绝');
  mk('hooks/stop-hook.mjs');
  rmSync(join(dir, 'bin', 'zcode-pro.vbs'));
  const missVbs = selfVerifyScriptPackage(dir, 'win32');
  check(!missVbs.ok && missVbs.missing.includes('bin/zcode-pro.vbs'), 'Windows 缺少 vbs 启动器时结构核验拒绝');
  mk('bin/zcode-pro.vbs');
  let symlinkReady = true;
  try { symlinkSync(join(dir, 'cli.mjs'), join(dir, 'src', 'host', 'evil.mjs')); } catch { symlinkReady = false; }
  if (symlinkReady) {
    const linked = selfVerifyScriptPackage(dir, 'linux');
    check(!linked.ok && linked.unsafe.some((p) => p.endsWith('src/host/evil.mjs')), '源码包含符号链接时结构核验拒绝');
    rmSync(join(dir, 'src', 'host', 'evil.mjs'));
  }
  rmSync(dir, { recursive: true, force: true });
}
if (process.platform !== 'win32') {
  const dir = mkdtempSync(join(tmpdir(), 'zcodepro-pip-ensure-'));
  const log = join(dir, 'calls.log');
  const py = join(dir, 'fake-python');
  writeFileSync(py, `#!/bin/sh
if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then exit 1; fi
if [ "$1" = "-m" ] && [ "$2" = "ensurepip" ]; then echo ensure >> "${log}"; sleep 0.3; exit 0; fi
exit 1
`);
  chmodSync(py, 0o755);
  const [a, b] = await Promise.all([ensurePip(py, 'zcode-pro'), ensurePip(py, 'zcode-pro')]);
  check(a.ok && b.ok, 'ensurePip 并发调用都成功');
  const calls = () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length; } catch { return 0; } };
  check(calls() === 1, 'ensurePip 并发调用只执行一次 ensurepip');
  const c = await ensurePip(py, 'zcode-pro');
  check(c.ok && calls() === 1, 'ensurePip 成功后命中缓存');
  rmSync(dir, { recursive: true, force: true });
}

// 7. 每次启动只自动更新一次的领取逻辑（直接加载注入层模块，跑真实导出函数）
{
  const globalNames = ['location', 'localStorage', 'sessionStorage'];
  const savedGlobals = Object.fromEntries(
    globalNames.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]),
  );
  const setGlobal = (name, value) => {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  const restoreGlobals = () => {
    for (const n of globalNames) {
      if (savedGlobals[n]) Object.defineProperty(globalThis, n, savedGlobals[n]);
      else delete globalThis[n];
    }
  };
  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
    };
  };
  const brokenStorage = () => ({
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  });
  const launchUrl = (ms) => `?restoreSession=true&zcodeLaunchMarks=${encodeURIComponent(JSON.stringify({ createdAt: ms }))}`;
  let seq = 0;
  // 每次 import 带不同查询串：模拟页面刷新/关闭重开后的新注入实例
  const loadClaim = async ({ location, local, session, localGetterThrows = false }) => {
    setGlobal('location', location);
    if (localGetterThrows) {
      Object.defineProperty(globalThis, 'localStorage', {
        get() { throw new Error('denied'); },
        configurable: true,
      });
    } else if (local === undefined) {
      delete globalThis.localStorage;
    } else {
      setGlobal('localStorage', local);
    }
    if (session === undefined) delete globalThis.sessionStorage;
    else setGlobal('sessionStorage', session);
    const mod = await import(`../src/inject/features/self-updates.js?claim=${++seq}`);
    return mod.claimSelfAutoUpdateRun;
  };
  try {
    const store = makeStorage();
    const first = await loadClaim({ location: { search: launchUrl(111) }, local: store, session: makeStorage() });
    check(typeof first === 'function', 'self-updates.js 导出 claimSelfAutoUpdateRun');
    check(first() === true, '同一启动批次第一次领取成功');
    check(first() === false, '同一启动批次第二次领取被拒绝');
    const second = await loadClaim({ location: { search: launchUrl(222) }, local: store, session: makeStorage() });
    check(second() === true, '关闭重开后新启动批次重新放行');

    // 启动标记在模块加载时缓存：页面内路由改了 URL 不能再领一次
    const changingLocation = { search: launchUrl(333) };
    const cached = await loadClaim({ location: changingLocation, local: makeStorage(), session: makeStorage() });
    check(cached() === true, '缓存启动标记：第一次领取成功');
    changingLocation.search = launchUrl(444);
    check(cached() === false, '加载后 URL 启动标记变化不影响同一次启动的判定');

    // 没有启动标记时用 sessionStorage 区分：同一会话只成功一次，刷新后仍拒绝
    const localNoMark = makeStorage();
    const sessionNoMark = makeStorage();
    const noMark = await loadClaim({ location: { search: '?restoreSession=true' }, local: localNoMark, session: sessionNoMark });
    check(noMark() === true, '没有 URL 启动标记时退回 sessionStorage 领取成功');
    check(noMark() === false, '没有 URL 启动标记时同一会话第二次领取被拒绝');
    const noMarkReload = await loadClaim({ location: { search: '' }, local: localNoMark, session: sessionNoMark });
    check(noMarkReload() === false, '没有 URL 启动标记时刷新（同一 sessionStorage）仍被拒绝');
    const noMarkNewWindow = await loadClaim({ location: { search: '' }, local: localNoMark, session: makeStorage() });
    check(noMarkNewWindow() === true, '没有 URL 启动标记时新窗口（新 sessionStorage）重新放行');

    // URL 上的启动标记损坏时退回 sessionStorage，不抛错
    const badMark = await loadClaim({
      location: { search: '?zcodeLaunchMarks=' + encodeURIComponent('{bad json') },
      local: makeStorage(),
      session: makeStorage(),
    });
    check(badMark() === true, 'zcodeLaunchMarks 不是合法 JSON 时退回 sessionStorage');

    // localStorage 读写抛错时先退 sessionStorage：刷新后仍拒绝
    const sessionBrokenLocal = makeStorage();
    const viaSession = await loadClaim({ location: { search: launchUrl(555) }, local: brokenStorage(), session: sessionBrokenLocal });
    check(viaSession() === true, 'localStorage 读写抛错时第一次领取成功');
    const reloaded = await loadClaim({ location: { search: launchUrl(555) }, local: brokenStorage(), session: sessionBrokenLocal });
    check(reloaded() === false, 'localStorage 读写抛错但 sessionStorage 可用时刷新后仍拒绝');

    // 读取 localStorage 属性本身就抛错时同样退回 sessionStorage
    const sessionThrowing = makeStorage();
    const viaGetterFallback = await loadClaim({
      location: { search: launchUrl(666) }, localGetterThrows: true, session: sessionThrowing,
    });
    check(viaGetterFallback() === true, '读取 localStorage 属性抛错时第一次领取成功');
    const reloadedGetter = await loadClaim({
      location: { search: launchUrl(666) }, localGetterThrows: true, session: sessionThrowing,
    });
    check(reloadedGetter() === false, '读取 localStorage 属性抛错时刷新后仍拒绝');

    // 两个存储都不可用时用内存标记：同一页面加载内只放行一次
    const memoryOnly = await loadClaim({
      location: { search: launchUrl(777) }, local: brokenStorage(), session: brokenStorage(),
    });
    check(memoryOnly() === true && memoryOnly() === false, '两个存储都不可用时内存标记也只放行一次');
  } finally {
    restoreGlobals();
  }
}

// 8. 自动更新过程结束（成功/失败/取消）后同一次启动不再重放旧结果，并发调用共用同一过程
{
  const saved = Object.fromEntries(['location', 'localStorage', 'sessionStorage', 'fetch'].map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]));
  const setGlobal = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const makeStorage = () => {
    const map = new Map();
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); } };
  };
  const realSetTimeout = globalThis.setTimeout;
  let upgradePosts = 0;
  let polls = 0;
  try {
    setGlobal('location', { search: '?zcodeLaunchMarks=' + encodeURIComponent(JSON.stringify({ createdAt: 9001 })) });
    setGlobal('localStorage', makeStorage());
    setGlobal('sessionStorage', makeStorage());
    setGlobal('fetch', async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : {};
      if (String(url).endsWith('/self') && opts && opts.method === 'POST' && body.upgrade) {
        upgradePosts += 1;
        return { ok: true, json: async () => ({ ok: true, upgrade: { running: true } }) };
      }
      if (String(url).endsWith('/self/upgrade')) {
        polls += 1;
        return { ok: true, json: async () => ({ ok: true, upgrade: { running: false, done: true, version: '9.9.9' } }) };
      }
      throw new Error('unexpected fetch ' + url);
    });
    // 把轮询间隔（1500ms）压到 0，测试不用真等
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 1500 ? 0 : ms, ...args);
    const mod = await import('../src/inject/features/self-updates.js?autoupdate=1');
    const p1 = mod.startSelfAutoUpdate();
    const p2 = mod.startSelfAutoUpdate();
    check(p1 && p1 === p2, '并发调用共用同一个自动更新过程');
    const out = await p1;
    check(out && out.ok && out.version === '9.9.9', '自动更新过程返回新版本号');
    check(upgradePosts === 1 && polls === 1, '只发起一次升级和一次轮询');
    const again = mod.startSelfAutoUpdate();
    check(again === null && upgradePosts === 1, '同一次启动自动更新结束后再次调用返回 null，不重放旧结果');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    for (const [name, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  }
}

// 9. 检查更新结果会缓存：关掉设置弹窗再打开直接找回结果，不重复请求；
// 用户主动点“检查更新”才强制重新请求；检查失败清掉缓存；在途请求共用
{
  const saved = Object.fromEntries(['location', 'localStorage', 'sessionStorage', 'fetch'].map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]));
  const setGlobal = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const makeStorage = () => {
    const map = new Map();
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); } };
  };
  let checks = 0;
  let latest = '2.0.0';
  let fail = false;
  let pending = null;
  try {
    setGlobal('location', { search: '?zcodeLaunchMarks=' + encodeURIComponent(JSON.stringify({ createdAt: 9101 })) });
    setGlobal('localStorage', makeStorage());
    setGlobal('sessionStorage', makeStorage());
    setGlobal('fetch', async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : {};
      if (!String(url).endsWith('/self') || !opts || opts.method !== 'POST' || !body.checkUpdate) {
        throw new Error('unexpected fetch ' + url);
      }
      checks += 1;
      const result = fail
        ? { ok: false, error: 'network down', code: 'self-update-check' }
        : { ok: true, current: '1.0.0', method: 'npm', latest, upToDate: false };
      if (pending) {
        await pending;
      }
      return { ok: true, json: async () => result };
    });
    let seq = 0;
    const mod = await import(`../src/inject/features/self-updates.js?check=${++seq}`);
    check(mod.peekSelfUpdateCheck() === null, '检查前缓存为空');
    const first = await mod.checkSelfUpdate();
    check(first.ok && checks === 1 && mod.peekSelfUpdateCheck() === first, '第一次检查成功并写入缓存');
    const cached = await mod.checkSelfUpdate();
    check(cached === first && checks === 1, '未强制时复用缓存结果，重开弹窗不重复请求');
    latest = '2.0.1';
    const forced = await mod.checkSelfUpdate({ force: true });
    check(checks === 2 && forced.latest === '2.0.1', '主动点“检查更新”强制重新请求并更新缓存');
    fail = true;
    const failedRes = await mod.checkSelfUpdate({ force: true });
    check(!failedRes.ok && checks === 3 && mod.peekSelfUpdateCheck() === null, '检查失败清掉旧缓存');
    fail = false;
    latest = '2.0.2';
    const retried = await mod.checkSelfUpdate();
    check(retried.ok && retried.latest === '2.0.2' && checks === 4, '失败后再次打开或点击会重新请求');

    // 请求还在途时重复调用共用同一个请求（关掉弹窗再打开 / 重复点击都不会多发）
    let release;
    pending = new Promise((resolve) => { release = resolve; });
    latest = '2.0.3';
    const mod2 = await import(`../src/inject/features/self-updates.js?check=${++seq}`);
    const p1 = mod2.checkSelfUpdate();
    const p2 = mod2.checkSelfUpdate({ force: true });
    check(p1 === p2 && checks === 5, '在途检查被重复调用时共用同一个请求');
    release();
    pending = null;
    const inflightDone = await p1;
    check(inflightDone.latest === '2.0.3' && mod2.peekSelfUpdateCheck() === inflightDone, '在途请求完成后结果可被找回');
  } finally {
    for (const [name, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  }
}

if (!failed) console.log('ok: 自身更新的安装识别、版本比较与自动更新标记正确');
process.exit(failed ? 1 : 0);
