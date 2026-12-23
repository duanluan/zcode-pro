# ZCode Pro

[简体中文](README.md) | English

ZCode Pro is an enhancement pack for the ZCode desktop app: a wallpaper engine (image / video / web), skins, a desktop pet, quick session switching, status bar stats and 30+ UI and workflow improvements. No client files are modified; just launch via the ZCode Pro shortcut or the `zcode-pro` terminal command — launching from the original ZCode entry point gives you the unmodified app.

[![npm](https://img.shields.io/npm/v/zcode-pro?logo=npm&logoColor=white)](https://www.npmjs.com/package/zcode-pro) [![PyPI](https://img.shields.io/pypi/v/zcode-pro?logo=pypi&logoColor=white)](https://pypi.org/project/zcode-pro/) [![AUR](https://img.shields.io/aur/version/zcode-pro?logo=archlinux&logoColor=white)](https://aur.archlinux.org/packages/zcode-pro) [![Windows](https://img.shields.io/badge/-Windows-0078D6?logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZmZmZiIgZD0iTTAsMEgxMS4zNzdWMTEuMzcySDBaTTEyLjYyMywwSDI0VjExLjM3MkgxMi42MjNaTTAsMTIuNjIzSDExLjM3N1YyNEgwWm0xMi42MjMsMEgyNFYyNEgxMi42MjMiLz48L3N2Zz4%3D)](https://github.com/duanluan/zcode-pro#-windows) [![macOS](https://img.shields.io/badge/-macOS-000000?logo=apple&logoColor=white)](https://github.com/duanluan/zcode-pro#-linux--macos) [![Linux](https://img.shields.io/badge/-Linux-FCC624?logo=linux&logoColor=black)](https://github.com/duanluan/zcode-pro#-linux--macos) [![QQ](https://img.shields.io/badge/QQ-428403354-12B7F5?logo=qq&logoColor=white)](https://github.com/duanluan/zcode-pro#-community) [![WeChat](https://img.shields.io/badge/WeChat-ai4only-07C160?logo=wechat&logoColor=white)](https://github.com/duanluan/zcode-pro#-community)

> **Opening settings: after launching ZCode Pro, right-click the settings button (gear) at the bottom of the ZCode sidebar to open the ZCode Pro settings window.**

<img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/settings.en.png" width="420" alt="ZCode Pro settings">

## ✨ Features

Grouped by the settings sidebar navigation: Home lists each feature individually, while every other page gets one row; the category is shown only on the first row of each group.

| Category | Feature | Description |
| --- | --- | --- |
| Home | Project menu actions | Project "More" menu: open the project directory in the file manager, or copy its path |
|  | Sidebar session drag ordering | Drag to reorder sessions in Pinned, Projects and Groups; persists across restarts |
|  | Session quick switch | `alt+z` toggles between the current and the last session; `alt+e` opens the recent-session list and `alt+r` opens running tasks — pick a row and press Enter to switch. All five shortcuts are customizable in Settings → Shortcuts |
|  | Keep renamed session titles | Sessions you renamed keep their custom title; the auto-generated title no longer overwrites it in the sidebar |
|  | Collapsible Pinned section | The sidebar "Pinned" header collapses/expands its task list; the state is remembered |
|  | File menu actions | Adds "Open with default app" and "Reveal in file manager" to the right-click menu of file links in chat |
|  | Copy image | Right-click an image in chat or the enlarged preview to copy it to the clipboard |
|  | Copy table | Adds a "Copy table" button to the table toolbar; pasting into Excel or a rich-text editor gives a real table, and plain-text targets get tab-separated values |
|  | Copy table image | Adds a "Copy image" button: saves the whole table or the selected rows as a clear PNG in the clipboard; pick style, padding and header inclusion in the button menu — the choices are remembered |
|  | Session ID links | Session IDs in questions and answers render as task names; click one to switch to that session |
|  | Provider in model name | Shows the provider before the model name in the composer (e.g. BigModel-Max1) so models with the same name are distinguishable |
|  | Keep current model when editing | Editing a message keeps the model you currently selected instead of reverting to the one it was sent with |
|  | Fetch provider models | Adds a "Fetch provider models" button to the official add/edit model dialog: lists the provider's models, and picking one fills in the model ID |
|  | Plugin card sandbox reclaim | With many plugin cards open, the oldest are released to free up slots so new cards keep opening; released cards come back when their session is reopened |
|  | Plugin card auto-retry | Plugin cards that failed to load are retried automatically and recover as soon as a slot frees up |
|  | Running indicator when collapsed | While any session is running, collapsed project rows and section headers show a running icon; it disappears when all finish |
|  | Subagent running indicator | Task rows show a robot icon while background subagents run and a terminal icon while background commands run; the icons disappear when they finish |
|  | Plugin panels on the new tab page | Adds third-party plugin panels (headroom, rtk, …) as cards on the new tab page, opening in the side pane |
|  | Auto-update duanluan/zcode-plugins | Checks and updates zcode-plugins marketplace plugins automatically at startup and on first settings open (can be turned off) |
|  | Auto-update ZCode Pro | Checks for and auto-updates ZCode Pro itself at startup; check or stop upgrades manually from the Home tab |
| Appearance | Wallpaper | Window-wide wallpaper from a local library, an image/video folder, an image URL or a web page, with optional timed rotation; the left, center and right areas can each get their own static image; mask, blur, opacity and video playback are adjustable, and the settings window shows the wallpaper through by default |
|  | Theme | Eleven well-known editor palettes (Dracula, Nord, Tokyo Night, …) that follow ZCode's light / dark mode, or build a custom palette with live preview |
|  | Styles | The sidebar menu collapses into icon buttons in the top bar; UI, question and answer fonts, spacing and content width are all adjustable, and the affected areas are highlighted while you adjust |
|  | Status bar | Session and global statistics in the bottom-right of the input box (output speed, cache hit rate, cumulative input/output, context usage, today's tokens and more), plus per-turn usage under each answer; choose what is shown and where in settings, or turn it all off with the master switch |
| Desktop pet | Desktop pet | A small pet floats on the desktop and acts out what your sessions are doing: a “needs your confirmation” bubble while waiting, animations and bubbles when tasks finish or fail, and idle strolling along the bottom of the screen. Click for today's usage, double-click to jump back to ZCode, right-click to switch pet, open settings or turn it off; more pets can be searched, downloaded or imported in the pet market |
| Behavior | Runtime | Skill listing check: warns when the listing is too long and suggests a budget; tool name check: over-long tool names are shortened automatically with the mapping remembered. The same page has switches for the skill system, session compaction, subagents and MCP tools |
|  | Global Prompt | The global prompt edits the default instructions shared by all projects (new sessions take effect); prompt injection appends text to the system prompt of every request for the providers you check, optionally including subagents |
|  | Auto rename sessions | Off by default. When on, new sessions get a generated task name as they start answering; the name is saved as a manual rename and is never overwritten by the auto title. Provider, model and prompt are adjustable, and task rows also get a one-click rename button |
|  | Prompt enhancement | An “Enhance prompt” button next to the composer hands your draft to the model to rewrite it into a fuller question and puts it back in the input box — you still decide whether to send; an undo button restores the original |
|  | Quick prompt | Type a trigger character (default %) in the composer to pop up preset prompts; picking one inserts it into your text. Presets can be added, removed and reordered, and the trigger character can be changed |
|  | Auto-continue sessions | Continues the task when a turn dies on a request failure, is cut off midway, or ends with an empty reply: your open session continues in place, other sessions are continued and switched back. Errors that retrying will not fix (insufficient balance, sign-in failures) are not retried — a card explains why. Needs ZCode's hooks switch on; wait times and failure limits are adjustable |
| Performance | Idle project memory reclaim | Projects unused for a while with no running tasks release their memory automatically and recover when reopened; sessions are untouched (durations adjustable) |
| Shortcuts | Session quick switch | Rebind the five quick-switch keys one by one, with conflict hints and one-click reset to defaults |
| Sync | Settings sync | Back up ZCode Pro and model settings to WebDAV and restore them on a new computer; the last 10 versions are kept by default (adjustable) and can be restored individually; transfers only on click, sign-in credentials are excluded |
| Selection translate | Selection translate | Hold Ctrl and drag-select (the trigger is customizable) to open a translation popup; AI translation and several machine-translation services, with read-aloud, copy and history; target language and more in settings |
| Import | Session import | Copies sessions from Codex, Claude Code, dsh and pi into ZCode tasks: per-source tabs, search, pick a target project, multi-select import; the import is a snapshot that leaves the source session untouched |
| Plugins | Vision | When the main model cannot see images, they are handed to a vision model and its description is passed back; when the plugin is used and how failures retry are configurable |
|  | Headroom | Manage the Headroom compression plugin's running state and upgrades; the same page has the Serena semantic search switch, which uses semantic lookups instead of reading whole files to save tokens (effective after restarting the session) |
|  | rtk | Enable or disable rtk command-rewrite hints, manage the command whitelist, and install or upgrade the rtk plugin |
| Proxy | Provider proxy chains | Chains compression, prompt injection and egress proxies into one path; checked providers go through it, unchecking restores a direct connection. The master switch restores everything at once (same as the `zcode-pro restore` command, for emergencies). Put egress proxies last |
|  | Software proxy | Set an HTTP proxy for marketplace downloads and headroom/rtk updates, with a connectivity test; WebDAV sync can optionally use it |

## 📦 Installation

Once installed, launch ZCode via the “ZCode Pro” shortcut (create one with `zcode-pro setup`) or the `zcode-pro` command in a terminal.

### 🧯 Emergency restore

After an unclean exit (kill, power loss) the provider addresses may be left pointing at local ports, and starting plain ZCode from its own entry then cannot reach models. Run `zcode-pro restore` in a terminal to restore everything at once: chain-managed provider addresses go back to their real upstreams, the chain exit records in headroom are cleared, and the master switch is turned off. Turning the master switch off under “Settings → Proxy → Provider proxy chains” does the same thing.

### 📦 npm / PyPI

At runtime the Node runtime bundled with ZCode is preferred; if ZCode cannot be found, system Node.js (≥ 22) is used.

```bash
# Option 1: install/uninstall via npm
npm install -g zcode-pro
zcode-pro setup --uninstall  # run first before uninstalling: undo shortcuts and the auto-continue and desktop pet hook registrations
npm uninstall -g zcode-pro
# Option 2: install/uninstall via pip
pip install zcode-pro
zcode-pro setup --uninstall  # run first before uninstalling: undo shortcuts and the auto-continue and desktop pet hook registrations
pip uninstall zcode-pro

# Launch via the command
zcode-pro
# Add a local shortcut
zcode-pro setup
# Add a local shortcut + a desktop shortcut
zcode-pro setup --desktop
# Undo the shortcuts and the hook registration
zcode-pro setup --uninstall
```

### 🐧 Linux / macOS

- Installs to `~/.local`; use `PREFIX=` to choose another location;
- On Linux, registers an app-menu shortcut "ZCode Pro" (icon reused from the installed ZCode);
- Do not use this script while the AUR package is installed (the script detects this and refuses): the user-level install would shadow the system-wide one;
- Uninstall: `./scripts/install.sh --uninstall`.

```bash
git clone https://github.com/duanluan/zcode-pro.git
cd zcode-pro && ./scripts/install.sh
```

### 🪟 Windows

Run with **PowerShell**:
```powershell
git clone https://github.com/duanluan/zcode-pro.git
cd zcode-pro

# Add a Start-menu shortcut
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
# Add a Start-menu shortcut + a desktop shortcut
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Desktop
# ZCode in a non-default directory that auto-detection misses? Pass its path (persisted, removed on uninstall)
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Desktop -ZCodePath "D:\ProgramFiles\Zcode\ZCode.exe"

# Uninstall
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall
```

### 📦 AUR (Arch / Manjaro)

Installs `/usr/bin/zcode-pro` and a system-level app-menu shortcut. Depends on the [zcode](https://aur.archlinux.org/packages/zcode) package from the AUR.

```bash
yay -S zcode-pro
paru -S zcode-pro
# Manual installation
git clone https://aur.archlinux.org/zcode-pro.git && cd zcode-pro && makepkg -si
```

If you previously installed via `install.sh`, run `./scripts/install.sh --uninstall` in that repository clone before switching to the AUR package. Leftover user-level files would keep shadowing the system-wide entry, and you would keep launching the old version.

### 🚀 Run without installing

No standalone Node.js required: the runtime bundled with ZCode is preferred; default install locations are auto-detected, and for a custom directory set `ZCODEPRO_ZCODE_PATH` or pass `--zcode-path`.

```bash
git clone https://github.com/duanluan/zcode-pro.git && cd zcode-pro

# Linux / macOS (auto-detects /opt/ZCode, /Applications/ZCode.app)
./bin/zcode-pro
# Windows (auto-detects default locations, falls back to the registry)
bin\zcode-pro.cmd

# Manually add a shortcut (--desktop also adds a desktop shortcut, --uninstall undoes shortcuts and hook registration)
./bin/zcode-pro setup
bin\zcode-pro.cmd setup
```

## 📖 Reference

Command-line options (see `zcode-pro --help` for all):

| Option | Description |
| --- | --- |
| `--cdp-port` | Debug port, default 9333 |
| `--helper-port` | Local helper port, default 47889 |
| `--zcode-path` | Explicit path to the ZCode executable |
| `--inject-only` (alias `--no-launch`) | Attach to a running instance only; do not launch a new one |
| `--verbose`, `-v` | Verbose logging |
| `-h`, `--help` | Show help |
| `setup [--desktop] [--uninstall]` | Install/undo local shortcuts (`--desktop` also adds a desktop one; uninstall also removes the auto-continue and desktop pet hook registrations) |
| `wallpaper <op>` | Wallpaper CLI: list / set / rotate / params / upload / delete (see `wallpaper -h`) |
| `restore` | Turn off the proxy-chain master switch and restore chained provider addresses to their real upstreams (emergency recovery when zcode-pro is unavailable) |

Only `--cdp-port`, `--helper-port` and `--zcode-path` also have a `ZCODEPRO_*` environment variable (`ZCODEPRO_CDP_PORT`, `ZCODEPRO_HELPER_PORT`, `ZCODEPRO_ZCODE_PATH`); the command-line option wins. Other variables include `ZCODE_DATA_BASE_DIR` (ZCode data root), `ZCODEPRO_DEV` (set to `1` for developer mode, which adds a "Debug" page to settings) and `RTK_DIR` (rtk state directory); see `zcode-pro --help` for the full list.

Configuration and data locations:

| Content | Location |
| --- | --- |
| Feature switches and settings (appearance, shortcuts, auto rename, prompt enhancement, status bar, proxy, sync, etc.) | `~/.zcode/zcodepro.json` |
| Diagnostics log (startup, task naming, etc.) | `~/.zcode/zcodepro.log` |
| Global prompt, prompt injection | `~/.zcode/AGENTS.md`, `~/.zcode/zcodepro.json` |
| Auto-continue config | `~/.zcode/auto-continue.json` |
| Selection translate config and history | `~/.zcode/zcode-translate.json`, `~/.zcode/zcode-translate-history.json` |
| ZCode behavior settings (skill listing budget, hook registration, Serena MCP, etc.) | `~/.zcode/cli/config.json` |
| Model settings (the synced model group) | `~/.zcode/v2/config.json`, `~/.zcode/v2/provider_config.json` |
| Wallpaper library | `~/.zcode/backgrounds/` |
| Vision (zcode-vision plugin) | `~/.zcode/zcode-vision.json` |
| rtk compression (rtk plugin) | `~/.zcode-rtk/` |
| Headroom (headroom plugin) | `~/.zcode/headroom.json` |

As noted above, run `zcode-pro setup --uninstall` before uninstalling (the install scripts do this automatically) to remove shortcuts and the auto-continue and desktop pet hook registrations; afterwards, just start ZCode from the official entry — no system cleanup is needed.

## 🔌 Plugin recommendation

[duanluan/zcode-plugins](https://github.com/duanluan/zcode-plugins) is a companion plugin store for ZCode, with AI code review, request compression and command-output compression plugins that save tokens. To install: ZCode → Plugin Marketplace → "Add" (top right) → Add plugin store, and enter `duanluan/zcode-plugins`. Installed plugins can be checked and updated from ZCode Pro settings.

## 💬 Community

- QQ group: **428403354** ([join](https://qm.qq.com/q/WXuISJK3ug))
- WeChat group: add **ai4only** on WeChat to be invited

<p>
  <img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/qq-group.png" width="200" alt="QQ group QR code" />
  &nbsp;&nbsp;
  <img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/wechat-ai4only.png" width="200" alt="WeChat QR code (ai4only)" />
</p>
