// zcode-pro setup：本机集成设置入口（npm / pip 等包管理器安装不写系统目录，
// 需要菜单入口等集成时显式运行本子命令）。按“设置项”组织（id / 标题 /
// install / uninstall），以后新增设置项往 items 里加即可。
// setup 不依赖 ZCode 运行，在 main.run 里先于 ZCode 定位处理。
//
// 快捷方式各平台形态（与 install.sh / install.ps1 的条目内容保持一致）：
// - Linux：应用菜单 .desktop（Exec 指向 PATH 中的 zcode-pro，Icon=zcode 复用 ZCode 图标）
// - Windows：开始菜单 .lnk → wscript 运行生成的 vbs（静默启动、无控制台窗口），
//   图标取 ZCode.exe；包管理器安装不带 vbs，这里按 PATH 命令现生成
// - macOS：~/Applications 下的“ZCode Pro.app”包（图标复制 ZCode 的 app.icns，无则省略）
//
// Windows 中文编码注意（vbs / PowerShell 均受代码页影响）：
// - vbs 由 wscript 按 ANSI 代码页解析，不支持 UTF-8——生成内容只用 ASCII；
// - PowerShell 脚本一律经 -EncodedCommand 传 Base64(UTF-16LE)，中文不经命令行与
//   文件编码，避开代码页问题；
// - 仓库内 PowerShell 脚本（install.ps1 等）必须保存为带 BOM 的 UTF-8。
import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { homedir, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolveZcodeExecutable } from './paths.mjs';

const here = dirname(fileURLToPath(import.meta.url)); // …/src/host（随包安装后为包内对应目录）
const pkgRoot = dirname(dirname(here));               // 安装根目录（含 cli.mjs 与 bin/）

const SUPPORTED = ['linux', 'win32', 'darwin'];

// —— PATH 中的 zcode-pro 命令 ——

function commandInPath(plat) {
  // process.env.PATH 是宿主机的环境变量，分隔符跟着宿主机走（Linux/':'、Windows/';'），
  // 只有“找哪个文件名”跟目标平台走。按目标平台的分隔符切宿主机的 PATH，
  // Windows 上模拟 Linux 流程时会被盘符里的冒号切碎（C:\… 切成 'C' 和 '\…'）
  const pathSep = delimiter;
  // Windows 上 npm 会生成 zcode-pro.cmd / zcode-pro.ps1，pip 生成 zcode-pro.exe，
  // 只有 .cmd / .exe 能被 wscript 的 sh.Run 直接运行
  const names = plat === 'win32' ? ['zcode-pro.cmd', 'zcode-pro.exe'] : ['zcode-pro'];
  for (const dir of (process.env.PATH || '').split(pathSep)) {
    if (!dir) continue;
    for (const name of names) {
      const p = join(dir, name);
      try {
        if (plat === 'win32') {
          if (existsSync(p)) return p;
        } else {
          accessSync(p, fsConstants.X_OK); // 可执行
          return p;
        }
      } catch { /* 继续找 */ }
    }
  }
  return null;
}

