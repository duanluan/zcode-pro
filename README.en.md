# ZCode Pro

[简体中文](README.md) | English

ZCode Pro is an enhancement pack for the ZCode desktop app: a wallpaper engine (image / video / web), skins, quick session switching, status bar stats and 30+ UI and workflow improvements. No client files are modified; just launch via the ZCode Pro shortcut or the `zcode-pro` terminal command — launching from the original ZCode entry point gives you the unmodified app.

[![npm](https://img.shields.io/npm/v/zcode-pro?logo=npm&logoColor=white)](https://www.npmjs.com/package/zcode-pro) [![PyPI](https://img.shields.io/pypi/v/zcode-pro?logo=pypi&logoColor=white)](https://pypi.org/project/zcode-pro/) [![AUR](https://img.shields.io/aur/version/zcode-pro?logo=archlinux&logoColor=white)](https://aur.archlinux.org/packages/zcode-pro) [![Windows](https://img.shields.io/badge/-Windows-0078D6?logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZmZmZiIgZD0iTTAsMEgxMS4zNzdWMTEuMzcySDBaTTEyLjYyMywwSDI0VjExLjM3MkgxMi42MjNaTTAsMTIuNjIzSDExLjM3N1YyNEgwWm0xMi42MjMsMEgyNFYyNEgxMi42MjMiLz48L3N2Zz4%3D)](https://github.com/duanluan/zcode-pro#-windows) [![macOS](https://img.shields.io/badge/-macOS-000000?logo=apple&logoColor=white)](https://github.com/duanluan/zcode-pro#-linux--macos) [![Linux](https://img.shields.io/badge/-Linux-FCC624?logo=linux&logoColor=black)](https://github.com/duanluan/zcode-pro#-linux--macos) [![QQ](https://img.shields.io/badge/QQ-428403354-12B7F5?logo=qq&logoColor=white)](https://github.com/duanluan/zcode-pro#-community) [![WeChat](https://img.shields.io/badge/WeChat-ai4only-07C160?logo=wechat&logoColor=white)](https://github.com/duanluan/zcode-pro#-community)

> **Opening settings: after launching ZCode Pro, right-click the settings button (gear) at the bottom of the ZCode sidebar to open the ZCode Pro settings window.**

## ✨ Features

Grouped by topic: the category column is a settings tab, entries with `·` (e.g. "Behavior · Global prompt") are sub-tabs. Screenshots follow the tab order in the dialog.

| Category | Feature | Description |
| --- | --- | --- |
| Features | Project menu actions (open folder / copy path) | Project "More" menu: open the project directory in the file manager, or copy its path |
| | Sidebar session drag ordering | Reorder sessions in Pinned, Projects and Groups; persists across refreshes |
| | Session quick switch | `alt+z` toggles between the current and the last session / new-task draft; hold `alt` and press `x` (up) / `c` (down) to pick from recent sessions (10 shown initially, pressing `c` at the bottom loads 5 more), `alt+e` opens the last 10 directly, `alt+r` opens running / finished-but-unseen tasks; arrow keys also move the highlight, press `Enter` or click a row to switch; the five trigger keys are customizable in Settings → Shortcuts |
| | Keep renamed session titles | Sessions you renamed keep their custom title; auto-generated titles no longer overwrite it in the sidebar |
| | Collapsible Pinned section | The sidebar "Pinned" header collapses/expands its task list; the state is remembered |
| | File menu actions | Adds "Open with default app" and "Reveal in file manager" to file links in chat |
| | Copy image | Right-click an image in chat or the enlarged preview to copy it to the clipboard |
| | Plugin card sandbox reclaim | Releases the oldest plugin-card sandboxes once the cap is hit (the one being viewed goes last), so new cards keep opening after the 64-slot pool fills up; released cards come back when their session is reopened |
| | Plugin card auto-retry | Auto-clicks "Reload" on cards that hit the 64-slot cap, so they recover as soon as a slot frees up |
| | Running indicator when collapsed | While any session is running, collapsed project rows and the "Projects" / "Tasks" / "Pinned" section headers show the same loader the running task row uses; it disappears when all finish |
| | Subagent running indicator | Task rows show a robot icon while background subagents run and a terminal icon while background commands run (robot wins when both); the unread dot moves to the row end; running sessions always show a spinner; project unread badges ignore error rows |
| | Plugin panels on the new tab page | The built-in "new tab page" only lists built-in panels and recommended official plugins; this adds cards for third-party marketplace plugin panels (headroom, rtk, …) that open in the side pane |
| | Copy table | Adds a "Copy table" button to the table toolbar in answers: writes rich text to the clipboard so Excel / rich-text editors paste it as a real table (with separate cells, no borders or background colors); plain-text targets get tab-separated values |
| | Session ID links | Session IDs (`sess_` / `session_`) in questions and answers render as task names; click to switch to that session, hover for the raw ID; IDs in code blocks are left as-is |
| | Provider in model name | Shows the provider before the model name in the composer (e.g. BigModel-Max1 / glm-5.3), so models with the same name are distinguishable |
| | Keep current model when editing | Keeps the model you selected before editing instead of the model the message was sent with; you can still change it in the editor |
| | Fetch provider models | Adds a "Fetch provider models" button next to "Model ID" in the official Settings → Model Settings "Add model / Edit model config" dialog. It opens a searchable dropdown; picking an entry fills in the model ID. Supports the OpenAI Chat Completions, OpenAI Responses and Anthropic Messages API formats |
| | Session import | Copy sessions from Codex, Claude Code, dsh and pi into ZCode tasks: per-source tabs, search, project filter, multi-select import; the import is a snapshot that keeps text, thinking, tool calls and images without changing the source session |
| | Auto-update | Check and update zcode-plugins marketplace plugins in one click; updates automatically at startup and on first settings open (on by default, can be turned off) |
| Shortcuts | Shortcut customization | Rebind the five session quick switch trigger keys (`alt+z` / `x` / `c` / `e` / `r` by default) one by one: click "Change" and press a new key (a single letter or digit only, conflicts rejected); reset all to defaults in one click |
| Behavior · Runtime | ZCode CLI | Skill listing check: counts the full listing against the listing budget, warns when it degrades to names and file paths only and suggests a budget; configure the skill system, listing budget, extra skill directories and feature switches; workspace memory stays in the official settings under Settings → Agent capabilities → Memory; changes apply to new sessions |
| | Tool name check | Some model services cap MCP tool names; exceeding the cap fails the whole request: over-long server keys are shortened (the mapping is editable). ZCode upgrades and plugin updates restore long names, so they are shortened again on every launch; read-only files (e.g. root-owned files in the system install folder) are skipped while the rest are handled, with a corner notice carrying a one-line command to grant write permission |
| Behavior · Global prompt | Global prompt | Edit default instructions shared by all projects; applies to new sessions |
| | Prompt injection | Appends a block of text to the end of the system prompt on every turn; saving takes effect on the next turn. Unlike the global prompt it lives in the system layer, so later conversation does not dilute it. Only takes effect on providers checked under “Proxy · Proxy chains” — checking is the switch: there is no separate on/off for this feature, and it never enables forwarding for providers on its own. Can also inject into subagents. No length cap on the text; past 20,000 characters a hint warns it will eat into the conversation context |
| Behavior · Auto rename | Auto rename | When a new session starts answering, generates the task name with a provider and prompt you choose (provider follows the current session, model defaults to glm-5.3-flash; every question sent before the first answer counts), saved as a manual rename the built-in auto title never overrides; provider, model and prompt are editable in settings, with a test button; a hover button on task rows and a context-menu entry under "Rename task" rename manually from the recent Q&A, with toggles for each entry point and the round count in settings; on failure a corner notice shows the provider, model and reason |
| Behavior · Prompt enhancement | Prompt enhancement | Adds an “Enhance prompt” button to the left of voice input in the composer: hands your draft to the model, which rewrites it into a fuller, more specific question and puts it back into the input box, and you still decide whether to send it; an undo bar appears above the input box (the original can be restored within 5 seconds), and an “Undo prompt enhancement” button appears to the left of the enhance button (only in the session where the enhancement was done), which brings back the draft from before the enhancement even after the bar is gone (one step per click; available until ZCode is restarted), and when the model decides no rewrite is needed the draft stays as is and you are told so; slash commands and skills at the start of the draft, and file references in the body, are kept as they are; follows the current session's model by default, and provider, model, thinking level and prompt (built-in Chinese and English versions) are editable in settings; the button can be turned off |
| Behavior · Auto continue | Auto continue | When a turn stops because a request failed (red error banner) or the reply was cut off midway, picks the task back up: in the session you have open it sends the continue prompt in the composer; other sessions are switched to, continued, and switched back to the session you were viewing. Errors that retrying will not fix (insufficient balance, authentication failures) are not continued — when that session is not open, a card explains why; turns you stopped yourself are left alone. A turn that ends normally with an empty reply is continued as well — this registers one command in ZCode's hooks configuration (~/.zcode/cli/config.json) and needs ZCode's hooks switch to be on; uninstalling ZCode Pro removes the entry as well (when removing through a system package manager, run `zcode-pro setup --uninstall` first). Wait times, the consecutive-failure limit and the stall reminder interval are adjustable in settings |
| Appearance · Styles | Sidebar menu in the top bar | Turns "New task / Search / Automations / Plugin store" into icon buttons in the top navigation bar, highlighted while its view is open |
| | Font adjustment | Custom UI font (all interface text except the terminal), question font and answer font |
| | Sidebar spacing | Fine-tune sidebar project spacing and task spacing |
| | UI style adjustments | Fine-tune paragraph spacing, content width, line heights, list/quote/table spacing and cell padding; focusing an input highlights the affected areas |
| Appearance · Status bar | Status bar statistics | Shows statistics at the bottom-right of the input box: recent output tokens/s (estimated from text growth and marked ≈ while streaming, switches to the official 60-second window value after the call completes, and holds the last rate after an answer ends), average cache hit rate, cumulative input/output, context usage (changes color when high), main request count, today/total tokens and task count, mostly from official data; reorder or hide each item under Settings → Appearance → Status bar. Rate and per-turn usage are scoped to the session's own records; subagent calls live in separate session records and are not counted |
| | Per-turn token usage | Shows that turn's in/out tokens and cache hit rate, shown after the timestamp in each answer's action row (local records keep only a recent window; older answers stay unlabeled) |
| Appearance · Theme | Skins | Eleven well-known editor theme palettes (Dracula / Nord / Tokyo Night / Catppuccin / Gruvbox / One Dark / Solarized / Rosé Pine / Everforest / Night Owl / Kanagawa), auto-matching ZCode's light / dark mode; plus a custom theme: pick 5 colors each for light and dark to derive the whole palette, with live preview |
| Appearance · Wallpaper | Wallpaper | Window-wide background from five sources: none / local library (upload many, pick the active one, delete freely) / folder (read in place, rotate on a timer, random or by filename) / URL (refresh on a timer for random-image APIs) / web page (sandboxed iframe behind the UI); the left, center and right panes can each get their own background (static images only, fit and mask settable per pane, or follow the global settings); four sliders — mask opacity (image fading toward the theme background color), image blur, panel opacity, plugin card veil (theme-colored layer behind plugin cards while the wallpaper shows through) — plus transition style, video volume/playback rate/FPS cap and pause conditions; the settings window is frosted over the wallpaper by default (can be turned off on that page), menus stay opaque; the library uploads with the zcode-pro WebDAV sync group (overwrite, no history versions) |
| Performance | Idle project memory reclaim | Projects unused for a while with no running tasks release their memory automatically, and unused ones are reclaimed once after startup; sessions are untouched and reload when reopened (durations adjustable) |
| Proxy | Proxy chains | Chains compression (headroom), prompt injection and egress proxies together: checking a provider sends it through zcode-pro (compression → injection → egress), sharing one configuration and one forwarder; unchecking restores a direct connection and keeps it. The master switch restores every provider to direct at once (same as the `zcode-pro restore` command, for emergencies). While checked, the provider address is managed by the chain: change it in ZCode (or sync a new one in from another device) and the provider leaves the chain automatically, keeps the changed address, and a corner notice appears; deleting a chain asks for confirmation. Put egress proxies (clash and the like) last — ordinary proxies do not forward to local ports, so before headroom they fail. ZCode’s bundled plan providers (Start Plan etc.) do not take part. Includes an OpenCode Go compatibility switch (on by default). A health check runs every 30 seconds over forwarders, compression instances and the compression router; anything down is brought back automatically with a corner notice |
| Proxy | Software proxy | Set an HTTP proxy for marketplace updates/installs and for installing/upgrading headroom and rtk (WebDAV sync can optionally use it, off by default), with connectivity test |
| Sync | Settings sync | Manually back up ZCode Pro settings and model settings to WebDAV, or restore them on a new computer; transfers only on click |
| Vision | Vision proxy | Automatically hand images to vision models for recognition when the main model cannot see them, and feed the descriptions to the main model; visual chain editor (zcode-vision plugin) |
| Headroom | Headroom | Manage compression device, power-save switching and proxy status; check and upgrade the headroom program (headroom plugin) |
| rtk | rtk compression | Manage rewrite hints and the command whitelist; check and upgrade the rtk program (rtk plugin) |

All features can be toggled or adjusted in the settings window; the latest ZCode version is recommended, as some features may not work on older versions.

## 🎛 Settings

Right-click the settings button (gear) at the bottom of the ZCode sidebar to open the settings window:

| Features | Appearance · Wallpaper | Appearance · Theme |
| --- | --- | --- |
| <img src="docs/settings/01-features.png" width="280"> | <img src="docs/settings/02-appearance-wallpaper.png" width="280"> | <img src="docs/settings/03-appearance-theme.png" width="280"> |

| Appearance · Styles | Appearance · Status bar | Behavior · Runtime |
| --- | --- | --- |
| <img src="docs/settings/04-appearance-styles.png" width="280"> | <img src="docs/settings/05-appearance-status-bar.png" width="280"> | <img src="docs/settings/06-behavior-zcode-cli.png" width="280"> |

| Behavior · Global prompt | Behavior · Auto rename | Performance |
| --- | --- | --- |
| <img src="docs/settings/07-behavior-global-prompt.png" width="280"> | <img src="docs/settings/08-behavior-auto-rename.png" width="280"> | <img src="docs/settings/09-performance.png" width="280"> |

| Shortcuts | Proxy | Sync |
| --- | --- | --- |
| <img src="docs/settings/10-shortcuts.png" width="280"> | <img src="docs/settings/11-proxy.png" width="280"> | <img src="docs/settings/12-sync.png" width="280"> |

| Session import | Vision | Headroom |
| --- | --- | --- |
| <img src="docs/settings/13-session-import.png" width="280"> | <img src="docs/settings/14-vision.png" width="280"> | <img src="docs/settings/15-headroom.png" width="280"> |

| rtk | Fetch provider models |
| --- | --- |
| <img src="docs/settings/16-rtk.png" width="280"> | <img src="docs/settings/17-provider-models.png" width="280"> |

> The Vision / Headroom / rtk tabs come from the plugins of the same name; when a plugin is missing, the tab shows a one-click install card and switches to the full panel once installed.

## 📦 Installation

> **Version note**: the latest ZCode version is recommended; some features may not work on older versions.

Once installed, launch ZCode via the "ZCode Pro" shortcut in your app menu / Start menu, or the `zcode-pro` command in a terminal — the enhancements are enabled automatically in this mode; launching ZCode through its original entry does not load them. After launching, right-click the settings button at the bottom of the ZCode sidebar to open the ZCode Pro settings window.

### 🧯 Emergency restore

After an unclean exit (kill, power loss) the provider addresses may be left pointing at local ports, and starting plain ZCode from its own entry then cannot reach models. Run `zcode-pro restore` in a terminal to restore everything at once: chain-managed provider addresses go back to their real upstreams, the chain exit records in headroom are cleared, and the master switch is turned off. Turning the master switch off under Settings → Proxy → Proxy chains does the same thing.

### 📦 npm / PyPI

At runtime the Node runtime bundled with ZCode is preferred; if ZCode cannot be found, system Node.js (≥ 22) is used.

```bash
# Option 1: install/uninstall via npm
npm install -g zcode-pro
zcode-pro setup --uninstall  # undo shortcuts first (if you created them)
npm uninstall -g zcode-pro
# Option 2: install/uninstall via pip
pip install zcode-pro
zcode-pro setup --uninstall  # undo shortcuts first (if you created them)
pip uninstall zcode-pro

# Launch via the command
zcode-pro
# Add a Start-menu shortcut
zcode-pro setup
# Add a Start-menu shortcut + a desktop shortcut
zcode-pro setup --desktop
# Undo the shortcuts
zcode-pro setup --uninstall
```

### 🐧 Linux / macOS

```bash
git clone https://github.com/duanluan/zcode-pro.git
cd zcode-pro && ./scripts/install.sh
```

- Installs to `~/.local`; use `PREFIX=` to choose another location;
- On Linux, registers an app-menu shortcut "ZCode Pro" (icon reused from the installed ZCode);
- Do not use this script while the AUR package is installed (the script detects this and refuses): the user-level install would shadow the system-wide one;
- Uninstall: `./scripts/install.sh --uninstall`.

### 🪟 Windows

Run with **PowerShell (Admin)**:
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

No standalone Node.js required: the runtime bundled with ZCode is preferred; works whether ZCode is installed in the default directory or a custom one (auto-detected).

```bash
git clone https://github.com/duanluan/zcode-pro.git && cd zcode-pro

# Linux / macOS (auto-detects /opt/ZCode, /Applications/ZCode.app)
./bin/zcode-pro
# Windows (auto-detects default locations, falls back to the registry)
bin\zcode-pro.cmd

# Manually add a Start-menu shortcut (--desktop also adds a desktop shortcut, --uninstall undoes)
./bin/zcode-pro setup
bin\zcode-pro.cmd setup
```

## 🔒 Security notes

- The launcher starts ZCode with `--remote-debugging-port` (9333 by default) so the enhancement scripts can be injected. That debug port has no authentication: any local process (including other OS users) that connects to it can run arbitrary scripts inside ZCode pages. Use this on a personal machine only; `--cdp-port <port>` or the ZCODEPRO_CDP_PORT environment variable changes the port (stops casual scanning, not a determined local attacker).
- The local service listens on 127.0.0.1:47889 only, and every API call requires a random token; direct media links (wallpapers etc.) carry the same token, so external web pages cannot read your media library.
- The WebDAV password and the Auto rename API key are stored in plaintext in local config files (file permissions limited to the current user) and stay local during sync; custom model provider API keys are uploaded with the model-settings group to your own WebDAV (which is what syncing model configs requires).

## 📖 Reference

Command-line options (see `zcode-pro --help` for all):

| Option | Description |
| --- | --- |
| `--cdp-port` | Debug port, default 9333 |
| `--helper-port` | Local helper port, default 47889 |
| `--zcode-path` | Explicit path to the ZCode executable |
| `--inject-only` (alias `--no-launch`) | Attach to a running instance only; do not launch a new one |
| `--verbose`, `-v` | Verbose logging |
| `setup [--desktop] [--uninstall]` | Install/undo local shortcuts (`--desktop` also adds a desktop one) |
| `wallpaper <op>` | Wallpaper CLI: list / set / rotate / params / upload / delete (see `wallpaper -h`) |

Only `--cdp-port`, `--helper-port` and `--zcode-path` also have a `ZCODEPRO_*` environment variable (`ZCODEPRO_CDP_PORT`, `ZCODEPRO_HELPER_PORT`, `ZCODEPRO_ZCODE_PATH`); the command-line option wins. Other variables include `ZCODE_DATA_BASE_DIR` (ZCode data root) and `RTK_DIR` (rtk state directory); see `zcode-pro --help` for the full list.

Configuration and data locations:

| Content | Location |
| --- | --- |
| Feature switches, appearance (theme / wallpaper / styles), shortcuts, proxy and sync settings | `~/.zcode/zcodepro.json` |
| Startup diagnostics log | `~/.zcode/zcodepro.log` |
| Global prompt, prompt injection | `~/.zcode/AGENTS.md`, `~/.zcode/zcodepro.json` |
| ZCode behavior settings (skill listing budget etc.) | `~/.zcode/cli/config.json` |
| Wallpaper library | `~/.zcode/backgrounds/` |
| Vision proxy (zcode-vision plugin) | `~/.zcode/zcode-vision.json` |
| rtk compression (rtk plugin) | `~/.zcode-rtk/` |
| Headroom (headroom plugin) | `~/.zcode/headroom.json` |

After uninstalling, just start ZCode from the official entry; no system cleanup is needed.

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
