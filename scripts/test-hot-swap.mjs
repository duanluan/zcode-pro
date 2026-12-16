// 开发模式热替换的回归：src/host 有改动时，helper.mjs 连同它的整条本地依赖链
// 一起换成新代码；新实例重做启动任务并重新注册配置文件监听，旧实例的监听被关掉。
// 零外部依赖：夹具与数据根都在系统临时目录，不碰真机的 ~/.zcode。
// 运行：node scripts/test-hot-swap.mjs
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createGenerationLoader, dirStamp } from '../src/host/hot-swap.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const section = (t) => console.log('\n—— ' + t + ' ——');

const repoHost = fileURLToPath(new URL('../src/host', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'zcodepro-hotswap-'));

// ——— 1. 目录签名 ———
section('1. 目录签名');
{
  const dir = join(root, 'stamp');
  const sub = join(dir, 'sub');
  mkdirSync(sub, { recursive: true });
  const a = join(dir, 'a.mjs');
  const b = join(sub, 'b.mjs');
  const main = join(dir, 'main.mjs');
  writeFileSync(a, 'export const A = 1;\n');
  writeFileSync(b, 'export const B = 1;\n');
  writeFileSync(main, 'export const M = 1;\n');
  const opts = { exclude: [main] };
  const s1 = dirStamp(dir, opts);
  assert(s1 && s1.length === 40, `签名是 40 位十六进制（实际 ${s1}）`);
  assert(dirStamp(dir, opts) === s1, '文件没变时签名不变');
  writeFileSync(main, 'export const M = 2;\n');
  assert(dirStamp(dir, opts) === s1, '被排除的文件改了不影响签名');
  writeFileSync(a, 'export const A = 2;\n');
  const s2 = dirStamp(dir, opts);
  assert(s2 !== s1, '顶层文件改了签名变');
  writeFileSync(b, 'export const B = 2;\n');
  assert(dirStamp(dir, opts) !== s2, '子目录文件改了签名变');
  assert(dirStamp(join(root, '不存在'), {}) === '', '目录不存在返回空串');
  const empty = join(root, 'empty');
  mkdirSync(empty);
  assert(dirStamp(empty, {}) === '', '没有 .mjs 时返回空串');
}

// ——— 2. 按代号加载：入口连同依赖链一起换新 ———
section('2. 按代号加载');
{
  const dir = join(root, 'gen');
  mkdirSync(dir);
  const entry = join(dir, 'entry.mjs');
  const dep = join(dir, 'dep.mjs');
  writeFileSync(entry, "export { B } from './dep.mjs';\nexport const E = 'e1';\n");
  writeFileSync(dep, "export const B = 'v1';\n");
  const entryUrl = pathToFileURL(entry).href;
  const depUrl = pathToFileURL(dep).href;
  const loader = createGenerationLoader(dir, { entry: entryUrl });
  assert(loader.supported === true, '当前 Node 支持整条依赖链一起换');
  assert(loader.generation === 0, '初始代号 0');

  // 第 0 代：与启动器静态 import 同一条不带代号的 URL
  const first = await import(entryUrl);
  assert(first.B === 'v1' && first.E === 'e1', '第 0 代按文件内容加载');

  // 依赖与入口都改了
  writeFileSync(dep, "export const B = 'v2';\n");
  writeFileSync(entry, "export { B } from './dep.mjs';\nexport const E = 'e2';\n");
  const second = await loader.reload('ignored-when-supported');
  assert(second !== first, 'reload 返回新的入口实例');
  assert(second.E === 'e2', '入口是新代码');
  assert(second.B === 'v2', '依赖链也是新代码（这是只给入口加时间戳时做不到的）');
  assert(loader.generation === 1, '代号加到 1');

  // 旧实例被调用方手里的引用留住，内容不变
  assert(first.B === 'v1' && first.E === 'e1', '旧实例仍在，还是旧代码（在途请求可以跑完）');
  // 换过一代之后，按不带代号的 URL 再导入这个目录的模块，拿到的是当前这一代：
  // 不会出现“同一份新代码被加载两遍”。启动器自己只在进程启动时（代号 0）静态导入
  const again = await import(entryUrl);
  assert(again === second, '不带代号的 URL 解析到当前这一代，不重复加载');
  const depNow = await import(depUrl);
  assert(depNow.B === 'v2' && depNow === (await import(pathToFileURL(dep).href)), '依赖同理');

  loader.deregister();
  assert(loader.supported === true, 'deregister 不改变是否支持的记录');
}

