// setup 安装/卸载干跑回归测试：沙箱 HOME 下真实跑 runSetup 两遍装两遍卸。
// 零依赖，node scripts/test-setup-run.mjs（或 npm test）直接跑，全绿退出码 0。
// 覆盖：Linux 菜单/桌面条目与壁纸文档的安装落盘、卸载清干净（含回合停止钩子的登记）、重复装卸幂等、
// 外来同名条目（不带归属标记）不覆盖不删除、macOS 应用包的生成与移除
//（Windows 计划另有 test-wallpaper-setup 覆盖）。
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopLnkPathApprox, runPowerShell, runSetup } from '../src/host/setup.mjs';
import { installWallpaperDocs, removeWallpaperDocs } from '../src/host/wallpaper.mjs';

const root = mkdtempSync(join(tmpdir(), 'zcodepro-setuprun-test-'));
process.env.HOME = join(root, 'fake-home');
process.env.USERPROFILE = process.env.HOME; // os.homedir() 在 Windows 上走 USERPROFILE，测试沙箱要一并指过去
process.env.XDG_DATA_HOME = join(root, 'xdg-data');
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
// 桌面目录先建出来：desktopDir() 与 PowerShell 的 GetFolderPath('Desktop') 都按
// “目录存在与否”解析（不存在时前者回退“桌面”、后者返回空），先建才确定性
mkdirSync(join(process.env.HOME, 'Desktop'), { recursive: true });

// 快捷方式只认“本安装的” zcode-pro（sameInstall 校验，防指向旧版本）：
// 把仓库自己的 bin/ 挂进 PATH（Windows 找 zcode-pro.cmd、Linux 找 zcode-pro）
process.env.PATH = fileURLToPath(new URL('../bin', import.meta.url)) + delimiter + process.env.PATH;

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
// runSetup 失败会把 process.exitCode 置 1：收集起来统一断言，别在清零时把失败信号丢了
const setupFailed = [];
const run = async (opts) => {
  process.exitCode = 0;
  await runSetup(opts);
  if (process.exitCode) setupFailed.push(`${JSON.stringify(opts)} → exitCode ${process.exitCode}`);
  process.exitCode = 0; // 清零避免污染测试进程的最终退出码
};

const menuEntry = join(process.env.XDG_DATA_HOME, 'applications', 'zcode-pro.desktop');
const desktopEntry = join(process.env.HOME, 'Desktop', 'zcode-pro.desktop');
const cmdDoc = join(process.env.HOME, '.zcode', 'commands', 'wallpaper.md');
const skillDir = join(process.env.HOME, '.zcode', 'skills', 'wallpaper');

// —— Linux 安装（含桌面）——
await run({ platform: 'linux', desktop: true });
installWallpaperDocs(join(process.env.HOME, '.zcode')); // 启动流程同款：main.mjs 启动时装壁纸文档
assert(existsSync(menuEntry) && readFileSync(menuEntry, 'utf8').includes('X-ZCodePro-Setup=true'), '菜单条目落盘且带归属标记');
assert(existsSync(desktopEntry), '桌面条目落盘');
assert(existsSync(cmdDoc) && existsSync(skillDir), '壁纸命令与技能文档装上');

// —— 卸载清干净 ——
// 回合停止钩子的登记（ZCode 的 cli/config.json 里 hooks.events.Stop 下我们那一条）卸载时一并摘掉：
// 程序文件删了登记还留着的话，ZCode 每次回合结束都会去执行一个不存在的文件。别的钩子和总开关不动
const zcodeConfig = join(process.env.HOME, '.zcode', 'cli', 'config.json');
mkdirSync(dirname(zcodeConfig), { recursive: true });
writeFileSync(zcodeConfig, JSON.stringify({
  hooks: { enabled: true, events: { Stop: [{ hooks: [{ type: 'command', command: 'node /x/zcode_pro/app/hooks/stop-hook.mjs' }, { type: 'command', command: 'echo keep' }] }] } },
  model: { default: 'm' },
}, null, 2));
await run({ platform: 'linux', uninstall: true, desktop: true });
removeWallpaperDocs(join(process.env.HOME, '.zcode')); // setup --uninstall 同款：main.mjs 卸载时清壁纸文档
assert(!existsSync(menuEntry) && !existsSync(desktopEntry), '菜单与桌面条目卸干净');
assert(!existsSync(cmdDoc) && !existsSync(skillDir), '壁纸文档卸干净');
{
  const z = JSON.parse(readFileSync(zcodeConfig, 'utf8'));
  const stop = z.hooks.events.Stop.flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert(stop.length === 1 && stop[0] === 'echo keep' && z.hooks.enabled === true && z.model.default === 'm',
    '卸载时把回合停止钩子的登记摘掉，别的钩子、总开关和配置里别的内容不动（实际 ' + JSON.stringify(z) + '）');
  assert(!existsSync(zcodeConfig + '.tmp'), '写配置用的临时文件已经改名顶替，不留下来');
}