// PATH 命令是否属于当前运行的这份安装：
// - POSIX npm / AUR / install.sh：命令（经符号链接）最终指向本包目录内的启动器；
// - Windows npm：全局命令是普通 .cmd（非符号链接），按 npm 目录布局认定——
//   命令旁的 node_modules\zcode-pro 是否即当前包；
// - pip：命令是 Python 控制台脚本，位于解释器目录而非包目录——POSIX 为文本脚本，
//   校验其 shebang 解释器所属环境是否包含当前包；Windows 为 exe 启动器，读不出
//   内容，只能按文件名认定（同机多 Python 环境时以 PATH 靠前者为准，属已知局限）。
function sameInstall(cmdPath, plat) {
  let real = cmdPath;
  try { real = realpathSync(cmdPath); } catch { /* 保持原路径 */ }
  if (real === pkgRoot || real.startsWith(pkgRoot + sep)) return true;
  if (plat === 'win32') {
    try {
      if (realpathSync(join(dirname(real), 'node_modules', 'zcode-pro')) === pkgRoot) return true;
    } catch { /* 布局不符则继续 */ }
    return pkgRoot.split(/[\\/]/).includes('zcode_pro')
      && basename(real).toLowerCase().startsWith('zcode-pro');
  }
  if (pkgRoot.split(sep).includes('zcode_pro')) {
    try {
      const shebang = readFileSync(real, 'utf-8').match(/^#!\s*(\S+)/);
      if (shebang && pkgRoot.startsWith(dirname(dirname(shebang[1])) + sep)) return true;
    } catch { /* 读不到内容则不认定 */ }
  }
  return false;
}

// —— Windows 快捷方式（路径 / 脚本生成） ——

// 本功能创建的 .lnk 归属标记（PowerShell -like 通配）：vbs 方案的 Arguments 指向
// 我们的 vbs；WSH 异常降级方案的 start 窗口标题用固定名。卸载据此只删自己的
const OWN_LNK_MARKERS = ['*zcode-pro-setup.vbs*', '*ZCodePro-Setup*'];

// 归属判断的 PowerShell 表达式：每个 -like 都必须带完整变量前缀（写成共享的
// “-like a -or -like b” 是语法错误）
const ownsExpr = (v) => OWN_LNK_MARKERS.map((m) => `${v}.Arguments -like '${m}'`).join(' -or ');

function windowsPaths() {
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return {
    appData,
    localAppData,
    lnkPath: join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'ZCode Pro.lnk'),
    vbsDir: join(localAppData, 'ZCodePro', 'setup'),
    vbsPath: join(localAppData, 'ZCodePro', 'setup', 'zcode-pro-setup.vbs'),
  };
}

