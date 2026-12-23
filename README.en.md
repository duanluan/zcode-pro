# ZCode Pro

[简体中文](README.md) | English

ZCode Pro is an enhancement pack for the ZCode desktop app: a wallpaper engine (image / video / web), skins, quick session switching, status bar stats and 30+ UI and workflow improvements. No client files are modified; just launch via the ZCode Pro shortcut or the `zcode-pro` terminal command — launching from the original ZCode entry point gives you the unmodified app.

[![npm](https://img.shields.io/npm/v/zcode-pro?logo=npm&logoColor=white)](https://www.npmjs.com/package/zcode-pro) [![PyPI](https://img.shields.io/pypi/v/zcode-pro?logo=pypi&logoColor=white)](https://pypi.org/project/zcode-pro/) [![AUR](https://img.shields.io/aur/version/zcode-pro?logo=archlinux&logoColor=white)](https://aur.archlinux.org/packages/zcode-pro) [![Windows](https://img.shields.io/badge/-Windows-0078D6?logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZmZmZiIgZD0iTTAsMEgxMS4zNzdWMTEuMzcySDBaTTEyLjYyMywwSDI0VjExLjM3MkgxMi42MjNaTTAsMTIuNjIzSDExLjM3N1YyNEgwWm0xMi42MjMsMEgyNFYyNEgxMi42MjMiLz48L3N2Zz4%3D)](https://github.com/duanluan/zcode-pro#-windows) [![macOS](https://img.shields.io/badge/-macOS-000000?logo=apple&logoColor=white)](https://github.com/duanluan/zcode-pro#-linux--macos) [![Linux](https://img.shields.io/badge/-Linux-FCC624?logo=linux&logoColor=black)](https://github.com/duanluan/zcode-pro#-linux--macos) [![QQ](https://img.shields.io/badge/QQ-428403354-12B7F5?logo=qq&logoColor=white)](https://github.com/duanluan/zcode-pro#-community) [![WeChat](https://img.shields.io/badge/WeChat-ai4only-07C160?logo=wechat&logoColor=white)](https://github.com/duanluan/zcode-pro#-community)

> **Opening settings: after launching ZCode Pro, right-click the settings button (gear) at the bottom of the ZCode sidebar to open the ZCode Pro settings window.**

<img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/settings.png" width="420" alt="ZCode Pro settings">

## ✨ Features

Grouped by the settings sidebar navigation: Home lists each feature individually, while every other page gets one row; the category is shown only on the first row of each group.

| Category | Feature | Description |
| --- | --- | --- |
| Home | Project menu actions | Project "More" menu: open the project directory in the file manager, or copy its path |
|  | Sidebar session drag ordering | Drag to reorder sessions in Pinned, Projects and Groups; persists across restarts |
|  | Session quick switch | `alt+z` toggles between the current and the last session / new-task draft; hold `alt` and press `x` (up) / `c` (down) to navigate the recent-session list (10 shown initially, pressing `c` at the bottom loads 5 more), `alt+e` opens the last 10 directly, and `alt+r` opens running / finished-but-unseen tasks; arrow keys also move the highlight, press `Enter` or click a row to switch; the five trigger keys are customizable in Settings → Shortcuts |
|  | Keep renamed session titles | Sessions you renamed keep their custom title; the auto-generated title no longer overwrites it in the sidebar |
|  | Collapsible Pinned section | The sidebar "Pinned" header collapses/expands its task list; the state is remembered |
|  | File menu actions | Adds "Open with default app" and "Reveal in file manager" to the right-click menu of file links in chat |
|  | Copy image | Right-click an image in chat or the enlarged preview to copy it to the clipboard |
|  | Copy table | Adds a "Copy table" button to the table toolbar in answers: writes rich text to the clipboard so Excel / rich-text editors paste it as a real table (with separate cells, no borders or background colors); plain-text targets get tab-separated values |
|  | Copy table image | Adds a "Copy image" button to the answer table toolbar with a dropdown arrow for style, header inclusion and padding: renders the whole table or the rows touched by a text selection as a 2x PNG in the clipboard, preserving the current column widths, row heights and line wrapping, and including the full table width when it scrolls horizontally. Styles: clean white, full grid, striped, striped (full grid), transparent (dark text), transparent (light text). Padding: none (0), default (8px), loose (16px) or custom (0–64px); style, header toggle and padding persist across restarts |
|  | Session ID links | Session IDs (`sess_` / `session_`) in questions and answers render as task names; click to switch to that session, hover for the raw ID; IDs in code blocks are left as-is |
|  | Provider in model name | Shows the provider before the model name in the composer (e.g. BigModel-Max1 / glm-5.3), so models with the same name are distinguishable |
|  | Keep current model when editing | Keeps the model you selected before editing instead of the model the message was sent with; you can still change it in the editor, and reruns use the final model you pick |
|  | Fetch provider models | Adds a "Fetch provider models" button next to "Model ID" in the official Settings → Model Settings "Add model / Edit model config" dialog. It opens a searchable dropdown; picking an entry fills in the model ID. Supports the OpenAI Chat Completions, OpenAI Responses and Anthropic Messages API formats |
|  | Session import | Imports history sessions from Codex, Claude Code, dsh and pi as ZCode tasks in the settings dialog; turning it off hides the "Import" page in the sidebar |
|  | Plugin card sandbox reclaim | Releases the oldest plugin-card sandboxes once the count exceeds 60 (cap 64; the one being viewed goes last), so new cards keep opening after the slots fill up; released cards come back when their session is reopened |
|  | Plugin card auto-retry | Automatically retries plugin cards that failed to load at the 64-slot cap (clicks "Reload"), so they recover as soon as a slot frees up |
|  | Running indicator when collapsed | While any session is running, collapsed project rows and the headers of collapsed "Projects" / "Tasks" / "Pinned" sections show the same loader the running task row uses; it disappears when all finish |
|  | Subagent running indicator | Task rows show a robot icon while background subagents run and a terminal icon while background commands run (robot wins when both); the unread dot moves to the row end; running sessions always show a spinner; project unread badges ignore error rows |
|  | Plugin panels on the new tab page | The built-in "new tab page" only lists built-in panels and recommended official plugins; this adds cards for third-party marketplace plugin panels (headroom, rtk, …) that open in the side pane |
|  | Auto-update duanluan/zcode-plugins | Check and update zcode-plugins marketplace plugins in one click; updates automatically at startup and on first settings open (on by default, can be turned off) |
|  | Auto-update ZCode Pro | Checks for and auto-updates ZCode Pro itself at startup (detects npm / PyPI / AUR / script installs); check for updates or stop an upgrade manually from the Home tab |
| Appearance | Wallpaper | Window-wide background from five sources: none / local library (upload images or videos, pick the active one, delete freely) / folder (read in place, rotate on a timer, random or by filename order) / image URL (refresh on a timer for random-image APIs) / web page (sandboxed iframe behind the UI); the left sidebar, center area and right sidebar can each get their own background (static images only, fit and mask settable per pane, or follow the global settings); four sliders — mask opacity (image fading toward the theme background color), wallpaper blur, panel opacity (opacity of the left sidebar, center area and right sidebar), plugin card veil (theme-colored layer behind plugin cards while the wallpaper shows through) — plus transition, video volume/playback rate/FPS cap and pause conditions; the settings window is frosted over the wallpaper by default (can be turned off on that page), menus stay opaque; the library uploads with the zcode-pro WebDAV sync group (overwrite, no history versions) |
|  | Theme | Eleven well-known editor theme palettes (Dracula / Nord / Tokyo Night / Catppuccin / Gruvbox / One Dark / Solarized / Rosé Pine / Everforest / Night Owl / Kanagawa), auto-matching ZCode's light / dark mode; plus a custom theme: pick 5 colors each for light and dark to derive the whole palette, with live preview |
|  | Styles | Sidebar menu in the top bar turns "New task / Search / Automations / Plugin store" into icon buttons in the top navigation bar, highlighted while its view is open; adjust UI font (all interface text except the terminal), question font and answer font, sidebar project and task spacing, paragraph spacing, content width, line heights, list/quote/table spacing and cell padding; focusing a style input highlights the affected areas |
|  | Status bar | Turning “Enable statistics” off disables both the input-box statistics row and the per-turn usage annotations; the bottom-right of the input box shows session statistics (recent output tokens/s, estimated from text growth and marked ≈ while streaming, preferring the official 60-second window value after the call completes and holding the last rate after an answer ends; average cache hit rate; cumulative input/output; context usage, changing color when high; this session's turn and main request counts, showing turns only on narrow screens and expanding main and subagent counts on hover) and global statistics (today's tokens, total tokens and task count, mostly from official data); each answer's action row shows that turn's input, output, output rate (tok/s), cache hit rate, time-to-first-token and thinking tokens after the timestamp; item order and visibility are adjustable on this page; output rate, average cache hit rate, cumulative input/output, turn/request counts and per-turn usage all count main-turn requests only; subagent turns/requests and input/output are shown separately in hover details rather than mixed into the main session numbers |
| Desktop pet | Desktop pet | A small pet floats on the desktop and acts out the combined state of all sessions (failed > waiting for confirmation > running > idle): when idle it patrols along the bottom of the screen (pausing after reaching an edge or returning to idle, with adjustable pause length), while waiting it shows a “needs your confirmation” bubble, and completed and failed tasks each play an animation and show a bubble (4 seconds by default; can be turned off in settings), while manual stops do not count as failures; always-on-top, pet size, patrol pause and notification switches are adjustable, plus per-action pause, speed, stay length and bubble duration under “More”; click to wave, show today's usage and open/focus ZCode, double-click to jump and open/focus ZCode, drag to move (clamped to the screen work area), and right-click to switch pet / open settings / move to bottom-right / turn off; comes with ikunchick (default), guga and deepseek酱 built in and also lists pets under `~/.petdex/pets` and `~/.codex/pets` (supports `pet.json`, `manifest.json`, `meta.json` and 11-row v2 sprites); the settings page has a pet market with two sources (switched by the “Source” dropdown: codex-pets.net supports search plus newest / most liked / most viewed / most discussed / random sorting, petdex.dev searches by name and filters by kind locally against its public manifest and only sorts by name or randomly; both can download and delete; whether the market uses the software proxy is controlled by the “Desktop pet market” switch under Proxy → Software proxy), a petdex install hint and local import (PNG/WebP sprite or pet pack zip); the tool-level feedback switch (on by default) uses ZCode hooks to show fine-grained actions for subagent dispatch, permission requests, tool failures, thinking and new sessions; the first enable downloads a ~100 MB runtime, preferring the domestic mirror on Chinese UI and the official source on other languages (the official source uses the “Software proxy” settings), and stays off with the reason shown if it fails; animation preview only applies while the settings dialog is open |
| Behavior | Runtime | Skill listing check: counts the full listing against the listing budget, warns when it degrades to names and file paths only and suggests a budget; on the same page configure the listing budget, skill system, instructions injection, extra skill directories and switches for session compaction, rewind, subagents, the Skill tool and MCP tools; tool name check: some model services cap MCP tool names (e.g. 64 characters) and exceeding the cap fails the whole request, so over-long server keys are shortened (the mapping is saved in the config), ZCode upgrades and plugin updates restore long names and they are shortened again on every launch (startup auto-rewrite can be turned off), and read-only files are skipped while the rest are handled with a corner notice carrying a one-line command to grant write permission; workspace memory stays in the official Settings → Agent capabilities → Memory; changes apply to new sessions |
|  | Global Prompt | Global prompt edits the default instructions shared by all projects; changes apply to new sessions; prompt injection appends a block of text to the end of the system prompt on every turn, taking effect on the next turn, in the system layer rather than the conversation layer so later conversation does not dilute it; it only takes effect on providers checked under “Proxy → Provider proxy chains” — checking is the switch, there is no separate on/off for this feature, and it never enables forwarding for providers on its own; can also inject into subagents; no length cap on the text, and past 20,000 characters a hint warns it will take a noticeable bite out of the conversation context |
|  | Auto rename sessions | Off by default; once enabled, when a new session starts answering it generates the task name with the chosen provider and prompt (provider follows the current session by default, model defaults to glm-5.3-flash; every question sent before the first answer counts), saved as a manual rename that the built-in auto title never overrides; provider, model, thinking level and prompt are editable in settings, with a test button; the hover “Auto rename” button on task rows and the matching item under "Rename task" in the context menu let you rename from the recent Q&A, with toggles for each entry point and the round count in settings; when automatic naming fails, a corner notice shows the provider, model and reason |
|  | Prompt enhancement | Adds an “Enhance prompt” button to the left of voice input in the composer: hands your draft to the model, which rewrites it into a fuller, more specific question and puts it back into the input box, and you still decide whether to send it; an undo bar appears above the input box (the original can be restored within 5 seconds, and hovering over the bar keeps it open), and an “Undo prompt enhancement” button appears to the left of the enhance button (only in the session where an enhancement was done), which brings back the pre-enhancement draft even after the bar is gone (one step per click; available until the window reloads or ZCode restarts), and when the model decides no rewrite is needed the draft stays as is and you are told so; command, skill and file reference cards are kept as they are; follows the current session's model by default, and provider, model, thinking level and prompt (built-in Chinese and English versions) are editable in settings; the button can be turned off |
|  | Auto-continue sessions | When a turn stops from a request failure (red error banner), or the open session's reply is cut off midway, picks the task back up: in the session you have open it sends the continue prompt in the composer; other sessions are switched to, continued, and switched back to the session you were viewing. Errors that retrying will not fix (insufficient balance, authentication failures) are not continued — when that session is not open, a card explains why; turns you stopped yourself are left alone. A turn that ends normally with an empty reply is continued as well — this registers one command in ZCode's hooks configuration (`~/.zcode/cli/config.json`) and needs ZCode's hooks switch to be on; uninstalling ZCode Pro removes the entry as well (when removing through a system package manager, run `zcode-pro setup --uninstall` first). Wait times, the consecutive-failure limit and the stall reminder interval are adjustable in settings |
| Performance | Idle project memory reclaim | Projects unused for a while with no running tasks release their memory automatically, and unused ones are reclaimed once after startup; sessions are untouched and reload when reopened (durations adjustable) |
| Shortcuts | Session quick switch | Rebind the five session quick switch trigger keys (`alt+z` / `x` / `c` / `e` / `r` by default) one by one: click "Change" and press a new key (a single letter or digit only, conflicts rejected); reset all to defaults in one click |
| Sync | Settings sync | Manually back up ZCode Pro settings and model settings to WebDAV, or restore them on a new computer; the two items are separate files — model settings include custom provider/model configs (API keys included) and the Headroom provider map, while account sign-in credentials are not included; the last 10 history versions are kept by default (adjustable in settings; 0 disables them), and any version can be restored; transfers only on click |
| Selection translate | Selection translate | Hold Ctrl and drag-select (or switch to selecting then tapping Ctrl, or holding Alt while dragging) to open a translation popup next to the selection; the chat selection toolbar also gets a "Translate" button. Supports AI translation (LLM channel) and 9 machine-translation services; the panel switches channel, thinking level and prompt, and offers history, read-aloud and copy; trigger, target language, panel size, theme, history limit and machine-translation keys are configured in settings |
| Import | Session import | Copy sessions from Codex, Claude Code, dsh and pi into ZCode tasks: per-source tabs, search, pick a target project and filter by project, multi-select import; the import is a snapshot that keeps text, thinking, tool calls and images without changing the source session |
| Plugins | Vision | Automatically hands images to vision models when the main model cannot see them and passes the descriptions back to the main model; offers main-model policy (use the plugin only if the model cannot see images / always use the plugin / never use the plugin), chain modes (fallback / pipeline), failure skip (count and skip minutes), a compression threshold and a “Vision cards” switch for thinking (zcode-vision plugin) |
|  | Headroom | Headroom plugin: manage compression device, when to force CPU compression, proxy status (start / stop / restart) and the enable switch, and check and upgrade the headroom program; the same page provides the Serena semantic search switch: registers the Serena MCP for symbol lookup and reference search instead of reading whole files, saving tokens, written to the ZCode MCP config and effective after restarting the session |
|  | rtk | Enable or disable rtk command-rewrite hints, manage the command whitelist, and install the rtk program or check for updates and upgrade it (rtk plugin) |
| Proxy | Provider proxy chains | Chains compression (headroom), prompt injection and egress proxies in node order: checking a provider sends it through zcode-pro (compression → injection → egress by default), sharing one configuration and one forwarder; unchecking restores a direct connection and keeps it. The master switch restores every provider to direct at once (same as the `zcode-pro restore` command, for emergencies). While checked, the provider address is managed by the chain: change it in ZCode (or sync a new one in from another device) and the provider leaves the chain automatically, keeps the changed address, and a corner notice appears; deleting a chain asks for confirmation. Put egress proxies (clash and the like) last — ordinary proxies do not forward to local ports, so before headroom they fail. ZCode’s bundled plan providers (Start Plan etc.) are not in the selectable list. Includes an OpenCode Go compatibility switch (on by default). A health check runs every 30 seconds over forwarders, compression instances and the compression router; anything down is brought back automatically with a corner notice |
|  | Software proxy | Set an HTTP proxy for marketplace update checks, installs and uninstalls, and for installing, checking updates and upgrading headroom and rtk (WebDAV sync can optionally use it, off by default), with connectivity test |

## 📦 Installation

Once installed, launch ZCode via the “ZCode Pro” shortcut (create one with `zcode-pro setup`) or the `zcode-pro` command in a terminal.

### 🧯 Emergency restore

After an unclean exit (kill, power loss) the provider addresses may be left pointing at local ports, and starting plain ZCode from its own entry then cannot reach models. Run `zcode-pro restore` in a terminal to restore everything at once: chain-managed provider addresses go back to their real upstreams, the chain exit records in headroom are cleared, and the master switch is turned off. Turning the master switch off under “Settings → Proxy → Provider proxy chains” does the same thing.

### 📦 npm / PyPI

At runtime the Node runtime bundled with ZCode is preferred; if ZCode cannot be found, system Node.js (≥ 22) is used.

```bash
# Option 1: install/uninstall via npm
npm install -g zcode-pro
zcode-pro setup --uninstall  # run first before uninstalling: undo shortcuts and the auto-continue hook registration
npm uninstall -g zcode-pro
# Option 2: install/uninstall via pip
pip install zcode-pro
zcode-pro setup --uninstall  # run first before uninstalling: undo shortcuts and the auto-continue hook registration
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
| `setup [--desktop] [--uninstall]` | Install/undo local shortcuts (`--desktop` also adds a desktop one; uninstall also removes the auto-continue hook registration) |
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

As noted above, run `zcode-pro setup --uninstall` before uninstalling (the install scripts do this automatically) to remove shortcuts and the auto-continue hook registration; afterwards, just start ZCode from the official entry — no system cleanup is needed.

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
