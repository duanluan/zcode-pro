// zcode-pro wallpaper 子命令：壁纸引擎的命令行控制面（/wallpaper 命令与
// wallpaper 技能把模型引导到这里，经 Bash 调用）。校验与取值表（扩展名/大小/
// 数量/魔数/参数键与范围）复用 helper 的一份实现（bgMagicOk、mergeThemeConfig、
// BG_* 常量、BG_PARAM_KEYS）；提示文案里的数字与清单只是说明文字，不是第二处校验。
// 写入 zcodepro.json 后约 5 秒内生效（运行中的界面轮询配置）。
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import {
  loadConfig, saveConfig, withConfigLock, mergeThemeConfig, configFileUnreadable,
  backgroundsDir, transcodeDir, listBgFiles, sanitizeBgName, bgMagicOk, cleanupBgTranscode,
  BG_EXT, VIDEO_EXT, BG_MAX_BYTES, VIDEO_MAX_BYTES, BG_MAX_COUNT,
  BG_MODES, BG_PARAM_KEYS, unlinkOrDefer, renameOrReplace, sweepDeferredBg,
} from './helper.mjs';

function usage() {
  return `zcode-pro wallpaper — wallpaper engine command line

Usage:
  wallpaper list                          show the current config and library files
  wallpaper set none                      turn the wallpaper off
  wallpaper set library <file>            use a file from the library
  wallpaper set folder <abs path>         use a folder (read in place; pairs with rotate)
  wallpaper set url <http(s) url>         image URL
  wallpaper set web <http(s) url>         web page wallpaper
  wallpaper rotate <minutes> [--random|--sequential]
                                          folder rotation / URL refresh interval (0 = no rotation/refresh; sequential/random applies to folders only)
  wallpaper params <key=value>...         tune display/playback params, several at once:
      maskOpacity=0.8    mask opacity 0-0.99        blurPx=0        blur 0-24
      panelOpacity=0.3   panel opacity 0-1          fit=cover       cover/contain/fill/tile
      transition=fade    cut/fade change transition fpsCap=0        video fps cap 0/15/30/60/90/120
      videoVolume=0      video volume 0-1           playbackRate=1  video speed 0.5-2
      pauseOnHidden=true pause when minimized       pauseOnBlur=false pause when unfocused
      pauseOnBattery=false pause when on battery
      dialogFrost=true   frosted settings dialog over the wallpaper
      cardVeil=0.2       plugin card veil 0-1
  wallpaper upload [--select] <path>...   copy local images/videos into the library (--select also sets it as wallpaper)
  wallpaper delete <file>                 delete from the library
`;
}

function ensureWritableConfig(file) {
  // 损坏判定与 helper 的 loadConfig/saveConfig 同一份（configFileUnreadable）：
  // 文件损坏时 loadConfig 只回默认值、saveConfig 会静默拒写，这里转成明确报错
  loadConfig(file);
  if (configFileUnreadable()) throw new Error('zcodepro.json is corrupted; refusing to write it back to avoid wiping the config, fix the file first');
}

function bgOf(cfg) {
  if (!cfg.theme || typeof cfg.theme !== 'object') cfg.theme = {};
  if (!cfg.theme.bg || typeof cfg.theme.bg !== 'object') cfg.theme.bg = {};
  return cfg.theme.bg;
}

// 类型检查挡明显打错（打错一个键不该把旋钮静默重置回默认），取值范围由
// mergeThemeConfig 统一校验（clamp + 默认值）
function applyParams(bg, pairs) {
  for (const [k, v] of pairs) {
    const kind = BG_PARAM_KEYS[k];
    if (!kind) throw new Error(`unknown parameter ${k}, available: ${Object.keys(BG_PARAM_KEYS).join(', ')}`);
    if (v === '') throw new Error(`${k} needs a value, got an empty one`);
    if (kind === 'number') {
      if (!Number.isFinite(Number(v))) throw new Error(`${k} needs a number, got: ${v}`);
      bg[k] = Number(v);
    } else if (kind === 'boolean') {
      if (v !== 'true' && v !== 'false') throw new Error(`${k} needs true/false, got: ${v}`);
      bg[k] = v === 'true';
    } else {
      // Set = 枚举成员集：fpsCap 成员是数字（先试原值再试数值），fit/transition 是字符串
      const val = kind.has(v) ? v : Number(v);
      if (!kind.has(val)) throw new Error(`${k} only supports ${[...kind].join('/')}`);
      bg[k] = val;
    }
  }
}