// —— 重复装两遍卸两遍：幂等不报错 ——
await run({ platform: 'linux', desktop: true });
await run({ platform: 'linux', desktop: true });
assert(existsSync(menuEntry), '重复安装仍落盘（幂等）');
await run({ platform: 'linux', uninstall: true });
await run({ platform: 'linux', uninstall: true });
assert(!existsSync(menuEntry), '重复卸载不报错且干净（幂等）');

// —— 归属保护：外来同名条目（不带 SETUP_MARK）不覆盖、不删除 ——
await run({ platform: 'linux', desktop: true });
const foreignMenu = '[Desktop Entry]\nType=Application\nName=Foreign Installer\n';
writeFileSync(menuEntry, foreignMenu); // 模拟 install.sh / AUR 等放的同名条目
await run({ platform: 'linux', desktop: true });
assert(readFileSync(menuEntry, 'utf8') === foreignMenu, '重复安装不覆盖外来条目（内容原样）');
await run({ platform: 'linux', uninstall: true, desktop: true });
assert(existsSync(menuEntry) && readFileSync(menuEntry, 'utf8') === foreignMenu, '卸载不删外来条目');
assert(!existsSync(desktopEntry), '带归属标记的桌面条目照常被删');

// —— macOS 应用包 ——
await run({ platform: 'darwin' });
const appDir = join(process.env.HOME, 'Applications', 'ZCode Pro.app');
assert(existsSync(join(appDir, 'Contents', 'MacOS', 'zcode-pro')) && existsSync(join(appDir, 'Contents', 'Info.plist')), 'macOS 应用包生成');
assert(readFileSync(join(appDir, 'Contents', 'MacOS', 'zcode-pro'), 'utf8').startsWith('#!/bin/sh'), '启动器是 shell 脚本');
await run({ platform: 'darwin', uninstall: true });
assert(!existsSync(appDir), 'macOS 应用包卸干净');
assert(!existsSync(join(process.env.HOME, '.zcode', 'headroom.json')), '不写真实 HOME');

// —— Windows 快捷方式流程（仅真机 Windows 上真跑；创建经 PowerShell/WSH）——
if (process.platform === 'win32') {
  const startMenuLnk = join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'ZCode Pro.lnk');
  const desktopLnk = desktopLnkPathApprox(); // 与产品同一条路径规则（OneDrive 重定向等）
  await run({ platform: 'win32', desktop: true });
  assert(existsSync(startMenuLnk), 'Windows 开始菜单快捷方式落盘');
  assert(existsSync(desktopLnk), 'Windows 桌面快捷方式落盘');
  await run({ platform: 'win32', uninstall: true, desktop: true });
  assert(!existsSync(startMenuLnk) && !existsSync(desktopLnk), 'Windows 快捷方式卸干净');
  // 边界：桌面目录不存在（GetFolderPath 解析不出）→ 跳过桌面快捷方式、
  // 不报错、不把 .lnk 写进工作目录，卸载同样不因此失败
  const noDeskHome = join(root, 'no-desktop-home');
  mkdirSync(noDeskHome, { recursive: true });
  process.env.USERPROFILE = noDeskHome;
  await run({ platform: 'win32', desktop: true });
  assert(existsSync(startMenuLnk), '无桌面目录：开始菜单快捷方式照常落盘');
  assert(!existsSync(join(process.cwd(), 'ZCode Pro.lnk')) && !existsSync(join(noDeskHome, 'Desktop', 'ZCode Pro.lnk')),
    '无桌面目录：桌面快捷方式跳过且不写进工作目录');
  await run({ platform: 'win32', uninstall: true, desktop: true });
  assert(!existsSync(startMenuLnk), '无桌面目录：卸载照常干净');
  // 报错要附带输出（PowerShell 的错误记录走 stderr，丢掉就只剩退出码）
  let psErr = '';
  try { runPowerShell('Write-Output "out-marker"; [Console]::Error.WriteLine("err-marker"); exit 3'); } catch (e) { psErr = String(e.message || e); }
  assert(psErr.includes('out-marker') && psErr.includes('err-marker'),
    'PowerShell 失败报错附带 stdout/stderr（' + psErr.split('\n')[0].slice(0, 60) + '…）');
  process.env.USERPROFILE = process.env.HOME;
} else {
  console.log('跳过 Windows 快捷方式流程（仅真机 Windows 可跑）');
}

rmSync(root, { recursive: true, force: true });
assert(setupFailed.length === 0, `runSetup 全程无失败退出码（实际 ${setupFailed.join('; ') || '无'}）`);
console.log(failed ? 'FAILED' : 'all ok');
process.exit(failed);