// 经 Base64(UTF-16LE) 的 -EncodedCommand 执行 PowerShell：中文不经过命令行与
// 文件编码，任何系统代码页下都安全。返回 stdout；非零退出码抛错，报错附上
// stdout/stderr——PowerShell 的错误记录会序列化成 CLIXML 走这两路输出，
// 丢掉它们就只剩一个退出码，排查无从下手（导出仅供测试）
export function runPowerShell(script) {
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  try {
    return execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
      { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  } catch (err) {
    const tail = (t) => (t.length > 2000 ? t.slice(0, 2000) + '…' : t);
    const out = String(err.stdout || '').trim();
    const errOut = String(err.stderr || '').trim();
    throw new Error(String(err.message || err)
      + (out ? `\nstdout: ${tail(out)}` : '')
      + (errOut ? `\nstderr: ${tail(errOut)}` : ''));
  }
}

// WSH 是否可用：复现 vbs 的启动调用（WScript.Shell.Run 隐藏窗口执行）。
// 部分机器（精简系统/安全软件/组件禁用）上该调用报 0x800A01AD，需降级 cmd 启动。
// ZCODEPRO_FORCE_NO_WSH=1 供测试强制走降级路径。
let wshOkCache;

function windowsWshOk() {
  if (process.env.ZCODEPRO_FORCE_NO_WSH === '1') return false;
  if (wshOkCache !== undefined) return wshOkCache;
  try {
    runPowerShell([
      "$ErrorActionPreference = 'Stop'",
      '$sh = New-Object -ComObject WScript.Shell',
      "$sh.Run('cmd /c exit 0', 0, $true) | Out-Null",
    ].join('\r\n'));
    wshOkCache = true;
  } catch {
    wshOkCache = false;
  }
  return wshOkCache;
}

// .lnk 是否本功能创建（按 Arguments 里的归属标记判断；读不到按外来处理，不覆盖）
function lnkIsOurs(lnkPath) {
  try {
    const out = runPowerShell([
      "$ErrorActionPreference = 'Stop'",
      `$l = (New-Object -ComObject WScript.Shell).CreateShortcut('${psQuote(lnkPath)}')`,
      `Write-Output (${OWN_LNK_MARKERS.map((m) => `$l.Arguments -like '${m}'`).join(' -or ')})`,
    ].join('\r\n'));
    return /True/.test(out);
  } catch {
    return false;
  }
}

const psQuote = (s) => String(s).replace(/'/g, "''"); // PowerShell 单引号字面量转义

// 降级快捷方式的起始位置：命令所在目录；剥不出绝对路径（PATH 里的裸命令名）就
// 交给调用方走回退（USERPROFILE 等），别把文件名当目录
const cmdWorkDir = (cmd) => {
  const d = String(cmd).replace(/[\\/][^\\/]*$/, '');
  return /^[A-Za-z]:[\\/]/.test(d) || /^[\\/]{2}/.test(d) ? d : '';
};

// 快捷方式计划（导出仅供测试审查，不执行）。desktop 为真时同时创建桌面快捷方式，
// 桌面目录由 PowerShell 的 GetFolderPath 解析（正确跟随 OneDrive 重定向等）。
// wshOk 为假（WSH 异常的机器）时降级：.lnk 直接经 cmd 最小化启动，不再依赖
// wscript+vbs，代价是启动瞬间任务栏短暂闪一个最小化控制台
export function windowsShortcutPlan(cmd, desktop = false, wshOk = true, menuLnk = true) {
  const paths = windowsPaths();
  // vbs 由 wscript 按 ANSI 代码页解析（不支持 UTF-8），内容只用 ASCII
  const vbsContent = [
    `' Generated by zcode-pro setup: run zcode-pro silently (no console window); forwards all arguments`,
    'Set sh = CreateObject("WScript.Shell")',
    `cmd = """${cmd.replace(/"/g, '""')}"""`,
    'If WScript.Arguments.Count > 0 Then',
    '  Dim parts()',
    '  ReDim parts(WScript.Arguments.Count - 1)',
    '  For i = 0 To WScript.Arguments.Count - 1',
    "    ' strip double quotes from each arg (Windows filenames never contain them)",
    "    ' an embedded quote would close the quoting and let the rest run as a command",
    '    parts(i) = """" & Replace(WScript.Arguments(i), """", "") & """"',
    '  Next',
    '  cmd = cmd & " " & Join(parts, " ")',
    'End If',
    'sh.Run "cmd.exe /d /c " & cmd, 0, False',
    '',
  ].join('\r\n');
  // 图标复用已安装的 ZCode：探测走 paths.mjs 同一条优先级（含注册表，覆盖自定义
  // 安装目录）；未安装 ZCode 时留空，快捷方式回落系统默认图标
  let icon = '';
  try { icon = resolveZcodeExecutable(''); } catch { /* 未安装 ZCode，省略图标 */ }
  const iconLine = icon ? `  $l.IconLocation = '${psQuote(`${icon},0`)}'` : '';
  const setProps = wshOk ? [
    'function setProps($l) {',
    '  $l.TargetPath = "$env:SystemRoot\\System32\\wscript.exe"',
    `  $l.Arguments = '${psQuote(`"${paths.vbsPath}"`)}'`,
    `  $l.WorkingDirectory = '${psQuote(paths.vbsDir)}'`,
    "  $l.Description = 'ZCode desktop enhancement pack: wallpaper engine, skins and 30+ more improvements; no client files are modified'",
    iconLine,
    '}',
  ] : [
    'function setProps($l) {',
    '  $l.TargetPath = "$env:SystemRoot\\System32\\cmd.exe"',
    // cmd.exe 会展开参数里的 %VAR%：cmd 路径本身含 % 的安装位置会被展开成别的
    // 文件。命令行参数没有可靠转义方式，暂不处理（vbs 主路径不受影响）
    `  $l.Arguments = '/c start "ZCodePro-Setup" /min "${psQuote(cmd)}"'`,
    // 降级分支不建 vbsDir（目录可能不存在，快捷方式会报“起始位置无效”）：
    // 起始位置改用命令所在目录
    `  $l.WorkingDirectory = '${psQuote(cmdWorkDir(cmd) || process.env.USERPROFILE || process.env.HOME || paths.vbsDir)}'`,
    "  $l.Description = 'ZCode desktop enhancement pack: wallpaper engine, skins and 30+ more improvements; no client files are modified'",
    iconLine,
    '  $l.WindowStyle = 7',
    '}',
  ];
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$wsh = New-Object -ComObject WScript.Shell',
    ...setProps,
    ...(menuLnk ? [
      `$lnk = $wsh.CreateShortcut('${psQuote(paths.lnkPath)}')`,
      'setProps $lnk',
      '$lnk.Save()',
    ] : []),
    ...(desktop ? [
      "$deskBase = [Environment]::GetFolderPath('Desktop')",
      "# 桌面目录解析不出来（目录不存在等）时不能把快捷方式写进工作目录：跳过桌面快捷方式",
      "if (-not $deskBase) { Write-Output 'DESKTOP_UNRESOLVED'; exit 0 }",
      "$desk = Join-Path $deskBase 'ZCode Pro.lnk'",
      '$dl = $wsh.CreateShortcut($desk)',
      '# 已存在且非本功能创建（Arguments 无归属标记）时不覆盖',
      `if (-not (Test-Path $desk) -or (${ownsExpr('$dl')})) {`,
      '  setProps $dl',
      '  $dl.Save()',
      '}',
    ] : []),
  ].filter(Boolean).join('\r\n');
  return { ...paths, vbsContent, psScript, icon, wshOk };
}

// 桌面 .lnk 的 JS 侧近似路径（仅用于结果汇报与“外来不覆盖”预判；实际创建仍走
// PowerShell 的 GetFolderPath，正确跟随 OneDrive 重定向）。OneDrive 桌面重定向时
// 桌面在 %OneDrive%\Desktop，未重定向时在用户主目录
export function desktopLnkPathApprox() {
  for (const od of [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial]) {
    if (od && existsSync(join(od, 'Desktop'))) return join(od, 'Desktop', 'ZCode Pro.lnk');
  }
  return join(homedir(), 'Desktop', 'ZCode Pro.lnk');
}

// —— 快捷方式设置项 ——

const DESKTOP_FILE = 'zcode-pro.desktop';
// setup 创建的条目带标记：卸载只动自己的，不误删 install.sh / AUR / install.ps1 的同名条目
const SETUP_MARK = 'X-ZCodePro-Setup=true';

function desktopEntry(execCmd) {
  const exec = /\s/.test(execCmd) ? `"${execCmd}"` : execCmd;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=ZCode Pro',
    'Comment=ZCode desktop enhancement pack: wallpaper engine, skins and 30+ more improvements; no client files are modified',
    `Exec=${exec}`,
    'Icon=zcode',
    'Terminal=false',
    'Categories=Development;IDE;',
    'Keywords=zcode;pro;enhance;',
    SETUP_MARK,
    '',
  ].join('\n');
}