// ——— 3. 真实 helper.mjs：新一代重做启动任务、重新注册监听，旧监听被关 ———
// 在子进程里跑：要装模块钩子并两次启动辅助服务（沙箱数据根、独立端口）。
section('3. 真实 helper.mjs 热替换');
{
  const dataRoot = join(root, 'data');
  mkdirSync(join(dataRoot, 'v2'), { recursive: true });
  // 配置文件监听盯的是这两个文件，沙箱里要先建出来（内容为空对象即可）
  writeFileSync(join(dataRoot, 'v2', 'config.json'), '{}\n');
  writeFileSync(join(dataRoot, 'v2', 'provider_config.json'), '{}\n');
  writeFileSync(join(dataRoot, 'zcodepro.json'), '{}\n');
  const runner = join(root, 'run-hot-swap.mjs');
  writeFileSync(runner, [
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    "import { join } from 'node:path';",
    "import { createGenerationLoader } from '" + pathToFileURL(join(repoHost, 'hot-swap.mjs')).href + "';",
    "const hostDir = " + JSON.stringify(repoHost) + ";",
    "const root = process.argv[2];",
    "const entry = pathToFileURL(hostDir + '/helper.mjs').href;",
    "const state = { noHeadroomHook: true, noToolNameCheck: true };",
    "const loader = createGenerationLoader(hostDir, { entry, exclude: [hostDir + '/main.mjs', hostDir + '/hot-swap.mjs'] });",
    "const snap = () => ({ watch: state.providerProxyWatchBy, health: state.forwarderHealthBy, hr: state.headroomEnsureBy, tn: state.toolNameEnsureBy });",
    "const first = await import(entry);",
    "const s1 = await first.startHelper({ port: 19411, token: 't', dataRoot: root, state, listenTries: 30, zcodeConfigFile: join(root, 'zcode-config.json') });",
    // 同一个实例再起一次服务：监听不该重复注册
    "const s1b = await first.startHelper({ port: 19412, token: 't', dataRoot: root, state, listenTries: 30, zcodeConfigFile: join(root, 'zcode-config.json') });",
    "const watchersAfterSameInstance = state.providerProxyWatchers.length;",
    "const a = snap();",
    "const oldWatchers = state.providerProxyWatchers.slice();",
    "const oldArray = state.providerProxyWatchers;",
    "let closed = 0;",
    "for (const w of oldWatchers) { const orig = w.close.bind(w); w.close = () => { closed += 1; orig(); }; }",
    "first.dispose();",
    "s1.close(); s1.closeAllConnections?.();",
    "s1b.close(); s1b.closeAllConnections?.();",
    "await new Promise((r) => setTimeout(r, 400));",
    "const second = await loader.reload('x');",
    "const s2 = await second.startHelper({ port: 19411, token: 't', dataRoot: root, state, listenTries: 30, zcodeConfigFile: join(root, 'zcode-config.json') });",
    "const b = snap();",
    "const out = {",
    "  fresh: first !== second && first.dispose !== second.dispose,",
    "  generation: loader.generation,",
    "  watchersAfterSameInstance,",
    "  firstWatchers: oldWatchers.length,",
    "  redone: ['watch', 'health', 'hr', 'tn'].every((k) => a[k] !== b[k]),",
    "  oldWatchersClosed: closed,",
    "  newWatchers: state.providerProxyWatchers.length,",
    "  newWatcherArray: state.providerProxyWatchers !== oldArray,",
    "};",
    "second.dispose();",
    "s2.close(); s2.closeAllConnections?.();",
    "loader.deregister();",
    "console.log('RESULT:' + JSON.stringify(out));",
    "process.exit(0);",
  ].join('\n') + '\n');
  const child = spawnSync(process.execPath, [runner, dataRoot], {
    encoding: 'utf8', timeout: 90000,
    env: { ...process.env, ZCODE_DATA_BASE_DIR: dataRoot },
  });
  let out = null;
  try {
    const line = (child.stdout || '').split('\n').find((l) => l.startsWith('RESULT:'));
    out = line ? JSON.parse(line.slice(7)) : null;
  } catch { /* 走断言 */ }
  if (!out) console.log('  子进程输出: ' + String(child.stdout || '').slice(-400) + String(child.stderr || '').slice(-600));
  assert(out && out.fresh === true, `热替换后是新模块实例（实际 ${JSON.stringify(out)}）`);
  assert(out && out.generation === 1, '代号 1');
  assert(out && out.firstWatchers === 1, `第 0 代注册了 v2 目录监听（实际 ${out && out.firstWatchers}）`);
  assert(out && out.watchersAfterSameInstance === 1, `同一实例再起一次服务不重复注册（实际 ${out && out.watchersAfterSameInstance}）`);
  assert(out && out.redone === true, '新一代重做启动任务（供应商代理、代理链相关的四处“只做一次”都换了归属）');
  assert(out && out.oldWatchersClosed === 1, `旧实例 dispose 时关掉自己的监听（实际关了 ${out && out.oldWatchersClosed}）`);
  assert(out && out.newWatchers === 1 && out.newWatcherArray === true, `新实例注册自己的监听（实际 ${out && out.newWatchers}）`);
}

