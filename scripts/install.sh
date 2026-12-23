#!/bin/sh
# ZCode Pro 一键安装（Linux / macOS）
# 从本仓库安装启动器与快捷方式：
#   - 程序文件 → $PREFIX/share/zcode-pro（默认 $HOME/.local/share/zcode-pro）
#   - 命令     → $PREFIX/bin/zcode-pro（symlink）
#   - Linux    → 应用菜单快捷方式“ZCode Pro”（$XDG_DATA_HOME/applications）
# 用法：./scripts/install.sh [--uninstall]
#   PREFIX=/opt/zcode-pro sudo -E ./scripts/install.sh   # 装到系统位置（可选）
# 需已安装 ZCode：未安装时直接退出（启动依赖它）
set -e

PREFIX=${PREFIX:-$HOME/.local}
DESTDIR=${DESTDIR:-}
SHARE="$DESTDIR$PREFIX/share/zcode-pro"
BIN="$DESTDIR$PREFIX/bin"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(dirname -- "$SCRIPT_DIR")
OS=$(uname -s)

uninstall() {
  if [ ! -d "$SHARE" ] && [ ! -e "$BIN/zcode-pro" ]; then
    echo "[zcode-pro] No installation found under PREFIX=$PREFIX (current DESTDIR=$DESTDIR)." >&2
    echo "  If you installed with a custom PREFIX, retry with the same PREFIX, e.g.: sudo PREFIX=/opt/zcode-pro $0 --uninstall" >&2
    exit 1
  fi
  # 回合停止钩子的登记（ZCode 的 cli/config.json 里我们那一条）在删掉程序文件之前一并摘掉：
  # 删了之后登记还留着的话，ZCode 每次回合结束都会去执行一个不存在的文件。用还没删的启动器跑一遍
  # setup --uninstall（它摘登记，顺带清掉 setup 装的壁纸命令和技能，和下面删的是同一批）。
  # 跑不起来（机器上既没有 ZCode 也没有 node）就提示手动处理，卸载照常往下走
  ZP_HOOK_LAUNCHER=
  if [ -f "$REPO_DIR/cli.mjs" ] && [ -f "$REPO_DIR/bin/zcode-pro" ]; then
    ZP_HOOK_LAUNCHER="$REPO_DIR/bin/zcode-pro"
  elif [ -f "$SHARE/cli.mjs" ] && [ -f "$SHARE/bin/zcode-pro" ]; then
    ZP_HOOK_LAUNCHER="$SHARE/bin/zcode-pro"
  fi
  if [ -n "$ZP_HOOK_LAUNCHER" ]; then
    "$ZP_HOOK_LAUNCHER" setup --uninstall || ZP_HOOK_LAUNCHER=
  fi
  if [ -z "$ZP_HOOK_LAUNCHER" ]; then
    echo "[zcode-pro] Could not remove the Stop hook registration from ~/.zcode/cli/config.json automatically." >&2
    echo "  Remove the hooks.events.Stop entry whose command contains stop-hook.mjs by hand (other hooks stay)." >&2
  fi
  rm -rf "$SHARE"
  rm -f "$BIN/zcode-pro"
  if [ "$OS" = "Linux" ]; then
    rm -f "$DESTDIR${XDG_DATA_HOME:-$HOME/.local/share}/applications/zcode-pro.desktop"
    # 桌面条目按 setup.mjs 的 desktopDir 同款定位（xdg-user-dir 跟随本地化目录名，
    # 如 ~/桌面），只删带 setup 归属标记的，同名的外来文件不动
    DESKTOP_DIR=$(xdg-user-dir DESKTOP 2>/dev/null | head -n 1)
    if [ -z "$DESKTOP_DIR" ]; then
      if [ -d "$HOME/Desktop" ]; then DESKTOP_DIR=$HOME/Desktop; else DESKTOP_DIR=$HOME/桌面; fi
    fi
    DENTRY="$DESTDIR$DESKTOP_DIR/zcode-pro.desktop"
    if [ -f "$DENTRY" ] && grep -q 'X-ZCodePro-Setup=true' "$DENTRY"; then
      rm -f "$DENTRY"
    fi
    update-desktop-database "${XDG_DATA_HOME:-$HOME/.local/share}/applications" 2>/dev/null || true
  fi
  # zcode-pro setup 装进 ZCode 数据目录的壁纸命令/技能一并清掉（与 setup --uninstall 同款清单）
  ZP_DATA="${ZCODE_DATA_BASE_DIR:-$HOME}/.zcode"
  rm -f "$ZP_DATA/commands/wallpaper.md"
  rm -rf "$ZP_DATA/skills/wallpaper"
  echo "[zcode-pro] Uninstalled."
}

case "${1:-}" in
  -h|--help)
    echo "Usage: $0 [--uninstall]  (PREFIX= overrides the install prefix, DESTDIR= is for packaging tests)"
    exit 0
    ;;
  --uninstall)
    uninstall
    exit 0
    ;;
  "")
    ;;
  *)
    echo "Unknown argument: $1" >&2
    exit 1
    ;;
esac

# 已装 AUR 版时拒绝安装：~/.local 手动安装会遮蔽系统级安装（同名快捷方式优先级更高、
# PATH 更靠前），表现为快捷方式与终端命令一直运行旧版。--uninstall 不受限——
# AUR 用户正需要它清理残留。
if [ -z "$DESTDIR" ] && command -v pacman >/dev/null 2>&1 && pacman -Q zcode-pro >/dev/null 2>&1; then
  echo "[zcode-pro] The AUR package zcode-pro is already installed ($(pacman -Q zcode-pro)); do not mix the two install methods:" >&2
  echo "  - Keep using AUR: skip this script and use /usr/bin/zcode-pro and the system-level shortcuts;" >&2
  echo "  - Switch to manual install: run sudo pacman -R zcode-pro first, then rerun this script;" >&2
  echo "  - Clean up a previous manual install: ./scripts/install.sh --uninstall" >&2
  exit 1