// 写入同时设执行位：KDE 等桌面环境要求用户目录（非 root 属主）下的 .desktop 启动器
// 带执行位才允许启动，缺了双击即被拒（plasmashell/Dolphin 报 executable flag not
// set），系统级目录（AUR 的 /usr/share/applications）无此要求
function writeDesktopEntry(target, execCmd) {
  writeFileSync(target, desktopEntry(execCmd));
  chmodSync(target, 0o755);
}

function applicationsDir() {
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'applications');
}

// Linux 桌面目录：优先 xdg-user-dir（正确跟随本地化目录名，如 ~/桌面）
function desktopDir() {
  try {
    const dir = execFileSync('xdg-user-dir', ['DESKTOP'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (dir) return dir;
  } catch { /* 无该命令时按常见值回退 */ }
  return existsSync(join(homedir(), 'Desktop')) ? join(homedir(), 'Desktop') : join(homedir(), '桌面');
}

// macOS 应用包目录、桌面入口（指向应用包的符号链接）与图标来源
function macAppBundle() {
  return join(homedir(), 'Applications', 'ZCode Pro.app');
}

function macDesktopLink() {
  return join(homedir(), 'Desktop', 'ZCode Pro.app');
}

function plistContent(hasIcon) {
  const pairs = [
    ['CFBundleName', 'ZCode Pro'],
    ['CFBundleDisplayName', 'ZCode Pro'],
    ['CFBundleIdentifier', 'com.duanluan.zcodepro'],
    ['CFBundleVersion', '1'],
    ['CFBundleShortVersionString', '1'],
    ['CFBundlePackageType', 'APPL'],
    ['CFBundleExecutable', 'zcode-pro'],
  ];
  if (hasIcon) pairs.push(['CFBundleIconFile', 'app']);
  const body = pairs.map(([k, v]) => `  <key>${k}</key>\n  <string>${v}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
}

const shortcutItem = {
  id: 'desktop-shortcut',
  title: 'Shortcut "ZCode Pro" (app/start menu, icon reuses ZCode)',
  supported: (plat) => SUPPORTED.includes(plat),

  install(plat, opts = {}) {
    const cmd = commandInPath(plat);
    if (!cmd) {
      throw new Error('zcode-pro command not found in PATH, cannot create shortcut; check your install and retry');
    }
    if (!sameInstall(cmd, plat)) {
      throw new Error(`the zcode-pro in PATH (${cmd}) is not part of this installation, ` +
        'skipped so the shortcut will not point at an old version; manage shortcuts with that installation instead');
    }
    if (plat === 'linux') return this.installLinux(cmd, opts);
    if (plat === 'win32') return this.installWindows(cmd, opts);
    return this.installMac(cmd, opts);
  },

  installLinux(cmd, opts = {}) {
    // 系统级（AUR 等）已有同名条目时不再建用户级：desktop 文件 id 相同时用户级
    // 会遮蔽系统级（项目既有约定），残留后表现为菜单一直运行另一份
    if (existsSync('/usr/share/applications/zcode-pro.desktop')) {
      return { skipped: 'system-level shortcut detected (e.g. AUR); a user entry would shadow it, skipped' };
    }
    const appsDir = applicationsDir();
    const target = join(appsDir, DESKTOP_FILE);
    const parts = [];
    if (existsSync(target)) {
      const cur = readFileSync(target, 'utf-8');
      if (!cur.includes(SETUP_MARK)) {
        return { skipped: `${target} exists and was not created by setup (e.g. install.sh), not overwritten` };
      }
      // 早期版本写过 0644 的条目：即使内容无需重写也补上执行位（原因见 writeDesktopEntry）
      chmodSync(target, 0o755);
      const exec = (cur.match(/^Exec=(.+)$/m) || [])[1] || '';
      // 去掉引号后全等比较：子串判断会把指向旧命令（如 zcode-pro-old）的条目
      // 误当成已指向当前命令而跳过更新
      const execCmd = exec.trim().replace(/^"(.*)"$/, '$1');
      if (execCmd === cmd) {
        parts.push('app-menu entry already exists and points to the current command, nothing to do');
      } else {
        writeDesktopEntry(target, cmd);
        parts.push(`updated ${target} (Exec=${cmd})`);
      }
    } else {
      mkdirSync(appsDir, { recursive: true });
      writeDesktopEntry(target, cmd);
      parts.push(`written ${target} (Exec=${cmd})`);
    }
    try { execFileSync('update-desktop-database', [appsDir], { stdio: 'ignore' }); } catch { /* 无该命令时忽略 */ }
    // 桌面条目独立判断（不因菜单条目幂等而短路）
    if (opts.desktop) {
      const dDir = desktopDir();
      const dTarget = join(dDir, DESKTOP_FILE);
      if (!existsSync(dTarget) || readFileSync(dTarget, 'utf-8').includes(SETUP_MARK)) {
        mkdirSync(dDir, { recursive: true });
        writeDesktopEntry(dTarget, cmd);
        // GNOME 的桌面（Nautilus）额外要求 trusted 元数据才显示“允许启动”；
        // 其他环境无 gio / 写不进元数据时忽略
        try { execFileSync('gio', ['set', dTarget, 'metadata::trusted', 'true'], { stdio: 'ignore' }); } catch { /* 非 GNOME 忽略 */ }
        parts.push(`desktop ${dTarget}`);
      } else {
        parts.push('desktop entry exists and was not created by setup, not overwritten');
      }
    }
    if (parts.length === 1 && parts[0].startsWith('app-menu entry already exists')) return { skipped: parts[0] };
    return { detail: parts.join('; ') };
  },

  installWindows(cmd, opts = {}) {
    const wshOk = windowsWshOk();
    // 菜单/桌面两个 .lnk 各自独立判断“外来不覆盖”，互不连坐（与 Linux/macOS 的
    // 桌面条目一致）：开始菜单被 install.ps1 等创建占位时，桌面快捷方式仍应能建
    const paths = windowsPaths();
    const menuForeign = existsSync(paths.lnkPath) && !lnkIsOurs(paths.lnkPath);
    const deskPath = desktopLnkPathApprox();
    const deskForeign = !!opts.desktop && existsSync(deskPath) && !lnkIsOurs(deskPath);
    const plan = windowsShortcutPlan(cmd, !!opts.desktop, wshOk, !menuForeign);
    if (menuForeign && (!opts.desktop || deskForeign)) {
      return { skipped: [
        menuForeign ? `${plan.lnkPath} exists (created elsewhere), not overwritten` : '',
        deskForeign ? `desktop ${deskPath} exists (created elsewhere), not overwritten` : '',
      ].filter(Boolean).join('; ') };
    }
    if (wshOk) {
      mkdirSync(plan.vbsDir, { recursive: true });
      writeFileSync(plan.vbsPath, plan.vbsContent);
    }
    const psOut = runPowerShell(plan.psScript);
    const how = wshOk
      ? `silent launch via ${plan.vbsPath}`
      : 'WSH unavailable on this machine; minimized cmd launch (console flashes briefly on start)';
    const parts = [];
    parts.push(menuForeign
      ? `start menu ${plan.lnkPath} exists (created elsewhere), not overwritten`
      : `created ${plan.lnkPath}`);
    if (opts.desktop) parts.push(deskForeign
      ? `desktop ${deskPath} exists (created elsewhere), not overwritten`
      : String(psOut).includes('DESKTOP_UNRESOLVED')
        ? 'desktop skipped (desktop folder not resolvable)'
        : 'desktop shortcut created');
    return { detail: `${parts.join('; ')} (${how})` };
  },

  installMac(cmd, opts = {}) {
    const app = macAppBundle();
    const contents = join(app, 'Contents');
    const marker = join(contents, 'zcodepro-setup-marker');
    if (existsSync(app) && !existsSync(marker)) {
      return { skipped: `${app} exists and was not created by setup, not overwritten` };
    }
    // 归属标记先于内容写入：中途失败（复制图标、写启动器等）留下的残包仍带标记，
    // 下次重装直接覆盖重建；反过来（标记最后写）会留下装不进也卸不掉的半成品
    mkdirSync(contents, { recursive: true });
    writeFileSync(marker, '');
    let iconCopied = false;
    for (const src of [join('/', 'Applications', 'ZCode.app', 'Contents', 'Resources', 'app.icns'),
                       join(homedir(), 'Applications', 'ZCode.app', 'Contents', 'Resources', 'app.icns')]) {
      if (!existsSync(src)) continue;
      try {
        mkdirSync(join(contents, 'Resources'), { recursive: true });
        copyFileSync(src, join(contents, 'Resources', 'app.icns'));
        iconCopied = true;
        break;
      } catch { /* 复制失败则省略图标 */ }
    }
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    const launcher = join(contents, 'MacOS', 'zcode-pro');
    // 路径里的 " ` $ \ 按 shell 双引号规则转义：不转义时路径含这些字符会破坏
    // 生成的启动器甚至被当命令替换求值
    writeFileSync(launcher, `#!/bin/sh\nexec "${String(cmd).replace(/([\\"`$])/g, '\\$1')}" "$@"\n`);
    chmodSync(launcher, 0o755);
    writeFileSync(join(contents, 'Info.plist'), plistContent(iconCopied));
    let detail = `created ${app} (launcher -> ${cmd}${iconCopied ? ', icon copied' : ''})`;
    if (opts.desktop) {
      const link = macDesktopLink();
      // 断链符号链接 existsSync 也返回假，会被误判成不存在，symlinkSync 反而报
      // EEXIST 被空 catch 吞掉、桌面入口静默建不出：存在性改用 lstat 判断
      let linkExists = true;
      try { lstatSync(link); } catch { linkExists = false; }
      if (linkExists) {
        detail += '; desktop entry with the same name exists, not overwritten';
      } else {
        try {
          symlinkSync(app, link);
          detail += `; desktop ${link}`;
        } catch (err) {
          // EEXIST（判断与创建之间被抢先建出）按“已存在不覆盖”汇报；其余失败只省略桌面入口
          if (err?.code === 'EEXIST') detail += '; desktop entry with the same name exists, not overwritten';
        }
      }
    }
    return { detail };
  },

  uninstall(plat) {
    if (plat === 'linux') return this.uninstallLinux();
    if (plat === 'win32') return this.uninstallWindows();
    return this.uninstallMac();
  },

  uninstallLinux() {
    const target = join(applicationsDir(), DESKTOP_FILE);
    const dTarget = join(desktopDir(), DESKTOP_FILE);
    const removed = [];
    if (existsSync(target) && readFileSync(target, 'utf-8').includes(SETUP_MARK)) {
      rmSync(target);
      removed.push(target);
    }
    // setup --desktop 建的桌面条目一并清理（同样只动带标记的）
    if (existsSync(dTarget) && readFileSync(dTarget, 'utf-8').includes(SETUP_MARK)) {
      rmSync(dTarget);
      removed.push(dTarget);
    }
    if (!removed.length) return { skipped: 'no setup-created shortcuts found' };
    try { execFileSync('update-desktop-database', [applicationsDir()], { stdio: 'ignore' }); } catch { /* 无该命令时忽略 */ }
    return { detail: `removed ${removed.join(', ')}` };
  },

  uninstallWindows() {
    const paths = windowsPaths();
    const hadVbs = existsSync(paths.vbsPath);
    const hadLnk = existsSync(paths.lnkPath);
    // 桌面 .lnk 可能是唯一残留（开始菜单与 vbs 已被清掉）：提前返回前一并判断，
    // 否则桌面快捷方式漏删
    const hadDesk = existsSync(desktopLnkPathApprox());
    if (!hadVbs && !hadLnk && !hadDesk) return { skipped: 'no setup-created shortcuts found' };
    // .lnk 可能已被 install.ps1 等重建并指向它自己：只有 Arguments 带本功能归属
    // 标记才删；校验失败也保留 .lnk（宁可漏删不误删）
    let lnkRemoved = false;
    let verified = false;
    try {
      runPowerShell([
        "$ErrorActionPreference = 'Stop'",
        '$wsh = New-Object -ComObject WScript.Shell',
        `$lnk = $wsh.CreateShortcut('${psQuote(paths.lnkPath)}')`,
        `if (${ownsExpr('$lnk')}) { Remove-Item -LiteralPath '${psQuote(paths.lnkPath)}' -Force }`,
        // setup --desktop 建的桌面 .lnk 一并清理（归属校验同开始菜单）。
        // 桌面目录解析不出来时跳过这一段，不能让整个卸载脚本报错（.lnk 会被误留）
        "$deskBase = [Environment]::GetFolderPath('Desktop')",
        'if ($deskBase) {',
        "  $desk = Join-Path $deskBase 'ZCode Pro.lnk'",
        '  if (Test-Path $desk) {',
        '    $dl = $wsh.CreateShortcut($desk)',
        `    if (${ownsExpr('$dl')}) { Remove-Item -LiteralPath $desk -Force }`,
        '  }',
        '}',
      ].join('\r\n'));
      verified = true;
      lnkRemoved = !existsSync(paths.lnkPath) && !existsSync(desktopLnkPathApprox());
    } catch { /* 校验失败则不动 .lnk */ }
    let vbsCleaned = !hadVbs;
    if (hadVbs) {
      try {
        rmSyncWithRetry(paths.vbsDir);
        vbsCleaned = true;
      } catch (err) {
        // 目录被杀软/索引短暂锁定导致 EPERM：先试原生 rmdir，仍失败但里面的文件
        // 已删干净时按成功处理（残留空目录无害，下次运行会覆盖）
        try {
          execFileSync('cmd', ['/c', 'rmdir', '/s', '/q', paths.vbsDir], { stdio: 'ignore' });
          vbsCleaned = true;
        } catch {
          vbsCleaned = !existsSync(paths.vbsPath);
          if (!vbsCleaned) console.error(`  (${paths.vbsDir} could not be deleted (may be in use); remove it manually later)`);
        }
      }
    }
    const parts = [];
    if (hadLnk || hadDesk) {
      parts.push(lnkRemoved ? 'start-menu/desktop shortcut' : verified ? 'shortcut not created by setup, kept' : 'shortcut ownership check failed, .lnk kept');
    }
    if (hadVbs) parts.push(vbsCleaned ? 'generated launcher script' : 'launcher script (delete failed)');
    return { detail: `removed: ${parts.join(', ')}` };
  },

  uninstallMac() {
    const app = macAppBundle();
    const marker = join(app, 'Contents', 'zcodepro-setup-marker');
    if (!existsSync(marker)) return { skipped: 'no setup-created app bundle found' };
    // setup --desktop 建的桌面入口一并清理（只删指向本应用包的链接）
    const link = macDesktopLink();
    // 断链符号链接 existsSync 返回假、realpath 抛错，都会漏删：存在性用 lstat 判断
    let linkInfo = null;
    try { linkInfo = lstatSync(link); } catch { /* 无桌面入口 */ }
    if (linkInfo) {
      // 目标比较先用链接记录的文本（本功能建链时写的就是应用包路径，断链也读得出），
      // 再退回解析后的真实路径（目标经其他符号链接中转的情形）
      let ours = false;
      try { ours = linkInfo.isSymbolicLink() && readlinkSync(link) === app; } catch { /* 读不出目标 */ }
      if (!ours) { try { ours = realpathSync(link) === realpathSync(app); } catch { /* 断链且目标文本不同 */ } }
      if (ours) rmSync(link);
    }
    rmSync(app, { recursive: true, force: true });
    return { detail: `removed ${app}` };
  },
};