function head16(file) {
  const fd = openSync(file, 'r');
  const head = Buffer.alloc(16);
  try { readSync(fd, head, 0, 16, 0); } finally { closeSync(fd); }
  return head;
}

export async function runWallpaperCli(argv, dataRoot) {
  const configFile = join(dataRoot, 'zcodepro.json');
  const op = argv[0];
  try {
    if (!op || op === '-h' || op === '--help') { console.log(usage()); return op ? 0 : 1; }

    if (op === 'list') {
      if (argv.length > 1) throw new Error('list takes no arguments');
      const cfg = loadConfig(configFile);
      console.log(JSON.stringify({ bg: bgOf(cfg), library: listBgFiles(dataRoot) }, null, 2));
      return 0;
    }

    if (op === 'set') {
      const mode = argv[1];
      if (!BG_MODES.has(mode)) throw new Error(`set usage: wallpaper set none|library <file>|folder <dir>|url <url>|web <url> (got mode: ${mode ?? '(empty)'})`);
      if (mode === 'none' ? argv.length > 2 : argv.length !== 3) throw new Error(`${mode} mode usage: wallpaper set ${mode}${mode === 'none' ? '' : ' <value>'}`);
      // 读改写（loadConfig→改→saveConfig）放进跨进程锁内同步执行，
      // 防止与运行中的 helper 等写入方互相覆盖整份配置
      await withConfigLock(configFile, () => {
        ensureWritableConfig(configFile);
        const cfg = loadConfig(configFile);
        const bg = bgOf(cfg);
        bg.mode = mode;
        if (mode === 'library') {
          const file = sanitizeBgName(argv[2] || '');
          if (!file) throw new Error('library mode needs a library file name (see wallpaper list)');
          if (!listBgFiles(dataRoot).some((f) => f.name === file)) throw new Error(`${file} is not in the library`);
          bg.file = file;
        } else if (mode === 'folder') {
          const folder = String(argv[2] || '').trim();
          if (!folder || !isAbsolute(folder) || !existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('folder needs an absolute path to an existing directory');
          bg.folder = folder;
        } else if (mode === 'url' || mode === 'web') {
          const url = String(argv[2] || '').trim();
          if (!/^https?:\/\/\S+$/i.test(url) || /[<>"'\\]/.test(url)) throw new Error(`${mode} must start with http(s):// and contain no quotes or angle brackets`);
          bg.url = url;
        }
        cfg.theme = mergeThemeConfig({ ...cfg.theme, bg });
        saveConfig(configFile, cfg);
        console.log(`switched: mode=${mode}; takes effect in about 5 seconds. current config: ${JSON.stringify(cfg.theme.bg)}`);
      });
      return 0;
    }

    if (op === 'rotate') {
      const raw = argv[1];
      const iv = Number(raw);
      if (raw === undefined || raw === '' || !Number.isFinite(iv) || iv < 0) throw new Error('rotate usage: wallpaper rotate <minutes> [--random|--sequential] (0 = no rotation/refresh, max 1440, higher values are clamped)');
      const flags = argv.slice(2);
      const unknown = flags.filter((f) => f !== '--random' && f !== '--sequential');
      if (unknown.length) throw new Error(`rotate does not recognize ${unknown.join(' ')}; only --random/--sequential are supported`);
      if (flags.includes('--random') && flags.includes('--sequential')) throw new Error('--random and --sequential are mutually exclusive');
      // 读改写放进跨进程锁内同步执行，防止与别的写入方互相覆盖整份配置
      await withConfigLock(configFile, () => {
        ensureWritableConfig(configFile);
        const cfg = loadConfig(configFile);
        const bg = bgOf(cfg);
        bg.intervalMin = Math.round(iv);
        if (flags.includes('--random')) bg.folderRandom = true;
        if (flags.includes('--sequential')) bg.folderRandom = false;
        cfg.theme = mergeThemeConfig({ ...cfg.theme, bg });
        saveConfig(configFile, cfg);
        const out = cfg.theme.bg;
        console.log(`rotation/refresh interval set: every ${out.intervalMin} minute(s) (${out.intervalMin === 0 ? 'off' : 'active'}), order ${out.folderRandom === false ? 'by list' : 'random'}`);
      });
      return 0;
    }

    if (op === 'params') {
      const pairs = argv.slice(1).map((s) => {
        const i = s.indexOf('=');
        if (i <= 0) throw new Error(`params usage: wallpaper params <key=value>... (got: ${s})`);
        return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
      });
      if (!pairs.length) throw new Error('params needs at least one key=value (see wallpaper -h for the keys)');
      // 读改写放进跨进程锁内同步执行，防止与别的写入方互相覆盖整份配置
      await withConfigLock(configFile, () => {
        ensureWritableConfig(configFile);
        const cfg = loadConfig(configFile);
        const bg = bgOf(cfg);
        applyParams(bg, pairs);
        cfg.theme = mergeThemeConfig({ ...cfg.theme, bg });
        saveConfig(configFile, cfg);
        console.log(`parameters updated, takes effect in about 5 seconds: ${JSON.stringify(cfg.theme.bg)}`);
      });
      return 0;
    }

    if (op === 'upload') {
      const flags = argv.slice(1).filter((s) => s.startsWith('--'));
      const paths = argv.slice(1).filter((s) => !s.startsWith('--'));
      if (flags.some((f) => f !== '--select')) throw new Error(`upload only supports --select, got: ${flags.join(' ')}`);
      if (!paths.length) throw new Error('upload usage: wallpaper upload [--select] <file path>...');
      // --select 要写配置：在复制前先确认配置可写，免得文件入库了才报“拒绝写回”
      if (flags.includes('--select')) ensureWritableConfig(configFile);
      // 先全量校验再复制：中途报错不留半批文件在图库里
      const plan = [];
      const seen = new Set();
      for (const src of paths) {
        const name = sanitizeBgName(basename(src));
        if (!name) throw new Error(`unsupported file type: ${src} (images ${[...BG_EXT].map((e) => e.slice(1)).join('/')}, videos ${[...VIDEO_EXT].map((e) => e.slice(1)).join('/')})`);
        if (seen.has(name)) throw new Error(`duplicate file name ${name} in this batch; rename it or upload in separate batches (so the later one does not silently overwrite the earlier)`);
        seen.add(name);
        if (!isAbsolute(src)) throw new Error(`absolute path required: ${src}`);
        if (!existsSync(src) || !statSync(src).isFile()) throw new Error(`file not found: ${src}`);
        const size = statSync(src).size;
        const isVideo = VIDEO_EXT.has(name.slice(name.lastIndexOf('.')).toLowerCase());
        if (size > (isVideo ? VIDEO_MAX_BYTES : BG_MAX_BYTES)) throw new Error(`${name} exceeds the size limit (${isVideo ? `videos ${VIDEO_MAX_BYTES / 1048576}MB` : `images ${BG_MAX_BYTES / 1048576}MB`})`);
        if (!size || !bgMagicOk(name, head16(src))) throw new Error(`${name}: content does not match the extension (to block rename-based bypass)`);
        plan.push({ src, name });
      }
      const dir = backgroundsDir(dataRoot);
      mkdirSync(dir, { recursive: true });
      const existing = new Set(listBgFiles(dataRoot).map((f) => f.name));
      let added = 0;
      for (const { name } of plan) { if (!existing.has(name)) added += 1; }
      if (existing.size + added > BG_MAX_COUNT) throw new Error(`the library holds at most ${BG_MAX_COUNT} files; delete some before uploading`);
      const done = [];
      for (const { src, name } of plan) {
        // 临时名+改名：复制中断不留半截文件，读方也不会看到混合字节。
        // 名字带 pid+随机：与 helper 的上传路径撞同一文件名时不共用临时文件
        const tmp = join(dir, `${name}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 6)}.tmp`);
        try {
          copyFileSync(src, tmp);
          renameOrReplace(tmp, join(dir, name));
        } catch (e) {
          unlinkOrDefer(tmp);
          throw e;
        }
        done.push(name);
      }
      sweepDeferredBg(dir);
      let selected = '';
      if (flags.includes('--select') && done.length) {
        // 读改写放进跨进程锁内同步执行，防止与别的写入方互相覆盖整份配置
        selected = await withConfigLock(configFile, () => {
          const cfg = loadConfig(configFile);
          if (configFileUnreadable()) throw new Error(`files are in the library (${done.join(', ')}) but the config became unreadable during upload, so they were not set as wallpaper; after fixing the config run wallpaper set library ${done[0]}`);
          const bg = bgOf(cfg);
          bg.mode = 'library';
          bg.file = done[0];
          cfg.theme = mergeThemeConfig({ ...cfg.theme, bg });
          saveConfig(configFile, cfg);
          return ' and set as the current wallpaper';
        });
      }
      console.log(`uploaded ${done.length} file(s)${selected}: ${done.join(', ')}`);
      return 0;
    }

    if (op === 'delete') {
      if (argv.length !== 2) throw new Error('delete usage: wallpaper delete <library file name>');
      const name = sanitizeBgName(argv[1] || '');
      if (!name) throw new Error('delete usage: wallpaper delete <library file name>');
      const dir = backgroundsDir(dataRoot);
      const file = join(dir, name);
      if (!existsSync(file)) throw new Error(`${name} is not in the library (see wallpaper list)`);
      cleanupBgTranscode(dataRoot, file);
      unlinkOrDefer(file);
      sweepDeferredBg(dir);
      sweepDeferredBg(transcodeDir(dataRoot));
      console.log(`deleted ${name} (if it is in use, it is disabled in about 5 seconds)`);
      return 0;
    }

    console.error(`unknown operation: ${op}\n`);
    console.log(usage());
    return 1;
  } catch (err) {
    console.error(`wallpaper ${op ?? ''} failed: ${err?.message || err}`);
    return 1;
  }
}

// —— /wallpaper 命令与 wallpaper 技能：写到 ZCode 用户目录（每次启动覆盖，随
// zcode-pro 版本更新）；setup --uninstall 移除 ————————————————————————
const COMMAND_MD = `---
description: 管理 zcode-pro 壁纸：换壁纸、开/关定时轮换与网址刷新、设文件夹或网页壁纸、调画面与播放参数、传删图库。示例：/wallpaper 换成海边那张
argument-hint: [壁纸需求]
---

按 wallpaper 技能（skills/wallpaper/SKILL.md）处理壁纸需求：$ARGUMENTS

用 Bash 执行 \`zcode-pro wallpaper ...\` 子命令完成操作（list / set / rotate / params / upload / delete，用法见技能）。改完报告改了哪些值。
`;

const SKILL_MD = `---
name: wallpaper
description: 控制 zcode-pro 的壁纸引擎：换壁纸、开/关定时轮换与网址刷新、设文件夹或网页壁纸、调画面（遮罩/模糊/面板/缩放）与播放（音量/倍速/帧率/暂停）参数、弹窗磨砂。当用户提到壁纸、换壁纸、背景图、轮换、刷新、视频壁纸、网页壁纸这类需求时使用。
---

# zcode-pro 壁纸控制

zcode-pro（ZCode 桌面版增强工具）内置壁纸引擎：图片、视频、网页铺在 ZCode 界面后方，带定时轮换、切换转场、暂停条件和画面调参。控制入口是 \`zcode-pro wallpaper\` 子命令，经 Bash 执行，写入后约 5 秒内自动生效。

## 子命令

| 命令 | 用途 |
|---|---|
| \`zcode-pro wallpaper list\` | 看当前配置和图库文件 |
| \`zcode-pro wallpaper set none\\|library <文件>\\|folder <目录>\\|url <地址>\\|web <地址>\` | 切换壁纸来源 |
| \`zcode-pro wallpaper rotate <分钟> [--random\\|--sequential]\` | 文件夹轮换/网址刷新间隔（0 = 不轮换/不刷新） |
| \`zcode-pro wallpaper params <键=值>...\` | 调画面（遮罩/模糊/面板/缩放/插件卡片遮罩）、转场、播放（音量/倍速/帧率）、暂停条件、弹窗磨砂 |
| \`zcode-pro wallpaper upload [--select] <文件路径>...\` | 把本机图片/视频复制进图库（--select 顺手设为当前壁纸） |
| \`zcode-pro wallpaper delete <图库文件名>\` | 从图库删文件 |

\`zcode-pro wallpaper -h\` 查看 params 全部键与取值。上传限制：图片 ${BG_MAX_BYTES / 1048576}MB（${[...BG_EXT].map((e) => e.slice(1)).join('/')}），视频 ${VIDEO_MAX_BYTES / 1048576}MB（${[...VIDEO_EXT].map((e) => e.slice(1)).join('/')}），图库共 ${BG_MAX_COUNT} 个以内。

## 前置检查

- \`zcode-pro\` 不在 PATH 时，提示用户先跑一次 \`zcode-pro setup\`（或用绝对路径调用），然后停下。
- \`~/.zcode/zcodepro.json\`（Windows 即 \`%USERPROFILE%\\\\.zcode\\\\zcodepro.json\`）不存在时，说明这台机器没装 zcode-pro，告知用户先安装并用它启动 ZCode，然后停下。

## 配置字段（手动读改时参考；正常操作用上面的子命令）

配置 JSON 的 \`theme.bg\` 节（手动改时保留文件里其余所有内容）：

| 字段 | 含义 | 取值 |
|---|---|---|
| mode | 壁纸来源 | none / library / folder / url / web |
| file | 图库模式的当前文件名 | 图库里的文件名 |
| folder | 文件夹模式的目录 | 绝对路径 |
| folderRandom | 轮换顺序 | true 随机 / false 按列表 |
| intervalMin | 文件夹轮换/网址刷新间隔（分钟） | 0-1440，0 = 不轮换/不刷新 |
| url | url/web 模式的地址 | http(s):// 开头 |
| maskOpacity / blurPx / panelOpacity | 遮罩 0-0.99（越高画面越向主题背景色淡化）/ 模糊 0-24 / 面板 0-1 | 数值 |
| fit / transition / fpsCap | 缩放 cover/contain/fill/tile / 转场 cut/fade / 帧率 0/15/30/60/90/120 | 枚举 |
| videoVolume / playbackRate | 音量 0-1 / 倍速 0.5-2 | 数值 |
| pauseOnHidden / pauseOnBlur / pauseOnBattery | 最小化/失焦/电池暂停 | true/false |
| dialogFrost | 设置弹窗磨砂透出壁纸（false = 恢复不透明底） | true/false |
| cardVeil | 插件卡片遮罩：插件卡片透出壁纸时垫在卡片底下的主题色遮罩 | 0-1，默认 0.2 |
| regions.left / center / right | 分区背景，每区可独立缩放/遮罩（null = 跟随全局；仅静态图，mode 取 library/folder/url，文件夹轮换复用全局间隔与顺序） | {mode,file,folder,url,fit,maskOpacity} |
`;

export function installWallpaperDocs(dataRoot) {
  const cmdDir = join(dataRoot, 'commands');
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(join(cmdDir, 'wallpaper.md'), COMMAND_MD, 'utf8');
  const skillDir = join(dataRoot, 'skills', 'wallpaper');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), SKILL_MD, 'utf8');
}

export function removeWallpaperDocs(dataRoot) {
  try { rmSync(join(dataRoot, 'commands', 'wallpaper.md'), { force: true }); } catch { /* ignore */ }
  try { rmSync(join(dataRoot, 'skills', 'wallpaper'), { recursive: true, force: true }); } catch { /* ignore */ }
}
