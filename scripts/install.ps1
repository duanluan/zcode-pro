# ZCode Pro 一键安装（Windows）
# 默认：复制程序到 %LOCALAPPDATA%\ZCodePro，并在开始菜单创建“ZCode Pro”快捷方式
#       （快捷方式经 wscript 静默启动，不常驻控制台窗口；图标复用已安装的 ZCode）。
# 用法：powershell -ExecutionPolicy Bypass -File scripts\install.ps1 [-Desktop] [-ZCodePath <ZCode.exe>] [-Uninstall]
#   -Desktop              额外在桌面创建快捷方式
#   -ZCodePath <路径>     ZCode 安装在非默认目录时指定其 ZCode.exe 全路径；
#                         校验后持久化到用户环境变量（HKCU\Environment），卸载时清除
#   -Uninstall            卸载（删除程序与快捷方式）
# 需已安装 ZCode：未安装时直接退出（启动与快捷方式图标都依赖它）
param(
  [switch]$Desktop,
  [string]$ZCodePath = "",
  [switch]$Uninstall
)
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $env:LOCALAPPDATA "ZCodePro"
$startMenu = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\ZCode Pro.lnk"
$desktopDir = [Environment]::GetFolderPath("Desktop")
$desktopLnk = Join-Path $desktopDir "ZCode Pro.lnk"