fi

if [ ! -f "$REPO_DIR/dist/inject.js" ]; then
  echo "[zcode-pro] Missing dist/inject.js: run this script from a complete repository (with build artifacts)." >&2
  exit 1
fi
# 回合停止钩子的脚本缺了不会报错，只是“回复是空的，接着写”这一项不生效：装之前先拦下
if [ ! -f "$REPO_DIR/hooks/stop-hook.mjs" ]; then
  echo "[zcode-pro] Missing hooks/stop-hook.mjs: run this script from a complete repository." >&2
  exit 1
fi
if [ ! -f "$REPO_DIR/assets/pets/ikunchick/spritesheet.webp" ]; then
  echo "[zcode-pro] Missing assets/pets/ikunchick/spritesheet.webp: run this script from a complete repository." >&2
  exit 1
fi
if [ ! -f "$REPO_DIR/assets/pets/guga/spritesheet.webp" ]; then
  echo "[zcode-pro] Missing assets/pets/guga/spritesheet.webp: run this script from a complete repository." >&2
  exit 1
fi
if [ ! -f "$REPO_DIR/assets/pets/deepseek/spritesheet.webp" ]; then
  echo "[zcode-pro] Missing assets/pets/deepseek/spritesheet.webp: run this script from a complete repository." >&2
  exit 1
fi

# 安装前拦截：机器上没有 ZCode 时装了也启动不了。DESTDIR 是打包测试场景（构建机上
# 没有 ZCode），跳过检查。查找清单与 bin/zcode-pro 的 find_zcode_binary 同款，改一处同步
if [ -z "$DESTDIR" ]; then
  zp_zcode=""
  if [ -n "$ZCODEPRO_ZCODE_PATH" ] && [ -x "$ZCODEPRO_ZCODE_PATH" ]; then
    zp_zcode=$ZCODEPRO_ZCODE_PATH
  else
    for _zp_c in /opt/ZCode/zcode /usr/lib/zcode/zcode /usr/share/zcode/zcode /usr/local/ZCode/zcode \
                 "/Applications/ZCode.app/Contents/MacOS/ZCode" "$HOME/Applications/ZCode.app/Contents/MacOS/ZCode"; do
      if [ -x "$_zp_c" ]; then zp_zcode=$_zp_c; break; fi
    done
  fi
  if [ -z "$zp_zcode" ]; then
    echo "[zcode-pro] ZCode not found: install ZCode first (or set ZCODEPRO_ZCODE_PATH to its executable)." >&2
    exit 1
  fi
fi

# 1. 程序文件
mkdir -p "$SHARE"
rm -rf "$SHARE/bin" "$SHARE/src" "$SHARE/hooks" "$SHARE/cli.mjs" "$SHARE/dist" "$SHARE/assets"
mkdir -p "$SHARE/dist" "$SHARE/assets"
cp -R "$REPO_DIR/bin" "$SHARE/bin"
cp -R "$REPO_DIR/src" "$SHARE/src"
# 桌面宠物的内置宠物包
cp -R "$REPO_DIR/assets/pets" "$SHARE/assets/pets"
# 回合停止钩子的脚本：helper.mjs 按 ../../hooks/stop-hook.mjs 找它，缺了不会登记，
# “回合正常结束但回复是空的，接着写”这一项就不生效
cp -R "$REPO_DIR/hooks" "$SHARE/hooks"
cp "$REPO_DIR/cli.mjs" "$REPO_DIR/package.json" "$REPO_DIR/LICENSE" "$SHARE/"
cp "$REPO_DIR/dist/inject.js" "$SHARE/dist/inject.js"
chmod +x "$SHARE/bin/zcode-pro"

# 2. 命令
mkdir -p "$BIN"
ln -sfn "$SHARE/bin/zcode-pro" "$BIN/zcode-pro"

# 3. Linux 应用菜单快捷方式（点“ZCode Pro”= 带增强启动 ZCode）
if [ "$OS" = "Linux" ]; then
  APP_DIR="$DESTDIR${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$APP_DIR"
  # 替换值先做 sed 转义（\、&、分隔符 |），PREFIX 含这些字符不会写坏菜单文件；
  # 模板 Exec 整体带引号，PREFIX 含空格也不断词（与 setup.mjs 的 desktopEntry 一致）
  BIN_SED=$(printf '%s' "$BIN" | sed -e 's/[\\&|]/\\&/g')
  sed "s|@bindir@|$BIN_SED|" "$REPO_DIR/packaging/zcode-pro.desktop" > "$APP_DIR/zcode-pro.desktop"
  # KDE 等环境要求用户目录下 .desktop 带执行位才允许启动
  chmod 755 "$APP_DIR/zcode-pro.desktop"
  update-desktop-database "$APP_DIR" 2>/dev/null || true
fi

echo "[zcode-pro] Installed: $SHARE"
echo "  Command: $BIN/zcode-pro"
if [ "$OS" = "Linux" ]; then
  echo "  \"ZCode Pro\" added to the app menu (reuses the installed ZCode icon)."
fi
echo "  Launch \"ZCode Pro\" from the menu or run zcode-pro in a terminal to start ZCode with enhancements;"
echo "  launching the original ZCode icon runs the app without enhancements (zcode-pro will ask you to restart in that case)."
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo "  Note: $BIN is not on PATH; the terminal command will not work (shortcuts are unaffected). Add it to PATH." ;;
esac