// Windows 上刚写过的目录可能被杀软/索引短暂占用，立即删除偶发 EPERM：短暂等待后重试
function rmSyncWithRetry(target, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      rmSync(target, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i >= tries - 1) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

// —— 设置项注册处：以后新增设置项在这里加 ——

const items = [shortcutItem];

export async function runSetup({ uninstall = false, platform: plat = platform(), desktop = false } = {}) {
  // 输出全用 ASCII 英文：setup 常在 GBK 代码页的 cmd/PowerShell 里跑，中文经
  // 管道输出时极易乱码（chcp 适配也不是所有入口都来得及生效）；ASCII 文案
  // 在任何代码页下都稳定显示
  console.log(`[zcodepro] setup ${uninstall ? 'remove' : 'install'} local integration${desktop && !uninstall ? ' (with desktop)' : ''}:`);
  let failed = 0;
  for (const item of items) {
    if (!item.supported(plat)) {
      console.log(`  - ${item.title}: not supported on ${plat}, skipped`);
      continue;
    }
    try {
      const res = uninstall ? item.uninstall(plat) : item.install(plat, { desktop });
      if (res && res.skipped) console.log(`  - ${item.title}: ${res.skipped}`);
      else console.log(`  [OK] ${item.title}: ${res && res.detail ? res.detail : 'done'}`);
    } catch (err) {
      failed++;
      console.error(`  [FAIL] ${item.title}: ${err?.message || err}`);
    }
  }
  // 卸载时把回合停止钩子的登记一并摘掉（ZCode 的 cli/config.json 里 hooks.events.Stop 下我们那一条）：
  // 自动继续的“回合正常结束但回复是空的，接着写”靠它，平时 zcode-pro 启动时自己登记。程序文件删了
  // 登记还留着的话，ZCode 每次回合结束都会去执行一个不存在的文件。摘除的逻辑和登记在同一个文件里
  //（“哪一条是我们的”用同一个判断），用到时才加载
  if (uninstall) {
    try {
      const { removeStopHookRegistration, removePetHookRegistration } = await import('./helper.mjs');
      const removed = removeStopHookRegistration();
      console.log(removed
        ? `  [OK] Stop hook registration: removed ${removed} from ZCode's hooks config`
        : '  - Stop hook registration: none found');
      const petRemoved = removePetHookRegistration();
      console.log(petRemoved
        ? '  [OK] Desktop pet hook registrations: removed from ZCode\'s hooks config'
        : '  - Desktop pet hook registrations: none found');
    } catch (err) {
      failed++;
      console.error(`  [FAIL] Stop hook registration: ${err?.message || err}`);
    }
  }
  console.log(uninstall ? '' : '  undo: zcode-pro setup --uninstall');
  if (failed) process.exitCode = 1;
}