if ($Uninstall) {
  # 回合停止钩子的登记（ZCode 的 cli/config.json 里我们那一条）一并摘掉：程序文件删了登记还留着的话，
  # ZCode 每次回合结束都会去执行一个不存在的文件。用还没删的启动器跑一遍 setup --uninstall（它摘登记，
  # 顺带清掉 setup 装的壁纸命令和技能，和下面删的是同一批）。跑不起来（机器上既没有 ZCode 也没有 node）
  # 就提示手动处理，卸载照常往下走
  $hookLauncher = $null
  if ((Test-Path "$repo\bin\zcode-pro.cmd") -and (Test-Path "$repo\cli.mjs")) { $hookLauncher = "$repo\bin\zcode-pro.cmd" }
  elseif ((Test-Path "$dest\bin\zcode-pro.cmd") -and (Test-Path "$dest\cli.mjs")) { $hookLauncher = "$dest\bin\zcode-pro.cmd" }
  if ($hookLauncher) {
    # 启动器找不到运行时会往 stderr 写提示并以非零退出：这里不让它中断卸载
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & $hookLauncher setup --uninstall | Out-Host
      if ($LASTEXITCODE -ne 0) { $hookLauncher = $null }
    } catch { $hookLauncher = $null } finally { $ErrorActionPreference = $prevEap }
  }
  if (-not $hookLauncher) {
    Write-Host "[zcode-pro] Could not remove the Stop hook registration from ~/.zcode/cli/config.json automatically."
    Write-Host "  Remove the hooks.events.Stop entry whose command contains stop-hook.mjs by hand (other hooks stay)."
  }
  Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue
  # 快捷方式删前先读归属：只删指向安装目标（$dest）的，同名的外来快捷方式保留
  #（与 setup.mjs 的“校验失败宁可漏删”一致）
  try {
    $sh = New-Object -ComObject WScript.Shell
    foreach ($lnkPath in @($startMenu, $desktopLnk)) {
      if (-not (Test-Path -LiteralPath $lnkPath)) { continue }
      $l = $sh.CreateShortcut($lnkPath)
      $ref = "$($l.TargetPath) $($l.Arguments)"
      if ($ref.IndexOf($dest, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        Remove-Item -LiteralPath $lnkPath -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {
    Write-Host "[zcode-pro] Failed to verify shortcut ownership; shortcuts kept, please delete them manually."
  }
  # -ZCodePath 持久化的用户环境变量一并清除
  Remove-ItemProperty -Path "HKCU:\Environment" -Name "ZCODEPRO_ZCODE_PATH" -ErrorAction SilentlyContinue
  # zcode-pro setup 装进 ZCode 数据目录的壁纸命令/技能一并清掉（与 setup --uninstall 同款清单）
  $zpData = Join-Path $(if ($env:ZCODE_DATA_BASE_DIR) { $env:ZCODE_DATA_BASE_DIR } else { $env:USERPROFILE }) ".zcode"
  Remove-Item -Force (Join-Path $zpData "commands\wallpaper.md") -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force (Join-Path $zpData "skills\wallpaper") -ErrorAction SilentlyContinue
  Write-Host "[zcode-pro] Uninstalled."
  exit 0
}

# 仓库完整性校验先于写注册表：不完整仓库抛错退出时别把环境变量写了一半
if (-not (Test-Path "$repo\dist\inject.js")) {
  throw "Missing dist\inject.js: run this script from a complete repository (with build artifacts)."
}
# 回合停止钩子的脚本缺了不会报错，只是“回复是空的，接着写”这一项不生效：装之前先拦下
if (-not (Test-Path "$repo\hooks\stop-hook.mjs")) {
  throw "Missing hooks\stop-hook.mjs: run this script from a complete repository."
}
if (-not (Test-Path "$repo\assets\pets\ikunchick\spritesheet.webp")) {
  throw "Missing assets\pets\ikunchick\spritesheet.webp: run this script from a complete repository."
}
if (-not (Test-Path "$repo\assets\pets\guga\spritesheet.webp")) {
  throw "Missing assets\pets\guga\spritesheet.webp: run this script from a complete repository."
}
if (-not (Test-Path "$repo\assets\pets\deepseek\spritesheet.webp")) {
  throw "Missing assets\pets\deepseek\spritesheet.webp: run this script from a complete repository."
}

# 自定义 ZCode 路径：校验并持久化。注意已运行的资源管理器不会继承新写入的用户
# 环境变量，启动器（zcode-pro.cmd / paths.mjs）会直接从注册表兜底读取，无需注销。
$customZcode = ""
if ($ZCodePath) {
  $customZcode = [IO.Path]::GetFullPath($ZCodePath)
  if (-not (Test-Path -LiteralPath $customZcode)) {
    throw "-ZCodePath does not exist: $customZcode"
  }
  if ((Split-Path -Leaf $customZcode) -ine "ZCode.exe") {
    throw "-ZCodePath must point to ZCode.exe, got: $customZcode"
  }
  New-ItemProperty -Path "HKCU:\Environment" -Name "ZCODEPRO_ZCODE_PATH" -Value $customZcode `
    -PropertyType String -Force | Out-Null
  Write-Host "[zcode-pro] Saved custom ZCode path: $customZcode"
}

# 定位 ZCode.exe（安装前拦截与快捷方式图标共用）：常见安装目录 → 注册表 App Paths
# → 卸载表 DisplayIcon。与 bin/zcode-pro.cmd、src/host/paths.mjs 的推导规则同步维护
#（改一处要三处一起改）；此处按 DisplayName 匹配且同 hive 只取首个，与那两处不完全相同
function Find-ZcodeExe {
  $candidates = @("$env:LOCALAPPDATA\Programs\ZCode\ZCode.exe", "$env:ProgramFiles\ZCode\ZCode.exe")
  if ($customZcode) { $candidates = @($customZcode) + $candidates }
  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  foreach ($key in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\zcode.exe',
                     'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\zcode.exe')) {
    $ap = Get-ItemProperty -Path $key -Name '(default)' -ErrorAction SilentlyContinue
    if ($ap) {
      $exe = [string]$ap.'(default)'
      $exe = $exe.Trim('"').Trim()
      if ($exe -and (Test-Path $exe)) { return $exe }
    }
  }
  foreach ($hive in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
                     'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
                     'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')) {
    # DisplayName 实际形如 “ZCode 3.14.5”（带版本号），前缀匹配而非全等
    $hit = Get-ChildItem $hive -ErrorAction SilentlyContinue |
      ForEach-Object { Get-ItemProperty $_.PSPath } |
      Where-Object { $_.DisplayName -like 'ZCode*' -and $_.DisplayIcon } |
      Select-Object -First 1
    if ($hit) {
      $exe = ([string]$hit.DisplayIcon).Trim() -replace ',\d+$', ''
      $exe = $exe.Trim('"')
      # NSIS 安装器的 DisplayIcon 常是 uninstallerIcon.ico：优先取同目录的 ZCode.exe
      if ($exe -match '\.ico$' -and (Test-Path $exe)) {
        $sibling = Join-Path (Split-Path -Parent $exe) 'ZCode.exe'
        if (Test-Path $sibling) { $exe = $sibling }
      }
      if (Test-Path $exe) { return $exe }
    }
  }
  return $null
}

# 安装前拦截：机器上没有 ZCode 时装了也启动不了，直接拒绝
$zcodeExe = Find-ZcodeExe
if (-not $zcodeExe) {
  throw "ZCode not found on this machine: install ZCode first, or pass -ZCodePath <full path to ZCode.exe>."
}

# 1. 程序文件（先删旧 bin/src：跨版本删掉的模块文件别永久残留）
Remove-Item -Recurse -Force "$dest\bin", "$dest\src", "$dest\hooks", "$dest\assets" -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path "$dest\dist", "$dest\assets" | Out-Null
Copy-Item -Recurse -Force "$repo\bin" $dest
Copy-Item -Recurse -Force "$repo\src" $dest
# 桌面宠物的内置宠物包
Copy-Item -Recurse -Force "$repo\assets\pets" "$dest\assets"
# 回合停止钩子的脚本：helper.mjs 按 ../../hooks/stop-hook.mjs 找它，缺了不会登记
Copy-Item -Recurse -Force "$repo\hooks" $dest
Copy-Item -Force "$repo\cli.mjs", "$repo\package.json", "$repo\LICENSE" $dest
Copy-Item -Force "$repo\dist\inject.js" "$dest\dist\"

# 2. 快捷方式
# 优先经 wscript+vbs 静默启动；部分机器（精简系统/安全软件/组件禁用）WSH 的
# WScript.Shell.Run 报 0x800A01AD，检测到即降级为 cmd 最小化启动（不依赖 WSH，
# 代价是启动瞬间任务栏短暂闪一个最小化控制台）
$wsh = $null
$wshOk = $false
try {
  $wsh = New-Object -ComObject WScript.Shell
  $wsh.Run("cmd /c exit 0", 0, $true) | Out-Null
  $wshOk = $true
} catch {
  if (-not $wsh) {
    Write-Host "[zcode-pro] Cannot create shortcuts on this machine (WScript.Shell unavailable)."
    Write-Host "  Run $dest\bin\zcode-pro.cmd directly, or repair Windows Script Host and reinstall."
    throw
  }
  Write-Host "[zcode-pro] Note: Windows Script Host is broken on this machine; shortcuts will use the cmd launcher instead (a minimized console window flashes briefly at startup)."
}
function New-ZcodeProShortcut([string]$path) {
  $lnk = $wsh.CreateShortcut($path)
  if ($wshOk) {
    # 经 wscript 静默启动 vbs → cmd → node，避免常驻控制台窗口
    $lnk.TargetPath = "$env:SystemRoot\System32\wscript.exe"
    $lnk.Arguments = "`"$dest\bin\zcode-pro.vbs`""
  } else {
    $lnk.TargetPath = "$env:SystemRoot\System32\cmd.exe"
    $lnk.Arguments = "/c start `"ZCodePro`" /min `"$dest\bin\zcode-pro.cmd`""
    $lnk.WindowStyle = 7
  }
  $lnk.WorkingDirectory = "$dest"
  $lnk.Description = "ZCode desktop enhancement pack: wallpaper engine, skins and 30+ more improvements; no client files are modified"
  # 图标复用已安装的 ZCode：安装前拦截已保证 Find-ZcodeExe 有结果
  $lnk.IconLocation = $zcodeExe
  $lnk.Save()
}
if ($wsh) {
  New-ZcodeProShortcut $startMenu
  if ($Desktop) { New-ZcodeProShortcut $desktopLnk }
}

Write-Host "[zcode-pro] Installed: $dest"
Write-Host "  `"ZCode Pro`" added to the Start menu; click it to launch ZCode with enhancements."
Write-Host "  Launching the original ZCode icon runs the app without enhancements (zcode-pro will ask you to close it and relaunch through zcode-pro)."
