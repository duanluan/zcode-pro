// headroom pip 升级通道回归测试：Windows 控制台脚本 exe 里内嵌 shebang 的解释器
// 解析（winExeShebangPython），以及两个功能开关的默认值。
// 零依赖，node scripts/test-headroom-pip-channel.mjs（或 npm test）直接跑，全绿退出码 0。
// 覆盖：带空格路径的引号 shebang、无引号 shebang、没带 shebang 的 exe、
// shebang 指向不存在的解释器时不乱认；autoUpdatePlugins 与 wsRunningSpin 默认打开。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { winExeShebangPython, defaultConfig } from '../src/host/helper.mjs';

const root = mkdtempSync(join(tmpdir(), 'zcodepro-hr-pip-test-'));

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

// 伪造 Windows 控制台脚本 exe 的字节布局：启动器 + shebang 行 + zip 开头
// （distlib ScriptMaker._write_script 的拼法），文件名无所谓，函数只读内容
const fakeExe = (shebang) => {
  const p = join(root, `fake-${Math.random().toString(36).slice(2)}.exe`);
  writeFileSync(p, Buffer.concat([
    Buffer.from('MZ-fake-launcher'),
    Buffer.from(shebang, 'latin1'),
    Buffer.from('PK\x03\x04-fake-zip'),
  ]));
  return p;
};

// 1) 带空格路径：shebang 里套引号，解析出的路径要去掉引号
const pySpacedDir = join(root, 'Program Files', 'Python313');
mkdirSync(pySpacedDir, { recursive: true });
const pySpaced = join(pySpacedDir, 'python.exe');
writeFileSync(pySpaced, '');
const got1 = winExeShebangPython(fakeExe(`#!"${pySpaced}"\n`));
assert(got1 === pySpaced, `带引号 shebang 解析出解释器（实际 ${got1}）`);

// 2) 无空格路径：不带引号的 shebang 也认
const pyPlainDir = join(root, 'Python312');
mkdirSync(pyPlainDir, { recursive: true });
const pyPlain = join(pyPlainDir, 'python.exe');
writeFileSync(pyPlain, '');
const got2 = winExeShebangPython(fakeExe(`#!${pyPlain}\n`));
assert(got2 === pyPlain, `无引号 shebang 解析出解释器（实际 ${got2}）`);

// 3) zip 前没有 shebang（uv 便携入口之类）：返回 null，不乱猜
assert(winExeShebangPython(fakeExe('')) === null, '没有 shebang 的 exe 返回 null');

// 4) shebang 指向不存在的解释器：不认
assert(winExeShebangPython(fakeExe('#!"/no/such/dir/python.exe"\n')) === null, 'shebang 指向不存在的解释器时返回 null');

// 5) 默认值：插件自动更新与折叠时任务运行中提示都默认打开
const f = defaultConfig().features;
assert(f.autoUpdatePlugins === true, 'autoUpdatePlugins 默认打开');
assert(f.wsRunningSpin === true, 'wsRunningSpin 默认打开');

if (!failed) console.log('all ok');
process.exit(failed);