// ——— 4. 退出时宿主的存活文件被摘掉 ———
// 启动器退出清理的顺序是“先 releaseHelperPidFiles（摘掉 zcodepro.pid），再 dispose”。dispose 是热替换
// 交棒时也用的，里面会让这一代不再管这个文件（连退出处理一起摘掉）：先 dispose 再退出的话，文件就
// 留在磁盘上，里面是一个已经退出的进程号，空回复续写的钩子查到它会当作 zcode-pro 没在运行。
// 在子进程里跑真实 helper.mjs 的两种顺序，按进程退出之后文件还在不在判断
section('4. 退出时摘掉宿主的存活文件');
{
  const dataRoot = join(root, 'pid');
  mkdirSync(join(dataRoot, 'v2'), { recursive: true });
  writeFileSync(join(dataRoot, 'v2', 'config.json'), '{}\n');
  writeFileSync(join(dataRoot, 'v2', 'provider_config.json'), '{}\n');
  writeFileSync(join(dataRoot, 'zcodepro.json'), '{}\n');
  const runner = join(root, 'run-pid-exit.mjs');
  writeFileSync(runner, [
    "import { join } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "const mod = await import(" + JSON.stringify(pathToFileURL(join(repoHost, 'helper.mjs')).href) + ");",
    "const root = process.argv[2];",
    "const order = process.argv[3];",
    "const state = { noHeadroomHook: true, noToolNameCheck: true };",
    "const server = await mod.startHelper({ port: 19413, token: 't', dataRoot: root, state, listenTries: 30, zcodeConfigFile: join(root, 'zcode-config.json') });",
    "server.close(); server.closeAllConnections?.();",
    "if (order === 'dispose-first') mod.dispose();",
    "mod.releaseHelperPidFiles();",
    "if (order === 'release-first') mod.dispose();",
    "process.exit(0);",
  ].join('\n') + '\n');
  const pidFile = join(dataRoot, 'zcodepro.pid');
  const runOrder = (order) => {
    rmSync(pidFile, { force: true });
    const child = spawnSync(process.execPath, [runner, dataRoot, order], {
      encoding: 'utf8', timeout: 90000,
      env: { ...process.env, ZCODE_DATA_BASE_DIR: dataRoot },
    });
    if (child.status !== 0) console.log('  子进程输出: ' + String(child.stdout || '').slice(-300) + String(child.stderr || '').slice(-600));
    return child.status === 0 && existsSync(pidFile);
  };
  const leftOld = runOrder('dispose-first');
  assert(leftOld === true, '先 dispose 再退出（以前的顺序）：存活文件留在磁盘上，里面是已经退出的进程号');
  const leftNew = runOrder('release-first');
  assert(leftNew === false, '先摘存活文件再 dispose（现在的顺序）：进程退出后文件不在了');
}

rmSync(root, { recursive: true, force: true });
if (failed) { console.error('\n热替换测试有失败项'); process.exit(1); }
console.log('\n热替换测试全部通过');
process.exit(0);
