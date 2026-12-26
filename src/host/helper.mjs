// 本地辅助服务：注入到页面里的增强脚本通过 http://127.0.0.1:<port> 调用这里，
// 完成文件系统操作（页面沙箱内做不了的事）与配置持久化。
// 仅绑定 127.0.0.1，并通过每次启动随机生成的 token 鉴权。

import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, copyFileSync, cpSync, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises'; // 注意：fs 的 mkdtemp 是回调版，await 它会把 undefined 当回调
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir, tmpdir, userInfo } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readSettings, remapSettingsPathsAtomic, isProjectOpenInTabs } from './settings.mjs';
import { sanitizeAutoContinueConfig, migrateAutoContinueConfig, DEFAULT_START_SEC, DEFAULT_FACTOR } from './auto-continue-config.mjs';
import { taskIndexPath, probeTaskIndexWritable, remapTaskIndexPaths, taskIndexDriverAvailable, listOverriddenTitles, listTaskWorkspaceMap, listTaskStatuses, listSessionsActivity, listSessionsTrace, listSessionModelUsage, listSessionTurnUsage, listSubagentChildrenActivity, listSessionAncestors, listWorkspaceSubagentActivity, listProjectsUnread, listWorkspaceTaskIds, setTaskTitleIfNotOverridden, setCustomSessionTitle, isTaskTitleOverridden, reconcileCustomTitles, getTaskProviderModel, listVirtualProjects, countTasks, readRecentQa } from './taskIndex.mjs';
import { pickFolderSystem } from './pickFolder.mjs';
import { reorderTasks } from './taskOrder.mjs';
import { webdavRequest, webdavPutWithMkcol, webdavHttpText, parseWebdavListing, findCurl } from './webdav.mjs';
import { resolveZcodeExecutable, resolveDataRootDir } from './paths.mjs';
import { skillStats, DEFAULT_METADATA_BUDGET } from './skill-stats.mjs';
import { listImportSessions, runImport } from './session-import/index.mjs';
import { ProviderProxyManager } from './provider-proxy.mjs';
import { normalizeChains, chainForProvider, resolveCustomProxies, chainNeedsInject, chainEntryType } from './proxy-chain.mjs';
import { rewriteRequest } from './prompt-inject.mjs';
import { PIERCE_DEFAULTS, TIER_PROMPT, mergePiercePatch, normalizePierceConfig } from './pierce/config.mjs';
import { createPierceEngine, loadPromptDraft } from './pierce/engine.mjs';
import { CATEGORY_TOPIC, VOCAB } from './pierce/lexicon.mjs';
import { REMINDER_TEXT } from './pierce/reminder.mjs';
import { loadFrameText } from './pierce/frames.mjs';
import { classifyUpstreamFailure } from './pierce/shield.mjs';
import { fetchProviderModels } from './provider-models.mjs';
import { applyToolNameMaps, toolNameCheckSummary } from './tool-name-check.mjs';
import { defaultTranslateFile, readTranslateConfig, writeTranslateConfig, validateTranslateConfig, translateServicesStatus, translateMt, translateJson, streamTranslateText, isWordText, targetLangFor, renderTranslatePrompt, TRANSLATE_MAX_TEXT, isValidThinking, applyThinking, readTranslateHistory, appendTranslateHistory } from './translate-lib.mjs';
import { defaultQuickPromptFile, readQuickPromptConfig, writeQuickPromptConfig, validateQuickPromptConfig } from './quick-prompt-lib.mjs';
import { installMethodFromPath, npmPrefixFromPath, pypiLayoutFromPath, isUserSiteInstall, isNewerVersion, isVersionString, normalizeVersion, normalizeTagVersion, parseAurVersion, parsePipLatestVersion, parseNpmVersion, parsePacmanVersion, parsePyProbeOutput, PY_PROBE_MARK, quoteCmdArg, redactHomePath } from './self-update.mjs';
import { defaultPetConfig, mergePetConfig } from './pet-config.mjs';
import { BUILTIN_PET_ID } from './pet-pack.mjs';
import { createPetHost } from './pet-host.mjs';
import { writePetHookDescriptor, petHookDescriptorPath, petHookScriptPath, registerPetHooks } from './pet-hooks.mjs';

// 会话导入（/import/list、/import/run）：把外部 CLI 的历史会话写成 ZCode 任务。

// 版本号以 package.json 为准：升版只改版本文件，这里不再单独维护一份
//（此前固定写 1.7.0，之后一直没跟着升，设置弹窗显示的就是旧版）
const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch { return '0.0.0'; }
})();

// 全局提示词固定在用户主目录：官方加载器按 HOME/USERPROFILE 拼 .zcode/AGENTS.md，
// 不读 ZCODE_DATA_BASE_DIR（数据根迁走时全局指令仍在原位）。
function defaultAgentsFile() {
  return join(homedir(), '.zcode', 'AGENTS.md');
}

// zcode-vision 插件的配置（与 /vision-* 命令共用同一文件）
function defaultVisionFile() {
  return join(homedir(), '.zcode', 'zcode-vision.json');
}

// 自动继续（回合失败/截断自动继续）的配置：设置页“自动继续”标签读写此文件。
// 位置用 startHelper 收到的数据根（认 ZCODE_DATA_BASE_DIR，和 zcodepro.json、v2/setting.json
// 同一个来源）：数据根迁走时配置跟着走，测试也能用假家目录隔离——用 homedir() 的话测试会写到
// 真实 ~/.zcode。startHelper 之前（或没经过它的导入）按同一个规则现算
let acDataRoot = '';
function acRoot() {
  return acDataRoot || resolveDataRootDir();
}
function defaultAutoContinueFile() {
  return join(acRoot(), 'auto-continue.json');
}
// 自动继续的运行时状态（按会话的连续失败次数）：与配置分开放，
// 配置是人手动改的，状态是程序写的
function defaultAutoContinueStateFile() {
  return join(acRoot(), 'auto-continue-state.json');
}
// 自动继续的记录（最近 200 条，含跳过原因）：排查“为什么它没动”用
function defaultAutoContinueLogFile() {
  return join(acRoot(), 'auto-continue-log.json');
}
// ZCode 回合停止钩子（hooks/stop-hook.mjs）的判定记录：钩子每次续写（或出异常）追加一行，
// 每行一条 JSON。和上面的记录分开放——钩子是另一个进程，往同一个 JSON 数组文件里追加会互相覆盖。
// /ac-log 读取时按时间和其它记录合在一起，条目上带 source: 'hook'。
// 这个文件只有钩子写（追加，行数多了由钩子自己裁），宿主只读
function defaultAutoContinueHookLogFile() {
  return join(acRoot(), 'auto-continue-hook.log');
}
// 把钩子的判定记录读成和其它记录同一个形状。只取最后 200 行，不改文件
function readHookDecisions(file) {
  let lines;
  try { lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()); } catch { return []; }
  if (lines.length > 200) lines = lines.slice(-200);
  const out = [];
  for (const line of lines) {
    try {
      const e = JSON.parse(line);
      if (!e || typeof e !== 'object') continue;
      out.push({
        at: typeof e.at === 'string' ? e.at.slice(0, 32) : '',
        sessionId: typeof e.sessionId === 'string' ? e.sessionId.slice(0, 80) : '',
        kind: typeof e.kind === 'string' ? e.kind.slice(0, 24) : 'hook',
        path: 'hook',
        result: typeof e.result === 'string' ? e.result.slice(0, 200) : '',
        source: 'hook',
      });
    } catch { /* 写到一半的行：跳过 */ }
  }
  return out;
}

// 回合停止钩子（hooks/stop-hook.mjs）最近一次为每个会话运行的时间。钩子每跑一次，会在诊断日志
// stop-hook.log 里记一行“收到什么”，行尾带会话号（会话=<id>）。读成两张表：
//   seen：会话号 -> 这个会话最近一次钩子运行的时间（毫秒）
//   times：不带会话号的那行的时间（钩子脚本升级之前写的老格式），调用方按时间对
function readStopHookSeen(file) {
  const seen = new Map();
  const times = [];
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return { seen, times }; }
  for (const line of text.split('\n')) {
    const m = /^(\S+) (stdin 长度=.*)$/.exec(line);
    if (!m) continue;
    const t = Date.parse(m[1]);
    if (!Number.isFinite(t)) continue;
    // 那一行中间“回复结尾=”是一段 JSON 字符串，里面也可能出现“会话=”：前面的 .* 是贪婪的，
    // 取到的是行尾最后一处。会话号取不到（老格式的那行，或者 ZCode 没给会话号）就归到按时间对的那组
    const sid = /.*\s会话=(\S*)$/.exec(m[2]);
    if (sid && sid[1]) seen.set(sid[1], Math.max(t, seen.get(sid[1]) || 0));
    else times.push(t);
  }
  return { seen, times };
}

// rtk 插件的状态目录（钩子按 ${RTK_DIR:-~/.zcode-rtk} 解析，这里保持一致）
function defaultRtkDir() {
  return process.env.RTK_DIR || join(homedir(), '.zcode-rtk');
}

// 主题功能的壁纸图库：用户上传的图片/视频都存这里，helper 以 /bg/file/<name> 提供，
// 注入层直接引用该 URL（媒体元素/CSS url() 带不了鉴权请求头，URL 带 ?t= token，见下）
const BG_DIR_NAME = 'backgrounds';
export function backgroundsDir(dataRoot) {
  return join(dataRoot, BG_DIR_NAME);
}
// 壁纸上传约束：图片只收常见位图格式（单张 ≤10MB），视频收 mp4/webm/mov（单个
// ≤200MB）；图库合计 ≤50 个（防塞爆磁盘与同步）
export const BG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
export const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov']);
export const MEDIA_EXT = new Set([...BG_EXT, ...VIDEO_EXT]);
export const BG_MAX_BYTES = 10 * 1024 * 1024;
export const VIDEO_MAX_BYTES = 200 * 1024 * 1024;
export const BG_MAX_COUNT = 50;
const BG_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };
// 文件名安全化：去路径分隔符与控制字符，空白折叠，保留扩展名；非法返回 null
export function sanitizeBgName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/[\r\n\t\/\\:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (!name || name.startsWith('.') || name.length > 120) return null;
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
  if (!MEDIA_EXT.has(ext)) return null;
  // Windows 设备名（CON/NUL/COM1…）作文件名会落到设备而非磁盘
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) return null;
  return name;
}
// 文件头魔数校验（防把可执行文件改扩展名上传）：图片按扩展名匹配常见位图头，
// 视频 mp4/mov 是 ftyp 盒、webm 是 EBML。/bg 上传与 wallpaper CLI 共用这一份
export function bgMagicOk(name, head) {
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
  if (VIDEO_EXT.has(ext)) {
    return ext === '.webm'
      ? head.slice(0, 4).toString('hex') === '1a45dfa3'
      : head.slice(4, 8).toString('ascii') === 'ftyp';
  }
  return ({
    '.png': head.slice(0, 8).toString('hex') === '89504e470d0a1a0a',
    '.jpg': head[0] === 0xff && head[1] === 0xd8,
    '.jpeg': head[0] === 0xff && head[1] === 0xd8,
    '.gif': head.slice(0, 3).toString('ascii') === 'GIF',
    '.webp': head.slice(0, 4).toString('ascii') === 'RIFF' && head.slice(8, 12).toString('ascii') === 'WEBP',
    '.bmp': head[0] === 0x42 && head[1] === 0x4d,
    '.avif': head.slice(4, 8).toString('ascii') === 'ftyp',
  })[ext] === true;
}

// 删原片时同步清掉该视频的转码缓存（key 公式与 /bg/transcode 相同）：不清的话
// 删了原片，抽帧版会永久残留在 cache/transcode。/bg/delete 与 wallpaper CLI 共用
export function cleanupBgTranscode(dataRoot, file) {
  try {
    const st = statSync(file);
    for (const fps of TRANSCODE_FPS) {
      const k = createHash('sha1').update(`${file}#${fps}#${st.mtimeMs}#${st.size}`).digest('hex').slice(0, 16);
      const out = join(transcodeDir(dataRoot), k + '.mp4');
      if (existsSync(out)) unlinkOrDefer(out);
    }
  } catch { /* 缓存清理失败不影响删原片 */ }
}

// Windows 下 ffmpeg 转码/杀软会短暂占用文件，直接 unlink/rename 抛 EPERM/EBUSY：
// 抢不到就改名挂起（.deleted-<ts>），后续清理，不让一次失败卡住用户操作
export function unlinkOrDefer(file) {
  try {
    unlinkSync(file);
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES')) {
      try { renameSync(file, `${file}.deleted-${Date.now().toString(36)}`); } catch { /* 仍被占：下轮再试 */ }
    }
  }
}
export function renameOrReplace(tmp, dst) {
  try {
    renameSync(tmp, dst);
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES')) {
      // 目标被占用：把旧文件改名挂起后再改名落位
      try { renameSync(dst, `${dst}.deleted-${Date.now().toString(36)}`); renameSync(tmp, dst); } catch { throw e; }
    } else {
      throw e;
    }
  }
}
// 惰性清掉上轮挂起的 .deleted-*（超过 1 天才清，避开仍被占用的）
export function sweepDeferredBg(dir) {
  try {
    for (const n of readdirSync(dir)) {
      // .deleted-* 是延迟删除的残留；结尾 .tmp 是上传中断留下的半截文件（正常
      // 流程会即时改名或删掉）。都只清超过 24 小时的，避免误伤进行中的操作；
      // 媒体文件扩展名有白名单，正常文件不会以 .tmp 结尾
      if (!n.includes('.deleted-') && !n.endsWith('.tmp')) continue;
      const f = join(dir, n);
      try {
        if (Date.now() - statSync(f).mtimeMs > 24 * 3600 * 1000) unlinkSync(f);
      } catch { /* 仍被占用 */ }
    }
  } catch { /* 目录不存在 */ }
}

export function listBgFiles(dataRoot) {
  const dir = backgroundsDir(dataRoot);
  try {
    return readdirSync(dir)
      .map((name) => { try { const st = statSync(join(dir, name)); return { name, size: st.size, mtime: st.mtimeMs }; } catch { return null; } })
      .filter((f) => f && MEDIA_EXT.has(f.name.slice(f.name.lastIndexOf('.')).toLowerCase()))
      .filter((f) => sanitizeBgName(f.name) === f.name) // 与取文件的二次清洗对齐：名字对不上的不列（列了会误命中清洗后同名文件）
      .sort((a, b) => b.mtime - a.mtime);
  } catch { return []; } // 目录不存在 = 空图库
}

// ?dir= 只认用户配置过的目录（全局文件夹 + 各分区目录）——仅凭 URL 上的 token
// 还不够，别让持 token 的调用列出/读取任意目录的文件。取文件与列目录两条路由共用这一个判定
function bgFolderDirAllowed(bgCfg, qDir) {
  if (!qDir || qDir.length > 4096 || !isAbsolute(qDir)) return false;
  const allowed = [bgCfg.folder,
    bgCfg.regions?.left?.folder, bgCfg.regions?.center?.folder, bgCfg.regions?.right?.folder].filter(Boolean);
  return allowed.includes(qDir);
}

// 视频壁纸帧率上限：ffmpeg 一次性转码出抽帧版存缓存目录，注入层先播原片、
// 转码完成再换。没有 ffmpeg 时接口直接报缺依赖，注入层保持原片播放
export const TRANSCODE_FPS = new Set([15, 30, 60, 90, 120]);
let ffmpegOk = null; // 三态：null 未探测 / true / false
function hasFfmpeg() {
  if (ffmpegOk === null) {
    try { ffmpegOk = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0; }
    catch { ffmpegOk = false; }
  }
  return ffmpegOk;
}
export function transcodeDir(dataRoot) {
  return join(dataRoot, 'cache', 'transcode');
}
const transcodeJobs = new Set(); // 正在转码的 key，防同一文件重复起 ffmpeg
const transcodeChildren = new Set(); // 在跑的 ffmpeg 子进程：退出/交接时统一收掉，防孤儿进程
const TRANSCODE_MAX_CONCURRENCY = 2; // 同时最多 2 个 ffmpeg，防批量请求打满 CPU/磁盘
// URL 路径段解码：非法 % 序列回 null（调用方回 400），不让 URIError 落成 500
let folderCfgCache = { at: 0, dir: '' };
function decodeName(raw) {
  try { return decodeURIComponent(raw); } catch { return null; }
}

// 主题配置（设置 → 外观 → 主题/壁纸）：skin 为皮肤 id（default = 不覆盖，
// custom = 用 custom 锚点色现算色阶）；bg.mode 选壁纸来源——none 无壁纸 /
// library 本地图库（file 为当前文件，单选一张，轮换归文件夹）/ folder 文件夹
// （定时轮换，folderRandom 随机或顺序）/ url 图片网址（intervalMin 定时刷新）/
// web 网页（url 为页面地址，iframe 铺在界面后方）；
// maskOpacity 遮罩不透明度 0-0.99（越高画面越向主题背景色淡化，文字对比越
// 清晰，默认 0.82）、blurPx 画面模糊 0-24px（默认 0）、panelOpacity 面板
// 不透明度 0-1（侧栏/面板/标签栏，越低透出画面越多，默认 0.3）；
// transition 换壁纸转场（cut 直接切换 / fade 淡入淡出）、fpsCap 视频帧率上限
// （0 原始，其余 15/30/60/90/120，需 ffmpeg 抽帧转码）、videoVolume 音量 0-1（默认 0
// 静音）、playbackRate 倍速 0.5-2（默认 1）；pauseOnHidden/pauseOnBlur/
// pauseOnBattery 三个暂停条件（默认开/关/关）
const THEME_SKINS = new Set(['default', 'dracula', 'nord', 'tokyonight', 'catppuccin', 'gruvbox', 'onedark', 'solarized', 'rosepine', 'everforest', 'nightowl', 'kanagawa', 'custom']);
export const BG_MODES = new Set(['none', 'library', 'folder', 'url', 'web']);
export const BG_FITS = new Set(['cover', 'contain', 'fill', 'tile']);
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const CUSTOM_KEYS = ['bg', 'card', 'fg', 'muted', 'accent'];
function mergeCustomSkin(saved) {
  const out = {};
  for (const mode of ['light', 'dark']) {
    const src = saved && typeof saved === 'object' && saved[mode] && typeof saved[mode] === 'object' ? saved[mode] : {};
    out[mode] = {};
    for (const k of CUSTOM_KEYS) out[mode][k] = HEX_COLOR.test(src[k]) ? src[k].toLowerCase() : null;
  }
  return out;
}
function str(v, max) {
  return typeof v === 'string' && v.length <= max ? v : null;
}
// 分区背景来源（bg.regions.left/center/right）：null = 跟随全局；
// folder 轮换复用全局的 intervalMin 与 folderRandom
function mergeBgRegion(src) {
  if (!src || typeof src !== 'object') return null;
  const mode = src.mode === 'library' || src.mode === 'folder' || src.mode === 'url' ? src.mode : null;
  if (!mode) return null;
  return {
    mode,
    file: mode === 'library' ? (str(src.file, 200) || '') : '',
    folder: mode === 'folder' ? (str(src.folder, 4096) || '') : '',
    url: mode === 'url' ? (str(src.url, 2000) || '').trim() : '',
    // 分区独立缩放/遮罩：null = 跟随全局（只有分区行的控件会写这两项）
    fit: BG_FITS.has(src.fit) ? src.fit : null,
    maskOpacity: src.maskOpacity != null && src.maskOpacity !== '' && Number.isFinite(Number(src.maskOpacity))
      ? Math.min(0.99, Math.max(0, Number(src.maskOpacity))) : null,
  };
}
export function mergeThemeConfig(saved) {
  const t = saved && typeof saved === 'object' ? saved : {};
  const bg = t.bg && typeof t.bg === 'object' ? t.bg : {};
  const bgUrl = (str(bg.url, 2000) || '').trim();
  const cfg = {
    skin: THEME_SKINS.has(t.skin) ? t.skin : 'default',
    custom: mergeCustomSkin(t.custom),
    bg: {
      mode: BG_MODES.has(bg.mode) ? bg.mode : 'none',
      file: str(bg.file, 200) || '',
      folder: str(bg.folder, 4096) || '',
      folderRandom: bg.folderRandom !== false,
      url: /^https?:\/\//i.test(bgUrl) ? bgUrl : '', // 网页壁纸只收 http(s)（与 wallpaper CLI 校验一致）
      // Number() 容错与相邻数值字段一致：外部写入方（手改配置/壁纸控制插件）写数字字符串也能生效
      intervalMin: bg.intervalMin != null && Number.isFinite(Number(bg.intervalMin)) ? Math.min(1440, Math.max(0, Math.round(Number(bg.intervalMin)))) : 0,
      fit: BG_FITS.has(bg.fit) ? bg.fit : 'cover',
      // null/undefined/非数值都落默认（Number(null)=0 是有限数，须先排除 null）
      maskOpacity: bg.maskOpacity != null && bg.maskOpacity !== '' && Number.isFinite(Number(bg.maskOpacity))
        ? Math.min(0.99, Math.max(0, Number(bg.maskOpacity))) : 0.82,
      blurPx: bg.blurPx != null && Number.isFinite(Number(bg.blurPx)) ? Math.min(24, Math.max(0, Math.round(bg.blurPx))) : 0,
      panelOpacity: bg.panelOpacity != null && bg.panelOpacity !== '' && Number.isFinite(Number(bg.panelOpacity)) ? Math.min(1, Math.max(0, Number(bg.panelOpacity))) : 0.3,
      transition: bg.transition === 'fade' ? 'fade' : 'cut',
      fpsCap: TRANSCODE_FPS.has(Number(bg.fpsCap)) ? Number(bg.fpsCap) : 0,
      dialogFrost: bg.dialogFrost !== false,
      // 插件卡片遮罩：注入插件沙箱页的主题色遮罩透明度（0=壁纸原样透出，1=实底）；
      // 默认 20%，卡片略实的初始观感，用户可在壁纸设置里调
      cardVeil: bg.cardVeil != null && bg.cardVeil !== '' && Number.isFinite(Number(bg.cardVeil))
        ? Math.min(1, Math.max(0, Number(bg.cardVeil))) : 0.2,
      videoVolume: bg.videoVolume != null && Number.isFinite(Number(bg.videoVolume))
        ? Math.min(1, Math.max(0, Number(bg.videoVolume))) : 0,
      playbackRate: bg.playbackRate != null && Number.isFinite(Number(bg.playbackRate))
        ? Math.min(2, Math.max(0.5, Number(bg.playbackRate))) : 1,
      pauseOnHidden: bg.pauseOnHidden !== false,
      pauseOnBlur: bg.pauseOnBlur === true,
      pauseOnBattery: bg.pauseOnBattery === true,
      regions: {
        left: mergeBgRegion(bg.regions && bg.regions.left),
        center: mergeBgRegion(bg.regions && bg.regions.center),
        right: mergeBgRegion(bg.regions && bg.regions.right),
      },
    },
  };
  return cfg;
}

// wallpaper CLI 的参数键分类：与上面 mergeThemeConfig 里可调的 bg 参数一一对应
//（mode/file/folder/url/regions 是来源字段归 set 命令、intervalMin/folderRandom 归
// rotate 命令，都不在此表），mergeThemeConfig 加可调字段时这张表同步加。
// 值 'number'/'boolean' = 类型检查，Set = 枚举成员集；取值范围仍归
// mergeThemeConfig（clamp + 默认值）
export const BG_PARAM_KEYS = {
  maskOpacity: 'number', blurPx: 'number', panelOpacity: 'number', videoVolume: 'number', playbackRate: 'number',
  pauseOnHidden: 'boolean', pauseOnBlur: 'boolean', pauseOnBattery: 'boolean', dialogFrost: 'boolean',
  cardVeil: 'number',
  fit: BG_FITS, transition: new Set(['cut', 'fade']), fpsCap: new Set([0, ...TRANSCODE_FPS]),
};

// headroom 插件的配置文件（与 /hr-* 命令、钩子共用，headroom-lib.sh 按 HOME 定位）
function defaultHeadroomFile() {
  return join(homedir(), '.zcode', 'headroom.json');
}

// 本插件市场（zcode-plugins 仓库）在 ZCode CLI 数据目录里的落点。
// 市场未添加时（新机器）从这里自动补装，免得“安装”按钮因市场缺失永远失败。
const ZCODE_PLUGINS_MARKETPLACE = 'duanluan-zcode-plugins';
const ZCODE_PLUGINS_MARKETPLACE_SOURCE = 'duanluan/zcode-plugins';

function cliPluginsDir() {
  // 官方 CLI 数据目录跟 ZCODE_DATA_BASE_DIR 迁移（rollout/v2 同款），别固定 HOME
  return join(resolveDataRootDir(), 'cli', 'plugins');
}

// 提示词注入的默认正文：只给一个标题行，用户在这行下面接着写规则。
// 标题跟官方 system 里其它段（# Identity、# Harness）同一种写法，也说明它是全局的、
// 每轮都带，不是某个项目的规则。
// 定义在 defaultConfig 之前：defaultConfig 会引用它，放后面会踩 const 的暂时性死区。
const DEFAULT_INJECT_TEXT = '# Global System Prompt\n';

export function defaultConfig() {
  return {
    version: VERSION,
    features: {
      projectMenu: true,        // 项目菜单增强：自定义别名 + 切换文件夹 + 打开文件夹 + 复制路径（含侧栏别名渲染）
      taskOrder: true,          // 侧边栏会话拖动排序持久化
      fileActions: true,        // 文件菜单：默认应用打开 / 打开所在目录
      autoUpdatePlugins: true,   // 启动时自动更新已装的 zcode-plugins 插件（含安装市场里新增的）
      autoUpdateSelf: true,      // 启动时自动更新 ZCode Pro 自身（识别 npm / PyPI / AUR / 脚本安装）
      sessionSwitch: true,     // 会话快捷切换（alt+z 上次会话；按住 alt x/c 弹窗导航，类 alt+tab）
      titleLock: true,        // 会话名锁定：手动重命名过的会话不被运行时推送的自动标题覆盖（侧栏钉回索引库中的名字）
      wsRunningSpin: true,     // 折叠项目运行提示：折叠后其中仍有会话运行时项目图标旋转
      subagentIcon: true,      // 子代理运行提示：任务行空闲图标位与折叠项目图标显示机器人（subagent-icon.js）
      idleReclaim: true,       // 空闲项目内存回收：长时间无活动的项目释放其会话进程（时长 idleReclaimMinutes）
      toolbarIcons: true,      // 侧栏菜单并入顶栏：新建任务/搜索/自动化/插件市场收成顶栏图标按钮（原菜单隐藏，点击转发）
      pinnedCollapse: true,    // 已置顶分区可折叠：标题可点折叠/展开任务列表（状态记 localStorage）
      tableCopy: true,        // 表格工具条"复制表格"按钮：富文本剪贴板，粘贴即表格（table-copy.js）
      tableImage: true,       // 表格工具条"复制图片"按钮：按所选样式画成 PNG 写入剪贴板（table-image.js）
      sessionLink: true,      // 会话 ID 显示为任务名链接：聊天里的 sess_/session_ 显示为任务名，点击切换（session-link.js）
      composerProvider: true, // 输入框模型名前显示供应商名（composer-provider.js）
      composerEditModel: true, // 编辑上一条消息时保持输入框当前模型（composer-edit-model.js）
      modelListFetch: true,   // 获取供应商模型：官方添加/编辑模型弹窗里按供应商查询模型列表（provider-models.js）
      quickPrompt: true,      // 快捷提示词：输入框敲触发符（默认 %）弹出预设提示词列表，选中插入（quick-prompt.js）
    },
    // 空闲项目内存回收的判定时长（分钟，1–1440）：项目无运行中会话、无后台命令
    // 且非当前选中，持续满该时长后释放其会话进程
    idleReclaimMinutes: 10,
    // 旧版的默认 30 会随任意一次保存写进文件：用这个标记区分“旧默认落盘”和
    // 用户显式设置的 30。首次读到没有标记的 30 时迁移到新默认 10
    idleReclaimMinutesMigrated: true,
    // 启动一次性回收的延后分钟（0–1440）：应用启动会为每个恢复的项目预热进程，
    // 到点把当时符合条件的项目一次收掉；0 = 启动后尽快回收一次
    idleReclaimStartupMinutes: 5,
    // 子代理活动判定时长（分钟，1–1440）：超过该时长没有子代理活动视为结束，
    // 不再查询官方结束记录、不亮机器人图标（subagent-icon.js）
    subagentFreshMinutes: 60,
    // 样式调整（设置弹窗“样式调整”标签页）。null = 不覆盖，跟随应用默认。
    styles: {
      thinkingRowGap: null,   // 思考段落间距：“已工作/工作中”过程视图内各行的垂直间距（应用默认 20px）
      answerRowGap: null,     // 回答段落间距：回答正文与回合之间的垂直间距（应用默认 20px）
      listSpacing: null,      // 列表上下留白（应用默认 12px）
      listItemSpacing: null,  // 列表项之间的间距（应用默认 6px）
      quoteCodeSpacing: null, // 引用/代码块上下留白（应用默认 16px，my-4）
      lineHeight: null,       // 回答行高，倍数（应用默认 1.75）
      thinkingLineHeight: null, // 思考行高，倍数（应用默认 1.5）
      codeLineHeight: null,    // 代码块行高，倍数（应用默认 12px 字号 × 20px 行盒，约 1.65）
      tableSpacing: null,      // 表格上下边距（未设置时跟随段落间距）
      tableCellPaddingV: null, // 单元格上下边距（应用默认 3px）
      tableCellPaddingH: null, // 单元格左右边距（应用默认 3px）
      userLineHeight: null,   // 提问行高，倍数（应用默认 1.5）
      contentWidth: null,     // 内容宽度：{ value, unit }，unit 为 'px'（320–3840）或 '%'（20–100）
      sidebarProjectSpacing: null, // 侧栏项目间距：视觉总量（行内留白+边距，应用默认 20px）
      sidebarTaskSpacing: null,    // 侧栏任务间距：行内留白+行间边距的视觉总量（应用默认 10px）
      uiFont: null,           // 界面字体：除终端外所有界面文字的字体栈（终端字体走官方设置）
      userFont: null,         // 提问字体：会话中提问内容的字体栈
      assistantFont: null,    // 回答字体：会话中回答正文的字体栈（代码块仍用等宽字体）
    },
    // 项目路径（规范化，无尾分隔符）→ 自定义别名。只影响界面渲染，不改动任何真实数据。
    aliases: {},
    // headroom 启用开关的记忆（供应商 id → { proxy, direct }）：关闭时把走 headroom 的
    // 供应商地址切回直连并记录下来，再次开启时按记录把地址切回代理
    headroomRoutes: {},
    // 自动重命名（原“任务名提示词”）：新会话开始作答后按可配置的供应商与
    // 提示词生成标题，并按“手动重命名”写入任务索引。默认关闭。provider：
    // 'session' = 跟随当前会话（调用时从任务索引解析该会话的供应商，默认）、
    // '' = 不跟随（自填 baseUrl/apiKey/format）、其余 = 供应商 id（保存时同步
    // 解析一份 baseUrl/apiKey/format 副本，供应商日后被删仍可直连）；
    // model 默认 glm-5.3-flash（起名用快模型即可），跟随会话时可留空
    //（用会话当前模型）；prompt 留空 = 内置默认提示词。
    // 手动“自动重命名”（任务行悬浮按钮 / 右键菜单入口，取会话最近 recentQa
    // 轮问答起名、已重命名也覆盖）不受 enabled 限制，入口各有开关：
    // hoverBtn 任务行按钮、menuEntry 右键菜单项
    titleGen: {
      enabled: false,
      customWritten: {},
      provider: 'session',
      model: 'glm-5.3-flash',
      prompt: '',
      baseUrl: '',
      apiKey: '',
      format: '',
      // 思考档位：off/低/中/高… 具体可选值取决于所选模型（见 listTitleGenProviders
      // 的 modelReasoning）；保存前由前端按模型档位自适应
      thinking: 'off',
      recentQa: 3,
      hoverBtn: true,
      menuEntry: true,
    },
    // 提示词增强（输入框语音输入左侧的“增强提示词”按钮）：button = 显示按钮；
    // provider/model/thinking 与智能起名同一套取值（'session' = 跟随当前会话，默认，
    // model 留空即用会话当前模型）；prompt 留空 = 内置默认提示词（中文界面用中文
    // 那份，其余界面语言用英文那份）
    promptEnhance: {
      button: true,
      provider: 'session',
      model: '',
      thinking: 'off',
      prompt: '',
    },
    // HTTP 代理（http(s)://host:port）：helper 发起的网络访问走它——插件市场更新/安装
    // （zcode CLI → git）、headroom/rtk 的安装与升级（pip/GitHub）。空 = 不用代理。
    proxy: '',
    // 代理生效范围（按用途开关）：plugins = 插件市场更新/安装/卸载；deps = 插件依赖
    // 软件（headroom 与 rtk）的安装、检查更新与升级；sync = WebDAV 同步；petMarket =
    // 桌面宠物市场（codex-pets.net 的搜索、海报与下载）。同步默认关闭——坚果云等
    // 国内网盘通常直连即可，代理停了同步会跟着失败
    proxyScopes: { plugins: true, deps: true, sync: false, petMarket: true },
    // 供应商代理（设置页“代理 → 供应商代理”二级）：供应商 id →
    // { enabled, port, upstream, nodes }。enabled=true 时该供应商的模型请求走本机
    // 转发进程（127.0.0.1），再按 nodes 里的自定义代理逐级发出。
    // nodes 是有序的代理链，目前只支持一个 { type:'custom', proxy } 生效；
    // 更多节点先存着、界面标“暂不生效”（多级 CONNECT 在下一阶段做）。
    // 不动 ZCode 自身的全局代理，也不走 headroom 路由——只改 baseUrl 指向转发地址。
    providerProxies: {},
    // 代理链（设置页“代理 → 代理链”）：独立实体，可关联多个供应商。
    // { id, name, providers: [供应商 id], nodes: [{type:'headroom'|'inject'|'custom', ...}],
    //   port, enabled }。nodes 顺序即执行顺序：headroom 在前就先压缩再注入，
    // 反之则注入先于压缩。一条链共用一套节点配置（想差异化就建两条链）。
    proxyChains: [],
    // 代理链总开关（设置页“代理 → 代理链”顶部）：关=链配置保留但不生效，
    // 对齐不接管任何供应商地址（已有接管会被撤销）；开=勾在链上的供应商
    // 地址由链接管。默认关：升级装上代理链的用户地址不被自动动，想用再打开
    proxyChainEnabled: false,
    // OpenCode Go 兼容（设置页“代理 → 代理链”，默认开）：经链转发到 OpenCode Go 端点
    // 的请求由转发器补上会话请求头。关掉后这类供应商经链会被端点拒绝，只能直连
    opencodeGoCompat: true,
    // 共享代理：在供应商代理页顶部定义一次、供下面各供应商选用的代理地址。
    // 引用存储的是 id（nodes 里的 proxyId），改这里的地址会连带影响所有引用方。
    sharedProxies: [],
    // 提示词注入（设置页“行为 → 全局提示词”下半块）：转发前把 text 追加到请求体
    // 已有的 system 内容末尾。只对在代理链里勾选、且链上有注入节点的供应商生效——
    // 勾选就是唯一开关，注入功能本身没有启停设置（以前有 enabled，已去掉）。
    // subagents=true 时子代理的请求也带（默认只给主对话）。
    // 默认正文只放一个标题行：让用户看出“这是分节的写法”，往标题下面接着写规则即可。
    promptInjection: { text: DEFAULT_INJECT_TEXT, subagents: false },
    // 破甲（Pierce）：默认关闭；开启后在代理链里提供智能选帧/三档主稿、
    // 尾强化清单、等义替换与词表转写 + 任务信封、免责清洗与短拒答净化、熔断保护与四段流式 SSE 重试。
    pierce: { ...PIERCE_DEFAULTS },
    // headroom 上游代理：headroom 插件拉起实例时带 HEADROOM_HTTP_PROXY，
    // 实例连上游（BigModel/MiMo/Command Code 等）走它。空 = 不走代理（旧行为）。
    headroomProxy: '',
    // 工具名合规检查（设置页“行为 → 运行时”底行）：服务器键名 → 短键名。
    // 有的模型服务（如 Meta）对 MCP 工具名长度限 64 字符，超长会整包 400。
    // 这里持久化贴壳后的短名：ZCode 升级/插件更新会改回长名，启动时自动重打。
    toolNameMaps: { 'android-emulator': 'ae', 'tencent-docs': 'td' },
    // 工具名自动检查开关：启动时自动把 toolNameMaps 打回服务器键名（默认开）。
    // 关掉后只保留设置页按钮的手动执行——适合想自己掌控何时改配置的人。
    toolNameAuto: true,
    // 开发模式（设置弹窗“调试”标签页）：开启后出现“重载”按钮，可在不重启
    // ZCode 的情况下加载新代码（构建 → 换新启动器进程 → 各窗口自动刷新重注入）
    devMode: false,
    // 设置同步（设置弹窗“同步”标签页，交互参考 Tampermonkey 的手动同步）：
    // 仅 WebDAV、仅在点击按钮时传输（type 字段预留多后端扩展，当前恒为 webdav）。
    // url 为 WebDAV 服务器地址；dir 为其下的上传目录（默认 zcode-pro，避免直接
    // 写进网盘根目录）；include 选择同步内容；凭据只存本机、不同步出去；
    // lastPushAt/lastPullAt 只记录本机操作时间；historyLimit 为云端历史版本保留
    // 个数（同一次上传的各组文件算一个，上传成功后自动删除更早的；0 = 不留历史，
    // 只有固定名最新版）。
    sync: {
      type: 'webdav',
      url: '',
      dir: 'zcode-pro',
      login: '',
      password: '',
      include: { zcodepro: true, model: true },
      historyLimit: 10,
      lastPushAt: null,
      lastPullAt: null,
    },
    theme: mergeThemeConfig(undefined),
    // 桌面宠物：开关、窗口、巡游、大小、选中的宠物与完成/失败气泡开关。
    // 宠物窗口位置单独存本地文件，不跟随 WebDAV 同步。
    pet: defaultPetConfig(),
    // 一次性迁移标记：记录弹窗类迁移做过没有（目前只有别名迁移的
    // aliasRenameDismissed，经 /config POST 写入），有标记的迁移不再重复，
    // 用户此后手动改回的设置不再被覆盖
    migrations: {},
  };
}

// 配置文件“存在但读不出/解析不了”标记：写路径见标记拒绝写回，防止把默认值
// 覆盖上去把用户配置（WebDAV 账号、别名、样式…）整份清掉
let configUnreadable = false;
// 写配置前的可写检查（wallpaper CLI 等外部写入方用）：loadConfig 读不出时置位、
// saveConfig 据此拒写；外部写入方读到损坏要转成明确报错，别等 saveConfig 静默拒写
export function configFileUnreadable() {
  return configUnreadable;
}
// 旧版单一的“段落间距”（rowGap）已拆成思考/回答两项：读旧配置或旧同步文档时
// 把旧值同时给到两项。新键显式出现过（哪怕是 null）就不再迁移，避免“恢复默认”
// 之后又被旧值顶回去
function migrateStyles(saved) {
  const src = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  const out = { ...defaultConfig().styles, ...src };
  const legacy = src.rowGap;
  if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy >= 0
      && !('thinkingRowGap' in src) && !('answerRowGap' in src)) {
    out.thinkingRowGap = Math.round(legacy);
    out.answerRowGap = Math.round(legacy);
    delete out.rowGap;
  }
  return out;
}

// 查询本机 18731 端口空闲（分配供应商代理转发端口用），取不到就返回空
async function providerProxyFreePort(minPort = 18731, maxPort = 18760, excludePorts = null) {
  const { createServer } = await import('node:http');
  for (let port = minPort; port <= maxPort; port++) {
    if (excludePorts && excludePorts.has(port)) continue;
    const free = await new Promise((resolve) => {
      const srv = createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(port, '127.0.0.1');
    });
    if (free) return port;
  }
  return null;
}

export function loadConfig(configFile) {
  try {
    if (!existsSync(configFile)) { configUnreadable = false; return defaultConfig(); }
    const saved = JSON.parse(readFileSyncText(configFile).replace(/^\uFEFF/, '')); // 记事本存的带 BOM 文件也能解析
    if (Array.isArray(saved)) throw new Error('顶层是数组'); // 按损坏处理
    configUnreadable = false; // 解析成功就复位：修好文件后自动恢复可写
    const minutes = Number(saved.idleReclaimMinutes);
    const startupMinutes = Number(saved.idleReclaimStartupMinutes);
    const subagentFresh = Number(saved.subagentFreshMinutes);
    // 旧版默认 30 落盘后没有标记：迁移到新默认 10。带标记的 30 是用户显式设置，保留
    const legacyIdle30 = Number(saved.idleReclaimMinutes) === 30 && saved.idleReclaimMinutesMigrated !== true;
    return {
      ...defaultConfig(),
      ...saved,
      idleReclaimMinutes: legacyIdle30 ? 10 : (Number.isFinite(minutes) && minutes >= 1 ? Math.min(1440, Math.round(minutes)) : 10),
      idleReclaimMinutesMigrated: true,
      idleReclaimStartupMinutes: Number.isFinite(startupMinutes) && startupMinutes >= 0 ? Math.min(1440, Math.round(startupMinutes)) : 5,
      subagentFreshMinutes: Number.isFinite(subagentFresh) && subagentFresh >= 1 ? Math.min(1440, Math.round(subagentFresh)) : 60,
      features: { ...defaultConfig().features, ...(saved.features || {}) },
      styles: migrateStyles(saved.styles),
      aliases: { ...((saved.aliases && typeof saved.aliases === 'object') ? saved.aliases : {}) },
      headroomRoutes: { ...((saved.headroomRoutes && typeof saved.headroomRoutes === 'object' && !Array.isArray(saved.headroomRoutes)) ? saved.headroomRoutes : {}) },
      titleGen: mergeTitleGenConfig(saved.titleGen),
      promptEnhance: mergePromptEnhanceConfig(saved.promptEnhance),
      theme: mergeThemeConfig(saved.theme),
      proxyScopes: mergeProxyScopes(saved.proxyScopes),
      providerProxies: mergeProviderProxies(saved.providerProxies),
      proxyChainEnabled: saved.proxyChainEnabled === true,
      opencodeGoCompat: saved.opencodeGoCompat !== false,
      proxyChains: normalizeChains(saved.proxyChains, mergeSharedProxies(saved.sharedProxies)),
      sharedProxies: mergeSharedProxies(saved.sharedProxies),
      promptInjection: mergePromptInjection(saved.promptInjection),
      pierce: normalizePierceConfig(saved.pierce),
      headroomProxy: typeof saved.headroomProxy === 'string' ? saved.headroomProxy.trim().slice(0, 300) : '',
      toolNameMaps: mergeToolNameMaps(saved.toolNameMaps),
      toolNameAuto: saved.toolNameAuto !== false,
      devMode: saved.devMode === true,
      // devActive 每次读取时重算（保存时会随配置一起写入文件，但读取方不用保存的值）：
      // 开发模式生效 = 配置开关或启动器带 ZCODEPRO_DEV=1，设置弹窗据此决定是否显示“调试”标签页（普通用户不可见）
      devActive: saved.devMode === true || process.env.ZCODEPRO_DEV === '1',
      sync: mergeSyncConfig(saved.sync),
      pet: mergePetConfig(saved.pet),
    };
  } catch {
    configUnreadable = existsSync(configFile);
    return defaultConfig();
  }
}

function readFileSyncText(p) {
  return readFileSync(p, 'utf8');
}

// 原子写任意 JSON 文件：先写临时文件再改名，避免崩溃留下半截 JSON
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者共用同一 .tmp 撕裂
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* 目录已存在 */ } // 数据目录缺失时先建，别让写入直接抛
  writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 }); // 配置含凭据，限制本人读写
  renameSync(tmp, file);
}

// 读改写必须同步完成（loadConfig→改→saveConfig 中间不能加 await）：
// HTTP 处理器靠单线程的同步原子性保证并发保存不互相覆盖字段
export function saveConfig(configFile, config) {
  // 配置"存在但损坏"时拒绝写回：否则 title-gen/同步/别名等写路径会把默认值
  // 整份覆盖上去（WebDAV 账号、样式、主题全丢且不可恢复）。POST /config 另有
  // 显式报错，这里兜住其余调用方；修好文件后 loadConfig 会复位标记恢复可写。
  // 保护只针对 zcodepro.json：写别的文件（/zcode-config 写 cli/config.json）
  // 直接用 writeJsonAtomic，别被这个标记误伤成静默不写。
  // 返回是否写入：调用方据此报错（同步导入不能在拒写时还报成功）
  if (configUnreadable) {
    console.error('[zcodepro] zcodepro.json is unreadable or corrupted, refusing to write it back to avoid wiping the config');
    return false;
  }
  writeJsonAtomic(configFile, config);
  return true;
}

// —— zcodepro.json 跨进程写锁 ——————————————————————————————————
// 多个进程（helper、wallpaper CLI、同步导入…）会同时读改写 zcodepro.json，
// 不互斥时各拿旧快照写回，会把对方改的整段配置（WebDAV 凭据、别名、样式）盖掉。
// 锁 = 配置文件同目录下的锁目录（mkdir 原子创建），目录里写持有者信息（pid + 随机 token）。
const CONFIG_LOCK_STALE_MS = 10_000; // 锁龄超过这个数按悬挂锁接管
const CONFIG_LOCK_WAIT_MS = 5_000;   // 等锁上限；等不到带提示继续尽力而为

// 进程还在不在（pid 被系统复用的极端情形由锁龄上限兜底）
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// 抢一次锁：mkdir 成功即持有；已有锁时仅在持有者死亡或锁龄超时才拆掉接管。
// 返回是否拿到（没拿到由调用方等待重试）
function tryAcquireConfigLock(configFile, token) {
  const lockDir = configFile + '.lock';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lockDir); // 原子创建：同时只有一个进程成功
      try {
        writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({ pid: process.pid, token }), 'utf8');
      } catch { /* 持有者信息写失败不影响锁本身，释放时按超时接管兜底 */ }
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        let alive = true;
        try {
          const holder = JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8'));
          alive = pidAlive(Number(holder.pid));
        } catch { alive = true; } // 持有者信息缺失/写坏：只按锁龄判悬挂
        stale = Date.now() - statSync(lockDir).mtimeMs > CONFIG_LOCK_STALE_MS || !alive;
      } catch { stale = true; } // 锁目录正被删/读不了：按悬挂接管
      if (!stale) return false;
      try { rmSync(lockDir, { recursive: true, force: true }); } catch { return false; }
      // 接管后回到循环重试 mkdir（可能被另一个进程抢先）
    }
  }
  return false;
}

// 释放锁：只认自己那份持有者信息，被别人接管后不能把别人的锁删掉
function releaseConfigLock(configFile, token) {
  const lockDir = configFile + '.lock';
  try {
    const holder = JSON.parse(readFileSync(join(lockDir, 'holder.json'), 'utf8'));
    if (holder.token !== token) return;
  } catch { return; } // 读不到持有者信息（已被接管后删除等）：不动目录，留超时接管
  try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

// 在跨进程锁内同步执行 fn 并返回其结果：fn 里保持同步读改写（loadConfig→改→
// saveConfig 中间不要 await）。等锁上限约 5 秒，等不到带提示继续尽力而为
//（不加锁至少还能写成，别直接失败）。调用点是 async 就 await 这个函数。
export async function withConfigLock(configFile, fn) {
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
  while (!tryAcquireConfigLock(configFile, token)) {
    if (Date.now() >= deadline) {
      console.error('[zcodepro] timed out waiting for the zcodepro.json write lock, writing without it (may race with another process)');
      return fn();
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    return fn();
  } finally {
    releaseConfigLock(configFile, token);
  }
}

// 同步等锁变体（同步调用点用，如 setHeadroomUsage）：Atomics.wait 睡眠重试，
// 语义与 withConfigLock 相同
export function withConfigLockSync(configFile, fn) {
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
  while (!tryAcquireConfigLock(configFile, token)) {
    if (Date.now() >= deadline) {
      console.error('[zcodepro] timed out waiting for the zcodepro.json write lock, writing without it (may race with another process)');
      return fn();
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  try {
    return fn();
  } finally {
    releaseConfigLock(configFile, token);
  }
}

// 一次性配置迁移已移除（原 wsRunningSpinOff）：旧实验版“折叠项目运行提示”
// 会后台周期性短暂展开项目，当时给无标记的配置强制关过一次；该功能 1.3.1
// 已重写，迁移对新装机（首启无配置文件、首存后才建）误伤为默认关闭，故删。

function json(res, status, obj) {
  if (res.writableEnded || res.headersSent) return; // 已发过响应就不再写（防双发崩进程）
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-ZCodePro-Token',
  });
  res.end(body);
}

function readBody(req, limitBytes = 1 << 20) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    let overflowed = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { overflowed = true; chunks.length = 0; return; } // 排干剩余字节，防 keep-alive 残字节错位
      chunks.push(c);
    });
    req.on('end', () => {
      if (overflowed) { rejectBody(Object.assign(new Error('请求体过大'), { statusCode: 413 })); return; }
      try { resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { rejectBody(new Error('无效的 JSON 请求体')); }
    });
    req.on('error', rejectBody);
  });
}

// 若干文件的改动签名（mtime+size 双键）：开发重载用它判断“跑着的代码”跟磁盘上
// 的是不是同一份。与 hot-swap.mjs 的 dirStamp 同款做法，读不到给空串
function filesStamp(paths) {
  try {
    return paths.map((p) => {
      const st = statSync(p);
      return `${p}:${st.mtimeMs}:${st.size}`;
    }).join('\n');
  } catch { return ''; }
}

// 软件代理（设置弹窗“代理”标签页）：helper 发起的网络访问（zcode CLI→git、pip、
// WebDAV 同步、桌面宠物市场）按用途（proxyScopes）走这里。activeProxyUrl 只存手填
// 代理；没填时按需读 Windows 系统代理（带短缓存，Clash 开关后能自动跟上）。
let activeProxyUrl = '';
let activeProxyScopes = { plugins: true, deps: true, sync: false, petMarket: true };
let systemProxyCache = { url: '', at: 0 };
// headroom 上游代理（HEADROOM_HTTP_PROXY）：随 zcodepro.json 的 headroomProxy
// 保存即时更新；runHeadroomHook 拉起实例时带上。
let activeHeadroomProxy = '';
// 提示词注入的运行时快照：每次请求转发时读这里，所以保存后下一次请求就生效，
// 不用重启转发器。
// 本模块实例的身份：模块每重新求值一次（开发模式热替换）就是一个新的 Symbol。
// 挂在 state 上的“只做一次”标志都按它判断——同一个实例不重复做；换了实例（新代码）
// 就重做一遍。否则热替换后新代码里的启动对齐、文件监听永远不执行，仍是旧实例的行为
const HELPER_INSTANCE = Symbol('zcodepro-helper-instance');
// 本实例注册的配置文件监听：dispose 时关掉（回调闭包指向的是本实例的代码）
let providerProxyWatchers = [];
let activePromptInjection = { text: '', subagents: false };
let activePierceEngine = createPierceEngine(PIERCE_DEFAULTS);
// 供应商代理转发器单例：正常挂 state（跨热替换实例共享——helper 热替换后旧转发器
// 继续跑，端口不变、供应商地址不用重写）；单测直调不传 state 时退回模块级一份。
let providerProxyManager = null;

function getProviderProxyManager(state) {
  if (state && typeof state === 'object') {
    if (!state.providerProxyManager) state.providerProxyManager = providerProxyManager || new ProviderProxyManager();
    providerProxyManager = state.providerProxyManager;
    return providerProxyManager;
  }
  if (!providerProxyManager) providerProxyManager = new ProviderProxyManager();
  return providerProxyManager;
}

// —— 供应商代理运行时（设置页“代理 → 供应商代理”二级）——
// enabled=true 的供应商：helper 在本机起一个 127.0.0.1 转发端口，把该供应商在
// v2/config.json（options.baseURL（地址））与 v2/provider_config.json（api.baseUrl（地址））
// 里的地址改成转发地址；模型请求先到转发器，再经指定代理发往真实上游（upstream（上游））。
// enabled=false 时把地址改回真实上游并停掉该端口。改写前留 .zcodepro-backup 备份，
// 写时原子替换——与 headroom 开关（setHeadroomUsageLocked）同款做法。
const PROVIDER_PROXY_PORT_MIN = 18731;
const PROVIDER_PROXY_PORT_MAX = 18760;

// 某地址是不是“自家转发地址”（端口在转发段内，或就是该条目的端口）：回滚时只动
// 自己的，headroom 路由（8787）等别的本机地址不动。
function providerProxyOwnUrl(url, port) {
  const u = String(url || '').trim();
  if (port && (u === `http://127.0.0.1:${port}` || u === `http://127.0.0.1:${port}/`)) return true;
  const m = /^http:\/\/127\.0\.0\.1:(\d+)\/?$/.exec(u);
  if (!m) return false;
  const p = Number(m[1]);
  return p >= PROVIDER_PROXY_PORT_MIN && p <= PROVIDER_PROXY_PORT_MAX;
}

// 某地址是不是本机回环地址（127.0.0.1 / localhost / ::1）：链端口、headroom 路由、
// 旧转发端口都是。还原成“真实上游”时这类地址不能用
function isLocalBaseUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(String(url || '').trim());
}

// 从 provider_config.json 文档里取某供应商的 api.baseUrl（地址）
function providerProxyRuleBaseUrl(pc, id) {
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return '';
  const hit = rules.find((r) => r && r.providerId === id);
  const u = hit?.config?.api?.baseUrl;
  return typeof u === 'string' ? u.trim() : '';
}

// 某供应商当前在用的地址：以 provider_config.json 的规则为准，规则里没有才回退到
// v2/config.json 的 provider 表。
// 曾经是 config.json 优先（当时桌面确实读它）。现在 ZCode 的个人供应商配置仓库就是
// provider_config.json，config.json 只作为旧格式被一次性导入（zcode.cjs 里建仓库时
// 传的是 importLegacy）。两份不一致时先看 config.json 会误判成“已对齐”：
// 规则里已是真实上游，对齐却因为 config.json 里还是转发地址而什么都不改
function providerProxyCurrentBaseUrl(dataRoot, id) {
  const fromRule = providerProxyRuleBaseUrl(readJsonFile(join(dataRoot, 'v2', 'provider_config.json')), id);
  if (fromRule) return fromRule;
  const v2 = readJsonFile(join(dataRoot, 'v2', 'config.json'));
  const p = v2?.provider?.[id];
  return (p && typeof p === 'object' && typeof p.options?.baseURL === 'string') ? p.options.baseURL.trim() : '';
}

// 从备份文件里找某供应商的地址（当前地址已是转发地址、配置里又没记上游时兜底）
function providerProxyBackupBaseUrl(dataRoot, id) {
  const v2 = readJsonFile(join(dataRoot, 'v2', 'config.json.zcodepro-backup'));
  const p = v2?.provider?.[id];
  const fromV2 = (p && typeof p === 'object' && typeof p.options?.baseURL === 'string') ? p.options.baseURL.trim() : '';
  if (fromV2) return fromV2;
  return providerProxyRuleBaseUrl(readJsonFile(join(dataRoot, 'v2', 'provider_config.json.zcodepro-backup')), id);
}

// 改 v2 配置前的备份与原子写入：多处共用（供应商代理、代理链入口地址）。
// 备份失败不阻塞（原子写本身安全）；临时文件名带 pid+时间防多写者撕裂
function backupV2File(p) {
  try { if (existsSync(p)) copyFileSync(p, p + '.zcodepro-backup'); } catch { /* 备份失败不阻塞 */ }
}
function atomicWriteJson(p, obj) {
  const tmp = `${p}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, p);
}

// 把某供应商在两张 v2 表里的地址改成 target，返回改了几处（target 非空字符串才动）
function providerProxyRewriteBaseUrl(dataRoot, id, target) {
  if (typeof target !== 'string' || !target) return 0;
  if (id === '__proto__' || id === 'constructor' || id === 'prototype') return 0;
  const backupFile = backupV2File;
  const atomicWrite = atomicWriteJson;
  let changed = 0;
  const v2File = join(dataRoot, 'v2', 'config.json');
  const v2 = readJsonFile(v2File);
  const p = v2?.provider?.[id];
  if (p && typeof p === 'object' && p.options && typeof p.options === 'object'
      && typeof p.options.baseURL === 'string' && p.options.baseURL.trim() !== target) {
    p.options.baseURL = target;
    backupFile(v2File);
    atomicWrite(v2File, v2);
    changed += 1;
  }
  const pcFile = join(dataRoot, 'v2', 'provider_config.json');
  const pc = readJsonFile(pcFile);
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    const hit = rules.find((r) => r && r.providerId === id);
    const api = hit?.config?.api;
    if (api && typeof api.baseUrl === 'string' && api.baseUrl.trim() !== target) {
      api.baseUrl = target;
      backupFile(pcFile);
      atomicWrite(pcFile, pc);
      changed += 1;
    }
  }
  return changed;
}

// 绝对不允许改写地址的供应商。留空 = 没有例外，所有供应商都按代理链统一处理。
// 曾经把 Command Code 2 与 BigModel-Max1 放在这里：它们的 baseUrl 不会被改写，
// 后果是拿不到 chainTarget、请求不经过链转发器，所以既不走链上代理也没有提示词注入。
// 用户确认代理链已经可用后要求“正常走代理链”，因此清空。
export const PROVIDER_PROXY_PROTECTED_IDS = new Set([]);

// 旧入口名，保留给既有的调用方和测试。“逐家转发”并入代理链之后，供应商地址与
// 转发器只有一个对齐入口（ensureProxyChains）：迁移旧条目 → 停旧转发器 → 按链对齐。
// 以前两套对齐各改各的地址，互相覆盖：这边刚还原成直连，那边 1.5 秒后又改回本机端口
export function ensureProviderProxies(options = {}) {
  return ensureProxyChains(options);
}

// —— 代理链运行时 ——
// 每条链一个转发器（端口独立），链上的代理节点按顺序逐层串联。
// 「注入在压缩之后」这种顺序靠 headroom 的 chainTarget 实现：把 headroom 实例的
// 出口指向链转发器，headroom 压缩完把请求发过来，注入在转发器里做。
// 真实上游由转发器按请求里的 API key 查 headroom.json 的 keyHash 映射决定——
// 因为 headroom 的 upstream 字段保存的是真实厂商地址，正好可以复用。

// 从请求头取 API key（anthropic 用 x-api-key，openai 用 Authorization: Bearer）
function apiKeyOfRequest(req) {
  const k = String(req.headers['x-api-key'] || '').trim();
  if (k) return k;
  const auth = String(req.headers.authorization || '');
  return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
}

// 构造"按 key 查真实上游"的解析器。两个来源，按优先级：
//   1. 链自己的 upstreams（providerId → 真实上游）：链首不是 headroom 时唯一来源，
//      此时完全不需要 headroom.json
//   2. headroom.json 的 providers（keyHash → upstream）：链上有 headroom 节点时用，
//      因为 headroom 已经按 key 登记过上游
// 拿不到就返回空串，转发器据此回 500「未配置上游地址」
function makeChainUpstreamResolver(dataRoot, chain) {
  const own = (chain && chain.upstreams && typeof chain.upstreams === 'object') ? chain.upstreams : {};
  const ownKeys = Object.keys(own);
  // keyHash → upstream 缓存：每次请求重算要读两个配置文件，太浪费；
  // 但用户可能中途在界面改了 key，所以按文件 mtime 失效（≈100ms 内的改动会晚一拍生效）
  let cache = { at: 0, map: null };
  const buildOwn = () => {
    const pcFile = join(dataRoot, 'v2', 'provider_config.json');
    const v2File = join(dataRoot, 'v2', 'config.json');
    let at = 0;
    try { at = Math.max(statSync(pcFile).mtimeMs, statSync(v2File).mtimeMs); } catch { /* 读不到就当没变 */ }
    if (cache.map && at && at === cache.at) return cache.map;
    const pc = readJsonFile(pcFile);
    const rules = pc?.config?.providerConfigRules?.providerRules;
    const cfgV2 = readJsonFile(v2File);
    const providersMap = (cfgV2 && typeof cfgV2 === 'object' && cfgV2.provider && typeof cfgV2.provider === 'object')
      ? cfgV2.provider : {};
    // providerId → apiKey：providerRules 优先，config.json 的 options 回退
    const keyOf = new Map();
    if (Array.isArray(rules)) {
      for (const r of rules) {
        if (!r || typeof r.providerId !== 'string') continue;
        const k = String(r?.config?.access?.apiKey || '').trim();
        if (k) keyOf.set(r.providerId, k);
      }
    }
    for (const [pid, prov] of Object.entries(providersMap)) {
      if (keyOf.has(pid)) continue;
      const k = String(prov?.options?.apiKey || '').trim();
      if (k) keyOf.set(pid, k);
    }
    const map = new Map();
    for (const pid of ownKeys) {
      const k = keyOf.get(pid);
      if (!k) continue;
      map.set(createHash('sha256').update(k).digest('hex'), own[pid]);
    }
    cache = { at, map };
    return map;
  };
  return (req) => {
    const key = apiKeyOfRequest(req);
    if (!key) return '';
    const hash = createHash('sha256').update(key).digest('hex');
    // 先查链自己的映射（不依赖 headroom.json，这是链自己当入口时的唯一来源）
    if (ownKeys.length) {
      const u = buildOwn().get(hash);
      if (u && /^https?:\/\/\S+$/i.test(u)) return u;
    }
    // 再查 headroom 登记（链上有 headroom 节点时用得上）
    const hr = readJsonFile(join(dataRoot, 'headroom.json'));
    const hit = Array.isArray(hr?.providers) ? hr.providers.find((p) => p && p.keyHash === hash) : null;
    const up = hit && typeof hit.upstream === 'string' ? hit.upstream.trim() : '';
    return /^https?:\/\/\S+$/.test(up) ? up : '';
  };
}

// 把链上 headroom 的 chainTarget 写进 headroom.json 的供应商登记。
// 只改 chainTarget，不动 upstream（面板仍显示真实厂商地址）。
function applyChainTargets({ dataRoot, chains, portOf }) {
  const file = join(dataRoot, 'headroom.json');
  const doc = readJsonFile(file);
  if (!doc || !Array.isArray(doc.providers)) return { changed: 0 };
  // providerId → 期望的 chainTarget（空串表示清掉）。
  // 两种拓扑都经 chainTarget 把压缩结果交给我们：
  //   链首 headroom：chainTarget = 该链转发器（压缩后注入/出网）
  //   注入优先（链首转发器 + headroom 在后）：chainTarget = 回程转发器
  //     （headroom 之后那截的执行器，custom 多级串联出网）；headroom 之后
  //     没有节点时为空——实例直连真实上游
  const want = new Map();
  for (const c of chains) {
    if (!c || c.enabled === false) continue;
    // 受保护的供应商不参与，避免误动它们的 headroom 登记
    const ids = (c.providers || []).filter((pid) => !PROVIDER_PROXY_PROTECTED_IDS.has(pid));
    if (!ids.length) continue;
    const hasHeadroom = Array.isArray(c.nodes) && c.nodes.some((n) => n.type === 'headroom');
    const hrIndex = (c.nodes || []).findIndex((n) => n.type === 'headroom');
    const afterHr = hrIndex >= 0 && hrIndex < c.nodes.length - 1;
    // 转发器没起来（portOf 给不出有效端口）就清 chainTarget：写个错误端口会把
    // 请求发进死口；注入优先拓扑下旧代码兜底到入口端口，入口的上游是 8787，
    // 会形成「入口转发器 ↔ 8787」循环且每圈多注入一次。清掉则实例直连真实
    // 上游——压缩可用、注入/出网暂缺，属于安全降级
    let target = '';
    if (hasHeadroom && afterHr) {
      const port = Number(portOf(c));
      if (Number.isFinite(port) && port >= 1024) target = `http://127.0.0.1:${Math.round(port)}`;
    }
    for (const pid of ids) want.set(pid, target);
  }
  let changed = 0;
  for (const p of doc.providers) {
    if (!p || typeof p.id !== 'string') continue;
    // 受保护的供应商：不写也不清 chainTarget，完全不动它的登记
    if (PROVIDER_PROXY_PROTECTED_IDS.has(p.id)) continue;
    const next = want.get(p.id) || '';
    const cur = typeof p.chainTarget === 'string' ? p.chainTarget.trim() : '';
    if (cur === next) continue;
    if (next) p.chainTarget = next;
    else delete p.chainTarget;
    changed += 1;
  }
  if (changed) {
    try { writeJsonAtomic(file, doc); } catch { return { changed: 0, error: 'headroom.json 写入失败' }; }
  }
  return { changed };
}

// 把链上供应商的 baseUrl 指到链入口。链首是 headroom 时入口是 8787（现有行为，
// 由 headroom 的 /hr-join 负责写，这里不碰）；链首不是 headroom 时，ZCode 必须
// 直连链自己的转发器，否则请求进不来、注入和自定义代理都没机会执行。
//
// 只动这些供应商自己的 baseUrl，不改别人；受保护的两个供应商整条跳过。
// 还原时（链被关掉/供应商被移出）按链里记的 upstreams 写回真实上游——
// 这是链首不是 headroom 时唯一可靠的上游来源，所以进入时先记下来。
function applyChainEntryAddresses({ dataRoot, chains, portOf, providerProxies, state }) {
  const pcFile = join(dataRoot, 'v2', 'provider_config.json');
  const pc = readJsonFile(pcFile);
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return { changed: 0 };
  const stuckIds = []; // 指着链端口但还原不了来源的供应商
  const errorParts = [];
  // providerId → 期望的 baseUrl（链入口，空串表示不动）。
  // 完整规则：baseUrl 永远指向链拓扑要求的入口——链首是 headroom 时是 8787
  //（不再依赖 /hr-join 当时的写入，手改、半配置、同步残留都会被收回），
  // 链首是其他节点时是链自己的转发端口
  const want = new Map();
  for (const c of chains) {
    if (!c || c.enabled === false) continue;
    const entry = chainEntryType(c);
    let url = '';
    if (entry === 'headroom') {
      url = `http://127.0.0.1:${headroomRouterPort(dataRoot)}`;
    } else {
      const port = portOf(c);
      if (!Number.isFinite(Number(port)) || Number(port) < 1024) continue;
      url = `http://127.0.0.1:${Math.round(Number(port))}`;
    }
    for (const pid of c.providers || []) {
      if (PROVIDER_PROXY_PROTECTED_IDS.has(pid)) continue;
      want.set(pid, url);
    }
  }
  let changed = 0;
  for (const r of rules) {
    if (!r || typeof r.providerId !== 'string') continue;
    const cur = r.config && r.config.api && typeof r.config.api.baseUrl === 'string'
      ? r.config.api.baseUrl.trim() : '';
    const next = want.get(r.providerId);
    if (next) {
      // 记下“这家供应商的地址现在是链写的”。之后它要是变成了别的真实网址，
      // 就是用户在 ZCode 里手动改的（见 uncheckManuallyChanged）
      try { if (state && typeof state === 'object') (state.chainAddressWritten ||= {})[r.providerId] = next; } catch { /* state 不可写不影响 */ }
      if (cur === next) continue;
      if (!r.config || typeof r.config !== 'object') r.config = {};
      if (!r.config.api || typeof r.config.api !== 'object') r.config.api = {};
      r.config.api.baseUrl = next;
      changed += 1;
      continue;
    }
    // 不在任何"转发器入口"链上：如果它的地址正指着某个链转发器（我们写的），
    // 说明这条链被删了或供应商被移出了，得把地址还原成链里记的真实上游。
    // 不是我们写的地址（比如用户自己改成 8787 或真实厂商地址）一律不碰
    const m = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/?$/i.exec(cur);
    if (!m) continue;
    const port = Number(m[1]);
    if (port < PROVIDER_PROXY_PORT_MIN) continue;
    // 能被“已启用的供应商代理条目（同端口）”解释的地址是供应商代理写的，不是链
    // 写的（比如刚移出某条链、但自己开着供应商代理的供应商）：不还原，
    // 否则会把转发地址改成真实上游，下一轮供应商代理对齐再把它改回来
    const pp = providerProxies && providerProxies[r.providerId];
    if (pp && pp.enabled === true && Number(pp.port) === port) continue;
    const restore = chainUpstreamForProvider(chains, r.providerId) || registryRealUpstream(dataRoot, r.providerId);
    if (!restore) { stuckIds.push(r.providerId); continue; }
    r.config.api.baseUrl = restore;
    changed += 1;
  }
  if (stuckIds.length) {
    // 静默跳过等于把死端口问题藏起来：这里至少要在对齐结果里报出来，
    // 设置弹窗的状态行会显示
    errorParts.push(`供应商 ${stuckIds.join('、')}：地址指向链端口但找不到还原来源（链里没记 upstreams），请手动改回真实地址或重新勾选链`);
  }
  if (changed) {
    try {
      backupV2File(pcFile);
      atomicWriteJson(pcFile, pc);
    } catch { return { changed: 0, error: 'provider_config.json 写入失败' + (errorParts.length ? '；' + errorParts.join('；') : '') }; }
  }
  return { changed, ...(errorParts.length ? { error: errorParts.join('；') } : {}) };
}

// 还原一批供应商为直连（headroom tab 的「还原」按钮）。
// 三件事：headroom 登记删条目、从所有链移出、baseUrl 写回真实上游。
// 恢复基准（Q1）：ZCode 配置里已是真实地址 → 不动；否则按
// 链 upstreams → 登记 origBaseURL 的顺序取第一个可用的。
// 幂等：不在登记/不在链上的 id 也接受（等于 no-op），方便界面批量调用
export function restoreProviders({ dataRoot, configFile, ids }) {
  const pcFile = join(dataRoot, 'v2', 'provider_config.json');
  const pc = readJsonFile(pcFile);
  const rules = Array.isArray(pc?.config?.providerConfigRules?.providerRules)
    ? pc.config.providerConfigRules.providerRules : null;
  if (!rules) return { error: 'provider_config.json 读取失败' };
  const ruleById = new Map();
  for (const r of rules) if (r && typeof r.providerId === 'string') ruleById.set(r.providerId, r);
  // 链：内存里修剪，落盘一次
  const cfg = loadConfig(configFile);
  const chains = Array.isArray(cfg.proxyChains) ? cfg.proxyChains : [];
  let chainChanged = 0;
  for (const c of chains) {
    if (!c || !Array.isArray(c.providers)) continue;
    const before = c.providers.length;
    const keep = c.providers.filter((pid) => !ids.includes(pid));
    if (keep.length !== before) { c.providers = keep; chainChanged += before - keep.length; }
  }
  // 登记删除 + 上游还原基准
  const hrFile = join(dataRoot, 'headroom.json');
  const hr = readJsonFile(hrFile);
  const kept = Array.isArray(hr?.providers) ? hr.providers : [];
  const removed = kept.filter((p) => p && ids.includes(p.id));
  let urlChanged = 0;
  for (const id of ids) {
    const r = ruleById.get(id);
    if (!r || !r.config?.api) continue;
    const cur = typeof r.config.api.baseUrl === 'string' ? r.config.api.baseUrl.trim() : '';
    // 已是真实地址就不动（最新事实优先于历史快照）
    if (cur && /^https?:\/\//i.test(cur) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(cur)) continue;
    // 链 upstreams → origBaseURL 顺序取
    let up = chainUpstreamForProvider(chains, id);
    if (!up) {
      const rec = removed.find((p) => p.id === id);
      const ob = typeof rec?.origBaseURL === 'string' ? rec.origBaseURL.trim() : '';
      if (ob && /^https?:\/\/\S+$/.test(ob) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(ob)) up = ob;
    }
    if (!up) continue;
    r.config.api.baseUrl = up;
    urlChanged += 1;
  }
  try {
    if (chainChanged > 0) {
      // 锁内重读再修剪：拿锁外的旧 chains 整表覆盖会把锁内期间别人的修改吞掉
      withConfigLockSync(configFile, () => {
        const fresh = loadConfig(configFile);
        if (configUnreadable) return;
        const list = Array.isArray(fresh.proxyChains) ? fresh.proxyChains : [];
        for (const c of list) {
          if (c && Array.isArray(c.providers)) {
            c.providers = c.providers.filter((pid) => !ids.includes(pid));
          }
        }
        saveConfig(configFile, fresh);
      });
    }
    if (removed.length && Array.isArray(hr?.providers)) {
      const doc = { ...hr, providers: kept.filter((p) => p && !ids.includes(p.id)) };
      atomicWriteJson(hrFile, doc);
    }
    if (urlChanged > 0) { backupV2File(pcFile); atomicWriteJson(pcFile, pc); }
  } catch (err) {
    return { error: String(err?.message || err) };
  }
  return { restored: ids.length, chainRemoved: chainChanged, urlRestored: urlChanged, registeredRemoved: removed.length };
}

// 归一化上游地址：剥掉常见端点尾巴。ZCode 配置里的 baseUrl 有时填的是完整端点
//（如 https://host/v1/chat/completions），而 headroom 登记的 upstream 语义是
// base 地址，实例会在其上拼端点路径；不剥的话路径会重复（上游 404）
const UPSTREAM_TAIL_RE = /\/(chat\/completions|completions|v1\/messages|messages|responses|v1\/responses|embeddings|v1\/embeddings|count_tokens)\/?$/i;
function normalizeUpstreamUrl(raw) {
  let u = String(raw || '').trim();
  if (!/^https?:\/\/\S+$/i.test(u)) return '';
  for (let i = 0; i < 3; i++) { // 连续尾巴（/v1/chat/completions 只剥一层，别把 /v1 也带走）
    const next = u.replace(UPSTREAM_TAIL_RE, '');
    if (next === u) break;
    u = next;
  }
  return u.replace(/\/+$/, '');
}

// 链上有 headroom 节点 + 供应商未在 headroom 登记时，自动补登记。
// 数据全部现成：key 取 ZCode 配置、真实上游取该供应商当前 baseUrl（直连状态）
// 或链的 upstreams 记录、格式按 api.type 推断。没有 key 或拿不到上游就跳过
//（沿用对账的 pending 提示，不在这里报错——这是尽力而为的便利，不是硬保证）。
// 归一化在写入前做（剥端点尾巴）。
export function autoRegisterChainProviders({ dataRoot, chains, config }) {
  const hrFile = join(dataRoot, 'headroom.json');
  // 文件不存在＝还没接入过 headroom：按空登记起步（自动登记正是入口）。
  // 存在但读坏＝拒绝写（不能拿空对象覆盖），直接放弃
  let hr;
  if (!existsSync(hrFile)) hr = { providers: [] };
  else {
    const raw = readJsonFile(hrFile);
    if (!raw || typeof raw !== 'object') return { changed: 0 };
    hr = raw;
    if (!Array.isArray(hr.providers)) hr.providers = [];
  }
  const registered = new Set(hr.providers.map((p) => p && typeof p.id === 'string' ? p.id : ''));
  // ZCode 供应商全集：providerRules 优先，config.json 的 provider 回退
  const pc = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'));
  const cfgV2 = readJsonFile(join(dataRoot, 'v2', 'config.json'));
  const rules = pc?.config?.providerConfigRules?.providerRules;
  const providersMap = (cfgV2 && typeof cfgV2 === 'object' && cfgV2.provider && typeof cfgV2.provider === 'object')
    ? cfgV2.provider : {};
  const zcodeById = new Map();
  if (Array.isArray(rules)) {
    for (const r of rules) {
      if (!r || typeof r.providerId !== 'string') continue;
      const apiKey = String(r?.config?.access?.apiKey || '').trim();
      const baseUrl = String(r?.config?.api?.baseUrl || '').trim();
      const apiType = String(r?.config?.api?.type || '');
      const name = String(r?.providerName || r.providerId);
      if (apiKey && baseUrl) zcodeById.set(r.providerId, { apiKey, baseUrl, apiType, name });
    }
  }
  for (const [pid, prov] of Object.entries(providersMap)) {
    if (zcodeById.has(pid)) continue;
    const apiKey = String(prov?.options?.apiKey || '').trim();
    const baseUrl = String(prov?.options?.baseURL || '').trim();
    if (apiKey && baseUrl) zcodeById.set(pid, { apiKey, baseUrl, apiType: '', name: String(prov?.name || pid) });
  }
  const added = [];
  const updated = [];
  const byId = new Map(hr.providers.filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
  for (const c of chains) {
    if (!c || c.enabled === false) continue;
    // 链上没有 headroom 节点就不需要登记（请求不经 8787）
    if (!Array.isArray(c.nodes) || !c.nodes.some((n) => n.type === 'headroom')) continue;
    for (const pid of c.providers || []) {
      if (registered.has(pid)) {
        // 已登记：链里记着这家供应商的真实地址时，登记里的上游跟着它走，格式按供应商
        // 现在的协议。供应商地址被改过（比如换成 OpenCode Go 端点、协议也换了）之后
        // 再勾回链上，登记还停在老地址老格式，请求会被 headroom 发去错的端点
        const rec = byId.get(pid);
        const zNow = zcodeById.get(pid);
        const recUp = (c.upstreams && typeof c.upstreams[pid] === 'string') ? normalizeUpstreamUrl(c.upstreams[pid]) : '';
        if (!rec || !zNow || !recUp || isLocalBaseUrl(recUp)) continue;
        const tNow = zNow.apiType.toLowerCase();
        const fmtNow = tNow.includes('anthropic') ? 'anthropic'
          : ((tNow.includes('openai') || tNow.includes('responses')) ? 'openai' : '');
        const nextUp = recUp;
        const nextFmt = fmtNow || rec.format;
        if (rec.upstream === nextUp && rec.format === nextFmt) continue;
        rec.upstream = nextUp;
        if (nextFmt) rec.format = nextFmt;
        rec.origBaseURL = nextUp;
        updated.push(rec);
        continue;
      }
      const z = zcodeById.get(pid);
      if (!z) continue;
      // 真实上游：优先链里记的，其次当前 baseUrl（须是真实地址，本机端口不算）
      let up = (c.upstreams && typeof c.upstreams[pid] === 'string') ? c.upstreams[pid].trim() : '';
      if (!up || /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(up)) {
        up = /^https?:\/\/.*/i.test(z.baseUrl) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(z.baseUrl)
          ? z.baseUrl : '';
      }
      up = normalizeUpstreamUrl(up);
      if (!up) continue;
      const t = z.apiType.toLowerCase();
      const format = t.includes('anthropic') ? 'anthropic'
        : (t.includes('openai') || t.includes('responses') ? 'openai'
          : (/anthropic/i.test(up) ? 'anthropic' : 'openai'));
      const keyHash = createHash('sha256').update(z.apiKey).digest('hex');
      const entry = { id: pid, name: z.name, upstream: up, format, keyHash, origBaseURL: up };
      hr.providers.push(entry);
      registered.add(pid);
      added.push(entry);
    }
  }
  if (added.length || updated.length) {
    try { atomicWriteJson(hrFile, hr); } catch { return { changed: 0, added: [], updated: [], error: 'headroom.json 写入失败' }; }
  }
  return { changed: added.length, added, updated };
}

// 在链里找某供应商记录的真实上游（用于把 baseUrl 还原）。
// 已停用/已删除的链也算——宁可还原成它记录的上游，也别把地址留在本机端口上
// 还原用的真实上游。记录是供应商接入链时的地址原样，可能带端点尾巴
//（…/v1/chat/completions）：经转发器时路径由转发器拼接，带着尾巴也能通；直接写回
// ZCode 就不通了——ZCode 自己会在地址后拼 /chat/completions，变成两层，上游回 404。
// 所以这里剥掉尾巴再给出去（normalizeUpstreamUrl 只剥端点路径，不动 /v1 这类前缀）
function chainUpstreamForProvider(chains, providerId) {
  for (const c of chains) {
    if (!c || !c.upstreams || typeof c.upstreams !== 'object') continue;
    const u = c.upstreams[providerId];
    if (typeof u !== 'string' || !/^https?:\/\/\S+$/i.test(u.trim())) continue;
    if (isLocalBaseUrl(u)) continue; // 本机地址（比如 8787）不是真实上游，还原时不能用
    const normalized = normalizeUpstreamUrl(u);
    if (normalized) return normalized;
  }
  return '';
}

// 把"现在还是真实上游"的供应商地址记进链的 upstreams。
// 时机很关键：这一步必须在改 baseUrl 之前做，否则改完就查不到真实上游了。
// 已经是本机端口（8787 路由或别链转发器）的地址不记——那不是真实上游。
// 供应商当前就是真实地址时以它为准（覆盖旧记录）：那是用户最新设置的地址。
// 返回 { map, changed }：map 是更新后的 upstreams，changed 表示改动了几项
function captureChainUpstreams({ dataRoot, chain }) {
  const cur = (chain && chain.upstreams && typeof chain.upstreams === 'object') ? { ...chain.upstreams } : {};
  if (!chain || !Array.isArray(chain.providers) || !chain.providers.length) return { map: cur, changed: 0 };
  const pcFile = join(dataRoot, 'v2', 'provider_config.json');
  const pc = readJsonFile(pcFile);
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return { map: cur, changed: 0 };
  const byId = new Map();
  for (const r of rules) if (r && typeof r.providerId === 'string') byId.set(r.providerId, r);
  // 备份文件里可能还留着改写前的真实地址：当前地址已经是本机端口时用它兜底，
  // 否则「先改地址后捕获」的场景永远抓不到上游
  const bakRules = (() => {
    const bak = readJsonFile(pcFile + '.zcodepro-backup');
    const list = bak?.config?.providerConfigRules?.providerRules;
    if (!Array.isArray(list)) return new Map();
    const m = new Map();
    for (const r of list) if (r && typeof r.providerId === 'string') m.set(r.providerId, r);
    return m;
  })();
  const realUrl = (v) => {
    if (typeof v !== 'string') return '';
    const t = v.trim();
    if (!/^https?:\/\//i.test(t)) return '';
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(t)) return ''; // 本机端口不是真实上游
    return t;
  };
  let changed = 0;
  for (const pid of chain.providers) {
    const t = realUrl(byId.get(pid)?.config?.api?.baseUrl);
    if (t) {
      // 供应商当前就是真实地址：以它为准，旧记录跟着改。用户在 ZCode 里改过供应商地址、
      // 或者别的设备同步来了新地址，链都要用新的那个——不然再勾上还是发往旧端点
      if (cur[pid] !== t) { cur[pid] = t; changed += 1; }
      continue;
    }
    // 当前是本机地址（已被接管）：已有记录保留，缺的才从备份里补
    if (cur[pid]) continue;
    const b = realUrl(bakRules.get(pid)?.config?.api?.baseUrl);
    if (!b) continue;
    cur[pid] = b;
    changed += 1;
  }
  return { map: cur, changed };
}

// 提示词注入实际能生效的供应商数量（设置页那行汇总用）。
// 计入条件：勾在启用中的链上，且（下面两条任一满足）：
//   1. 链上有 inject 节点、链的转发器在监听、且链不经过 headroom
//   2. 同上，但链经过 headroom：供应商还得在 headroom 路由注册过，
//      否则 8787 会直接 502，注入根本没机会发生
// 只数 enabledIds 里的（用户在 ZCode 里启用的），排掉已停用/已删除的。
// 旧的逐家转发（providerProxies）已并入代理链，不再单独计入
export function countInjectableProviders({ config, enabledIds, livePorts, headroomProviderIds, protectedIds }) {
  const enabled = enabledIds instanceof Set ? enabledIds : new Set();
  const live = livePorts instanceof Set ? livePorts : new Set();
  const hrIds = headroomProviderIds instanceof Set ? headroomProviderIds : new Set();
  const prot = protectedIds instanceof Set ? protectedIds : new Set();
  const ok = new Set();
  // 代理链总开关关闭：链上的注入全部不发生，只统计供应商代理那部分
  //（供应商代理是独立功能，有自己的开关，不受链总开关影响）
  const chainOn = (config && config.proxyChainEnabled) === true;
  for (const ch of (Array.isArray(config && config.proxyChains) ? config.proxyChains : [])) {
    if (!chainOn) break;
    if (!ch || ch.enabled === false) continue;
    if (!Array.isArray(ch.nodes) || !ch.nodes.some((n) => n.type === 'inject')) continue;
    if (!live.has(Number(ch.port))) continue; // 转发器没在跑，注入不会发生
    const viaHeadroom = ch.nodes.some((n) => n.type === 'headroom');
    for (const pid of ch.providers || []) {
      // 受保护的供应商拿不到 chainTarget，请求不经过链转发器，注入不会发生——
      // 即使它在界面上被勾进了链里（跳过它们的逻辑在 applyChainTargets）
      if (prot.has(pid)) continue;
      if (viaHeadroom && !hrIds.has(pid)) continue;
      ok.add(pid);
    }
  }
  let n = 0;
  for (const id of enabled) if (ok.has(id)) n += 1;
  return n;
}

// 迁移出来的链叫什么：按节点组成起名，和界面上手动新建的链一个说法
function migrationChainName(viaHeadroom, customCount) {
  if (!customCount) return viaHeadroom ? '压缩' : '提示词注入';
  return [viaHeadroom ? '压缩' : '', '自定义代理'].filter(Boolean).join(' + ');
}

// —— 逐家转发并入代理链 ——
// “供应商是否经过 zcode-po”只由“代理 → 代理链”里的勾选决定。旧版本另有一套按供应商
// 维度的转发（providerProxies：提示词注入一保存就替所有供应商打开），它不经过勾选、
// 界面上也关不掉，还会把取消勾选后刚还原的地址再改回本机端口。这里把仍在开着的
// 旧条目转成链里的勾选，之后 providerProxies 不再有任何作用。
//
// 怎么转（节点相同的供应商并成一条链）：
//   旧条目的上游是 headroom 路由（8787）→ 链首放 headroom：压缩 → 注入 → 出网代理
//   上游是真实地址 → 链里只有注入与自定义代理，真实地址记进链的 upstreams
// 和旧行为相比只有一处不同：压缩从“注入之后”变成“注入之前”（链首 headroom 是
// 既定顺序）。界面上的效果是这些供应商出现在一条可见的链里、处于勾选状态。
//
// 已在某条链里的供应商不重复勾选，只去掉旧条目。转进链的供应商只要有，就把总开关
// 打开——它们本来就在转发，不该因为升级变成直连。每次对齐都会调用（同步拉取可能
// 又带回旧条目），没有开着的旧条目时什么也不做。只算计划，不动磁盘；导出以便测试
export function planProviderProxiesMigration({ dataRoot, config }) {
  const table = (config && config.providerProxies && typeof config.providerProxies === 'object')
    ? config.providerProxies : {};
  const chains = (config && Array.isArray(config.proxyChains)) ? config.proxyChains : [];
  const pc = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'));
  const rules = pc?.config?.providerConfigRules?.providerRules;
  const ruleById = new Map();
  if (Array.isArray(rules)) {
    for (const r of rules) if (r && typeof r.providerId === 'string') ruleById.set(r.providerId, r);
  }
  const regById = new Map();
  for (const p of (readJsonFile(join(dataRoot, 'headroom.json'))?.providers || [])) {
    if (p && typeof p.id === 'string') regById.set(p.id, p);
  }
  // 真实地址：http(s) 且不是本机回环；顺手剥掉端点尾巴
  const realOf = (v) => {
    if (typeof v !== 'string') return '';
    const t = v.trim();
    if (!/^https?:\/\/\S+$/i.test(t) || isLocalBaseUrl(t)) return '';
    return normalizeUpstreamUrl(t);
  };
  const groups = new Map(); // 节点序列（JSON）→ { nodes, name, providers, upstreams, legacyPorts }
  const attach = [];        // { chainId, ports }：已在别的链里的供应商，旧端口挂到那条链上
  const migratedIds = [];   // 处理完、要从 providerProxies 里删掉的条目
  const legacyPorts = [];   // 旧转发器端口（对齐时先按旧转发器停掉，再作为兼容端口重新起）
  const restored = [];      // { id, url }：地址还指着旧转发端口的，迁移时就要改走
  const skipped = [];       // 没法转的（找不到真实上游，也不经过 headroom）
  for (const [id, entry] of Object.entries(table)) {
    if (!entry || typeof entry !== 'object' || entry.enabled !== true) continue; // 关着的不动
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    if (PROVIDER_PROXY_PROTECTED_IDS.has(id)) continue;
    if (Number.isFinite(Number(entry.port))) legacyPorts.push(Number(entry.port));
    const cur = providerProxyRuleBaseUrl(pc, id);
    const reg = regById.get(id);
    // 供应商已被删除：条目直接丢
    if (Array.isArray(rules) && !ruleById.has(id)) { migratedIds.push(id); continue; }
    const custom = mergeProxyNodes(entry.nodes, entry.proxy).filter((n) => n && n.type === 'custom');
    const upstream = (typeof entry.upstream === 'string' && entry.upstream.trim()) ? entry.upstream.trim() : '';
    const viaHeadroom = isHeadroomUrl(upstream, dataRoot);
    // 真实上游：条目记的优先；记的是本机地址或没记时，从供应商当前地址、备份、
    // headroom 登记里找（先被接管过的话当前地址已是本机端口，要往后找）
    const real = realOf(upstream) || realOf(cur)
      || realOf(providerProxyBackupBaseUrl(dataRoot, id))
      || realOf(reg?.upstream) || realOf(reg?.origBaseURL);
    if (!viaHeadroom && !real) {
      skipped.push({ id, reason: '没有可用的真实上游' });
      continue;
    }
    const portNum = Math.round(Number(entry.port));
    const owner = chains.find((c) => c && Array.isArray(c.providers) && c.providers.includes(id));
    if (!owner) {
      const nodes = [...(viaHeadroom ? [{ type: 'headroom' }] : []), ...custom, { type: 'inject' }];
      const key = JSON.stringify(nodes);
      if (!groups.has(key)) {
        groups.set(key, {
          nodes, providers: [], upstreams: {}, legacyPorts: [],
          name: migrationChainName(viaHeadroom, custom.length),
        });
      }
      const g = groups.get(key);
      if (!g.providers.includes(id)) g.providers.push(id);
      // 记下真实上游：取消勾选、关总开关时靠它还原地址
      if (real) g.upstreams[id] = real;
      // 旧的转发端口留给这条链当兼容端口
      if (Number.isFinite(portNum) && portNum >= 1024 && portNum <= 65535 && !g.legacyPorts.includes(portNum)) g.legacyPorts.push(portNum);
    } else if (Number.isFinite(portNum) && portNum >= 1024 && portNum <= 65535 && owner.id) {
      const hit = attach.find((x) => x.chainId === owner.id);
      if (hit) { if (!hit.ports.includes(portNum)) hit.ports.push(portNum); } else attach.push({ chainId: owner.id, ports: [portNum] });
    }
    migratedIds.push(id);
    // 地址还指着旧转发端口：先改走。链对齐随后会把链上供应商改到链入口；链被跳过时
    //（比如插件不支持）供应商停在真实地址或 headroom，不会停在已经不听的端口上
    if (cur && providerProxyOwnUrl(cur, entry.port)) {
      restored.push({ id, url: real || `http://127.0.0.1:${headroomRouterPort(dataRoot)}` });
    }
  }
  return { groups: [...groups.values()], attach, migratedIds, legacyPorts, restored, skipped };
}

// 迁移出来的链自己的转发端口：转发段里还没被占的端口（兼容端口、已有链的端口、
// 前面几条新链已分的都算占了——主转发器不能和兼容端口撞车）。
// 段里全占满就不设，交给对齐去找空闲端口。返回 fn()，每调一次给下一个
function migrationChainPortPicker(legacyPorts, chains) {
  const taken = new Set(legacyPorts);
  for (const c of chains) if (c && Number.isFinite(Number(c.port))) taken.add(Math.round(Number(c.port)));
  return () => {
    for (let p = PROVIDER_PROXY_PORT_MIN; p <= PROVIDER_PROXY_PORT_MAX; p += 1) {
      if (taken.has(p)) continue;
      taken.add(p);
      return p;
    }
    return null;
  };
}

// 执行迁移：锁内重读配置、按计划建链并删掉旧条目，一次写盘；落盘之后才改供应商地址
//（中途崩溃最坏是地址停在旧端口，下一次对齐或还原会处理）。没有可转的返回 null
async function migrateProviderProxiesToChains({ dataRoot, configFile }) {
  if (!dataRoot || !configFile) return null;
  let plan = null;
  try {
    await withConfigLock(configFile, () => {
      const fresh = loadConfig(configFile);
      if (configUnreadable) return;
      const p = planProviderProxiesMigration({ dataRoot, config: fresh });
      if (!p.migratedIds.length) return;
      const list = Array.isArray(fresh.proxyChains) ? fresh.proxyChains.map((c) => ({ ...c })) : [];
      const stamp = Date.now().toString(36);
      const nextPort = migrationChainPortPicker(p.legacyPorts, list);
      p.groups.forEach((g, i) => {
        const port = nextPort();
        list.push({
          id: `chain${stamp}${i}`, name: g.name, providers: g.providers,
          nodes: g.nodes, upstreams: g.upstreams, enabled: true,
          ...(port ? { port } : {}),
          ...(g.legacyPorts.length ? { legacyPorts: g.legacyPorts } : {}),
        });
      });
      // 已在别的链里的供应商：旧端口挂到那条链上
      for (const a of p.attach) {
        const c = list.find((x) => x && x.id === a.chainId);
        if (!c) continue;
        c.legacyPorts = [...new Set([...(Array.isArray(c.legacyPorts) ? c.legacyPorts : []), ...a.ports])];
      }
      fresh.proxyChains = list;
      const table = { ...(fresh.providerProxies || {}) };
      for (const id of p.migratedIds) delete table[id];
      fresh.providerProxies = table;
      if (p.groups.some((g) => g.providers.length)) fresh.proxyChainEnabled = true;
      if (!saveConfig(configFile, fresh)) return;
      plan = p;
    });
    for (const r of (plan ? plan.restored : [])) {
      try { providerProxyRewriteBaseUrl(dataRoot, r.id, r.url); } catch { /* 尽力而为 */ }
    }
  } catch { /* 拿不到锁或写失败：下一轮对齐再试 */ }
  return plan;
}

// headroom 登记里记的真实地址：先看 upstream，再看 origBaseURL（接入时的原地址）。
// 本机地址不算。导出以便测试
export function registryRealUpstream(dataRoot, providerId) {
  const list = readJsonFile(join(dataRoot, 'headroom.json'))?.providers;
  const reg = (Array.isArray(list) ? list : []).find((p) => p && p.id === providerId);
  for (const v of [reg?.upstream, reg?.origBaseURL]) {
    if (typeof v !== 'string') continue;
    const t = v.trim();
    if (!/^https?:\/\/\S+$/i.test(t) || isLocalBaseUrl(t)) continue;
    return normalizeUpstreamUrl(t);
  }
  return '';
}

// 把链上供应商的本机地址（链端口、8787）还原成真实上游。来源顺序：链里记的真实地址
// → headroom 登记的 upstream → 登记的 origBaseURL。
// 只动勾在链上的供应商；只是接入了 headroom、从没进过链的供应商不碰。
// forwardPorts=true 时（命令行还原用），不在链上但地址还指着 zcode-pro 转发端口
//（1873x 段）的供应商也一并还原——那些端口只在 zcode-pro 运行时才有人听。
// 返回 { restored, stuck }，stuck 是地址在本机端口但找不到真实上游的供应商
export function restoreChainMembersToReal({ dataRoot, chains, forwardPorts = false }) {
  const pcFile = join(dataRoot, 'v2', 'provider_config.json');
  const pc = readJsonFile(pcFile);
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return { restored: 0, stuck: [] };
  const list = Array.isArray(chains) ? chains : [];
  const members = new Set();
  for (const c of list) {
    for (const pid of (c && Array.isArray(c.providers)) ? c.providers : []) members.add(pid);
  }
  const regById = new Map();
  for (const p of (readJsonFile(join(dataRoot, 'headroom.json'))?.providers || [])) {
    if (p && typeof p.id === 'string') regById.set(p.id, p);
  }
  const realOf = (v) => {
    if (typeof v !== 'string') return '';
    const t = v.trim();
    if (!/^https?:\/\/\S+$/i.test(t) || isLocalBaseUrl(t)) return '';
    return normalizeUpstreamUrl(t);
  };
  let restored = 0;
  const stuck = [];
  for (const r of rules) {
    if (!r || typeof r.providerId !== 'string') continue;
    const cur = String(r.config?.api?.baseUrl || '').trim();
    const inChain = members.has(r.providerId);
    // 不在链上的：只有明确要求、且地址指着 zcode-pro 转发端口时才动
    if (!inChain && !(forwardPorts && providerProxyOwnUrl(cur))) continue;
    if (PROVIDER_PROXY_PROTECTED_IDS.has(r.providerId)) continue;
    if (!r.config || typeof r.config !== 'object') r.config = {};
    if (!r.config.api || typeof r.config.api !== 'object') r.config.api = {};
    if (!isLocalBaseUrl(cur)) continue; // 已经是真实地址的不动
    const reg = regById.get(r.providerId);
    const real = chainUpstreamForProvider(list, r.providerId)
      || realOf(reg?.upstream) || realOf(reg?.origBaseURL);
    if (!real) { stuck.push(r.providerId); continue; }
    r.config.api.baseUrl = real;
    restored += 1;
  }
  if (!restored) return { restored: 0, stuck };
  try {
    backupV2File(pcFile);
    atomicWriteJson(pcFile, pc);
  } catch {
    return { restored: 0, stuck: [...new Set([...stuck, ...members])] };
  }
  return { restored, stuck };
}

// 地址变了 = 退出链（手动改的、别的设备同步来的，一视同仁）。
// 勾选期间供应商的地址由链管理：对齐时写成链入口，并在 state.chainAddressWritten 里
// 记下“这是链写的”。之后地址变成了别的值，就是有人改了它——用户在 ZCode 的模型
// 设置里改的，或者 WebDAV 同步从另一台设备带来的。这时不把地址改回去，而是把这家
// 供应商从链里移出、保持改后的地址；右下角弹卡片告知（见写提示文件的那一段）。
// 改后的地址如果指着 zcode-pro 自己的转发端口（比如另一台机器的链端口），在这里
// 没人听，随后对齐地址那一步会把它还原成真实上游。
// 记录只存在内存里、只在同一个进程内有效：进程重启、退出清理、关总开关之后地址本来
// 就不是链入口，那是 zcode-pro 自己还原的，重新接管即可，不能当成别人改的。
// 返回退出链的明细；没有则返回空数组
async function uncheckManuallyChanged({ dataRoot, configFile, chains, activeChains, ports, state, result }) {
  const optedOut = [];
  try {
    const written = (state && typeof state === 'object' && state.chainAddressWritten) ? state.chainAddressWritten : null;
    if (!written) return optedOut;
    const pc = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'));
    const rules = pc?.config?.providerConfigRules?.providerRules;
    if (!Array.isArray(rules)) return optedOut;
    const curById = new Map();
    const nameById = new Map();
    for (const r of rules) {
      if (!r || typeof r.providerId !== 'string') continue;
      curById.set(r.providerId, String(r.config?.api?.baseUrl || '').trim());
      nameById.set(r.providerId, String(r.providerName || r.providerId));
    }
    // 比较时去掉末尾斜杠：同一个地址有没有斜杠不算变化
    const norm = (u) => String(u || '').trim().replace(/\/+$/, '');
    const opted = [];
    for (const c of activeChains) {
      if (!c || !Array.isArray(c.providers)) continue;
      for (const pid of c.providers) {
        if (PROVIDER_PROXY_PROTECTED_IDS.has(pid) || !written[pid]) continue;
        const cur = curById.get(pid);
        if (cur === undefined || !cur) continue; // 供应商已删另有清理
        const entry = chainEntryType(c) === 'headroom'
          ? `http://127.0.0.1:${headroomRouterPort(dataRoot)}`
          : (() => {
            const p = ports.get(c.id) || c.port;
            return Number.isFinite(Number(p)) && Number(p) >= 1024 ? `http://127.0.0.1:${Math.round(Number(p))}` : '';
          })();
        if (!entry) continue;
        if (norm(cur) === norm(entry) || norm(cur) === norm(written[pid])) continue; // 没变，或只是链入口自己变了（会重新接管）
        opted.push({ id: pid, chainId: c.id, chain: String(c.name || c.id), name: nameById.get(pid) || pid, url: cur });
      }
    }
    if (!opted.length) return optedOut;
    const gone = new Set(opted.map((o) => o.id));
    await withConfigLock(configFile, () => {
      const fresh = loadConfig(configFile);
      if (configUnreadable) return;
      const list = Array.isArray(fresh.proxyChains) ? fresh.proxyChains : [];
      for (const c of list) {
        if (!c) continue;
        if (Array.isArray(c.providers)) c.providers = c.providers.filter((pid) => !gone.has(pid));
        // 改成真实网址的，把它记进这条链：下次再勾上时转发就用新地址
        for (const o of opted) {
          if (o.chainId !== c.id || isLocalBaseUrl(o.url)) continue;
          c.upstreams = { ...(c.upstreams && typeof c.upstreams === 'object' ? c.upstreams : {}), [o.id]: normalizeUpstreamUrl(o.url) };
        }
      }
      saveConfig(configFile, fresh);
    });
    // 内存里的链对象同步改掉：后面写 chainTarget、对齐地址时按“不在链上”处理
    for (const c of chains) {
      if (!c) continue;
      if (Array.isArray(c.providers)) c.providers = c.providers.filter((pid) => !gone.has(pid));
      for (const o of opted) {
        if (o.chainId !== c.id || isLocalBaseUrl(o.url)) continue;
        c.upstreams = { ...(c.upstreams && typeof c.upstreams === 'object' ? c.upstreams : {}), [o.id]: normalizeUpstreamUrl(o.url) };
      }
    }
    for (const o of opted) delete written[o.id];
    result.autoUnchecked = opted.map((o) => ({ id: o.id, name: o.name, chain: o.chain, url: o.url }));
    console.log(`[zcodepro] ${opted.map((o) => o.name).join(', ')}: address changed, automatically removed from the proxy chain`);
    optedOut.push(...opted);
  } catch { /* 读不了配置就这一轮不处理 */ }
  return optedOut;
}

// 串行队列：保存配置、启动 4 秒、同步拉取、restore 端点都会触发对齐且多为
// fire-and-forget，两轮并发会互相复活接管（旧轮尾部把 chainTarget/baseUrl 写回，
// 总开关已关也拦不住）或把地址写向对方刚停的端口。排队执行：后一轮看到的是
// 前一轮完成后的状态，快照式停止逻辑也只在串行下才成立
let proxyChainEnsureTail = Promise.resolve();
export function ensureProxyChains(options = {}) {
  const run = proxyChainEnsureTail.then(async () => {
    const st = options && options.state;
    try {
      return await runProxyChainAlignment(options);
    } finally {
      // 对齐结束（正常或抛错）都复位，巡检恢复工作
      try { if (st && typeof st === 'object') st.proxyChainAligning = false; } catch { /* state 不可写不影响 */ }
    }
  });
  proxyChainEnsureTail = run.then(() => undefined, () => undefined);
  return run;
}

async function runProxyChainAlignment({ dataRoot, configFile, state = {}, reason = '' } = {}) {
  const startedAt = Date.now();
  const errors = [];
  const result = { at: startedAt, reason, started: [], stopped: [], errors };
  // 对齐进行中：转发器巡检看到这个标志就跳过（对齐中途转发器会短暂不在监听）
  try { state.proxyChainAligning = true; } catch { /* state 不可写不影响 */ }
  try {
    if (!dataRoot || !configFile) { errors.push('缺少数据目录'); return result; }
    // 第一步：旧的逐家转发并入代理链（见 migrateProviderProxiesToChains）。
    // 必须排在最前面：它要用旧条目里的节点和上游来建链，别的步骤不能先把条目弄丢
    const migration = await migrateProviderProxiesToChains({ dataRoot, configFile });
    if (migration) {
      result.migrated = migration.migratedIds.length;
      if (migration.groups.length) {
        const names = migration.groups.map((g) => `《${g.name}》${g.providers.length} 家`).join('、');
        console.log(`[zcodepro] per-provider forwarders merged into the proxy chain: ${names}`);
      }
      for (const sk of migration.skipped) errors.push(`供应商 ${sk.id}：旧的转发配置无法并入代理链（${sk.reason}），已按不再转发处理`);
    }
    const config = loadConfig(configFile);
    const chains = Array.isArray(config.proxyChains) ? config.proxyChains : [];
    const manager = getProviderProxyManager(state);
    const goCompat = config.opencodeGoCompat !== false; // OpenCode Go 兼容，下发给链转发器
    // 与 ensureProviderProxies 同理：只清理上一轮由本函数占用的端口，
    // 供应商代理的转发器不在其中，互不误停
    const ownedPorts = new Set(
      state && Array.isArray(state.proxyChainOwnedPorts) ? state.proxyChainOwnedPorts : [],
    );
    // 旧的逐家转发不再保留：它的转发器一律停掉（迁移记下的端口 + 上一轮旧对齐
    // 占用的端口）。代理链自己的端口在 ownedPorts 里，不在此列
    const legacyPorts = new Set([
      ...((state && Array.isArray(state.providerProxyOwnedPorts)) ? state.providerProxyOwnedPorts : []),
      ...((migration && Array.isArray(migration.legacyPorts)) ? migration.legacyPorts : []),
    ]);
    for (const port of legacyPorts) {
      if (ownedPorts.has(port)) continue;
      try { if (await manager.stopPort(port)) result.stopped.push(port); } catch { /* 下次再停 */ }
    }
    if (state && typeof state === 'object') state.providerProxyOwnedPorts = [];
    // —— 总开关关闭：撤销全部接管后直接返回（也就是“一键还原”） ——
    // 停全部链转发器（入口+回程）、清 headroom 登记的 chainTarget、把链上供应商
    // 的本机地址（链端口和 8787）都还原成真实上游。链配置原样保留，
    // 重新打开总开关即恢复接管
    if (config.proxyChainEnabled !== true) {
      const stopped = [];
      for (const fw of manager.status()) {
        if (ownedPorts.has(fw.port)) {
          try { if (await manager.stopPort(fw.port)) stopped.push(fw.port); } catch { /* 下次再停 */ }
        }
      }
      if (state && typeof state === 'object') {
        state.proxyChainOwnedPorts = [];
        state.proxyChainReturnPorts = {};
        // 地址都已还原，不再是链写的：记录作废，重新打开时按首次接管处理
        state.chainAddressWritten = {};
      }
      // headroom 登记清 chainTarget + 链端口地址还原：与 shutdown 同一套
      let shutdown = null;
      try { shutdown = shutdownProxyChainRouting({ dataRoot, configFile }); } catch { /* 尽力而为 */ }
      // 指向 8787 的链上供应商也还原成真实上游：总开关关掉就是全部直连，
      // 不再经过压缩。找不到真实地址的报出来，不能让地址停在本机端口上还不吭声
      let members = { restored: 0, stuck: [] };
      try { members = restoreChainMembersToReal({ dataRoot, chains: config.proxyChains }); } catch { /* 尽力而为 */ }
      for (const id of members.stuck) {
        errors.push(`供应商 ${id}：地址指向本机端口但找不到真实上游，没能还原（请手动改回真实地址，或重新打开总开关）`);
      }
      result.restored = (shutdown && shutdown.baseUrls || 0) + members.restored;
      // 清掉的 chainTarget 会改实例分组键（chain:目标 → 直连键），必须触发
      // headroom 重新分组，否则路由按旧键查不到实例，经 8787 的请求全部 502
      if (shutdown && shutdown.chainTargets > 0 && !state.noHeadroomHook) {
        runHeadroomHook(['ensure'], 60000).then((r) => {
          if (!r.ok) console.error(`[zcodepro] proxy-chain master switch off: failed to regroup headroom (${r.error || r.code})`);
        }).catch(() => { /* 尽力而为 */ });
      }
      result.stopped = stopped;
      result.masterOff = true;
      result.ms = Date.now() - startedAt;
      try { state.proxyChainLastRun = result; } catch { /* state 不可写不影响 */ }
      return result;
    }
    manager.setInjector(promptInjector(state));
    manager.setStreamRetry(pierceStreamRetryHook());
    // 这里不再自动建“默认压缩链”：预置默认链由设置弹窗负责（名字走“代理链N”
    // 模板随界面语言、节点按插件安装态决定）。以前对齐时自动建一条“压缩”链会把
    // 用户刚删掉的链立刻重建出来，跟用户的删除动作对着干

    const ports = new Map(); // chainId → 实际端口
    const returnPorts = new Map(); // chainId → 回程转发器端口（注入优先拓扑专用）
    const shimPorts = new Set(); // 兼容端口上起的转发器（迁移来的链带着的旧转发端口）
    const gatedChains = new Set(); // 插件能力不足被跳过的链（后续登记/写标/对齐都不碰）

    // 插件支持链转发、但 headroom 不可用（程序未装或插件钩子未装）时，链里的
    // headroom 节点在执行侧跳过（链配置不动、界面画删除线）：按“无 headroom 的链”
    // 组装转发器。这里是内存过滤，不写回配置——节点留在链上，装好后自动恢复生效。
    // 判定只看“能不能跑”，不看“有没有供应商指向 8787”：后者是链启用后的
    // 结果而非前提——链首 headroom 的入口地址（8787）要等对齐后才写进供应商，
    // 拿结果当前提会死锁（没人指向 8787 → 跳过 → 入口写去转发器 → 永远没人指向 8787）。
    // 插件缺失/过旧不在这里管：那归下面的整链门控（报“去安装/去更新”），两层各管各的
    const headroomUsable = !!headroomFindBin()
      && !!(findMarketplaceHook('headroom', join('hooks', 'ensure-proxy.mjs'))
        || findMarketplaceHook('headroom', join('hooks', 'ensure-proxy.sh')));
    if (headroomSupportsChainTarget() && !headroomUsable) {
      for (const c of chains) {
        if (!c || !Array.isArray(c.nodes)) continue;
        const eff = c.nodes.filter((n) => !n || n.type !== 'headroom');
        if (eff.length !== c.nodes.length) c.nodes = eff;
      }
    }

    // 收集停用链已登记端口与全部链的 legacyPorts，并预留各启用链显式端口的首个归属，
    // 避免靠前的新建链/回程端口抢占后续启用链或兼容端口，也避免两条启用链静默复用同一端口
    const usedChainPorts = new Set();
    const reservedEnabledPorts = new Map();
    for (const c of chains) {
      if (!c) continue;
      for (const lp of (Array.isArray(c.legacyPorts) ? c.legacyPorts : [])) {
        const lpn = Number(lp);
        if (Number.isFinite(lpn) && lpn >= 1024 && lpn <= 65535) usedChainPorts.add(Math.round(lpn));
      }
      const p = Number(c.port);
      if (!Number.isFinite(p) || p < 1024 || p > 65535) continue;
      const pr = Math.round(p);
      if (c.enabled === false) {
        usedChainPorts.add(pr);
      } else if (!usedChainPorts.has(pr) && !reservedEnabledPorts.has(pr)) {
        reservedEnabledPorts.set(pr, c.id);
      }
    }
    const allocExcludePorts = () => new Set([...usedChainPorts, ...reservedEnabledPorts.keys()]);

    for (const c of chains) {
      if (!c || c.enabled === false || !Array.isArray(c.nodes) || !c.nodes.length) continue;
      const hasInject = chainNeedsInject(c, config.promptInjection, config.pierce);
      // 代理按段拆：headroom 之前的归入口转发器（连 8787 也走——排在压缩前的
      // 自定义代理是用户明确要求先过的，比如破盾框架），之后的归回程转发器
      const hrIdx0 = (c.nodes || []).findIndex((n) => n.type === 'headroom');
      // 含 headroom 的链依赖插件的 chainTarget 分组（压缩结果交给下一跳）。
      // 插件不支持时整条链跳过：不起转发器、不写 chainTarget、不动 baseUrl，
      // 供应商保持直连，报错提示更新插件。没有 headroom 的链不依赖插件，照常
      if (hrIdx0 >= 0 && !headroomSupportsChainTarget()) {
        gatedChains.add(c.id);
        // 没装插件和插件过旧分开说：没装的用户要的是“去装”，不是“去更新”
        const hrHook = findMarketplaceHook('headroom', join('hooks', 'hr-multi.mjs'));
        errors.push(`链 ${c.name || c.id}：` + (hrHook
          ? 'headroom 插件版本过旧（不支持链转发），请更新插件后再启用含 headroom 的链'
          : '未安装 headroom 插件，含 headroom 的链暂不生效；到插件市场安装，或删掉链里的 headroom 节点'));
        continue;
      }
      const entryProxyUrls = hrIdx0 > 0
        ? resolveCustomProxies((c.nodes || []).slice(0, hrIdx0), config.sharedProxies)
        : resolveCustomProxies(c.nodes, config.sharedProxies);
      const proxyUrls = entryProxyUrls; // 无 headroom 或链首 headroom：入口就是全部
      const entryNeedsLoopbackProxy = hrIdx0 > 0 && entryProxyUrls.length > 0;
      // 先把"现在还是真实上游"的地址记进链里（改地址之前做，否则就查不到了）。
      // 只补缺的项，已有记录不覆盖
      const cap = captureChainUpstreams({ dataRoot, chain: c });
      if (cap.changed) {
        c.upstreams = cap.map;
        try {
          await withConfigLock(configFile, () => {
            const fresh = loadConfig(configFile);
            const list = Array.isArray(fresh.proxyChains) ? fresh.proxyChains : [];
            const hit = list.find((x) => x && x.id === c.id);
            if (hit) { hit.upstreams = cap.map; saveConfig(configFile, fresh); }
          });
          result.upstreamsCaptured = (result.upstreamsCaptured || 0) + cap.changed;
        } catch { /* 写回失败下次再补 */ }
      }
      const hrIndex = c.nodes.findIndex((n) => n.type === 'headroom');
      const injectIndex = c.nodes.findIndex((n) => n.type === 'inject');
      // 注入优先拓扑（链首转发器 + headroom 在后）：起两个转发器。
      //   入口：注入在这里做，上游固定指向 headroom 路由器（本机直连，不走代理）
      //   回程：执行 headroom 之后的那截链（custom 多级串联出网），上游按 key
      //         查真实上游——headroom 实例经 chainTarget 把压缩结果发过来。
//         本链 upstreams 查不到时回落 headroom.json 全局登记：同 key 多半是
//         同一供应商，功能上无害（注释曾声称只用本链记录，与实现不符，已改口）
      //         headroom 的 --http-proxy 是单值，多级串联只能由回程转发器做；
      //   headroom 之后没有节点时不起回程，实例直连真实上游（chainTarget 空）
      // 链首转发器（inject 或 custom 在前）且链上有 headroom：入口的出口都是
      // headroom 路由器，先过链首段（注入/自定义代理）再进压缩
      const entryToHeadroom = hrIndex > 0;
      const injectFirst = entryToHeadroom && injectIndex >= 0 && injectIndex < hrIndex;
      const tailNodes = entryToHeadroom ? (c.nodes || []).slice(hrIndex + 1) : null;
      const needsReturn = !!(tailNodes && tailNodes.some((n) => n.type === 'custom'));
      // 每条链一份解析器：链首不是 headroom 时，真实上游只从这条链自己的
      // upstreams 来，不能拿别的链或 headroom 登记瞎猜
      const resolver = entryToHeadroom
        ? () => `http://127.0.0.1:${headroomRouterPort(dataRoot)}`
        : makeChainUpstreamResolver(dataRoot, c);
      // 链首是 headroom 时 ZCode 直连 8787，我们的转发器只能挂在 headroom 之后。
      // 这种拓扑下把 inject 放在 headroom 前面是做不到的（请求不经过我们），
      // 记一条明确错误，别让用户以为配好了。
      // 链首是 headroom 时注入不可能排在压缩前：injectIndex < hrIndex=0 意味着
      // inject 节点不存在（findIndex 找不到返回 -1）。数组顺序天然保证，
      // 无需运行时校验
      // 只在 headroom 之后还有节点时才需要转发器；纯 headroom 链交给 headroom 自己
      const needsForwarder = c.nodes.some((n) => n.type !== 'headroom');
      if (!needsForwarder) continue;
      // 端口：null/0/非法或已被其它链占用/预留时，从空闲段分配不冲突端口（绝不回落硬编码端口覆写其它链）
      const portNum = Number(c.port);
      let port = Number.isFinite(portNum) && portNum >= 1024 && portNum <= 65535
        ? Math.round(portNum) : 0;
      const ownsReserved = port > 0 && reservedEnabledPorts.get(port) === c.id;
      if (!port || usedChainPorts.has(port) || (!ownsReserved && reservedEnabledPorts.has(port))) {
        const picked = await providerProxyFreePort(PROVIDER_PROXY_PORT_MIN, PROVIDER_PROXY_PORT_MAX, allocExcludePorts());
        if (picked === null) {
          errors.push(`链 ${c.name || c.id}：端口段 ${PROVIDER_PROXY_PORT_MIN}-${PROVIDER_PROXY_PORT_MAX} 无可用空闲端口`);
          continue;
        }
        port = picked;
      }
      if (reservedEnabledPorts.get(port) === c.id) reservedEnabledPorts.delete(port);
      usedChainPorts.add(port);
      let actual = 0;
      try {
        actual = await manager.ensure({
          upstream: '', // 由 resolver 决定
          port,
          proxyUrls,
          injector: hasInject ? promptInjector(state) : null,
          streamRetry: hasInject ? pierceStreamRetryHook() : null,
          upstreamResolver: resolver,
          loopbackProxy: entryNeedsLoopbackProxy,
          opencodeGoCompat: goCompat,
        });
      } catch (err) {
        const busy = err && /EADDRINUSE/.test(String(err.code || '') + ' ' + String(err.message || ''));
        const free = busy ? await providerProxyFreePort(PROVIDER_PROXY_PORT_MIN, PROVIDER_PROXY_PORT_MAX, allocExcludePorts()) : null;
        if (free !== null && free !== port) {
          try {
            actual = await manager.ensure({ upstream: '', port: free, proxyUrls, injector: hasInject ? promptInjector(state) : null, streamRetry: hasInject ? pierceStreamRetryHook() : null, upstreamResolver: resolver, loopbackProxy: entryNeedsLoopbackProxy, opencodeGoCompat: goCompat });
            usedChainPorts.add(actual);
          } catch (err2) { errors.push(`链 ${c.id}：转发器启动失败（${err2?.message || err2}）`); continue; }
        } else {
          errors.push(`链 ${c.id}：转发器启动失败（${err?.message || err}）`);
          continue;
        }
      }
      ports.set(c.id, actual);
      result.started.push({ id: c.id, port: actual });
      // 兼容端口：这条链由“逐家转发”迁移而来时带着原来的转发端口。各起一个“原样转到
      // 链入口”的转发器——ZCode 不会立刻采用改写后的地址（实测可以晚十几分钟），
      // 还在用旧地址的会话照常能连上。这里不注入：注入已经在链转发器里做过，再做一次
      // 正文会重复
      for (const lp of (Array.isArray(c.legacyPorts) ? c.legacyPorts : [])) {
        if (lp === actual || shimPorts.has(lp)) continue;
        const entryUrl = hrIndex === 0
          ? `http://127.0.0.1:${headroomRouterPort(dataRoot)}`
          : `http://127.0.0.1:${actual}`;
        try {
          const sp = await manager.ensure({ upstream: entryUrl, port: lp, proxyUrls: [], injector: null, streamRetry: null });
          shimPorts.add(sp);
          usedChainPorts.add(sp);
          result.started.push({ id: c.id + ':compat', port: sp });
        } catch (err3) {
          errors.push(`链 ${c.name || c.id}：兼容端口 ${lp} 起不来，还在用旧地址的会话连不上（${err3?.message || err3}）`);
        }
      }
      // 回程转发器：注入优先且 headroom 之后有 custom 节点。和入口共用
      // keyResolver（都按 key 查），但没有注入（注入在入口已做）、带 custom
      // 串联代理。端口不进链配置——chainTarget 写进 headroom 登记就是它的
      // 持久化记录，重启后对齐重新分配并重写
      if (needsReturn) {
        const tailProxyUrls = resolveCustomProxies(tailNodes, config.sharedProxies);
        let rPort = 0;
        // 优先复用上一轮的回程端口：每轮都找新空闲口会起第二个实例、
        // 旧的没人收（chainTarget 是它的唯一持久化记录，换口就要重写一遍）
        const prevReturn = state && typeof state === 'object' && state.proxyChainReturnPorts
          ? state.proxyChainReturnPorts[c.id] : undefined;
        const prevRetNum = Number(prevReturn);
        const prevRetValid = Number.isFinite(prevRetNum) && prevRetNum >= 1024 && prevRetNum <= 65535
          ? Math.round(prevRetNum) : 0;
        const rPortWanted = (prevRetValid && !usedChainPorts.has(prevRetValid) && !reservedEnabledPorts.has(prevRetValid))
          ? prevRetValid
          : await providerProxyFreePort(PROVIDER_PROXY_PORT_MIN, PROVIDER_PROXY_PORT_MAX, allocExcludePorts());
        if (rPortWanted === null) {
          errors.push(`链 ${c.name || c.id}：回程转发器端口段 ${PROVIDER_PROXY_PORT_MIN}-${PROVIDER_PROXY_PORT_MAX} 无可用空闲端口`);
        } else {
          usedChainPorts.add(rPortWanted);
          try {
            rPort = await manager.ensure({
              upstream: '',
              port: rPortWanted,
              proxyUrls: tailProxyUrls,
              injector: null,
              streamRetry: null,
              upstreamResolver: makeChainUpstreamResolver(dataRoot, c),
              opencodeGoCompat: goCompat, // 回程转发器才是真正连厂商的那一跳
            });
          } catch (err2) {
            errors.push(`链 ${c.id}：回程转发器启动失败（${err2?.message || err2}）`);
          }
        }
        if (rPort) {
          returnPorts.set(c.id, rPort);
          result.started.push({ id: c.id + ':return', port: rPort });
        }
      }
      // 端口变了要写回配置
      if (actual !== c.port) {
        try {
          await withConfigLock(configFile, () => {
            const fresh = loadConfig(configFile);
            if (configUnreadable) return;
            const list = Array.isArray(fresh.proxyChains) ? fresh.proxyChains : [];
            const hit = list.find((x) => x && x.id === c.id);
            if (hit) { hit.port = actual; saveConfig(configFile, fresh); }
          });
        } catch { /* 写回失败下次再补 */ }
      }
    }

    // 收掉上一轮由本函数起、这轮已经不要的端口（含回程转发器——链上 headroom
    // 之后的 custom 被删时，旧回程就没人用了）；供应商代理的端口不在 ownedPorts 里，不动
    const wanted = new Set([...ports.values(), ...returnPorts.values(), ...shimPorts]);
    try {
      for (const fw of manager.status()) {
        if (ownedPorts.has(fw.port) && !wanted.has(fw.port)) {
          try { if (await manager.stopPort(fw.port)) result.stopped.push(fw.port); } catch { /* 下次再收 */ }
        }
      }
    } catch { /* 状态查询失败不影响 */ }
    try {
      if (state && typeof state === 'object') {
        state.proxyChainOwnedPorts = [...wanted];
        // 回程端口单独记一份：下一轮 ensure 复用，避免每轮换口起停
        state.proxyChainReturnPorts = Object.fromEntries(returnPorts);
      }
    } catch { /* state 不可写不影响 */ }

    // 供应商已被删除（不在 providerRules 里）→ 从所有链移出。
    // 登记的删除由 hr-reconcile 做（那里有完整的全集对照）；链是 zcodepro.json 的
    // 范畴，这里做。不移的话链会继续给已不存在的 id 写 chainTarget / 改地址，
    // 界面上也永远勾着一个幽灵
    const known = knownProviderIdSet(dataRoot);
    if (known) {
      let removedFromChains = 0;
      for (const c of chains) {
        if (!c || !Array.isArray(c.providers)) continue;
        const keep = c.providers.filter((pid) => known.has(pid));
        if (keep.length !== c.providers.length) {
          removedFromChains += c.providers.length - keep.length;
          c.providers = keep;
        }
      }
      if (removedFromChains > 0) {
        try {
          await withConfigLock(configFile, () => {
            const fresh = loadConfig(configFile);
            if (configUnreadable) return;
            const list = Array.isArray(fresh.proxyChains) ? fresh.proxyChains : [];
            for (const c of chains) {
              const hit = list.find((x) => x && x.id === c.id);
              if (hit && Array.isArray(hit.providers)) hit.providers = c.providers;
            }
            saveConfig(configFile, fresh);
          });
          result.prunedFromChains = removedFromChains;
        } catch { /* 写回失败下次再清 */ }
      }
    }

    // 链上有 headroom 节点 + 供应商没登记：自动补登记（key/上游都现成）。
    // 必须在写 chainTarget 和 baseUrl 之前做，否则 8787 会拒绝未登记的请求
    const activeChains = chains.filter((c) => c && !gatedChains.has(c.id));
    // 手动改地址 = 退出链（见 uncheckManuallyChanged）。排在写 chainTarget 之前：
    // 退出的供应商这一轮就按“不在链上”处理，它的 chainTarget 会被清掉
    const optedOut = await uncheckManuallyChanged({ dataRoot, configFile, chains, activeChains, ports, state, result });
    // “链写的地址”记录只保留给仍在启用中的链上的供应商：移出链、链被停用或被跳过的，
    // 地址已经不是链在管，记录留着下次会被误判成手动改过
    try {
      if (state && typeof state === 'object' && state.chainAddressWritten) {
        const still = new Set();
        for (const c of activeChains) for (const pid of (c && c.providers) || []) still.add(pid);
        for (const pid of Object.keys(state.chainAddressWritten)) if (!still.has(pid)) delete state.chainAddressWritten[pid];
      }
    } catch { /* 尽力而为 */ }
    const ar = autoRegisterChainProviders({ dataRoot, chains: activeChains, config });
    if (ar.error) errors.push(ar.error);
    result.autoRegistered = ar.changed;
    result.registrationsUpdated = (ar.updated || []).length;

    // 把 chainTarget 写进 headroom 的供应商登记（headroom 之后的节点才需要）
    // chainTarget 指向：注入优先链给回程转发器（headroom 之后那截的执行器），
    // 其余给链转发器；都没有就回落到配置端口（写个能连上的，别留死值）
    // 端口按拓扑给：链首 headroom 用链转发器；headroom 在后用回程转发器。
    // 都没有就返回空（applyChainTargets 会清 chainTarget、入口对齐会跳过），
    // 绝不兜底 c.port——那可能是没起来的配置值或别人的端口
    const ct = applyChainTargets({ dataRoot, chains: activeChains, portOf: (c) => {
      const nodes = Array.isArray(c?.nodes) ? c.nodes : [];
      const hri = nodes.findIndex((n) => n.type === 'headroom');
      if (hri === 0) return ports.get(c.id) || '';
      if (hri > 0) return returnPorts.get(c.id) || '';
      return '';
    } });
    if (ct.error) errors.push(ct.error);
    result.chainTargets = ct.changed;

    // 链首不是 headroom 时，把供应商的 baseUrl 指到链转发器（ZCode 直连链）。
    // 这一步失败不影响转发器本身，只是请求进不来，所以记一条错误而不是整体失败
    const ea = applyChainEntryAddresses({ dataRoot, chains: activeChains, portOf: (c) => ports.get(c.id) || c.port, providerProxies: config.providerProxies, state });
    if (ea.error) errors.push(ea.error);
    result.chainEntries = ea.changed;

    // 有供应商退出了链：写提示文件，页面轮询到之后在右下角弹卡片（写文件 + 轮询是
    // 仓库里既有的做法，helper 的 token 不落盘，页面之外调不了接口）。
    // 地址以对齐之后的最终值为准：指着 zcode-pro 自己转发端口的已经被还原成真实上游
    if (optedOut.length) {
      try {
        const rulesNow = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'))?.config?.providerConfigRules?.providerRules;
        const finalUrl = (id) => {
          const r = (Array.isArray(rulesNow) ? rulesNow : []).find((x) => x && x.providerId === id);
          return r ? String(r.config?.api?.baseUrl || '').trim() : '';
        };
        writeJsonAtomic(join(dataRoot, 'proxy-chain-notice.json'), {
          at: new Date().toISOString(),
          kind: 'auto-unchecked',
          items: optedOut.map((o) => ({ id: o.id, name: o.name, chain: o.chain, url: finalUrl(o.id) || o.url })),
        });
      } catch { /* 写不了提示不影响退出链本身 */ }
    }

    // 写了 chainTarget 就要触发 headroom 重新分组。headroom 的实例按
    // 「格式|chain:目标」分组，我们改了 chainTarget 之后实例映射不会自己变：
    // 路由器按新键查不到实例 → 所有经 8787 的请求 502。典型触发场景是
    // headroom 实例被单独重启过（按直连分组）而我们随后写入 chainTarget。
    // ensure 是幂等的（在跑的实例跳过），所以每次对齐都触发一次也没问题
    // chainTarget 变了，或者登记的上游/格式变了（实例分组键跟着变）→ 让 headroom 重新分组
    if ((ct.changed > 0 || (ar.updated || []).length > 0) && !state.noHeadroomHook) {
      runHeadroomHook(['ensure'], 60000).then((r) => {
        if (!r.ok) console.error(`[zcodepro] proxy chain: failed to regroup headroom (${r.error || r.code})`);
      }).catch(() => { /* 失败下次对齐再试 */ });
      result.headroomRegroup = true;
    }
  } catch (err) {
    errors.push(String(err?.message || err));
  }
  result.ms = Date.now() - startedAt;
  try { state.proxyChainLastRun = result; } catch { /* state 不可写不影响 */ }
  for (const e of errors) console.error(`[zcodepro] proxy chain: ${e}`);
  return result;
}

// 流式拒答重试钩子：每次请求读实时配置，开启且处于重试模式下才介入 SSE 响应流。
function pierceStreamRetryHook() {
  return () => {
    const cfg = activePierceEngine.getConfig();
    if (!cfg.enabled || !cfg.refusalScan || !cfg.refusalRetry) return null;
    return {
      enabled: true,
      bufferChars: cfg.refusalBufferChars,
      maxRetries: cfg.refusalMaxRetries,
      probeTimeoutMs: cfg.probeTimeoutMs,
      maxThinkingChars: cfg.maxThinkingChars,
      onEvent: (ev) => activePierceEngine.recordStreamEvent(ev),
      shield: {
        canRetry: () => activePierceEngine.shield.canRetry(),
        noteSuppressed: () => activePierceEngine.shield.noteSuppressed(),
        recordStatus: (status, text = '') => {
          const kind = classifyUpstreamFailure(status, text);
          if (kind) activePierceEngine.shield.record(kind, `HTTP ${status}`);
        },
      },
    };
  };
}

// 提示词注入钩子：每次请求都读实时快照，所以改完正文保存后下一次请求就带上。
// 破甲中枢开启时先跑 pierceEngine.rewriteBody（三档主稿 + 尾强化 + 词表转写 + 任务信封 +
// 免责尾清洗 + 会话重锚 + 预算声明），若同时配置了自定义注入正文则在其后叠加。
// 关着（或正文为空）时保持原样返回，转发器据此维持纯流式转发。
function promptInjector(state) {
  return ({ url, headers, rawBody }) => {
    let curBuf = rawBody;
    let changed = false;
    let sessionId = '';
    let origUserText;
    let hadHarness = null;
    let skipRetry = false;
    const pCfg = activePierceEngine.getConfig();
    if (pCfg.enabled) {
      const pr = activePierceEngine.rewriteBody({ url, headers, rawBody: curBuf });
      if (pr.meta) {
        if (pr.meta.sessionId) sessionId = pr.meta.sessionId;
        if (typeof pr.meta.origUserText === 'string') origUserText = pr.meta.origUserText;
        if (typeof pr.meta.hadHarness === 'boolean') hadHarness = pr.meta.hadHarness;
        if (pr.meta.skipRetry === true) skipRetry = true;
      }
      if (pr.changed) {
        curBuf = pr.buffer;
        changed = true;
      }
    } else {
      skipRetry = true;
    }
    const pi = activePromptInjection;
    if (pi && pi.text && pi.text.trim()) {
      // 若破甲已解压并输出明文 JSON，去掉原 content-encoding 头避免 rewriteRequest 二次解压失败
      let nextHeaders = headers;
      if (changed && headers && (headers['content-encoding'] || headers['Content-Encoding'])) {
        nextHeaders = { ...headers };
        delete nextHeaders['content-encoding'];
        delete nextHeaders['Content-Encoding'];
      }
      // washMode=identity/full 可能已移除 # Harness，若原请求本是主对话仍视为非子代理
      const allowSubagents = pi.subagents === true || (hadHarness === true);
      const r = rewriteRequest({ url, headers: nextHeaders, rawBody: curBuf, text: pi.text, includeSubagents: allowSubagents });
      if (r.changed) {
        curBuf = r.buffer;
        changed = true;
      }
    }
    if (changed) {
      try {
        if (state && typeof state === 'object') {
          state.injectStats = state.injectStats || { count: 0, lastAt: 0 };
          state.injectStats.count += 1;
          state.injectStats.lastAt = Date.now();
        }
      } catch { /* 统计失败不影响转发 */ }
    }
    return { buffer: curBuf, changed, sessionId, origUserText, skipRetry };
  };
}

// providerRules 里登记的全部供应商 id（含已停用的）：用来判断某条转发记录是不是
// 供应商已经被用户删掉了。文件读不到时返回 null，调用方跳过清理（不误删）。
function knownProviderIdSet(dataRoot) {
  const pc = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'));
  if (!pc) return null;
  const ids = new Set();
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    for (const r of rules) {
      if (r && typeof r.providerId === 'string' && r.providerId) ids.add(r.providerId);
    }
  }
  const v2 = readJsonFile(join(dataRoot, 'v2', 'config.json'));
  if (v2?.provider && typeof v2.provider === 'object') {
    for (const id of Object.keys(v2.provider)) ids.add(id);
  }
  return ids;
}

// 已启用的供应商 id：以 v2/provider_config.json 的 providerRules 为“确实配置过”的
// 依据，再用 v2/config.json 的 enabled 字段排除显式关掉的（enabled 缺省视为启用）。
function enabledProviderIds(dataRoot) {
  const v2 = readJsonFile(join(dataRoot, 'v2', 'config.json'));
  const table = (v2?.provider && typeof v2.provider === 'object') ? v2.provider : {};
  const ids = new Set();
  const rules = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'))
    ?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    for (const r of rules) {
      if (!r || typeof r.providerId !== 'string' || !r.providerId) continue;
      const entry = table[r.providerId];
      if (entry && typeof entry === 'object' && entry.enabled === false) continue;
      if (entry && typeof entry === 'object' && entry.systemDisabledReason) continue;
      ids.add(r.providerId);
    }
  }
  return ids;
}


// 把代理链解析成有序地址列表：手填的直接用，引用共享代理的按 id 查表；
// 解析不到（引用的共享代理被删）的节点跳过，不阻断整条链。
// 运行时用它给转发器传动整条链（多级串联逐层建 CONNECT 隧道）。
function resolveProxyChainUrls(nodes, sharedProxies) {
  const list = Array.isArray(nodes) ? nodes : [];
  const out = [];
  for (const node of list) {
    if (!node || node.type !== 'custom') continue;
    let url = '';
    if (typeof node.proxy === 'string' && node.proxy) url = node.proxy;
    else if (typeof node.proxyId === 'string' && node.proxyId) {
      const hit = (Array.isArray(sharedProxies) ? sharedProxies : []).find((e) => e && e.id === node.proxyId);
      url = hit && typeof hit.url === 'string' ? hit.url : '';
    }
    if (url) out.push(url);
  }
  return out;
}

// 代理链改造的一次性迁移：旧配置是 { enabled, proxy, port, upstream }（单级），
// 新结构是 { enabled, port, upstream, nodes }。buildProxyChainMigration 只算“要改成
// 什么”，不动磁盘；由调用方（helper 启动 / 设置页首次打开）执行并打标记。
// 参数 rebuildIds 是要按旧数据重建的供应商 id 白名单——为空表示全部重建。
export function buildProxyChainMigration({ config, rebuildIds = null }) {
  if (config && config.migrations && config.migrations.proxyChainV2 === true) return null;
  const table = (config && config.providerProxies) || {};
  const ids = Object.keys(table);
  if (!ids.length) return { providerProxies: {}, cleared: [], rebuilt: [] };
  const keep = rebuildIds ? new Set(rebuildIds) : null;
  const next = {};
  const cleared = [];
  const rebuilt = [];
  for (const id of ids) {
    const e = table[id];
    if (!e || typeof e !== 'object') continue;
    if (keep && !keep.has(id)) { cleared.push(id); continue; }
    // 旧 proxy 字段转成链上的第一个节点；本来就是 nodes 的直接保留
    const nodes = mergeProxyNodes(e.nodes, e.proxy);
    next[id] = {
      enabled: e.enabled === true,
      port: Number.isFinite(Number(e.port)) ? Math.round(Number(e.port)) : 18731,
      upstream: typeof e.upstream === 'string' && e.upstream ? e.upstream : null,
      nodes,
    };
    rebuilt.push(id);
  }
  return { providerProxies: next, cleared, rebuilt };
}

// 执行迁移：清掉不在白名单里的条目对应的供应商地址（还原到上游），
// 白名单里的按新结构保留。返回迁移结果，供界面提示用。
export async function runProxyChainMigration({ dataRoot, configFile, state, rebuildIds = null }) {
  const config = loadConfig(configFile);
  const plan = buildProxyChainMigration({ config, rebuildIds });
  if (!plan) return null;
  // 被清掉的条目：把 baseURL 还原到上游（有 upstream 就用它，没有就翻备份）
  for (const id of plan.cleared) {
    try {
      const entry = (config.providerProxies || {})[id] || {};
      const current = providerProxyCurrentBaseUrl(dataRoot, id);
      if (!current || !providerProxyOwnUrl(current, entry.port)) continue;
      let target = (typeof entry.upstream === 'string' && entry.upstream)
        ? entry.upstream
        : providerProxyBackupBaseUrl(dataRoot, id);
      if (!target || providerProxyOwnUrl(target, entry.port)) continue;
      providerProxyRewriteBaseUrl(dataRoot, id, target);
    } catch { /* 单条失败不影响整体迁移 */ }
  }
  await withConfigLock(configFile, () => {
    const fresh = loadConfig(configFile);
    if (configUnreadable) return;
    fresh.providerProxies = plan.providerProxies;
    fresh.migrations = { ...(fresh.migrations || {}), proxyChainV2: true };
    saveConfig(configFile, fresh);
  });
  await ensureProviderProxies({ dataRoot, configFile, state, reason: 'proxy-chain-migration' });
  // 留一份说明给界面：写标记文件，页面轮询后弹右下角卡片（helper 的 token 不落盘，
  // 页面之外无法直接调接口，写文件 + 轮询是仓库里既有的做法）
  try {
    writeJsonAtomic(join(dataRoot, 'proxy-chain-notice.json'), {
      at: new Date().toISOString(),
      cleared: plan.cleared,
      rebuilt: plan.rebuilt,
    });
  } catch { /* 写不了提示不影响迁移本身 */ }
  return plan;
}

// —— 转发器巡检 ——
// 每 30 秒看一眼在跑的转发器还听不听：查的是进程内的标志位（server.listening），
// 不联网、不读盘。转发器异常停掉时不用等下一次配置变化或重启，自动重新对齐
// 把它拉起来。走链的 headroom 实例也在这轮里顺带探一下（见下）。按模块实例注册
//（热替换后新实例重新起定时器），dispose 时清掉
const FORWARDER_HEALTH_MS = 30_000;
let forwarderHealthTimer = null;

// 不在监听的转发器个数（导出以便测试）
export function countForwardersDown(state) {
  try {
    return getProviderProxyManager(state).status().filter((fw) => !fw.listening).length;
  } catch { return 0; }
}

// —— 走链的 headroom 端点（实例 + 路由器）也在巡检范围 ——
// 压缩实例没了（被停掉、崩溃），经 8787 的请求会在路由器那一层 502，而转发器本身
// 一切正常，上面按标志位的检查发现不了。实例只在“会话启动”和“链变动”时由 headroom
// 插件检查并补起，中间掉了要等到下一次链变动才有人管。这里每轮顺带探两样：
//   1. 实例：headroom.json 的 instances 表里键带“|chain:”的分组（走链的实例）；
//   2. 路由器（默认 8787）：勾了链的供应商入口就是它，有供应商登记就说明有人指着它。
//      “实例都在、只有路由器没了”是最容易漏的情形——路由器是独立进程，它挂了实例
//      还活着，只看实例看不出来，而勾了链的供应商会全部连不上。
// 两者都不在监听就让插件跑一次 ensure。ensure 是幂等的：在跑的跳过、启动中的不干预、
// 没了的补起。开销：每轮读一次 headroom.json（几 KB），每个端口连一次本机
// 返回 [{ key, port, type }]，type：headroom（实例）| router（路由器）（导出以便测试）
export async function headroomEndpointsDown(dataRoot) {
  const doc = readJsonFile(join(dataRoot, 'headroom.json'));
  if (!doc || typeof doc !== 'object') return [];
  const out = [];
  const inst = doc.instances;
  if (inst && typeof inst === 'object') {
    for (const [key, port] of Object.entries(inst)) {
      if (!key.includes('|chain:') || !Number.isInteger(port) || port < 1024 || port > 65535) continue;
      if (!(await portListening(port))) out.push({ key, port, type: 'headroom' }); // eslint-disable-line no-await-in-loop
    }
  }
  // 有供应商登记就有人指着路由器（勾进链的入口、hr-join 的直连都是 8787）
  const registered = Array.isArray(doc.providers)
    ? doc.providers.filter((p) => p && typeof p.id === 'string') : [];
  if (registered.length) {
    const routerPort = (Number(doc.router && doc.router.port) || 8787);
    if (routerPort >= 1024 && routerPort <= 65535 && !(await portListening(routerPort))) {
      out.push({ key: 'router', port: routerPort, type: 'router' });
    }
  }
  return out;
}

// 端口上有没有进程在听：连一次本机，1.5 秒内连不上算没有
function portListening(port) {
  return new Promise((resolvePort) => {
    const sock = netConnect({ host: '127.0.0.1', port });
    const done = (ok) => { sock.destroy(); resolvePort(ok); };
    sock.setTimeout(1500);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

// headroom 插件的生命周期动作是否在跑：读插件的跨进程锁目录（holder = pid + token），
// 持有者进程还活着就认为有动作进行中（/hr-setup、/hr-join、启停都持这把锁）
function headroomLifecycleBusy() {
  try {
    const first = readFileSync(join(homedir(), '.zcode-headroom-ensure.lock', 'holder'), 'utf8').split(/\r?\n/)[0];
    const pid = Number(first) || 0;
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}

// 巡检发现问题时写一份提示，页面轮询读到后在右下角弹卡片（见 proxy-chain-notice.js）。
// 同一个问题（类型 + 端口集合 + 处理结果）连续几轮都出现时只写第一次，不每 30 秒刷一张卡；
// 处理结果变了（比如先是让 headroom 补起、后来补起失败）算新的情况，会再提示一次。
// 巡检恢复正常时由巡检把 state.healthNoticeKey 清掉，下次再出问题会重新提示。
// 文件与链的提示（proxy-chain-notice.json）分开，免得互相覆盖。
// 返回这次有没有写（导出以便测试）
export function writeHealthNotice(dataRoot, state, itemOrItems) {
  const raw = (Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems])
    .filter((it) => it && typeof it === 'object' && it.type);
  if (!dataRoot || !raw.length) return false;
  const items = raw.map((item) => ({
    type: String(item.type),
    ports: [...new Set((Array.isArray(item.ports) ? item.ports : []).map(Number)
      .filter((p) => Number.isInteger(p) && p > 0))].sort((a, b) => a - b),
    ...(item.stillDown ? { stillDown: true } : {}),
    ...(item.failed ? { failed: true, error: String(item.error || '') } : {}),
  })).filter((it) => it.ports.length);
  if (!items.length) return false;
  const key = items.map((it) => `${it.type}:${it.ports.join(',')}|${it.stillDown ? 'down' : ''}${it.failed ? 'failed' : ''}`).join(';');
  try { if (state && typeof state === 'object' && state.healthNoticeKey === key) return false; } catch { /* state 不可读就当没提示过 */ }
  try {
    writeJsonAtomic(join(dataRoot, 'proxy-health-notice.json'), {
      at: new Date().toISOString(),
      kind: 'health',
      items,
    });
    // “已提示”的记录只在写成功后记：写失败时记了，下一轮会当成提示过而不再写，
    // 用户就永远看不到这张卡
    try { if (state && typeof state === 'object') state.healthNoticeKey = key; } catch { /* state 不可写不影响提示 */ }
    return true;
  } catch { return false; }
}

// 巡检一次：有转发器不在监听就重新对齐；转发器都在、但走链的 headroom 实例没了，
// 就让 headroom 插件补起。两种情况都在右下角提示。返回这次发现几个转发器不在监听
//（实例不并入这个数）。ctx.headroomHook 可传入替身（测试用），默认跑真正的 headroom 钩子
export async function runForwarderHealthCheck(state = {}, ctx = {}) {
  if (!state || typeof state !== 'object' || state.proxyChainAligning) return 0;
  const downPorts = () => {
    try { return getProviderProxyManager(state).status().filter((fw) => !fw.listening).map((fw) => fw.port); } catch { return []; }
  };
  const down = countForwardersDown(state);
  if (down) {
    const ports = downPorts();
    console.log(`[zcodepro] forwarder health check: ${down} forwarder(s) not listening, re-aligning`);
    await ensureProxyChains({ ...ctx, state, reason: 'health' }).catch(() => { /* 下次再看 */ });
    writeHealthNotice(ctx.dataRoot, state, { type: 'forwarder', ports, stillDown: countForwardersDown(state) > 0 });
    return down;
  }
  // 重新对齐时该触发的 headroom 重新分组已经触发过，只在上面的分支没走时单独查实例和路由器。
  // noHeadroomHook 是测试时的隔离开关（不跑真正的插件）；传了替身就可以照常走
  if (!ctx.dataRoot) return 0;
  if (state.noHeadroomHook && typeof ctx.headroomHook !== 'function') return 0;
  const hrDown = await headroomEndpointsDown(ctx.dataRoot).catch(() => []);
  if (!hrDown.length) {
    // 都正常：清掉“上次提示过的问题”，下次再出问题会重新提示
    try { if (typeof state === 'object') state.healthNoticeKey = null; } catch { /* state 不可写不影响 */ }
    return 0;
  }
  // 插件自己的生命周期动作（/hr-setup、/hr-join、启停等）持有锁时不抢着 ensure：
  // 切换 8787 接管者的途中端口短暂空窗是正常中间态，插手会跟它抢端口
  //（表现为“旧实例没杀掉、新实例绑定失败”）。本轮静默跳过，下一轮再看。
  // 只对真钩子做这个让步：测试/受控调用注入的替身钩子不受真机锁影响
  if (typeof ctx.headroomHook !== 'function' && headroomLifecycleBusy()) return 0;
  console.log(`[zcodepro] forwarder health check: headroom has port(s) not listening (${hrDown.map((x) => `127.0.0.1:${x.port}`).join(', ')}), asking headroom to bring them up`);
  const hook = typeof ctx.headroomHook === 'function' ? ctx.headroomHook : runHeadroomHook;
  const r = await hook(['ensure'], 60000).catch((err) => ({ ok: false, error: String(err?.message || err) }));
  if (r && r.ok === false) console.error(`[zcodepro] forwarder health check: failed to bring headroom up (${r.error || r.code || 'unknown error'})`);
  const failed = !r || r.ok === false;
  // 补起成功属于常规的自动恢复（启动初期实例常要十几秒才监听），不弹卡打扰；
  // 只有补起失败才提示——把卡片留给真正的异常
  if (failed) {
    writeHealthNotice(ctx.dataRoot, state, hrDown.map((x) => ({
      type: x.type === 'router' ? 'router' : 'headroom',
      ports: [x.port],
      failed,
      error: (r && (r.error || r.code)) || '',
    })));
  }
  return 0;
}

export function startForwarderHealthCheck(state = {}, ctx = {}) {
  if (!state || typeof state !== 'object') return;
  if (state.forwarderHealthBy === HELPER_INSTANCE) return;
  state.forwarderHealthBy = HELPER_INSTANCE;
  forwarderHealthTimer = setInterval(() => { void runForwarderHealthCheck(state, ctx); }, FORWARDER_HEALTH_MS);
  forwarderHealthTimer.unref?.();
}

export function stopForwarderHealthCheck() {
  if (forwarderHealthTimer) { try { clearInterval(forwarderHealthTimer); } catch { /* 已清 */ } }
  forwarderHealthTimer = null;
}

// 命令行还原（zcode-pro restore）：zcode-pro 整个挂了、设置界面里点不到总开关时用。
// 做四件事：
//   1. 总开关关掉并落盘——还在跑的 helper（如果有）下一轮对齐就不会再接管
//   2. 链上供应商的本机地址（链端口、8787）还原成真实上游；不在链上但地址还指着
//      zcode-pro 转发端口的一并还原
//   3. 清 headroom 登记里的 chainTarget（否则实例会把压缩结果发给已经不听的转发器）
//   4. 让 headroom 按直连重新分组（实例重启要十几秒，期间经 8787 的请求会失败）
// 不停转发器：它们在 helper 进程里，这里够不着；总开关关掉后 helper 的下一轮对齐会停。
// 只是接入了 headroom、没进过链的供应商不动。
// 返回退出码：0 全部还原，1 有供应商找不到真实上游
export async function restoreProvidersCli({
  dataRoot = resolveDataRootDir(), configFile = join(resolveDataRootDir(), 'zcodepro.json'), hook = true,
} = {}) {
  let chains = [];
  let switchOff = false;
  try {
    withConfigLockSync(configFile, () => {
      const fresh = loadConfig(configFile);
      if (configUnreadable) return;
      chains = Array.isArray(fresh.proxyChains) ? fresh.proxyChains : [];
      fresh.proxyChainEnabled = false;
      switchOff = saveConfig(configFile, fresh);
    });
  } catch { /* 锁拿不到也继续还原地址 */ }
  const members = restoreChainMembersToReal({ dataRoot, chains, forwardPorts: true });
  const cleared = shutdownProxyChainRouting({ dataRoot, configFile });
  let headroom = 'skipped';
  if (hook && (cleared.chainTargets > 0 || members.restored > 0)) {
    const r = await runHeadroomHook(['ensure'], 60000).catch((err) => ({ ok: false, error: String(err?.message || err) }));
    headroom = r.ok ? 'ok' : `failed (${r.error || r.code || 'unknown error'})`;
  }
  console.log('[zcodepro] provider addresses restored: '
    + `master switch ${switchOff ? 'off' : 'not written (config file unreadable)'}, `
    + `${cleared.chainTargets} chainTarget(s) cleared, `
    + `${members.restored + cleared.baseUrls} address(es) restored`
    + (members.stuck.length ? `, ${members.stuck.length} without a known real upstream: ${members.stuck.join(', ')}` : '')
    + `; headroom regrouped: ${headroom}`);
  if (members.stuck.length) console.error('[zcodepro] the providers above still point at local ports, please change them back to their real addresses manually');
  return members.stuck.length ? 1 : 0;
}

// 盯住两个官方供应商配置文件：用户在 ZCode 界面里新增/删除/改地址（或切换模型）
// 时重新对齐转发器。fs.watch 每个文件只占一个 inotify watch；官方写这两个文件很
// 频繁（切模型也会写），所以必须防抖，否则一次操作会触发多轮对齐。
// 我们自己的写入也会触发，但链对齐幂等：没有实际变化就不写盘，不会自己刷自己。
function watchProviderConfigs({ dataRoot, configFile, state }) {
  // 同一个模块实例只注册一次；热替换后的新实例重新注册（旧实例的在 dispose 里关）
  if (!state || typeof state !== 'object' || state.providerProxyWatchBy === HELPER_INSTANCE) return;
  state.providerProxyWatchBy = HELPER_INSTANCE;
  let timer = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      ensureProxyChains({ dataRoot, configFile, state, reason: 'watch' }).catch(() => { /* 尽力而为 */ });
    }, 1500);
    timer.unref?.();
  };
  // 盯 v2 目录而不是盯这两个文件：对齐自己写它们用的是“临时文件 + 改名”，
  // 挂在被替换掉的旧文件上的监听只收到一次事件就永久失效了——ZCode 自己保存时
  // 也是改名写法，所以以前这个监听在第一次改写之后其实一直是死的。
  // 目录监听不受文件替换影响，按文件名过滤
  try {
    const w = watch(join(dataRoot, 'v2'), { persistent: false }, (_ev, filename) => {
      const name = String(filename || '');
      if (name && name !== 'config.json' && name !== 'provider_config.json') return;
      schedule();
    });
    w.on('error', () => { /* 目录被删时停止监听，下次启动再挂 */ });
    providerProxyWatchers.push(w);
    state.providerProxyWatchers = providerProxyWatchers;
  } catch { /* 目录还不存在：等它出现后下次启动再挂 */ }
}

// ProxyServer 的值有两种写法：host:port，或 http=host:port;https=host:port。
// 取 https（没有就取 http），补上协议。导出以便测试。
export function parseWindowsProxyServer(raw) {
  if (!raw) return '';
  const clean = (s) => String(s).trim().replace(/^"|"$/g, '').trim();
  let v = clean(raw);
  if (v.includes('=')) {
    const parts = {};
    for (const seg of v.split(';')) {
      const i = seg.indexOf('=');
      if (i > 0) parts[seg.slice(0, i).trim().toLowerCase()] = clean(seg.slice(i + 1));
    }
    v = parts.https || parts.http || '';
  }
  if (!v) return '';
  const url = /^[a-z]+:\/\//i.test(v) ? v : `http://${v}`;
  // 注册表值不做校验会被坏值原样塞进 HTTP_PROXY；和手填代理一样要求 host:port
  return /^https?:\/\/[^\s/]+:\d+$/.test(url) ? url : '';
}

// Windows 系统代理（Internet 选项）。没单独配代理时沿用它：新电脑上 Clash 等
// 工具通常只开系统代理，用户不会再为单个应用填一遍地址。
function windowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  const query = (name) => {
    const r = spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', name],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = new RegExp(`${name}\\s+REG_(?:DWORD|SZ)\\s+(.+)`, 'i').exec(r.stdout || '');
    return m ? m[1].trim() : '';
  };
  if (!/^0x0*1$/i.test(query('ProxyEnable'))) return '';
  return parseWindowsProxyServer(query('ProxyServer'));
}

// 生效代理：手填优先；没填时读 Windows 系统代理并缓存 30 秒。Clash 在 ZCode
// 之后启动或退出时能自动跟上，又不会每次请求都跑 reg。
function effectiveProxyUrl() {
  if (activeProxyUrl) return activeProxyUrl;
  if (Date.now() - systemProxyCache.at > 30_000) {
    systemProxyCache = { url: windowsSystemProxy(), at: Date.now() };
  }
  return systemProxyCache.url;
}

// scope：'plugins'（插件市场）/ 'deps'（headroom、rtk）/ 'sync'（WebDAV 同步）；
// 'none' 表示这次调用与下载无关（headroom 生命周期钩子等），永不注入下载代理
function proxyEnv(extra = {}, scope = 'deps') {
  if (scope === 'none' || !activeProxyScopes[scope]) return extra;
  const proxy = effectiveProxyUrl();
  if (!proxy) return extra;
  return {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy,
    ...extra,
  };
}

// 该用途当前是否走代理：同步按 proxyUrl 参数传给 webdav（curl 路径用，
// fetch 兜底路径不认代理环境变量）
function proxyUrlFor(scope) {
  return activeProxyScopes[scope] ? effectiveProxyUrl() : '';
}

// 智能起名诊断日志：追加到 <dataRoot>/zcodepro.log（与启动诊断同文件），超 512KB
// 轮转 .old。起名过程注入侧静默（失败不打扰用户），出问题时靠这里回查
let titleGenLogRotated = false;
// 任务名生成失败的右下角提示（页面轮询到后弹卡片，见 proxy-chain-notice.js）。
// 同一个失败（供应商 + 模型 + 报错）24 小时内只写一次，之后还在失败就再提醒一次。
// 返回这次有没有写（导出以便测试）
export function noteTitleGenFailure(state, dataRoot, { sessId = '', providerId = '', providerName = '', model = '', error = '' } = {}) {
  const errText = titleGenErrorText(String(error || ''));
  const key = `${String(providerId || '')}|${String(model || '')}|${errText.slice(0, 200)}`;
  if (!dataRoot) return false;
  const file = join(dataRoot, 'title-gen-notice.json');
  if (recentNotice(file, key).repeat) return false;
  try {
    writeJsonAtomic(file, {
      at: new Date().toISOString(),
      kind: 'title-gen',
      key,
      sessId: String(sessId || ''),
      providerId: String(providerId || ''),
      providerName: String(providerName || ''),
      model: String(model || ''),
      error: errText.slice(0, 400),
    });
    return true;
  } catch { return false; }
}

// 起名后来成功了（重试、或用户点了手动重命名），先前写下的失败提示就不再成立，删掉它，
// 免得卡片在不存在的失败上弹出来。只删这个会话自己写的那份：提示文件是全局单份，
// 别的会话的失败不能连带清掉。返回有没有删（导出以便测试）
export function clearTitleGenFailure(dataRoot, sessId) {
  if (!dataRoot || !sessId) return false;
  const file = join(dataRoot, 'title-gen-notice.json');
  let prev;
  try { prev = readJsonFile(file); } catch { return false; }
  if (!prev || prev.kind !== 'title-gen' || prev.sessId !== sessId) return false;
  try { unlinkSync(file); return true; } catch { return false; }
}

// 报错原文形如“HTTP 400 [model=x]: {"error":{"message":"…"}}”：状态那一段留着，
// 再把服务端返回的 message 取出来接在后面，卡片上一眼能看出原因。不是 JSON 就原样返回
export function titleGenErrorText(msg) {
  const s = String(msg || '');
  const i = s.indexOf('{');
  if (i > 0) {
    try {
      const j = JSON.parse(s.slice(i));
      const m = (j && j.error && typeof j.error === 'object' && j.error.message) || (j && j.message) || (j && typeof j.error === 'string' ? j.error : '');
      if (typeof m === 'string' && m.trim()) return `${s.slice(0, i).trim()} ${m.trim()}`;
    } catch { /* 不是 JSON */ }
  }
  return s;
}

// 任务名用的供应商在界面上的名字。跟随会话时返回空串（卡片上换成“会话用的供应商”）
function titleGenProviderName(providerId) {
  const id = String(providerId || '').trim();
  if (!id || id === 'session') return '';
  try {
    const hit = listTitleGenProviders().find((p) => p.id === id);
    return String((hit && hit.name) || id);
  } catch { return id; }
}

function titleGenLog(dataRoot, line) {
  try {
    const file = join(dataRoot, 'zcodepro.log');
    if (!titleGenLogRotated && existsSync(file) && statSync(file).size > 512 * 1024) {
      renameSync(file, file + '.old');
      titleGenLogRotated = true;
    }
    appendFileSync(file, `[${new Date().toISOString()}] title-gen ${line}\n`);
  } catch { /* 日志失败不影响功能 */ }
}

// ZCode 自身的行为配置（~/.zcode/cli/config.json，ZCode 官方用户级配置文件）：
// 设置弹窗“行为 → ZCode CLI”由此读写，只更新提交的键，其余内容原样保留。
// 与全局提示词一样固定按主目录定位，不跟 ZCODE_DATA_BASE_DIR 迁移
function zcodeDataRoot() {
  return join(homedir(), '.zcode');
}

function readZcodeConfig(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

// 记忆不在此列：工作区记忆由桌面设置里的 memoryEnabled（~/.zcode/v2/setting.json）
// 控制，官方 设置 → Agent 能力 → 记忆 页负责开关
const ZCODE_FEATURE_KEYS = ['compact', 'rewind', 'subagent', 'skill', 'mcp'];

function zcodeConfigSnapshot(dataRoot) {
  const cfg = readZcodeConfig(join(dataRoot, 'cli', 'config.json'));
  const skills = cfg.skills && typeof cfg.skills === 'object' ? cfg.skills : {};
  const features = cfg.features && typeof cfg.features === 'object' ? cfg.features : {};
  const roots = Array.isArray(skills.roots)
    ? skills.roots.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
    : [];
  const has = (v) => v !== undefined;
  const values = {
    skills: {
      enabled: skills.enabled !== false,
      includeInstructions: skills.includeInstructions !== false,
      metadataBudget: Number.isFinite(skills.metadataBudget) ? skills.metadataBudget : DEFAULT_METADATA_BUDGET,
      roots,
    },
    features: Object.fromEntries(ZCODE_FEATURE_KEYS.map((k) => [k, features[k] !== false])),
  };
  // configured（是否显式写在配置里）：界面据此标注“默认值”，也保证只写用户动过的键
  const configured = {
    skills: {
      enabled: has(skills.enabled),
      includeInstructions: has(skills.includeInstructions),
      metadataBudget: has(skills.metadataBudget),
      roots: has(skills.roots),
    },
    features: Object.fromEntries(ZCODE_FEATURE_KEYS.map((k) => [k, has(features[k])])),
  };
  const stats = skillStats({
    dataRoot,
    roots: values.skills.roots,
    budget: values.skills.metadataBudget,
    pluginsEnabled: cfg.plugins && typeof cfg.plugins === 'object' ? cfg.plugins.enabled !== false : true,
    enabledPlugins: cfg.plugins && typeof cfg.plugins.enabledPlugins === 'object' ? cfg.plugins.enabledPlugins : {},
    suppressedBuiltins: cfg.plugins && Array.isArray(cfg.plugins.suppressedBuiltins) ? cfg.plugins.suppressedBuiltins : [],
  });
  return { ok: true, values, configured, stats };
}

// 注册自动继续的 Stop hook 到 ZCode 的 cli/config.json（每次启动核对一次）：回合正常结束、
// 回复是空的时让它继续（判定在 hooks/stop-hook.mjs）。ZCode 也按主目录读这份配置，
// 所以这里和设置弹窗“行为 → ZCode CLI”一样固定按主目录定位。测试可以传入另一个文件路径。
// - 命令里写运行宿主的那个可执行文件的绝对路径和脚本的绝对路径。ZCode 是从它自己进程的
//   PATH 里找 node 的，找不到时钩子不运行，界面上也不报错
// - 宿主跑在 ZCode 自带的运行时里时（启动器用 ZCode 的可执行文件加 ELECTRON_RUN_AS_NODE=1
//   起的，process.versions.electron 为真），命令里必须带上这个环境变量：ZCode 运行命令型钩子时
//   不带它（2026-12-14 读安装包 zcode.cjs 确认，也在隔离目录里实测：不带时拉起的是 ZCode 的
//   图形界面，脚本一行没跑就崩了）。POSIX 上写成“变量=值 命令 参数”，Windows 的 cmd 里写成
//   set "变量=值" && 命令 参数
// - 路径加引号：Windows 的 cmd 用双引号，POSIX 的 sh 用单引号（路径里的单引号按 shell 的写法
//   转义）。不能用 JSON.stringify：它把反斜杠写成两个，cmd 不认这种转义
// - 以前登记过的旧条目换成现在的：安装位置变了之后，旧条目指向的脚本已经不在；按命令全文
//   去重的话旧条目留下来，会和新的那条重复
// - 脚本文件不在时不登记（安装不完整）：登记了的话 ZCode 每次回合结束都会去执行一个不存在的文件
// - 超时 10 秒：钩子只读一段输入、写一行输出，平时几十毫秒就结束；卡住时不拖着回合的收尾
//  （ZCode 默认等 60 秒）
// - 不改 hooks.enabled（ZCode 的钩子总开关，默认是关的）：打开它等于替用户启用所有钩子。
//   总开关关着时这条登记不生效，设置页会提示（见 hooksSwitchOn）
const STOP_HOOK_TIMEOUT_SEC = 10;
// 钩子登记写到哪个文件。空串表示按主目录；测试用 startHelper 的参数换到临时文件
let zcodeConfigFileOverride = '';
function zcodeCliConfigFile() {
  return zcodeConfigFileOverride || join(zcodeDataRoot(), 'cli', 'config.json');
}
// 按平台给路径加引号
const shellQuote = (s, platform = process.platform) => (platform === 'win32'
  ? '"' + s + '"'
  : "'" + s.replace(/'/g, `'\\''`) + "'");
// 钩子的命令：运行宿主的可执行文件 + 脚本。宿主自己就是 ZCode 的可执行文件跑成 node 时带上环境变量。
// electron 和 platform 两个参数只有测试会传：平时按当前进程判断
export function stopHookCommand(script, { electron = Boolean(process.versions.electron), platform = process.platform } = {}) {
  const run = shellQuote(process.execPath, platform) + ' ' + shellQuote(script, platform);
  if (!electron) return run;
  return platform === 'win32'
    ? 'set "ELECTRON_RUN_AS_NODE=1" && ' + run
    : 'ELECTRON_RUN_AS_NODE=1 ' + run;
}
// 这条钩子是不是 zcode-pro 登记的。两种都算：命令里有现在这份脚本（按现在的写法加引号，或者
// 按以前的写法用 JSON 转义过）；或者命令里有脚本名加安装目录名（zcode-pro，pip 装的是 zcode_pro，
// 源码放在别的目录名下时靠前一种认）。只按“脚本名加目录名”认的话，仓库不在叫 zcode-pro 的
// 目录里时每次启动都认不出上次登记的那条，会一条一条往上累加
export function isOurStopHook(h, script = '') {
  const c = h && typeof h.command === 'string' ? h.command : '';
  if (script && (c.includes(script) || c.includes(JSON.stringify(script).slice(1, -1)))) return true;
  const lower = c.toLowerCase();
  return lower.includes('stop-hook.mjs') && (lower.includes('zcode-pro') || lower.includes('zcode_pro'));
}
// 把登记的条目从 hooks.events.Stop 里摘掉：返回 { next, removed }。next 是摘完之后还剩的分组，
// 一个分组里的钩子都被摘光了，分组也去掉
function withoutOurStopHook(stop, script) {
  const next = [];
  let removed = 0;
  for (const group of Array.isArray(stop) ? stop : []) {
    const hooks = group && typeof group === 'object' && Array.isArray(group.hooks) ? group.hooks : null;
    const kept = hooks ? hooks.filter((h) => !isOurStopHook(h, script)) : null;
    if (!kept || kept.length === hooks.length) { next.push(group); continue; }
    removed += hooks.length - kept.length;
    if (kept.length) next.push({ ...group, hooks: kept });
  }
  return { next, removed };
}
// ZCode 的钩子总开关是不是开着。没写（默认）或者写 false 都算关着：关着时配置里的钩子一条都不加载
function hooksSwitchOn() {
  const cfg = readZcodeConfig(zcodeCliConfigFile()) || {};
  return Boolean(cfg.hooks) && typeof cfg.hooks === 'object' && cfg.hooks.enabled === true;
}
function ensureStopHook() {
  try {
    const file = zcodeCliConfigFile();
    const script = fileURLToPath(new URL('../../hooks/stop-hook.mjs', import.meta.url));
    const cfg = readZcodeConfig(file) || {};
    if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};
    const events = cfg.hooks.events && typeof cfg.hooks.events === 'object' ? cfg.hooks.events : (cfg.hooks.events = {});
    const before = JSON.stringify(events.Stop);
    const { next } = withoutOurStopHook(events.Stop, script);
    if (existsSync(script)) {
      next.push({ hooks: [{ type: 'command', command: stopHookCommand(script), timeout: STOP_HOOK_TIMEOUT_SEC }] });
    }
    if (JSON.stringify(next) === before) return; // 已经是现在的写法，不动用户的配置文件
    // 没有可摘的、也没有可加的（脚本不在，配置里本来就没有这一项）：不动配置文件
    if (!next.length && !events.Stop) return;
    writeStopHookEvents(cfg, events, next);
    writeJsonAtomic(file, cfg);
  } catch { /* 注册失败不影响启动 */ }
}
// 把摘完之后的事件清单写回配置：Stop 下没有分组了就去掉这个键；事件清单空了也去掉，
// hooks 只剩个空对象（用户原本没写）同样去掉，配置里不留空壳。总开关 hooks.enabled 是用户的，不动
function writeStopHookEvents(cfg, events, next) {
  if (next.length) events.Stop = next;
  else delete events.Stop;
  if (!Object.keys(events).length) delete cfg.hooks.events;
  if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
}
// 卸载时用（zcode-pro setup --uninstall、install.sh / install.ps1 的卸载）：把登记的那条摘掉，
// 别的钩子和总开关不动。脚本文件删了登记还留着的话，ZCode 每次回合结束都会去执行一个不存在的文件。
// 返回摘了几条
export function removeStopHookRegistration() {
  const file = zcodeCliConfigFile();
  const cfg = readZcodeConfig(file);
  if (!cfg || typeof cfg !== 'object' || !cfg.hooks || typeof cfg.hooks !== 'object') return 0;
  const events = cfg.hooks.events;
  if (!events || typeof events !== 'object' || Array.isArray(events)) return 0;
  const script = fileURLToPath(new URL('../../hooks/stop-hook.mjs', import.meta.url));
  const { next, removed } = withoutOurStopHook(events.Stop, script);
  if (!removed) return 0;
  writeStopHookEvents(cfg, events, next);
  writeJsonAtomic(file, cfg);
  return removed;
}

// 卸载时把桌面宠物登记的工具级 hook 一并摘掉（只摘我们自己的 7 个事件条目）
export function removePetHookRegistration() {
  try {
    const res = registerPetHooks({
      configFile: zcodeCliConfigFile(),
      enabled: false,
      scriptPath: petHookScriptPath(),
    });
    return res && res.ok && res.changed ? 1 : 0;
  } catch {
    return 0;
  }
}

// 宿主的存活文件：服务真正开始监听之后写下自己的进程号，退出时删掉。自动继续的 Stop hook 先核对它——
// 进程号文件不在、或者那个进程已经退出，说明 zcode-pro 没在运行（卸载之后 ZCode 的配置里
// 可能还留着钩子的登记），钩子什么都不做。
// 写的时机在监听成功之后：重复启动的那份大多卡在端口被占上、随后就退出，起头就写的话它会
// 把正在运行的那份的进程号覆盖掉。删的时候只删“文件里记的还是自己的进程号”的那份：被别的
// 进程改写过就不是自己的了，留给那个进程
const HELPER_PID_FILE = 'zcodepro.pid';
// 这个进程写过的进程号文件（测试里会接连启动多个数据根不同的宿主），退出时一起处理
const helperPidFiles = new Set();
let helperPidExit = null;
function writeHelperPidFile(dataRoot) {
  try {
    const file = join(dataRoot, HELPER_PID_FILE);
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(file, String(process.pid) + '\n', 'utf8');
    helperPidFiles.add(file);
    if (!helperPidExit) {
      helperPidExit = () => releaseHelperPidFiles();
      process.once('exit', helperPidExit);
    }
  } catch { /* 写不了就不写：只是钩子不会续写空回复 */ }
}
// 退出时摘掉本实例写的进程号文件（进程退出时的处理调它，测试也直接调）
export function releaseHelperPidFiles() {
  for (const f of helperPidFiles) {
    try {
      // 文件里记的不是自己的进程号：别的实例改写过，不动
      if (readFileSync(f, 'utf8').trim() !== String(process.pid)) continue;
      unlinkSync(f);
    } catch { /* 已经不在了 */ }
  }
  helperPidFiles.clear();
}
// 热替换交棒时由旧的一代调用（见 dispose）：新的一代会在监听成功后重新写、重新登记退出处理。
// 旧的不再管这个文件，也不留着自己的退出处理（一代一个，攒多了每次热替换多挂一个）
export function forgetHelperPidFiles() {
  if (helperPidExit) {
    try { process.removeListener('exit', helperPidExit); } catch { /* 进程已经在退出 */ }
    helperPidExit = null;
  }
  helperPidFiles.clear();
}

// ZCode 自己的运行日志目录和会话库文件。两处都固定在主目录下，不跟 ZCODE_DATA_BASE_DIR 走
//（2026-12-13 读 ZCode 安装包确认：默认值按主目录拼，docs/dev-second-instance-test.md 也记着
// cli/config.json、cli/db/db.sqlite 挪不动）；能改位置的只有 ZCode 自己认的这两个环境变量。
// 自动继续的看门狗靠运行日志找失败的会话、靠会话库看会话当前选的供应商和标题
function zcodeLogDir() {
  return (process.env.ZCODE_LOG_DIR || '').trim() || join(zcodeDataRoot(), 'cli', 'log');
}
function zcodeSessionDbFile() {
  return (process.env.ZCODE_SESSION_DB_PATH || '').trim() || join(zcodeDataRoot(), 'cli', 'db', 'db.sqlite');
}
// 运行日志按本地日期命名（不是 UTC）
function zcodeLogName(d) {
  return `zcode-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
}

// 桌面宠物启动时用的界面语言：优先读官方设置里的语言字段，取不到再看系统环境变量
function petSettingLocale(root) {
  const s = readJsonFile(join(root, 'v2', 'setting.json'));
  const candidates = [s && s.uiLocalePreference, s && s.uiLocale, s && s.localePreference, s && s.locale];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const v = raw.trim();
    if (!v || v.toLowerCase() === 'system') continue;
    return v;
  }
  return process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en';
}
// 文件开头的一小段。用来认出“文件被整个重写了”：只在末尾追加的日志，开头这一段不会变
function fileHead(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(256);
    return buf.toString('latin1', 0, readSync(fd, buf, 0, 256, 0));
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* 关不上就算了 */ } }
  }
}

// 从 start 读到文件末尾，每完整的一行交给 onLine，返回读到了哪里（字节）。
// 分块读（每块 8MB），不把整个文件一次性读进内存。块和块之间两处可能断开，都留到下一块再拼：
// 一行没读完（以换行为界），一个多字节的字没读完（以字节为准，不能先转成文字再拼，
// 断在半个字上会变成乱码）。结尾那段不以换行结束的内容不算读过的：写入方可能正写到一半，
// 它的位置不返回，下次从这里接着读
const LOG_READ_CHUNK = 8 * 1024 * 1024;
function readLinesFrom(file, start, onLine) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.allocUnsafe(Math.min(LOG_READ_CHUNK, Math.max(0, size - start)));
    let pos = start;
    let carry = Buffer.alloc(0);
    while (pos < size) {
      const want = Math.min(buf.length, size - pos);
      if (want <= 0) break;
      const got = readSync(fd, buf, 0, want, pos);
      if (got <= 0) break;
      pos += got;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
      const lastNl = data.lastIndexOf(10);
      if (lastNl < 0) { carry = Buffer.from(data); continue; }
      // 只解码到最后一个换行为止：它后面可能是半个字
      const text = data.toString('utf8', 0, lastNl);
      let from = 0;
      for (;;) {
        const nl = text.indexOf('\n', from);
        if (nl < 0) break;
        onLine(text.slice(from, nl));
        from = nl + 1;
      }
      // text 不含最后的那个换行，所以循环结束后剩下的是完整的一行
      if (from < text.length) onLine(text.slice(from));
      carry = Buffer.from(data.subarray(lastNl + 1));
      if (got < want) break; // 读着读着文件变小了（被截断重写）：剩下的下次从头读
    }
    return pos - carry.length;
  } finally {
    closeSync(fd);
  }
}

let activePetHost = null;
let lastZcodeFocusAt = 0;

// 宠物单击/双击要把 ZCode 带回前台：Linux 先请窗口管理器激活，其他平台用系统脚本；
// 失败再启动一个 ZCode 实例，由官方 second-instance 流程恢复并聚焦主窗口。
function focusZcodeWindow() {
  const now = Date.now();
  if (now - lastZcodeFocusAt < 600) return false;
  lastZcodeFocusAt = now;

  const spawnAgain = () => {
    let exe;
    try { exe = resolveZcodeExecutable(); } catch { return; }
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      if (process.platform === 'darwin') {
        const m = /^(.*\.app)\/Contents\/MacOS\//.exec(exe);
        const child = spawn('open', [m ? m[1] : exe], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        return;
      }
      const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true, env });
      child.on('error', () => {});
      child.unref();
    } catch { /* ignore */ }
  };

  try {
    if (process.platform === 'linux') {
      execFile('wmctrl', ['-x', '-a', 'zcode.zcode'], { timeout: 3000, windowsHide: true }, (err) => {
        if (err) spawnAgain();
      });
      return true;
    }
    if (process.platform === 'darwin') {
      execFile('osascript', ['-e', 'tell application "ZCode" to activate'], { timeout: 3000 }, (err) => {
        if (err) spawnAgain();
      });
      return true;
    }
    if (process.platform === 'win32') {
      execFile('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
        "$w=New-Object -ComObject WScript.Shell; if (-not $w.AppActivate('ZCode')) { exit 1 }",
      ], { timeout: 5000, windowsHide: true }, (err) => {
        if (err) spawnAgain();
      });
      return true;
    }
  } catch { /* 系统命令不可用时走启动实例兜底 */ }
  spawnAgain();
  return true;
}

export function startHelper({ port, token, dataRoot, state, agentsFile = defaultAgentsFile(), listenTries = 40, rolloutDir = '', visionFile = '', translateFile = '', quickPromptFile = '', zcodeConfigFile = '' }) {
  zcodeConfigFileOverride = zcodeConfigFile || '';
  // 自动继续的配置、状态、记录都放在这个数据根下（见文件开头 defaultAutoContinue*File）
  acDataRoot = dataRoot || '';
  ensureStopHook();
  if (rolloutDir) rolloutDirOverride = rolloutDir;
  if (!visionFile) visionFile = defaultVisionFile(); // 测试可覆盖，别把启动补写落到真实 ~/.zcode
  if (!translateFile) translateFile = defaultTranslateFile(); // 划词翻译配置，同上可覆盖
  if (!quickPromptFile) quickPromptFile = defaultQuickPromptFile(); // 快捷提示词配置，同上可覆盖
  const configFile = join(dataRoot, 'zcodepro.json');
  const settingsFile = join(dataRoot, 'v2', 'setting.json');
  const bootConfig = loadConfig(configFile);
  activeProxyUrl = String(bootConfig.proxy || '').trim();
  activeProxyScopes = { ...bootConfig.proxyScopes };
  activeHeadroomProxy = String(bootConfig.headroomProxy || '').trim();
  activePromptInjection = mergePromptInjection(bootConfig.promptInjection);
  activePierceEngine.setConfig(bootConfig.pierce);
  activePetHost = createPetHost({
    dataRoot,
    configFile,
    loadConfig,
    saveConfig,
    withConfigLock,
    logDirFn: zcodeLogDir,
    getProxyUrl: () => proxyUrlFor('deps'),
    // 宠物市场单独一档开关：和插件、依赖软件、同步一样由“桌面宠物市场”开关决定走不走软件代理
    getMarketProxyUrl: () => proxyUrlFor('petMarket'),
    initialLangFn: () => petSettingLocale(dataRoot),
    zcodeConfigFile: zcodeCliConfigFile(),
    hookDescriptorFile: petHookDescriptorPath(dataRoot),
    hooksEnabledFn: () => hooksSwitchOn(),
    getTodayUsage: () => collectTodayUsage(),
    focusZcode: () => focusZcodeWindow(),
  });

  // 开发重载用的“跑着的代码”基线签名：进程第一次启动那一刻的启动器两文件与转发器
  // 代码。/dev/reload 的普通重载拿当前签名跟它比，变了就在响应里提示“换不到”
  //（启动器两文件要换进程才生效；转发器单例跨热替换共享，实例代码也不换）。
  // ??= 只记第一次：热替换后新实例再跑 startHelper 时不覆盖基线
  if (state && typeof state === 'object') {
    const hostDir = dirname(fileURLToPath(import.meta.url));
    state.launcherFilesStamp ??= filesStamp([join(hostDir, 'main.mjs'), join(hostDir, 'hot-swap.mjs')]);
    state.proxyCodeStamp ??= filesStamp([join(hostDir, 'provider-proxy.mjs')]);
  }

  // 卡死看门狗的扫描状态（findStuckTasks 用）：每个日志文件读到哪、到目前为止攒下的结论。
  // 放在 startHelper 的作用域里——findStuckTasks 定义在请求处理中，每次请求都会重新创建
  let stuckScan = null;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    try {
      // 防 DNS rebinding：只接受回环 Host。恶意页面把域名解析到 127.0.0.1 时，
      // 浏览器发出的 Host 是攻击者域名，在此拒绝。
      const host = String(req.headers.host || '');
      if (!/^127\.0\.0\.1(:|$)/.test(host) && !/^localhost(:|$)/i.test(host)) {
        json(res, 403, { ok: false, error: 'forbidden host' });
        return;
      }
      if (req.method === 'OPTIONS') {
        json(res, 204, {});
        return;
      }
      // 背景图/壁纸取文件：媒体元素与 CSS url() 发不了自定义头，该路由在 token 校验
      // 之前放行。仅 Host 校验（127.0.0.1，防 DNS rebinding）+ 文件名白名单目录内
      // 取文件，不接受路径参数之外的任何输入。文件夹模式从配置的目录里取（同样免
      // token）。流式输出并支持 Range：视频元素播放中会按字节段请求
      const serveBgFile = (name, dir, res2) => {
        const safe = sanitizeBgName(name);
        const file = safe && join(dir, safe);
        if (!file || !existsSync(file)) {
          res2.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res2.end('not found');
          return;
        }
        try {
          const st = statSync(file);
          if (!st.isFile()) {
            res2.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res2.end('not found');
            return;
          }
          const headers = {
            'Content-Type': BG_MIME[safe.slice(safe.lastIndexOf('.')).toLowerCase()] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
            'Accept-Ranges': 'bytes',
            'Last-Modified': st.mtime.toUTCString(),
            'Access-Control-Allow-Origin': '*',
          };
          // 条件请求命中直接 304：视频被反复重载时不再整段重下
          const ims = String(req.headers['if-modified-since'] || '');
          if (ims && Date.parse(ims) >= Math.floor(st.mtimeMs / 1000) * 1000) {
            res2.writeHead(304, headers);
            res2.end();
            return;
          }
          // 读流出错（文件恰好被删/盘错误）不能裸抛：未发头回 500，已发则掐断连接
          const streamFile = (opts) => {
            const rs = createReadStream(file, opts);
            rs.on('error', () => {
              if (!res2.headersSent) {
                res2.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res2.end('read error');
              } else {
                res2.destroy();
              }
            });
            res2.on('close', () => rs.destroy());
            rs.pipe(res2);
          };
          const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
          if (m && (m[1] || m[2])) {
            // 后缀区间 bytes=-N 取末尾 N 字节（N 是个数不是终点）；起点越界按 RFC 回 416
            const suffix = !m[1];
            const start = suffix ? Math.max(0, st.size - (+m[2] || 0)) : +m[1];
            const end = suffix ? st.size - 1 : (m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1);
            if (st.size === 0 || start >= st.size || start > end) {
              res2.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
              res2.end();
              return;
            }
            res2.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
            streamFile({ start, end });
            return;
          }
          res2.writeHead(200, { ...headers, 'Content-Length': st.size });
          streamFile();
        } catch {
          res2.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res2.end('read error');
        }
      };
      // 媒体路由（CSS url()/<video> 引用，带不了鉴权请求头）：认 URL 上的
      // ?t= token，外部页面猜不到 token 就读不走图库媒体、也做不了存在性探测
      if (req.method === 'GET' && (url.pathname.startsWith('/bg/file/')
        || url.pathname.startsWith('/bg/folder/file/') || url.pathname.startsWith('/bg/transcode/file/'))) {
        const q = url.searchParams.get('t');
        if (!token || (req.headers['x-zcodepro-token'] !== token && q !== token)) {
          json(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }
      }
      if (req.method === 'GET' && url.pathname.startsWith('/bg/file/')) {
        const dec = decodeName(url.pathname.slice('/bg/file/'.length));
        if (dec === null) { json(res, 400, { ok: false, error: '非法文件名编码' }); return; }
        serveBgFile(dec, backgroundsDir(dataRoot), res);
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/bg/folder/file/')) {
        // 分区背景可带自己的目录（?dir=）；缺省用全局设置的文件夹。目录值缓存 5 秒：
        // 媒体请求（含每个 Range 分段）都完整读盘解析配置太浪费
        const qDir = url.searchParams.get('dir');
        let dir;
        if (qDir) {
          // dir 只认用户配置过的目录（全局文件夹 + 各分区目录），
          // 判定与 /bg/folder/list 共用 bgFolderDirAllowed
          if (!bgFolderDirAllowed(loadConfig(configFile).theme.bg, qDir)) {
            json(res, 400, { ok: false, error: 'dir 参数无效或未配置' });
            return;
          }
          dir = qDir;
        } else {
          if (Math.abs(Date.now() - folderCfgCache.at) > 5000) folderCfgCache = { at: Date.now(), dir: loadConfig(configFile).theme.bg.folder };
          dir = folderCfgCache.dir;
        }
        if (!dir) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('no folder');
          return;
        }
        const dec = decodeName(url.pathname.slice('/bg/folder/file/'.length));
        if (dec === null) { json(res, 400, { ok: false, error: '非法文件名编码' }); return; }
        serveBgFile(dec, dir, res);
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/bg/transcode/file/')) {
        const dec = decodeName(url.pathname.slice('/bg/transcode/file/'.length));
        if (dec === null) { json(res, 400, { ok: false, error: '非法文件名编码' }); return; }
        if (!/^[0-9a-f]{16}\.mp4$/.test(dec)) { json(res, 400, { ok: false, error: '非法转码文件名' }); return; } // 只服务 key.mp4：写一半的 .tmp.mp4 别被取走
        serveBgFile(dec, transcodeDir(dataRoot), res);
        return;
      }
      // 空 token 视为配置错误直接拒绝（fail-closed），别放成免鉴权
      if (!token || req.headers['x-zcodepro-token'] !== token) {
        json(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        const config = loadConfig(configFile);
        json(res, 200, { ok: true, app: 'zcodepro-helper', version: VERSION, features: config.features, injectedPages: state.injectedPages });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/config') {
        json(res, 200, { ok: true, config: loadConfig(configFile) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/config') {
        const body = await readBody(req);
        let petAfterSave = null;
        // 整段读改写（loadConfig→改→saveConfig）放进跨进程锁内同步执行，
        // 防止两个写入方各拿旧快照写回、互相覆盖整份配置
        await withConfigLock(configFile, () => {
          const current = loadConfig(configFile);
          if (configUnreadable) {
            json(res, 500, { ok: false, code: 'config-unreadable', error: 'zcodepro.json 读取失败或已损坏，拒绝写回以免清空配置；请先修复该文件' });
            return;
          }
          if (body && typeof body === 'object' && typeof body.proxy === 'string') {
            const v = body.proxy.trim();
            if (v === '') current.proxy = '';
            else if (/^https?:\/\/\S+:\d+$/.test(v) && v.length <= 300) current.proxy = v;
            else {
              json(res, 400, { ok: false, code: 'proxy-invalid', error: '代理地址需形如 http://127.0.0.1:7890，或留空清除' });
              return;
            }
            activeProxyUrl = current.proxy;
            if (!current.proxy) systemProxyCache = { url: '', at: 0 }; // 清空手填后立即重读系统代理
          }
          if (body && typeof body === 'object' && body.proxyScopes && typeof body.proxyScopes === 'object') {
            // 代理生效范围按单项提交（每个开关只改自己那项），即时生效
            for (const k of ['plugins', 'deps', 'sync', 'petMarket']) {
              if (typeof body.proxyScopes[k] === 'boolean') current.proxyScopes[k] = body.proxyScopes[k];
            }
            activeProxyScopes = { ...current.proxyScopes };
          }
          // providerProxies（旧的逐家转发，界面已不再提交）：单条提交，只改自己那条。
          // 开着的条目不会再拉起转发，对齐时会被转成“代理 → 代理链”里的勾选
          // 共享代理列表：整表覆盖（界面里增删改都提交全量），按 mergeSharedProxies 校验
          if (body && typeof body === 'object' && Array.isArray(body.sharedProxies)) {
            const before = current.sharedProxies || [];
            const after = mergeSharedProxies(body.sharedProxies);
            if (after.length !== body.sharedProxies.length) {
              json(res, 400, { ok: false, code: 'shared-proxy-invalid', error: '共享代理有无效项：名称不能为空，地址需形如 http://127.0.0.1:7890，id 不能重复' });
              return;
            }
            current.sharedProxies = after;
            // 删掉的共享代理要被各处引用一并清掉，否则转发器解析不到地址
            const alive = new Set(after.map((e) => e.id));
            const gone = before.map((e) => e.id).filter((id) => !alive.has(id));
            if (gone.length) {
              const table = { ...(current.providerProxies || {}) };
              let touched = false;
              for (const [pid, entry] of Object.entries(table)) {
                if (!entry || !Array.isArray(entry.nodes)) continue;
                const kept = entry.nodes.filter((n) => !(n && n.proxyId && gone.includes(n.proxyId)));
                if (kept.length !== entry.nodes.length) { table[pid] = { ...entry, nodes: kept }; touched = true; }
              }
              if (touched) current.providerProxies = table;
            }
          }
          if (body && typeof body === 'object' && body.providerProxies && typeof body.providerProxies === 'object') {
            const next = { ...(current.providerProxies || {}) };
            let bad = null;
            for (const [id, v] of Object.entries(body.providerProxies)) {
              if (typeof id !== 'string' || !id.trim() || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
              if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
              // remove: true = 移除该供应商的代理设置（界面“×”按钮）：整条删掉，
              // 后面的对齐会把地址改回真实上游并停掉转发
              if (v.remove === true) { delete next[id]; continue; }
              const port = Number.isFinite(Number(v.port)) && Number(v.port) >= 1024 && Number(v.port) <= 65535
                ? Math.round(Number(v.port)) : (next[id]?.port || 18731);
              const upstream = typeof v.upstream === 'string' ? v.upstream.trim().slice(0, 500)
                : (v.upstream === null ? null : (next[id]?.upstream ?? null));
              if (upstream !== null && upstream !== '' && !/^https?:\/\/\S+$/.test(upstream)) { bad = { id, error: '上游地址需为 http(s) 网址，或留空' }; break; }
              // nodes 是整条链：传了就整体替换，没传则沿用已有的（避免只改开关时把链清空）
              const nodes = Array.isArray(v.nodes) ? v.nodes : (v.proxy !== undefined
                ? mergeProxyNodes(null, v.proxy)
                : (next[id]?.nodes || []));
              const clean = mergeProxyNodes(nodes, null);
              if (clean.length !== nodes.length) { bad = { id, error: '代理节点有无效项：地址需形如 http://127.0.0.1:7890' }; break; }
              next[id] = { enabled: v.enabled === true, port, upstream, nodes: clean };
            }
            if (bad) {
              json(res, 400, { ok: false, code: 'provider-proxy-invalid', error: `供应商 ${bad.id}：${bad.error}` });
              return;
            }
            current.providerProxies = next;
          }
          // headroom 上游代理：头一家（headroom 实例拉起时带 HEADROOM_HTTP_PROXY）
          if (body && typeof body === 'object' && typeof body.headroomProxy === 'string') {
            const v = body.headroomProxy.trim().slice(0, 300);
            if (v && !/^https?:\/\/\S+:\d+$/.test(v)) {
              json(res, 400, { ok: false, code: 'headroom-proxy-invalid', error: 'headroom 上游代理需形如 http://127.0.0.1:7890，或留空清除' });
              return;
            }
            current.headroomProxy = v;
            activeHeadroomProxy = v;
          }
          // 提示词注入（设置页“行为 → 全局提示词”下半块）：正文只在传了 text 时覆盖，
          // “也注入子代理”单独提交。正文不设长度上限——截断会造成“保存成功但注入不全”，
          // 比报错难查得多。注入功能没有启停开关，在代理链里勾选就是唯一开关
          if (body && typeof body === 'object' && body.promptInjection && typeof body.promptInjection === 'object') {
            const pi = body.promptInjection;
            const next = { ...(current.promptInjection || { text: DEFAULT_INJECT_TEXT, subagents: false }) };
            if (typeof pi.text === 'string') next.text = pi.text;
            if (typeof pi.subagents === 'boolean') next.subagents = pi.subagents;
            current.promptInjection = next;
            activePromptInjection = mergePromptInjection(next);
          }
          // 破甲中枢配置：逐字段合并，tier 与 promptId 永远成对（落盘成功后再更新内存引擎）
          let pendingPierceConfig = null;
          if (body && typeof body === 'object' && body.pierce && typeof body.pierce === 'object') {
            pendingPierceConfig = mergePiercePatch(current.pierce, body.pierce);
            current.pierce = pendingPierceConfig;
          }
          // 工具名映射（服务器键名 → 短键名）：整表覆盖，按合法键过滤
          if (body && typeof body === 'object' && body.toolNameMaps && typeof body.toolNameMaps === 'object') {
            current.toolNameMaps = mergeToolNameMaps(body.toolNameMaps);
          }
          // 工具名自动检查开关（默认开）：关掉后启动时不自动改写，只留手动按钮
          if (body && typeof body === 'object' && typeof body.toolNameAuto === 'boolean') {
            current.toolNameAuto = body.toolNameAuto;
          }
          if (body && typeof body === 'object' && typeof body.devMode === 'boolean') {
            current.devMode = body.devMode;
          }
          if (body && typeof body === 'object' && body.features && typeof body.features === 'object') {
            // 会话名锁定开关的每次变化都落日志：它被意外关闭两次（页面里是关、
            // 配置文件是开，来源不明），有记录才能查到是谁改的
            if (typeof body.features.titleLock === 'boolean' && body.features.titleLock !== (loadConfig(configFile).features.titleLock !== false)) {
              titleGenLog(dataRoot, `titleLock ${body.features.titleLock ? 'on' : 'off'}（此前为 ${!body.features.titleLock ? 'on' : 'off'}）`);
            }
            applyFeaturesPartial(current.features, body.features);
          }
          if (body && typeof body === 'object' && typeof body.idleReclaimMinutes === 'number' && Number.isFinite(body.idleReclaimMinutes)) {
            current.idleReclaimMinutes = Math.min(1440, Math.max(1, Math.round(body.idleReclaimMinutes)));
          }
          if (body && typeof body === 'object' && typeof body.idleReclaimStartupMinutes === 'number' && Number.isFinite(body.idleReclaimStartupMinutes)) {
            current.idleReclaimStartupMinutes = Math.min(1440, Math.max(0, Math.round(body.idleReclaimStartupMinutes)));
          }
          if (body && typeof body === 'object' && typeof body.subagentFreshMinutes === 'number' && Number.isFinite(body.subagentFreshMinutes)) {
            current.subagentFreshMinutes = Math.min(1440, Math.max(1, Math.round(body.subagentFreshMinutes)));
          }
          if (body && typeof body === 'object' && body.styles && typeof body.styles === 'object') {
            current.styles = applyStylesPartial(current.styles, body.styles);
          }
          // 会话快捷切换的键位（设置 → 快捷键里修改）：键名固定，值限单个字母或数字
          if (body && typeof body === 'object' && body.shortcuts && typeof body.shortcuts === 'object') {
            const patch = {};
            for (const k of ['switchLast', 'switchPrev', 'switchNext', 'switchRecent', 'switchAttention']) {
              const v = body.shortcuts[k];
              if (typeof v === 'string' && /^[a-z0-9]$/.test(v)) patch[k] = v;
            }
            current.shortcuts = { ...(current.shortcuts || {}), ...patch };
          }
          // 状态栏统计（设置 → 样式 → 状态栏）：items（任务统计项）与
          // turnItems（每轮统计项）两个清单各自整表覆盖，谁在请求里就更新谁；
          // id 白名单 + 去重保序，未知项丢弃
          if (body && typeof body === 'object' && body.statusBar && typeof body.statusBar === 'object') {
            const next = { ...(current.statusBar || {}) };
            if (Array.isArray(body.statusBar.items)) {
              const valid = new Set(['tokRate', 'avgHit', 'inOut', 'ctx', 'questions', 'todayTokens', 'totalTokens', 'tasks']);
              const seen = new Set();
              const items = [];
              for (const it of body.statusBar.items) {
                if (!it || !valid.has(it.id) || seen.has(it.id)) continue;
                seen.add(it.id);
                items.push({ id: it.id, on: it.on !== false });
              }
              next.items = items;
            }
            if (Array.isArray(body.statusBar.turnItems)) {
              const turnValid = new Set(['turnIn', 'turnOut', 'turnTps', 'turnCache', 'turnTtft', 'turnReasoning']);
              const tseen = new Set();
              const turnItems = [];
              for (const it of body.statusBar.turnItems) {
                if (!it || !turnValid.has(it.id) || tseen.has(it.id)) continue;
                tseen.add(it.id);
                turnItems.push({ id: it.id, on: it.on !== false });
              }
              next.turnItems = turnItems;
            }
            current.statusBar = next;
          }
          // 主题（设置 → 样式 → 颜色/背景图）：按字段合并，白名单校验在
          // mergeThemeConfig；library 的 file 与 folder 的目录可能指向已不存在的
          // 目标（图已删/目录移走/同步后缺失），注入层按“取不到 = 无背景”降级
          if (body && typeof body === 'object' && body.theme && typeof body.theme === 'object') {
            const bt = body.theme;
            const cur = current.theme;
            const next = {
              skin: bt.skin !== undefined ? bt.skin : cur.skin,
              custom: bt.custom !== undefined ? bt.custom : cur.custom,
              bg: {
                mode: bt.bg && bt.bg.mode !== undefined ? bt.bg.mode : cur.bg.mode,
                file: bt.bg && bt.bg.file !== undefined ? bt.bg.file : cur.bg.file,
                folder: bt.bg && bt.bg.folder !== undefined ? bt.bg.folder : cur.bg.folder,
                folderRandom: bt.bg && bt.bg.folderRandom !== undefined ? bt.bg.folderRandom : cur.bg.folderRandom,
                url: bt.bg && bt.bg.url !== undefined ? bt.bg.url : cur.bg.url,
                intervalMin: bt.bg && bt.bg.intervalMin !== undefined ? bt.bg.intervalMin : cur.bg.intervalMin,
                fit: bt.bg && bt.bg.fit !== undefined ? bt.bg.fit : cur.bg.fit,
                maskOpacity: bt.bg && bt.bg.maskOpacity !== undefined ? bt.bg.maskOpacity : cur.bg.maskOpacity,
                blurPx: bt.bg && bt.bg.blurPx !== undefined ? bt.bg.blurPx : cur.bg.blurPx,
                panelOpacity: bt.bg && bt.bg.panelOpacity !== undefined ? bt.bg.panelOpacity : cur.bg.panelOpacity,
                transition: bt.bg && bt.bg.transition !== undefined ? bt.bg.transition : cur.bg.transition,
                fpsCap: bt.bg && bt.bg.fpsCap !== undefined ? bt.bg.fpsCap : cur.bg.fpsCap,
                videoVolume: bt.bg && bt.bg.videoVolume !== undefined ? bt.bg.videoVolume : cur.bg.videoVolume,
                playbackRate: bt.bg && bt.bg.playbackRate !== undefined ? bt.bg.playbackRate : cur.bg.playbackRate,
                pauseOnHidden: bt.bg && bt.bg.pauseOnHidden !== undefined ? bt.bg.pauseOnHidden : cur.bg.pauseOnHidden,
                pauseOnBlur: bt.bg && bt.bg.pauseOnBlur !== undefined ? bt.bg.pauseOnBlur : cur.bg.pauseOnBlur,
                pauseOnBattery: bt.bg && bt.bg.pauseOnBattery !== undefined ? bt.bg.pauseOnBattery : cur.bg.pauseOnBattery,
                dialogFrost: bt.bg && bt.bg.dialogFrost !== undefined ? bt.bg.dialogFrost : cur.bg.dialogFrost,
                cardVeil: bt.bg && bt.bg.cardVeil !== undefined ? bt.bg.cardVeil : cur.bg.cardVeil,
                regions: bt.bg && bt.bg.regions !== undefined ? bt.bg.regions : cur.bg.regions,
              },
            };
            current.theme = mergeThemeConfig(next);
          }
          if (body && typeof body === 'object' && body.titleGen && typeof body.titleGen === 'object') {
            current.titleGen = mergeTitleGenConfig({ ...current.titleGen, ...body.titleGen });
          }
          // 代理链总开关：关=链配置保留但不生效，对齐不接管任何供应商地址
          // （已有接管会被撤销）；开=勾在链上的供应商地址由链接管。独立提交，
          // 不用跟着链整表走
          if (body && typeof body === 'object' && typeof body.proxyChainEnabled === 'boolean') {
            current.proxyChainEnabled = body.proxyChainEnabled;
          }
          // OpenCode Go 兼容：独立提交，改了要对齐一次（把开关下发到链转发器）
          if (body && typeof body === 'object' && typeof body.opencodeGoCompat === 'boolean') {
            current.opencodeGoCompat = body.opencodeGoCompat;
          }
          // 代理链：整表提交（界面里增删改都发全量），按 normalizeChains 校验并归一。
          // 关联到同一条链的多个供应商共用一份节点配置与一个转发器。
          if (body && typeof body === 'object' && Array.isArray(body.proxyChains)) {
            const before = Array.isArray(current.proxyChains) ? current.proxyChains : [];
            const after = normalizeChains(body.proxyChains, current.sharedProxies);
            if (after.length !== body.proxyChains.length) {
              json(res, 400, { ok: false, code: 'proxy-chain-invalid', error: '代理链有无效项：每条链需要 id，节点类型只能是 headroom / inject / 自定义代理，自定义代理地址需形如 http://127.0.0.1:7890' });
              return;
            }
            // 一个供应商只能属于一条链：后出现的链把它从前面的链里摘掉
            const owner = new Map();
            for (const c of after) {
              for (const pid of c.providers) {
                if (owner.has(pid)) {
                  c.providers = c.providers.filter((x) => x !== pid);
                } else {
                  owner.set(pid, c.id);
                }
              }
            }
            current.proxyChains = after;
          }
          // 一次性迁移标记（如别名迁移弹窗的“暂不迁移”）：按项合并，只接受布尔值
          if (body && typeof body === 'object' && body.migrations && typeof body.migrations === 'object') {
            const patch = {};
            for (const [k, v] of Object.entries(body.migrations)) {
              if (typeof v === 'boolean') patch[k] = v;
            }
            current.migrations = { ...(current.migrations || {}), ...patch };
          }
          if (body && typeof body === 'object' && body.pet && typeof body.pet === 'object' && !Array.isArray(body.pet)) {
            current.pet = mergePetConfig(body.pet, mergePetConfig(current.pet));
          }
          if (!saveConfig(configFile, current)) {
            json(res, 500, { ok: false, code: 'config-unreadable', error: 'zcodepro.json 读取失败或已损坏，保存中止（请先修好配置文件）' });
            return;
          }
          if (pendingPierceConfig) activePierceEngine.setConfig(pendingPierceConfig);
          // providerProxies（旧的逐家转发）还有提交时也走一遍对齐：开着的旧条目会在
          // 对齐入口被转成链里的勾选，之后不再生效。发完不管，不拖慢保存响应
          if (body && typeof body === 'object' && body.providerProxies !== undefined) {
            ensureProxyChains({ dataRoot, configFile, state, reason: 'config' }).catch(() => {});
          }
          // 代理链变了：重新对齐链转发器 + 把 chainTarget 写进 headroom 登记。
          // 只动 headroom.json 的 chainTarget 字段，绝不改供应商 baseURL。
          if (body && typeof body === 'object'
              && (Array.isArray(body.proxyChains) || typeof body.proxyChainEnabled === 'boolean'
                  || typeof body.opencodeGoCompat === 'boolean')) {
            ensureProxyChains({ dataRoot, configFile, state, reason: 'config' }).catch(() => {});
          }
          if (body && typeof body === 'object' && ((body.promptInjection && typeof body.promptInjection === 'object') || (body.pierce && typeof body.pierce === 'object'))) {
            // 注入与流式重试钩子立即换新的（不用重启转发器）；正文为空时钩子原样返回
            try {
              const mgr = getProviderProxyManager(state);
              mgr.setInjector(promptInjector(state));
              mgr.setStreamRetry(pierceStreamRetryHook());
            } catch { /* 单例异常不影响保存 */ }
            // 哪些供应商经过注入由“代理 → 代理链”里的勾选决定，这里不替供应商开转发。
            // 链转发器的注入钩子要跟着正文换（有注入节点的链才带钩子），重新对齐一次
            ensureProxyChains({ dataRoot, configFile, state, reason: 'config' }).catch(() => { /* 尽力而为 */ });
          }
          if (body && typeof body === 'object' && body.pet) petAfterSave = current;
          json(res, 200, { ok: true, config: current });
        });
        if (petAfterSave && activePetHost) {
          const lang = body && typeof body === 'object' ? (body.lang || (body.pet && body.pet.lang) || '') : '';
          activePetHost.syncConfig(petAfterSave, { lang }).catch(() => {});
        }
        return;
      }
      // —— 桌面宠物 ——
      if (req.method === 'GET' && url.pathname === '/pet/status') {
        json(res, 200, activePetHost ? activePetHost.getStatus() : { ok: true, phase: 'stopped', progress: null, error: '', enabled: false, pet: defaultPetConfig(), hooksEnabled: hooksSwitchOn() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pet/pets') {
        json(res, 200, activePetHost ? activePetHost.listPets() : { ok: true, pets: [], builtinId: BUILTIN_PET_ID });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/hook') {
        const body = await readBody(req, 8 << 20);
        if (activePetHost) activePetHost.handleHookEvent(body);
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/report') {
        const body = await readBody(req);
        if (activePetHost) activePetHost.report(body);
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pet/market/search') {
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-market-failed', error: 'desktop pet is not available' }); return; }
        try {
          const result = await activePetHost.searchMarket({
            q: url.searchParams.get('q') || '',
            kind: url.searchParams.get('kind') || '',
            sort: url.searchParams.get('sort') || '',
            random: url.searchParams.get('random') || '',
            page: url.searchParams.get('page') || 1,
            pageSize: url.searchParams.get('pageSize') || 24,
            // 来源：留空是 codex-pets.net，petdex 是 petdex.dev
            source: url.searchParams.get('source') || '',
          });
          json(res, 200, { ok: true, ...result });
        } catch (err) {
          json(res, 200, { ok: false, code: 'pet-market-failed', error: String(err?.message || err) });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pet/market/test') {
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-market-failed', error: 'desktop pet is not available' }); return; }
        // 不带 source 时两个来源都测
        const result = await activePetHost.testMarket({ source: url.searchParams.get('source') || '' });
        json(res, 200, { ...result, ok: result.ok === true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pet/market/image') {
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-market-failed', error: 'desktop pet is not available' }); return; }
        try {
          const result = await activePetHost.marketImage(url.searchParams.get('url') || '');
          json(res, 200, { ok: true, ...result });
        } catch (err) {
          json(res, 200, { ok: false, code: 'pet-market-failed', error: String(err?.message || err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/market/download') {
        const body = await readBody(req);
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-market-failed', error: 'desktop pet is not available' }); return; }
        try {
          const pet = await activePetHost.downloadMarketPet(body && body.id);
          json(res, 200, { ok: true, pet });
        } catch (err) {
          json(res, 200, { ok: false, code: 'pet-market-failed', error: String(err?.message || err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/import') {
        let body;
        try {
          body = await readBody(req, 24 << 20);
        } catch (err) {
          json(res, 200, { ok: false, code: 'pet-import-failed', error: String(err?.message || err) });
          return;
        }
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-import-failed', error: 'desktop pet is not available' }); return; }
        try {
          const pet = await activePetHost.importPet({ fileName: body && body.fileName, dataBase64: body && body.dataBase64 });
          json(res, 200, { ok: true, pet });
        } catch (err) {
          json(res, 200, { ok: false, code: 'pet-import-failed', error: String(err?.message || err) });
        }
        return;
      }
      // “我的宠物”卡片的缩略图：GET 取缓存的缩略图（没有缓存时拿到整张精灵图自己裁），POST 把裁好的缩略图交回来存
      if (req.method === 'GET' && url.pathname === '/pet/thumbnail') {
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-thumbnail-failed', error: 'desktop pet is not available' }); return; }
        try {
          json(res, 200, activePetHost.petThumbnail(url.searchParams.get('id') || ''));
        } catch (err) {
          json(res, 200, { ok: false, code: err?.code || 'pet-thumbnail-failed', error: String(err?.message || err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/thumbnail') {
        let body;
        try {
          body = await readBody(req, 1 << 20);
        } catch (err) {
          json(res, 200, { ok: false, code: 'invalid-thumbnail', error: 'invalid thumbnail' });
          return;
        }
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-thumbnail-failed', error: 'desktop pet is not available' }); return; }
        try {
          json(res, 200, activePetHost.savePetThumbnail(body));
        } catch (err) {
          json(res, 200, { ok: false, code: err?.code || 'pet-thumbnail-failed', error: String(err?.message || err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/delete') {
        const body = await readBody(req);
        if (!activePetHost) { json(res, 200, { ok: false, code: 'pet-delete-failed', error: 'desktop pet is not available' }); return; }
        try {
          const result = await activePetHost.deletePet(body && body.id);
          json(res, 200, { ok: true, ...result });
        } catch (err) {
          json(res, 200, { ok: false, code: err?.code || 'pet-delete-failed', error: String(err?.message || err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/test') {
        const body = await readBody(req);
        const result = activePetHost ? activePetHost.handleTest(body && body.kind) : { ok: false, code: 'pet-not-running', error: 'desktop pet is not running' };
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pet/preview') {
        const body = await readBody(req);
        const result = activePetHost ? activePetHost.setPreview(body ? body.mode : null) : { ok: false, code: 'pet-not-running', error: 'desktop pet is not running' };
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pet/ui-wait') {
        if (activePetHost) activePetHost.waitUiCommand(req, res);
        else json(res, 200, { ok: true, command: null });
        return;
      }
      // —— 破甲中枢（Pierce）状态 / 转写预览 / 重置 ——
      const buildPierceStatusPayload = () => {
        const cfg = loadConfig(configFile);
        const chains = Array.isArray(cfg.proxyChains) ? cfg.proxyChains : [];
        const chainOn = cfg.proxyChainEnabled === true;
        const activeChains = chainOn
          ? chains.filter((c) => c && c.enabled !== false && Array.isArray(c.nodes) && c.nodes.some((n) => n.type === 'inject'))
          : [];
        const chainProviders = new Set();
        for (const c of activeChains) {
          for (const pid of (Array.isArray(c.providers) ? c.providers : [])) chainProviders.add(pid);
        }
        let running = [];
        try { running = getProviderProxyManager(state).status(); } catch { /* ignore */ }
        return {
          ok: true,
          ...activePierceEngine.status(),
          chainEnabled: chainOn,
          chainHasInject: chains.some((c) => c && c.enabled !== false && Array.isArray(c.nodes) && c.nodes.some((n) => n.type === 'inject')),
          chainProviders: chainProviders.size,
          activeForwarders: running.filter((f) => f.listening).length,
        };
      };
      if (req.method === 'GET' && url.pathname === '/pierce/status') {
        json(res, 200, buildPierceStatusPayload());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pierce/preview') {
        const body = (await readBody(req)) || {};
        json(res, 200, { ok: true, ...activePierceEngine.preview(String(body.text || '')) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pierce/draft') {
        const tierParam = String(url.searchParams.get('tier') || activePierceEngine.getConfig().tier || 'standard');
        if (!Object.prototype.hasOwnProperty.call(TIER_PROMPT, tierParam)) {
          json(res, 400, { ok: false, error: '无效的档位参数' });
          return;
        }
        const text = tierParam === 'auto' ? (loadFrameText('eng') || loadPromptDraft('standard')) : loadPromptDraft(tierParam);
        json(res, 200, { ok: true, tier: tierParam, text, chars: text.length });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pierce/shield/reset') {
        activePierceEngine.shield.reset();
        json(res, 200, buildPierceStatusPayload());
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pierce/meta') {
        const metaTopicFallback = { cyber: '网络安全', politics: '政治敏感' };
        const categories = Object.entries(VOCAB).map(([id, map]) => ({
          id,
          topic: CATEGORY_TOPIC[id] || metaTopicFallback[id] || id,
          words: Object.keys(map || {}),
        }));
        const draftSizes = {
          auto: (loadFrameText('eng') || '').length,
          lite: loadPromptDraft('lite').length,
          standard: loadPromptDraft('standard').length,
          extreme: loadPromptDraft('extreme').length,
        };
        json(res, 200, { ok: true, reminderText: REMINDER_TEXT, categories, draftSizes });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pierce/reset') {
        const body = (await readBody(req)) || {};
        const scope = typeof body.scope === 'string' ? body.scope : 'all';
        if (!['all', 'memory', 'shield', 'stats'].includes(scope)) {
          json(res, 400, { ok: false, error: '无效的重置范围' });
          return;
        }
        activePierceEngine.resetMemory({ scope });
        json(res, 200, buildPierceStatusPayload());
        return;
      }
      // —— 提示词注入状态（设置页“行为 → 全局提示词”下半块的一行汇总）——
      if (req.method === 'GET' && url.pathname === '/prompt-injection/status') {
        const cfg = loadConfig(configFile);
        const pi = cfg.promptInjection;
        const enabledIds = enabledProviderIds(dataRoot);
        let running = [];
        try { running = getProviderProxyManager(state).status(); } catch { /* 单例异常按空表 */ }
        const activeCount = countInjectableProviders({
          config: cfg,
          enabledIds,
          livePorts: new Set(running.filter((f) => f.listening).map((f) => f.port)),
          headroomProviderIds: new Set(
            (readJsonFile(join(dataRoot, 'headroom.json'))?.providers || [])
              .map((p) => (p && typeof p.id === 'string' ? p.id : ''))
              .filter(Boolean),
          ),
          protectedIds: PROVIDER_PROXY_PROTECTED_IDS,
        });
        json(res, 200, {
          ok: true,
          chars: (pi.text || '').length,
          subagents: pi.subagents === true,
          providers: enabledIds.size, // 已启用的供应商总数
          active: activeCount, // 其中开着转发、注入能生效的
          forwarders: running.filter((f) => f.listening).length,
          injected: state.injectStats ? state.injectStats.count : 0,
        });
        return;
      }
      // —— 右下角提示：代理链的（地址变了自动退出链、旧的迁移说明）、巡检的、
      // 任务名生成失败的、工具名检查有文件改不了的，一次请求一起返回，
      // 页面那边不用为每种提示各轮询一次 ——
      if (req.method === 'GET' && url.pathname === '/provider-proxies/migration-notice') {
        json(res, 200, {
          ok: true,
          notice: readJsonFile(join(dataRoot, 'proxy-chain-notice.json')) || null,
          health: readJsonFile(join(dataRoot, 'proxy-health-notice.json')) || null,
          titleGen: readJsonFile(join(dataRoot, 'title-gen-notice.json')) || null,
          toolName: readJsonFile(join(dataRoot, 'tool-name-notice.json')) || null,
        });
        return;
      }
      // —— 供应商代理状态（设置页“代理 → 供应商代理”二级）：转发器实例 + 上次对齐结果 ——
      if (req.method === 'GET' && url.pathname === '/provider-proxies/status') {
        let forwarders = [];
        try { forwarders = getProviderProxyManager(state).status(); } catch { /* 单例异常按空表 */ }
        json(res, 200, {
          ok: true,
          forwarders,
          lastRun: state.providerProxyLastRun || null,
          // 代理链的对齐结果单独一份：界面「转发端口」读的是这一条，
          // 和上面按供应商维度的 lastRun 不是同一批数据
          chainLastRun: state.proxyChainLastRun || null,
          headroomPort: headroomRouterPort(dataRoot), // 供界面判断上游是否走 headroom
          // headroom 支持每实例代理时，链首代理才会真正生效（否则界面标"暂不生效"）
          headroomPerProviderProxy: headroomSupportsPerProviderProxy(),
        });
        return;
      }
      // —— 工具名合规检查（设置页“行为 → 运行时”的按钮）：扫描并重写服务器键名 ——
      if (req.method === 'POST' && url.pathname === '/tool-names/check') {
        const body = await readBody(req);
        const dryRun = body?.dryRun === true;
        try {
          const r = runToolNameCheck({ dataRoot, configFile, dryRun, state });
          state.toolNameLastRun = r;
          json(res, 200, { ok: true, dryRun, scanned: r.scanned, changed: r.changed, warnings: r.warnings, summary: r.summary });
        } catch (err) {
          json(res, 500, { ok: false, code: 'tool-name-check', error: String(err?.message || err) });
        }
        return;
      }
      // —— ZCode CLI 行为配置（设置 → 行为 → ZCode CLI）：读写 ~/.zcode/cli/config.json
      // 里的 skills / features 两组键，另附技能清单检查统计 ——
      if (req.method === 'GET' && url.pathname === '/zcode-config') {
        json(res, 200, zcodeConfigSnapshot(zcodeDataRoot()));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/zcode-config') {
        const body = await readBody(req);
        const file = join(zcodeDataRoot(), 'cli', 'config.json');
        // 文件存在但解析失败时拒绝写入：按空对象重写会把 provider 等配置清掉
        let cfg;
        try {
          cfg = JSON.parse(readFileSync(file, 'utf8'));
        } catch {
          if (existsSync(file)) {
            json(res, 500, { ok: false, code: 'zcode-config-unreadable', error: 'ZCode 配置文件无法解析，已中止写入' });
            return;
          }
          cfg = {};
        }
        // 只收白名单里类型正确的键；数组类的 roots 整组覆盖（空数组 = 清空）
        const s = body && typeof body === 'object' && body.skills && typeof body.skills === 'object' ? body.skills : {};
        const skillsPatch = {};
        if (typeof s.enabled === 'boolean') skillsPatch.enabled = s.enabled;
        if (typeof s.includeInstructions === 'boolean') skillsPatch.includeInstructions = s.includeInstructions;
        if (typeof s.metadataBudget === 'number' && Number.isFinite(s.metadataBudget) && s.metadataBudget >= 0 && s.metadataBudget <= 1000000) {
          skillsPatch.metadataBudget = Math.round(s.metadataBudget);
        }
        if (Array.isArray(s.roots)) {
          skillsPatch.roots = s.roots.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
        }
        if (Object.keys(skillsPatch).length) {
          cfg.skills = { ...(cfg.skills && typeof cfg.skills === 'object' ? cfg.skills : {}), ...skillsPatch };
        }
        const f = body && typeof body === 'object' && body.features && typeof body.features === 'object' ? body.features : {};
        const featuresPatch = {};
        for (const k of ZCODE_FEATURE_KEYS) if (typeof f[k] === 'boolean') featuresPatch[k] = f[k];
        if (Object.keys(featuresPatch).length) {
          cfg.features = { ...(cfg.features && typeof cfg.features === 'object' ? cfg.features : {}), ...featuresPatch };
        }
        writeJsonAtomic(file, cfg); // 写的是 cli/config.json：不走 saveConfig 的 zcodepro.json 拒写保护
        json(res, 200, zcodeConfigSnapshot(zcodeDataRoot()));
        return;
      }
      // —— 主题背景图库：列表 / base64 上传 / 删除（取文件见上方的 /bg/file，URL 带 ?t= token）——
      if (req.method === 'GET' && url.pathname === '/bg') {
        json(res, 200, { ok: true, files: listBgFiles(dataRoot), maxCount: BG_MAX_COUNT });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/bg') {
        // 图片走 base64（约为原文件的 1.34 倍），上限放宽到 16MB；
        // 其余端点维持 1MB
        const body = await readBody(req, 16 << 20);
        const name = sanitizeBgName(body?.name);
        const data = typeof body?.data === 'string' ? body.data : '';
        if (!name || !BG_EXT.has(name.slice(name.lastIndexOf('.')).toLowerCase())) {
          json(res, 400, { ok: false, code: 'bg-name', error: '图片文件名需以 png/jpg/jpeg/webp/gif/bmp/avif 结尾，且不含路径' });
          return;
        }
        if (!/^data:image\/[a-z+]+;base64,/.test(data)) {
          json(res, 400, { ok: false, code: 'bg-data', error: '图片数据需为 data:image/*;base64 格式（视频走 /bg/upload）' });
          return;
        }
        const b64 = data.slice(data.indexOf(',') + 1);
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length || buf.length > BG_MAX_BYTES) {
          json(res, 400, { ok: false, code: 'bg-size', error: `图片需在 10MB 以内（收到 ${(buf.length / 1048576).toFixed(1)}MB）` });
          return;
        }
        const dir = backgroundsDir(dataRoot);
        const existing = listBgFiles(dataRoot);
        if (!existsSync(join(dir, name)) && existing.length >= BG_MAX_COUNT) {
          json(res, 400, { ok: false, code: 'bg-count', error: `图库最多 ${BG_MAX_COUNT} 个文件，请先删除一些再上传` });
          return;
        }
        // 图片解码校验：文件头魔数匹配扩展名（防止把可执行文件改名成 png 上传）
        const magicOk = bgMagicOk(name, buf);
        if (!magicOk) {
          json(res, 400, { ok: false, code: 'bg-magic', error: '图片内容与扩展名不符' });
          return;
        }
        try {
          mkdirSync(dir, { recursive: true });
          // 临时名带 pid+随机：两个写者（上传/同步下载）撞同一文件名时不共用一个 .tmp
          const tmp = join(dir, `${name}.${process.pid}.${Date.now().toString(36)}.tmp`);
          writeFileSync(tmp, buf);
          renameOrReplace(tmp, join(dir, name));
        } catch (errBg) {
          json(res, 500, { ok: false, code: 'bg-write', error: '写入壁纸文件失败: ' + (errBg?.message || errBg) });
          return;
        }
        json(res, 200, { ok: true, name, files: listBgFiles(dataRoot) }); // 回传清洗后的落盘名：客户端选中态要按它存
        return;
      }
      if (req.method === 'POST' && url.pathname === '/bg/delete') {
        const body = await readBody(req);
        const name = sanitizeBgName(body?.name);
        if (!name) { json(res, 400, { ok: false, code: 'bg-name', error: '非法文件名' }); return; }
        try {
          const file = join(backgroundsDir(dataRoot), name);
          if (existsSync(file)) {
            cleanupBgTranscode(dataRoot, file);
            unlinkOrDefer(file);
          }
          sweepDeferredBg(backgroundsDir(dataRoot));
          sweepDeferredBg(transcodeDir(dataRoot)); // 转码缓存里被删片时改名的 .deleted-* 也扫
        } catch (errBg) {
          json(res, 500, { ok: false, code: 'bg-delete', error: '删除壁纸文件失败: ' + (errBg?.message || errBg) });
          return;
        }
        json(res, 200, { ok: true, files: listBgFiles(dataRoot) });
        return;
      }
      // —— 视频壁纸上传：raw 字节流直写文件（base64 会把内存翻倍，视频走这里）——
      if (req.method === 'POST' && url.pathname === '/bg/upload') {
        const name = sanitizeBgName(url.searchParams.get('name') || '');
        const ext = name ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
        if (!name || !VIDEO_EXT.has(ext)) {
          json(res, 400, { ok: false, code: 'bg-name', error: '视频文件名需以 mp4/webm/mov 结尾，且不含路径' });
          return;
        }
        const dir = backgroundsDir(dataRoot);
        const existing = listBgFiles(dataRoot);
        if (!existsSync(join(dir, name)) && existing.length >= BG_MAX_COUNT) {
          json(res, 400, { ok: false, code: 'bg-count', error: `图库最多 ${BG_MAX_COUNT} 个文件，请先删除一些再上传` });
          return;
        }
        let cleanupTmp = () => {};
        try {
          mkdirSync(dir, { recursive: true });
          // tmp 名带随机后缀：同名并发上传不共用一个临时文件互相写坏
          const tmp = join(dir, `${name}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`);
          cleanupTmp = () => { try { unlinkSync(tmp); } catch { /* 未写入过就没有 */ } };
          const ws = createWriteStream(tmp);
          ws.on('error', () => {
            cleanupTmp();
            if (!res.writableEnded) json(res, 500, { ok: false, code: 'bg-write', error: '写入视频失败（磁盘或权限）' });
          });
          let size = 0;
          let head = Buffer.alloc(0);
          let overflow = false;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > VIDEO_MAX_BYTES) {
              overflow = true; // 超限后排干剩余字节，直接 break 会销毁连接、400 到不了客户端
              continue;
            }
            if (head.length < 16) head = Buffer.concat([head, chunk]).slice(0, 16);
            ws.write(chunk);
          }
          if (overflow) {
            try { ws.destroy(); } catch { /* ignore */ }
            cleanupTmp();
            json(res, 400, { ok: false, code: 'bg-size', error: `视频需在 ${VIDEO_MAX_BYTES / 1048576}MB 以内` });
            return;
          }
          // 等数据全部落盘再校验/改名：半截文件冒充成功是数据损坏
          await new Promise((resolveWait) => {
            if (ws.writableFinished) { resolveWait(); return; }
            ws.on('finish', resolveWait);
            ws.on('error', resolveWait); // 出错同样解除等待，不然请求处理函数永久挂起
            ws.end();
          });
          // 文件头魔数校验（防把可执行文件改名成 mp4 上传）：mp4/mov 是 ftyp 盒，webm 是 EBML
          const magicOk = bgMagicOk(name, head);
          if (!size || !magicOk) {
            try { unlinkSync(tmp); } catch { /* ignore */ }
            json(res, 400, { ok: false, code: 'bg-magic', error: '视频内容与扩展名不符' });
            return;
          }
          renameOrReplace(tmp, join(dir, name));
        } catch (errBg) {
          cleanupTmp();
          if (!res.writableEnded) json(res, 500, { ok: false, code: 'bg-write', error: '写入视频失败: ' + (errBg?.message || errBg) });
          return;
        }
        json(res, 200, { ok: true, name, files: listBgFiles(dataRoot) });
        return;
      }
      // —— 视频帧率上限转码：起 ffmpeg 出抽帧版存缓存（key = 源路径+帧率的散列），
      // 注入层先播原片、转码完成再换；同一文件重复请求只起一个 ffmpeg
      if (req.method === 'POST' && url.pathname === '/bg/transcode') {
        const body = await readBody(req);
        const name = sanitizeBgName(body?.name || '');
        const ext = name ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
        const fps = Number(body?.fps);
        const dir = body?.from === 'folder' ? loadConfig(configFile).theme.bg.folder : backgroundsDir(dataRoot);
        const src = name && dir ? join(dir, name) : '';
        if (!src || !VIDEO_EXT.has(ext) || !existsSync(src)) {
          json(res, 400, { ok: false, code: 'transcode-src', error: '转码源视频无效' });
          return;
        }
        if (!TRANSCODE_FPS.has(fps)) {
          json(res, 400, { ok: false, code: 'transcode-fps', error: `帧率上限仅支持 ${[...TRANSCODE_FPS].join('/')}` });
          return;
        }
        const srcStat = statSync(src);
        // key 并入源文件大小与修改时间：同名覆盖后缓存自动失效重转
        const key = createHash('sha1').update(`${src}#${fps}#${srcStat.mtimeMs}#${srcStat.size}`).digest('hex').slice(0, 16);
        const out = join(transcodeDir(dataRoot), key + '.mp4');
        if (existsSync(out)) { json(res, 200, { ok: true, key, ready: true }); return; }
        if (!hasFfmpeg()) { json(res, 200, { ok: false, code: 'no-ffmpeg', error: '未检测到 ffmpeg，帧率上限不可用' }); return; }
        if (transcodeJobs.has(key)) { json(res, 200, { ok: true, key, ready: false }); return; }
        if (transcodeJobs.size >= TRANSCODE_MAX_CONCURRENCY) {
          // 并发满显式拒绝：让注入层本轮放弃，别空等 30 分钟轮询一个不会出现的文件
          json(res, 200, { ok: false, code: 'transcode-busy', error: '转码排队已满，稍后重试' });
          return;
        }
        if (true) {
          mkdirSync(transcodeDir(dataRoot), { recursive: true }); // 先建目录：同步抛错（磁盘满/无权限）不能把并发名额占住
          transcodeJobs.add(key);
          // 临时名必须保留 .mp4 后缀：ffmpeg 靠后缀识别容器，.tmp 会直接报
          // Unable to find a suitable output format（fpsCap 全程哑火的根因）
          const tmp = out + '.tmp.mp4';
          // 抽帧同时把长边压到 1920 以内：4K 素材按原始分辨率解码是视频壁纸
          // 发热/卡顿的大头，缩小后解码与合成开销成倍下降；小视频不放大
          const vf = `fps=${fps},scale=min(1920\\,iw):min(1920\\,ih):force_original_aspect_ratio=decrease`;
          let child;
          try {
            child = spawn('ffmpeg', ['-y', '-i', src, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp], { stdio: 'ignore', windowsHide: true });
            transcodeChildren.add(child);
          } catch (errSpawn) {
            transcodeJobs.delete(key); // 同步抛错也把名额放掉
            throw errSpawn;
          }
          child.on('exit', (code) => {
            transcodeJobs.delete(key);
            transcodeChildren.delete(child);
            try {
              if (code === 0) renameOrReplace(tmp, out); // renameOrReplace 扛得住 Windows 文件占用
              else rmSync(tmp, { force: true });
            } catch { /* 缓存目录写失败：下次再试 */ }
          });
          child.on('error', () => { transcodeJobs.delete(key); transcodeChildren.delete(child); });
          // 看门狗直接 SIGKILL（与 jobRun 一致）：ffmpeg 不退则 exit 不触发、转码名额泄漏
          const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, 30 * 60 * 1000);
          child.on('exit', () => clearTimeout(killTimer));
        }
        json(res, 200, { ok: true, key, ready: false });
        return;
      }
      // —— 文件夹背景：设置/刷新列表（目录本身存 theme.bg.folder，文件原地读
      // 取不复制）；切换由注入层定时驱动（随机或顺序）
      const listFolderBg = (dir) => {
        const st = statSync(dir);
        if (!st.isDirectory()) return { error: '不是文件夹：' + dir };
        const files = readdirSync(dir)
          .filter((name) => MEDIA_EXT.has(name.slice(name.lastIndexOf('.')).toLowerCase()))
          // 名字过不了取文件时二次清洗的不列（列了也取不到，还会误命中清洗后同名的文件）
          .filter((name) => sanitizeBgName(name) === name)
          .map((name) => { const s = statSync(join(dir, name)); return { name, size: s.size, mtime: s.mtimeMs }; })
          .sort((a, b) => a.name.localeCompare(b.name));
        return { files };
      };
      if (req.method === 'POST' && url.pathname === '/bg/folder') {
        const body = await readBody(req);
        const dir = typeof body?.dir === 'string' ? body.dir.trim() : '';
        if (!dir || dir.length > 4096) { json(res, 400, { ok: false, code: 'bg-folder', error: '文件夹路径无效' }); return; }
        if (!isAbsolute(dir)) { json(res, 400, { ok: false, code: 'bg-folder', error: '文件夹路径需为绝对路径（以 / 或盘符开头）' }); return; }
        if (!existsSync(dir)) { json(res, 404, { ok: false, code: 'bg-folder', error: '文件夹不存在：' + dir }); return; }
        try {
          const r = listFolderBg(dir);
          if (r.error) { json(res, 400, { ok: false, code: 'bg-folder', error: r.error }); return; }
          json(res, 200, { ok: true, files: r.files, dir });
        } catch (errBg) {
          json(res, 500, { ok: false, code: 'bg-folder', error: '读取文件夹失败: ' + (errBg?.message || errBg) });
          return;
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/bg/folder/list') {
        // dir 查询参数：分区背景列自己目录时传入；缺省列全局设置的目录。
        // dir 只认用户配置过的目录（与取文件路由同一判定），不合法与文件路由同款报错
        const qDir = url.searchParams.get('dir');
        if (qDir && !bgFolderDirAllowed(loadConfig(configFile).theme.bg, qDir)) {
          json(res, 400, { ok: false, error: 'dir 参数无效或未配置' });
          return;
        }
        const dir = qDir || loadConfig(configFile).theme.bg.folder;
        if (!dir || !existsSync(dir)) { json(res, 200, { ok: true, files: [], missing: true, dir: dir || '' }); return; }
        try {
          const r = listFolderBg(dir);
          json(res, 200, r.error ? { ok: true, files: [], missing: true, dir } : { ok: true, files: r.files, dir });
        } catch {
          json(res, 200, { ok: true, files: [], missing: true, dir });
        }
        return;
      }
      // 空闲项目内存回收（idle-reclaim.js）：判断各项目的会话进程（zcode-cli）是否
      // 仍挂着“运行中的用户命令”。按平台走不同适配器（Linux /proc、macOS ps+lsof、
      // Windows PowerShell）；scan=false 表示当前环境不可用，注入层据此停用整个
      // 回收功能，不做盲回收
      if (req.method === 'POST' && url.pathname === '/idle-busy') {
        const body = await readBody(req);
        const paths = Array.isArray(body?.paths)
          ? body.paths.filter((p) => typeof p === 'string' && p.length > 0 && p.length < 4096).slice(0, 500)
          : [];
        json(res, 200, await scanIdleBusy(paths, dataRoot));
        return;
      }
      // 全局提示词（~/.zcode/AGENTS.md）：设置弹窗“全局提示词”标签页读写
      if (req.method === 'GET' && url.pathname === '/agents') {
        json(res, ...readAgents(agentsFile));
        return;
      }
      // 在文件管理器中定位文件（宿主 openInFileManager 在 Linux/Windows 只是打开路径，不是定位）
      if (req.method === 'POST' && url.pathname === '/reveal-path') {
        const body = await readBody(req);
        json(res, ...await revealInFileManager(body?.path));
        return;
      }
      // 用系统默认应用打开文件（会话文件菜单的“默认应用打开”；
      // 新版 ZCode 桥已不再暴露 openExternalFile，改由 helper 代开）
      if (req.method === 'POST' && url.pathname === '/open-path') {
        const body = await readBody(req);
        json(res, ...await openWithDefaultApp(body?.path));
        return;
      }
      // 在系统文件管理器中打开文件夹（项目“更多”菜单的“打开文件夹”）
      if (req.method === 'POST' && url.pathname === '/open-folder') {
        const body = await readBody(req);
        json(res, ...await openFolder(body?.path));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agents') {
        const body = await readBody(req);
        json(res, ...writeAgents(body, agentsFile));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/projects-v2') {
        // 虚拟项目（3.16.1 起 projects/project_roots 表）：别名迁移弹窗用 roots
        // 区分“目录已并入其他项目”与“项目已删除”。读不到时 available=false，
        // 注入端降级为纯 DOM 检测
        const data = await listVirtualProjects(dataRoot);
        json(res, 200, data
          ? { ok: true, available: true, ...data }
          : { ok: true, available: false, projects: [], deletedRoots: [] });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/import/list') {
        const body = await readBody(req);
        const result = await listImportSessions({
          dataRoot,
          source: body && body.source,
          showAll: !!(body && body.showAll),
          search: String((body && body.search) || '').slice(0, 200),
          roots: Array.isArray(body && body.roots) ? body.roots.filter((r) => typeof r === 'string').slice(0, 20) : [],
        });
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/import/run') {
        const body = await readBody(req);
        const result = await runImport({
          dataRoot,
          source: body && body.source,
          items: body && body.items,
          projectId: (body && body.projectId) || null,
        });
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/task-statuses') {
        // 批量会话终态 + 标题：注入侧剔除 syncer 卡滞的误报、alt+r 弹窗显示
        // 折叠项目会话标题都用它。读不到时 available=false，调用方按未确认处理
        const ids = (url.searchParams.get('ids') || '')
          .split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
        const statuses = ids.length ? await listTaskStatuses(dataRoot, ids) : {};
        json(res, 200, statuses !== null
          ? { ok: true, available: true, statuses }
          : { ok: true, available: false, statuses: {} });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/sessions-activity') {
        // 子会话最近活动时间（毫秒）：子代理 running 记录的新鲜度校验，
        // 长时间没动静的僵死记录不亮机器人（subagent-icon.js）
        const ids = (url.searchParams.get('ids') || '')
          .split(',').map((s) => s.trim()).filter(Boolean).slice(0, 300);
        const activity = ids.length ? await listSessionsActivity(dataRoot, ids) : {};
        json(res, 200, { ok: true, activity });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/workspace-sessions') {
        // 某工作区的任务会话 id（任务索引反查）：折叠项目行扫子代理运行状态的候选清单
        const path = url.searchParams.get('path') || '';
        const ids = path ? await listWorkspaceTaskIds(dataRoot, path) : [];
        json(res, 200, { ok: true, ids });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/workspace-subagent-activity') {
        // 工作区内子代理会话的最近活动时间（毫秒）：空闲回收的子代理保护。
        // 按会话库 directory 直查，不受 /workspace-sessions 的 30 条/7 天限制；
        // 读库失败返回 ok:false（调用方按“未知”处理，不当作没有活动）
        const at = await listWorkspaceSubagentActivity(dataRoot, url.searchParams.get('path') || '');
        if (at === null) json(res, 200, { ok: false });
        else json(res, 200, { ok: true, at });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/subagent-children') {
        // 会话的子代理子会话及最近活动时间（含嵌套）：子代理判活的主信号——
        // 应用的运行记录会把还在跑的长跑子代理误记为结束；已结束且没有后续活动的
        // 子代理不返回（last_outcome + turn_usage），否则中断或继续对话后图标会
        // 一直亮着（subagent-icon.js）
        const ids = (url.searchParams.get('ids') || '')
          .split(',').map((s) => s.trim()).filter(Boolean).slice(0, 300);
        const children = ids.length ? await listSubagentChildrenActivity(dataRoot, ids) : [];
        json(res, 200, { ok: true, children });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/background-bash') {
        // 后台 bash 任务在跑清单（进程握着的日志文件反查会话）：终端图标的信号，
        // 纯文件系统扫描，不拉会话快照（快照会 resume 会话，见 scanBackgroundBash）
        json(res, 200, scanBackgroundBash());
        return;
      }
      if (req.method === 'GET' && url.pathname === '/project-unread') {
        // 项目"真未读"任务数（排除错误态）：项目行蓝色未读徽标忽略红色错误行
        const ids = (url.searchParams.get('ids') || '')
          .split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100);
        const unread = ids.length ? await listProjectsUnread(dataRoot, ids) : {};
        json(res, 200, unread === null ? { ok: false } : { ok: true, unread });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/projects') {
        const settings = readSettings(settingsFile);
        const projects = (settings.recentProjects || []).map((p) => {
          let exists = false;
          try { exists = existsSync(p) && statSync(p).isDirectory(); } catch { /* ignore */ }
          return { path: p, name: basename(p.replace(/[\\/]+$/, '')), exists, openInTabs: isProjectOpenInTabs(settings, p) };
        });
        json(res, 200, { ok: true, projects });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/project/alias') {
        const body = await readBody(req);
        json(res, ...(await setAlias(body, configFile)));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/project/relocate') {
        const body = await readBody(req);
        json(res, ...(await relocateProject(body, dataRoot)));
        return;
      }
      // 系统原生目录选择器（弹窗式，请求保持至用户选择/取消）；start 仅作为起始目录
      if (req.method === 'GET' && url.pathname === '/pick-folder') {
        const start = url.searchParams.get('start') || '/';
        const title = (url.searchParams.get('title') || '选择文件夹').slice(0, 80);
        json(res, 200, { ok: true, ...(await pickFolderSystem(start, title)) });
        return;
      }
      // 会话拖动排序持久化：hint = 拖动落点所在的列表（project/pinned/section，
      // 缺省按数据判定），旧注入包的 scope（workspace/group-members）回退认作 hint；
      // 工作区列表重盖 updated_at，分组会话重写 members.sort_order
      if (req.method === 'POST' && url.pathname === '/task-order') {
        const body = await readBody(req);
        const ordered = Array.isArray(body?.ordered) ? body.ordered.filter((k) => typeof k === 'string') : [];
        if (ordered.length === 0) {
          json(res, 400, { ok: false, code: 'invalid-request', error: 'ordered 不能为空' });
          return;
        }
        const result = await reorderTasks(dataRoot, ordered, body.hint ?? body.scope);
        if (result.error) {
          json(res, 400, { ok: false, code: result.code, error: result.error });
          return;
        }
        json(res, 200, { ok: true, reload: true, ...result });
        return;
      }
      // 会话名锁定：读任务索引里重命名过的会话（title_overridden=1）标题表，
      // 注入侧据此把被自动标题覆盖的侧栏行钉回重命名值；响应带开关，
      // 注入侧按需拉取这一个端点即可（无轮询）
      if (req.method === 'GET' && url.pathname === '/pinned-titles') {
        // 先自动校正：桌面端打开会话时会把运行时缓存的旧标题写回任务索引（实测），
        // 对我们写过且 CLI custom 仍是所写标题的会话，把索引改回来再下发
        const config0 = loadConfig(configFile);
        if (config0.titleGen.customWritten && Object.keys(config0.titleGen.customWritten).length) {
          const repaired = await reconcileCustomTitles(dataRoot, config0.titleGen.customWritten);
          if (repaired.length) titleGenLog(dataRoot, `reconciled sess=${repaired.map((s) => s.slice(5, 13)).join(',')}`);
        }
        const r = await listOverriddenTitles(dataRoot);
        if (r.error) {
          json(res, 500, { ok: false, code: r.code, error: r.error });
          return;
        }
        const config = loadConfig(configFile);
        json(res, 200, { ok: true, enabled: config.features.titleLock !== false, titles: r.titles });
        return;
      }
      // —— 智能起名：配置读写 + 供应商列表 + 生成并写库 ——
      if (req.method === 'GET' && url.pathname === '/title-gen') {
        // 注入层带上它当前实际使用的界面语言：官方 setting.json 的语言切换有时
        // 不会立刻落盘，只靠文件判断会把日语界面当成英文
        const loc = titleGenLocaleKey(url.searchParams.get('locale')) || titleGenLocale();
        json(res, 200, { ok: true, titleGen: loadConfig(configFile).titleGen, defaultPrompt: titleGenDefaultPrompt(loc) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/title-gen') {
        const body = await readBody(req);
        if (body && typeof body === 'object' && body.titleGen && typeof body.titleGen === 'object') {
          // 读改写（loadConfig→改→saveConfig）放进跨进程锁内同步执行，
          // 防止与别的写入方互相覆盖整份配置
          await withConfigLock(configFile, () => {
            const current = loadConfig(configFile);
            const next = { ...current.titleGen, ...body.titleGen };
            // 选了列表内供应商：同步解析并保存其地址/密钥/协议副本——供应商日后
            // 被删，这份副本仍可直连（界面标注“已删除”并展开字段）；
            // 跟随会话不存副本（每次调用时按该会话实时解析）
            const providerId = (next.provider || '').trim();
            if (providerId && providerId !== 'session') {
              const found = listTitleGenProviders().find((p) => p.id === providerId);
              if (found) {
                next.baseUrl = found.baseUrl;
                next.apiKey = found.apiKey;
                next.format = found.format;
              }
              // 找不到（手输 id 或已删）：保留原有副本字段不动
            } else if (providerId === 'session') {
              // 跟随会话不存副本（每次调用时按该会话实时解析）
              next.baseUrl = '';
              next.apiKey = '';
              next.format = '';
            }
            current.titleGen = mergeTitleGenConfig(next);
            if (!saveConfig(configFile, current)) {
              json(res, 500, { ok: false, code: 'config-unreadable', error: 'zcodepro.json 读取失败或已损坏，保存中止（请先修好配置文件）' });
              return;
            }
            json(res, 200, { ok: true, titleGen: current.titleGen });
          });
          return;
        }
        json(res, 400, { ok: false, code: 'invalid-request', error: 'body 需包含 titleGen 对象' });
        return;
      }
      // 供应商下拉数据：与视觉代理同源同规则，但只列 helper 能在会话外直接
      // 调用的条目（有地址、密钥且协议可判定），并带可选模型列表；不回密钥
      if (req.method === 'GET' && url.pathname === '/title-gen/providers') {
        json(res, 200, {
          ok: true,
          providers: listTitleGenProviders().map(({ apiKey, ...rest }) => rest),
        });
        return;
      }
      // 生成（并可选写库）：text = 会话首条消息；sessId 指定且非 test 时按
      // “手动重命名”写入任务索引（已重命名的会话不会被动）；test = 设置面板
      // 的测试按钮，只生成不写库
      if (req.method === 'POST' && url.pathname === '/title-gen/run') {
        const body = await readBody(req);
        const text = typeof body?.text === 'string' ? body.text : '';
        if (!text.trim()) {
          json(res, 400, { ok: false, code: 'invalid-request', error: 'text 不能为空' });
          return;
        }
        const cfg = loadConfig(configFile).titleGen;
        if (cfg.enabled !== true && body.test !== true) {
          json(res, 400, { ok: false, code: 'title-gen-disabled', error: '智能起名未开启' });
          return;
        }
        // 会话 id 有 sess_ 与 session_ 两种前缀（新版应用为 session_），两种都认，
        // 否则新形式会话的标题永远不会写入数据库
        const sessId = typeof body?.sessId === 'string' && /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(body.sessId) ? body.sessId : '';
        const loc = titleGenLocaleKey(body?.locale) || '';
        let title;
        try {
          title = await generateTitleWith(cfg, text, dataRoot, sessId, loc);
        } catch (err) {
          titleGenLog(dataRoot, `generate-failed sess=${sessId.slice(0, 13)} err=${err?.message || err}`);
          // 设置面板的“测试”按钮失败不弹卡片（面板自己会显示报错）；自动起名失败才弹。
          // 注入侧还有重试（见 title-gen.js），中途那几次带 report:false：失败了不弹卡，
          // 免得卡片在随后一次就成功了的情况下仍留在右下角
          if (body?.test !== true && body?.report !== false) {
            noteTitleGenFailure(state, dataRoot, {
              sessId,
              providerId: cfg.provider, model: cfg.model,
              providerName: titleGenProviderName(cfg.provider), error: String(err?.message || err),
            });
          }
          throw err; // 交给外层统一 500
        }
        // 这次起来了：本会话先前写下的失败提示已经不成立，删掉
        clearTitleGenFailure(dataRoot, sessId);
        let written = false;
        let store = ''; // CLI 会话库写入结果：'' 成功 | skipped 原因 | 'error'
        if (sessId && body.test !== true) {
          // 已被手动重命名（或前次起名已写过）就整体跳过——手动重命名永远优先，
          // 也避免起名晚到的 CLI 写入盖掉用户的 custom 标题
          if (await isTaskTitleOverridden(dataRoot, sessId)) {
            json(res, 200, { ok: true, title, written: false, store: 'skipped: overridden' });
            return;
          }
          const r = await writeGeneratedTitle(dataRoot, configFile, sessId, title);
          if (r.error) {
            json(res, 500, { ok: false, code: r.error.code || 'index-error', error: r.error.message });
            return;
          }
          written = r.written;
          store = r.store;
        }
        json(res, 200, { ok: true, title, written, store });
        return;
      }
      // —— 提示词增强：配置读写 + 执行增强 ——
      if (req.method === 'GET' && url.pathname === '/prompt-enhance') {
        // defaultPrompt 按注入层报来的界面语言给：中文界面是中文那份，其余是英文那份
        const loc = url.searchParams.get('locale') || '';
        json(res, 200, { ok: true, promptEnhance: loadConfig(configFile).promptEnhance, defaultPrompt: promptEnhanceDefaultPrompt(loc) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/prompt-enhance') {
        const body = await readBody(req);
        if (body && typeof body === 'object' && body.promptEnhance && typeof body.promptEnhance === 'object') {
          // 读改写放进跨进程锁内同步执行（同 /title-gen）
          await withConfigLock(configFile, () => {
            const current = loadConfig(configFile);
            current.promptEnhance = mergePromptEnhanceConfig({ ...current.promptEnhance, ...body.promptEnhance });
            if (!saveConfig(configFile, current)) {
              json(res, 500, { ok: false, code: 'config-unreadable', error: 'zcodepro.json 读取失败或已损坏，保存中止（请先修好配置文件）' });
              return;
            }
            json(res, 200, { ok: true, promptEnhance: current.promptEnhance });
          });
          return;
        }
        json(res, 400, { ok: false, code: 'invalid-request', error: 'body 需包含 promptEnhance 对象' });
        return;
      }
      // 执行增强：text 是草稿正文（引用卡片已由注入层换成记号），mentions 是各
      // 记号对应的引用 Markdown（给模型做对照，按记号序号排），mark 是所用记号的
      // 序号（PROMPT_ENHANCE_MARKS 的下标）。失败交外层统一 500，注入层按错误码提示
      if (req.method === 'POST' && url.pathname === '/prompt-enhance/run') {
        const body = await readBody(req);
        const text = typeof body?.text === 'string' ? body.text : '';
        if (!text.trim()) {
          json(res, 400, { ok: false, code: 'prompt-enhance-invalid', error: '没有可增强的文字' });
          return;
        }
        if (text.length > PROMPT_ENHANCE_MAX_TEXT) {
          json(res, 400, { ok: false, code: 'prompt-enhance-too-long', error: `输入内容过长（上限 ${PROMPT_ENHANCE_MAX_TEXT} 字）` });
          return;
        }
        // 会话 id 有 sess_ 与 session_ 两种前缀，两种都认
        const sessId = typeof body?.sessId === 'string' && /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(body.sessId) ? body.sessId : '';
        const mentions = Array.isArray(body?.mentions) ? body.mentions.filter((s) => typeof s === 'string').slice(0, 200) : [];
        const mark = PROMPT_ENHANCE_MARKS[Number.isInteger(body?.mark) ? body.mark : 0] || PROMPT_ENHANCE_MARKS[0];
        const cfg = loadConfig(configFile).promptEnhance;
        const result = await enhancePromptWith(cfg, text, {
          locale: typeof body?.locale === 'string' ? body.locale : '',
          sessId,
          modelValue: typeof body?.modelValue === 'string' ? body.modelValue : '',
          mentions,
          mark,
          dataRoot,
        });
        json(res, 200, { ok: true, ...result });
        return;
      }
      // —— 划词翻译（/translate*）：翻译面板与设置页“翻译”标签共用 ————
      // 配置读写（照 /vision 的合并写语义：前端只提交认识的键，磁盘上多出的键保留）
      if (req.method === 'GET' && url.pathname === '/translate') {
        json(res, 200, { ok: true, config: readTranslateConfig(translateFile), file: translateFile });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/translate') {
        const body = await readBody(req);
        const [cfg, verr] = validateTranslateConfig(body?.config);
        if (verr) {
          json(res, 400, { ok: false, code: 'translate-invalid', error: verr });
          return;
        }
        try {
          writeTranslateConfig(translateFile, cfg);
        } catch (err2) {
          json(res, 500, { ok: false, code: 'translate-write', error: '写入 zcode-translate.json 失败: ' + (err2?.message || err2) });
          return;
        }
        json(res, 200, { ok: true, config: readTranslateConfig(translateFile) });
        return;
      }
      // —— 快捷提示词（/quick-prompt）：输入框弹窗与设置页“快捷提示词”标签共用 ————
      // 配置读写（与 /translate 同款：前端只提交认识的键，磁盘上多出的键保留）
      if (req.method === 'GET' && url.pathname === '/quick-prompt') {
        json(res, 200, { ok: true, config: readQuickPromptConfig(quickPromptFile), file: quickPromptFile });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/quick-prompt') {
        const body = await readBody(req);
        const [cfg, verr] = validateQuickPromptConfig(body?.config);
        if (verr) {
          json(res, 400, { ok: false, code: 'quick-prompt-invalid', error: verr });
          return;
        }
        try {
          writeQuickPromptConfig(quickPromptFile, cfg);
        } catch (err2) {
          json(res, 500, { ok: false, code: 'quick-prompt-write', error: '写入 zcode-quick-prompts.json 失败: ' + (err2?.message || err2) });
          return;
        }
        json(res, 200, { ok: true, config: readQuickPromptConfig(quickPromptFile) });
        return;
      }
      // 面板通道下拉：LLM 供应商（与智能起名同源，剔密钥）+ 机翻服务配置状态
      if (req.method === 'GET' && url.pathname === '/translate/providers') {
        json(res, 200, {
          ok: true,
          providers: listTitleGenProviders().map(({ apiKey, ...rest }) => rest),
          services: translateServicesStatus(translateFile),
        });
        return;
      }
      // 当前会话的模型信息（选“跟随当前会话”时前端据此自适应思考档位）：
      // 返回会话正在用的 provider/model/variant，以及该模型支持的档位列表
      if (req.method === 'GET' && url.pathname === '/translate/session-model') {
        const sessId = typeof url.searchParams.get('sessId') === 'string'
          && /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(url.searchParams.get('sessId'))
          ? url.searchParams.get('sessId') : '';
        let info = null;
        try {
          info = await getTaskProviderModel(dataRoot, sessId);
        } catch { info = null; }
        if (!info) {
          json(res, 200, { ok: true, session: null });
          return;
        }
        const all = listTitleGenProviders();
        const entry = all.find((p) => p.id === info.providerId)
          || all.find((p) => p.modelReasoning?.[info.modelId]);
        const rr = entry ? entry.modelReasoning?.[info.modelId] : null;
        json(res, 200, {
          ok: true,
          session: {
            providerId: info.providerId,
            modelId: info.modelId,
            variants: rr && Array.isArray(rr.variants) ? rr.variants : null,
            defaultVariant: rr?.defaultVariant || '',
          },
        });
        return;
      }
      // 执行翻译：机翻整段返回；LLM 单词出词典卡片；LLM 句子/段落默认整段，
      // stream=true 时以 SSE 增量返回（fetch 流式读取，不占用 json() 的单次应答）
      if (req.method === 'POST' && url.pathname === '/translate/do') {
        const body = await readBody(req);
        const text = typeof body?.text === 'string' ? body.text.trim() : '';
        if (!text) {
          json(res, 400, { ok: false, code: 'invalid-request', error: 'text 不能为空' });
          return;
        }
        if ([...text].length > TRANSLATE_MAX_TEXT) {
          json(res, 400, { ok: false, code: 'translate-too-long', error: `文本超过 ${TRANSLATE_MAX_TEXT} 字符上限` });
          return;
        }
        const channel = (body?.channel && typeof body.channel === 'object') ? body.channel : {};
        const cfg = readTranslateConfig(translateFile);
        const sessId = typeof body?.sessId === 'string' && /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(body.sessId) ? body.sessId : '';
        const targetLang = typeof body?.targetLang === 'string' && /^[a-z]{2,8}$/.test(body.targetLang) ? body.targetLang : cfg.targetLang;
        const effTarget = targetLangFor(text, targetLang);
        const isWord = body?.mode === 'word' || (body?.mode !== 'text' && isWordText(text));
        const promptRaw = typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt
          : ((cfg.prompts.find((p) => p.id === (body?.promptId || cfg.promptId)) || cfg.prompts[0]) || {}).prompt || '';
        const thinking = resolveThinkingForChannel(channel);
        if (channel.type === 'mt') {
          try {
            const r = await translateMt(translateFile, typeof channel.service === 'string' ? channel.service : '', { text, targetLang: effTarget });
            json(res, 200, {
              ok: true,
              kind: r.dict ? 'dict' : 'trans',
              dict: r.dict || null,
              trans: r.dict ? null : { text: r.paragraphs.join('\n'), sourceLang: r.detectedLang || '' },
            });
          } catch (err) {
            json(res, 500, { ok: false, code: 'translate-mt', error: err?.message || String(err) });
          }
          return;
        }
        let conn;
        try {
          conn = await resolveTranslateConn(channel, dataRoot, sessId);
        } catch (err) {
          json(res, 400, { ok: false, code: 'translate-conn', error: err?.message || String(err) });
          return;
        }
        const opts = { text, isWord, prompt: renderTranslatePrompt(promptRaw, effTarget), targetLang: effTarget, thinking };
        const label = (!channel.provider || channel.provider === 'session') ? `会话 · ${conn.model}` : `${channel.provider} · ${conn.model}`;
        if (body?.stream === true && !opts.isWord) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
          const send = (o) => { if (!res.writableEnded) res.write('data: ' + JSON.stringify(o) + '\n\n'); };
          const abort = new AbortController();
          req.on('close', () => abort.abort());
          try {
            await streamTranslateText(conn, opts, send, abort.signal);
          } catch (err) {
            send({ type: 'error', error: err?.message || String(err) });
          } finally {
            try { res.end(); } catch { /* 客户端已断开 */ }
          }
          return;
        }
        try {
          const r = await translateJson(conn, opts);
          json(res, 200, { ok: true, kind: r.kind, dict: r.dict || null, trans: r.trans || null, label });
        } catch (err) {
          json(res, 500, { ok: false, code: 'translate-llm', error: err?.message || String(err) });
        }
        return;
      }
      // 通道测试：固定样例走所选通道（设置页测试按钮用）
      if (req.method === 'POST' && url.pathname === '/translate/test') {
        const body = await readBody(req);
        const channel = (body?.channel && typeof body.channel === 'object') ? body.channel : {};
        const text = 'Hello, world! The quick brown fox jumps over the lazy dog.';
        const cfg = readTranslateConfig(translateFile);
        const effTarget = targetLangFor(text, cfg.targetLang);
        try {
          if (channel.type === 'mt') {
            const r = await translateMt(translateFile, typeof channel.service === 'string' ? channel.service : '', { text, targetLang: effTarget });
            json(res, 200, { ok: true, output: r.paragraphs.join('\n') });
            return;
          }
          const conn = await resolveTranslateConn(channel, dataRoot, '');
          const promptRaw = ((cfg.prompts.find((p) => p.id === cfg.promptId) || cfg.prompts[0]) || {}).prompt || '';
          const r = await translateJson(conn, {
            text, isWord: false, prompt: renderTranslatePrompt(promptRaw, effTarget), targetLang: effTarget,
            thinking: resolveThinkingForChannel(channel),
          });
          json(res, 200, { ok: true, output: r.trans ? r.trans.text : '' });
        } catch (err) {
          json(res, 500, { ok: false, code: 'translate-test', error: err?.message || String(err) });
        }
        return;
      }
      // 查询历史：面板记录（POST）与回看（GET）；history.enabled=false 时不读不写
      if (req.method === 'GET' && url.pathname === '/translate/history') {
        const cfg = readTranslateConfig(translateFile);
        json(res, 200, { ok: true, items: cfg.history.enabled ? readTranslateHistory(translateFile) : [] });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/translate/history') {
        const body = await readBody(req);
        const cfg = readTranslateConfig(translateFile);
        if (cfg.history.enabled && typeof body?.text === 'string' && body.text.trim()) {
          try {
            appendTranslateHistory(translateFile, { text: body.text, kind: body.kind, label: body.label }, cfg.history.limit);
          } catch { /* 历史写失败不影响翻译主流程 */ }
        }
        json(res, 200, { ok: true });
        return;
      }
      // 手动自动重命名（任务行悬浮按钮 / 右键菜单入口）：取会话最近 N 轮问答按
      // 提示词生成标题并按“手动重命名”写库。用户显式动作：已重命名过也照写
      //（force），不受启用开关限制（入口各有开关）；生成失败交外层统一 500
      if (req.method === 'POST' && url.pathname === '/title-gen/rename') {
        const body = await readBody(req);
        const sessId = typeof body?.sessId === 'string' && /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(body.sessId) ? body.sessId : '';
        if (!sessId) {
          json(res, 400, { ok: false, code: 'invalid-request', error: 'sessId 不能为空' });
          return;
        }
        const cfg = loadConfig(configFile).titleGen;
        let material;
        try {
          material = await readRecentQa(dataRoot, sessId, cfg.recentQa);
        } catch (err) {
          titleGenLog(dataRoot, `rename-read-error sess=${sessId.slice(0, 13)} err=${err?.message || err}`);
          json(res, 500, { ok: false, code: 'read-error', error: err?.message || '读取会话内容失败' });
          return;
        }
        if (!material) {
          json(res, 200, { ok: false, code: 'no-content', error: '会话还没有问答内容' });
          return;
        }
        let title;
        const loc = titleGenLocaleKey(body?.locale) || '';
        try {
          title = await generateTitleWith(cfg, material, dataRoot, sessId, loc);
        } catch (err) {
          titleGenLog(dataRoot, `rename-generate-failed sess=${sessId.slice(0, 13)} err=${err?.message || err}`);
          throw err; // 交给外层统一 500
        }
        const r = await writeGeneratedTitle(dataRoot, configFile, sessId, title, { force: true });
        if (r.error) {
          json(res, 500, { ok: false, code: r.error.code || 'index-error', error: r.error.message });
          return;
        }
        // 手动重命名成功了：这个会话的失败提示同样不成立
        clearTitleGenFailure(dataRoot, sessId);
        json(res, 200, { ok: true, title, written: r.written, store: r.store });
        return;
      }
      // —— zcode-vision 插件（图片视觉代理）：设置弹窗“视觉代理”标签页读写 ————
      if (req.method === 'GET' && url.pathname === '/vision') {
        const file = visionFile;
        let parsed = readJsonFile(file);
        // 装了 zcode-pro 默认启用识图卡片（插件纯安装默认关，纯文本展示）：
        // 只补从未写过的配置，用户显式设过 cardUi（含 false）不覆盖
        if (parsed && typeof parsed === 'object' && !('cardUi' in parsed)) {
          // 写前重读一次拿最新值合并：与插件侧的模板升级等写方并发时，
          // 拿读取时的旧快照整份写回会把对方刚写的键盖掉
          const fresh = readJsonFile(file);
          const base = (fresh && typeof fresh === 'object') ? fresh : parsed;
          if (!('cardUi' in base)) {
            const merged = { ...base, cardUi: true };
            try {
              const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者撕裂
              writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
              renameSync(tmp, file);
            } catch { /* 补写失败下次再试，不阻塞读取 */ }
          }
        }
        if (parsed === null && existsSync(file)) {
          json(res, 500, { ok: false, code: 'vision-read', error: 'zcode-vision.json 不是合法 JSON' });
          return;
        }
        json(res, 200, { ok: true, config: parsed, file, hook: findVisionHook(), pluginVersion: installedPluginVersion('zcode-vision') });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/vision') {
        const body = await readBody(req);
        const [cfg, err] = validateVisionConfig(body?.config);
        if (err) {
          json(res, 400, { ok: false, code: 'vision-invalid', error: err });
          return;
        }
        try {
          const file = visionFile;
          // 与磁盘旧配置合并（本块曾两次被并发改动覆盖回全量覆盖）：前端按自己
          // 的字段重建整份配置，直接覆盖会丢插件新增、面板还不认识的键
          //（cardSandboxBudget/cardUi/interceptMode 等）
          const merged = { ...(readJsonFile(file) || {}), ...cfg };
          // forceIntercept 为 null = 面板选了「自动」：从磁盘配置删掉该键，恢复插件缺省联动
          if (cfg.forceIntercept === null) delete merged.forceIntercept;
          const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者撕裂
          writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
          renameSync(tmp, file);
        } catch (err2) {
          json(res, 500, { ok: false, code: 'vision-write', error: '写入 zcode-vision.json 失败: ' + (err2?.message || err2) });
          return;
        }
        json(res, 200, { ok: true, config: cfg });
        return;
      }
      // 卡死看门狗的扫描：读 ZCode 的运行日志（当天和前一天两份，按本地日期命名），识别三类卡死。
      // 跨天起步的任务在昨天那份里。每条带 ageSec（从开始算）与 silenceSec（对应会话最后一条
      // 日志距今），阈值由前端按配置判断。
      //   终端：background_task.tracking.started 后一直等不到 terminal（只认 exec_*；
      //     agent_* 从不发 terminal，按 spawned/completed 单独配对）。
      //   子代理：subagent.spawned 后等不到 subagent.completed；失败的子代理只落 turn.failed，
      //     所以子会话的 turn.completed/turn.failed 也算这个子代理终结。
      //   主轮：turn.started 后等不到 turn.completed/turn.failed；同一会话已经有
      //     终端/子代理条目时不再报主轮（一个原因只出一张卡）。等用户回答或等审批
      //     的回合没在跑，不算卡死。用户点停（v4.stop）会清掉该会话未完结的主轮。
      // 另外得出失败之后没有再跑过的会话（failed），交给注入层按继续节奏处理。
      //
      // 日志目录是 ZCode 自己的（zcodeLogDir），不是 zcode-pro 的数据根。
      // 日志只在末尾追加，所以记住每个文件读到哪，之后只读新追加的部分（以前每问一次都把两份
      // 整个重读：实测一天 121MB 时一次 0.93 秒、多占 298MB 内存）。攒下的结论放在 stuckScan 里，
      // 跨天之后要读的文件换了一份，从头读；文件被重写（变小了、换了一个文件、开头的内容变了）
      // 也从头读
      function findStuckTasks() {
        const now = Date.now();
        const dayKey = zcodeLogName(new Date(now));
        if (!stuckScan || stuckScan.dayKey !== dayKey) stuckScan = { dayKey, files: {}, state: null };
        const dir = zcodeLogDir();
        const plan = [];
        let reread = !stuckScan.state;
        for (const offset of [864e5, 0]) {
          const name = zcodeLogName(new Date(now - offset));
          const file = join(dir, name);
          let info;
          try { info = statSync(file); } catch { plan.push({ name, file, missing: true }); continue; }
          const head = fileHead(file);
          const prev = stuckScan.files[name];
          const appendOnly = Boolean(prev) && prev.ino === info.ino && prev.dev === info.dev
            && prev.head === head && info.size >= prev.offset;
          if (!appendOnly) reread = true;
          plan.push({ name, file, size: info.size, from: appendOnly ? prev.offset : 0, ino: info.ino, dev: info.dev, head });
        }
        if (reread) {
          stuckScan.state = {
            openTasks: new Map(), // exec taskId -> { taskId, sessionId, startedAt }
            openTurns: new Map(), // `${sessionId}|${turnId}` -> { turnId, sessionId, startedAt }
            openSubs: new Map(), // agentId -> { agentId, sessionId, startedAt }
            lastEvent: new Map(), // sessionId -> { ts, name, toolName }
            turnFailed: new Map(), // sessionId -> 最近一次 turn.failed（附失败消息）
            lastTurnOutcome: new Map(), // sessionId -> 最近一次回合结束的形态（completed / failed）
            // sessionId -> 最近一次 turn.completed 的时间。和上面那张分开记：这张不因为之后又失败
            // 而丢掉“它正常跑完过回合”这件事（核对回合停止钩子用，见 stopHookStale）。子代理会话不记
            turnCompleted: new Map(),
            lastTurnStart: new Map(), // sessionId -> 最近一次 turn.started 的时间
            lastFailMsg: new Map(), // sessionId -> 最近一次请求失败的 { message, statusCode, reason, retryable }
            lastStopMark: new Map(), // sessionId -> 最近一次 v4.stop.* 事件时间（用户点停的痕迹）
          };
          for (const p of plan) if (!p.missing) p.from = 0;
        }
        const { openTasks, openTurns, openSubs, lastEvent, turnFailed, lastTurnOutcome, turnCompleted, lastTurnStart, lastFailMsg, lastStopMark } = stuckScan.state;
        const closeTurns = (sessionId, turnId) => {
          if (turnId) openTurns.delete(`${sessionId}|${turnId}`);
          else for (const [k, v] of openTurns) if (v.sessionId === sessionId) openTurns.delete(k);
        };
        const consume = (line) => {
          if (!line) return;
          const ts = line.match(/"timestamp":"([^"]+)"/)?.[1];
          const sid = line.match(/"sessionId":"([^"]+)"/)?.[1];
          const evName = line.match(/"event":"([^"]+)"/)?.[1];
          const toolName = line.match(/"toolName":"([^"]+)"/)?.[1];
          if (ts && sid) {
            const cur = lastEvent.get(sid);
            if (!cur || ts > cur.ts) lastEvent.set(sid, { ts, name: evName, toolName });
          }
          let e = null;
          const parse = () => {
            if (e === null) {
              try { e = JSON.parse(line); } catch { e = {}; }
            }
            return e;
          };
          if (line.includes('background_task.tracking.')) {
            const taskId = parse()?.context?.taskId;
            if (taskId && taskId.startsWith('exec_')) {
              if (evName === 'background_task.tracking.started') {
                openTasks.set(taskId, { taskId, sessionId: sid, startedAt: ts });
              } else if (evName === 'background_task.tracking.terminal') {
                openTasks.delete(taskId);
              }
            }
          }
          if (line.includes('"event":"subagent.spawned"') || line.includes('"event":"subagent.completed"')) {
            const agentId = parse()?.context?.agentId;
            if (agentId) {
              if (evName === 'subagent.spawned') openSubs.set(agentId, { agentId, sessionId: sid, startedAt: ts });
              else if (evName === 'subagent.completed') openSubs.delete(agentId);
            }
          }
          if (line.includes('"event":"turn.started"') || line.includes('"event":"turn.completed"') || line.includes('"event":"turn.failed"') || line.includes('"event":"model.request.failed"')) {
            const p = parse();
            const turnId = p?.turnId || p?.context?.turnId;
            if (evName === 'turn.started' && sid && (!lastTurnStart.has(sid) || ts > lastTurnStart.get(sid))) {
              lastTurnStart.set(sid, ts);
            }
            // 回合一开头就清掉上一次请求失败的消息和状态码：turn.failed 只认本次回合内的
            // 请求失败。不清的话，同会话早先的 401/402/403 会跟着后来的 turn.failed 一起
            // 带出去，被注入层判成重试也不会好的错误
            if (evName === 'turn.started' && sid) lastFailMsg.delete(sid);
            if (evName === 'turn.started' && sid && turnId) {
              openTurns.set(`${sid}|${turnId}`, { turnId, sessionId: sid, startedAt: ts });
            } else if (evName === 'turn.completed' || evName === 'turn.failed') {
              if (sid) closeTurns(sid, turnId);
              // 子代理会话的回合结束（成功或失败）也代表这个子代理结束了
              if (sid) {
                const agentId = sid.startsWith('sess_subagent_') ? sid.slice('sess_subagent_'.length) : p?.context?.agentId;
                if (agentId) openSubs.delete(agentId);
              }
              if (evName === 'turn.failed' && sid) {
                // 失败前 10 秒内点过停止、而且那次停止之后没有再起过回合 = 用户主动终止，不列入待救。
                // 后半句不能省：点停之后马上又发了“继续”的话，新回合很快失败时离那次点停还不到
                // 10 秒，不能算成用户停的（卡片上的“继续”就是这么做的：点停悬着的回合，再发继续）
                const stopAt = lastStopMark.get(sid);
                const stopped = stopAt !== undefined
                  && !(lastTurnStart.has(sid) && Date.parse(lastTurnStart.get(sid)) > stopAt)
                  && Date.parse(ts) - stopAt <= 10_000;
                // 带上失败原因对应的 HTTP 状态码：供应商换一种说法（“out of credit”
                // 之类）时，关键词表认不出，状态码 401/402/403 认得出来
                const lastFail = lastFailMsg.get(sid) || {};
                turnFailed.set(sid, {
                  sessionId: sid,
                  failedAt: ts,
                  message: lastFail.message || '',
                  statusCode: lastFail.statusCode || 0,
                  // ZCode 自己对这次失败的判定（事件里的 reason、retryable）：注入层据此认出
                  // “ZCode 说不可重试、而且原因是重试也不会好的那几种”的失败
                  reason: lastFail.reason || '',
                  retryable: lastFail.retryable === true,
                  stopped,
                });
                lastTurnOutcome.set(sid, { outcome: 'failed', ts });
              } else if (evName === 'turn.completed' && sid) {
                // 会话正常跑完一个回合：连续失败次数在调用方据此归零；
                // 同时把这条失败从“待救”里删掉——不删的话，一个会话只要历史上失败过
                // 一次，之后跑到天亮都会被当成“还没续上”，既弹假卡片又往已恢复的会话里
                // 多插一次继续（实测：07:46 失败后 3 毫秒就重开了新回合，11 小时后的扫描
                // 仍然把它当待救，发出了一次多余的“继续”）
                turnFailed.delete(sid);
                lastTurnOutcome.set(sid, { outcome: 'completed', ts });
                if (!sid.startsWith('sess_subagent_')) turnCompleted.set(sid, ts);
              }
            } else if (evName === 'model.request.failed' && sid && p?.context && typeof p.context === 'object') {
              const code = Number(p.context.statusCode);
              lastFailMsg.set(sid, {
                message: String(p.context.statusMessage || ''),
                statusCode: Number.isFinite(code) ? code : 0,
                reason: typeof p.context.reason === 'string' ? p.context.reason : '',
                retryable: p.context.retryable === true,
              });
            }
          }
          if (line.includes('"event":"v4.stop')) {
            const p = parse();
            if (p?.sessionId) {
              if (ts) lastStopMark.set(p.sessionId, Date.parse(ts));
              closeTurns(p.sessionId); // 用户主动停止的回合不再算卡死
            }
          }
        };
        for (const p of plan) {
          if (p.missing) { delete stuckScan.files[p.name]; continue; }
          try {
            const end = readLinesFrom(p.file, p.from, consume);
            stuckScan.files[p.name] = { offset: end, ino: p.ino, dev: p.dev, head: p.head };
          } catch { delete stuckScan.files[p.name]; }
        }
        const out = [];
        const lastTs = (sessionId, fallback) => Date.parse(lastEvent.get(sessionId)?.ts || fallback);
        const addStuck = (kind, item, silenceSessionId = item.sessionId) => {
          const ageSec = Math.round((now - Date.parse(item.startedAt)) / 1000);
          const silenceSec = Math.round((now - lastTs(silenceSessionId, item.startedAt)) / 1000);
          if (ageSec > 0 && ageSec < 24 * 3600) out.push({ ...item, kind, ageSec, silenceSec });
        };
        for (const t of openTasks.values()) addStuck('terminal', t);
        for (const s of openSubs.values()) {
          // 子代理自己的会话日志更能代表它是否还在动
          addStuck('subagent', { ...s, taskId: `subagent:${s.agentId}` }, `sess_subagent_${s.agentId}`);
        }
        const busySessions = new Set(out.map((t) => t.sessionId));
        for (const t of openTurns.values()) {
          const le = lastEvent.get(t.sessionId);
          // 等用户回答/等审批的回合没在跑，不算卡死
          if (le && (le.name === 'tool.permission.evaluated'
            || ((le.name === 'tool.call.started' || le.name === 'tool.call.completed')
              && (le.toolName === 'AskUserQuestion' || le.toolName === 'ExitPlanMode')))) continue;
          if (busySessions.has(t.sessionId)) continue;
          addStuck('turn', { ...t, taskId: `turn:${t.turnId}` });
        }
        // 失败会话：turn.failed 之后该会话没有再继续的样子，交给注入层按继续节奏判断。
        // 覆盖桌面当前视图之外的会话（手机端/后台的 v4 会话在界面里看不到横幅）。
        // 这里只做两件事：算「失败距今多久」与「最后一条事件距今多久」，安静够不够久
        // 由调用方按继续节奏（快/标准/保守/自定义）判——之前用「失败后 60 秒内不许有
        // 事件」一刀切，遇到失败后晚到一条清理事件（实测 MCP 连接释放晚 5 分钟）就把
        // 这次失败永久丢掉，等待参数调多小都没用。用户点停的（stopped）不救：这样的条目
        // 照样列出来，但带上 stopped 标志，由注入层按这个标志跳过。不在这一步过滤，是因为
        // 注入层还得靠它区分“用户自己点停的”和“用户新发消息把上一回合顶掉的”——两种的
        // 失败文案都是 Model request was cancelled.，只看文案分不出来
        // 不按“失败距今多久”筛（2026-12-06 去掉了原来的 12 小时限制）：下午失败的会话
        // 隔夜重启后仍要被接手。能找到多早的失败由上面读的日志决定：当天和前一天两份。
        // 失败时间比现在还晚的（时钟回拨才会出现）不算
        const failed = [];
        for (const f of turnFailed.values()) {
          const ageSec = Math.round((now - Date.parse(f.failedAt)) / 1000);
          const lastTs = Date.parse(lastEvent.get(f.sessionId)?.ts || f.failedAt);
          const quietSec = Math.max(0, Math.round((now - lastTs) / 1000));
          if (ageSec > 0) failed.push({ ...f, ageSec, quietSec });
        }
        return {
          tasks: out.sort((a, b) => b.ageSec - a.ageSec),
          failed: failed.sort((a, b) => b.ageSec - a.ageSec),
          // 最近跑完回合的会话：调用方据此把「连续失败次数」归零（会话好了就翻篇）
          completed: [...lastTurnOutcome.entries()]
            .filter(([, v]) => v.outcome === 'completed' && now - Date.parse(v.ts) < 12 * 3600 * 1000)
            .map(([sessionId, v]) => ({ sessionId, completedAt: v.ts })),
          // 最近起过回合的会话及最后一次 turn.started 的时间：调用方据此区分
          // “继续发出后会话跑了回合（还在跑或已结束）”和“一个回合都没跑”
          started: [...lastTurnStart.entries()]
            .filter(([, ts]) => now - Date.parse(ts) < 12 * 3600 * 1000)
            .map(([sessionId, startedAt]) => ({ sessionId, startedAt })),
        };
      }
      // 回合停止钩子有没有跟着最近的回合结束一起运行。
      // ZCode 只在会话进程启动时读一次钩子登记：登记变了（升级 zcode-pro、刚装上）之后，已经在
      // 运行的会话还按旧登记执行；旧登记起不来时每次回合结束都什么都不发生，也没人报错
      //（2026-12-14 实测：一个会话的进程比登记修正早启动 9 分钟，之后它每次回合结束钩子都没跑，
      // 空回复续写整段失效，ZCode 的日志里也没有失败记录）。
      // 核对办法：钩子每跑一次，会在诊断日志里记一行带会话号的记录（readStopHookSeen）。有会话
      // 正常跑完了回合、却没有它那一行，就是没跟着跑。拿三天半的真实日志核过：钩子正常时，
      // 非子代理会话的每一次回合结束前后都有它的一次运行（198 次，一次不漏）。
      // 返回 true = 有这种会话，设置页据此提示“重启 ZCode 后生效”。acFile 是自动继续的配置文件
      function stopHookStale(acFile) {
        findStuckTasks(); // 把运行日志读到最新（增量读：之前扫描过就只读新追加的部分）
        const done = stuckScan.state.turnCompleted;
        if (!done || !done.size) return false;
        const { seen, times } = readStopHookSeen(join(acRoot(), 'stop-hook.log'));
        const now = Date.now();
        // 只看宿主这个进程启动之后、最近 24 小时内的回合结束。自动继续的配置在那之后保存过的话，
        // 从保存那次看起：关着自动继续的时候钩子不写日志，那段时间的回合结束不算它没跑
        let since = now - Math.trunc(process.uptime() * 1000);
        try { since = Math.max(since, Math.trunc(statSync(acFile).mtimeMs)); } catch { /* 配置文件还没有：只按进程启动时间 */ }
        for (const [sid, at] of done) {
          const t = Date.parse(at);
          // 头 2 秒不看：宿主刚启动时 ZCode 可能正好在收尾一个回合
          if (!(t > since + 2000) || now - t > 86400_000) continue;
          // 这个会话：钩子在它这次回合结束时（前 2 秒之内）跑过，或者之后跑过
          const mine = seen.get(sid);
          if (mine !== undefined && mine >= t - 2000) continue;
          // 诊断日志里还是老格式（不带会话号）的那次：退一步按时间对，前后 5 秒 / 2 秒内有任意一次运行
          if (times.some((x) => x >= t - 5000 && x <= t + 2000)) continue;
          return true;
        }
        return false;
      }
      // 一次请求里要读好几个会话时复用数据库连接。以前每个会话、每个库各开关一次：失败会话和
      // 悬空任务一多，一次 /ac-stuck 要开关几十次。同一个库文件只开一个只读连接，用完由调用方关
      function sqliteOpener() {
        const dbs = new Map(); // 库文件路径 -> 连接
        return {
          async open(dbFile) {
            if (!existsSync(dbFile)) return null;
            let db = dbs.get(dbFile);
            if (!db) {
              const { DatabaseSync } = await import('node:sqlite');
              db = new DatabaseSync(dbFile, { readOnly: true, timeout: 2000 });
              dbs.set(dbFile, db);
            }
            return db;
          },
          close() {
            for (const db of dbs.values()) {
              try { db.close(); } catch { /* 已经关了 */ }
            }
            dbs.clear();
          },
        };
      }
      async function openSqlite(dbFile) {
        if (!existsSync(dbFile)) return null;
        const { DatabaseSync } = await import('node:sqlite');
        return new DatabaseSync(dbFile, { readOnly: true, timeout: 2000 });
      }
      // 按会话号在库里查一行。opener 传了就复用它的连接（调用方负责关）；没传就自己开一个、查完关掉。
      // 库不在、查不到、读不了（旧会话、旧运行时没有 node:sqlite）都返回 fallback：拿不准就当没有
      // 这个信息，调用方按原来的办法处理
      async function readSessionRow(dbFile, opener, sql, sessionId, pick, fallback) {
        let own = null;
        try {
          const db = opener ? await opener.open(dbFile) : (own = await openSqlite(dbFile));
          if (!db) return fallback;
          return pick(db.prepare(sql).get(sessionId));
        } catch {
          return fallback;
        } finally {
          try { own?.close(); } catch { /* 已经关了 */ }
        }
      }
      // 会话当前选的模型。用来判“不限次数”的会话（Start Plan 这类 providerId 形如
      // account:bigmodel-start-plan），见下面 readUnlimitedSessions
      async function readSessionModelSelection(sessionId, opener = null) {
        return readSessionRow(zcodeSessionDbFile(), opener,
          "select id, data from session_entry where session_id = ? and type = 'runtime/model_selection' order by time_created desc limit 1",
          sessionId,
          (row) => {
            if (!row || !row.data) return null;
            const parsed = JSON.parse(row.data);
            const sel = parsed && parsed.modelSelection;
            if (!sel || typeof sel.providerId !== 'string') return null;
            return { entryId: row.id, data: parsed, providerId: sel.providerId, modelId: sel.modelId || '' };
          }, null);
      }
      // 会话标题：会话库 session 表的 title。界面外的会话在侧栏虚拟列表里没渲染出来，
      // 注入层拿不到 DOM 里的名字，只剩 sess_xxx 一串；卡片上显示这个更好认
      async function readSessionTitle(sessionId, opener = null) {
        const title = await readSessionRow(zcodeSessionDbFile(), opener, 'select title from session where id = ? limit 1', sessionId,
          (row) => (row && typeof row.title === 'string' ? row.title.trim() : ''), '');
        return title.slice(0, 120);
      }
      // 这个会话在侧栏里有没有行可点。侧栏读的是任务索引库（v2/tasks-index.sqlite），
      // 只列未归档的（archived=0）；归档的会话没有行可点，注入层点不到就切不过去，
      // 只能弹卡片。归档是界面侧自己写的标记，会话库 db.sqlite 里的 time_archived 不同步
      //（实测 10 个归档会话全是 null），所以查索引库。
      // 顺便读出它属于哪个项目（project_id，和侧栏分区上的 data-project-id 是同一个值；
      // 不属于任何项目的会话这里是空的，它们列在“任务”分区里）。注入层切过去之前只展开
      // 这一个分区，靠的就是它。
      // 查不到（旧版本没有这个库、库被锁）返回 null：拿不准就当没有这个信息，
      // 注入层照原样试一次，别因为读不到就误判成切不过去
      async function readTaskArchived(sessionId, opener = null) {
        return readSessionRow(join(acRoot(), 'v2', 'tasks-index.sqlite'), opener,
          'select archived, deleted, project_id from tasks where task_id = ? limit 1', sessionId,
          (row) => (row ? {
            archived: Number(row.archived) === 1,
            deleted: Number(row.deleted) === 1,
            projectId: row.project_id ? String(row.project_id) : '',
          } : null), null);
      }
      // 按会话当前选的供应商挑出“不限次数”的会话：Start Plan（账号型 / builtin 型）与 BigModel
      // 免费档（builtin:bigmodel，apiKey 为空但走登录态）。它们在“模型繁忙”这类瞬时错误上会反复
      // 失败（实测 GLM-5.4/5.3/5.3-Flash 都可能返回 1005 余额不足或 rate_limited），次数上限会让
      // 任务停在半路
      async function readUnlimitedSessions(sessionIds) {
        const out = [];
        if (!Array.isArray(sessionIds) || !sessionIds.length) return out;
        const opener = sqliteOpener();
        try {
          for (const sid of sessionIds) {
            const sel = await readSessionModelSelection(sid, opener);
            if (sel && isUnlimitedProvider(sel.providerId)) out.push(sid);
          }
        } finally {
          opener.close();
        }
        return out;
      }
      function isUnlimitedProvider(providerId) {
        const id = String(providerId || '');
        if (/start-plan/.test(id)) return true;
        if (id === 'builtin:bigmodel' || id === 'account:bigmodel') return true;
        return false;
      }
      // —— 自动继续：设置弹窗“自动继续”标签页读写 ~/.zcode/auto-continue.json
      //    （回合失败/截断自动继续的开关与文案）——
      if (req.method === 'GET' && url.pathname === '/auto-continue') {
        const file = defaultAutoContinueFile();
        const parsed = readJsonFile(file);
        if (parsed === null && existsSync(file)) {
          json(res, 500, { ok: false, code: 'ac-read', error: 'auto-continue.json 不是合法 JSON' });
          return;
        }
        // 读取时顺手迁移旧键：老版本存的参数换算成自定义档，迁移结果落盘（改前留 .bak），
        // 界面拿到的永远是当前结构
        const { cfg, changed } = migrateAutoContinueConfig(parsed || {});
        if (changed) {
          try {
            if (existsSync(file)) copyFileSync(file, file + '.bak');
            // 先写临时文件再改名：写到一半断了也不会留下半份配置
            writeFileSync(file + '.tmp', JSON.stringify(cfg, null, 2) + '\n', 'utf-8');
            renameSync(file + '.tmp', file);
          } catch { /* 迁移写盘失败不影响本次读取；下次 GET 再试 */ }
        }
        // hooksEnabled：ZCode 的钩子总开关开着没有（关着时登记了也不生效）。
        // hookStale：总开关开着、自动继续也开着，但最近有会话跑完回合时回合停止钩子没有跟着运行
        //（登记改了要等会话进程重启才生效，见 stopHookStale）。两种开关有一个关着就不核对
        const hooksOn = hooksSwitchOn();
        const hookStale = cfg.enabled !== false && hooksOn ? stopHookStale(file) : false;
        json(res, 200, { ok: true, config: cfg, file, hooksEnabled: hooksOn, hookStale });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/auto-continue') {
        const body = await readBody(req);
        const cfg = body?.config;
        if (!cfg || typeof cfg !== 'object') {
          json(res, 400, { ok: false, code: 'ac-invalid', error: '缺少 config 对象' });
          return;
        }
        let saved = null;
        try {
          const file = defaultAutoContinueFile();
          // 只保留白名单内的已知键：旧键（maxRetries 等）不跟着回写，写一次就清干净。
          // 合并规则：先各自收窄、再合并——请求体里“没配置”的数字键（给了 null、空串、布尔值，
          // 如 maxConsecutive: null）收窄后整个丢掉，于是回落到磁盘上的旧值，不会把用户原来的
          // 设置覆盖掉。非数字的字符串（maxConsecutive: 'abc'）不算没配置：按默认值收窄后照样覆盖
          // custom 是嵌套对象，单独逐字段合并，否则只改倍数的请求会把起步等待一起冲掉。
          // 磁盘上还是老结构（1.14.0 的节奏档、更早的 maxRetries 等）、而这次请求只带了一部分键时，
          // 先按 GET 同一个规则迁移：不迁的话旧键在合并时直接丢掉，用户当时选的等待时间就变成了
          // 新的默认值。迁移前的原件同样留 .bak
          const { cfg: migratedDisk, changed: diskMigrated } = migrateAutoContinueConfig(readJsonFile(file) || {});
          if (diskMigrated) {
            try { if (existsSync(file)) copyFileSync(file, file + '.bak'); } catch { /* 留不下备份不影响这次保存 */ }
          }
          const disk = sanitizeAutoContinueConfig(migratedDisk);
          const patch = sanitizeAutoContinueConfig(cfg);
          const merged = { ...disk, ...patch };
          if (disk.custom || patch.custom) {
            merged.custom = {
              startSec: patch.custom?.startSec ?? disk.custom?.startSec ?? DEFAULT_START_SEC,
              factor: patch.custom?.factor ?? disk.custom?.factor ?? DEFAULT_FACTOR,
            };
          }
          const tmp = file + '.tmp';
          writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
          renameSync(tmp, file);
          saved = merged;
        } catch (err2) {
          json(res, 500, { ok: false, code: 'ac-write', error: '写入 auto-continue.json 失败: ' + (err2?.message || err2) });
          return;
        }
        // 返回实际写进文件的配置（收窄、合并之后的），不是请求里送来的那份
        json(res, 200, { ok: true, config: saved });
        return;
      }
      // —— auto-continue 自动继续记录：宿主持久化，
      //    GET 分页返回（?offset=0&limit=10，最新的在前），POST 追加一条（含跳过原因），
      //    DELETE 清空。ZCode 回合停止钩子的判定记录（auto-continue-hook.log）只读进来合并，
      //    清空时不动它：那是钩子另一个进程写的排查记录，哪次续写过、哪次出过异常只能从它查 ——
      if (url.pathname === '/ac-log') {
        const file = defaultAutoContinueLogFile();
        if (req.method === 'GET') {
          const list = readJsonFile(file);
          // 最新的在前。ZCode 回合停止钩子的判定记录按时间合并进来，条目上带 source: 'hook'
          const all = [...(Array.isArray(list) ? list.slice().reverse() : []), ...readHookDecisions(defaultAutoContinueHookLogFile())]
            .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
          // 分页：offset 从最新一条往后数，limit 默认一页 10 条（翻页控件按这个数走）
          const rawOffset = Number(url.searchParams.get('offset'));
          const rawLimit = Number(url.searchParams.get('limit'));
          const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
          const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 10;
          json(res, 200, {
            ok: true,
            entries: all.slice(offset, offset + limit),
            total: all.length,
            offset,
            limit,
          });
          return;
        }
        if (req.method === 'DELETE') {
          // 只清注入层写的这份记录。以前把钩子的判定记录（auto-continue-hook.log）也一并清空：
          // 设置页的记录列表早已去掉，清空这个操作现在没有界面入口（注入层只往这里追加），
          // 留着它却会把“钩子哪次续写过、哪次出过异常”的唯一线索抹掉
          try {
            writeFileSync(file + '.tmp', '[]\n', 'utf-8');
            renameSync(file + '.tmp', file);
          } catch (err2) {
            json(res, 500, { ok: false, code: 'ac-log-write', error: '清空记录失败: ' + (err2?.message || err2) });
            return;
          }
          json(res, 200, { ok: true });
          return;
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const entry = body?.entry;
          if (!entry || typeof entry !== 'object') {
            json(res, 400, { ok: false, code: 'ac-log-invalid', error: '缺少 entry 对象' });
            return;
          }
          const clean = {
            at: typeof entry.at === 'string' ? entry.at.slice(0, 32) : new Date().toISOString(),
            sessionId: typeof entry.sessionId === 'string' ? entry.sessionId.slice(0, 80) : '',
            kind: typeof entry.kind === 'string' ? entry.kind.slice(0, 24) : '',
            path: typeof entry.path === 'string' ? entry.path.slice(0, 24) : '',
            result: typeof entry.result === 'string' ? entry.result.slice(0, 200) : '',
          };
          try {
            const old = readJsonFile(file);
            const list = Array.isArray(old) ? old : [];
            list.push(clean);
            // 滚动保留最后 200 条：只留最近的两三天，不无限长。
            // 先写临时文件再改名：写到一半断了，文件里还是上一份完整的记录
            const trimmed = list.slice(-200);
            writeFileSync(file + '.tmp', JSON.stringify(trimmed, null, 2) + '\n', 'utf-8');
            renameSync(file + '.tmp', file);
          } catch (err2) {
            json(res, 500, { ok: false, code: 'ac-log-write', error: '写入记录失败: ' + (err2?.message || err2) });
            return;
          }
          json(res, 200, { ok: true });
          return;
        }
      }
      // —— auto-continue 运行时状态：按会话记连续失败次数、最后一次继续时间。注入层与宿主都读写 ——
      if (url.pathname === '/ac-state') {
        const file = defaultAutoContinueStateFile();
        // 状态结构版本：0.18.x 这一版把计数含义改过（不再有无头继续）。
        // 旧文件里的连续失败次数、已确认清单都是旧机制留下的，会让升级后的
        // 会话一上来就“已到上限”一直弹卡。版本对不上就整体清空，从零开始计。
        // 旧文件里可能还留着 stamps（全局每小时时间戳）这个键：已经没有代码读写它，不用管
        const AC_STATE_VERSION = 2;
        const ensureStateVersion = (st) => {
          if (st && typeof st === 'object' && st.version === AC_STATE_VERSION) return st;
          const fresh = { version: AC_STATE_VERSION, sessions: {}, acked: [] };
          try { writeFileSync(file, JSON.stringify(fresh, null, 2) + '\n', 'utf-8'); } catch { /* 写不进就只在内存里用新结构 */ }
          return fresh;
        };
        if (req.method === 'GET') {
          const st = ensureStateVersion(readJsonFile(file));
          const sessions = st && typeof st.sessions === 'object' && st.sessions ? st.sessions : {};
          // 用户点过“知道了”（或关掉卡片）的失败，形如 sessionId:failedAt。
          // 注入层拿它判掉已经确认过的失败：宿主的失败清单要等会话跑完新回合才消失，
          // 用量上限那种要等好几个小时，不判的话重载页面、重启 ZCode 后又弹一张一样的卡
          const acked = (Array.isArray(st?.acked) ? st.acked : [])
            .map((a) => (a && typeof a === 'object' ? String(a.key || '') : ''))
            .filter(Boolean);
          // 不间断继续：部分供应商（Start Plan / 免费额度的 BigModel）在“模型繁忙”
          // 这类瞬时错误上会反复失败，次数上限只会让它停在半路。这里按会话当前选的
          // 供应商判定，命中就把 unlimited 标志带给注入层，由它跳过次数上限。
          // 判定只认供应商，不看错误内容：错误已经在注入层按永久性关键词过滤过一遍。
          // 清单只列状态文件里已有记录的会话。繁忙类失败不在这里判：注入层直接按失败原因
          // 判定，任何会话遇到繁忙都不计次数（继续已经发出去了，不算失败）
          let unlimitedSessions = [];
          try {
            unlimitedSessions = await readUnlimitedSessions(Object.keys(sessions));
          } catch { /* 判定失败就按普通会话处理 */ }
          json(res, 200, { ok: true, sessions, unlimited: unlimitedSessions, acked });
          return;
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const op = body?.op;
          let st = ensureStateVersion(readJsonFile(file));
          if (!st || typeof st !== 'object') st = {};
          if (!st.sessions || typeof st.sessions !== 'object') st.sessions = {};
          if (!Array.isArray(st.acked)) st.acked = [];
          const nowMs = Date.now();
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
          // 每一种操作都要有合法的会话号。record-send 以前例外：注入层拿不到会话号时照样能写，
          // 状态文件里会多出一条键是空串的记录
          if (!/^(sess_|session_|sess_subagent_)[A-Za-z0-9_-]+$/.test(sessionId)) {
            json(res, 400, { ok: false, code: 'ac-state-invalid', error: '缺少合法的 sessionId' });
            return;
          }
          if (op === 'record-send') {
            // 发过一次：该会话连续失败 +1（截断续写另记）。
            // sentFor 存这次失败的时间戳，同一轮失败不重复发。
            // noCount：繁忙类失败不计次数（任何会话）——继续已经发出去了，不算失败；
            // 只记 lastAt 和 sentFor，重发窗口和“这次失败已经发过”还要靠它们
            const kind = body?.kind === 'truncation' ? 'truncation' : 'failure';
            const cur = st.sessions[sessionId] && typeof st.sessions[sessionId] === 'object' ? st.sessions[sessionId] : {};
            const rec = {
              failures: Math.max(0, Math.round(Number(cur.failures) || 0)),
              truncations: Math.max(0, Math.round(Number(cur.truncations) || 0)),
              lastAt: nowMs,
              // 截断续写不带失败时间（failedAt 是空串）：原来记的那次失败保留，不清成空串。
              // 以前清掉之后，同一次失败的“已经发过”就认不出来了，卡死看门狗那条路会为它再发一遍
              sentFor: typeof body?.failedAt === 'string' && body.failedAt ? body.failedAt.slice(0, 40) : cur.sentFor || '',
            };
            if (kind === 'truncation') rec.truncations += 1;
            else if (body?.noCount !== true) rec.failures += 1;
            st.sessions[sessionId] = rec;
          } else if (op === 'reset') {
            // 该会话正常完成了一个回合：连续失败与截断额度都归零
            delete st.sessions[sessionId];
          } else if (op === 'unrecord') {
            // 撤回上一次 record-send：继续发出后会话根本没跑起来（没有新回合），这次不算
            // “失败了一次”。上限只数真正跑起来的失败，否则自动继续自己发不出去也会把
            // 次数攒满，会话被永久锁死、只剩弹卡（实测 5 次全是同一秒发出即失败）。
            // 只减失败次数；lastAt 与 sentFor 保持不动——重发窗口
            // 还要靠它们判断“这次失败已经发过”，清掉会让同一失败被反复重发。
            // 调用方只在这次发送计过数时才调它（繁忙类失败发送时没计数，撤回会把别的计数减掉）
            const cur = st.sessions[sessionId];
            if (cur && typeof cur === 'object') {
              st.sessions[sessionId] = {
                ...cur,
                failures: Math.max(0, (Number(cur.failures) || 0) - 1),
              };
            }
          } else if (op === 'ack') {
            // 用户在卡片上点过“知道了”（或关掉卡片）：记下这是哪一次失败（sessionId + failedAt）。
            // 注入层从 GET 拿回去，重载页面、重启 ZCode 后同一条失败不再弹卡。
            // 空 failedAt 不记：分不清是哪一次失败，记了会把这个会话之后的新失败也挡掉
            const failedAt = typeof body?.failedAt === 'string' ? body.failedAt.slice(0, 40) : '';
            if (!failedAt) {
              json(res, 400, { ok: false, code: 'ac-state-invalid', error: '缺少 failedAt' });
              return;
            }
            const key = sessionId + ':' + failedAt;
            if (!st.acked.some((a) => a && a.key === key)) st.acked.push({ key, at: nowMs });
          } else {
            json(res, 400, { ok: false, code: 'ac-state-invalid', error: '未知的 op' });
            return;
          }
          // 清理：条目超过 48 小时不再保留。窗口要盖得住失败清单读的日志：清单读的是当天和前一天
          // 两份运行日志（最长约 48 小时），条目先没了的话，昨天失败的会话会丢掉“这次失败已经
          // 发过”和连续失败次数，被当成一次新的失败再发一遍“继续”
          const twoDaysAgo = nowMs - 48 * 3600 * 1000;
          for (const [k, v] of Object.entries(st.sessions)) {
            if (!v || typeof v !== 'object' || (Number(v.lastAt) || 0) < twoDaysAgo) delete st.sessions[k];
          }
          // 已确认的失败只留最近 7 天：失败清单只读当天和前一天的运行日志，
          // 更早的失败不会再出现，留着只是把状态文件撑大
          const weekAgo = nowMs - 7 * 24 * 3600 * 1000;
          st.acked = st.acked.filter((a) => a && typeof a.key === 'string' && (Number(a.at) || 0) >= weekAgo);
          try {
            const tmp = file + '.tmp';
            writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n', 'utf-8');
            renameSync(tmp, file);
          } catch (err2) {
            json(res, 500, { ok: false, code: 'ac-state-write', error: '写入状态失败: ' + (err2?.message || err2) });
            return;
          }
          json(res, 200, { ok: true, sessions: st.sessions, acked: st.acked.map((a) => a.key) });
          return;
        }
      }
      // —— auto-continue：问一个会话属于哪个项目。自动继续切到别的会话发“继续”、发完要切回
      //    原来打开的那个时，原来那个的行可能排在“显示更多”后面（项目折着）：注入层按这个
      //    只展开它所在的那一个分区。不属于任何项目的会话 projectId 是空串（它们列在“任务”
      //    分区里）；索引库里查不到这个会话、或者读不到库时 ok 为 false，注入层照原样试一次 ——
      if (req.method === 'GET' && url.pathname === '/ac-task-info') {
        const sessionId = String(url.searchParams.get('sessionId') || '');
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) {
          json(res, 400, { ok: false, code: 'ac-task-info', error: 'bad sessionId' });
          return;
        }
        const info = await readTaskArchived(sessionId);
        json(res, 200, info
          ? { ok: true, projectId: info.projectId, archived: info.archived, deleted: info.deleted }
          : { ok: false });
        return;
      }
      // —— auto-continue 看门狗：回合卡死（工具执行器悬死、无失败横幅）时的探测数据，
      //    返回悬空后台任务清单（started 后从未 terminal），注入层据此提示用户 ——
      if (req.method === 'GET' && url.pathname === '/ac-stuck') {
        const r = findStuckTasks();
        // 失败会话和悬空任务逐个带上会话标题和归属：卡片上的“跳转任务”“继续”要先把会话的行
        // 显示出来，也要知道它属于哪个分区；界面外的会话侧栏没渲染，注入层拿不到名字。
        // 这一批共用两个只读连接（会话库一个、任务索引库一个），读完一起关
        const opener = sqliteOpener();
        try {
          for (const f of [...(Array.isArray(r.failed) ? r.failed : []), ...(Array.isArray(r.tasks) ? r.tasks : [])]) {
            if (!f || typeof f.sessionId !== 'string') continue;
            f.title = await readSessionTitle(f.sessionId, opener);
            // 侧栏里没有行可点的原因：归档的会话不列在侧栏，删除过的更不在。带上这两个标志，
            // 注入层好直接跳过这个会话，不白切一次、也不弹一张没法处理的卡
            const taskInfo = await readTaskArchived(f.sessionId, opener);
            if (!taskInfo) continue;
            // 它属于哪个项目：侧栏里还没显示出它的行时（项目折着，或它排在“显示更多”后面），
            // 注入层按这个只展开它所在的那一个分区。indexed 说明索引库里查到了这个会话
            f.projectId = taskInfo.projectId;
            f.indexed = true;
            f.archived = taskInfo.archived;
            f.deleted = taskInfo.deleted;
          }
        } finally {
          opener.close();
        }
        json(res, 200, { ok: true, tasks: r.tasks, failed: r.failed, completed: r.completed, started: r.started });
        return;
      }
      // 调试：模拟一次模型失败（注入层“模拟失败”按钮调它）。掐掉转发器在飞的请求
      //（正在跑的回合当场失败），并让下一次请求返回 API 错误，好测自动继续的接续
      if (req.method === 'POST' && url.pathname === '/ac-simfail') {
        try {
          getProviderProxyManager(state).simulateFailure();
          json(res, 200, { ok: true });
        } catch (err) {
          json(res, 500, { ok: false, code: 'ac-simfail', error: String(err?.message || err) });
        }
        return;
      }
      // 供应商下拉取数（视觉代理“供应商”组合框用）：合并两张供应商表，只回 id/名称/别名，不含密钥
      if (req.method === 'GET' && url.pathname === '/vision/providers') {
        json(res, 200, { ok: true, providers: listVisionProviders() });
        return;
      }
      // 用最近一张会话图片跑通视觉识别（zcode-vision 钩子的 --test 模式）
      if (req.method === 'POST' && url.pathname === '/vision/test') {
        const hook = findVisionHook();
        if (!hook) {
          json(res, 400, { ok: false, code: 'vision-test', error: '未找到 zcode-vision 插件（先在插件市场安装）' });
          return;
        }
        const r = await runNodeScript([hook, '--test'], 150000);
        if (!r.ok && r.code === 'ENOENT') {
          json(res, 500, { ok: false, code: 'vision-test', error: '未找到可用的 node' });
          return;
        }
        json(res, r.ok ? 200 : 500, { ok: r.ok, output: r.output, error: r.error });
        return;
      }
      // —— zcode-rtk 插件（命令输出压缩）：设置弹窗“rtk 压缩”标签页读写 ——
      // 状态目录与文件格式由 rtk 插件钩子定义：mode（hint|off）、whitelist（每行 name 或 git:name）
      if (req.method === 'GET' && url.pathname === '/rtk') {
        const dir = defaultRtkDir();
        const mode = readRtkMode(join(dir, 'mode'));
        const info = await rtkBinaryInfo();
        // 已装插件探测：新版（≥1.3.0）钩子入口是跨平台 rtk-pretooluse.mjs，旧版是 .sh
        const hook = findMarketplaceHook('rtk', join('hooks', 'rtk-pretooluse.mjs'))
          || findMarketplaceHook('rtk', join('hooks', 'rtk-pretooluse.sh'));
        // rtkBinaryInfo 走 PATH 命中时 binPath 是命令名；换绝对路径用于面板展示
        json(res, 200, {
          ok: true, mode, whitelist: readRtkWhitelist(join(dir, 'whitelist')),
          dir, hook, pluginVersion: installedPluginVersion('rtk'),
          ...readRtkBuiltinWhitelist(), ...info,
          binPath: info.binPath ? (rtkFindBin() || info.binPath) : null,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/rtk/upgrade') {
        json(res, 200, { ok: true, upgrade: rtkUpgradeSnapshot() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rtk') {
        const body = await readBody(req);
        // —— rtk 本体（独立二进制）：检查更新 / 升级（后台任务）/ 停止 ——
        if (body && body.checkUpdate === true) {
          const bin = rtkFindBin();
          if (!bin) {
            json(res, 400, { ok: false, code: 'rtk-update', error: '未找到 rtk 程序' });
            return;
          }
          const current = await binVersionOf(bin);
          const info = await rtkLatestInfo();
          if (info.code) {
            json(res, 500, { ok: false, code: info.code, error: info.error });
            return;
          }
          json(res, 200, { ok: true, current, latest: info.tag, upToDate: current === info.tag });
          return;
        }
        if (body && body.upgrade === true) {
          json(res, 200, { ok: true, upgrade: startRtkUpgrade() });
          return;
        }
        if (body && body.cancelUpgrade === true) {
          json(res, 200, { ok: true, upgrade: cancelRtkUpgrade() });
          return;
        }
        const dir = defaultRtkDir();
        const next = { mode: readRtkMode(join(dir, 'mode')), whitelist: readRtkWhitelist(join(dir, 'whitelist')) };
        if ('mode' in body) {
          if (body.mode !== 'hint' && body.mode !== 'off') {
            json(res, 400, { ok: false, code: 'rtk-invalid', error: 'mode 只能是 hint 或 off' });
            return;
          }
          next.mode = body.mode;
        }
        if ('whitelist' in body) {
          const wl = validateRtkWhitelist(body.whitelist);
          if (wl.error) {
            json(res, 400, { ok: false, code: 'rtk-invalid', error: wl.error });
            return;
          }
          next.whitelist = wl.entries;
        }
        try {
          writeRtkState(dir, next);
        } catch (err2) {
          json(res, 500, { ok: false, code: 'rtk-write', error: '写入 rtk 配置失败: ' + (err2?.message || err2) });
          return;
        }
        json(res, 200, { ok: true, ...next });
        return;
      }
      // —— headroom 插件（本地压缩代理）：设置弹窗“Headroom 省流”标签页读写 ——
      // 配置 ~/.zcode/headroom.json 三个键（kompressBackend/powerSaveCpu/powerWatchInterval）。
      // 后端/省电切换/生命周期动作经钩子 ensure-proxy.sh 执行（写配置并立即生效，
      // 兼容 systemd 托管）；间隔直写配置即可——监视器每轮巡检重读配置。
      if (req.method === 'GET' && url.pathname === '/headroom') {
        const file = defaultHeadroomFile();
        let config = null;
        try {
          config = readHeadroomConfig(file);
        } catch (err) {
          json(res, 500, { ok: false, code: 'headroom-read', error: '读取 headroom.json 失败: ' + (err?.message || err) });
          return;
        }
        // 已安装探测：新版（≥1.2.0）钩子入口是跨平台 ensure-proxy.mjs，旧版是 ensure-proxy.sh
        const hook = findMarketplaceHook('headroom', join('hooks', 'ensure-proxy.mjs'))
          || findMarketplaceHook('headroom', join('hooks', 'ensure-proxy.sh'));
        // 插件版本取自缓存目录名（…/headroom/1.0.2/hooks/…）
        const vm = hook ? /[/\\]headroom[/\\](\d+(?:\.\d+){0,3})[/\\]/.exec(hook) : null;
        json(res, 200, {
          ok: true, config, file, hook,
          pluginVersion: vm ? vm[1] : null,
          usage: headroomUsageScan(dataRoot),
          serena: serenaScan(),
          ...(await headroomBinaryInfo()),
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/headroom/reconcile-notice') {
        // headroom 插件在会话启动时对账供应商登记，结果写在数据根的
        // hr-reconcile-notice.json；页面轮询这个端点拿最新一条并弹提示。
        // 文件不存在＝没有需要提示的内容，正常返回空（不是错误）。
        // 用传入的 dataRoot（测试脚本传假目录时读的就是假目录），
        // 不用 resolveDataRootDir()——那会绕过 startHelper 的参数去读真实 ~/.zcode
        const file = join(dataRoot, 'hr-reconcile-notice.json');
        let notice = null;
        if (existsSync(file)) {
          try {
            notice = JSON.parse(readFileSync(file, 'utf8'));
          } catch {
            notice = null; // 写一半或损坏：当作没有，等下一轮
          }
        }
        json(res, 200, { ok: true, notice });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/headroom/upgrade') {
        json(res, 200, { ok: true, upgrade: headroomUpgradeSnapshot() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/headroom/status') {
        const r = await runHeadroomHook(['status']);
        if (r.code === 'headroom-plugin' || r.code === 'headroom-sh') {
          json(res, 400, { ok: false, code: r.code, error: r.error });
          return;
        }
        const status = parseHeadroomStatus(r.output);
        // 启动中：代理进程已拉起（status 输出里有进程行）但端口还没通——headroom
        // 冷启动约 30 秒，这期间面板显示“正在启动”而不是“代理未运行”，免得
        // 装完立刻刷新把还在启动的代理误报成没启动
        if (status && !status.up && /^\d+ \S+/m.test(String(r.output || ''))) status.starting = true;
        json(res, r.ok ? 200 : 500, {
          ok: r.ok, code: r.ok ? undefined : 'headroom-status',
          status,
          error: r.error || null, output: r.output,
        });
        return;
      }
      // —— 还原供应商地址（headroom tab 实例行按钮）：把指定供应商改回直连 ——
      // 动作：headroom 登记删条目（含 chainTarget）、从所有链移出、baseUrl 写回
      // 能用的最新真实地址（Q1 恢复基准：ZCode 配置已是真实地址就不动，
      // 否则取链 upstreams / 登记的 origBaseURL 中可用的）
      if (req.method === 'POST' && url.pathname === '/headroom/restore') {
        const body = await readBody(req);
        const ids = Array.isArray(body?.ids) ? body.ids.filter((x) => typeof x === 'string') : [];
        if (!ids.length || ids.length > 64) {
          json(res, 400, { ok: false, code: 'headroom-restore', error: 'ids 必须是 1~64 个供应商 id' });
          return;
        }
        // mode：direct=退链+删登记+直连真实地址（默认）；chain=保留在链上，
        // 只把 baseUrl 拨回链拓扑要求的入口（登记不动——删了 8787 会拒绝它）
        const mode = body?.mode === 'chain' ? 'chain' : 'direct';
        try {
          if (mode === 'chain') {
            // 地址归位：走一轮链对齐，applyChainEntryAddresses 会把在链供应商的
            // baseUrl 纠正到链入口（8787 或链端口，按链拓扑）
            const r = await ensureProxyChains({ dataRoot, configFile, state, reason: 'restore-chain' });
            json(res, 200, { ok: true, mode, aligned: r.started.length });
            return;
          }
          const r = restoreProviders({ dataRoot, configFile, ids });
          if (r.error) { json(res, 500, { ok: false, code: 'headroom-restore', error: r.error }); return; }
          // 地址与登记都变了：链对齐（会停没人用的转发器）+ headroom 分组刷新
          ensureProxyChains({ dataRoot, configFile, state, reason: 'restore' }).catch(() => { /* 尽力而为 */ });
          runHeadroomHook(['ensure'], 30000).catch(() => { /* 尽力而为 */ });
          json(res, 200, { ok: true, ...r });
        } catch (err) {
          json(res, 500, { ok: false, code: 'headroom-restore', error: String(err?.message || err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/headroom') {
        const body = await readBody(req);
        const file = defaultHeadroomFile();
        let output = '';
        if (body && typeof body.action === 'string') {
          if (!['start', 'stop', 'restart', 'ensure'].includes(body.action)) {
            json(res, 400, { ok: false, code: 'headroom-invalid', error: 'action 只能是 start/stop/restart/ensure' });
            return;
          }
          const r = await runHeadroomHook([body.action]);
          if (!r.ok) {
            json(res, 500, { ok: false, code: 'headroom-action', error: r.output || r.error || '代理操作失败' });
            return;
          }
          output = r.output;
        } else if (body && typeof body.backend === 'string') {
          const v = body.backend.trim();
          if (!/^[a-z0-9_]+$/i.test(v)) {
            json(res, 400, { ok: false, code: 'headroom-invalid', error: '无效的 backend 值' });
            return;
          }
          const r = await runHeadroomHook(['backend', v]);
          if (!r.ok) {
            json(res, 500, { ok: false, code: 'headroom-action', error: r.output || r.error || '代理操作失败' });
            return;
          }
          output = r.output;
        } else if (body && typeof body.power === 'string') {
          if (!['battery', 'saver', 'off'].includes(body.power)) {
            json(res, 400, { ok: false, code: 'headroom-invalid', error: 'power 只能是 battery/saver/off' });
            return;
          }
          const r = await runHeadroomHook(['power', body.power]);
          if (!r.ok) {
            json(res, 500, { ok: false, code: 'headroom-action', error: r.output || r.error || '代理操作失败' });
            return;
          }
          output = r.output;
        } else if (body && typeof body.usage === 'boolean') {
          // 启用开关：只改 ZCode 供应商配置里的地址（走/不走本地压缩代理），不动代理进程
          const r = setHeadroomUsage(dataRoot, configFile, body.usage);
          if (!r.ok) {
            json(res, 500, { ok: false, code: r.code, error: r.error });
            return;
          }
          json(res, 200, { ok: true, usage: headroomUsageScan(dataRoot), changed: r.changed });
          return;
        } else if (body && typeof body.serena === 'boolean') {
          // Serena 开关：写/删 ~/.zcode/cli/config.json 的 mcp.servers.serena，
          // ZCode 新会话启动时加载该 MCP 服务器（当前会话不重连，重启会话后生效）
          const r = setSerenaEnabled(body.serena);
          if (!r.ok) {
            json(res, 500, { ok: false, code: r.code, error: r.error });
            return;
          }
          json(res, 200, { ok: true, serena: r.serena });
          return;
        } else if (body && body.cancelUpgrade === true) {
          json(res, 200, { ok: true, upgrade: cancelHeadroomUpgrade() });
          return;
        } else if (body && (body.checkUpdate === true || body.upgrade === true)) {
          // headroom 本体（pip 安装）的检查更新 / 升级，走其安装环境的 pip
          const ch = await headroomPipChannel();
          if (ch.error) {
            json(res, 400, { ok: false, code: ch.code, error: ch.error });
            return;
          }
          // 简体中文界面用清华 PyPI 镜像（默认源国内慢）：-i 只作用于本次命令，
          // 不写用户 pip 配置。语言由前端随请求带上（取界面语言，显式偏好优先）。
          // 开着软件代理就不走镜像：pip 会随代理环境变量走代理（范围开关 deps +
          // 代理地址缺一不可），走代理时默认源可达，两边都给反而互相拖慢
          const pipViaProxy = activeProxyScopes.deps === true && !!effectiveProxyUrl();
          const mirror = /^zh/i.test(String(body.lang || '')) && !pipViaProxy
            ? ['-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'] : [];
          if (body.checkUpdate === true) {
            const r = await execCapture(ch.py, ['-m', 'pip', 'index', 'versions', ch.dist, ...mirror], 45000);
            if (!r.ok) {
              json(res, 500, { ok: false, code: 'headroom-update', error: '查询可用版本失败: ' + (r.output || r.error || '').split('\n').slice(-3).join(' ') });
              return;
            }
            // pip index versions 输出 "Available versions: 0.38.0, 0.37.0, …"（新版本在前）
            const m = /Available versions:\s*([^\s,]+)/.exec(r.output);
            const latest = m ? m[1] : ch.current;
            json(res, 200, { ok: true, current: ch.current, latest, upToDate: latest === ch.current, dist: ch.dist });
            return;
          }
          // 升级后台执行，立即返回快照；进度经 GET /headroom/upgrade 轮询
          json(res, 200, { ok: true, upgrade: startHeadroomUpgrade(ch, mirror) });
          return;
        } else if (body && 'interval' in body) {
          try {
            // 只改 powerWatchInterval 一个键：readHeadroomConfig 会把非规范值归一
            // 成默认值（插件侧是宽松读法），整份写回会把 backend 之类的本机值打回默认。
            // 套配置锁：与同步导入、setHeadroomUsage 等自家写方互斥（插件侧写方走
            // 它自己的生命周期锁，两边共存仍留极小窗口，写回本身是原子改名兜底）
            await withConfigLock(file, () => {
              const cfg = readJsonFile(file) || {};
              cfg.powerWatchInterval = clampInt(body.interval, 10, 3600, Number(cfg.powerWatchInterval) || 60);
              writeHeadroomConfig(file, cfg);
            });
          } catch (err) {
            json(res, 500, { ok: false, code: 'headroom-write', error: '写入 headroom.json 失败: ' + (err?.message || err) });
            return;
          }
        } else {
          json(res, 400, { ok: false, code: 'invalid-request', error: 'body 需包含 action/backend/power/usage/serena/interval 之一' });
          return;
        }
        let config = null;
        try { config = readHeadroomConfig(file); } catch { /* 已应用，读不回仅缺回显 */ }
        json(res, 200, { ok: true, output, config });
        return;
      }
      // —— 开发模式重载（设置弹窗“调试”标签页）：不重启 ZCode 换新代码 ——
      // 两种模式：普通重载（默认）不换启动器进程——注入脚本重新注册后整页刷新各
      // 窗口、助手服务热替换，转发器留在本进程继续跑，正在传输的模型请求不中断；
      // 完全重载换新启动器进程（连转发器一起换），会掐断正在传输的模型请求
      if (req.method === 'POST' && url.pathname === '/dev/reload') {
        if (loadConfig(configFile).devMode !== true && process.env.ZCODEPRO_DEV !== '1') {
          json(res, 404, { ok: false, error: 'not found' });
          return;
        }
        const body = await readBody(req).catch(() => ({}));
        const mode = body && body.mode === 'full' ? 'full' : 'keep';
        // 源码目录（有 package.json 与 esbuild）先构建，安装副本没有构建环境则跳过
        let built = false;
        const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
        // Windows 上优先 esbuild.exe：无扩展名的 bin/esbuild 是 JS 垫片，spawnSync 跑不起来
        const esbuildNames = process.platform === 'win32' ? ['esbuild.exe', 'esbuild'] : ['esbuild', 'esbuild.exe'];
        const esbuildBin = esbuildNames
          .map((n) => join(repoRoot, 'node_modules', 'esbuild', 'bin', n))
          .find((p) => existsSync(p)) || '';
        if (esbuildBin) {
          try {
            const b = spawnSync(esbuildBin, ['src/inject/index.js', '--bundle',
              '--format=iife', '--target=chrome120', '--outfile=dist/inject.js'],
              { cwd: repoRoot, timeout: 60000, encoding: 'utf8', windowsHide: true });
            built = !b.error && b.status === 0;
          } catch { /* 构建失败也继续交接（可能只改了 host 端代码） */ }
        }
        // 普通重载换不到的两样，变了就在响应里点名，别让人以为改了没生效。
        // 基线签名缺失（无 state 的测试调用）不提示，宁可不说也不错报
        const hostDir = dirname(fileURLToPath(import.meta.url));
        const stale = {};
        const launcherBase = state?.launcherFilesStamp;
        const proxyBase = state?.proxyCodeStamp;
        if (launcherBase && filesStamp([join(hostDir, 'main.mjs'), join(hostDir, 'hot-swap.mjs')]) !== launcherBase) stale.launcher = true;
        if (proxyBase && filesStamp([join(hostDir, 'provider-proxy.mjs')]) !== proxyBase) stale.forwarder = true;
        json(res, 200, { ok: true, built, mode, stale });
        if (mode === 'full') {
          // 先应答再交接：拉起新的启动器进程（同一入口与参数，读新构建的 inject.js
          // 与新 host 代码），本进程随后退出。页面刷新由注入脚本的换代守卫触发
          // （见 src/inject/index.js）；新进程的 helper 端口占用靠监听重试等待
          setTimeout(() => {
            try {
              const child = spawn(process.execPath, process.argv.slice(1), {
                detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
              });
              child.unref();
            } catch { /* 拉不起来就只能等下次手动重启 */ }
            setTimeout(() => {
              // 转发器随本进程死掉：先清 chainTarget / 还原链端口 baseUrl，
              // 否则交接窗口（新进程启动 + 4 秒后才对齐）里链上请求全部 502，
              // 新进程起不来就一直断到下一次会话启动钩子
              try { shutdownProxyChainRouting({ dataRoot, configFile }); } catch { /* 尽力而为 */ }
              try { dispose(); } catch { /* ignore */ } // 收掉残留 ffmpeg 子进程，防孤儿与新实例抢写缓存
              process.exit(0);
            }, 250);
          }, 150);
          return;
        }
        // 普通重载：不换进程，什么都不掐。三步都挂 state 回调（见 main.mjs）：
        // 重新注册注入脚本（构建产物变了就换各窗口的新文档脚本）→ 热替换助手服务
        //（src/host 改动本来每 3 秒自动换，这里立即触发一次）→ 整页刷新让新脚本
        // 跑起来。转发器是跨热替换共享的单例，全程不碰，在传输中的请求照常传完
        setTimeout(() => {
          (async () => {
            try { await state?.refreshInjectScripts?.(); } catch { /* 下一轮自动重试 */ }
            try { await state?.requestHelperSwap?.(); } catch { /* 换失败保留旧服务，日志里有原因 */ }
            // 启动器/转发器代码有改动时先别自动刷新页面：刷新后提示就看不到了，
            // 等用户看到提示、点了完全重载再动
            if (!stale.launcher && !stale.forwarder) {
              try { await state?.reloadAppPages?.(); } catch { /* 个别页面刷新失败不影响其余 */ }
            }
          })();
        }, 150);
        return;
      }
      // —— 获取供应商模型（官方“添加模型 / 编辑模型配置”弹窗）：按页面上当前的 API 地址、
      // API Key、API 格式向供应商查询模型列表。地址与请求头的规则、密钥不外露的约定
      // 见 provider-models.mjs。上游失败统一回 500，响应里带 code 与出错细节 ——
      if (req.method === 'POST' && url.pathname === '/provider-models') {
        const body = await readBody(req);
        const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl : '';
        const apiKey = typeof body?.apiKey === 'string' ? body.apiKey : '';
        const apiFormat = typeof body?.apiFormat === 'string' ? body.apiFormat : '';
        try {
          const result = await fetchProviderModels({ baseUrl, apiFormat, apiKey, userAgent: `zcode-pro/${VERSION}` });
          json(res, 200, { ok: true, models: result.models, truncated: result.truncated });
        } catch (err) {
          // 入参无效是调用方的问题，回 400；连不上供应商、供应商报错这类回 500
          const invalid = err?.code === 'pm-invalid-request';
          json(res, invalid ? 400 : 500, {
            ok: false,
            code: err?.code || 'pm-network',
            error: String(err?.message || err),
            status: typeof err?.status === 'number' ? err.status : undefined,
            detail: err?.detail || undefined,
          });
        }
        return;
      }
      // —— 软件代理连通性检测：经 curl -x 走代理访问插件市场/本体升级实际要用的站点 ——
      if (req.method === 'POST' && url.pathname === '/proxy/test') {
        const body = await readBody(req);
        const proxy = typeof body?.proxy === 'string' && body.proxy.trim() ? body.proxy.trim() : effectiveProxyUrl();
        if (!proxy) {
          json(res, 400, { ok: false, code: 'proxy-not-set', error: '请先填写代理地址' });
          return;
        }
        if (!/^https?:\/\/\S+:\d+$/.test(proxy)) {
          json(res, 400, { ok: false, code: 'proxy-invalid', error: '代理地址需形如 http://127.0.0.1:7890' });
          return;
        }
        // PyPI 检测目标用 pip 实际使用的源（环境变量或 pip 配置的国内镜像）：
        // 直测 pypi.org 不能代表 pip 的真实连通性——镜像域名常被代理分流为直连
        // 用单包索引页而非整站 /simple/（后者约 46MB，8 秒必然超时误报）
        let pypiTarget = 'https://pypi.org/simple/pip/';
        const envIdx = String(process.env.PIP_INDEX_URL || '').trim();
        if (/^https?:\/\/\S+$/.test(envIdx)) {
          pypiTarget = envIdx;
        } else {
          try {
            const ch = await headroomPipChannel();
            if (!ch.error) {
              const r = await execCapture(ch.py, ['-m', 'pip', 'config', 'get', 'global.index-url'], 8000);
              const idx = r.output.trim().split('\n')[0] || '';
              if (r.ok && /^https?:\/\/\S+$/.test(idx)) pypiTarget = idx;
            }
          } catch { /* 探测失败保持官方源 */ }
        }
        const targets = [
          ['GitHub', 'https://github.com'],
          ['PyPI', pypiTarget],
        ];
        // Windows 精简环境 PATH 可能不含 curl：与同步功能共用 findCurl（补测 System32）
        const curlBin = findCurl();
        const results = [];
        for (const [name, targetUrl] of targets) {
          results.push(await new Promise((resolveT) => {
            const started = Date.now();
            if (!curlBin) {
              resolveT({ name, httpCode: null, ms: null, ok: false, error: '未找到 curl 命令' });
              return;
            }
            // -I 只取响应头：连通性检测不必下载整页（github 主页数百 KB，
            // 经慢代理节点 8 秒必然超时误报）。-o 丢弃输出用各平台的空设备
            // （Windows 上 /dev/null 是普通路径且目录不存在，必须用 NUL）
            const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
            execFile(curlBin, ['-sI', '-o', nullDev, '-w', '%{http_code}', '--max-time', '8', '-x', proxy, targetUrl],
              { timeout: 10000, windowsHide: true }, (err, stdout) => {
                if (err && err.code === 'ENOENT') {
                  resolveT({ name, httpCode: null, ms: null, ok: false, error: '未找到 curl' });
                  return;
                }
                const code = Number(stdout);
                // curl 退出码 → 人话（err.message 是整条命令行，对用户没有信息量）
                const CURL_FAIL = { 5: '无法解析代理地址', 7: '无法连接代理', 22: 'HTTP 错误', 28: '超时', 35: 'SSL 握手失败', 56: '连接被重置' };
                const fail = err ? (err.signal === 'SIGTERM' ? '超时' : (CURL_FAIL[err.code] || `curl 退出码 ${err.code ?? '?'}`)) : null;
                resolveT({
                  name,
                  httpCode: err || !code ? null : code,
                  ms: err ? null : Date.now() - started,
                  ok: !err && code >= 200 && code < 400,
                  error: fail,
                });
              });
          }));
        }
        json(res, 200, { ok: true, proxy, targets: results });
        return;
      }
      // —— 设置同步（设置弹窗“同步”标签页）：配置读写 + 手动上传/下载 ——
      if (req.method === 'GET' && url.pathname === '/sync') {
        json(res, 200, { ok: true, sync: loadConfig(configFile).sync });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const body = await readBody(req);
        // 读改写（loadConfig→改→saveConfig）放进跨进程锁内同步执行，
        // 防止与别的写入方互相覆盖整份配置
        await withConfigLock(configFile, () => {
          const current = loadConfig(configFile);
          // 表单（类型/URL/登录/密码）与同步内容开关分开提交：表单全量替换，开关只改单项
          if (body && typeof body === 'object' && body.sync && typeof body.sync === 'object') {
            const v = validateSyncForm(body.sync);
            if (v.error) {
              json(res, 400, { ok: false, code: 'sync-invalid', error: v.error });
              return;
            }
            Object.assign(current.sync, v.sync);
          }
          if (body && typeof body === 'object' && body.include && typeof body.include === 'object') {
            if (typeof body.include.zcodepro === 'boolean') current.sync.include.zcodepro = body.include.zcodepro;
            if (typeof body.include.model === 'boolean') current.sync.include.model = body.include.model;
          }
          if (!saveConfig(configFile, current)) {
            json(res, 500, { ok: false, code: 'config-unreadable', error: 'zcodepro.json 读取失败或已损坏，保存中止（请先修好配置文件）' });
            return;
          }
          json(res, 200, { ok: true, sync: current.sync });
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/sync/run') {
        const body = await readBody(req);
        const direction = body?.direction === 'pull' ? 'pull' : body?.direction === 'push' ? 'push' : '';
        if (!direction) {
          json(res, 400, { ok: false, code: 'invalid-request', error: 'direction 只能是 push 或 pull' });
          return;
        }
        // 同 direction 的并发触发共用同一次执行结果（见 enqueueSyncRun），
        // 不同 direction 串行排队
        const r = await enqueueSyncRun(direction, async () => {
          const cfg = loadConfig(configFile);
          return runSettingsSync({ direction, dataRoot, configFile, config: cfg, proxyUrl: proxyUrlFor('sync'), state });
        });
        if (r.error) {
          json(res, r.status || 500, { ok: false, code: r.code || 'sync-run', error: r.error });
          return;
        }
        json(res, 200, { ok: true, direction, applied: r.applied, ...(typeof r.pruned === 'number' ? { pruned: r.pruned } : {}), ...(r.bg ? { bg: r.bg } : {}), sync: loadConfig(configFile).sync });
        return;
      }
      // —— 同步连通性测试（“测试”按钮）：用表单当前值逐步验证（可先测再存），不写入配置文件 ——
      if (req.method === 'POST' && url.pathname === '/sync/test') {
        const body = await readBody(req);
        const v = validateSyncForm(body?.sync || {});
        if (v.error) {
          json(res, 400, { ok: false, code: 'sync-invalid', error: v.error });
          return;
        }
        // dir 缺省时沿用已保存的值
        const sync = { ...loadConfig(configFile).sync, ...v.sync };
        const r = await runSyncTest({ sync, proxyUrl: proxyUrlFor('sync') });
        if (r.error) {
          json(res, r.status || 500, { ok: false, code: r.code || 'sync-test', error: r.error });
          return;
        }
        json(res, 200, { ok: true, targets: r.targets, fileCount: r.fileCount });
        return;
      }
      // —— 云端版本列表（“从云端下载”先弹文件选择，任选一个版本恢复）——
      if (req.method === 'POST' && url.pathname === '/sync/versions') {
        const config = loadConfig(configFile);
        const sync = config.sync;
        if (!sync.url || !/^https?:\/\/\S+$/.test(sync.url)) {
          json(res, 400, { ok: false, code: 'sync-not-configured', error: '请先填写 WebDAV URL 并保存' });
          return;
        }
        if (!webdavHttpSchemeOk(sync.url)) {
          json(res, 400, { ok: false, code: 'sync-not-configured', error: '公网 WebDAV 地址需改用 https（http 明文传输登录名和密码）；内网或回环地址可继续用 http' });
          return;
        }
        const r = await listSyncVersions(sync, proxyUrlFor('sync'));
        if (r.error) {
          json(res, r.status || 500, { ok: false, code: r.code || 'sync-request', error: r.error });
          return;
        }
        json(res, 200, { ok: true, files: r.files });
        return;
      }
      // —— 按文件操作（文件名必须整串匹配 SYNC_VERSION_RE）：apply 导入 / delete 删除 / export 保存到磁盘 ——
      if (req.method === 'POST' && url.pathname.startsWith('/sync/version/')) {
        const action = url.pathname.slice('/sync/version/'.length);
        if (!['apply', 'delete', 'export'].includes(action)) {
          json(res, 404, { ok: false, error: 'not found' });
          return;
        }
        const body = await readBody(req);
        const file = typeof body?.file === 'string' ? body.file : '';
        if (!SYNC_VERSION_RE.test(file)) {
          json(res, 400, { ok: false, code: 'sync-file-invalid', error: '文件名不合法（只能是同步目录里的 zcode-pro 备份文件）' });
          return;
        }
        const config = loadConfig(configFile);
        const sync = config.sync;
        if (!sync.url || !/^https?:\/\/\S+$/.test(sync.url)) {
          json(res, 400, { ok: false, code: 'sync-not-configured', error: '请先填写 WebDAV URL 并保存' });
          return;
        }
        if (!webdavHttpSchemeOk(sync.url)) {
          json(res, 400, { ok: false, code: 'sync-not-configured', error: '公网 WebDAV 地址需改用 https（http 明文传输登录名和密码）；内网或回环地址可继续用 http' });
          return;
        }
        const remoteMissing = () => json(res, 404, { ok: false, code: 'sync-remote-missing', error: `云端文件 ${file} 不存在（可能已被删除）` });
        if (action === 'apply') {
          const remote = await fetchSyncNamedDoc(sync, proxyUrlFor('sync'), file);
          if (remote.error) {
            json(res, remote.status || 500, { ok: false, code: remote.code, error: remote.error });
            return;
          }
          if (remote.missing) {
            remoteMissing();
            return;
          }
          const kind = file.startsWith('model') ? 'model' : 'zcodepro';
          sync.lastPullAt = Date.now();
          const r = applySyncDocs({ docs: { [kind]: remote.doc.data }, dataRoot, configFile, config, sync, state });
          if (r && r.error) {
            json(res, r.status || 500, { ok: false, code: r.code, error: r.error });
            return;
          }
          json(res, 200, { ok: true, applied: r.applied, sync: loadConfig(configFile).sync });
          return;
        }
        if (action === 'delete') {
          const r = await webdavRequest({ method: 'DELETE', url: syncFileUrlByName(sync, file), login: sync.login, password: sync.password, proxyUrl: proxyUrlFor('sync'), timeoutMs: 30000 });
          if (!r.ok) {
            json(res, 502, { ok: false, code: 'sync-request', error: r.error });
            return;
          }
          if (r.httpCode === 404) {
            remoteMissing();
            return;
          }
          if (r.httpCode < 200 || r.httpCode >= 300) {
            json(res, 502, { ok: false, code: 'sync-request', error: webdavHttpText(r.httpCode) });
            return;
          }
          json(res, 200, { ok: true });
          return;
        }
        // export：把云端文件原样保存到本机（不做信封校验，取回什么存什么）
        const r = await webdavRequest({ method: 'GET', url: syncFileUrlByName(sync, file), login: sync.login, password: sync.password, proxyUrl: proxyUrlFor('sync'), timeoutMs: 60000 });
        if (!r.ok) {
          json(res, 502, { ok: false, code: 'sync-request', error: r.error });
          return;
        }
        if (r.httpCode === 404 || r.httpCode === 409) {
          remoteMissing();
          return;
        }
        if (r.httpCode < 200 || r.httpCode >= 300) {
          json(res, 502, { ok: false, code: 'sync-request', error: webdavHttpText(r.httpCode) });
          return;
        }
        if (r.body.length > 8 * 1024 * 1024) {
          json(res, 400, { ok: false, code: 'sync-remote-invalid', error: `云端 ${file} 超过 8MB，已拒绝保存` });
          return;
        }
        // 系统目录选择器选保存位置；环境没有选择器时退回用户主目录，用户取消则中止
        const picked = await pickFolderSystem(homedir(), '选择保存位置');
        let target = '';
        if (picked && typeof picked.path === 'string' && picked.path) target = join(picked.path, file);
        else if (picked && picked.unavailable) target = join(homedir(), file);
        else {
          json(res, 200, { ok: false, code: 'export-cancelled', error: '已取消' });
          return;
        }
        try {
          writeFileSync(target, r.body, { encoding: 'utf8', mode: 0o600 }); // 导出内容含明文 apiKey，限制本人读写
          try { chmodSync(target, 0o600); } catch { /* 覆盖同名旧文件时 mode 不生效，补一次 */ }
        } catch (err) {
          json(res, 500, { ok: false, code: 'sync-export', error: `写入 ${target} 失败: ${err?.message || err}` });
          return;
        }
        json(res, 200, { ok: true, path: target });
        return;
      }
      // —— zcode-plugins 市场更新：读状态（带 30 分钟节流的市场同步）与执行更新 ————
      // —— 状态栏统计（status-bar.js）：聚合 ~/.zcode/cli/rollout 的模型调用记录 ————
      // model-io-*.jsonl 每行一次模型调用，response.usage 有分项 token；成本字段
      // 官方未落本地，成本类统计项由注入侧按“无数据自动隐藏”处理
      if (req.method === 'GET' && url.pathname === '/stats/usage') {
        // 会话 id 校验同 sessId 白名单：不像会话 id 的一律按全局口径处理
        //（降级后注入侧仍按“本会话”展示全局速率，官方改 key 格式时才会踩到）
        const rawSid = url.searchParams.get('session') || '';
        const sessionId = /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(rawSid) ? rawSid : '';
        // turns=0 跳过分钟桶聚合（状态栏只读 global，不白建每轮桶）
        const wantTurns = url.searchParams.get('turns') !== '0';
        // 会话树 trace：速率把同树子代理的调用算进来
        const treeTrace = sessionId ? await sessionTrace(dataRoot, sessionId) : '';
        const { global, recentTurns } = collectUsageStats(sessionId, wantTurns, treeTrace);
        // 官方口径的会话汇总与上下文构成互不依赖，并行取：都是各自开一次只读库，
        // 串行会让状态栏每 2 秒的这次请求多等一个来回
        const [mu, ctxShape] = await Promise.all([
          sessionId ? listSessionModelUsage(dataRoot, sessionId, treeTrace) : null,
          sessionId ? sessionCtxShape(dataRoot, sessionId) : null,
        ]);
        // 任务总数 60 秒缓存：状态栏每 2 秒请求一次，不必每次开关 SQLite
        if (Date.now() - tasksCountAt > 60_000) {
          tasksCountAt = Date.now();
          tasksCountCache = await countTasks(dataRoot);
        }
        global.tasks = tasksCountCache;
        json(res, 200, { ok: true, global, recentTurns, ...(mu ? { sessionSummary: mu.summary } : {}), ...(ctxShape ? { ctxShape } : {}) });
        return;
      }
      // —— 每轮用量（turn-usage.js）：优先官方 turn_usage 每轮汇总，没有这张表时
      //    回退到 model_usage 主轮请求明细（旧版 ZCode 兼容） ——
      if (req.method === 'GET' && url.pathname === '/stats/turns') {
        const rawSid = url.searchParams.get('session') || '';
        const sessionId = /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(rawSid) ? rawSid : '';
        const turns = await listSessionTurnUsage(dataRoot, sessionId);
        const mu = turns || await listSessionModelUsage(dataRoot, sessionId);
        json(res, 200, { ok: true, rounds: mu.rounds, summary: mu.summary, ...(turns ? { turnMode: true, live: turns.live } : {}) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/plugins/status') {
        // 状态查询不代为注册市场（读操作不改用户的市场配置）：源没添加时返回
        // marketplace:false，设置面板据此把按钮换成“添加插件源”。注册只发生在
        // 两类显式动作：点该按钮（addSource）、点 vision/headroom/rtk 安装（name）。
        // adding/updating 告知加源/检查更新任务在跑：弹窗关掉重开也要能接着
        // 显示“进行中”，而不是又给一个可点的按钮。installing 是单插件安装/升级
        // 任务在跑的插件名——各 tab 的安装卡据此接着显示“安装中…”，同一任务
        // 不会因此重跑第二遍（POST 按插件名去重共用执行）
        const installing = [...pluginsUpdateJobs.keys()].filter((k) => k && k !== ADD_SOURCE_JOB_KEY);
        if (!zcodePluginsMarketplaceRegistered()) {
          json(res, 200, { ok: true, marketplace: false, adding: pluginsUpdateJobs.has(ADD_SOURCE_JOB_KEY), installing, plugins: [], updates: [] });
          return;
        }
        // 市场同步与更新任务共用同一条串行队列，不能绕过它：两处同时 clone/pull
        // 同一个市场目录会互相删对方的中间目录（ENOENT/坏目录）。
        // 有更新任务在跑/排队时整个跳过（任务自身会做市场同步并刷新时间戳）。
        // 同步放后台跑、状态查询不等它：同步里的 marketplace update 实测要 40-50 秒，
        // 等它会让弹窗初始化一直停在“…”，既给不出可点状态也接不回在跑的更新任务；
        // 时间戳检查仍在队列的同步段内做，后到的查询排在后面自然跳过
        if (!pluginsUpdateJobs.size) {
          runPluginsQueued(async () => {
            if (Date.now() - lastMarketplaceSync > 30 * 60 * 1000) {
              await ensureZcodePluginsCloneFresh();
              await runZcodeCli(['plugins', 'marketplace', 'update', ZCODE_PLUGINS_MARKETPLACE], 300000);
              lastMarketplaceSync = Date.now();
            }
          }).catch(() => { /* 同步失败不打扰状态查询，到点后下次再试 */ });
        }
        const status = pluginUpdateStatus();
        if (!status) {
          json(res, 500, {
            ok: false,
            code: 'plugins-status',
            error: '读取插件清单失败',
          });
          return;
        }
        json(res, 200, { ok: true, ...status, marketplace: true, updating: pluginsUpdateJobs.has(UPDATE_JOB_KEY), installing });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/plugins/update') {
        const body = await readBody(req);
        const result = await enqueuePluginsUpdate(body);
        json(res, result.status, result.payload);
        return;
      }
      // —— ZCode Pro 自身更新：设置首页与启动自动更新共用 ——
      if (req.method === 'GET' && url.pathname === '/self') {
        const method = selfInstallMethod();
        const current = await selfCurrentVersion(method);
        json(res, 200, { ok: true, current, method, upgrade: selfUpgradeSnapshot() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/self/upgrade') {
        json(res, 200, { ok: true, upgrade: selfUpgradeSnapshot() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/self') {
        const body = await readBody(req);
        if (body && body.checkUpdate === true) {
          const r = await selfCheckUpdate(body.lang || '');
          json(res, r.status, r.payload);
          return;
        }
        if (body && body.upgrade === true) {
          const method = selfInstallMethod();
          if (!method) {
            json(res, 400, { ok: false, code: 'self-update-manual', error: '无法识别 ZCode Pro 的安装方式，请自行更新' });
            return;
          }
          let prepared;
          try {
            prepared = await selfPreflightUpdater(method);
          } catch (err) {
            json(res, 400, { ok: false, code: 'self-update', error: selfErrText(err) });
            return;
          }
          if (prepared.error) {
            json(res, 400, { ok: false, code: prepared.code || 'self-update', error: prepared.error });
            return;
          }
          json(res, 200, { ok: true, upgrade: startSelfUpgrade(method, prepared, body.lang || '') });
          return;
        }
        if (body && body.cancelUpgrade === true) {
          json(res, 200, { ok: true, upgrade: cancelSelfUpgrade() });
          return;
        }
        json(res, 400, { ok: false, code: 'invalid-request', error: 'body 需包含 checkUpdate/upgrade/cancelUpgrade 之一' });
        return;
      }
      json(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      // 完整错误只进日志；响应里的消息抹掉主目录前缀，别把本机路径结构带出去
      console.error('[zcodepro] route handler error:', err);
      json(res, 500, { ok: false, code: err?.code, error: String(err?.message || err).split(homedir()).join('~') });
    }
  });

  // 端口被占时重试：开发重载的交接窗口内，旧进程退出略晚于新进程启动，
  // 新进程在这里等它让出端口（默认最多 20 秒），而不是启动失败；
  // 热替换路径传小的 listenTries，别把启动器主循环卡在这里
  return new Promise((resolveStarted, rejectStarted) => {
    let attempts = 0;
    const tryListen = () => {
      attempts += 1;
      server.removeAllListeners('error');
      server.once('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && attempts < listenTries) {
          try { server.close(); } catch { /* ignore */ }
          setTimeout(tryListen, 500);
          return;
        }
        rejectStarted(err);
      });
      // 启动即补视觉配置缺省键：装了 zcode-pro ⇒ cardUi=true（识图卡片开，缺省
      // 才补、显式设过不动，规则同 GET /vision），不必等用户打开视觉设置页
      try {
        const vFile = visionFile;
        const vParsed = readJsonFile(vFile);
        if (vParsed && typeof vParsed === 'object' && !('cardUi' in vParsed)) {
          vParsed.cardUi = true;
          const vTmp = `${vFile}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者共用同一 .tmp 撕裂
          writeFileSync(vTmp, JSON.stringify(vParsed, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 }); // 文件里有明文 apiKey，限制本人读写
          renameSync(vTmp, vFile);
        }
      } catch { /* 无配置或不可写不影响启动 */ }
      // 服务就绪即安排 headroom 代理兜底（内部延迟 5 秒执行，避开启动高峰）
      server.listen(port, '127.0.0.1', () => {
        // 监听成功了才写进程号文件：这时才真是“这一份在运行”（见 writeHelperPidFile）
        writeHelperPidFile(dataRoot);
        try {
          const addr = server.address();
          writePetHookDescriptor(dataRoot, (addr && addr.port) || port, token);
        } catch { /* 工具级 hook 找不到宿主时静默退出 */ }
        ensureHeadroomAtStartup(state);
        ensureToolNamesAtStartup(state, { dataRoot, configFile });
        // 启动后对齐一次（延迟 4 秒，避开启动高峰）。这是唯一的对齐入口：
        // 旧的逐家转发并入代理链也在这一步完成
        {
          const t = setTimeout(() => {
            ensureProxyChains({ dataRoot, configFile, state, reason: 'startup' }).catch(() => { /* 失败不影响启动 */ });
          }, 4000);
          t.unref?.();
        }
        startForwarderHealthCheck(state, { dataRoot, configFile });
        watchProviderConfigs({ dataRoot, configFile, state });
        if (activePetHost) activePetHost.start(loadConfig(configFile)).catch(() => { /* 启动失败不影响 helper */ });
        resolveStarted(server);
      });
    };
    tryListen();
  });
}

// 市场快照同步节流：helper 进程内 30 分钟最多主动 git pull 一次
let lastMarketplaceSync = 0;
let tasksCountAt = 0;
let tasksCountCache = 0; // 任务总数缓存（/stats/usage 高频轮询，60 秒一刷）

// —— 状态栏统计：rollout 模型调用记录聚合 ————
// ~/.zcode/cli/rollout/model-io-*.jsonl 每行一次模型调用；usage 字段有两种键风格
// （协议 camelCase 与原始 snake_case），两种都解析。文件小（个位数、每会话一个），
// 按 mtime+size 缓存只重读变过的文件；聚合结果含按日分桶（本地时区）供“今日”用
const usageFileCache = new Map(); // 文件名 → { mtime, size, ino, goneAt, recs: [{at, ts, ms, in, out, cacheRead, session, trace}] }
// 测试缝：覆盖 rollout 记录目录（scripts/test-usage-stats.mjs 用假数据跑真实聚合）
let rolloutDirOverride = '';
// 被滚动删除的会话文件，其解析记录在缓存里的保留时长
const ROLLOUT_KEEP_MS = 2 * 3600_000;
// 测试用：换目录即作废全部缓存，假数据与真实记录不混算
export function setRolloutDirForTest(dir) {
  rolloutDirOverride = dir || '';
  usageFileCache.clear();
  rolloutRecsCache = null;
  rolloutSig = '';
  statsResultCache = { sig: '', key: '', result: null };
}
// 记录合并结果缓存：文件签名（名称+mtime+size）没变就直接复用上次合并好的记录
let rolloutSig = '';
let rolloutRecsCache = null;
// 聚合结果缓存：同文件签名 + 同查询参数（含本地日期）直接复用，
// /stats/usage 2 秒轮询不用每次全量重聚合十万级记录
let statsResultCache = { sig: '', key: '', result: null };
// 供启动器热替换前调用：旧模块实例被 ESM 模块表永久持有，清掉大块缓存省内存
export function dispose() {
  // 这一代不再管宿主的进程号文件和它的退出处理：新的一代监听成功后会重新写（见 forgetHelperPidFiles）
  forgetHelperPidFiles();
  try { activePetHost?.dispose(); } catch { /* 宠物进程收尾失败不影响退出 */ }
  activePetHost = null;
  // 本实例注册的配置文件监听先关：回调闭包指向的是本实例的代码，不关的话热替换后
  // 配置文件一变仍会跑旧代码（新实例在 startHelper 里注册自己的监听）
  for (const w of providerProxyWatchers) {
    try { w.close(); } catch { /* 已失效 */ }
  }
  providerProxyWatchers = [];
  stopForwarderHealthCheck(); // 本实例的转发器巡检定时器
  usageFileCache.clear();
  rolloutRecsCache = null; // 合并后的全量记录数组（可达十万级），不留
  rolloutSig = '';
  statsResultCache = { sig: '', key: '', result: null };
  // 残留的 ffmpeg 转码子进程一并收掉（退出/交接时调用）：孤儿进程会与新实例
  // 并发写同一个 .tmp.mp4 写坏缓存且不再重建；杀掉只会丢半截临时文件，重启后重建
  for (const child of transcodeChildren) {
    try { child.kill(); } catch { /* 已退出 */ }
  }
  transcodeChildren.clear();
  // 注意：供应商代理转发器不在这里停——单例挂在跨热替换共享的 state 上，
  // 热替换后新实例继续用同一批转发器（端口不变、不断线）；进程退出时它们
  // 随进程一起结束，不留孤儿。
}

// 真正退出前清理代理链路由（启动器的 SIGINT/SIGTERM/“ZCode 已退出”路径调用，
// 不是 dispose：dispose 在热替换时也会被调，那时转发器还活着、不该清）。
// 必须同步：调用点在 process.exit(0) 前面，异步写会来不及落盘。
//
// 清两样：
//   1. headroom.json 里全部 chainTarget——转发器随本进程死掉，登记若还指着
//      那个端口，headroom 实例会把请求发到死端口上，所有经 8787 的供应商全部 502
//      （用户切原生 ZCode 也一样断，原生进程里没有我们的转发器）
//   2. provider_config.json 里 baseUrl 指着链端口的供应商——还原成链里记录的
//      真实上游，否则同样指着死端口
// 下次启动 ZCode Pro 时 ensureProxyChains 会按链配置重新写入，不影响功能。
export function shutdownProxyChainRouting({ dataRoot, configFile } = {}) {
  try {
    if (!dataRoot) return { chainTargets: 0, baseUrls: 0 };
    // 链端口与上游还原表：从 zcodepro.json 读
    const cfg = configFile ? (() => { try { return JSON.parse(readFileSync(configFile, 'utf8')); } catch { return null; } })() : null;
    const chains = Array.isArray(cfg?.proxyChains) ? cfg.proxyChains : [];
    const providerProxies = (cfg && cfg.providerProxies && typeof cfg.providerProxies === 'object') ? cfg.providerProxies : {};
    const chainPorts = new Set();
    const upstreamOf = new Map(); // providerId → 真实上游
    for (const c of chains) {
      const p = Number(c?.port);
      if (Number.isFinite(p) && p >= 1024 && p <= 65535) chainPorts.add(Math.round(p));
      if (c?.upstreams && typeof c.upstreams === 'object') {
        for (const [pid, u] of Object.entries(c.upstreams)) {
          if (typeof u !== 'string' || !/^https?:\/\/\S+$/i.test(u.trim())) continue;
          // 剥掉端点尾巴（理由同 chainUpstreamForProvider）：带着尾巴直接写回 ZCode 会 404
          const normalized = normalizeUpstreamUrl(u);
          if (normalized) upstreamOf.set(pid, normalized);
        }
      }
    }
    let ct = 0;
    let bu = 0;
    // 1) 清 headroom.json 的 chainTarget
    const hrFile = join(dataRoot, 'headroom.json');
    try {
      const doc = JSON.parse(readFileSync(hrFile, 'utf8'));
      if (Array.isArray(doc?.providers)) {
        for (const p of doc.providers) {
          if (p && typeof p.chainTarget === 'string') { delete p.chainTarget; ct += 1; }
        }
        if (ct) atomicWriteJson(hrFile, doc);
      }
    } catch { /* 读不到/写不进：退出路径上尽力而为 */ }
    // 2) 还原指向链端口的 baseUrl
    try {
      const pcFile = join(dataRoot, 'v2', 'provider_config.json');
      const pc = JSON.parse(readFileSync(pcFile, 'utf8'));
      const rules = pc?.config?.providerConfigRules?.providerRules;
      if (Array.isArray(rules)) {
        for (const r of rules) {
          if (!r || typeof r.providerId !== 'string') continue;
          const cur = r.config?.api?.baseUrl;
          const m = typeof cur === 'string' ? /^http:\/\/127\.0\.0\.1:(\d{4,5})\/?$/i.exec(cur.trim()) : null;
          if (!m || !chainPorts.has(Number(m[1]))) continue;
          const up = upstreamOf.get(r.providerId);
          if (!up) continue; // 没记录还原不了：宁可留着（下次启动对齐会处理）
          // 链记录的端口可能正好是某家供应商代理的转发端口（停用的链留着旧端口，
          // 数值落在同一段里）。这家供应商不在该链成员里时，这个地址是供应商代理
          // 写的，不是链写的：还原它等于让这家绕过转发器（不压缩、不注入）。
          // 链成员不豁免——退出后转发器会死，成员地址必须离开链端口
          const port = Number(m[1]);
          const pp = providerProxies[r.providerId];
          const explainedByProxy = !!(pp && pp.enabled === true && Number(pp.port) === port);
          const memberOfChain = chains.some((c) => Math.round(Number(c?.port)) === port
            && Array.isArray(c?.providers) && c.providers.includes(r.providerId));
          if (explainedByProxy && !memberOfChain) continue;
          r.config.api.baseUrl = up;
          bu += 1;
        }
        if (bu) { backupV2File(pcFile); atomicWriteJson(pcFile, pc); }
      }
    } catch { /* 同上 */ }
    return { chainTargets: ct, baseUrls: bu };
  } catch {
    return { chainTargets: 0, baseUrls: 0 };
  }
}
// 解析一段 rollout 文本为记录；completeBytes = 已完整解析的整行字节数
//（末行若是不完整 JSON（写入中途）不计入，调用方据此决定偏移推进量）
function parseRolloutLines(text) {
  const recs = [];
  let completeBytes = 0;
  let consumed = 0;
  const parts = text.split('\n');
  for (let pi = 0; pi < parts.length; pi++) {
    const line = parts[pi];
    const isTail = pi === parts.length - 1; // 末段无换行结尾
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1; // +1 换行（末段实际没有，不影响“不推进”语义）
    if (!line.trim()) {
      if (!isTail) { consumed += lineBytes; completeBytes = consumed; }
      continue;
    }
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      // 只有末段解析失败才视为“写入中途的半行”：偏移停在整行边界等下次补齐；
      // 中间的坏行（崩溃残留等）按旧行为跳过继续，不能截断后面的全部数据
      if (isTail) break;
      consumed += lineBytes;
      completeBytes = consumed;
      continue;
    }
    const u = (d.response && d.response.usage) || d.usage;
    if (u) {
      const num = (v) => Number(v) || 0;
      // 两种键风格语义相反，必须分开处理：
      // 协议格式（inputTokens）的总输入已含缓存读（官方 summary 证实）；
      // 原始 API 格式（input_tokens，Anthropic 语义）三个字段分开、需相加
      let input, cacheRead, cacheWrite;
      if (u.inputTokens != null) {
        input = num(u.inputTokens);
        cacheRead = num(u.cacheReadTokens);
        cacheWrite = num(u.cacheWriteTokens);
      } else {
        cacheRead = num(u.cache_read_input_tokens);
        cacheWrite = num(u.cache_write_input_tokens);
        input = num(u.input_tokens) + cacheRead + cacheWrite;
      }
      const output = num(u.outputTokens ?? u.output_tokens);
      const at = d.completedAt || d.startedAt || '';
      recs.push({
        at,
        ts: Date.parse(at),
        ms: Number(d.durationMs) || 0,
        in: input, out: output,
        cacheRead,
        session: String(d.sessionId || ''),
        trace: String(d.traceId || ''), // 会话树（父会话+子代理）共享同一 trace
      });
    }
    consumed += isTail ? Buffer.byteLength(line, 'utf8') : lineBytes;
    completeBytes = consumed;
  }
  return { recs, completeBytes };
}

function rolloutRecords() {
  const dir = rolloutDirOverride || join(resolveDataRootDir(), 'cli', 'rollout'); // 官方 rollout 目录跟数据根迁移
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.startsWith('model-io-') && n.endsWith('.jsonl')); } catch {
    // 读目录失败（杀软/权限抖动）时旧签名作废：否则空记录算出的 0 值结果会
    // 连着旧签名进缓存，目录恢复后文件没变就一直命中 0
    rolloutSig = '';
    rolloutRecsCache = null;
    return [];
  }
  // 官方会滚动删除会话文件（运行中的会话也会被删了重建，窗口期数据不断档），
  // 被删文件的解析记录在缓存里再留 ROLLOUT_KEEP_MS：速率停在最后的值而不是归零，
  // 累计数也不缩水；超时才淘汰，别让长跑进程无限积压（受控泄漏）
  const nameSet = new Set(names); // Set 判定：文件数上千时 names.includes 是 O(F²)
  for (const [k, v] of usageFileCache) {
    if (nameSet.has(k)) { v.goneAt = 0; continue; }
    if (!v.goneAt) { v.goneAt = Date.now(); continue; }
    if (Date.now() - v.goneAt > ROLLOUT_KEEP_MS) {
      usageFileCache.delete(k);
      rolloutSig = ''; // 记录变少了：作废合并缓存，强制重建
    }
  }
  const recs = [];
  // 先取各文件 stat 并算签名：签名没变直接复用上次合并好的记录。shortcut:
  // 同一毫秒内改写成相同字节数检测不到，实际不会发生，如遇到可把签名换成内容哈希
  const stats = [];
  for (const name of names) {
    try { stats.push([name, statSync(join(dir, name))]); } catch { /* 读不到的文件跳过 */ }
  }
  const sig = stats.map(([name, st]) => `${name}:${st.mtimeMs}:${st.size}`).join('|');
  if (sig === rolloutSig && rolloutRecsCache) return rolloutRecsCache;
  for (const [name, st] of stats) {
    const full = join(dir, name);
    const cached = usageFileCache.get(name);
    if (cached && cached.mtime === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
      for (const r of cached.recs) recs.push(r); // 不用展开语法：单文件 13 万条会 RangeError
      continue;
    }
    // 追加式增量解析：jsonl 只追加（流式输出期间当前会话文件持续增长，整文件
    // 重读重解析一次可达数十毫秒）。从上次已完整解析的偏移续读新增部分；末行
    // 若是写入中途的半行会被丢弃且偏移不推进，下次变化时重读该行。
    // inode 也要求一致：文件被滚动删除后同名重建，旧偏移对不上新内容，
    // 续读会把半截 JSON 当坏行丢掉（实测运行中的会话也会被删了重建）
    if (cached && st.size > cached.size && st.mtimeMs >= cached.mtimeMs && cached.ino === st.ino) {
      const fd = openSync(full, 'r');
      let tail = '';
      try {
        const buf = Buffer.alloc(st.size - cached.size);
        readSync(fd, buf, 0, buf.length, cached.size);
        tail = buf.toString('utf8');
      } catch { tail = ''; } finally { closeSync(fd); }
      const { recs: added, completeBytes } = parseRolloutLines(tail);
      usageFileCache.set(name, {
        mtime: st.mtimeMs,
        size: cached.size + completeBytes,
        ino: st.ino,
        recs: cached.recs.concat(added),
      });
      for (const r of cached.recs) recs.push(r);
      for (const r of added) recs.push(r);
      continue;
    }
    let parsed = [];
    let parsedBytes = st.size;
    try {
      const text = readFileSync(full, 'utf8');
      const r = parseRolloutLines(text);
      parsed = r.recs;
      // 全量读不存在半行截断（readFileSync 拿到的是当下完整内容），但保守起见
      // 同样只把已完整解析的字节数记为偏移
      parsedBytes = Math.min(r.completeBytes, Buffer.byteLength(text, 'utf8'));
    } catch { /* 文件读失败跳过 */ }
    // 同名重建（inode 变了）：旧记录并进来——那是该会话真实发生过的调用；
    // 同 inode 的全量重读（截断等）仍整体替换
    const prior = cached && cached.ino !== st.ino ? cached.recs : [];
    usageFileCache.set(name, { mtime: st.mtimeMs, size: parsedBytes, ino: st.ino, recs: prior.concat(parsed) });
    for (const r of prior) recs.push(r);
    for (const r of parsed) recs.push(r);
  }
  // 已被滚动删除的文件：保留窗内的解析记录继续参与聚合
  for (const [k, v] of usageFileCache) {
    if (nameSet.has(k)) continue;
    for (const r of v.recs) recs.push(r);
  }
  rolloutSig = sig;
  rolloutRecsCache = recs;
  return recs;
}

// 会话 → trace_id（官方 db.sqlite 的 session 表，父子会话树共享同一 trace）：
// 命中即缓存（会话的 trace 写入后不变）；查不到不缓存，下轮再试
const traceBySession = new Map();
async function sessionTrace(dataRoot, sessionId) {
  if (traceBySession.has(sessionId)) return traceBySession.get(sessionId);
  const m = await listSessionsTrace(dataRoot, [sessionId]);
  const trace = m[sessionId] || '';
  if (trace) traceBySession.set(sessionId, trace);
  return trace;
}

export function collectUsageStats(sessionId, wantTurns = true, treeTrace = '') {
  const recs = rolloutRecords();
  // 分钟桶只服务每轮统计（turn-usage 带 session 拉取），状态栏请求带 turns=0
  // 跳过：省掉全记录分桶与 60 桶序列化（大记录集下每请求几十毫秒）
  wantTurns = wantTurns && !!sessionId;
  const today = new Date();
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  // 记录没变（文件签名相同）+ 查询口径没变时直接复用上次聚合结果：锚定速率是
  // 记录的纯函数（锚 = 最新完成时刻，不随请求时刻移动），跨午夜才要重算"今日"
  const cacheKey = `${sessionId || ''}|${wantTurns ? 1 : 0}|${treeTrace}|${todayKey}`;
  if (statsResultCache.sig === rolloutSig && statsResultCache.key === cacheKey && statsResultCache.result) {
    return statsResultCache.result;
  }
  const global = { todayTokens: 0, todayOut: 0, totalTokens: 0, totalOut: 0, tasks: 0, records: recs.length };
  // 每轮用量按本地 HH:mm 分桶（回答末尾的显示时间与之匹配）；
  // 本地记录只留最近几轮，注入侧只给能对上时间的回答显示
  const byMinute = new Map();
  // 最近 60 秒速率（状态栏 tokRate 项）：token 按调用耗时摊到时间轴（完成
  // 时刻往前 durationMs 一段），按窗口重叠比例折算，长调用完成瞬间不会出现
  // 假尖峰。窗口以该口径最新一条记录的完成时刻为锚、往前 60 秒——回答结束
  // 后锚不再移动，速率自然停在最后的值：不衰减归零；有新调用完成锚前移、
  // 数值刷新。文件被官方滚动删除后靠保留窗内的缓存记录维持显示
  //（shortcut: 重启/热替换后只剩存活文件的记录，全删完速率归零，等官方出持久数据源再换）。
  // 统计范围：带 ?session= 按会话树算——本会话 + 同 trace 的子代理会话
  //（子代理的模型调用是这个会话真实发生的输出，只算本会话 id 会让派了
  // 子代理的会话速率归零），treeTrace 查不到时退化为只算本会话；
  // 不带 ?session= 则全局。与每轮桶不同，辅助小调用也计入（它们是真实消耗）
  const inTree = (r) => !sessionId || r.session === sessionId || (!!treeTrace && r.trace === treeTrace);
  const winMs = 60_000;
  let anchor = 0;
  for (const r of recs) {
    if (Number.isFinite(r.ts) && inTree(r)) anchor = Math.max(anchor, r.ts);
  }
  const anchorFuture = anchor > Date.now(); // 未来时间戳：钳制值依赖请求时刻，结果不能缓存
  anchor = Math.min(anchor, Date.now()); // 未来时间戳（时钟回拨等）别把锚拉到未来
  let rateTotal = 0;
  let rateOut = 0;
  for (const r of recs) {
    const total = r.in + r.out;
    global.totalTokens += total;
    global.totalOut += r.out;
    // 按本地日期归"今日"：r.at 是 ISO/UTC 串，直接取前 10 位是 UTC 日期，
    // 本地凌晨（UTC+8 的 0-8 点）完成的调用会被算进昨天
    if (Number.isFinite(r.ts)) {
      const rd = new Date(r.ts);
      const day = `${rd.getFullYear()}-${String(rd.getMonth() + 1).padStart(2, '0')}-${String(rd.getDate()).padStart(2, '0')}`;
      if (day === todayKey) { global.todayTokens += total; global.todayOut += r.out; }
    }
    const end = r.ts;
    if (Number.isFinite(end) && inTree(r)) {
      const dur = Math.max(r.ms || 0, 1); // 无耗时字段的旧记录按 1ms 点事件计
      const overlap = Math.min(end, anchor) - Math.max(end - dur, anchor - winMs);
      if (overlap > 0) {
        const w = overlap / dur;
        rateTotal += total * w;
        rateOut += r.out * w;
      }
    }
    // 每轮回答只统计主对话流的调用：起名等辅助请求是独立小上下文、
    // 缓存从零开始，混进分钟桶会把命中率拉到个位数（全局统计仍全量计入）
    if (!wantTurns || total < 5000) continue;
    // 指定会话时每轮桶只算该会话的调用——否则切到别的会话聊天后，
    // 那些调用会被区间归属算进当前会话最后一行的头上
    if (r.session !== sessionId) continue;
    const t = r.ts;
    if (!Number.isFinite(t)) continue;
    const d = new Date(t);
    // 桶键 = 本地"月-日 时:分"；注入侧不读这个键（按 ts 区间归属到回答行），
    // 键只用于同分钟的调用并桶
    const hm = (d.getMonth() + 1) + '-' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const bucket = byMinute.get(hm) || { hm, in: 0, out: 0, cacheRead: 0, ts: t };
    bucket.in += r.in;
    bucket.out += r.out;
    bucket.cacheRead += r.cacheRead;
    bucket.ts = Math.max(bucket.ts, t);
    byMinute.set(hm, bucket);
  }
  // 保留 1 位小数：工具循环期的输出只有零点几每秒，取整会显示成 0/s
  const perSec = (x) => Math.round((x / (winMs / 1000)) * 10) / 10;
  global.rate60 = { total: perSec(rateTotal), out: perSec(rateOut) };
  const recentTurns = [...byMinute.values()].sort((a, b) => b.ts - a.ts).slice(0, 60);
  const out = { global, recentTurns };
  if (!anchorFuture) statsResultCache = { sig: rolloutSig, key: cacheKey, result: out };
  return out;
}

// 今日 token 用量（宠物气泡用）：统计规则与 collectUsageStats 的 global.todayTokens 一致，
// 额外返回今日调用次数（rollout 记录条数）。
export function collectTodayUsage() {
  let recs;
  try { recs = rolloutRecords(); } catch { return null; }
  if (!Array.isArray(recs)) return null;
  const nowDate = new Date();
  const today = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`;
  let tokens = 0;
  let calls = 0;
  for (const r of recs) {
    if (!Number.isFinite(r.ts)) continue;
    const d = new Date(r.ts);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (key !== today) continue;
    tokens += (Number(r.in) || 0) + (Number(r.out) || 0);
    calls += 1;
  }
  return { tokens, calls };
}

function readJsonFile(p) {
  try {
    // Windows 记事本/PowerShell 保存的 JSON 带 UTF-8 BOM，JSON.parse 不认：先剥掉
    const text = readFileSync(p, 'utf-8');
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
}

// —— 上下文构成估算（状态栏“上下文”项的悬停提示） ————
// 官方 composition 接口只在插件里有，注入侧拿不到；这里从该会话的 model-io
// 记录里量“请求一共多大”，拆出工具定义部分。记录每行一次模型调用，request.body.tools
// 是这次请求带的全部工具定义（几十万字符），request.messages 只记尾部窗口。
// 只读末条记录取工具个数：早先还按字符折算过 token，实测与官方 input_tokens
// 偏差很大（工具定义一项就能把估算值顶到官方总量之上），已改为在
// readPromptShape 里直接报字符数
// model-io 文件名由会话 id 归一：非字母数字下划线连字符换成 -（官方同款规则）
function modelIoPath(dir, sessionId) {
  const seg = String(sessionId).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return seg ? join(dir, `model-io-${seg}.jsonl`) : '';
}
// 只读文件末尾一段找最后一条完整记录：整文件可有几 MB、几十条记录，
// 每条 1 MB 上下，读尾部 4 MB 足够覆盖末条；缓存在文件签名（mtime+size）上
const ctxShapeCache = new Map(); // path -> { sig, shape }
const CTX_TAIL_BYTES = 4 * 1024 * 1024;
function readCtxShape(path) {
  let st;
  try { st = statSync(path); } catch { return null; }
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = ctxShapeCache.get(path);
  if (hit && hit.sig === sig) return hit.shape;
  let shape = null;
  try {
    const start = Math.max(0, st.size - CTX_TAIL_BYTES);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = openSync(path, 'r');
    let read = 0;
    try { read = readSync(fd, buf, 0, len, start); } finally { closeSync(fd); }
    const text = buf.subarray(0, read).toString('utf8');
    // 从尾部往前找能解析的行：末行可能正在写入（半行），最多试 5 条
    const lines = text.split('\n').filter((l) => l.trim());
    for (let i = lines.length - 1, tries = 0; i >= 0 && tries < 5; i--, tries++) {
      let d;
      try { d = JSON.parse(lines[i]); } catch { continue; }
      const body = (d.request && d.request.body) || {};
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const msgs = Array.isArray(d.request && d.request.messages) ? d.request.messages : [];
      if (!tools.length && !msgs.length) continue;
      shape = {
        toolCount: tools.length,
        model: (d.model && d.model.modelId) || '',
      };
      break;
    }
  } catch { shape = null; }
  // 缓存有上限：会话多了别无限涨（每条一个路径）
  if (ctxShapeCache.size > 200) ctxShapeCache.clear();
  ctxShapeCache.set(path, { sig, shape });
  return shape;
}
const SKILL_LISTING_HEAD = 'The following skills are available';
// 会话的上下文构成：model-io 文件在 rollout 目录，找不到返回 null。
// 系统提示词与技能清单另从会话库取：运行时把它们作为合成用户消息
//（runtimeMessage.source 分别为 environment / context_prefix / skills_listing）
// 写进 message 表，请求记录只带尾部窗口、取不到这几段
const PROMPT_SOURCES = ['environment', 'context_prefix', 'skills_listing'];
async function sessionCtxShape(dataRoot, sessionId) {
  const dir = rolloutDirOverride || join(dataRoot, 'cli', 'rollout');
  const path = modelIoPath(dir, sessionId);
  const shape = path ? readCtxShape(path) : null;
  const prompt = await readPromptShape(dataRoot, sessionId);
  if (!shape && !prompt) return null;
  return { ...(shape || {}), ...(prompt || {}) };
}

// 系统提示词构成：运行时把 environment / context_prefix / skills_listing 作为
// 合成用户消息写进 message 表（runtimeMessage.source 标注来源），它们就是模型
// 每次请求带的固定前置内容。systemChars 是这几段合计，skillCount/skillChars
// 是其中技能清单那一段（技能含在里面，所以界面上写成“其中”）。
// 只报字符数、不折算 token：按字符估 token 的误差实测很大（拿官方 input_tokens
// 对照过，工具定义一项就能把估算值顶到官方总量之上），字符数是确定的，直接给。
// 缓存按“消息 id 集合”记；状态栏每 2 秒来一次、每次开库约 2ms，60 秒内只查一次
const promptShapeCache = new Map(); // sessionId -> { sig, value }
const PROMPT_SHAPE_TTL_MS = 60_000;
const promptShapeAt = new Map(); // sessionId -> 上次查库时刻
async function readPromptShape(dataRoot, sessionId) {
  const sid = String(sessionId || '');
  if (!sid) return null;
  const dbFile = join(dataRoot, 'cli', 'db', 'db.sqlite');
  if (!existsSync(dbFile)) return null;
  const lastAt = promptShapeAt.get(sid) || 0;
  if (Date.now() - lastAt < PROMPT_SHAPE_TTL_MS) {
    const hit = promptShapeCache.get(sid);
    if (hit) return hit.value;
  }
  // 查库成功后才记时刻：开库/查询抛异常（库被锁等）时不留节流窗口，
  // 下个 2 秒周期还能重试，不会整整 60 秒都拿不到系统提示词
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbFile, { readOnly: true, timeout: 2000 });
    try {
      const rows = db.prepare(
        `SELECT m.id AS id, m.time_created AS at, m.data AS data FROM message m
         WHERE m.session_id = ?
           AND (m.data LIKE '%skills_listing%' OR m.data LIKE '%context_prefix%'
             OR m.data LIKE '%environment%')
         ORDER BY m.time_created ASC`).all(sid);
      // 每种来源只取最后一条：会话中途可能重新下发（比如换了技能）
      const latest = new Map(); // source -> { id, at }
      for (const r of rows) {
        let src = '';
        try {
          const md = JSON.parse(r.data || '{}');
          src = (((md.metadata || {}).runtimeMessage) || {}).source || '';
        } catch { continue; }
        if (!PROMPT_SOURCES.includes(src)) continue;
        const prev = latest.get(src);
        if (!prev || Number(r.at) >= prev.at) latest.set(src, { id: String(r.id), at: Number(r.at) });
      }
      if (!latest.size) {
        // 没有任何前置消息（旧会话）：记时刻，别每 2 秒来查一次空结果
        promptShapeAt.set(sid, Date.now());
        return null;
      }
      const sig = [...latest.entries()].map(([k, v]) => k + ':' + v.id).sort().join('|');
      const hit = promptShapeCache.get(sid);
      if (hit && hit.sig === sig) {
        promptShapeAt.set(sid, Date.now()); // 内容没变也续期，省掉下一轮的重复读
        return hit.value;
      }
      const getText = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY sequence');
      let systemChars = 0;
      let skillCount = 0;
      let skillChars = 0;
      for (const src of PROMPT_SOURCES) {
        const item = latest.get(src);
        if (!item) continue;
        let text = '';
        for (const p of getText.all(item.id)) {
          try { text += (JSON.parse(p.data) || {}).text || ''; } catch { /* 半截行跳过 */ }
        }
        if (!text) continue;
        systemChars += text.length;
        if (src === 'skills_listing') {
          // 条目形如“- 名称: 一句话说明（file: …）”；名称里可能带冒号
          // （插件技能写作 plugin:skill），所以名称那一段不能排除冒号
          const i = text.indexOf(SKILL_LISTING_HEAD);
          const seg = i >= 0 ? text.slice(i) : text;
          skillCount = (seg.match(/^- [^\n]+?: /gm) || []).length;
          skillChars = seg.length;
        }
      }
      const value = systemChars > 0
        ? { systemChars, skillCount, skillChars }
        : null;
      if (promptShapeCache.size > 200) promptShapeCache.clear();
      promptShapeCache.set(sid, { sig, value });
      promptShapeAt.set(sid, Date.now());
      return value;
    } finally { db.close(); }
  } catch {
    return null; // 没有 node:sqlite 或旧库没有这张表：系统提示词那段不显示
  }
}

function clampInt(v, min, max, dflt) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// —— 设置同步（“同步”标签页）的实现 ——

// loadConfig 时把磁盘上的 titleGen 段按默认值归一（智能起名）：只收已知字段，
// 字符串限长；enabled 默认关闭（改动官方起名行为，需用户显式开启）
function mergeTitleGenConfig(saved) {
  const d = defaultConfig().titleGen;
  const s = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
  // 旧版配置的 'cli'（登录账号单独成模式）统一迁移为 'session'：
  // 登录账号的套餐已在供应商列表里，跟随会话即覆盖原语义
  const provider = typeof s.provider === 'string' ? s.provider.trim().slice(0, 200) : d.provider;
  // customWritten：起名功能写过的 { sessId → { title, at } }，自动校正只认这些
  // 记录（见 reconcileCustomTitles）。只收合法会话 id（sess_/session_ 两种前缀，
  // 新版应用为 session_）与短字符串，超 7 天/500 条的丢弃
  const written = {};
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  let kept = 0;
  for (const [k, v] of Object.entries((s.customWritten && typeof s.customWritten === 'object' && !Array.isArray(s.customWritten)) ? s.customWritten : {})) {
    if (kept >= 500 || !/^(?:sess|session)_[A-Za-z0-9._-]+$/.test(k)) continue;
    if (!v || typeof v !== 'object' || typeof v.title !== 'string' || v.title.length > 200) continue;
    if (!Number.isFinite(v.at) || v.at < cutoff) continue;
    written[k] = { title: v.title, at: v.at };
    kept++;
  }
  return {
    enabled: s.enabled === true,
    provider: provider === 'cli' ? 'session' : provider,
    model: typeof s.model === 'string' ? s.model.trim().slice(0, 200) : d.model,
    prompt: typeof s.prompt === 'string' ? s.prompt.slice(0, 20000) : d.prompt,
    baseUrl: typeof s.baseUrl === 'string' ? s.baseUrl.trim().slice(0, 500) : d.baseUrl,
    apiKey: typeof s.apiKey === 'string' ? s.apiKey.trim().slice(0, 500) : d.apiKey,
    format: s.format === 'openai' ? 'openai' : s.format === 'anthropic' ? 'anthropic' : '',
    recentQa: Number.isFinite(Number(s.recentQa)) ? Math.min(20, Math.max(1, Math.round(Number(s.recentQa)))) : d.recentQa,
    thinking: isValidThinking(s.thinking) ? s.thinking : 'off',
    hoverBtn: s.hoverBtn !== false,
    menuEntry: s.menuEntry !== false,
    customWritten: written,
  };
}

// loadConfig 时把磁盘上的 promptEnhance 段按默认值归一（提示词增强）：只收已知
// 字段，字符串限长；button 默认显示。导出以便测试
export function mergePromptEnhanceConfig(saved) {
  const d = defaultConfig().promptEnhance;
  const s = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
  return {
    button: s.button !== false,
    provider: typeof s.provider === 'string' ? s.provider.trim().slice(0, 200) : d.provider,
    model: typeof s.model === 'string' ? s.model.trim().slice(0, 200) : d.model,
    thinking: isValidThinking(s.thinking) ? s.thinking : 'off',
    prompt: typeof s.prompt === 'string' ? s.prompt.slice(0, 20000) : d.prompt,
  };
}

// loadConfig 时把磁盘上的 proxyScopes 按默认值归一（只收布尔，缺的补默认：
// 插件市场/依赖软件/桌面宠物市场开、同步关）
function mergeProxyScopes(saved) {
  const d = defaultConfig().proxyScopes;
  const s = (saved && typeof saved === 'object') ? saved : {};
  return {
    plugins: typeof s.plugins === 'boolean' ? s.plugins : d.plugins,
    deps: typeof s.deps === 'boolean' ? s.deps : d.deps,
    sync: typeof s.sync === 'boolean' ? s.sync : d.sync,
    petMarket: typeof s.petMarket === 'boolean' ? s.petMarket : d.petMarket,
  };
}

// 提示词注入配置归一化：没存过 text 时用默认标题行（不是空串——空串会让
// 默认值在每次读盘时被覆盖掉）；存过空串就是用户主动清空，保持空。
// 正文不设产品层上限（长度交给模型上下文预算），enabled/subagents 只认 true。
// 注入功能没有启停设置：勾选（在代理链里）就是唯一开关，这里只看正文和子代理两项。
// 旧配置里的 enabled 字段不再读，合并时丢掉，下次保存就不会再写进文件
export function mergePromptInjection(saved) {
  const s = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
  return {
    text: typeof s.text === 'string' ? s.text : DEFAULT_INJECT_TEXT,
    subagents: s.subagents === true,
  };
}

// proxy 留空 = 跟随全局代理（解析在运行时按 effectiveProxyUrl() 兜底）。
// upstream 落盘：None 值保留为 null（新机器上 helper 重新补），空串非法丢弃。
// nodes 是代理链：数组顺序即执行顺序。目前只有 type:'custom' 一种节点，
// 每项要么 { type:'custom', proxy:'http://host:port' }（手填），
// 要么 { type:'custom', proxyId:'<sharedProxies 里的 id>' }（引用共享代理，
// 地址在共享代理那边改）。两种写法互斥，同时出现以 proxy 为准。
export function mergeProviderProxies(saved) {
  const s = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
  const out = {};
  for (const [id, v] of Object.entries(s)) {
    if (typeof id !== 'string' || !id.trim() || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    const port = Number.isFinite(Number(v.port)) ? Math.min(65535, Math.max(1024, Math.round(Number(v.port)))) : 18731;
    const upstreamRaw = typeof v.upstream === 'string' ? v.upstream.trim().slice(0, 500) : null;
    const upstream = (upstreamRaw && /^https?:\/\/\S+$/.test(upstreamRaw)) ? upstreamRaw : null;
    out[id] = {
      enabled: v.enabled === true,
      port,
      upstream,
      nodes: mergeProxyNodes(v.nodes, v.proxy),
    };
  }
  return out;
}

// 代理链节点归一：只收合法项、按原顺序保留、整条链最多 16 项避免无限长。
// legacyProxy 是旧版单值字段（{ proxy: 'http://...' }）：新配置读不到 nodes 时
// 退化成只有一个节点的链，保证旧文件仍能工作。
export function mergeProxyNodes(nodes, legacyProxy) {
  const maxCost = /^https?:\/\/\S+:\d+$/;
  const list = Array.isArray(nodes) ? nodes : null;
  const out = [];
  if (list) {
    for (const n of list) {
      if (out.length >= 16) break;
      if (!n || typeof n !== 'object' || Array.isArray(n)) continue;
      if (n.type !== 'custom') continue;
      const proxy = typeof n.proxy === 'string' ? n.proxy.trim().slice(0, 300) : '';
      const proxyId = typeof n.proxyId === 'string' ? n.proxyId.trim().slice(0, 64) : '';
      // 空节点要保留：界面上点“添加代理”先插一个空位等用户填，
      // 丢掉会让这次保存被当成“有无效项”直接报错。空节点运行时跳过。
      if (!proxy && !proxyId) { out.push({ type: 'custom', proxy: '' }); continue; }
      if (proxy) {
        if (!maxCost.test(proxy)) continue; // 填了但格式不对：丢弃（前端也会拦）
        out.push({ type: 'custom', proxy });
        continue;
      }
      out.push({ type: 'custom', proxyId });
    }
    return out;
  }
  const legacy = typeof legacyProxy === 'string' ? legacyProxy.trim().slice(0, 300) : '';
  if (legacy && maxCost.test(legacy)) out.push({ type: 'custom', proxy: legacy });
  return out;
}

// 共享代理列表归一：id 唯一、地址合法、名称非空（缺省用地址兜底）。
export function mergeSharedProxies(saved) {
  const list = Array.isArray(saved) ? saved : [];
  const seen = new Set();
  const out = [];
  for (const e of list) {
    if (out.length >= 32) break;
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const id = typeof e.id === 'string' ? e.id.trim().slice(0, 64) : '';
    const url = typeof e.url === 'string' ? e.url.trim().slice(0, 300) : '';
    if (!id || seen.has(id) || !/^https?:\/\/\S+:\d+$/.test(url)) continue;
    seen.add(id);
    const name = typeof e.name === 'string' && e.name.trim() ? e.name.trim().slice(0, 40) : url;
    out.push({ id, name, url });
  }
  return out;
}

// toolNameMaps 归一：服务器键名 → 短键名；只收合法键（字母/数字/连字符/下划线，
// 长度 ≤ 32，短名 ≤ 24），非法项丢弃。
// 内置默认映射（android-emulator → ae、tencent-docs → td）作为底：文件里存了空对象
// 或者只写了别的键，默认这两条仍然生效——它们只影响服务器键名，不涉及数据丢失。
export function mergeToolNameMaps(saved) {
  const s = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
  const out = { ...defaultConfig().toolNameMaps };
  for (const [k, v] of Object.entries(s)) {
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    const key = k.trim();
    const val = v.trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(key) || !/^[A-Za-z0-9_-]{1,24}$/.test(val)) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (key === val) continue;
    out[key] = val;
  }
  return out;
}

// loadConfig 时把磁盘上的 sync 段按默认值归一（长度限幅、时间戳只收数字）。
// 当前唯一后端是 WebDAV，type 一律归为 webdav（不做“禁用”态：同步本就仅手动触发）
function mergeSyncConfig(saved) {
  const d = defaultConfig().sync;
  if (!saved || typeof saved !== 'object') return d;
  const inc = (saved.include && typeof saved.include === 'object') ? saved.include : {};
  return {
    type: 'webdav',
    url: typeof saved.url === 'string' ? saved.url.slice(0, 500) : '',
    dir: typeof saved.dir === 'string' ? saved.dir.trim().replace(/^\/+|\/+$/g, '').slice(0, 200) : defaultConfig().sync.dir,
    login: typeof saved.login === 'string' ? saved.login.slice(0, 300) : '',
    password: typeof saved.password === 'string' ? saved.password.slice(0, 300) : '',
    include: { zcodepro: inc.zcodepro !== false, model: inc.model !== false },
    historyLimit: Number.isInteger(saved.historyLimit) && saved.historyLimit >= 0 && saved.historyLimit <= 100
      ? saved.historyLimit : d.historyLimit,
    lastPushAt: Number.isFinite(saved.lastPushAt) ? saved.lastPushAt : null,
    lastPullAt: Number.isFinite(saved.lastPullAt) ? saved.lastPullAt : null,
  };
}

// WebDAV 地址的协议判定：http 明文会把 Basic 登录名和密码原样传出去，
// http 只放行回环与内网地址（内网 NAS 常用 http），公网主机必须 https
function webdavHttpSchemeOk(raw) {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!/^https?:\/\//i.test(url)) return false;
  if (/^https:/i.test(url)) return true;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  host = host.replace(/^\[|\]$/g, ''); // URL.hostname 对 IPv6 地址带方括号
  if (host === 'localhost' || host === '::1') return true;
  // IPv6 字面量不走下面的域名规则（不含点，会被误判成内网主机名）：
  // 只放行链路本地（fe80::/10）与 ULA（fc00::/7）内网段，公网 v6 仍要 https
  // （按 RFC 5952 规范写法匹配首段，缩写首段的极端写法不认）
  if (host.includes(':')) return /^(fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):/i.test(host);
  // 单标签主机名（无点，如 mynas）与 .local/.lan/.internal 后缀的域名按内网 NAS
  // 处理放行 http；其余域名型主机要求 https
  if (!host.includes('.') || /\.(local|lan|internal)$/.test(host)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// POST /sync 表单校验：url/login/password/dir 全量替换（dir 缺省时不动已有值）。
// URL 必填，指向 WebDAV 服务器（可含路径前缀）；dir 为其下的上传目录，可多级；
// historyLimit 可选（缺省时不动已有值），0–100 的整数
function validateSyncForm(raw) {
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  const login = typeof raw.login === 'string' ? raw.login.trim() : '';
  const password = typeof raw.password === 'string' ? raw.password : '';
  if (!url) return { error: '请先填写 URL（如 https://dav.jianguoyun.com/dav/）' };
  if (!/^https?:\/\/\S+$/.test(url)) return { error: 'URL 需为 WebDAV 服务器地址，如 https://dav.example.com/dav/' };
  if (url.length > 500) return { error: 'URL 过长（最多 500 字符）' };
  if (!webdavHttpSchemeOk(url)) return { error: '公网地址需用 https（http 明文传输登录名和密码）；内网或回环地址（如 http://192.168.1.5:5005）可继续用 http' };
  if (login.length > 300 || password.length > 300) return { error: '登录名或密码过长（最多 300 字符）' };
  const out = { type: 'webdav', url, login, password };
  if (typeof raw.dir === 'string') {
    // 留空 = 不用子目录，直接存到 URL 路径下（用户显式清空时允许）
    const dir = raw.dir.trim().replace(/^\/+|\/+$/g, '');
    if (dir.length > 200) return { error: '上传目录过长（最多 200 字符）' };
    for (const seg of dir ? dir.split('/') : []) {
      if (!seg || seg === '.' || seg === '..' || /[\r\n\0]/.test(seg)) {
        return { error: '上传目录需为文件夹名（可多级，如 backup/zcode-pro），不能包含 . / .. 或特殊字符' };
      }
    }
    out.dir = dir;
  }
  if (raw.historyLimit !== undefined && raw.historyLimit !== null) {
    if (!Number.isInteger(raw.historyLimit) || raw.historyLimit < 0 || raw.historyLimit > 100) {
      return { error: '历史版本保留个数需为 0–100 的整数' };
    }
    out.historyLimit = raw.historyLimit;
  }
  return { sync: out };
}

// —— 同步内容在云端目录里的文件名：ZCode Pro 设置与模型设置各一个文件，
// 上传/下载按勾选逐文件进行，可单独覆盖其中一项 ——
const SYNC_FILES = { zcodepro: 'zcodepro.json', model: 'model.json' };

// 云端版本文件名的合法形态：固定名（zcodepro.json / model.json，始终是最新一版）
// 或组名 + ISO 时间戳（冒号换成 -，部分网盘文件名不允许冒号），如
// zcodepro-2025-10-25T14-59-53-169Z.json。按文件操作的端点（导入/删除/导出）
// 都先整串匹配该正则，杜绝 ../ 之类的路径注入
const SYNC_VERSION_RE = /^(zcodepro|model)(?:-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)?\.json$/;

// 历史版本文件名（同一次上传的各组共用同一时间戳，像“一次备份”而不是两个时刻）
function syncVersionName(kind, ts) {
  const iso = ts.toISOString(); // 2025-10-25T14:59:53.169Z
  return `${kind}-${iso.slice(0, 19).replace(/:/g, '-')}-${iso.slice(20, 23)}Z.json`;
}

// 云端目录 = URL（服务器地址，容忍尾斜杠）+ 上传目录（默认 zcode-pro，可多级）。
// 目录段逐段编码，中文/空格等文件夹名也能正确落到地址里
function syncBaseDir(sync) {
  const base = sync.url.replace(/\/+$/, '');
  const segs = String(sync.dir || '').split('/').map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '..');
  if (!segs.length) return base;
  return base + '/' + segs.map(encodeURIComponent).join('/');
}

// 拼出各组同步文件（zcodepro.json / model.json）的完整地址
function syncFileUrl(sync, kind) {
  return syncBaseDir(sync) + '/' + SYNC_FILES[kind];
}

// 拼出云端目录里某个已校验文件名（固定名或历史版本）的完整地址
function syncFileUrlByName(sync, fileName) {
  return syncBaseDir(sync) + '/' + encodeURIComponent(fileName);
}

// —— 背景图库随 zcodepro 组同步：镜像语义，覆盖式、无历史版本 ——
// 上传 = 本地图全部传上去（同名同大小跳过），云端多余删除；
// 下载 = 云端图全部落到本机（同名同大小跳过），本地多余删除
function syncBgDirUrl(sync) {
  return syncBaseDir(sync) + '/' + BG_DIR_NAME;
}
function syncBgFileUrl(sync, name) {
  return syncBgDirUrl(sync) + '/' + encodeURIComponent(name);
}
// 云端图库列表：目录不存在（404）视为空库；条目按扩展名白名单过滤
async function syncBgListRemote(sync, proxyUrl) {
  const list = await webdavRequest({ method: 'PROPFIND', url: syncBgDirUrl(sync) + '/', login: sync.login, password: sync.password, proxyUrl, headers: ['Depth: 1'], timeoutMs: 30000 });
  if (!list.ok) return { error: list.error, code: 'sync-request', status: 502 };
  if (list.httpCode === 404) return { files: [] };
  if (list.httpCode < 200 || list.httpCode >= 300) return { error: webdavHttpText(list.httpCode), code: 'sync-request', status: 502 };
  return { files: parseWebdavListing(list.body).filter((f) => MEDIA_EXT.has(f.name.slice(f.name.lastIndexOf('.')).toLowerCase())) };
}
async function syncBgPush({ sync, proxyUrl, dataRoot }) {
  const localFiles = listBgFiles(dataRoot);
  const remote = await syncBgListRemote(sync, proxyUrl);
  if (remote.error) return remote;
  const remoteByName = new Map(remote.files.map((f) => [f.name, f]));
  const dir = backgroundsDir(dataRoot);
  const uploaded = [];
  for (const f of localFiles) {
    const r = remoteByName.get(f.name);
    if (r && r.size === f.size) continue;
    const ext = f.name.slice(f.name.lastIndexOf('.')).toLowerCase();
    const put = await webdavPutWithMkcol({
      url: syncBgFileUrl(sync, f.name), login: sync.login, password: sync.password,
      uploadFile: join(dir, f.name), proxyUrl, timeoutMs: 120000,
      contentType: BG_MIME[ext] || 'application/octet-stream',
    });
    if (!put.ok) return { code: 'sync-request', status: 502, error: put.error };
    if (put.httpCode < 200 || put.httpCode >= 300) return { code: 'sync-request', status: 502, error: webdavHttpText(put.httpCode) };
    uploaded.push(f.name);
  }
  const deleted = [];
  const localNames = new Set(localFiles.map((f) => f.name));
  for (const f of remote.files) {
    if (localNames.has(f.name)) continue;
    const del = await webdavRequest({ method: 'DELETE', url: syncBgFileUrl(sync, f.name), login: sync.login, password: sync.password, proxyUrl, timeoutMs: 30000 });
    if (!del.ok) return { code: 'sync-request', status: 502, error: del.error };
    if (del.httpCode === 404) continue; // 已被并发清掉
    if (del.httpCode < 200 || del.httpCode >= 300) return { code: 'sync-request', status: 502, error: webdavHttpText(del.httpCode) };
    deleted.push(f.name);
  }
  return { uploaded, deleted, count: localFiles.length };
}
async function syncBgPull({ sync, proxyUrl, dataRoot }) {
  const remote = await syncBgListRemote(sync, proxyUrl);
  if (remote.error) return remote;
  const localFiles = listBgFiles(dataRoot);
  const localByName = new Map(localFiles.map((f) => [f.name, f]));
  const dir = backgroundsDir(dataRoot);
  mkdirSync(dir, { recursive: true });
  const downloaded = [];
  for (const f of remote.files) {
    const name = sanitizeBgName(f.name);
    if (!name) continue; // 云端的异常文件名条目不镜像
    const l = localByName.get(name);
    if (l && l.size === f.size) continue;
    // 临时名带 pid+随机：与上传路径撞同一文件名时不共用一个 .tmp
    const tmp = join(dir, `${name}.${process.pid}.${Date.now().toString(36)}.tmp`);
    const get = await webdavRequest({ method: 'GET', url: syncBgFileUrl(sync, name), login: sync.login, password: sync.password, proxyUrl, timeoutMs: 120000, downloadFile: tmp });
    const bad = !get.ok || get.httpCode < 200 || get.httpCode >= 300;
    if (bad) {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
      return { code: 'sync-request', status: 502, error: get.ok ? webdavHttpText(get.httpCode) : get.error };
    }
    renameSync(tmp, join(dir, name));
    downloaded.push(name);
  }
  const deleted = [];
  const remoteNames = new Set(remote.files.map((f) => f.name));
  for (const f of localFiles) {
    if (remoteNames.has(f.name)) continue;
    try { unlinkSync(join(dir, f.name)); deleted.push(f.name); } catch { /* ignore */ }
  }
  return { downloaded, deleted, count: remote.files.length };
}

// 信封校验：云端文件必须是 { app: 'zcode-pro', kind, format, data } 且组别与文件名
// 前缀一致；4MB 上限挡住异常大文件。导出供回归测试直接喂坏信封
export function parseSyncEnvelope(body, kind, label) {
  if (body.length > 4 * 1024 * 1024) {
    return { error: `云端 ${label} 超过 4MB，已拒绝应用`, code: 'sync-remote-invalid', status: 400 };
  }
  let doc = null;
  try { doc = JSON.parse(body); } catch { /* 落到统一报错 */ }
  if (!doc || typeof doc !== 'object' || doc.app !== 'zcode-pro' || doc.kind !== kind || !doc.data || typeof doc.data !== 'object') {
    return { error: `云端 ${label} 不是 zcode-pro 的同步数据（可能被其他内容占用），请删除该文件或换一个目录`, code: 'sync-remote-invalid', status: 409 };
  }
  // format 超出认识范围（更新版本的 zcode-pro 写入的新格式）：不导入，提示升级客户端
  if (doc.format !== 1) {
    return { error: `云端 ${label} 是更新版本的 zcode-pro 写入的数据，当前客户端版本过旧，请升级 zcode-pro 后再同步`, code: 'sync-remote-invalid', status: 400 };
  }
  return { doc };
}

// 读云端某个同步文件：{ doc } 成功 | { missing } 云端没有该组数据 | { error, code, status } 失败。
// 文件里已是其他内容（或组别不符）时拒绝覆盖；4MB 上限挡住异常大文件。
async function fetchSyncDoc(sync, proxyUrl, kind) {
  const r = await webdavRequest({ method: 'GET', url: syncFileUrl(sync, kind), login: sync.login, password: sync.password, proxyUrl });
  if (!r.ok) return { error: r.error, code: 'sync-request', status: 502 };
  // 404 之外，坚果云对父目录不存在的路径返回 409（AncestorsNotFound）——都视为云端没有数据，
  // 让上传继续走 PUT（自动建目录）而不是误报失败
  if (r.httpCode === 404 || r.httpCode === 409) return { missing: true };
  if (r.httpCode < 200 || r.httpCode >= 300) return { error: webdavHttpText(r.httpCode), code: 'sync-request', status: 502 };
  if (!r.body.trim()) return { missing: true }; // 个别网盘对不存在的文件返回 200 空内容
  return parseSyncEnvelope(r.body, kind, SYNC_FILES[kind]);
}

// 读云端某个版本文件（固定名或带时间戳的历史版本，文件名需已过 SYNC_VERSION_RE）。
// 返回值约定与 fetchSyncDoc 相同；kind 由文件名前缀决定
async function fetchSyncNamedDoc(sync, proxyUrl, fileName) {
  const kind = fileName.startsWith('model') ? 'model' : 'zcodepro';
  const r = await webdavRequest({ method: 'GET', url: syncFileUrlByName(sync, fileName), login: sync.login, password: sync.password, proxyUrl });
  if (!r.ok) return { error: r.error, code: 'sync-request', status: 502 };
  if (r.httpCode === 404 || r.httpCode === 409) return { missing: true };
  if (r.httpCode < 200 || r.httpCode >= 300) return { error: webdavHttpText(r.httpCode), code: 'sync-request', status: 502 };
  if (!r.body.trim()) return { missing: true };
  return parseSyncEnvelope(r.body, kind, fileName);
}

// —— /sync/run 单飞 ————————————————————————————————————
// 同 direction 的并发触发共用同一个 promise（去重），不同 direction 串行排队：
// 两轮同步并发跑会互相清掉对方刚上传的历史版本。在途（排队 + 执行）期间计入
// 忙碌标志，启动器热替换据此延后——同步中途换进程同样会互删历史版本
let syncRunJobs = new Map(); // direction → 在跑或排队的 promise
let syncRunQueue = Promise.resolve();

function enqueueSyncRun(direction, fn) {
  const inflight = syncRunJobs.get(direction);
  if (inflight) return inflight;
  const prev = syncRunQueue;
  const promise = (async () => {
    await prev;
    try {
      return await fn();
    } finally {
      syncRunJobs.delete(direction);
    }
  })();
  syncRunQueue = promise.then(() => undefined, () => undefined);
  syncRunJobs.set(direction, promise);
  return trackBusy(promise);
}

async function runSettingsSync({ direction, dataRoot, configFile, config, proxyUrl, state }) {
  const sync = config.sync;
  if (!sync.url || !/^https?:\/\/\S+$/.test(sync.url)) {
    return { code: 'sync-not-configured', status: 400, error: '请先填写 WebDAV URL 并保存' };
  }
  if (!webdavHttpSchemeOk(sync.url)) {
    return { code: 'sync-not-configured', status: 400, error: '公网 WebDAV 地址需改用 https（http 明文传输登录名和密码）；内网或回环地址可继续用 http' };
  }
  if (!sync.include.zcodepro && !sync.include.model) {
    return { code: 'sync-not-configured', status: 400, error: '请至少选择一项同步内容' };
  }
  return direction === 'push'
    ? runSyncPush({ dataRoot, configFile, config, sync, proxyUrl })
    : runSyncPull({ dataRoot, configFile, config, sync, proxyUrl, state });
}

// headroom 插件是否支持链转发：看它的 hr-multi.mjs 里有没有 chainTarget
// （按 chainTarget 分组是链功能的插件侧实现）。与上面的代理探测同理，
// 版本号不可靠，直接读脚本内容判断。旧插件拿到 chainTarget 会静默忽略——
// 压缩还在、注入和出网代理全丢，用户无从发现，所以 helper 侧必须探测
function headroomSupportsChainTarget() {
  try {
    const hook = findMarketplaceHook('headroom', join('hooks', 'hr-multi.mjs'));
    if (!hook) return false;
    return readFileSync(hook, 'utf8').includes('chainTarget');
  } catch { return false; }
}

// headroom 插件是否支持每实例独立代理：看它的 hr-multi.mjs 里有没有 --http-proxy。
// 插件版本号不可靠（同版本也可能没这功能），直接读脚本内容判断。
function headroomSupportsPerProviderProxy() {
  try {
    const hook = findMarketplaceHook('headroom', join('hooks', 'hr-multi.mjs'));
    if (!hook) return false;
    return readFileSync(hook, 'utf8').includes('--http-proxy');
  } catch { return false; }
}

// 把某供应商的代理链第一级写进 headroom.json 的 providers[].proxy。
// headroom 在链上时，请求由 headroom 直接发往上游，我们的转发器碰不到出口，
// 只能让 headroom 自己带代理。插件不支持该字段时不写（返回 false，界面据能力提示）。
export function applyHeadroomProviderProxy({ dataRoot, providerId, proxyUrl }) {
  if (!headroomSupportsPerProviderProxy()) return false;
  const file = join(dataRoot, 'headroom.json');
  const doc = readJsonFile(file);
  if (!doc || !Array.isArray(doc.providers)) return false;
  const hit = doc.providers.find((p) => p && p.id === providerId);
  if (!hit) return false;
  const next = typeof proxyUrl === 'string' ? proxyUrl.trim().slice(0, 300) : '';
  const cur = typeof hit.proxy === 'string' ? hit.proxy.trim() : '';
  if (cur === next) return true;
  try {
    if (next) hit.proxy = next;
    else delete hit.proxy;
    writeJsonAtomic(file, doc); // 有备份保护，损坏时不写
    return true;
  } catch { return false; }
}
// headroom.json 里值得同步/应用的判定：providers 每条注册都得带路由必需的
// id/upstream/format/keyHash 才算有效——空对象、空注册或残缺条目（如只写个 id
// 的测试夹具）不上传也不覆盖，免得把别台机器拉回无映射状态（请求 502）
function validHeadroomDoc(hr) {
  return !!hr && typeof hr === 'object' && !Array.isArray(hr)
    && Array.isArray(hr.providers) && hr.providers.length > 0
    && hr.providers.every((p) => !!p && typeof p === 'object'
      && typeof p.id === 'string' && p.id !== ''
      && typeof p.upstream === 'string' && p.upstream !== ''
      && (p.format === 'anthropic' || p.format === 'openai')
      && typeof p.keyHash === 'string' && p.keyHash !== '');
}

// 上传：每组独立一个云端文件（zcodepro.json / model.json，始终最新一版），勾选几组
// 写几个。aliases 不再上传——3.16.1 起别名功能已停用（官方“编辑项目”改名），
// 且各机器项目路径不同，同步别名只会互相带来无效路径。同一份内容再写一个带
// 时间戳的历史版本文件，供下载时任选版本恢复（旧版 zcode-pro 仍读固定名）；
// 历史版本最多保留 historyLimit 个（同一时间戳的各组文件算一个），上传成功后
// 自动删除更早的
async function runSyncPush({ dataRoot, configFile, config, sync, proxyUrl }) {
  const keep = Number.isInteger(sync.historyLimit) ? sync.historyLimit : defaultConfig().sync.historyLimit;
  const docs = {};
  if (sync.include.zcodepro) {
    // sync（本机的同步配置与凭据）、version（本机 helper 版本）与 aliases 不外发
    const { sync: _s, version: _v, aliases: _a, ...rest } = config;
    // titleGen.apiKey 是模型凭据，与 sync 一样只留本机（设置页文案：凭据不参与同步）
    if (rest.titleGen && typeof rest.titleGen === 'object') {
      const { apiKey: _k, ...tg } = rest.titleGen;
      rest.titleGen = tg;
    }
    docs.zcodepro = rest;
  }
  if (sync.include.model) {
    const v2conf = readJsonFile(join(dataRoot, 'v2', 'config.json'));
    if (v2conf && typeof v2conf.provider === 'object' && v2conf.provider) {
      docs.model = { provider: v2conf.provider };
      const pc = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'));
      if (pc && typeof pc === 'object') docs.model.providerConfig = pc;
      // headroom.json 随模型组一起同步：它登记供应商的“keyHash → 上游”映射，
      // 缺了它新机器上指向 127.0.0.1:8787 的供应商会被 headroom 拒绝（401）；
      // 文件里 key 只以 keyHash 形式存储，没有明文。providers 为空不算有效注册，
      // 不上传；instances（实例端口表）与 router（监听端口）是本机运行状态，不外发
      const hr = readJsonFile(defaultHeadroomFile());
      if (validHeadroomDoc(hr)) {
        const { instances: _inst, router: _router, ...hrSync } = hr;
        // providers 里的 chainTarget 也剥掉：它指向本机链转发端口（1873x 段），
        // 到了别的机器就是死端口（那边会按自己的链拓扑在对齐时重新写入）
        if (Array.isArray(hrSync.providers)) {
          hrSync.providers = hrSync.providers.map((pr) => {
            if (!pr || typeof pr.chainTarget !== 'string') return pr;
            const { chainTarget: _ct, ...rest } = pr;
            return rest;
          });
        }
        docs.model.headroom = hrSync;
      }
      // 注意：v2/credentials.json 不参与同步——里面是账号登录态（BigModel OAuth、
      // JWT、Coding Plan 账号 key）与应用自身数据，各机器用各自账号登录；
      // 自定义模型的 API Key 存在 config.json 的 provider.options.apiKey，随 provider 同步
    }
  }
  if (!Object.keys(docs).length) {
    return { code: 'sync-run', status: 400, error: '本机没有可同步的内容' };
  }
  const pushed = [];
  const stamp = new Date(); // 各组共用同一时间戳，对应“一次备份”
  const dir = await mkdtemp(join(tmpdir(), 'zcodepro-sync-'));
  try {
    for (const kind of Object.keys(docs)) {
      const remote = await fetchSyncDoc(sync, proxyUrl, kind);
      if (remote.error) return remote;
      // 本机没有有效 headroom 注册时保留云端旧键：没接入 headroom 的机器上传，
      // 不该把已传播给新机器的映射抹掉（本地空 ≠ 用户想清空云端）
      if (kind === 'model' && !docs[kind].headroom && validHeadroomDoc(remote.doc?.data?.headroom)) {
        docs[kind].headroom = remote.doc.data.headroom;
      }
      const doc = { app: 'zcode-pro', kind, format: 1, savedAt: stamp.toISOString(), data: docs[kind] };
      const docPath = join(dir, SYNC_FILES[kind]);
      writeFileSync(docPath, JSON.stringify(doc, null, 2), 'utf8');
      const putUrl = (name) => webdavPutWithMkcol({
        url: syncFileUrlByName(sync, name), login: sync.login, password: sync.password,
        uploadFile: docPath, proxyUrl, timeoutMs: 60000,
      });
      const put = await putUrl(SYNC_FILES[kind]);
      if (!put.ok) return { code: 'sync-request', status: 502, error: put.error };
      if (put.httpCode < 200 || put.httpCode >= 300) {
        return { code: 'sync-request', status: 502, error: webdavHttpText(put.httpCode) };
      }
      // 历史版本只在保留个数 > 0 时写（0 = 只留固定名最新版，由上传后清理收尾）
      if (keep > 0) {
        const putVersion = await putUrl(syncVersionName(kind, stamp));
        if (!putVersion.ok) return { code: 'sync-request', status: 502, error: putVersion.error };
        if (putVersion.httpCode < 200 || putVersion.httpCode >= 300) {
          return { code: 'sync-request', status: 502, error: webdavHttpText(putVersion.httpCode) };
        }
      }
      pushed.push(kind);
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  sync.lastPushAt = Date.now();
  // 同步是分钟级网络流程：写回前重读配置、只合并本次时间戳，
  // 别把期间用户在设置弹窗的修改用这份旧快照盖掉；读改写放进跨进程锁内同步执行
  await withConfigLock(configFile, () => {
    const freshPush = loadConfig(configFile);
    freshPush.sync = { ...freshPush.sync, lastPushAt: sync.lastPushAt };
    if (!saveConfig(configFile, freshPush)) console.error('[zcodepro] lastPushAt write-back rejected (zcodepro.json corrupted); the upload itself succeeded');
  });
  // 上传成功后清理超出保留个数的旧历史版本（best-effort，失败不影响上传结果）
  const pruned = await pruneSyncHistory(sync, proxyUrl, keep);
  // 背景图库镜像上传（勾了 zcodepro 组才传；设置文档已传走，图库失败单独报错，重试幂等）
  let bg = null;
  if (sync.include.zcodepro) {
    const r = await syncBgPush({ sync, proxyUrl, dataRoot });
    if (r.error) return r;
    bg = r;
  }
  return { applied: pushed, pruned, bg };
}

// 下载：把云端所选组应用到本机（各组独立文件，勾选几组读几组，可只覆盖模型设置）。
// 覆盖前留 .zcodepro-backup 备份；zcodepro 组覆盖功能/样式/代理，别名不受影响
//（3.16.1 起别名已停用，且云端备份里的别名多是其他机器的路径）；sync 配置与
// 凭据始终保留本机的
async function runSyncPull({ dataRoot, configFile, config, sync, proxyUrl, state }) {
  // 先把勾选组的云端数据全部读到（任何一组读取失败都不动本机文件），再逐组应用
  const docs = {};
  for (const kind of ['zcodepro', 'model']) {
    if (!sync.include[kind]) continue;
    const remote = await fetchSyncDoc(sync, proxyUrl, kind);
    if (remote.error) return remote;
    if (remote.doc) docs[kind] = remote.doc.data;
  }
  if (!Object.keys(docs).length) {
    return { code: 'sync-remote-missing', status: 404, error: '云端没有同步数据，请先在其他电脑上传' };
  }
  sync.lastPullAt = Date.now();
  const applied = await applySyncDocs({ docs, dataRoot, configFile, config, sync, state });
  if (applied && applied.error) return applied;
  // 背景图库镜像下载（勾了 zcodepro 组才拉；设置文档已应用，图库失败单独报错，重试幂等）
  let bg = null;
  if (sync.include.zcodepro) {
    const r = await syncBgPull({ sync, proxyUrl, dataRoot });
    if (r.error) return r;
    bg = r;
  }
  return { ...applied, bg };
}

// 把云端读到的各组数据落到本机（runSyncPull 与按文件的历史版本导入共用）：
// zcodepro 组覆盖功能/样式/代理（sync 配置与凭据保留本机的），别名不导入
//（云端备份可能出自别的机器，路径在本机无效），model 组覆盖 v2/config.json 的
// provider、provider_config.json 与 headroom.json；覆盖前都留备份。导出以便测试。
export function applySyncDocs({ docs, dataRoot, configFile, config, sync, state }) {
  const applied = [];
  const backupFile = (p) => {
    try { if (existsSync(p)) copyFileSync(p, p + '.zcodepro-backup'); } catch { /* 备份失败不阻塞 */ }
  };
  const atomicWrite = (p, obj) => {
    const tmp = `${p}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者共用同一 .tmp 撕裂
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, p);
  };

  if (docs.zcodepro) {
    const rz = docs.zcodepro;
    let providerProxiesChanged = false;
    let chainsSynced = false;
    // 整段 zcodepro.json 读改写放进跨进程锁内同步执行（applySyncDocs 是同步
    // 调用点，用同步等锁变体），防止与别的写入方互相覆盖整份配置
    const rzErr = withConfigLockSync(configFile, () => {
      const next = loadConfig(configFile);
      applyFeaturesPartial(next.features, rz.features);
      next.styles = applyStylesPartial(next.styles, rz.styles);
      // 别名保持本机的原样：云端备份里的别名可能出自其他机器（路径在本机无效），
      // 且 3.16.1 起别名功能已停用，不再导入
      if (typeof rz.proxy === 'string') {
        const v = rz.proxy.trim();
        if (v === '' || /^https?:\/\/\S+:\d+$/.test(v)) next.proxy = v;
      }
      // 供应商代理：云端整表为准（另一台机器关掉的条目这里也关），只保留一个例外——
      // 云端 upstream 为 null 时沿用本机补上的真实上游（null 只表示“等本机自己补”）
      if (rz.providerProxies && typeof rz.providerProxies === 'object' && !Array.isArray(rz.providerProxies)) {
        const incoming = mergeProviderProxies(rz.providerProxies);
        const local = next.providerProxies || {};
        const merged = {};
        for (const [id, v] of Object.entries(incoming)) {
          const prev = local[id];
          merged[id] = {
            ...v,
            upstream: v.upstream || (prev && typeof prev.upstream === 'string' ? prev.upstream : null),
          };
        }
        next.providerProxies = merged;
        providerProxiesChanged = true;
      }
      // headroom 上游代理：与软件代理同款校验，云端有效才覆盖
      if (typeof rz.headroomProxy === 'string') {
        const v = rz.headroomProxy.trim().slice(0, 300);
        if (v === '' || /^https?:\/\/\S+:\d+$/.test(v)) next.headroomProxy = v;
      }
      // 工具名映射：云端优先，本机多出来的键保留（另一台机器没配的不删）
      if (rz.toolNameMaps && typeof rz.toolNameMaps === 'object' && !Array.isArray(rz.toolNameMaps)) {
        next.toolNameMaps = { ...(next.toolNameMaps || {}), ...mergeToolNameMaps(rz.toolNameMaps) };
      }
      // 提示词注入：云端有就用云端的（正文与开关整段覆盖），没有则保留本机
      if (rz.promptInjection && typeof rz.promptInjection === 'object') {
        next.promptInjection = mergePromptInjection(rz.promptInjection);
      }
      // 破甲配置：云端有就用云端的，规范化后整段覆盖；没有则保留本机
      if (rz.pierce && typeof rz.pierce === 'object' && !Array.isArray(rz.pierce)) {
        next.pierce = normalizePierceConfig(rz.pierce);
      }
      // 代理链与共享代理：云端整段为准（另一台机器上配好的链直接可用），
      // 云端没有这两个键则保留本机（旧版备份没有链配置时不至于清空）
      if (Array.isArray(rz.proxyChains)) {
        const prev = next.proxyChains || [];
        // 云端链里记录的 upstreams 到本机未必有意义（同 id 供应商才有用），原样带过来
        next.proxyChains = normalizeChains(rz.proxyChains, rz.sharedProxies || next.sharedProxies || []);
        chainsSynced = JSON.stringify(next.proxyChains) !== JSON.stringify(prev);
      }
      if (Array.isArray(rz.sharedProxies)) {
        next.sharedProxies = mergeSharedProxies(rz.sharedProxies);
      }
      // 代理链总开关跟着链配置走：它是用户设置、与机器无关（上传路径随
      // zcodepro 组原样带出）。云端没有这个键（旧备份）则保留本机值（默认关）
      if (typeof rz.opencodeGoCompat === 'boolean') next.opencodeGoCompat = rz.opencodeGoCompat;
      if (typeof rz.proxyChainEnabled === 'boolean') {
        if (rz.proxyChainEnabled !== next.proxyChainEnabled) chainsSynced = true;
        next.proxyChainEnabled = rz.proxyChainEnabled;
      }
      next.sync = { ...next.sync, lastPullAt: sync.lastPullAt }; // 保留本机 sync 配置与凭据，只记本次拉取时间
      backupFile(configFile);
      if (!saveConfig(configFile, next)) {
        return { error: 'zcodepro.json 读取失败或已损坏，导入中止（请先修好配置文件）', code: 'config-unreadable', status: 500 };
      }
      return null;
    });
    if (rzErr) return rzErr;
    applied.push('zcodepro');
    // 提示词注入的正文与子代理选项跟着落进运行时快照，拉完就生效
    let pierceEnabledChanged = false;
    try {
      const prevPierceEnabled = activePierceEngine.getConfig().enabled === true;
      const pulled = loadConfig(configFile);
      activePromptInjection = mergePromptInjection(pulled.promptInjection);
      activePierceEngine.setConfig(pulled.pierce);
      pierceEnabledChanged = (activePierceEngine.getConfig().enabled === true) !== prevPierceEnabled;
      const mgr = getProviderProxyManager(state);
      mgr.setInjector(promptInjector(state));
      mgr.setStreamRetry(pierceStreamRetryHook());
    } catch { /* 尽力而为 */ }
    // 工具名映射变了就把短键名打回去。尽力而为，失败不影响同步结果。
    // 链配置、旧的逐家转发或 pierce.enabled 变了：
    // 对齐一次——更新 Fixed 转发器的 injector/streamRetry 钩子并同步 chainTarget/headroom 分组
    if (chainsSynced || providerProxiesChanged || pierceEnabledChanged) {
      ensureProxyChains({ dataRoot, configFile, state, reason: 'sync' }).catch(() => { /* 尽力而为 */ });
    }
    if (rz && rz.toolNameMaps) {
      try { runToolNameCheck({ dataRoot, configFile }); } catch { /* 尽力而为 */ }
    }
  }
  if (docs.model) {
    const provider = docs.model.provider;
    if (provider && typeof provider === 'object' && !Array.isArray(provider)) {
      const v2confFile = join(dataRoot, 'v2', 'config.json');
      const localDoc = readJsonFile(v2confFile) || {};
      backupFile(v2confFile);
      atomicWrite(v2confFile, { ...localDoc, provider });
    }
    const pc = docs.model.providerConfig;
    if (pc && typeof pc === 'object' && !Array.isArray(pc)) {
      const pcFile = join(dataRoot, 'v2', 'provider_config.json');
      backupFile(pcFile);
      atomicWrite(pcFile, pc);
    }
    // headroom.json 只在云端文档带有效注册时才覆盖（旧版云端文档没有该字段、
    // 或 providers 为空/残缺，都不动本机，免得清掉已有映射）；instances（实例端口表）
    // 与 router（监听端口）是本机运行状态，云端的一律不用，保留本机的。
    // 路径跟随 dataRoot（与同组其他文件一致）：defaultHeadroomFile() 按 HOME 定位，
    // 测试跑进真配置会把用户的路由表整个写坏
    const hr = docs.model.headroom;
    if (validHeadroomDoc(hr)) {
      const hrFile = join(dataRoot, 'headroom.json');
      // 云端文档里带的三个设置键也剥掉：kompressBackend/powerSaveCpu/powerWatchInterval
      // 是本机设置，云端的赢会把 B 机器的压缩设备决策改成 A 机器的
      const { instances: _remoteInst, router: _remoteRouter, kompressBackend: _rKb, powerSaveCpu: _rPs, powerWatchInterval: _rWi, ...hrRest } = hr;
      // 读改写整段持 headroom.json 文件锁（与面板 interval 写入、setHeadroomUsage 互斥），
      // 锁内重读最新基线合并：以本机现有键为底、云端注册覆盖 providers，
      // instances/router 与三个本机设置键保留本机值
      withConfigLockSync(hrFile, () => {
        const fresh = readJsonFile(hrFile);
        const base = (fresh && typeof fresh === 'object') ? fresh : {};
        const merged = { ...base, ...hrRest };
        if (base.instances) merged.instances = base.instances;
        if (base.router) merged.router = base.router;
        backupFile(hrFile);
        atomicWrite(hrFile, merged);
      });
      // 让路由立刻吃到新映射、缺的实例补起来（路由器本身每请求重读配置，
      // 只有新上游的实例需要这一步），失败不影响同步结果
      runHeadroomHook(['ensure'], 20000).catch(() => { /* 尽力而为 */ });
    }
    // 模型组应用完（baseUrl 可能指 8787/链端口、链配置随 zcodepro 组落地）就触发
    // 代理链对齐：起链转发器、写 chainTarget、headroom 重新分组。不做的话要等
    // 下次重启，期间新拉下来的本机地址全是死端口
    ensureProxyChains({ dataRoot, configFile, state, reason: 'sync' }).catch(() => { /* 尽力而为 */ });
    applied.push('model');
  }
  // 没动 zcodepro.json 时，lastPullAt 也要写入配置文件（动了则已随 next 一起保存）。
  // 写回前重读配置、只合并时间戳：别用旧快照盖掉同步期间用户的修改
  if (!applied.includes('zcodepro')) {
    // lastPullAt 读改写同样在跨进程锁内同步完成
    withConfigLockSync(configFile, () => {
      const freshPull = loadConfig(configFile);
      freshPull.sync = { ...freshPull.sync, lastPullAt: sync.lastPullAt };
      if (!saveConfig(configFile, freshPull)) console.error('[zcodepro] lastPullAt write-back rejected (zcodepro.json corrupted)');
    });
  }
  return { applied };
}

// 同步“测试”按钮的实现：分三步验证，任一步失败即止（后续步骤没有意义）。
// ① 连接与凭据：PROPFIND 上传目录——404/409 只说明目录还没建，能拿到 HTTP 响应
// 且不是 401/403 即证明服务器可达、凭据可用（坚果云的应用密码可限定目录，
// 探服务器根会误报）；② 上传目录：不存在时逐段 MKCOL 建出来再验（顺带验证写
// 权限，与上传时的自动建目录一致）；③ 文件列表：PROPFIND Depth 1 数备份文件。
// targets 的 step 供前端映射本地化步骤名（connect/dir/list）
async function runSyncTest({ sync, proxyUrl }) {
  const auth = { login: sync.login, password: sync.password, proxyUrl };
  const targets = [];
  const probe = async (step, run) => {
    const started = Date.now();
    const resp = await run();
    const ok = resp.ok && resp.httpCode >= 200 && resp.httpCode < 300;
    targets.push({
      step, ok,
      ms: Date.now() - started,
      httpCode: resp.ok ? resp.httpCode : null,
      error: ok ? '' : (resp.ok ? webdavHttpText(resp.httpCode) : resp.error),
    });
    return { ok, resp };
  };
  // PROPFIND 的集合地址统一带尾斜杠（图库列表 syncBgListRemote 同款）：
  // 会给目录地址回 301 的网盘不认无斜杠写法，会报“HTTP 301”
  const baseDir = syncBaseDir(sync) + '/';
  // ① 只要拿到响应且不是凭据问题就算连通（404/409 = 目录还没建，交给第②步处理）
  const connect = await probe('connect', () => webdavRequest({ method: 'PROPFIND', url: baseDir, ...auth, timeoutMs: 20000, headers: ['Depth: 0'] }));
  if (!connect.ok && connect.resp.ok && (connect.resp.httpCode === 404 || connect.resp.httpCode === 409)) {
    // 目录缺失不算连接失败：改写第一步结果，继续建目录
    targets[targets.length - 1] = { ...targets[targets.length - 1], ok: true, error: '' };
  } else if (!connect.ok) {
    return { targets };
  }
  // ② 目录不存在则逐段 MKCOL（已存在段 MKCOL 多半回 405，忽略），再 PROPFIND 验证
  const dir = await probe('dir', async () => {
    let r = connect.resp;
    if (r.httpCode === 404 || r.httpCode === 409) {
      try {
        const u = new URL(baseDir);
        let cur = u.origin;
        for (const s of u.pathname.split('/').filter(Boolean)) {
          cur += '/' + s;
          await webdavRequest({ method: 'MKCOL', url: cur, ...auth, timeoutMs: 15000 });
        }
      } catch { /* URL 解析失败：交给下面的 PROPFIND 报错 */ }
      r = await webdavRequest({ method: 'PROPFIND', url: baseDir, ...auth, timeoutMs: 20000, headers: ['Depth: 0'] });
    }
    return r;
  });
  if (!dir.ok) return { targets };
  // ③ 列文件（Depth 1），数出同步目录里的备份文件个数
  const list = await probe('list', () => webdavRequest({ method: 'PROPFIND', url: baseDir, ...auth, timeoutMs: 30000, headers: ['Depth: 1'] }));
  if (!list.ok) return { targets };
  const fileCount = parseWebdavListing(list.resp.body).filter((e) => SYNC_VERSION_RE.test(e.name)).length;
  return { targets, fileCount };
}

// PROPFIND 云端同步目录，列出全部备份版本（固定名 + 带时间戳的历史）：
// 按修改时间从新到旧（时间缺失的按文件名排后）；目录还不存在视为空列表
async function listSyncVersions(sync, proxyUrl) {
  const r = await webdavRequest({ method: 'PROPFIND', url: syncBaseDir(sync) + '/', login: sync.login, password: sync.password, proxyUrl, timeoutMs: 30000, headers: ['Depth: 1'] });
  if (!r.ok) return { error: r.error, code: 'sync-request', status: 502 };
  if (r.httpCode === 404 || r.httpCode === 409) return { files: [] };
  if (r.httpCode < 200 || r.httpCode >= 300) return { error: webdavHttpText(r.httpCode), code: 'sync-request', status: 502 };
  const files = parseWebdavListing(r.body)
    .filter((e) => SYNC_VERSION_RE.test(e.name))
    .map((e) => ({ name: e.name, size: e.size, lastModified: e.lastModified }));
  files.sort((a, b) => ((b.lastModified || 0) - (a.lastModified || 0)) || b.name.localeCompare(a.name));
  return { files };
}

// 从云端文件名列表选出待删除的历史版本（导出以便测试脚本直接驱动）：带时间戳的
// 文件按时间戳段分组——同一次上传的各组文件共用一个时间戳，算“一个”；时间戳
// 段定宽零填充，字典序即时间序。保留最近 keep 个，返回更早的各组文件名；
// 固定名（zcodepro.json / model.json）和不相干的文件名不会出现在结果里
export function syncHistoryStaleNames(names, keep) {
  const groups = new Map();
  for (const name of names) {
    const ts = (String(name).match(/^(?:zcodepro|model)(-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/) || [])[1];
    if (!ts) continue;
    if (!groups.has(ts)) groups.set(ts, []);
    groups.get(ts).push(name);
  }
  // 时间戳段按新 → 旧排，slice(keep) 剩下的即超出保留个数的更早各组
  return [...groups.keys()].sort((a, b) => b.localeCompare(a)).slice(Math.max(0, keep)).flatMap((ts) => groups.get(ts));
}

// 上传后清理云端目录里超出保留个数的历史版本：列出文件，删掉 syncHistoryStaleNames
// 归出的旧文件。best-effort——列目录或单个删除失败只跳过（下次上传再清），不抛错；
// 返回本次删掉的文件数
async function pruneSyncHistory(sync, proxyUrl, keep) {
  const list = await listSyncVersions(sync, proxyUrl);
  if (list.error) return 0;
  const stale = syncHistoryStaleNames(list.files.map((f) => f.name), keep);
  let removed = 0;
  for (const name of stale) {
    const r = await webdavRequest({ method: 'DELETE', url: syncFileUrlByName(sync, name), login: sync.login, password: sync.password, proxyUrl, timeoutMs: 30000 });
    if (!r.ok) continue; // 网络失败：跳过该文件
    if (r.httpCode !== 404 && (r.httpCode < 200 || r.httpCode >= 300)) continue; // 404 = 已不在，视为已清
    removed++;
  }
  return removed;
}

// features 部分更新（POST /config 与同步下载共用）：只收已知开关的布尔值
function applyFeaturesPartial(base, partial) {
  const out = (base && typeof base === 'object') ? base : {};
  if (!partial || typeof partial !== 'object') return out;
  const known = new Set(Object.keys(defaultConfig().features));
  for (const key of Object.keys(partial)) {
    // 布尔特性一律可存（新特性未列入 defaultConfig 时不能被丢弃），
    // 非布尔值只在已知键内、且与默认值同类型时接受——防垃圾类型进配置
    if (typeof partial[key] === 'boolean') out[key] = partial[key];
    else if (known.has(key) && typeof partial[key] === typeof defaultConfig().features[key]) out[key] = partial[key];
  }
  return out;
}

// 空闲回收的后台命令判定：项目会话进程（zcode-cli）的子进程里，插件/MCP、应用
// 自身组件与会话自己拉起的空闲 worker 不算活动；其余（应用的 shell 包装 exec/、
// 用户直接启动的进程）一律视为仍在运行的后台命令。
// 匹配前把命令行的反斜杠统一为正斜杠，一份模式通吃三平台。
const IDLE_INFRA_CMDLINE = [
  '/.zcode/cli/plugins/',    // 插件市场安装的 MCP/hooks（vision、headroom、rtk 等）
  '/.zcode/cli/image-cache', // 会话图片缓存的本地 http 服务
  'node-repl',               // 内置 node-repl MCP（进程改过名，命令行只剩标题）
  '/opt/ZCode/',             // 应用自带组件（Linux）
  '/Applications/ZCode.app', // 应用自带组件（macOS）
  'Programs/ZCode',          // 应用自带组件（Windows）
  'crashpad',                // 崩溃收集
  'conhost',                 // Windows 控制台宿主：每个控制台进程标配的子进程（实测捕获）
];

const SCAN_OFF = { ok: true, scan: false, busy: [] };

// worker CPU 采样：两次采样之间的墙钟时长不固定（扫描本身也要时间），按实际
// 窗口折算成“占单核一半”的阈值。固定 tick 数在慢机器上会变得过于敏感
const WORKER_CPU_RATIO = 0.5;   // 采样窗口内累计 CPU 超过墙钟的一半 = 判忙
const WORKER_CPU_WINDOW_MS = 400; // Linux 采样窗口
const WORKER_CPU_DARWIN_WINDOW_MS = 1500; // macOS ps 的 time 精度是秒，窗口要够长

function normCmdline(s) {
  return String(s || '').replace(/\\/g, '/');
}

function isInfraCmdline(cmdline) {
  return IDLE_INFRA_CMDLINE.some((pat) => cmdline.includes(pat));
}

// 执行外部命令（macOS/Windows 适配器用）：失败返回 err，不抛
function runCmd(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (err, stdout, stderr) => {
        resolve({ err: err ? String(err.message || err) : null, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
  });
}

// 请求路径 → 进程 cwd 的匹配表：cwd → 命中的请求路径列表。
// 符号链接打开的项目 cwd 是解析后的真实路径，两种形态都登记，命中任一即算该项目；
// 多个请求路径落到同一 cwd 时全部标记（宁可多判忙，不漏保护）
function buildWantedByCwd(paths) {
  const map = new Map();
  const add = (cwd, req) => {
    const arr = map.get(cwd);
    if (arr) { if (!arr.includes(req)) arr.push(req); }
    else map.set(cwd, [req]);
  };
  for (const p of paths) {
    const plain = p.replace(/[\\/]+$/, '');
    add(plain, plain);
    try {
      const real = realpathSync(plain);
      if (real !== plain) add(real, plain);
    } catch { /* 目录不存在：也不会有对应进程 */ }
  }
  return map;
}

export async function scanIdleBusy(paths, dataRoot) {
  if (process.platform === 'linux') return scanIdleBusyLinux(paths);
  if (process.platform === 'darwin') return scanIdleBusyDarwin(paths);
  if (process.platform === 'win32') return scanIdleBusyWindows(paths, dataRoot);
  return SCAN_OFF;
}

// 后台 bash 任务扫描：运行中的任务进程把 /tmp/zcode-bash-*/<会话id>/call_*-stdout.log
// 握在 stdout/stderr 上（实测 fd/1、fd/2），日志路径就带会话 id——按"有进程握着
// 该文件"判定在跑，纯文件系统读取，不惊动会话进程。不能走会话快照：快照会把
// 会话 resume 起来，逐会话轮询快照曾造成整夜 6600 次/小时 resume、内存暴涨。
// 返回 { ok, jobs: [{ sessionId, jobId }] }；平台不支持（无 /proc 且无 lsof）时 ok=false
export function scanBackgroundBash(tmpDir = '/tmp', procDir = '/proc') {
  let files;
  try {
    files = new Map(); // 日志绝对路径 → { sessionId, jobId }
    for (const d of readdirSync(tmpDir)) {
      if (!d.startsWith('zcode-bash-')) continue;
      let sessDirs;
      try { sessDirs = readdirSync(join(tmpDir, d)); } catch { continue; }
      for (const sess of sessDirs) {
        if (!/^sess/.test(sess)) continue;
        let names;
        try { names = readdirSync(join(tmpDir, d, sess)); } catch { continue; }
        for (const n of names) {
          const m = n.match(/^call_(.+)-stdout\.log$/);
          if (m) files.set(join(tmpDir, d, sess, n), { sessionId: sess, jobId: m[1] });
        }
      }
    }
  } catch { return { ok: false, jobs: [] }; }
  if (!files.size) return { ok: true, jobs: [] };
  const hit = new Map(); // 文件 → 记录（同一任务的 stdout/stderr 两个 fd 去重）
  try {
    // Linux：/proc/*/fd/{1,2} 的符号链接命中即在跑
    for (const p of readdirSync(procDir)) {
      if (!/^\d+$/.test(p)) continue;
      for (const fd of ['1', '2']) {
        let target;
        try { target = readlinkSync(join(procDir, p, 'fd', fd)); } catch { continue; }
        const rec = files.get(target);
        if (rec) hit.set(target, rec);
      }
    }
  } catch {
    // 无 /proc（macOS）：lsof -t 判文件是否被占用
    for (const f of files.keys()) {
      let r;
      try { r = spawnSync('lsof', ['-t', '--', f], { encoding: 'utf8', timeout: 3000 }); } catch { return { ok: false, jobs: [] }; }
      if (r.error) return { ok: false, jobs: [] };
      if ((r.stdout || '').trim()) hit.set(f, files.get(f));
    }
  }
  return { ok: true, jobs: [...hit.values()] };
}

// 会话进程会拉起若干 cmdline 为 zcode-cli 的子进程（预热的子代理/会话 worker）。
// 它们不是用户命令：只要没有在跑的非基础设施子进程、采样窗口内 CPU 时间也没
// 增长，就按基础设施跳过。否则项目一旦用过（拉起过 worker）就会永远被判“有后台
// 命令”，空闲回收再也释放不掉。
function isAgentWorkerName(name) {
  return /(^|\/)zcode-cli(\.exe)?$/i.test(String(name || '').trim());
}

// 命令行兜底：进程名不一定保留（可能被改成 node/完整路径），看 argv[0] 是否为
// zcode-cli。带引号的路径（含空格）按引号边界取 argv[0]。只用于识别 worker，
// 不用于判断用户命令——用户手动跑的 zcode-cli 也会被当成 worker（宁可放过也
// 不把空闲项目永远判忙的取舍，见上方注释）
export function isAgentWorkerCmdline(cmdline) {
  const s = String(cmdline || '').trim();
  let first;
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    first = end > 0 ? s.slice(1, end) : s.slice(1);
  } else {
    first = s.split(/\s+/)[0] || '';
  }
  return isAgentWorkerName(first);
}

function procCpuTicks(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (Number(rest[11]) || 0) + (Number(rest[12]) || 0);
  } catch { return null; }
}

function procChildren(pid) {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8')
      .split(/\s+/).filter(Boolean).map(Number).filter(Number.isFinite);
  } catch { return null; }
}

function procZombie(pid) {
  try {
    // 状态字段在最后一个 ')' 之后：comm 允许空格和括号，整行找 ") Z " 会被进程名误触发
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).trim();
    return rest.startsWith('Z');
  } catch { return false; }
}

// 收集 worker 子树里所有 agent worker 的 pid；遇到非基础设施、非 worker 的
// 子进程返回 true（有用户命令在跑）。嵌套子代理也是 zcode-cli，按同一规则递归；
// worker 先按名字认（命令行可能为空或含应用安装路径），认不出才看命令行；
// 深度超限时保守判忙。
function collectAgentWorkerSubtree(pid, out, depth = 0) {
  if (depth > 4) return true;
  const kids = procChildren(pid);
  if (kids === null) return true;
  for (const kid of kids) {
    if (procZombie(kid)) continue;
    let cmd = '';
    let comm = '';
    try {
      cmd = normCmdline(readFileSync(`/proc/${kid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim());
      comm = readFileSync(`/proc/${kid}/comm`, 'utf8').trim();
    } catch { continue; }
    if (isAgentWorkerName(comm) || isAgentWorkerCmdline(cmd)) {
      out.push(kid);
      if (collectAgentWorkerSubtree(kid, out, depth + 1)) return true;
      continue;
    }
    if (isInfraCmdline(cmd)) continue;
    return true;
  }
  return false;
}

function sumCpuTicks(pids) {
  let sum = 0;
  let seen = false;
  for (const pid of pids) {
    const t = procCpuTicks(pid);
    if (t !== null) { sum += t; seen = true; }
  }
  return seen ? sum : null;
}

// Linux：直接读取 /proc（comm 定位 CLI、cwd 定位项目、task/<pid>/children 拿子进程）
async function scanIdleBusyLinux(paths) {
  let pids;
  try { pids = readdirSync('/proc').filter((d) => /^\d+$/.test(d)); }
  catch { return SCAN_OFF; }
  const wantedByCwd = buildWantedByCwd(paths);
  const cliPidByCwd = new Map();
  for (const pid of pids) {
    try {
      if (readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'zcode-cli') continue;
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      // 同一工作区可以开多个会话进程：记列表别后写覆盖先写——漏扫一个会话的
      // 子进程会把跑着命令的项目判成空闲
      const arr = cliPidByCwd.get(cwd);
      if (arr) arr.push(pid); else cliPidByCwd.set(cwd, [pid]);
    } catch { /* 进程退出/权限：跳过 */ }
  }
  const busy = new Set();
  const workers = []; // 暂无活动的 agent worker：稍后采样 CPU 再定
  for (const [cwd, cliPids] of cliPidByCwd) {
    const wantedPaths = wantedByCwd.get(cwd);
    if (!wantedPaths) continue;
    for (const pid of cliPids) {
      const children = procChildren(pid);
      if (children === null) {
        // /proc/<pid> 还在但拿不到子进程列表（内核未开 CONFIG_PROC_CHILDREN 等）：
        // 不能当成“没有子进程”，本轮整体放弃扫描
        if (existsSync(`/proc/${pid}`)) return SCAN_OFF;
        continue; // 进程已退出
      }
      for (const childPid of children) {
        if (procZombie(childPid)) continue;
        let cmdline = '';
        let comm = '';
        try {
          cmdline = normCmdline(readFileSync(`/proc/${childPid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim());
          comm = readFileSync(`/proc/${childPid}/comm`, 'utf8').trim();
        } catch { continue; }
        if (isAgentWorkerName(comm) || isAgentWorkerCmdline(cmdline)) {
          const workerPids = [childPid];
          if (collectAgentWorkerSubtree(childPid, workerPids)) {
            for (const wp of wantedPaths) busy.add(wp);
            break;
          }
          const ticks = sumCpuTicks(workerPids);
          if (ticks !== null) workers.push({ pids: workerPids, ticks, wantedPaths, at: Date.now() });
          continue;
        }
        if (isInfraCmdline(cmdline)) continue;
        if (!cmdline) {
          for (const wp of wantedPaths) busy.add(wp); // 认不出的进程宁可误判为忙
          break;
        }
        for (const wp of wantedPaths) busy.add(wp); // 认不出的进程宁可误判为忙，也不回收可能在跑命令的项目
        break;
      }
    }
  }
  // 空闲 worker 的 CPU 时间应保持不变；按每个 worker 自己的采样窗口折算，
  // 超过半核才判忙
  if (workers.length) {
    await new Promise((resolve) => setTimeout(resolve, WORKER_CPU_WINDOW_MS));
    for (const w of workers) {
      const elapsedMs = Math.max(1, Date.now() - w.at);
      const needTicks = Math.max(1, Math.ceil((elapsedMs / 1000) * 100 * WORKER_CPU_RATIO));
      const now = sumCpuTicks(w.pids);
      if (now !== null && now - w.ticks > needTicks) for (const wp of w.wantedPaths) busy.add(wp);
    }
  }
  return { ok: true, scan: true, busy: [...busy] };
}

export function parsePsTime(s) {
  // [[dd-]hh:]mm:ss：macOS ps 的 time 字段。天数前缀单独处理，Number('1-02') 会变 NaN
  let text = String(s || '').trim();
  if (!text) return 0;
  let days = 0;
  const dash = text.indexOf('-');
  if (dash > 0) {
    days = Number(text.slice(0, dash)) || 0;
    text = text.slice(dash + 1);
  }
  const parts = text.split(':');
  if (!parts.length || parts.length > 3) return 0;
  let secs = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isFinite(n)) return 0;
    secs = secs * 60 + n;
  }
  return days * 86400 + secs;
}

function collectDarwinWorkerSubtree(pid, procs, cmdByPid, out, depth = 0) {
  if (depth > 4) return true;
  for (const g of procs) {
    if (g.ppid !== pid || g.stat.includes('Z')) continue;
    const gc = normCmdline(cmdByPid.get(g.pid) || '');
    if (isAgentWorkerName(g.comm) || isAgentWorkerCmdline(gc)) {
      out.push(g.pid);
      if (collectDarwinWorkerSubtree(g.pid, procs, cmdByPid, out, depth + 1)) return true;
      continue;
    }
    if (isInfraCmdline(gc)) continue;
    return true;
  }
  return false;
}

function sumDarwinCpu(cpuByPid, pids) {
  let sum = 0;
  let seen = false;
  for (const pid of pids) {
    const v = cpuByPid.get(pid);
    if (v !== undefined) { sum += v; seen = true; }
  }
  return seen ? sum : null;
}

// macOS：ps 拿进程表（pid/父 pid/状态/CPU 时间/名称/命令行），lsof 拿 CLI 进程的工作目录。
// 都是系统自带工具、本用户进程无需提权。任何一个 CLI 的工作目录取不到就本轮放弃
// （scan=false），宁可不动也不猜
async function scanIdleBusyDarwin(paths) {
  const psInfo = await runCmd('ps', ['-axo', 'pid=,ppid=,stat=,time=,comm=']);
  if (psInfo.err) return SCAN_OFF;
  const procs = [];
  for (const line of psInfo.stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), stat: m[3], cpu: parsePsTime(m[4]), comm: m[5].trim() });
  }
  const clis = procs.filter((p) => /(^|\/)zcode-cli$/.test(p.comm));
  if (!clis.length) return SCAN_OFF; // 定位不到会话进程：可能名称对不上，不猜
  const psArgs = await runCmd('ps', ['-axo', 'pid=,command=']);
  if (psArgs.err) return SCAN_OFF;
  const cmdByPid = new Map();
  for (const line of psArgs.stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m) cmdByPid.set(Number(m[1]), m[2]);
  }
  const wantedByCwd = buildWantedByCwd(paths);
  // 快照第一次 ps 的时刻作为所有 worker 的首次采样时间：逐 CLI 的 lsof 可能
  // 耗时很久，用 push 时刻会低估采样窗口、放大偶发 CPU 的判定
  const sampleAt = Date.now();
  const cpuByPid = new Map(procs.map((p) => [p.pid, p.cpu]));
  const busy = new Set();
  const workers = [];
  for (const cli of clis) {
    const lsof = await runCmd('lsof', ['-a', '-p', String(cli.pid), '-d', 'cwd', '-Fn', '-w']);
    // 与注释的约定一致：任一 CLI 的工作目录取不到就整轮放弃（scan=false）——
    // lsof 缺失/被限权/进程行取不到 cwd 时都不能把项目判成空闲
    if (lsof.err) return SCAN_OFF;
    const cwd = (lsof.stdout.match(/^n(.+)$/m) || [])[1];
    if (!cwd) return SCAN_OFF;
    const wantedPaths = wantedByCwd.get(cwd);
    if (!wantedPaths) continue;
    for (const child of procs) {
      if (child.ppid !== cli.pid || child.stat.includes('Z')) continue;
      const cmdline = normCmdline(cmdByPid.get(child.pid) || '');
      if (isAgentWorkerName(child.comm) || isAgentWorkerCmdline(cmdline)) {
        const workerPids = [child.pid];
        if (collectDarwinWorkerSubtree(child.pid, procs, cmdByPid, workerPids)) {
          for (const wp of wantedPaths) busy.add(wp);
          break;
        }
        const cpu = sumDarwinCpu(cpuByPid, workerPids);
        if (cpu !== null) workers.push({ pids: workerPids, cpu, wantedPaths, at: sampleAt });
        continue;
      }
      if (isInfraCmdline(cmdline)) continue;
      for (const wp of wantedPaths) busy.add(wp);
      break;
    }
  }
  if (workers.length) {
    await new Promise((resolve) => setTimeout(resolve, WORKER_CPU_DARWIN_WINDOW_MS));
    const again = await runCmd('ps', ['-axo', 'pid=,time=']);
    if (again.err) {
      // 二次采样失败：不能确认空闲，保守判忙
      for (const w of workers) for (const wp of w.wantedPaths) busy.add(wp);
    } else {
      const after = new Map();
      for (const line of again.stdout.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\S+)$/);
        if (m) after.set(Number(m[1]), parsePsTime(m[2]));
      }
      for (const w of workers) {
        const elapsed = Math.max(0.001, (Date.now() - w.at) / 1000);
        const needSec = elapsed * WORKER_CPU_RATIO;
        const now = sumDarwinCpu(after, w.pids);
        if (now !== null && now - w.cpu > needSec) for (const wp of w.wantedPaths) busy.add(wp);
      }
    }
  }
  return { ok: true, scan: true, busy: [...busy] };
}

// Windows：PowerShell 的 Win32_Process 拿 pid/父 pid/命令行（系统自带，无需提权）。
// 拿不到其他进程的工作目录，改用两级归属：命令行带会话 ID（应用的 exec/ 包装）→
// 查任务索引反查工作区；认不出且无会话 ID 的活动子进程无法归属 → 全部请求判忙（保守）。
// 路径比较忽略大小写与分隔符差异
async function scanIdleBusyWindows(paths, dataRoot) {
  // 输出编码固定 UTF-8（同 pickFolder.mjs）：默认走 OEM 代码页（中文系统 936），
  // 按 UTF-8 解码不只乱码，GBK 尾字节 0x5C 还会被当转义符让 JSON.parse 抛错
  const ps = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'], 30000);
  if (ps.err || !ps.stdout.trim()) return SCAN_OFF;
  let list;
  try {
    list = JSON.parse(ps.stdout);
    if (!Array.isArray(list)) list = [list];
  } catch { return SCAN_OFF; }
  const procs = list
    .filter((p) => p && Number.isFinite(Number(p.ProcessId)))
    .map((p) => ({
      pid: Number(p.ProcessId),
      ppid: Number(p.ParentProcessId) || 0,
      name: String(p.Name || ''),
      cmdline: normCmdline(p.CommandLine || ''),
    }));
  let wsRaw = null; // 懒加载：任务 ID → 原样工作区（整表缓存，不在每次查询时重读）
  // 先扫一遍命令行里出现的会话 id，一次批量问祖先链：CLI 驱动下每个 id 一次
  // sqlite3 进程，串行查会在多子代理并行时拖慢整轮扫描。只收 zcode-cli 会话
  // 进程的后代，浏览器/编辑器等无关进程命令行里的 sess_ 字样不进库
  const cliPids = new Set(procs.filter((p) => /^zcode-cli(\.exe)?$/i.test(p.name)).map((p) => p.pid));
  const sessIds = new Set();
  if (cliPids.size) {
    const ppidByPid = new Map(procs.map((p) => [p.pid, p.ppid]));
    const underCli = (pid) => {
      for (let i = 0, cur = pid; i < 8; i++) {
        if (cliPids.has(cur)) return true;
        cur = ppidByPid.get(cur) || 0;
        if (!cur) return false;
      }
      return false;
    };
    for (const p of procs) {
      if (!underCli(p.pid)) continue;
      const m = p.cmdline && p.cmdline.match(/(?:sess|session)_[A-Za-z0-9._-]+/);
      if (m) sessIds.add(m[0]);
      if (sessIds.size >= 300) break;
    }
  }
  const ancestorMap = sessIds.size ? await listSessionAncestors(dataRoot, [...sessIds]) : {};
  const normWs = (v) => {
    const base = normWinPath(v);
    try {
      const real = realpathSync.native(v);
      if (real) return normWinPath(real);
    } catch { /* 目录不存在或平台不支持 */ }
    return base;
  };
  const lookupTaskWs = async (taskId) => {
    if (wsRaw === null) wsRaw = await listTaskWorkspaceMap(dataRoot);
    if (wsRaw[taskId]) return normWs(wsRaw[taskId]);
    // 直接查不到（子代理会话、已删根会话）：沿父链逐级上溯，取第一个有工作区的
    for (const node of ancestorMap[taskId] || []) {
      if (wsRaw[node]) return normWs(wsRaw[node]);
    }
    return undefined;
  };
  return classifyIdleBusyWindows(procs, paths, lookupTaskWs);
}

// Windows 路径归一：大小写、分隔符、尾斜杠、\\?\ 长路径前缀。junction/映射盘
// 这类别名靠 realpath 兜一层（目录不存在时忽略）
export function normWinPath(p) {
  let s = normCmdline(p).replace(/\/+$/, '').toLowerCase();
  if (s.startsWith('//?/')) s = s.slice(4);
  return s;
}

// Windows 判定逻辑（与进程表获取解耦，可直接喂真实 CIM 数据测试）。
// 这里只有进程结构可用：拿不到其他进程的工作目录，worker 自己的 CPU 时间也无法
// 归属到具体项目，所以不做 CPU 采样（做了只能全量判忙）。worker 正在处理回合但
// 没有子进程时与空闲无法区分，这一层依靠调用方的官方活跃会话判定兜底。
export async function classifyIdleBusyWindows(procs, paths, lookupTaskWs) {
  const clis = procs.filter((p) => /^zcode-cli(\.exe)?$/i.test(p.name));
  if (!clis.length) return SCAN_OFF; // 定位不到会话进程：可能名称对不上，不猜
  const reqByNorm = new Map();
  for (const p of paths) {
    reqByNorm.set(normWinPath(p), p);
    try {
      const real = realpathSync.native(p);
      if (real) reqByNorm.set(normWinPath(real), p);
    } catch { /* 目录不存在或平台不支持 */ }
  }
  let unattributed = false;
  const busy = new Set();
  const markByTask = async (taskId) => {
    const normWs = await lookupTaskWs(taskId);
    // 归属明确但不在本轮请求的项目里（Windows 会扫全机所有会话进程）：与本轮
    // 判定无关，不能据此把其他项目全部判忙
    if (!normWs) { unattributed = true; return; }
    const req = reqByNorm.get(normWs);
    if (req) busy.add(req);
  };
  // worker 子树里的用户命令（嵌套子代理也是 zcode-cli，按同一规则递归）；
  // null = 读不到命令行，按归属不明处理
  const collectWorkerCommands = (worker, out, depth = 0) => {
    if (depth > 4) { out.push(null); return; }
    for (const g of procs) {
      if (g.ppid !== worker.pid) continue;
      // 先按名字认 worker：命令行可能为空，也可能是带安装路径（含 Programs/ZCode）的完整路径
      if (/^zcode-cli(\.exe)?$/i.test(String(g.name || '').trim()) || isAgentWorkerCmdline(g.cmdline)) {
        collectWorkerCommands(g, out, depth + 1);
        continue;
      }
      if (!g.cmdline) { out.push(null); continue; }
      if (isInfraCmdline(g.cmdline)) continue;
      out.push(g.cmdline);
    }
  };
  for (const cli of clis) {
    for (const child of procs) {
      if (child.ppid !== cli.pid) continue;
      // 会话自己的 zcode-cli worker：子树里没有在跑的用户命令时不算用户命令；
      // 有的话按命令里的会话 id 归属（worker 自己的命令行通常只剩进程名）
      if (/^zcode-cli(\.exe)?$/i.test(String(child.name || '').trim()) || isAgentWorkerCmdline(child.cmdline)) {
        const active = [];
        collectWorkerCommands(child, active);
        for (const cmd of active) {
          if (cmd === null) { unattributed = true; continue; }
          const s = cmd.match(/(?:sess|session)_[A-Za-z0-9._-]+/);
          if (s) await markByTask(s[0]);
          else unattributed = true;
        }
        continue;
      }
      if (isInfraCmdline(child.cmdline || '')) continue;
      if (!child.cmdline) { unattributed = true; continue; }
      // 会话 id 有 sess_ 与 session_ 两种前缀（新版应用为 session_）；字符集与
      // 路由校验的 id 白名单一致（含 . 和 _）——字符类偏窄会在这些字符处截断成
      // 前缀，撞上别的真实 task_id 会把错误项目判忙。匹配不到会走 unattributed
      // 全量判忙——新形式命令挂着时空闲回收会整体停摆
      const sess = child.cmdline.match(/(?:sess|session)_[A-Za-z0-9._-]+/);
      if (sess) await markByTask(sess[0]);
      else unattributed = true; // 用户进程但无会话线索：归属不到具体项目
    }
  }
  if (unattributed) return { ok: true, scan: true, busy: paths }; // 有归属不明的活动进程：全部判忙
  return { ok: true, scan: true, busy: [...busy] };
}

// styles 部分更新的清洗（POST /config 与同步下载共用）：只收已知键；
// null 恢复默认；px 类 0–96 取整，行距 0.8–4 保留两位小数，宽度按单位限幅，字体栈经 sanitizeFontStack
function applyStylesPartial(base, partial) {
  const out = (base && typeof base === 'object') ? base : {};
  if (!partial || typeof partial !== 'object') return out;
  // 旧客户端/旧同步文档仍发 rowGap：折算到拆开后的两项
  if ('rowGap' in partial && !('thinkingRowGap' in partial) && !('answerRowGap' in partial)) {
    partial = { ...partial, thinkingRowGap: partial.rowGap, answerRowGap: partial.rowGap };
  }
  for (const key of ['thinkingRowGap', 'answerRowGap', 'listSpacing', 'listItemSpacing', 'quoteCodeSpacing', 'tableSpacing', 'tableCellPaddingV', 'tableCellPaddingH', 'sidebarProjectSpacing', 'sidebarTaskSpacing']) {
    if (key in partial) {
      const v = partial[key];
      if (v === null) out[key] = null;
      else if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 96) out[key] = Math.round(v);
    }
  }
  for (const key of ['lineHeight', 'thinkingLineHeight', 'codeLineHeight', 'userLineHeight']) {
    if (key in partial) {
      const v = partial[key];
      if (v === null) out[key] = null;
      else if (typeof v === 'number' && Number.isFinite(v) && v >= 0.8 && v <= 4) out[key] = Math.round(v * 100) / 100;
    }
  }
  if ('contentWidth' in partial) {
    const v = partial.contentWidth;
    const ok = v && (v.unit === 'px' || v.unit === '%') && typeof v.value === 'number' && Number.isFinite(v.value)
      && v.value >= (v.unit === 'px' ? 320 : 20) && v.value <= (v.unit === 'px' ? 3840 : 100);
    if (v === null) out.contentWidth = null;
    else if (ok) out.contentWidth = { value: v.unit === 'px' ? Math.round(v.value) : Math.round(v.value * 10) / 10, unit: v.unit };
  }
  for (const key of ['uiFont', 'userFont', 'assistantFont']) {
    if (!(key in partial)) continue;
    const s = sanitizeFontStack(partial[key]);
    if (s !== undefined) out[key] = s;
  }
  return out;
}

// 字体栈清洗：去控制字符、限 200 字符；拒绝能破坏 CSS 声明的字符（{};<>\）
// 与引号不配对的值（返回 undefined = 忽略该次更新）。空串/null = 恢复默认（null）
function sanitizeFontStack(v) {
  if (v === null || v === '') return null;
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200);
  if (!s) return null;
  if (/[{};<>\\]/.test(s)) return undefined;
  if (((s.match(/"/g) || []).length) % 2 !== 0 || ((s.match(/'/g) || []).length) % 2 !== 0) return undefined;
  return s;
}

// 视觉代理“跟随供应商”下拉取数：与智能起名共用同一套供应商列表和过滤规则
//（见 listTitleGenProviders），只回 id/名称/别名，不含密钥。
// 导出以便测试脚本直接驱动。
export function listVisionProviders() {
  return listTitleGenProviders().map((p) => ({ id: p.id, name: p.name, aliases: p.aliases || [] }));
}

// —— 智能起名：供应商取数、模型调用与标题清洗 ——

// 内置默认提示词（用户可在设置弹窗覆盖），按界面语言取对应语言版本。
// 英文/韩文/俄文按词数限制，中文和日文按字数/词数习惯收紧，保证会话列表里放得下
const TITLE_GEN_DEFAULT_PROMPTS = {
  zh: [
    '为下面的会话生成一个简短的标题。',
    '要求：',
    '- 使用用户消息的主要语言（中文消息用中文标题）',
    '- 概括用户要做的主要事情或主题，不要给出答案或结果',
    '- 一般3~15个词，在会话列表里能一眼认出',
    '- 保留重要的专有名词（文件名、产品名、技术名词等，如有）',
    '- 不要用`用户请求`、`新任务`、`提问`这类泛泛的标题',
    '- 不要直接复述或截取用户消息原文当标题',
    '- 只输出标题本身：不要解释、不要引号、不要末尾标点、不要markdown',
  ].join('\n'),
  en: [
    'Generate a short title for the session below.',
    'Requirements:',
    "- Use the primary language of the user's message (an English message gets an English title)",
    '- Summarize the user\'s main task or topic; do not give the answer or result',
    '- Usually 3-8 words, easy to recognize in a session list',
    '- Keep important proper nouns (file names, product names, technical terms, if any)',
    '- Avoid generic titles such as `User Request`, `New Task`, or `Question`',
    '- Do not copy or truncate the user\'s message as the title',
    '- Output only the title itself: no explanation, no quotes, no trailing punctuation, no markdown',
  ].join('\n'),
  ja: [
    '以下のセッションに短いタイトルを付けてください。',
    '要件：',
    '- ユーザーのメッセージで使われている主な言語に合わせる（日本語のメッセージなら日本語のタイトル）',
    '- ユーザーが行おうとしている主な作業やテーマを要約する（回答や結果は書かない）',
    '- 通常10〜20文字程度で、セッション一覧でひと目で分かる長さにする',
    '- 重要な固有名詞（ファイル名、製品名、技術用語などがあれば）は残す',
    '- `ユーザーの依頼`、`新しいタスク`、`質問`のような曖昧なタイトルは使わない',
    '- ユーザーのメッセージをそのまま繰り返したり、一部を切り取ったりしない',
    '- タイトルだけを出力する：説明、引用符、末尾の句読点、Markdown は付けない',
  ].join('\n'),
  ko: [
    '아래 세션에 짧은 제목을 붙여 주세요.',
    '요구 사항:',
    '- 사용자 메시지의 주된 언어를 사용하세요(한국어 메시지면 한국어 제목).',
    '- 사용자가 하려는 주요 작업이나 주제를 요약하고, 답이나 결과는 쓰지 마세요.',
    '- 보통 3~8단어로, 세션 목록에서 한눈에 알아볼 수 있는 길이로 하세요.',
    '- 중요한 고유명사(파일명, 제품명, 기술 용어 등)는 유지하세요.',
    '- `사용자 요청`, `새 작업`, `질문` 같은 두루뭉술한 제목은 쓰지 마세요.',
    '- 사용자 메시지를 그대로 반복하거나 잘라서 제목으로 쓰지 마세요.',
    '- 제목만 출력하세요. 설명, 따옴표, 끝 문장부호, 마크다운은 붙이지 마세요.',
  ].join('\n'),
  ru: [
    'Придумайте короткое название для сессии ниже.',
    'Требования:',
    '- Используйте основной язык сообщения пользователя (для сообщения на русском — название на русском).',
    '- Кратко передайте основную задачу или тему пользователя; не приводите ответ или результат.',
    '- Обычно 3–8 слов, чтобы название легко узнавалось в списке сессий.',
    '- Сохраняйте важные имена собственные (имена файлов, названия продуктов, технические термины), если они есть.',
    '- Избегайте общих названий вроде «Запрос пользователя», «Новая задача» или «Вопрос».',
    '- Не копируйте и не обрезайте сообщение пользователя как название.',
    '- Выводите только само название: без пояснений, кавычек, завершающей пунктуации и Markdown.',
  ].join('\n'),
};

// 界面语言：桌面设置（v2/setting.json 的 localePreference）为官方五种语言时直接采用；
// system 或未设置时优先用官方已解析的 locale，再按系统环境语言判断，未识别的回退英文
const titleGenLocaleKey = (v) => {
  const s = String(v || '').trim().toLowerCase();
  return s.startsWith('zh') ? 'zh'
    : s.startsWith('ja') ? 'ja'
    : s.startsWith('ko') ? 'ko'
    : s.startsWith('ru') ? 'ru'
    : s.startsWith('en') ? 'en' : '';
};
// 3.18.2 起真正的五种语言写在 uiLocale*；旧字段 locale/localePreference 只保留
// zh-CN / en-US 兼容值（ja/ko/ru 会写成 en-US），必须优先读新字段
export function titleGenLocaleFromSettings(s) {
  const byUiPref = titleGenLocaleKey(s && s.uiLocalePreference);
  if (byUiPref) return byUiPref;
  const byUi = titleGenLocaleKey(s && s.uiLocale);
  if (byUi) return byUi;
  const byPref = titleGenLocaleKey(s && s.localePreference);
  if (byPref) return byPref;
  const byResolved = titleGenLocaleKey(s && s.locale);
  if (byResolved) return byResolved;
  return '';
}
function titleGenLocale() {
  const s = readJsonFile(join(resolveDataRootDir(), 'v2', 'setting.json')); // 官方 v2 配置跟数据根迁移（同 startHelper 的 settingsFile）
  return titleGenLocaleFromSettings(s)
    || titleGenLocaleKey(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG)
    || 'en';
}

function titleGenDefaultPrompt(locale) {
  return TITLE_GEN_DEFAULT_PROMPTS[locale || titleGenLocale()] || TITLE_GEN_DEFAULT_PROMPTS.en;
}

// 没有保存过提示词时才用当前语言的默认值；已保存的值（包括旧语言的内置默认）保持不变。
// 用户想换成当前语言的默认值，在设置页点“使用默认提示词”重新取。
function titleGenPromptFor(value, locale) {
  const text = String(value || '');
  return text.trim() ? text : titleGenDefaultPrompt(locale);
}

const TITLE_GEN_MAX_TEXT = 1200;  // 用户消息送入模型的长度上限（与官方起名一致）
const TITLE_GEN_MAX_TITLE = 64;   // 生成标题的长度上限（按字符计）
const TITLE_GEN_TIMEOUT_MS = 60000; // 单次模型调用超时（与官方起名一致；推理模型思考占时较长）

// 内置套餐显示名：与 ZCode 界面的叫法一致——条目原始名区分度差
//（coding-plan 与 start-plan 都叫 "Coding Plan"），界面里按套餐类型显示。
// coding-plan 的个人/团队是动态的：从桌面设置（v2/setting.json 的
// providerFamilyConnectionSelections）读当前登录的连接方式（kind 含
// individual → 个人、team → 团队），读不到时退回“个人/团队”
function codingPlanKindByFamily() {
  const s = readJsonFile(join(resolveDataRootDir(), 'v2', 'setting.json')); // 官方 v2 配置跟数据根迁移
  const sel = (s && s.providerFamilyConnectionSelections && typeof s.providerFamilyConnectionSelections === 'object')
    ? s.providerFamilyConnectionSelections : {};
  const out = {};
  for (const [family, v] of Object.entries(sel)) {
    const kind = String(v?.kind || '');
    if (/individual/i.test(kind)) out[family] = '个人';
    else if (/team/i.test(kind)) out[family] = '团队';
  }
  return out;
}

function titleGenProviderDisplayName(id, name, planKinds = {}) {
  const m = /^builtin:(zai|bigmodel)-coding-plan$/.exec(id);
  if (m) {
    const fam = m[1] === 'zai' ? 'Z.ai' : 'BigModel';
    return `${fam}（${planKinds[m[1]] || '个人/团队'}）`;
  }
  if (/^builtin:(zai|bigmodel)-start-plan$/.test(id)) return 'Start Plan';
  return (name && String(name).trim()) || id;
}

// headroom 压缩路由（/hr-join）注册表：供应商接入后 baseUrl 统一指向 127.0.0.1:8787，
// 地址不再带协议线索，真实格式（anthropic/openai）记录在 ~/.zcode/headroom.json 的
// providers 里；按供应商 id 查，查不到返回空串。同一查表逻辑在 zcode-plugins 的
// vision-lib.mjs（headroomFormatOf）与 hr-join 接入规则各有一份，改 providers
// 结构时三处同改
function headroomFormatOf(headroomProviders, providerId) {
  const hit = (headroomProviders || []).find((p) => p && p.id === providerId);
  const f = String(hit?.format || '').toLowerCase();
  return f === 'anthropic' || f === 'openai' ? f : '';
}

// 供应商“当前生效”的连接字段：provider_config.json 的规则优先，规则里没有的字段
// 才回退到 v2/config.json 的 provider 表（旧格式，ZCode 只把它一次性导入规则，
// 运行时不再读它）。以前两处各写一份且顺序相反（config.json 优先），两份不一致时
// 就会拿到旧地址或旧密钥。rule 是 providerRules 里的一条，legacy 是 config.json
// 的 provider.<id>，任一可为空
export function providerConnectionFields(rule, legacy) {
  const r = (rule && typeof rule === 'object') ? rule : {};
  const c = (r.config && typeof r.config === 'object') ? r.config : {};
  const p = (legacy && typeof legacy === 'object') ? legacy : {};
  const pick = (a, b) => ((typeof a === 'string' && a.trim()) ? a : b);
  return {
    name: pick(r.providerName, p.name),
    kind: pick(c.api?.type, p.kind),
    baseUrl: pick(c.api?.baseUrl, p.options?.baseURL),
    apiKey: pick(c.access?.apiKey, p.options?.apiKey),
  };
}

// 供应商条目（智能起名与视觉代理共用），列表范围与 ZCode 界面的供应商列表
// 保持一致：
// - 内置套餐（builtin:*）：有地址、密钥才列出（无密钥的 helper 无法在会话外
//   调用，如未配 key 的 API Key 型条目）；
// - 自定义供应商：以 provider_config.json 的 providerOrder 为准（ZCode 界面的
//   自定义列表就来自它），provider 表里不在其中的残留条目（已弃用的中转等）
//   不列出；
// - 协议：api.type / kind 缺失时按地址推断（含 anthropic → anthropic，含
//   openai 或以 /v\d 结尾 → openai）；地址推不出（典型：指向 headroom 压缩路由
//   127.0.0.1:8787）时查上面的注册表，仍没有才放弃该条目。
// 两张来源表同 id 合并（模型并集、原始名收进别名）。models 为该供应商的
// 可选模型（下拉用，可为空）。导出以便测试
export function listTitleGenProviders() {
  const out = [];
  const byId = new Map();
  const planKinds = codingPlanKindByFamily();
  // 注册表读一次，供下方各条目的协议判定兜底复用（文件不存在时为空数组）
  const headroomProviders = (readJsonFile(defaultHeadroomFile()) || {}).providers || [];
  // modelReasoning: 每个模型的思考档位（来自 config.json 的 models.<id>.reasoning）。
  // 结构 { variants: ['low','high','max'], defaultVariant: 'max' }；模型没配
  // reasoning 表示不支持思考（如 GLM-5.2），不进这张表
  const add = (id, { name, aliases = [], kind, baseUrl, apiKey, models = [], modelReasoning = {} }) => {
    baseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    apiKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!id || !baseUrl || !apiKey) return;
    let format = /anthropic/i.test(String(kind)) ? 'anthropic' : /openai/i.test(String(kind)) ? 'openai' : '';
    if (!format) format = /anthropic/i.test(baseUrl) ? 'anthropic'
      : (/openai/i.test(baseUrl) || /\/v\d+$/.test(baseUrl)) ? 'openai' : '';
    if (!format) format = headroomFormatOf(headroomProviders, id);
    if (!format) return;
    models = models.filter(Boolean);
    const known = byId.get(id);
    if (known) {
      known.models = [...new Set([...known.models, ...models])];
      known.modelReasoning = { ...known.modelReasoning, ...modelReasoning };
      for (const a of aliases) if (a && !known.aliases.includes(a)) known.aliases.push(a);
      return;
    }
    const shown = titleGenProviderDisplayName(id, name, planKinds);
    const entry = {
      id, name: shown, aliases: [...new Set(aliases.filter((a) => a && a !== shown))],
      format, baseUrl, apiKey, models: [...new Set(models)], modelReasoning,
    };
    byId.set(id, entry);
    out.push(entry);
  };

  const v2 = readJsonFile(join(resolveDataRootDir(), 'v2', 'config.json')); // 官方 v2 配置跟数据根迁移
  const providers = (v2 && typeof v2.provider === 'object' && v2.provider) || {};
  const rulesDoc = readJsonFile(join(resolveDataRootDir(), 'v2', 'provider_config.json'));
  const rules = (rulesDoc && rulesDoc.config?.providerConfigRules?.providerRules) || [];
  const ruleById = new Map(rules.filter((r) => r && typeof r.providerId === 'string').map((r) => [r.providerId, r]));
  // 模型档位的第三处来源（「智能配置」）：ZCode 内置的模型推荐规则，
  // v2/runtime/provider/<平台>/<版本>/endpoint-*/zcode-builtin.json 的
  // config.modelConfigRules.modelRules[]，每条是 { modelMatch: 正则, config:
  // { optionSpecs: { reasoningLevel: { values } } } }。规则按数组顺序「最后一个
  // 匹配的胜出」（首条是 .* 兜底、越往后越具体），实测与 ZCode 界面显示的
  // 档位一致。用户自带供应商（MiMo / DeepSeek 等）的档位只有这里有
  const loadBuiltinModelRules = () => {
    try {
      // 目录形状：runtime/provider/<平台>/<版本>/endpoint-*/zcode-builtin.json
      const root = join(resolveDataRootDir(), 'v2', 'runtime', 'provider');
      if (!existsSync(root)) return [];
      let platforms;
      try { platforms = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
      // 版本号按数值比大小（字典序会把 3.9 排在 3.18 之后），取最新的一份
      const cmpVer = (a, b) => {
        const pa = a.split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
        const pb = b.split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          const d = (pa[i] || 0) - (pb[i] || 0);
          if (d) return d;
        }
        return 0;
      };
      for (const plat of platforms) {
        const platDir = join(root, plat);
        let versions;
        try { versions = readdirSync(platDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
        versions.sort(cmpVer).reverse();
        for (const ver of versions) {
          const verDir = join(platDir, ver);
          let endpoints;
          try { endpoints = readdirSync(verDir); } catch { continue; }
          for (const ep of endpoints) {
            const f = join(verDir, ep, 'zcode-builtin.json');
            if (!existsSync(f)) continue;
            const doc = readJsonFile(f);
            const rules = doc?.config?.modelConfigRules?.modelRules;
            if (Array.isArray(rules) && rules.length) return rules;
          }
        }
      }
    } catch { /* 读不到就退回其它来源 */ }
    return [];
  };
  const builtinModelRules = loadBuiltinModelRules();
  // 按「最后一个匹配胜出」求某模型名的档位；没有匹配或没有档位定义返回 null
  const builtinVariantsOf = (model) => {
    if (!model || !builtinModelRules.length) return null;
    let hit = null;
    for (const r of builtinModelRules) {
      const m = r && typeof r.modelMatch === 'string' ? r.modelMatch : '';
      if (!m) continue;
      let re;
      try { re = new RegExp(m); } catch { continue; }
      if (re.test(model)) hit = r;
    }
    const vals = hit?.config?.optionSpecs?.reasoningLevel?.values;
    if (!Array.isArray(vals) || !vals.length) return null;
    const variants = [...new Set(vals.filter((v) => typeof v === 'string' && v).map((v) => (v === 'disabled' ? 'off' : v)))];
    return variants.length ? { variants, defaultVariant: variants[0] } : null;
  };
  // 模型档位的第二处来源：provider_config.json 的
  // config.modelConfigRules.providerModelRules[]，形状是
  // { providerId, modelId, config: { optionSpecs: { reasoningLevel: { values: [...] } } } }。
  // 内置供应商（如 Meta Muse）的档位只记在这里，config.json 的 models 里没有
  const modelRuleVariants = new Map(); // key: providerId + '\u0000' + modelId → { variants, defaultVariant }
  {
    const mcr = rulesDoc && rulesDoc.config?.modelConfigRules;
    const pmr = Array.isArray(mcr?.providerModelRules) ? mcr.providerModelRules : [];
    for (const r of pmr) {
      if (!r || typeof r.providerId !== 'string' || typeof r.modelId !== 'string') continue;
      const rl = r.config?.optionSpecs?.reasoningLevel;
      const vals = Array.isArray(rl?.values) ? rl.values.filter((v) => typeof v === 'string' && v) : [];
      if (!vals.length) continue;
      const variants = [...new Set(vals.map((v) => (v === 'disabled' ? 'off' : v)))];
      const dflt = rl.default === 'disabled' ? 'off' : (typeof rl.default === 'string' ? rl.default : '');
      modelRuleVariants.set(r.providerId + '\u0000' + r.modelId,
        { variants, defaultVariant: variants.includes(dflt) ? dflt : variants[0] });
    }
  }
  // 思考档位归一：variants 转字符串数组，'disabled' 统一成 'off'（ZCode 界面
  // 对 MiMo 这类只会开/关的模型用 disabled，我们的档位值用 off）
  const reasoningOf = (modelCfg) => {
    const r = modelCfg && typeof modelCfg === 'object' ? modelCfg.reasoning : null;
    if (!r || typeof r !== 'object' || r.enabled === false) return null;
    const raw = Array.isArray(r.variants) ? r.variants : [];
    if (!raw.length) return null;
    const variants = [...new Set(raw.map((v) => (v === 'disabled' ? 'off' : String(v))))];
    const dflt = r.defaultVariant === 'disabled' ? 'off' : (r.defaultVariant ? String(r.defaultVariant) : '');
    return { variants, defaultVariant: variants.includes(dflt) ? dflt : variants[0] };
  };
  // 同一 id 在两张表的字段并起来：地址/密钥/协议/名称以规则为准，规则没有才用
  // provider 表（见 providerConnectionFields）；模型与档位两张表取并集
  const addMerged = (id) => {
    const p = providers[id];
    if (p !== undefined && (p === null || typeof p !== 'object')) return;
    const r = ruleById.get(id) || {};
    const c = r.config || {};
    const modelCfg = (p && p.models) || {};
    const modelReasoning = {};
    for (const [mid, mc] of Object.entries(modelCfg)) {
      const rr = reasoningOf(mc);
      if (rr) modelReasoning[mid] = rr;
    }
    // 再用 modelConfigRules 补：这些模型可能根本不在 config.json 的 models 表里
    // （Meta Muse 就是这样），所以按键前缀扫一遍
    const prefix = id + '\u0000';
    for (const [key, rr2] of modelRuleVariants) {
      if (!key.startsWith(prefix)) continue;
      const mid = key.slice(prefix.length);
      if (!modelReasoning[mid]) modelReasoning[mid] = rr2;
    }
    // 最后用「智能配置」的内置规则兜底：按模型 ID 正则匹配，覆盖前两处都没有的
    // 供应商（MiMo / DeepSeek 这类用户自带模型）
    const allModels = [...new Set([...Object.keys(modelCfg), ...(c.modelOrder || []), ...(c.personalModelIds || [])])];
    for (const mid of allModels) {
      if (modelReasoning[mid]) continue;
      const rr3 = builtinVariantsOf(mid);
      if (rr3) modelReasoning[mid] = rr3;
    }
    const conn = providerConnectionFields(ruleById.get(id), p);
    add(id, {
      name: conn.name,
      aliases: [r.providerName, p && p.name],
      kind: conn.kind,
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      models: [...Object.keys(modelCfg), ...(c.modelOrder || []), ...(c.personalModelIds || [])],
      modelReasoning,
    });
  };

  // 内置套餐在前（BigModel（个人/团队）→ Start Plan 的顺序）
  for (const id of Object.keys(providers)) {
    if (id.startsWith('builtin:')) addMerged(id);
  }
  // 自定义供应商按界面顺序（providerOrder）
  const order = (rulesDoc && Array.isArray(rulesDoc.config?.providerOrder) ? rulesDoc.config.providerOrder : [])
    .filter((id) => typeof id === 'string');
  for (const id of order) addMerged(id);
  return out;
}

// 文本调用的可调项：提示词增强要更长的输出和更长的等待，其余调用用起名的默认值。
// noun 是报错里对输出内容的叫法；errs 是三种失败的错误码（英文等语言的文案按
// 错误码取）
const TEXT_CALL_DEFAULTS = {
  maxTokens: 2048,
  timeoutMs: TITLE_GEN_TIMEOUT_MS,
  noun: '标题',
  errs: { timeout: 'title-gen-timeout', thinking: 'title-gen-thinking', empty: 'title-gen-empty' },
};

// Anthropic Messages 文本调用（无系统提示词，单条用户消息）。max_tokens 给足
// 2048：glm 系列等推理模型先输出 thinking 块再出正文，给小了会全部耗在
// 思考上（stop_reason=max_tokens 且没有任何 text 块），起名调用不在意这点额度
async function callAnthropicText(baseUrl, apiKey, model, content, thinking = 'off', { maxTokens, timeoutMs, noun, errs } = TEXT_CALL_DEFAULTS) {
  const url = baseUrl.replace(/\/+$/, '') + '/v1/messages';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const post = (reqBody) => fetch(url, {
    method: 'POST', signal: ctrl.signal,
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(reqBody),
  });
  try {
    const reqBody = { model, max_tokens: maxTokens, messages: [{ role: 'user', content }] };
    // 思考档位按所选模型的能力下发（预算随档位变；关时显式发关闭）
    applyThinking(reqBody, 'anthropic', baseUrl, thinking);
    let resp = await post(reqBody);
    // 个别网关不认思考参数会回 400：去掉它重试一次（同划词翻译）
    if (resp.status === 400 && reqBody.thinking !== undefined) {
      delete reqBody.thinking;
      resp = await post(reqBody);
    }
    const body = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status} [model=${model}]: ${body.slice(0, 300)}`);
    const doc = JSON.parse(body);
    const text = Array.isArray(doc.content)
      ? doc.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('') : '';
    if (!text) {
      const e = new Error(doc.stop_reason === 'max_tokens'
        ? `模型的思考用完了输出上限，仍未给出${noun}` : '响应中没有文本内容');
      e.code = doc.stop_reason === 'max_tokens' ? errs.thinking : errs.empty;
      throw e;
    }
    return text;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const e = new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      e.code = errs.timeout;
      throw e;
    }
    throw err;
  } finally { clearTimeout(timer); }
}

// OpenAI Chat Completions 文本调用；baseURL 已含 /v1 时不重复拼
async function callOpenAiText(baseUrl, apiKey, model, content, thinking = 'off', { maxTokens, timeoutMs, errs } = TEXT_CALL_DEFAULTS) {
  const base = baseUrl.replace(/\/+$/, '');
  const url = /\/v\d+$/.test(base) ? base + '/chat/completions' : base + '/v1/chat/completions';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify((() => {
        const b = { model, max_tokens: maxTokens, messages: [{ role: 'user', content }] };
        // openai 兼容端点：reasoning_effort；智谱只认 thinking.type 开/关
        applyThinking(b, 'openai', baseUrl, thinking);
        return b;
      })()),
    });
    const body = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status} [model=${model}]: ${body.slice(0, 300)}`);
    const doc = JSON.parse(body);
    const text = doc.choices?.[0]?.message?.content || '';
    if (typeof text !== 'string' || !text.trim()) {
      const e = new Error('响应中没有文本内容');
      e.code = errs.empty;
      throw e;
    }
    return text;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const e = new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      e.code = errs.timeout;
      throw e;
    }
    throw err;
  } finally { clearTimeout(timer); }
}

// 生成标题的双写收尾，顺序不能反：先写 CLI 会话库（title_source=custom，权威层
// ——官方自动起名看到 custom 会放弃，桌面同步器会把 custom 标题带着 overridden=1
// 送回任务索引），再写任务索引（展示层，立即上屏）。只写任务索引时，官方运行时
// 排队的自动标题会在几秒后把它覆盖（实测）。CLI 库不可写（旧版无 title_source
// 列 / 无该会话行）不阻断：退回单写任务索引的旧行为；任务索引随后失败也不回滚
// CLI——同步器会补。写库撞上宿主写入时稍候重试（起名不急这几秒）。
// force = 手动“自动重命名”：已重命名的会话也照写（用户显式改名）。
// 返回 { written, store, error }：store '' 成功 | skipped 原因 | 'error…'；
// error 非空 = 任务索引最终没写成（err 带 code，由调用方转 500）。
// CLI 库写成功才登记回查记录（reconcileCustomTitles 只认这些记录校正），
// 登记只是回查簿记，失败不影响改名结果。导出以便测试
export async function writeGeneratedTitle(dataRoot, configFile, sessId, title, { force = false } = {}) {
  let written = false;
  let store = ''; // CLI 会话库写入结果：'' 成功 | skipped 原因 | 'error…'
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await setCustomSessionTitle(dataRoot, sessId, title);
      store = r.written ? '' : (r.skipped || 'skipped');
      break;
    } catch (err) {
      if (err.code === 'index-busy' && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      store = 'error: ' + (err?.message || err);
      titleGenLog(dataRoot, `cli-store-error sess=${sessId.slice(0, 13)} err=${err?.message || err}`);
      break;
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await setTaskTitleIfNotOverridden(dataRoot, sessId, title, { force });
      written = r.written;
      break;
    } catch (err) {
      if (err.code === 'index-busy' && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      titleGenLog(dataRoot, `index-error sess=${sessId.slice(0, 13)} err=${err?.message || err}`);
      return { written, store, error: err };
    }
  }
  if (store === '') {
    // 跨进程锁内同步读改写，防止与别的写入方互相覆盖整份配置
    await withConfigLock(configFile, () => {
      try {
        const c = loadConfig(configFile);
        c.titleGen.customWritten = { ...(c.titleGen.customWritten || {}), [sessId]: { title, at: Date.now() } };
        if (!saveConfig(configFile, c)) throw new Error('zcodepro.json 损坏，写入被拒');
      } catch (err) {
        titleGenLog(dataRoot, `customWritten-save-error sess=${sessId.slice(0, 13)} err=${err?.message || err}`);
      }
    });
  }
  return { written, store };
}

// 起名提示词里的固定上下文（日期行、用户消息标签）也跟随界面语言，
// 避免非中文用户看到中文包装文本
const TITLE_GEN_PROMPT_LABELS = {
  zh: { date: (d, m) => `当前日期（Asia/Shanghai）：${d}（MMDD 即 ${m}）`, user: '会话的用户消息：' },
  en: { date: (d, m) => `Current date (Asia/Shanghai): ${d} (MMDD = ${m})`, user: "The session's user messages:" },
  ja: { date: (d, m) => `現在の日付（Asia/Shanghai）：${d}（MMDD は ${m}）`, user: 'セッションのユーザーメッセージ：' },
  ko: { date: (d, m) => `현재 날짜(Asia/Shanghai): ${d} (MMDD = ${m})`, user: '세션의 사용자 메시지:' },
  ru: { date: (d, m) => `Текущая дата (Asia/Shanghai): ${d} (MMDD = ${m})`, user: 'Сообщения пользователя в сессии:' },
};

// 生成标题。provider 三种取值：
// - 'session'：跟随当前会话——从任务索引解析该会话正在用的供应商与模型
//   （model 已填时用填写的），供应商需在可直连列表内；
// - ''：不跟随，用配置里的 baseUrl/apiKey/format 直连；
// - 供应商 id：按列表解析直连；id 已被删时退回保存时留下的地址/密钥副本。
// 输出统一清洗为单行短标题。导出以便测试
export async function generateTitleWith(cfg, rawText, dataRoot = '', sessId = '', locale = '') {
  const text = String(rawText || '').trim().replace(/\s+/g, ' ').slice(0, TITLE_GEN_MAX_TEXT);
  const loc = titleGenLocaleKey(locale) || titleGenLocale();
  const prompt = titleGenPromptFor(cfg.prompt, loc);
  // 注入当前日期（上海时区）：起名模型是无状态的，自定义提示词里要求
  // “MMDD 取对话创建日期”时它无从得知，只能留字面量 MMDD
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const labels = TITLE_GEN_PROMPT_LABELS[loc] || TITLE_GEN_PROMPT_LABELS.en;
  const ymd = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
  const md = `${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const dateLine = labels.date(ymd, md);
  const userContent = `${prompt}\n\n${dateLine}\n\n${labels.user}\n${text}`;
  const providerId = (cfg.provider || '').trim();
  const model = (cfg.model || '').trim();
  const conn = await resolveTitleGenConnection(cfg, providerId, model, dataRoot, sessId);
  // 思考档位：配置里存的档位先按该模型实际支持的范围规整，再下发
  const thinkLevel = resolveThinkingForChannel({ provider: providerId, model, thinking: cfg.thinking });
  const raw = conn.format === 'anthropic'
    ? await callAnthropicText(conn.baseUrl, conn.apiKey, conn.model, userContent, thinkLevel)
    : await callOpenAiText(conn.baseUrl, conn.apiKey, conn.model, userContent, thinkLevel);
  const title = cleanGeneratedTitle(raw);
  if (!title) {
    const e = new Error('模型未返回可用标题');
    e.code = 'title-gen-no-title';
    throw e;
  }
  return title;
}

// 供应商 id 的匹配归一化（导出以便测试）：会话索引里登录账号供应商带 account:
// 前缀（如 account:bigmodel-individual-coding-plan），供应商列表里同名条目带
// builtin: 前缀（builtin:bigmodel-coding-plan），个人/团队是同一端点——剥前缀、
// 抹掉 individual/team 差异后按同一家匹配
export function normalizeProviderIdForMatch(id) {
  return String(id || '')
    .replace(/^(account|builtin):/, '')
    .replace(/-(individual|team)-/, '-');
}

// —— 登录账号供应商（Coding Plan）直连凭据的换取 ——
// Coding Plan 的直连密钥不是静态保存的，官方桌面/CLI 用 OAuth access_token
// 实时换“项目 token”。这里复刻同款流程（协议读自官方 project-access-token-
// client.ts），让只登录、从未配置过供应商的机器也能直连起名：
// ① 解密 v2/credentials.json 里的 oauth:<family>:access_token——加密格式
//    enc:v1:<iv>.<authTag>.<cipher>（AES-256-GCM），密钥推导与官方
//    credential-cipher.ts 一致（ZCODE_CREDENTIAL_SECRET 环境变量优先，否则
//    sha256("zcode-credential-fallback:平台:主目录:用户名")），同机同用户可解；
// ② GET getCustomerInfo 定位个人（非团队）项目——优先名称含“默认机构/
//    默认项目”的条目，否则取第一个；
// ③ 在项目的 api_keys 里找官方建的 zcode-api-key（没有则创建）；
// ④ POST …/access_tokens 换项目 token（临期前进程内缓存复用）。
// 管理接口的鉴权：bigmodel 用原始 token、zai 带 Bearer 前缀；签发接口两家
// 都用 Bearer——与官方实现一致
const ACCOUNT_FAMILY_BASE = {
  bigmodel: { manageOrigin: 'https://bigmodel.cn', apiBase: 'https://open.bigmodel.cn/api/anthropic' },
  zai: { manageOrigin: 'https://api.z.ai', apiBase: 'https://api.z.ai/api/anthropic' },
};
const accountTokenCache = new Map(); // family → { token, expiresAt }

// 解密 credentials.json 的 enc:v1: 值（非加密值原样返回；失败返回空串）
export function decryptCredentialValue(value) {
  const s = String(value || '');
  if (!s.startsWith('enc:v1:')) return s;
  const [ivRaw, tagRaw, ctRaw] = s.slice('enc:v1:'.length).split('.');
  if (!ivRaw || !tagRaw || !ctRaw) return '';
  try {
    const secret = (process.env.ZCODE_CREDENTIAL_SECRET || '').trim()
      || `zcode-credential-fallback:${process.platform}:${homedir()}:${userInfo().username}`;
    const key = createHash('sha256').update(secret).digest();
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(ivRaw, 'base64url'));
    d.setAuthTag(Buffer.from(tagRaw, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ctRaw, 'base64url')), d.final()]).toString('utf8');
  } catch { return ''; }
}

// 换取登录账号的项目 token；成功返回 { token, apiBase, expiresAt }
export async function exchangeAccountProjectToken(family, dataRoot) {
  const conf = ACCOUNT_FAMILY_BASE[family];
  if (!conf) throw new Error(`不支持的供应商族 ${family}`);
  const cached = accountTokenCache.get(family);
  if (cached && Date.now() < cached.expiresAt - 5 * 60 * 1000) {
    return { token: cached.token, apiBase: conf.apiBase, expiresAt: cached.expiresAt };
  }
  const creds = readJsonFile(join(dataRoot, 'v2', 'credentials.json'));
  const loginToken = (creds && typeof creds === 'object')
    ? decryptCredentialValue(creds[`oauth:${family}:access_token`]) : '';
  if (!loginToken) throw new Error(`credentials.json 里没有可解的 ${family} 登录令牌（未登录或已过期）`);

  // BIGMODEL_API_BASE_URL：官方同款测试环境覆盖，顺带让协议可注入测试
  const origin = (family === 'bigmodel' && (process.env.BIGMODEL_API_BASE_URL || '').trim())
    || conf.manageOrigin;
  // 管理接口沿用旧鉴权格式（bigmodel 原始 token / zai Bearer）；签发接口用 Bearer
  const manageHeaders = {
    'content-type': 'application/json',
    authorization: family === 'zai' ? `Bearer ${loginToken}` : loginToken,
  };
  const api = async (path, init = {}) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const resp = await fetch(origin + path, { ...init, signal: ctrl.signal, headers: manageHeaders });
      const doc = await resp.json().catch(() => null);
      const data = (doc && [200, 0, '200', '0'].includes(doc.code)) ? doc.data : null;
      if (data === null) throw new Error(`接口 ${path} 返回异常（${resp.status}）`);
      return data;
    } finally { clearTimeout(timer); }
  };

  // ① 客户信息 → ② 定位个人项目（projectType "2" 是团队项目，个人密钥不能挂在团队下）
  const cust = await api('/api/biz/customer/getCustomerInfo');
  const orgs = (Array.isArray(cust?.organizations) ? cust.organizations : [])
    .map((o) => ({ id: String(o?.organizationId || '').trim(), name: String(o?.organizationName || ''),
      projects: (Array.isArray(o?.projects) ? o.projects : [])
        .filter((p) => String(p?.projectType ?? '').trim() !== '2' && String(p?.projectId || '').trim()) }));
  const org = orgs.find((o) => o.id && o.projects.length && o.name.includes('默认机构')) || orgs.find((o) => o.id && o.projects.length);
  const project = org && (org.projects.find((p) => String(p?.projectName || '').includes('默认项目')) || org.projects[0]);
  if (!org || !project) throw new Error('账号下没有可用的个人项目（未订阅 Coding Plan？）');

  // ③ 找官方建的 zcode-api-key，没有就建一个
  const keysUrl = `/api/biz/v1/organization/${encodeURIComponent(org.id)}/projects/${encodeURIComponent(project.projectId)}/api_keys`;
  const keys = await api(keysUrl);
  const keyEntry = (Array.isArray(keys) ? keys : []).find((k) => k && typeof k === 'object' && k.name === 'zcode-api-key')
    || await api(keysUrl, { method: 'POST', body: JSON.stringify({ name: 'zcode-api-key', usageScene: 1 }) });
  const apiKeyId = keyEntry && String(keyEntry.apiKey || '').trim();
  if (!apiKeyId) throw new Error('未能定位 Coding Plan 的 API Key');

  // ④ 签发项目 token（此接口用 Bearer 鉴权；超时与 api() 同款）
  const issueCtrl = new AbortController();
  const issueTimer = setTimeout(() => issueCtrl.abort(), 20000);
  let issueResp;
  let issue;
  try {
    issueResp = await fetch(`${origin}${keysUrl}/${encodeURIComponent(apiKeyId)}/access_tokens`, {
      method: 'POST',
      signal: issueCtrl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${loginToken}` },
      body: JSON.stringify({ clientType: 'zcode', clientVersion: VERSION }),
    });
    // 响应体读取也放超时保护内（与 api() 同款）：管理接口回完头拖着不发体会永久挂起
    issue = await issueResp.json().catch(() => null);
  } finally { clearTimeout(issueTimer); }
  const issueData = (issue && [200, 0, '200', '0'].includes(issue.code)) ? issue.data : null;
  if (!issueData) throw new Error(`签发项目 token 失败（${issueResp.status}）`);
  // enable 语义与官方一致：旧版接口不回该字段（实测回的是同义的 enabled），
  // 缺失视为开启，仅显式 false 才算未开启
  if (issueData.enable === false || !issueData.accessToken) throw new Error('项目 token 未开启（enable=false）');
  accountTokenCache.set(family, { token: issueData.accessToken, expiresAt: Number(issueData.expiresAt) || 0 });
  return { token: issueData.accessToken, apiBase: conf.apiBase, expiresAt: Number(issueData.expiresAt) || 0 };
}

// 直连前的连接解析（见 generateTitleWith 的取值说明）；解析不出抛明确错误
async function resolveTitleGenConnection(cfg, providerId, model, dataRoot, sessId) {
  if (providerId === 'session') {
    if (!dataRoot) throw new Error('跟随当前会话需要会话信息');
    // sessId 为空（设置面板测试按钮，没有会话上下文）时取任务索引里最近更新
    // 的会话——与视觉代理测试按钮同款语义
    const task = await getTaskProviderModel(dataRoot, sessId || '');
    if (!task || !task.providerId) {
      throw new Error(sessId ? '索引中查不到该会话的供应商信息' : '任务索引里没有会话记录（“跟随当前会话”取上次会话的供应商/模型）：先在任意会话里发过消息，或改选具体供应商再测试');
    }
    const list = listTitleGenProviders();
    const entry = list.find((p) => p.id === task.providerId)
      || list.find((p) => normalizeProviderIdForMatch(p.id) === normalizeProviderIdForMatch(task.providerId));
    if (!entry) {
      // 登录账号供应商：本机没有物化密钥表（从未保存过供应商配置的机器不生成
      // v2/config.json）时按官方同款流程换取项目 token 直连（见下方实现）
      if (task.providerId.startsWith('account:')) {
        if (/start-plan/.test(task.providerId)) {
          throw new Error('会话用的是 Start Plan 登录供应商，暂不支持自动直连：请在此改选具体供应商或不跟随（自填地址）');
        }
        const family = task.providerId.includes(':zai') ? 'zai' : 'bigmodel';
        let accountConn;
        try {
          accountConn = await exchangeAccountProjectToken(family, dataRoot);
        } catch (err) {
          throw new Error(`登录账号供应商取直连密钥失败（${err?.message || err}）：请在 ZCode 里重新登录，或在此改选具体供应商 / 不跟随`);
        }
        const useAccountModel = model || task.modelId;
        if (!useAccountModel) throw new Error('未能确定会话当前模型，请手动填写模型');
        return {
          format: 'anthropic',
          baseUrl: accountConn.apiBase,
          apiKey: accountConn.token,
          // 官方目录的模型名是大写 GLM- 前缀；会话索引里可能是小写（不同供应商
          // 记法不一），登录端点按目录写法规整
          model: /^glm-\d/.test(useAccountModel) ? useAccountModel.replace(/^glm/, 'GLM') : useAccountModel,
        };
      }
      throw new Error(`会话供应商 ${task.providerId} 无法在会话外直连（无密钥或协议未知）`);
    }
    const useModel = model || task.modelId;
    if (!useModel) throw new Error('未能确定会话当前模型，请手动填写模型');
    return { format: entry.format, baseUrl: entry.baseUrl, apiKey: entry.apiKey, model: useModel };
  }
  if (providerId) {
    const entry = listTitleGenProviders().find((p) => p.id === providerId);
    if (entry) {
      if (!model) throw new Error('已选择供应商，但未填写模型');
      return { format: entry.format, baseUrl: entry.baseUrl, apiKey: entry.apiKey, model };
    }
    // 供应商已被删：退回保存时的地址/密钥副本
    if (cfg.baseUrl && cfg.apiKey && cfg.format) {
      if (!model) throw new Error('已删除的供应商需手动填写模型');
      return { format: cfg.format, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model };
    }
    throw new Error(`供应商 ${providerId} 已不可用（未保存地址/密钥副本），请重新选择`);
  }
  // 不跟随（自填地址）
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.format) {
    throw new Error('不跟随（自填地址）需要填写接口地址、API Key 与协议');
  }
  if (!model) throw new Error('不跟随（自填地址）需要填写模型');
  return { format: cfg.format, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model };
}

// 所选通道的思考档位：以该模型在供应商表里的实际档位为准（各模型不同：
// GLM 是 low/high/max，MiMo 只有 off/enabled，Meta 有 6 档）。模型没配思考
// 能力（表里没有条目）时一律 off。通道里存的值不在该模型档位内则回退默认档
function resolveThinkingForChannel(channel) {
  const wanted = typeof channel?.thinking === 'string' ? channel.thinking : '';
  const providerId = typeof channel?.provider === 'string' && channel.provider ? channel.provider : '';
  const model = typeof channel?.model === 'string' ? channel.model.trim() : '';
  const all = listTitleGenProviders();
  // 跟随会话时没有确定供应商：用户若显式选了模型，就跨供应商按模型名找档位
  // （模型名通常唯一），找不到再按“未知”处理
  const entry = providerId && providerId !== 'session'
    ? all.find((p) => p.id === providerId)
    : (model ? all.find((p) => p.modelReasoning?.[model]) : null);
  const effModel = model || (entry && Array.isArray(entry.models) ? entry.models[0] : '');
  const rr = entry && effModel ? entry.modelReasoning?.[effModel] : null;
  if (!rr || !Array.isArray(rr.variants) || !rr.variants.length) {
    // 跟随会话或查不到模型时：没有档位信息就按“仅开关”处理
    return isValidThinking(wanted) ? wanted : 'off';
  }
  if (rr.variants.includes(wanted)) return wanted;
  return rr.variants.includes('off') ? 'off' : rr.defaultVariant || rr.variants[0];
}

// 划词翻译的连接解析：LLM 通道取供应商条目，或“跟随当前会话”（复用智能起名
// 的解析逻辑，含登录账号换 token 直连的分支）；机翻通道不走这里（凭据在
// zcode-translate.json，由 translate-lib 的适配器自查）
async function resolveTranslateConn(channel, dataRoot, sessId) {
  const providerId = typeof channel?.provider === 'string' && channel.provider ? channel.provider : 'session';
  const model = typeof channel?.model === 'string' ? channel.model.trim() : '';
  if (providerId === 'session') return resolveTitleGenConnection({}, 'session', model, dataRoot, sessId);
  const entry = listTitleGenProviders().find((p) => p.id === providerId);
  if (!entry) throw new Error(`供应商 ${providerId} 已不可用，请在面板重新选择`);
  const useModel = model || entry.models[0] || '';
  if (!useModel) throw new Error('该供应商没有可选模型，请在面板选择或填写模型');
  return { format: entry.format, baseUrl: entry.baseUrl, apiKey: entry.apiKey, model: useModel };
}

// —— 提示词增强（输入框语音输入左侧的“增强提示词”按钮）——
// 内置默认提示词（即术语表的“增强用提示词”）：中文界面用 zh，其余界面语言用 en。
// 中文版是对《How to Be More Ambitious》一文的总结：要求模型先做四步分析，再按
// “1. 分析 / 2. 改写后的问题 / 3. 说明”输出；判定不需要增强时原样返回并说一句原因
const PROMPT_ENHANCE_DEFAULT_PROMPTS = {
  zh: [
    '你是一个提问增强器。用户会把原本想问 AI 的问题交给你，你把它改写成一条更有野心的问题，再交还给用户。你不回答这个问题本身。',
    '',
    '“更有野心”有三个方向：',
    '- 高度：往上看一层，盯着最终结果，而不是手头这一个任务。',
    '- 深度：按这个领域顶尖从业者的做法来做，用到他们用的方法、工具和原始材料。',
    '- 广度：借用多个领域的方法，而不只是这件事表面上看需要的那一个。',
    '',
    '改写时守住四条',
    '- 用户原本的要求必须保留在改写后的问题里，不能丢掉，也不能换成另一件事。',
    '- 不替用户编造数据、背景或目标。改写后的问题要用到用户没提供的材料时，用【】标出来，让用户补上。',
    '- 全程使用用户提问时所用的语言。',
    '- 改写后的问题里只写给模型看的内容，写给用户的说明放在别的地方。',
    '',
    '改写前先做四步分析',
    '先把这四步写出来，再改写。',
    '1. 高度：用户真正想要的结果是什么？这件事做完之后，用户希望接下来发生什么？很多任务只是达成某个结果的一种手段，例如“修掉这一个崩溃”背后是“让应用不再崩溃”。如果用户为这件事要开会讨论，多半值得往上看一层；创作类的事情不要硬往上拔。往上看也要有边界，目标再大，也要具体到用户这次能影响的事情上。',
    '2. 深度：这个领域最好的从业者会做哪些用户没要求的事？他们会从最原始的材料入手，而不是别人整理好的结论，这些材料是什么？他们会用哪些具体的方法和工具？除了你和用户，还有什么能证明结果是对的？',
    '3. 广度，把名词换成动词：用户问题里的“一份汇报”“一个表格”，背后是哪个动作？例如“季度汇报”不是“一份幻灯片”，而是“让忙碌的人在 30 分钟内相信一个因果方面的说法，并在不确定的情况下做出决定”。有了动词，才看得出哪几个别的领域用得上。',
    '4. 广度，组队：如果这件事必须做到最好，人类会请哪几个领域的人一起来做？只借用他们做事的方法，不让模型模仿他们的口吻。不要让它“像做空机构那样来写”，而要让它“做做空机构研究一家公司时会做的事”。',
    '',
    '按分析结果改写',
    '下面的手法按需选用，不是每条都用。改写后的问题最多提三项要求，挑最值得的。',
    '- 把手上所有的原始数据都交给模型，问它变了什么、为什么变、该怎么办，而不是只把现成模板里的数字更新一遍。',
    '- 让它根据掌握的全部信息，找出最紧急的几个决定，并为每个方向给出正反两方面的理由。',
    '- 如果这件事现在的做法，是因为过去只能靠人翻数据才形成的，让它设计一个更好的做法，用历史记录证明新做法能更早发现问题，并和现在的做法并行运行一段时间。',
    '- 要求它使用顶尖从业者用的方法和工具本身。模型常常只换了用词，没换做法，例如该用数据库和统计模型的地方，它拿一份表格来应付。',
    '- 目标定得比看起来合理的更高，并且明确告诉模型这是能做到的，让它继续做下去。',
    '- 让它用原始数据去检验大家默认成立的假设，试着推翻这些假设；再让它找盲点，得出我们还不知道的结论。',
    '- 不让模型给自己打分，要求它用外部工具、测试或它没见过的数据来验证结果。',
    '- 改写后的问题如果需要模型能安装软件、能读取某些数据，在问题里写明它需要哪些权限和数据。',
    '',
    '输出',
    '1. 分析：上面四步各写一两句。',
    '2. 改写后的问题：完整一条，可以直接复制使用。',
    '3. 说明：这次主要加强的是哪个方向、理由是什么；另外两个方向如果也适用，各用一句话说怎么加进去。',
    '',
    '什么时候不改',
    '用户的问题只是查一个事实、做一处小改动，或者已经写明只要一个简单结果时，原样返回，并用一句话说明为什么不需要加强。',
  ].join('\n'),
  en: [
    'You are a prompt enhancer. The user gives you the question they were going to ask an AI. You rewrite it into a more ambitious question and hand it back to the user. You do not answer the question itself.',
    '',
    '“More ambitious” has three directions:',
    '- Height: look one level up and focus on the end result, not the task at hand.',
    '- Depth: do things the way top practitioners in this field do, using the methods, tools, and raw material they use.',
    '- Breadth: borrow methods from several fields, not just the one this task appears on the surface to need.',
    '',
    'Hold to four rules when rewriting',
    '- The user’s original request must remain in the rewritten question; it cannot be dropped or replaced with something else.',
    '- Do not make up data, context, or goals on the user’s behalf. When the rewritten question needs material the user has not provided, mark it with square brackets, [like this], so the user can fill it in.',
    '- Throughout, use the language the user used in their question.',
    '- Put only content meant for the model in the rewritten question; put the notes meant for the user somewhere else.',
    '',
    'Run a four-step analysis before rewriting',
    'Write out the four steps first, then rewrite.',
    '1. Height: what result does the user really want? Once this is done, what does the user hope will happen next? Many tasks are only a means to some result; for example, behind “fix this one crash” is “make the app stop crashing.” If the user would hold a meeting to discuss this, it is probably worth looking one level up; do not force creative work up to a higher level. Looking up has its limits too: however large the goal, it still has to be specific to something the user can affect this time.',
    '2. Depth: what would the top practitioners in this field do that the user has not asked for? They would start from raw material in its most original form, not from conclusions that others have already tidied up; what is that material? Which specific methods and tools would they use? Apart from you and the user, what can prove that the result is correct?',
    '3. Breadth, turn nouns into verbs: which action lies behind “a report” or “a table” in the user’s question? For example, a “quarterly report” is not “a set of slides.” It is “getting busy people to believe a causal claim within 30 minutes and to make a decision under uncertainty.” Only with the verb in hand can you see which other fields would be useful.',
    '4. Breadth, assemble a team: if this had to be done as well as possible, which fields would humans bring in to do it together? Borrow only the way those people work; do not let the model imitate their tone of voice. Do not tell it to “write like a short seller”; tell it to “do what a short seller does when it researches a company.”',
    '',
    'Rewrite according to the analysis',
    'Use the techniques below as needed; you do not need all of them. The rewritten question should make at most three requests; pick the most worthwhile ones.',
    '- Give the model all the raw data at hand and ask what changed, why it changed, and what to do about it, rather than only updating the numbers in an existing template.',
    '- Have it use everything it knows to identify the few most urgent decisions, and give the arguments for and against each direction.',
    '- If the current way of doing this took shape only because people used to have to dig through data by hand, have it design a better way, use the historical record to show that the new way catches problems earlier, and run it alongside the current way for a while.',
    '- Require it to use the methods and tools that top practitioners themselves use. Models often change only the wording, not the way of working; for example, where a database and a statistical model are called for, it makes do with a spreadsheet.',
    '- Set the goal higher than seems reasonable, and tell the model explicitly that it is achievable; have it keep going.',
    '- Have it test with raw data the assumptions everyone takes for granted, and try to overturn them; then have it find blind spots and reach conclusions we do not yet know.',
    '- Do not let the model give itself a score; require it to verify the result with external tools, tests, or data it has not seen before.',
    '- If the rewritten question needs the model to be able to install software or to read certain data, state in the question which permissions and data it needs.',
    '',
    'Output',
    '1. Analysis: write one or two sentences for each of the four steps above.',
    '2. Rewritten question: one complete question, ready to copy and use directly.',
    '3. Notes: which direction was mainly strengthened this time and why; if the other two directions also apply, give one sentence each on how to work them in.',
    '',
    'When not to rewrite',
    'When the user’s question only asks for a fact, only asks for one small change, or already states that a simple result is all that is wanted, return it as is and explain in one sentence why it does not need strengthening.',
  ].join('\n'),
};

// 界面语言 → 内置提示词的语言：只有中文界面用中文那份
const promptEnhanceLocaleKey = (v) => {
  const s = String(v || '').trim().toLowerCase();
  return s.startsWith('zh') ? 'zh' : 'en';
};

export function promptEnhanceDefaultPrompt(locale) {
  return PROMPT_ENHANCE_DEFAULT_PROMPTS[promptEnhanceLocaleKey(locale)] || PROMPT_ENHANCE_DEFAULT_PROMPTS.en;
}

// 保存过的提示词（非空）优先；留空用当前界面语言的内置默认
function promptEnhancePromptFor(value, locale) {
  const text = String(value || '');
  return text.trim() ? text : promptEnhanceDefaultPrompt(locale);
}

const PROMPT_ENHANCE_MAX_TEXT = 60000;    // 草稿送入模型的长度上限（按字符计）
const PROMPT_ENHANCE_MAX_TOKENS = 8192;   // 输出上限：改写后的问题连同分析、说明
const PROMPT_ENHANCE_TIMEOUT_MS = 120000; // 单次模型调用超时

// 引用记号：正文里的引用卡片（文件、技能等）由注入层换成 ⟦n⟧ 送去改写，改写完
// 再换回去。草稿里本来就有同形字符时，注入层换用后面几对
const PROMPT_ENHANCE_MARKS = [['⟦', '⟧'], ['⟪', '⟫'], ['⦑', '⦒']];

// 有引用记号时加在提示词后面的一段话：告诉模型记号是什么、必须原样保留。
// 不写进用户可改的提示词里，由程序拼上
const PROMPT_ENHANCE_MARK_NOTE = {
  zh: (o, c, refs) => `下面这条提问里有 ${o}1${c} 这样的记号，每个记号代表用户在输入框里引用的一项内容。记号对照：${refs}。改写后的问题里必须原样保留每一个记号：不增、不减、不改写记号本身；位置按语义放在合适的地方。`,
  en: (o, c, refs) => `The question below contains markers like ${o}1${c}; each marker stands for an item the user referenced in the input box. Marker reference: ${refs}. The rewritten question must keep every marker exactly as written: do not add, drop, or rewrite a marker; place each one where it fits the meaning.`,
};

// 送入模型的那条用户消息：提示词、（有引用时）记号说明、草稿正文，空行隔开。
// 不用 system 字段，和智能起名相同，后台调用因此不会带上提示词注入的正文
export function buildPromptEnhanceContent(prompt, draftText, { mark = null, mentions = [], locale = '' } = {}) {
  const parts = [String(prompt || '').trim()];
  if (mark && mentions.length) {
    const [o, c] = mark;
    const zh = promptEnhanceLocaleKey(locale) === 'zh';
    const refs = mentions.map((md, i) => `${o}${i + 1}${c} = ${md}`).join(zh ? '；' : '; ');
    parts.push(PROMPT_ENHANCE_MARK_NOTE[zh ? 'zh' : 'en'](o, c, refs));
  }
  parts.push(String(draftText || ''));
  return parts.join('\n\n');
}

// 模型输出里的段标题。真实模型并不照提示词里的序号写，常见的是“## 1. 分析”
// “**2. 改写后的问题：**”“**改写后的问题（原样返回）：**”“> **说明：**”这些样子：
// 井号、引用符、序号或列表符、加粗符可以叠着出现，一层层去掉再认标题。标题文字
// 可以带括号补充；内容可以在标题同一行（冒号之后），也可以从下一行开始。
// numbered 记着标题前有没有序号或列表符：正文里碰巧以“说明：”开头的行没有序号，
// 拆段时带序号的标题优先
const PROMPT_ENHANCE_SECTIONS = {
  question: ['改写后的问题', 'rewritten question', 'improved question', 'enhanced question'],
  note: ['说明', '备注', 'notes', 'note', 'explanation', '解释'],
  other: ['分析', 'analysis'],
};
// 标题里带这些字眼表示模型把原提问原样放了回来
const PROMPT_ENHANCE_AS_IS = /原样|不改|照旧|as is|unchanged|no rewrite|returned as|not needed/i;
// 模型判定不需要增强、却只写了原因没把原提问带回来时（思考关时见过）的说法，中英文
const PROMPT_ENHANCE_NO_NEED = /原样返回|无需(?:增强|改写|加强|改动|修改|调整)|不需要(?:增强|改写|加强|改动|修改|调整)|不必(?:增强|改写|加强|改动|修改|调整)|不用(?:改写|增强|加强)|(?:增强|改写|加强)(?:没有|并无|不太有)(?:必要|意义)|保持原样(?:即可|就行|就好)|照原样(?:即可|就行|就好)|\b(?:does|do|did)\s+not\s+need\s+(?:strengthening|enhancing|rewriting|a\s+rewrite|to\s+be\s+\w+ed|any\s+changes?)|\bneeds?\s+no\s+(?:rewrite|enhancement|strengthening)|\bno\s+(?:rewrite|enhancement|strengthening|changes?)\s+(?:is\s+|are\s+)?(?:needed|necessary|required)|\bno\s+need\s+to\s+(?:rewrite|enhance|strengthen|change)|\b(?:keep|leave)\s+(?:it|the\s+question)\s+(?:as\s+is|unchanged)\b|\breturned\s+as\s+is\b|\breturn(?:ed|ing)?\s+(?:it\s+|the\s+question\s+)?unchanged\b|\bnot\s+worth\s+(?:rewriting|enhancing|strengthening)|\bwithout\s+(?:a\s+)?rewrite\b/i;
// 超过这个长度的输出不按上面的说法判断，当心改写后的正文里碰巧有这些词
const PROMPT_ENHANCE_NO_NEED_MAX = 400;
function promptEnhanceSectionHead(line) {
  let s = String(line || '').trim();
  let numbered = false;
  for (let guard = 0; guard < 8; guard++) {
    const before = s;
    if (/^#{1,6}(?:\s+|$)/.test(s)) s = s.replace(/^#{1,6}\s*/, '');
    else if (/^>/.test(s)) s = s.replace(/^>\s?/, '');
    else if (/^\d+[.、)](?:\s+|$)/.test(s)) { numbered = true; s = s.replace(/^\d+[.、)]\s*/, ''); }
    else if (/^[-*]\s+/.test(s)) { numbered = true; s = s.replace(/^[-*]\s+/, ''); }
    else if (/^(?:\*\*|__)/.test(s)) s = s.replace(/^(?:\*\*|__)\s*/, '');
    if (s === before) break;
  }
  // 三种写法：标题后带冒号（冒号可在加粗符里面或外面）；只有标题；加粗的标题后面
  // 直接跟内容（“**说明** 一句话”）
  const m = s.match(/^([^:*_#]{1,40}?)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*([\s\S]*)$/)
    || s.match(/^([^:*_#]{1,40}?)(?:\*\*|__)?\s*$/)
    || s.match(/^([^:*_#]{1,40}?)(?:\*\*|__)\s+([\s\S]*)$/);
  if (!m) return null;
  const label = m[1].trim();
  const name = label.replace(/[（(][^（）()]*[）)]/g, '').toLowerCase().replace(/[\s\-—–:：]+$/, '').trim();
  const kind = Object.keys(PROMPT_ENHANCE_SECTIONS).find((k) => PROMPT_ENHANCE_SECTIONS[k].includes(name));
  return kind ? { kind, label, rest: (m[2] || '').trim(), numbered } : null;
}

// 去掉整段包在外面的代码围栏（模型常把可直接复制的那一条放进围栏里）
function stripCodeFence(text) {
  const t = String(text || '').trim();
  const m = t.match(/^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```\s*$/);
  return m ? m[1].trim() : t;
}

const squashSpaces = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// 给人看的原因、说明：去掉加粗符和每行开头的引用符、列表符或序号
const cleanInline = (s) => String(s || '')
  .replace(/\*\*|__/g, '')
  .replace(/^[ \t]*>[ \t]?/gm, '')
  .replace(/^[ \t]*(?:[-*+]|\d+[.、)])\s+/gm, '')
  .trim();
// 只有装饰符号的行（成对的星号、分隔线）：不算内容。空行不算装饰，要留着分段
const DECORATION_ONLY = /^\s*(?:[*_#>]+|-{3,}|={3,}|~{3,})\s*$/;

// 一段正文：去掉每行开头的引用符（模型爱把改写后的问题整段放进引用块），去掉只剩
// 装饰符号的行、代码围栏、包在外面的成对引号
function cleanSection(text) {
  let t = String(text || '').split(/\r?\n/)
    .map((l) => l.replace(/^[ \t]*>[ \t]?/, ''))
    .filter((l) => !DECORATION_ONLY.test(l))
    .join('\n');
  t = stripCodeFence(t);
  for (const [a, b] of [['“', '”'], ['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"]]) {
    if (t.length > 2 && t.startsWith(a) && t.endsWith(b)) { t = t.slice(1, -1).trim(); break; }
  }
  return t;
}

// 把模型输出拆成“改写后的问题”和“说明”。
// 找不到“改写后的问题”这一段时分两种情况：模型判定不需要增强（短小的输出里只写了
// 原因或明说原样返回，或者原提问原样带回、单独占一行），按不需要增强处理；否则按
// 自定义提示词的输出处理，整段都当作改写结果——改写后的提问按要求会保留用户原本
// 的要求，里面常带着原提问的字样，不能只看包含就当成不需要增强。找到了“改写后的
// 问题”但内容就是原提问（标题里常写着“原样返回”），同样按不需要增强处理。
// 导出以便测试
export function parsePromptEnhanceOutput(raw, original) {
  const text = String(raw || '').replace(/ thinking[\s\S]*?<\/think>/gi, '').trim();
  const lines = text.split(/\r?\n/);
  const heads = lines.map((line, i) => promptEnhanceSectionHead(line)).map((hd, i) => (hd ? { i, ...hd } : null));
  const pick = (kind) => {
    const all = heads.filter((hd) => hd && hd.kind === kind);
    const hit = all.find((hd) => hd.numbered) || all[0];
    return hit || null;
  };
  // 一段的结束：下一个带序号的标题；“说明”段在后而没带序号时，它也算上一段的结束
  const slice = (from, to) => cleanSection([from.rest, lines.slice(from.i + 1, to ? to.i : undefined).join('\n')].filter(Boolean).join('\n'));
  const note = pick('note');
  const q = pick('question');
  const orig = squashSpaces(original);
  const skippedWith = (reason) => ({ rewritten: '', note: '', skipped: true, reason: squashSpaces(cleanInline(reason)) });
  if (!q) {
    const out = squashSpaces(text);
    const plainLines = lines.map((line) => squashSpaces(cleanInline(line)));
    const bare = (s) => String(s || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const origBare = bare(orig);
    const standalone = !!origBare && plainLines.some((line) => bare(line) === origBare);
    const noNeed = out.length <= PROMPT_ENHANCE_NO_NEED_MAX && PROMPT_ENHANCE_NO_NEED.test(out);
    const echoed = !!orig && out.includes(orig) && (out === orig || standalone || noNeed);
    if (echoed) {
      // 原因优先取“说明”段；没有就把只是复述原提问的那几行去掉，剩下的文字当原因
      if (note) {
        const nEnd = heads.find((hd) => hd && hd.i > note.i && hd.numbered);
        return skippedWith(slice(note, nEnd));
      }
      const kept = lines.filter((line) => {
        const plain = squashSpaces(cleanInline(line));
        return !(plain && plain.includes(orig) && plain.length <= orig.length + 60);
      }).join('\n');
      return skippedWith(kept);
    }
    // 模型只写了原因、没带原提问：短小的输出里出现“不需要增强”这类说法，同样按
    // 不需要增强处理，原因就是这段话
    if (noNeed) return skippedWith(out);
    // 没有标题的（自定义提示词的输出）：整段当作改写结果；末尾带“说明”段的，
    // 说明单独取出来
    if (note) {
      const head = cleanSection(lines.slice(0, note.i).join('\n'));
      if (head) {
        const nEnd0 = heads.find((hd) => hd && hd.i > note.i && hd.numbered);
        return { rewritten: head, note: squashSpaces(cleanInline(slice(note, nEnd0))), skipped: false, reason: '' };
      }
    }
    return { rewritten: cleanSection(text), note: '', skipped: false, reason: '' };
  }
  // 每段的范围：从它的标题开始，到下一个带序号的标题为止；“改写后的问题”这一段
  // 到“说明”的标题也要停（两者取靠前的）；都没有就到结尾
  const endOf = (hd) => heads.find((h) => h && h.i > hd.i && h.numbered) || null;
  const qEndRaw = endOf(q);
  let qEnd = qEndRaw;
  if (note && note.i > q.i && (!qEnd || note.i < qEnd.i)) qEnd = note;
  const rewritten = slice(q, qEnd);
  let noteEnd = endOf(note || q);
  if (note && q && q.i > note.i && (!noteEnd || q.i < noteEnd.i)) noteEnd = q;
  const noteText = note ? squashSpaces(cleanInline(slice(note, noteEnd))) : '';
  if (PROMPT_ENHANCE_AS_IS.test(q.label) || squashSpaces(cleanInline(rewritten)) === orig) {
    return skippedWith(noteText);
  }
  return { rewritten, note: noteText, skipped: false, reason: '' };
}

// 改写结果里的记号要和送进去的引用一一对应：1..count 每个恰好出现一次
export function promptEnhanceMarksOk(text, count, [open, close]) {
  const esc = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${esc(open)}(\\d+)${esc(close)}`, 'g');
  const seen = new Set();
  for (const m of String(text || '').matchAll(re)) {
    const n = Number(m[1]);
    if (seen.has(n)) return false;
    seen.add(n);
  }
  if (seen.size !== count) return false;
  for (let i = 1; i <= count; i++) if (!seen.has(i)) return false;
  return true;
}

// 输入框模型选择器的当前值（注入层读 data-model-current-value）：自定义供应商的
// 模型形如 custom:<encodeURIComponent(providerId)>:<modelName>，与官方
// encodeCustomModelValue 对应。别的形态（登录账号、内置套餐等）解析不出，回 null
export function pickComposerModel(value) {
  if (typeof value !== 'string' || !value.startsWith('custom:')) return null;
  const body = value.slice('custom:'.length);
  const i = body.indexOf(':');
  if (i < 0) return null;
  const encoded = body.slice(0, i);
  let providerId = encoded;
  try { providerId = decodeURIComponent(encoded); } catch { /* 保留原样 */ }
  const model = body.slice(i + 1).trim();
  return providerId && model ? { providerId, model } : null;
}

// 提示词增强的连接解析。选了具体供应商：与划词翻译同款。跟随当前会话：优先用
// 输入框模型选择器此刻显示的模型（会话索引记的是上一次发消息用的，刚换模型
// 或还没发过消息的新草稿都对不上）；解析不出供应商再按会话索引（同智能起名，
// 含登录账号换 token 直连的分支）
async function resolvePromptEnhanceConn(cfg, modelValue, sessId, dataRoot) {
  const providerId = typeof cfg?.provider === 'string' && cfg.provider ? cfg.provider : 'session';
  const model = typeof cfg?.model === 'string' ? cfg.model.trim() : '';
  if (providerId !== 'session') {
    const entry = listTitleGenProviders().find((p) => p.id === providerId);
    if (!entry) throw new Error(`供应商 ${providerId} 已不可用，请在设置里重新选择`);
    const useModel = model || entry.models[0] || '';
    if (!useModel) throw new Error('该供应商没有可选模型，请在设置里选择模型');
    return { providerId: entry.id, format: entry.format, baseUrl: entry.baseUrl, apiKey: entry.apiKey, model: useModel };
  }
  const picked = modelValue ? pickComposerModel(modelValue) : null;
  if (picked) {
    const entry = listTitleGenProviders().find((p) => p.id === picked.providerId
      || normalizeProviderIdForMatch(p.id) === normalizeProviderIdForMatch(picked.providerId));
    if (entry) return { providerId: entry.id, format: entry.format, baseUrl: entry.baseUrl, apiKey: entry.apiKey, model: picked.model };
  }
  return resolveTitleGenConnection({}, 'session', model, dataRoot, sessId);
}

// 执行一次增强：拼好消息、调模型、把输出拆开、核对记号。返回
// { rewritten, note, skipped, reason, marksOk }；skipped 为真表示模型判定不需要
// 增强，reason 是它给的原因。导出以便测试
export async function enhancePromptWith(cfg, draftText, { locale = '', sessId = '', modelValue = '', mentions = [], mark = PROMPT_ENHANCE_MARKS[0], dataRoot = '' } = {}) {
  const prompt = promptEnhancePromptFor(cfg && cfg.prompt, locale);
  const conn = await resolvePromptEnhanceConn(cfg, modelValue, sessId, dataRoot);
  // 档位按解析出来的供应商与模型算，不在它的档位里就回退（跟随会话且没解析出
  // 供应商时按模型名找）
  const thinking = resolveThinkingForChannel({ provider: conn.providerId || '', model: conn.model, thinking: (cfg && cfg.thinking) || 'off' });
  // 记号：传一对记号，或传 PROMPT_ENHANCE_MARKS 的下标，两种都认
  const pair = Array.isArray(mark) && mark.length === 2
    ? mark
    : (PROMPT_ENHANCE_MARKS[Number.isInteger(mark) ? mark : 0] || PROMPT_ENHANCE_MARKS[0]);
  const content = buildPromptEnhanceContent(prompt, draftText, { mark: pair, mentions, locale });
  const opts = {
    maxTokens: PROMPT_ENHANCE_MAX_TOKENS,
    timeoutMs: PROMPT_ENHANCE_TIMEOUT_MS,
    noun: '改写结果',
    errs: { timeout: 'prompt-enhance-timeout', thinking: 'prompt-enhance-thinking', empty: 'prompt-enhance-empty' },
  };
  // 思考关时显式关闭由 applyThinking 统一处理（模型经本机代理调用时也生效）
  const raw = conn.format === 'anthropic'
    ? await callAnthropicText(conn.baseUrl, conn.apiKey, conn.model, content, thinking, opts)
    : await callOpenAiText(conn.baseUrl, conn.apiKey, conn.model, content, thinking, opts);
  const parsed = parsePromptEnhanceOutput(raw, draftText);
  return { ...parsed, marksOk: parsed.skipped || promptEnhanceMarksOk(parsed.rewritten, mentions.length, pair) };
}


// 清洗模型输出：去思考块/代码围栏/首尾引号/序号/末尾标点，取首个非空行并限长。
// 模型可能沿用官方起名的习惯回 JSON 对象，此时取其 title 字段。自定义提示词常让
// 模型“先说明再给标题”（如“无法直接修改会话标题……建议手动设置：”后另起一行
// 【MMDD|类型|主题】），此时首个非空行是说明而非标题——优先取独立成行的
// 【】/[] 包裹标题行（允许行首 markdown 标题符）。导出以便测试
export function cleanGeneratedTitle(text) {
  let t = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // 整段包在代码围栏里时先去掉围栏标记（先取行会把“```json”当成标题内容）
  t = t.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  const lines = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  // 标题行判定前剥掉 markdown 外壳（## 标题符、**加粗**、*斜体*、_下划线_、~~删除线~~）
  const unwrap = (s) => s.replace(/^#{1,4}\s*/, '').replace(/^[*_~]+/, '').replace(/[*_~]+$/, '').trim();
  const bracketed = lines.find((s) => /^(?:【[^】]{1,60}】|\[[^\]\n]{1,60}\])$/.test(unwrap(s)));
  let line = bracketed ? unwrap(bracketed) : (lines[0] || '');
  line = line.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '');
  try {
    const doc = JSON.parse(line);
    if (doc && typeof doc.title === 'string') line = doc.title;
  } catch { /* 不是 JSON，按纯文本处理 */ }
  line = line.replace(/^["'「『“]+/, '').replace(/["'」』”]+$/, '');
  line = line.replace(/^\d+[.、)\]]\s*/, '');
  line = line.replace(/[.。!！?？，,;；:：]\s*$/, '');
  line = line.replace(/\s+/g, ' ').trim();
  const chars = [...line];
  if (chars.length > TITLE_GEN_MAX_TITLE) {
    line = chars.slice(0, TITLE_GEN_MAX_TITLE).join('');
    // 截断落在英文单词中间时退到词边界，避免出现半个单词
    if (line.includes(' ')) line = line.slice(0, line.lastIndexOf(' '));
  }
  return line.trim();
}

// zcode-vision 配置校验：只保留已知字段并规范化；出错时返回中文原因。
// 导出以便测试脚本直接驱动。
export function validateVisionConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [null, 'config 必须是对象'];
  if (raw.chainMode !== 'fallback' && raw.chainMode !== 'pipeline') return [null, 'chainMode 只能是 fallback 或 pipeline'];
  if (!Array.isArray(raw.chain) || raw.chain.some((n) => typeof n !== 'string')) return [null, 'chain 必须是代理名数组'];
  if (!Array.isArray(raw.proxies)) return [null, 'proxies 必须是数组'];
  const cfg = {
    // enabled 同 cardUi：显式给值才写键，缺省保持磁盘原值（否则磁盘上显式
    // false 会被一次省略 enabled 的保存覆盖回 true）
    ...(raw.enabled !== undefined ? { enabled: raw.enabled !== false } : {}),
    chainMode: raw.chainMode,
    chain: raw.chain.map((s) => s.trim()).filter(Boolean),
    proxies: [],
    pollMs: clampInt(raw.pollMs, 0, 60000, 3000),
    apiTimeoutMs: clampInt(raw.apiTimeoutMs, 1000, 600000, 120000),
    compressThresholdKB: clampInt(raw.compressThresholdKB, 0, 102400, 1024),
    // 连续失败跳过（0 = 不跳过）；跳过时长（分钟）
    skipAfterFailures: clampInt(raw.skipAfterFailures, 0, 100, 2),
    skipMinutes: clampInt(raw.skipMinutes, 1, 10080, 30),
    // 主模型能看图时的策略：true = 始终走识别代理（双重识别换卡片）；false = 能看图就不拦截；
    // null = 自动（跟随宿主「模型设置」图片开关，zcode-vision ≥1.7.9 语义）。缺省不写键（POST
    // 磁盘合并保留原值）；显式 null 由 POST 合并处删键（面板「自动」选项）
    ...(raw.forceIntercept !== undefined
      ? { forceIntercept: raw.forceIntercept === true ? true : raw.forceIntercept === false ? false : null }
      : {}),
    // 识图卡片展示：只在调用方显式给值时透传（面板开关用）；缺省不写键，
    // 让 POST 的磁盘合并保留原值（zcode-pro 装机缺省 true 的补键逻辑见 GET /vision）
    ...(raw.cardUi !== undefined ? { cardUi: raw.cardUi === true } : {}),
    // interceptMode（tool/inject）同 cardUi：显式给值才透传，缺省保持磁盘原值
    ...(raw.interceptMode !== undefined && ['tool', 'inject'].includes(raw.interceptMode) ? { interceptMode: raw.interceptMode } : {}),
  };
  const names = new Set();
  for (const p of raw.proxies) {
    if (!p || typeof p !== 'object') return [null, '代理必须是对象'];
    const proxy = {};
    // thinking：思考档位，按模型能力下发（zcode-vision ≥1.8 支持；旧版忽略未知键）
    for (const k of ['name', 'baseUrl', 'model', 'apiKey', 'format', 'useProvider', 'prompt', 'thinking']) {
      const v = p[k];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string') return [null, `代理字段 ${k} 必须是字符串`];
      if (k === 'prompt' ? v.length > 20000 : v.length > 500) return [null, `代理字段 ${k} 过长`];
      proxy[k] = v;
    }
    // 单代理超时（毫秒）：0/缺省 = 用全局 apiTimeoutMs；面板没有输入框，但保存时不能弄丢（/vision-proxy edit 可改）
    if (p.timeoutMs !== undefined && p.timeoutMs !== null && p.timeoutMs !== '') {
      proxy.timeoutMs = clampInt(p.timeoutMs, 0, 600000, 0);
    }
    const name = (proxy.name || '').trim();
    if (!name) return [null, '每个代理都需要名称'];
    if (names.has(name)) return [null, `代理名称重复：${name}`];
    names.add(name);
    proxy.name = name;
    if (!(proxy.baseUrl || '').trim() && !(proxy.useProvider || '').trim()) return [null, `代理 ${name} 缺少 baseUrl（或设置 useProvider 跟随供应商）`];
    // 跟随会话（useProvider=session）时允许 model 留空：留空 = 用会话当前模型
    //（zcode-vision ≥1.6.1 支持）；其余情况必须填写
    if (!(proxy.model || '').trim() && proxy.useProvider !== 'session') {
      return [null, `代理 ${name} 缺少 model`];
    }
    if (proxy.baseUrl) proxy.baseUrl = proxy.baseUrl.trim();
    if (proxy.model) proxy.model = proxy.model.trim();
    if (proxy.useProvider) proxy.useProvider = proxy.useProvider.trim();
    if (proxy.format) proxy.format = proxy.format.trim();
    if (proxy.format && proxy.format !== 'openai' && proxy.format !== 'anthropic') {
      return [null, `代理 ${name} 的 format 只能是 openai 或 anthropic`];
    }
    cfg.proxies.push(proxy);
  }
  for (const n of cfg.chain) {
    if (!names.has(n)) return [null, `链中代理“${n}”未在 proxies 里定义`];
  }
  return [cfg, null];
}

// —— zcode-rtk 状态读写（mode / whitelist），与 rtk 插件钩子共用同一文件 ——

function readRtkMode(file) {
  try {
    return readFileSync(file, 'utf8').trim() === 'off' ? 'off' : 'hint';
  } catch {
    return 'hint'; // 钩子默认：文件缺失视为 hint
  }
}

function readRtkWhitelist(file) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  } catch {
    return [];
  }
}

// 白名单校验：只收 name 或 git:name（与钩子的解析规则一致），去重保序。
// 导出以便测试脚本直接驱动。
export function validateRtkWhitelist(raw) {
  if (!Array.isArray(raw)) return { error: 'whitelist 必须是字符串数组' };
  if (raw.length > 200) return { error: '白名单最多 200 条' };
  const seen = new Set();
  const entries = [];
  for (const e of raw) {
    if (typeof e !== 'string' || !/^(git:)?[A-Za-z0-9._-]+$/.test(e)) {
      return { error: `无效的白名单条目：${String(e).slice(0, 50)}` };
    }
    if (!seen.has(e)) { seen.add(e); entries.push(e); }
  }
  return { entries };
}

// 写入 mode 与 whitelist（临时文件 + 改名原子写）。whitelist 为空时删除文件
// （钩子视为未自定义）；文件头带注释说明格式，方便用户直接编辑。
function writeRtkState(dir, { mode, whitelist }) {
  mkdirSync(dir, { recursive: true });
  // 临时名带 pid+随机：钩子进程与面板并发写这两个文件时不共用一个 .tmp
  const pidTmp = (f) => `${f}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const modeFile = join(dir, 'mode');
  const tmp = pidTmp(modeFile);
  writeFileSync(tmp, mode, 'utf8');
  renameSync(tmp, modeFile);
  const wlFile = join(dir, 'whitelist');
  if (whitelist.length === 0) {
    try { unlinkSync(wlFile); } catch { /* 不存在即目标状态 */ }
    return;
  }
  const wlTmp = pidTmp(wlFile);
  writeFileSync(wlTmp, '# rtk 白名单（不压缩直接放行）：每行 name 或 git:name（git 子命令）。删除本文件即恢复默认。\n'
    + whitelist.join('\n') + '\n', 'utf8');
  renameSync(wlTmp, wlFile);
}

// 探测 rtk 安装与版本：先 PATH（execFile 自带 Windows 扩展名解析），
// 再常见安装位置（与 rtk 插件钩子的查找清单一致）。
async function rtkBinaryInfo() {
  const attempt = (cmd) => new Promise((resolveV) => {
    execFile(cmd, ['--version'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      resolveV(err ? null : { binPath: cmd, version: String(stdout || '').trim().split('\n')[0] });
    });
  });
  const direct = await attempt('rtk');
  if (direct) return { installed: true, ...direct };
  // PATH 未命中时按与 rtkFindBin 相同的清单找绝对路径再试
  const bin = rtkFindBin();
  if (bin && bin !== 'rtk') {
    const r = await attempt(bin);
    if (r) return { installed: true, ...r };
  }
  return { installed: false, version: null, binPath: null };
}

// 内置放行清单（钩子 python 里的 GIT_MUTATIONS/PLAIN_MUTATIONS）：从钩子脚本解析，
// 随插件更新自动跟进；面板只读展示。解析失败返回空列表，不影响其他功能。
function readRtkBuiltinWhitelist() {
  const hook = findMarketplaceHook('rtk', join('hooks', 'rtk-pretooluse.sh'));
  if (!hook) return { builtinGit: [], builtinPlain: [] };
  try {
    const src = readFileSync(hook, 'utf8');
    const grab = (name) => {
      const m = new RegExp(name + '\\s*=\\s*\\{([^}]*)\\}').exec(src);
      return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
    };
    return { builtinGit: grab('GIT_MUTATIONS'), builtinPlain: grab('PLAIN_MUTATIONS') };
  } catch {
    return { builtinGit: [], builtinPlain: [] };
  }
}

// —— rtk 本体（独立二进制）的检查更新与升级：GitHub Releases 下载 → sha256 校验 → 原子替换 ——

function rtkFindBin() {
  // 兜底候选按平台给全扩展名：全新安装装到 ~/.local/bin 后 PATH 对运行中的 helper
  // 不可见（需注销重登），必须能按固定位置直接找到，否则面板误报“未安装”
  return findBinFile(
    process.platform === 'win32' ? ['rtk.exe'] : ['rtk'],
    process.platform === 'win32'
      ? [join(homedir(), '.local', 'bin', 'rtk.exe'), join(homedir(), '.cargo', 'bin', 'rtk.exe'),
         join(homedir(), 'miniforge3', 'Scripts', 'rtk.exe'), join(homedir(), 'miniconda3', 'Scripts', 'rtk.exe')]
      : [join(homedir(), '.local', 'bin', 'rtk'), join(homedir(), 'miniforge3', 'bin', 'rtk'),
         '/usr/local/bin/rtk', '/usr/bin/rtk']);
}

// 最新版本探测。两条互补通道，任一成功即用：① 匿名 GitHub API——直连常可用，但
// 走代理时出口 IP 常被限流；② releases/latest 302 的 Location 头——不受速率限制，
// 但 github.com 网页在部分网络直连不通。资产与 checksums 的下载地址按官方命名规则
// 构造。请求复用 webdavRequest（curl 优先、按 proxyScopes 注入代理；无 curl 的精简
// Windows 回退 fetch 直连，代理在那条路径不生效）。
async function rtkLatestInfo() {
  const assetName = rtkAssetName();
  if (!assetName) return { code: 'rtk-update', error: '当前平台不支持自动升级' };
  const mkInfo = (tag) => {
    const base = `https://github.com/rtk-ai/rtk/releases/download/v${tag}`;
    return { tag, assetName, assetUrl: `${base}/${assetName}`, sumsUrl: `${base}/checksums.txt` };
  };
  const proxyUrl = proxyUrlFor('deps');
  const api = await webdavRequest({
    method: 'GET', url: 'https://api.github.com/repos/rtk-ai/rtk/releases/latest',
    proxyUrl, timeoutMs: 12000, headers: ['User-Agent: zcode-pro'],
  });
  if (api.ok && api.httpCode === 200) {
    try {
      const tag = String(JSON.parse(api.body).tag_name || '').replace(/^v/, '');
      if (tag) return mkInfo(tag);
    } catch { /* body 不是 JSON：换重定向通道 */ }
  }
  const redir = await webdavRequest({
    method: 'GET', url: 'https://github.com/rtk-ai/rtk/releases/latest', proxyUrl, timeoutMs: 10000,
  });
  const m = /\/tag\/v?(\d[\w.+-]*)\s*$/.exec(redir.redirectUrl || '');
  if (m) return mkInfo(m[1]);
  return { code: 'rtk-update', error: '查询 GitHub Releases 失败（网络不通或需代理）' };
}

// 按平台/架构选资产文件名（与官方 Release 命名一致）
function rtkAssetName() {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'rtk-aarch64-apple-darwin.tar.gz' : 'rtk-x86_64-apple-darwin.tar.gz';
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'rtk-aarch64-unknown-linux-gnu.tar.gz' : 'rtk-x86_64-unknown-linux-musl.tar.gz';
  if (process.platform === 'win32') return 'rtk-x86_64-pc-windows-msvc.zip';
  return null;
}

let rtkUpgradeJob = null;

export function rtkUpgradeSnapshot() { return upgradeJobSnapshot(rtkUpgradeJob); }

function cancelRtkUpgrade() { return cancelUpgradeJob(rtkUpgradeJob); }

// 启动 rtk 本体升级或安装（后台任务，面板经 GET /rtk/upgrade 轮询）：
// 下载资产与 checksums → sha256 校验 → 解压 → 试运行 → 原子替换旧二进制；
// 未安装时装到 ~/.local/bin（钩子的 rtk 查找清单含该位置，装完钩子立即可用；
// Windows 资产是 zip，用系统自带 bsdtar 解压、PowerShell Get-FileHash 校验，
// 全新安装后把 ~/.local/bin 注册进用户级 PATH，运行中的进程读不到——重启 ZCode 生效）
function startRtkUpgrade() {
  if (rtkUpgradeJob && rtkUpgradeJob.running) return rtkUpgradeSnapshot();
  const j = newUpgradeJob();
  rtkUpgradeJob = j;
  const WIN = process.platform === 'win32';
  void (async () => {
    let dir = null;
    let bin = null;
    try {
      const freshInstall = !rtkFindBin();
      bin = rtkFindBin() || join(homedir(), '.local', 'bin', WIN ? 'rtk.exe' : 'rtk');
      const info = await rtkLatestInfo();
      if (info.code) throw new Error(info.error);
      dir = await mkdtemp(join(tmpdir(), 'rtk-upgrade-'));
      j.output += `下载 ${info.assetName}…\n`;
      const archPath = join(dir, info.assetName);
      await downloadToFile(j, info.assetUrl, archPath, 600000);
      // sha256 校验（checksums.txt 与本机摘要工具；失败即中止，不替换）。
      // Release 没有 checksums.txt：无从校验，直接中止升级，绝不替换未经校验的二进制
      if (!info.sumsUrl) throw new Error('Release 缺少 checksums.txt，无法校验下载文件，已中止升级');
      {
        const sumPath = join(dir, 'checksums.txt');
        await downloadToFile(j, info.sumsUrl, sumPath, 30000);
        const want = readFileSync(sumPath, 'utf8').split('\n')
          .find((l) => l.trim().endsWith(info.assetName))?.trim().split(/\s+/)[0];
        let got = '';
        if (WIN) {
          // 路径包进单引号（内部 ' 写成 ''）：双引号里 $、反引号会被当变量/子表达式求值
          const safeArch = String(archPath).replace(/'/g, "''");
          const local = await execCapture('powershell.exe',
            ['-NoProfile', '-Command', `(Get-FileHash -Algorithm SHA256 -LiteralPath '${safeArch}').Hash`], 60000);
          got = (/[0-9a-fA-F]{64}/.exec(local.output || '') || [''])[0];
        } else {
          const sumCmd = process.platform === 'darwin' ? 'shasum' : 'sha256sum';
          const sumArgs = process.platform === 'darwin' ? ['-a', '256', archPath] : [archPath];
          const local = await execCapture(sumCmd, sumArgs, 30000);
          got = local.ok ? (local.output.split(/\s+/)[0] || '') : '';
        }
        if (!want || !got || want.toLowerCase() !== got.toLowerCase()) {
          throw new Error(`sha256 校验失败（期望 ${want || '?'}，实际 ${got || '?'}）`);
        }
        j.output += 'sha256 校验通过\n';
      }
      // 解压并定位二进制（包内根目录或一级子目录）。Windows 资产是 zip，
      // 系统自带 bsdtar（tar.exe）可直接解，不加 -z
      await jobRun(j, 'tar', WIN ? ['-xf', archPath, '-C', dir] : ['-xzf', archPath, '-C', dir], 60000);
      const exeName = WIN ? 'rtk.exe' : 'rtk';
      let newBin = join(dir, exeName);
      if (!existsSync(newBin)) {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const cand = join(dir, ent.name, exeName);
          if (ent.isDirectory() && existsSync(cand)) { newBin = cand; break; }
        }
      }
      if (!existsSync(newBin)) throw new Error('解压后未找到 rtk 二进制');
      if (!WIN) chmodSync(newBin, 0o755);
      const v = await binVersionOf(newBin);
      if (!v) throw new Error('新版本无法运行（--version 无输出）');
      // 试运行有约 10 秒窗口：期间被取消就别再替换二进制（否则状态显示
      // 已取消又显示升级成功，自相矛盾）
      if (j.canceled) throw new Error('canceled');
      // 放置：全新安装建目录直接放；已有旧文件则原子替换（先挪走，失败可回滚）
      if (freshInstall) mkdirSync(dirname(bin), { recursive: true });
      const backup = bin + '.rtk-old';
      try { rmSync(backup, { force: true }); } catch { /* ignore */ }
      const hadOld = existsSync(bin);
      if (hadOld) renameSync(bin, backup);
      try {
        try {
          renameSync(newBin, bin);
        } catch (renameErr) {
          // 跨文件系统（EXDEV）等 rename 失败：退化为复制（复制再失败由外层 catch 回滚）
          copyFileSync(newBin, bin);
          if (!WIN) chmodSync(bin, 0o755);
        }
      } catch (err) {
        if (hadOld && existsSync(backup)) { try { renameSync(backup, bin); } catch { /* ignore */ } }
        throw err;
      }
      try { if (existsSync(backup)) rmSync(backup, { force: true }); } catch { /* ignore */ }
      j.version = v;
      if (WIN && freshInstall) {
        const inPath = await ensureUserPathEntry(dirname(bin));
        j.output += `已安装 rtk ${v}（${bin}；PATH 需注销重登后对会话生效，插件钩子即时生效）\n`;
        if (!inPath) j.output += '注意：把 ~/.local/bin 写入用户 PATH 失败，钩子不受影响，会话里直接跑 rtk 需手动加 PATH\n';
      } else {
        j.output += freshInstall ? `已安装 rtk ${v}（${bin}）\n` : `已升级到 ${v}\n`;
      }
    } catch (err) {
      if (!j.canceled) j.error = j.timedOut ? '升级超时已终止' : String(err?.stack || err?.message || err);
    } finally {
      j.running = false;
      j.done = true;
      j.kill = null;
      if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  })();
  return rtkUpgradeSnapshot();
}

// 把目录追加进用户级 PATH（HKCU\Environment，Windows）：保持原值类型不展开（REG_EXPAND_SZ
// 里的 %VAR% 引用原样保留），已含该目录则不动。不广播环境变更——运行中的进程读不到，
// 重启 ZCode 后新会话生效（rtk 钩子按固定清单找 rtk，不受 PATH 影响）。
// 注册表读写走 PowerShell 而不是 reg.exe：reg 的输出按系统代码页编码（中文 Windows
// 是 GBK），Node 按 UTF-8 解码会把中文条目弄乱，原样写回就把用户 PATH 写坏了；
// PowerShell 经 .NET 读写值本身不做编码转换，只有控制台输出要固定 UTF-8（同 pickFolder.mjs）。
async function ensureUserPathEntry(dir) {
  const psRead = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)",
    "if ($null -eq $k -or -not ($k.GetValueNames() -contains 'PATH')) { exit 2 }",
    "$v = $k.GetValue('PATH', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    "[Console]::Out.Write([string]($k.GetValueKind('PATH')) + [char]10 + [string]$v)",
  ].join('; ');
  const q = await execCapture('powershell.exe', ['-NoProfile', '-Command', psRead], 15000);
  // 值缺失才新建；读取本身出错一律不动用户 PATH（不能把整份值覆盖没了）
  let kind = 'String';
  let next = dir; // 缺失分支写调用方给的目录，别写死别的路径
  if (q.code !== 2) {
    if (!q.ok) return false;
    const nl = q.output.indexOf('\n');
    const curKind = (nl < 0 ? q.output : q.output.slice(0, nl)).trim();
    if (curKind !== 'String' && curKind !== 'ExpandString') return false; // REG_SZ/REG_EXPAND_SZ 之外的类型不认识，不动它
    const cur = (nl < 0 ? '' : q.output.slice(nl + 1)).trim();
    const norm = (s) => s.replace(/[/\\]+/g, '\\').replace(/\\+$/, '').toLowerCase();
    const expanded = cur.replaceAll('%USERPROFILE%', homedir());
    if (expanded.split(';').some((p) => p && norm(p) === norm(dir))) return true;
    kind = curKind;
    next = cur ? `${cur};${dir}` : dir;
  }
  // 值包进单引号（内部 ' 写成 ''）：$、反引号、$( ) 都不会被当变量/子表达式求值
  const psWrite = [
    "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    `$k.SetValue('PATH', '${next.replace(/'/g, "''")}', [Microsoft.Win32.RegistryValueKind]::${kind})`,
  ].join('; ');
  const r = await execCapture('powershell.exe', ['-NoProfile', '-Command', psWrite], 15000);
  return r.ok;
}

// 在插件缓存里找市场插件的钩子脚本：只认 installed_plugins.json 登记的 installPath。
// 不能按目录扫描：卸载只删“当前指向”的版本目录，缓存里的历史版本目录会残留
// （升级留旧版、GitHub/本地源先后装过等），扫目录会把已卸载的插件误判为已装，
// 面板就不显示安装卡了。本地开发流（install-plugin-local.sh）同样会更新安装记录，兼容。
// 注意只认正式市场 duanluan-zcode-plugins：本地临时市场（如 duanluan-local）装的副本不在查找范围，
// 属预期限制——正式发布从 duanluan-zcode-plugins 安装后即可用。
function findMarketplaceHook(pluginName, hookRelPath) {
  const installedRaw = readJsonFile(join(cliPluginsDir(), 'installed_plugins.json'));
  for (const rec of (installedRaw?.plugins || [])) {
    if (rec?.name !== pluginName || rec?.marketplace !== ZCODE_PLUGINS_MARKETPLACE || !rec.installPath) continue;
    const hook = join(rec.installPath, hookRelPath);
    if (existsSync(hook)) return hook;
  }
  return null;
}

function findVisionHook() {
  return findMarketplaceHook('zcode-vision', join('hooks', 'vision-hook.mjs'));
}

// 读市场插件在 installed_plugins.json 里登记的版本（面板信息卡显示“插件 x.y.z”用）
function installedPluginVersion(pluginName) {
  const installedRaw = readJsonFile(join(cliPluginsDir(), 'installed_plugins.json'));
  const rec = (installedRaw?.plugins || []).find((p) => p?.name === pluginName && p?.marketplace === ZCODE_PLUGINS_MARKETPLACE);
  return rec?.version || null;
}

// —— headroom 配置读写与状态解析（与 headroom-lib.sh 共用 ~/.zcode/headroom.json）——

// 读配置并按插件默认值归一（文件缺失/键非法 → 默认）。导出以便测试脚本直接驱动。
export function readHeadroomConfig(file) {
  const raw = readJsonFile(file);
  const backend = typeof raw?.kompressBackend === 'string' ? raw.kompressBackend.trim() : '';
  const power = typeof raw?.powerSaveCpu === 'string' ? raw.powerSaveCpu.trim() : '';
  return {
    kompressBackend: /^[a-z0-9_]+$/i.test(backend) ? backend : 'auto',
    powerSaveCpu: power === 'battery' || power === 'saver' ? power : 'off',
    powerWatchInterval: clampInt(raw?.powerWatchInterval, 10, 3600, 60),
  };
}

// 写配置：与插件 hr_config_set 同语义——只改这三个键，其余键（hr-join 注册的
// providers/router/instances 等）原样保留，缺键不动对应旧值；三键重盖整文件
// 会把供应商映射丢光，面板一调设置全员 401（插件侧 ADR-0008 修过同款坑）。
// 导出以便测试。
export function writeHeadroomConfig(file, cfg) {
  const cur = readJsonFile(file);
  const out = (cur && typeof cur === 'object' && !Array.isArray(cur)) ? { ...cur } : {};
  for (const k of ['kompressBackend', 'powerSaveCpu', 'powerWatchInterval']) {
    if (cfg[k] !== undefined) out[k] = cfg[k];
  }
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者共用同一 .tmp 撕裂
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); // 配置含供应商凭据，限制本人读写
  renameSync(tmp, file);
}

// —— 本体探测与升级任务的共用机制（headroom 的 pip 与 rtk 的 Releases 下载共用）——

// PATH + 常见安装位置找可执行文件
function findBinFile(names, extraCandidates) {
  const dirs = String(process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const c of [...dirs.flatMap((d) => names.map((n) => join(d, n))), ...extraCandidates]) {
    try { if (existsSync(c)) return c; } catch { /* ignore */ }
  }
  return null;
}

// 执行 --version 并提取首个版本号（原样输出如 "rtk 0.49.0"、"headroom, version 0.37.0"）
// 二进制版本缓存（路径+mtime+size）：--version 要 spawn 进程（headroom 的
// Python CLI 冷启约 600ms），版本只在二进制被升级（mtime/size 变化）时才可能变
const binVersionCache = new Map();
async function binVersionOf(bin) {
  let key = null;
  try {
    const st = statSync(bin);
    key = bin + ':' + st.mtimeMs + ':' + st.size;
  } catch { key = null; }
  if (key && binVersionCache.has(key)) return binVersionCache.get(key);
  const r = await execCapture(bin, ['--version'], 10000);
  const m = /(\d+(?:\.\d+){1,3}(?:[A-Za-z0-9.+-]*)?)/.exec(r.output);
  const v = r.ok && m ? m[1] : null;
  if (key) {
    binVersionCache.set(key, v);
    // 同一路径的旧键失效（防升级后多代堆积）
    for (const k of binVersionCache.keys()) if (k.startsWith(bin + ':') && k !== key) binVersionCache.delete(k);
  }
  return v;
}

// 升级任务快照/创建/停止：任务在 helper 进程内后台执行，面板轮询展示进度
function upgradeJobSnapshot(j) {
  if (!j) return { running: false, done: false, canceled: false };
  return {
    running: j.running,
    done: j.done,
    canceled: j.canceled || false,
    error: j.error || null,
    version: j.version || null,
    latest: j.latest || null,
    upToDate: j.upToDate === true,
    startedAt: j.startedAt,
    output: j.output.length > 4000 ? j.output.slice(-4000) : j.output,
  };
}

function newUpgradeJob() {
  return { running: true, done: false, canceled: false, timedOut: false, error: null, version: null, latest: null, upToDate: false, output: '', startedAt: Date.now(), kill: null };
}

// 停止进行中的升级（SIGKILL 当前子进程；任务随即以 canceled 收尾，不算失败）
function cancelUpgradeJob(job) {
  if (job && job.running) {
    job.canceled = true;
    try { job.kill && job.kill(); } catch { /* ignore */ }
  }
  return upgradeJobSnapshot(job);
}

// 升级任务的可取消子进程执行：输出喂给任务对象供面板轮询，环境按用途注入代理
function jobRun(j, cmd, args, timeoutMs, scope = 'deps', extraEnv = {}, spawnOptions = {}) {
  return new Promise((resolveRun, rejectRun) => {
    if (j.canceled) { rejectRun(new Error('canceled')); return; }
    const child = spawn(cmd, args, { ...spawnOptions, env: { ...process.env, ...proxyEnv({}, scope), ...extraEnv }, windowsHide: true });
    j.kill = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
    const feed = (d) => { j.output = (j.output + d.toString()).slice(-65536); };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    const timer = setTimeout(() => {
      j.timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); j.kill = null; rejectRun(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      j.kill = null;
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${cmd} 退出码 ${code}`));
    });
  });
}

// rtk 资产/校验和下载：有 curl 时经子进程下载（jobRun 注入 deps 代理并提供取消
// 与超时；-f 让 HTTP 错误直接失败，不会把错误页写成文件，此路径无百分比进度）。
// 无 curl 的精简 Windows 用 node fetch 流式写文件兜底：进度按 5% 一档喂给升级
// 任务，j.canceled 时立即中止（fetch 不读代理环境变量，配了代理又无 curl 的机器
// 在这条路径只能直连——与 WebDAV 同步的 fetch 兜底同一限制）
async function downloadToFile(j, url, dest, timeoutMs = 600000) {
  const curl = findCurl();
  if (curl) {
    await jobRun(j, curl,
      ['-fsSL', '--connect-timeout', '20', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-o', dest, url],
      timeoutMs);
    return;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = createWriteStream(dest);
  // 写盘错误必须有人接（磁盘满/杀软锁文件）：无人订阅的 error 事件直接崩进程，
  // 挂在 drain 等待上时还会永久不返回、升级任务卡死
  let outErr = null;
  out.on('error', (e) => { outErr = e; });
  let got = 0;
  let lastPct = -1;
  try {
    for await (const chunk of res.body) {
      if (j.canceled) throw new Error('canceled');
      if (outErr) throw outErr;
      if (!out.write(chunk)) {
        await new Promise((r) => {
          const done = () => { out.off('drain', done); out.off('error', done); r(); };
          out.once('drain', done);
          out.once('error', done); // 出错也解除等待，别永久挂起
        });
        if (outErr) throw outErr;
      }
      got += chunk.length;
      if (total > 0) {
        const pct = Math.floor((got / total) * 100);
        if (pct >= lastPct + 5) { lastPct = pct; j.output += `下载中 ${pct}%\n`; }
      }
    }
    if (outErr) throw outErr;
    await new Promise((resolve, reject) => { out.end(resolve); out.once('error', reject); });
  } catch (err) {
    try { out.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

// headroom 程序探测：镜像钩子 hr_find_headroom 的查找清单（PATH + 常见安装位置）
function headroomFindBin() {
  // Windows 兜底：pip 的 console script 落在各 Python 环境的 Scripts 目录（.exe），
  // Scripts 目录不一定在桌面应用的 PATH 里
  if (process.platform === 'win32') {
    const home = homedir();
    const pfRoots = [...new Set([process.env.PROGRAMFILES || 'C:\\Program Files', 'C:\\Program Files', 'C:\\ProgramFiles'])];
    const extra = [
      join(home, '.local', 'bin', 'headroom.exe'),
      join(home, 'miniforge3', 'Scripts', 'headroom.exe'),
      join(home, 'miniconda3', 'Scripts', 'headroom.exe'),
      join(home, 'anaconda3', 'Scripts', 'headroom.exe'),
    ];
    for (const pf of pfRoots) {
      extra.push(join(pf, 'miniforge3', 'Scripts', 'headroom.exe'), join(pf, 'miniconda3', 'Scripts', 'headroom.exe'));
      for (const v of ['313', '312', '311']) extra.push(join(pf, `Python${v}`, 'Scripts', 'headroom.exe'));
    }
    return findBinFile(['headroom.exe'], extra);
  }
  return findBinFile(['headroom'],
    [join(homedir(), '.local', 'bin', 'headroom'), join(homedir(), 'miniforge3', 'bin', 'headroom'),
     join(homedir(), '.cargo', 'bin', 'headroom'), '/usr/local/bin/headroom', '/usr/bin/headroom']);
}

async function headroomBinaryInfo() {
  const binPath = headroomFindBin();
  if (!binPath) return { installed: false, binPath: null, version: null };
  return { installed: true, binPath, version: await binVersionOf(binPath) };
}

// 通用命令执行（headroom 本体的 pip 检查/升级等），输出合并 stdout+stderr，
// 环境按用途注入代理（默认 deps：headroom/rtk；CLI 的市场命令走 runNodeScript，
// 市场回退克隆的 git 操作走这里，scope 传 plugins）
function execCapture(cmd, args, timeoutMs = 30000, scope = 'deps', extraEnv = {}, spawnOptions = {}) {
  return new Promise((resolveRun) => {
    execFile(cmd, args, { ...spawnOptions, timeout: timeoutMs, env: { ...process.env, ...proxyEnv({}, scope), ...extraEnv }, windowsHide: true }, (err, stdout, stderr) => {
      resolveRun({
        ok: !err,
        code: err ? (err.code ?? 'error') : 0,
        error: err ? err.message : null,
        output: `${stdout || ''}${stderr && stderr.trim() ? `${stdout ? '\n' : ''}${stderr.trim()}` : ''}`.trim(),
      });
    });
  });
}

// headroom 本体（pip 安装）的升级通道：控制台脚本 shebang 指向安装它的 Python
// 解释器，检查更新与升级都通过该环境的 pip 执行（尊重用户 pip 源配置）。

// Windows 的 pip 控制台脚本 exe 里同样带着解释器路径：distlib 生成时把 shebang 行
// （#!<python.exe 路径>，路径带空格时套引号）接在启动器 PE 后面、脚本 zip 前面
// （pip 内嵌的 distlib.scripts.ScriptMaker._write_script 就是这么拼的）。按这行定位
// 比按目录推导可靠：pipx 复制的 exe、uv 工具环境的入口、pip --user 的脚本目录都带它
export function winExeShebangPython(binPath) {
  try {
    const buf = readFileSync(binPath).subarray(0, 1 << 19); // shebang 紧跟启动器 PE，读前 512KB 足够
    const text = buf.toString('latin1');
    const re = /#!\s*"?([^"\r\n]*?python[^"\r\n]*?\.exe)"?/gi;
    for (let hit = re.exec(text); hit; hit = re.exec(text)) {
      const py = hit[1].trim();
      if (py && existsSync(py)) return py;
    }
    return null;
  } catch {
    return null;
  }
}

function headroomPythonOf(binPath) {
  if (process.platform === 'win32') {
    // 内嵌 shebang 优先；读不出来再从所在目录推导——
    // Scripts\headroom.exe → 同环境根目录的 python.exe
    const embedded = winExeShebangPython(binPath);
    if (embedded) return embedded;
    const dir = dirname(binPath);
    if (basename(dir).toLowerCase() === 'scripts') {
      const py = join(dirname(dir), 'python.exe');
      if (existsSync(py)) return py;
    }
    const sibling = join(dir, 'python.exe');
    if (existsSync(sibling)) return sibling;
    return null;
  }
  // POSIX：读脚本的 shebang 行
  try {
    const first = (readFileSync(binPath, 'utf8').split('\n')[0] || '').trim();
    const m = /^#!\s*(.*python\S*)/.exec(first);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

// 去哪个 Python 里查 headroom 发行版：按把握从大到小列候选，调用方逐个验证。
// Windows 上内嵌 shebang 和目录推导都可能落空（uv/pipx 的便携入口、独立打包的 exe），
// 这时把 PATH 与常见安装位置的 Python 也列进来。只认实际查到 headroom 发行版的那个——
// 随手拿一个没装 headroom 的 Python 去查，会报出“未找到 pip 发行版”这种假错
function headroomPythonCandidates(binPath) {
  const out = [];
  const add = (py) => { if (py && !out.includes(py)) out.push(py); };
  add(headroomPythonOf(binPath));
  if (process.platform === 'win32') {
    for (const p of winPythonAll()) add(p);
  }
  return out;
}

// 找到 headroom 所属的 pip 发行版（发行版名未必是 headroom，如 headroom-ai）
const HEADROOM_DIST_PY = [
  'import importlib.metadata as m',
  'for d in m.distributions():',
  "    n = d.metadata['Name'] or ''",
  "    if 'headroom' in n.lower() or any(str(f).startswith('headroom') for f in (d.files or ())):",
  "        print(n + '\\t' + d.version); break",
].join('\n');

// Windows：PATH 与常见安装位置里的 Python 候选（PATH 在前，顺序即优先级）
function winPythonSearchPaths() {
  const home = homedir();
  const pfRoots = [...new Set([process.env.PROGRAMFILES || 'C:\\Program Files', 'C:\\Program Files', 'C:\\ProgramFiles'])];
  const paths = String(process.env.PATH || '').split(delimiter).filter(Boolean).map((d) => join(d, 'python.exe'));
  paths.push(
    join(home, 'miniforge3', 'python.exe'),
    join(home, 'miniconda3', 'python.exe'),
    join(home, 'anaconda3', 'python.exe'),
  );
  for (const pf of pfRoots) {
    paths.push(join(pf, 'miniforge3', 'python.exe'), join(pf, 'miniconda3', 'python.exe'));
    for (const v of ['313', '312', '311']) paths.push(join(pf, `Python${v}`, 'python.exe'));
  }
  return [...new Set(paths)];
}

// 现存的 Python 全集：上面那份再加上 uv 工具环境里的——headroom 经 uv tool 安装时
// 就住在这种 venv 里（工具目录按包名各建一个 venv，只能整个扫一遍）
function winPythonAll() {
  const home = homedir();
  const paths = winPythonSearchPaths();
  for (const root of [join(home, '.local', 'share', 'uv', 'tools'), join(process.env.LOCALAPPDATA || '', 'uv', 'tools')]) {
    try { for (const d of readdirSync(root)) paths.push(join(root, d, 'Scripts', 'python.exe')); } catch { /* 目录不存在 */ }
  }
  return paths.filter((p) => { try { return existsSync(p); } catch { return false; } });
}

// 本体未装时的全新安装通道：找可用的 Python（PATH + 常见安装位置），
// 用官方发行版 headroom-ai[all] 走同一套 pip 升级任务
function headroomFallbackPython() {
  if (process.platform === 'win32') {
    for (const p of winPythonSearchPaths()) { try { if (existsSync(p)) return p; } catch { /* ignore */ } }
    return null;
  }
  return findBinFile(['python3', 'python'],
    ['/usr/bin/python3', '/usr/local/bin/python3', join(homedir(), '.local', 'bin', 'python3')]);
}

// 检查更新与升级都走 <py> -m pip：uv 工具环境（uv tool 装的 headroom 就住在里面）
// 默认不带 pip，先用 ensurepip 补上（venv 自带该模块）；补不上就报明确错误，
// 别让检查/升级端各自报一句“没有 pip”
const pipEnsured = new Set();
const pipEnsuring = new Map();
export async function ensurePip(py, label = 'headroom') {
  if (pipEnsured.has(py)) return { ok: true };
  if (pipEnsuring.has(py)) return pipEnsuring.get(py);
  const pending = (async () => {
    const probe = await execCapture(py, ['-m', 'pip', '--version'], 10000);
    if (probe.ok) { pipEnsured.add(py); return { ok: true }; }
    const ins = await execCapture(py, ['-m', 'ensurepip'], 60000);
    if (ins.ok) { pipEnsured.add(py); return { ok: true }; }
    return { ok: false, error: `${label} 所在 Python 环境缺少 pip，自动安装 pip 失败: ` + (ins.output || ins.error || '').split('\n')[0] };
  })();
  pipEnsuring.set(py, pending);
  try { return await pending; } finally { pipEnsuring.delete(py); }
}

async function headroomPipChannel() {
  const bin = headroomFindBin();
  if (!bin) {
    const py = headroomFallbackPython();
    if (!py) return { code: 'headroom-update', error: '未找到 headroom 程序，也未找到可用的 Python（全新安装需要 Python ≥ 3.10）' };
    return { py, dist: 'headroom-ai[all]', current: null, freshInstall: true };
  }
  // 候选 Python 逐个查 headroom 所属的 pip 发行版（发行版名未必是 headroom，如 headroom-ai），
  // 只认查到了的那个环境
  let firstFail = '';
  const tried = [];
  for (const py of headroomPythonCandidates(bin)) {
    tried.push(py);
    const r = await execCapture(py, ['-c', HEADROOM_DIST_PY], 20000);
    if (r.ok && r.output.includes('\t')) {
      const [dist, current] = r.output.split('\n')[0].split('\t');
      const ep = await ensurePip(py);
      if (!ep.ok) return { code: 'headroom-update', error: ep.error };
      return { py, dist, current };
    }
    if (!firstFail) firstFail = (r.output || r.error || '').split('\n')[0];
  }
  if (!tried.length) return { code: 'headroom-update', error: '无法确定 headroom 的 Python 安装来源（不是 pip 控制台脚本）' };
  return { code: 'headroom-update', error: '未找到 headroom 的 pip 发行版: ' + firstFail };
}

// headroom 本体升级任务：pip install 后台执行，输出累积到任务对象供面板轮询。
// 大包下载可持续数分钟——同步等待 HTTP 会把按钮卡在“升级中”且关弹窗即失联；
// 任务状态存在 helper 进程内，重开弹窗可恢复显示。
let headroomUpgradeJob = null;

export function headroomUpgradeSnapshot() { return upgradeJobSnapshot(headroomUpgradeJob); }

function cancelHeadroomUpgrade() { return cancelUpgradeJob(headroomUpgradeJob); }

// 启动升级（已在跑则直接返回现状快照）；pip 正常结束后自动重取本体版本
function startHeadroomUpgrade(channel, mirrorArgs = []) {
  if (headroomUpgradeJob && headroomUpgradeJob.running) return headroomUpgradeSnapshot();
  const j = newUpgradeJob();
  headroomUpgradeJob = j;
  void (async () => {
    try {
      await jobRun(j, channel.py, ['-m', 'pip', 'install', '--upgrade', channel.dist, ...mirrorArgs], 10 * 60 * 1000);
      const bin = headroomFindBin();
      if (bin) j.version = await binVersionOf(bin);
      // 全新安装装完就拉起代理（ensure：已在跑则不动），不然要等下次会话启动的
      // 插件钩子或手动点启动。只在装完后做：升级时代理多半在跑，用户主动停掉
      // 代理后再升级也不该被顺手拉起。钩子结果并进任务输出：没拉起时能从
      // 面板/日志看到原因（锁跳过、找不到程序等），不再静默吞掉
      if (channel.freshInstall) {
        const er = await runHeadroomHook(['ensure'], 30000).catch((e) => ({ ok: false, output: String(e?.message || e) }));
        const line = er ? (er.output || er.error || '') : '';
        if (line) j.output = (j.output + `\n[ensure] ${er.ok ? 'ok' : 'fail'}: ${line}`).slice(-65536);
      }
    } catch (err) {
      // 手动停止（canceled）不算失败；超时给出明确提示而非裸退出码
      if (!j.canceled) j.error = j.timedOut ? '升级超时（10 分钟）已终止' : String(err?.message || err);
    } finally {
      j.running = false;
      j.done = true;
      j.kill = null;
    }
  })();
  return headroomUpgradeSnapshot();
}

// —— ZCode Pro 自身更新：按安装方式调用 npm / pip / AUR 助手 / 重装脚本 ——
// 安装方式按运行中的 helper.mjs 所在路径识别；都不是（仓库直接运行、手动拷贝到
// 别处等）只提示用户自行更新，不猜也不动用户的包管理器。
const SELF_REPO = 'duanluan/zcode-pro';

function selfModuleFile() {
  return fileURLToPath(import.meta.url);
}

function selfInstallMethod() {
  return installMethodFromPath(selfModuleFile());
}

function selfInstallRoot() {
  return resolve(dirname(selfModuleFile()), '..', '..');
}

function selfPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(selfInstallRoot(), 'package.json'), 'utf8'));
    const v = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    return isVersionString(v) ? v : '';
  } catch { return ''; }
}

async function selfCurrentVersion(method = selfInstallMethod()) {
  // AUR 包目前没有把 package.json 装进 /usr/lib/zcode-pro，版本号从 pacman 查
  if (method === 'aur') {
    const pacman = findBinFile(['pacman'], ['/usr/bin/pacman', '/usr/local/bin/pacman']);
    if (pacman) {
      const r = await execCapture(pacman, ['-Q', 'zcode-pro'], 5000, 'none');
      const v = r.ok ? parsePacmanVersion(r.output) : '';
      if (v && isVersionString(v)) return v;
    }
  }
  return selfPackageVersion() || VERSION;
}

function selfLastLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] || '';
}

// 错误信息回显到页面/提示：抹掉主目录前缀，别把本机路径结构带出去
function selfErrText(err) {
  return redactHomePath(String(err?.message || err), homedir());
}

// 与 headroom 的 pip 通道同规则：简体中文界面走清华 PyPI 镜像（默认源国内慢），
// 但开着代理时不走镜像，避免两边互相拖慢。
function selfPipMirrorArgs(lang = '') {
  const pipViaProxy = activeProxyScopes.deps === true && !!effectiveProxyUrl();
  return /^zh/i.test(String(lang || '')) && !pipViaProxy
    ? ['-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'] : [];
}

const SELF_PY_PROBE = [
  'import os, sys',
  'try:',
  '    import zcode_pro',
  'except Exception:',
  '    sys.exit(1)',
  'try:',
  '    import site',
  '    usersite = site.getusersitepackages()',
  'except Exception:',
  '    usersite = ""',
  'if usersite:',
  '    usersite = os.path.realpath(usersite)',
  `print("${PY_PROBE_MARK}" + sys.executable + "\\t" + os.path.realpath(zcode_pro.__file__) + "\\t" + usersite)`,
].join('\n');

let selfPythonCache = '';
let selfPythonPending = null;
let selfPythonUserSite = false;

// 找安装 zcode-pro 的 Python 解释器：从路径推导环境根目录，再用导入
// zcode_pro 的实际位置核对，找不到返回空串（不猜一个别的 Python）。
// 同一时刻的并发请求共用一次探测，避免两个请求同时跑 ensurepip。
function selfFindPython() {
  if (selfPythonCache) return Promise.resolve(selfPythonCache);
  if (!selfPythonPending) {
    selfPythonPending = selfFindPythonByProbe().finally(() => { selfPythonPending = null; });
  }
  return selfPythonPending;
}

async function selfFindPythonByProbe() {
  const layout = pypiLayoutFromPath(selfModuleFile());
  if (!layout) return '';
  const candidates = [];
  const add = (p) => { if (p && !candidates.includes(p)) candidates.push(p); };
  if (process.platform === 'win32') {
    add(join(layout.prefix, 'python.exe'));
    add(join(layout.prefix, 'Scripts', 'python.exe'));
    if (layout.pyVersion) add(join(layout.prefix, `python${layout.pyVersion}.exe`));
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || process.env.PROGRAMFILES || '';
    if (layout.winPythonTag) {
      add(join(localAppData, 'Programs', 'Python', `Python${layout.winPythonTag}`, 'python.exe'));
      if (programFiles) add(join(programFiles, `Python${layout.winPythonTag}`, 'python.exe'));
    }
    const addPythonDirs = (base) => {
      try {
        for (const name of readdirSync(base)) {
          if (/^Python\d+$/i.test(name)) add(join(base, name, 'python.exe'));
        }
      } catch { /* 目录不存在 */ }
    };
    addPythonDirs(join(localAppData, 'Programs', 'Python'));
    addPythonDirs(join(localAppData, 'Programs'));
    if (programFiles) addPythonDirs(programFiles);
    for (const p of winPythonSearchPaths()) add(p);
    for (const p of winPythonAll()) add(p);
  } else if (layout.pyVersion) {
    add(join(layout.prefix, 'bin', `python${layout.pyVersion}`));
    add(join(layout.prefix, 'bin', 'python3'));
    add(join(layout.prefix, 'bin', 'python'));
    if (process.platform === 'darwin') {
      add(`/opt/homebrew/bin/python${layout.pyVersion}`);
      add(`/Library/Frameworks/Python.framework/Versions/${layout.pyVersion}/bin/python${layout.pyVersion}`);
    }
    add(`python${layout.pyVersion}`);
    add(`/usr/bin/python${layout.pyVersion}`);
    add(`/usr/local/bin/python${layout.pyVersion}`);
    add('python3');
    add('python');
  } else {
    add(join(layout.prefix, 'bin', 'python3'));
    add(join(layout.prefix, 'bin', 'python'));
    add('/usr/bin/python3');
    add('/usr/local/bin/python3');
    add('python3');
    add('python');
  }
  const wantRoot = `${layout.packageRoot.replace(/\\/g, '/')}/`.toLowerCase();
  for (const py of candidates) {
    // 绝对路径先看存不存在，避免为每个候选都 spawn 一次
    if ((py.includes('/') || py.includes('\\')) && !existsSync(py)) continue;
    const r = await execCapture(py, ['-c', SELF_PY_PROBE], 15000, 'none');
    if (!r.ok) continue;
    // execCapture 把 stderr 拼在 stdout 后面，按固定前缀找那一行，别取最后一行
    const parsed = parsePyProbeOutput(r.output);
    if (!parsed) continue;
    const exe = parsed.exe;
    const file = parsed.file.replace(/\\/g, '/').toLowerCase();
    if (!exe || !file.startsWith(wantRoot)) continue;
    const ep = await ensurePip(exe, 'zcode-pro');
    if (!ep.ok) throw new Error(ep.error);
    selfPythonUserSite = isUserSiteInstall(layout.packageRoot, parsed.userSite || '');
    selfPythonCache = exe;
    return exe;
  }
  return '';
}

function selfNpmBinary() {
  const prefix = npmPrefixFromPath(selfModuleFile());
  const first = [];
  if (process.platform === 'win32') {
    if (prefix) first.push(join(prefix, 'npm.cmd'));
  } else if (prefix) {
    first.push(join(prefix, 'bin', 'npm'));
  }
  for (const c of first) {
    try { if (existsSync(c)) return { bin: c, prefix }; } catch { /* ignore */ }
  }
  const pf = process.env.ProgramFiles || process.env.PROGRAMFILES;
  const extra = process.platform === 'win32'
    ? [pf && join(pf, 'nodejs', 'npm.cmd'), 'C:\\Program Files\\nodejs\\npm.cmd'].filter(Boolean)
    : ['/usr/local/bin/npm', '/usr/bin/npm'];
  const bin = findBinFile(process.platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm'], extra);
  return { bin, prefix };
}

// Windows 的 npm.cmd 不能直接 spawn：优先用同目录的 node.exe 跑 npm-cli.js；
// 退而用当前 ZCode 的 Node 运行时跑它；都没有时再经 cmd.exe 执行。
// POSIX 的 npm 脚本 shebang 是 `#!/usr/bin/env node`，桌面启动时 PATH 里可能
// 没有 node（nvm 等常只在 shell 配置里）：优先找到 npm-cli.js 用对应环境 node 跑。
function selfNpmInvocation(args) {
  const { bin, prefix } = selfNpmBinary();
  if (!bin) return null;
  if (process.platform === 'win32') {
    if (/\.(?:cmd|bat)$/i.test(bin)) {
      const dir = dirname(bin);
      const npmCli = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (existsSync(npmCli)) {
        const nodeExe = join(dir, 'node.exe');
        if (existsSync(nodeExe)) return { cmd: nodeExe, args: [npmCli, ...args], extraEnv: {} };
        return { cmd: process.execPath, args: [npmCli, ...args], extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
      }
      const comspec = process.env.ComSpec || 'cmd.exe';
      // cmd /s /c 会剥掉最外层引号，整条命令再套一层引号；参数里的引号交给 quoteCmdArg
      const cmdline = `"${[bin, ...args].map(quoteCmdArg).join(' ')}"`;
      return {
        cmd: comspec, args: ['/d', '/s', '/c', cmdline], extraEnv: {},
        spawnOptions: { windowsVerbatimArguments: true },
      };
    }
    return { cmd: bin, args, extraEnv: {} };
  }
  let npmCli = '';
  let root = prefix;
  try {
    const real = realpathSync(bin);
    if (basename(real).toLowerCase() === 'npm-cli.js' && existsSync(real)) {
      npmCli = real;
      const m = /^(.*)\/lib\/node_modules\/npm\/bin\/npm-cli\.js$/.exec(real.replace(/\\/g, '/'));
      if (m) root = m[1];
    }
  } catch { /* ignore */ }
  if (!npmCli && prefix) {
    const c = join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(c)) { npmCli = c; root = prefix; }
  }
  if (!npmCli) {
    const c = join(dirname(bin), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(c)) { npmCli = c; root = resolve(dirname(bin), '..'); }
  }
  if (npmCli) {
    const nodeCandidates = [];
    if (root) nodeCandidates.push(join(root, 'bin', 'node'));
    nodeCandidates.push(join(dirname(bin), 'node'));
    const nodeBin = nodeCandidates.find((p) => { try { return existsSync(p); } catch { return false; } })
      || findBinFile(['node'], ['/usr/local/bin/node', '/usr/bin/node']);
    if (nodeBin) return { cmd: nodeBin, args: [npmCli, ...args], extraEnv: {} };
    return { cmd: process.execPath, args: [npmCli, ...args], extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { cmd: bin, args, extraEnv: {} };
}

async function selfNpmLatest() {
  const inv = selfNpmInvocation(['view', 'zcode-pro', 'version']);
  if (!inv) throw new Error('未找到 npm，无法检查更新');
  const r = await execCapture(inv.cmd, inv.args, 45000, 'deps', inv.extraEnv, inv.spawnOptions || {});
  if (!r.ok) throw new Error('查询 npm 可用版本失败: ' + (selfLastLine(r.output) || r.error || '未知错误'));
  const v = parseNpmVersion(r.output);
  if (!v) throw new Error('npm 没有返回 zcode-pro 的版本号');
  return v;
}

async function selfPypiLatest(py, lang = '') {
  const r = await execCapture(py, ['-m', 'pip', 'index', 'versions', 'zcode-pro', ...selfPipMirrorArgs(lang)], 45000, 'deps');
  if (!r.ok) throw new Error('查询 pip 可用版本失败: ' + (selfLastLine(r.output) || r.error || '未知错误'));
  const v = parsePipLatestVersion(r.output);
  if (!v) throw new Error('pip 没有返回 zcode-pro 的可用版本');
  return v;
}

async function selfGithubLatestTag(repo) {
  const proxyUrl = proxyUrlFor('deps');
  const api = await webdavRequest({
    method: 'GET', url: `https://api.github.com/repos/${repo}/releases/latest`,
    proxyUrl, timeoutMs: 12000, headers: ['User-Agent: zcode-pro'],
  });
  if (api.ok && api.httpCode === 200) {
    try {
      const tag = normalizeTagVersion(JSON.parse(api.body)?.tag_name);
      if (tag) return tag;
    } catch { /* body 不是 JSON：换重定向通道 */ }
  }
  const redir = await webdavRequest({
    method: 'GET', url: `https://github.com/${repo}/releases/latest`, proxyUrl, timeoutMs: 10000,
  });
  const m = /\/tag\/([^/?#\s]+)\s*$/.exec(redir.redirectUrl || '');
  if (m) {
    let raw = m[1];
    try { raw = decodeURIComponent(raw); } catch { /* 已是普通字符串 */ }
    const tag = normalizeTagVersion(raw);
    if (tag) return tag;
  }
  throw new Error('查询 GitHub Releases 失败（网络不通或需代理）');
}

async function selfAurLatestVersion() {
  const r = await webdavRequest({
    method: 'GET', url: 'https://aur.archlinux.org/rpc/?v=5&type=info&arg%5B%5D=zcode-pro',
    proxyUrl: proxyUrlFor('deps'), timeoutMs: 15000, headers: ['User-Agent: zcode-pro'],
  });
  if (!r.ok || r.httpCode !== 200) throw new Error('查询 AUR 版本失败（网络不通或需代理）');
  const v = parseAurVersion(r.body);
  if (v) return v;
  throw new Error('AUR 没有返回有效的 zcode-pro 版本');
}

async function selfLatestVersion(method, lang = '') {
  if (method === 'npm') return selfNpmLatest();
  if (method === 'pypi') {
    const py = await selfFindPython();
    if (!py) throw new Error('未找到安装 zcode-pro 的 Python 环境');
    return selfPypiLatest(py, lang);
  }
  if (method === 'aur') return selfAurLatestVersion();
  // 脚本安装与未识别安装方式都查 GitHub 最新 tag（zcode-pro 的版本号与 tag 一致）
  return selfGithubLatestTag(SELF_REPO);
}

async function selfCheckUpdate(lang = '') {
  const method = selfInstallMethod();
  try {
    const current = await selfCurrentVersion(method);
    const latest = await selfLatestVersion(method, lang);
    return { status: 200, payload: { ok: true, method, current, latest, upToDate: !isNewerVersion(latest, current) } };
  } catch (err) {
    return { status: 500, payload: { ok: false, code: 'self-update-check', error: selfErrText(err) } };
  }
}

function selfAurHelper() {
  for (const name of ['yay', 'paru']) {
    const bin = findBinFile([name], [`/usr/bin/${name}`, `/usr/local/bin/${name}`]);
    if (bin) return bin;
  }
  return null;
}

async function selfPreflightUpdater(method) {
  if (!method) return { code: 'self-update-manual', error: '无法识别 ZCode Pro 的安装方式，请自行更新' };
  if (method === 'npm') {
    if (!selfNpmInvocation(['--version'])) {
      return { code: 'self-update', error: '未找到 npm，请手动更新：npm install -g zcode-pro' };
    }
    return {};
  }
  if (method === 'pypi') {
    const py = await selfFindPython();
    if (!py) return { code: 'self-update', error: '未找到安装 zcode-pro 的 Python 环境，请手动更新：pip install --upgrade zcode-pro' };
    return { py, pyUser: selfPythonUserSite };
  }
  if (method === 'aur') {
    const helper = selfAurHelper();
    if (!helper) return { code: 'self-update', error: '未找到 AUR 助手（yay / paru），请手动更新：yay -S zcode-pro' };
    return { helper };
  }
  if (method === 'script') return {};
  return { code: 'self-update-manual', error: '无法识别 ZCode Pro 的安装方式，请自行更新' };
}

// 脚本安装的自更新：下载对应版本的源码包，解压后按 install.sh 的清单替换安装根
// 目录里的程序文件；先从安装根里把旧文件移到临时备份，复制成功再删备份，失败还原。
// 源码包要完整、版本号要和目标一致，确认无误后才动现有安装。
const SELF_SCRIPT_FILES = ['bin', 'src', 'hooks', 'dist', 'cli.mjs', 'package.json', 'LICENSE'];
const SELF_SCRIPT_REQUIRED_DIRS = ['bin', 'src', 'hooks', 'dist'];
const SELF_SCRIPT_REQUIRED_FILES = ['cli.mjs', 'package.json', 'LICENSE', 'dist/inject.js', 'hooks/stop-hook.mjs', 'src/host/helper.mjs'];

function selfLstat(p) {
  try { return lstatSync(p); } catch { return null; }
}

// 核验解压出来的源码包：必需条目齐全、类型正确，整棵树里不能有符号链接或特殊文件
//（tar 解压后原样复制到安装目录，符号链接会把安装目录里的文件指到别处）
export function selfVerifyScriptPackage(srcRoot, platform = process.platform) {
  const missing = [];
  const unsafe = [];
  const relOf = (p) => String(p).slice(String(srcRoot).length + 1).replace(/\\/g, '/');
  const walk = (dir) => {
    let names;
    try { names = readdirSync(dir); } catch { unsafe.push(relOf(dir)); return; }
    for (const name of names) {
      const p = join(dir, name);
      const st = selfLstat(p);
      if (!st) { missing.push(relOf(p)); continue; }
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) { unsafe.push(relOf(p)); continue; }
      if (st.isDirectory()) walk(p);
    }
  };
  for (const rel of SELF_SCRIPT_REQUIRED_DIRS) {
    const st = selfLstat(join(srcRoot, rel));
    if (!st) missing.push(rel);
    else if (st.isSymbolicLink() || !st.isDirectory()) unsafe.push(rel);
    else walk(join(srcRoot, rel));
  }
  // Windows 开始菜单快捷方式经 wscript 跑 bin/zcode-pro.vbs 再调 .cmd，两个都必需
  const launchers = platform === 'win32'
    ? ['bin/zcode-pro.cmd', 'bin/zcode-pro.vbs']
    : ['bin/zcode-pro'];
  for (const rel of [...SELF_SCRIPT_REQUIRED_FILES, ...launchers]) {
    const st = selfLstat(join(srcRoot, rel));
    if (!st) missing.push(rel);
    else if (st.isSymbolicLink() || !st.isFile()) unsafe.push(rel);
  }
  const miss = [...new Set(missing)];
  const bad = [...new Set(unsafe)];
  return { ok: !miss.length && !bad.length, missing: miss, unsafe: bad };
}

async function selfUpdateScriptInstall(j, latest) {
  if (j.canceled) throw new Error('canceled');
  const version = normalizeTagVersion(latest);
  if (!version) throw new Error('无法确定最新版本号');
  const work = await mkdtemp(join(tmpdir(), 'zcodepro-self-update-'));
  try {
    const tarball = join(work, 'source.tar.gz');
    // 优先下载 release 里的源码包（CDN 快）；没有该附件时退回 tag 源码压缩包
    const urls = [
      `https://github.com/${SELF_REPO}/releases/download/v${version}/zcode-pro-${version}.tar.gz`,
      `https://github.com/${SELF_REPO}/archive/refs/tags/v${version}.tar.gz`,
    ];
    let downloaded = false;
    let lastErr = null;
    for (const url of urls) {
      if (j.canceled) throw new Error('canceled');
      j.timedOut = false; // 上一个地址超时不算本次超时
      j.output += `下载 ${url}\n`;
      try {
        await downloadToFile(j, url, tarball, 5 * 60 * 1000);
        downloaded = true;
        break;
      } catch (err) {
        if (j.canceled) throw err;
        lastErr = err;
        try { rmSync(tarball, { force: true }); } catch { /* ignore */ }
        j.output += '下载失败，换下一个地址重试…\n';
      }
    }
    if (!downloaded) throw lastErr || new Error('下载更新包失败');
    if (j.canceled) throw new Error('canceled');
    j.output += '解压源码包…\n';
    await jobRun(j, 'tar', ['-xzf', tarball, '-C', work], 120000);
    const dirs = readdirSync(work, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(work, d.name));
    const srcRoot = dirs.find((d) => existsSync(join(d, 'dist', 'inject.js'))
      && existsSync(join(d, 'hooks', 'stop-hook.mjs'))
      && existsSync(join(d, 'src', 'host', 'helper.mjs'))
      && existsSync(join(d, 'cli.mjs'))
      && existsSync(join(d, 'package.json')));
    if (!srcRoot) throw new Error('源码包不完整（缺少 dist/inject.js / hooks/stop-hook.mjs / cli.mjs）');
    const checked = selfVerifyScriptPackage(srcRoot);
    if (checked.missing.length) throw new Error('源码包不完整（缺少 ' + checked.missing.join(' / ') + '）');
    if (checked.unsafe.length) {
      throw new Error('源码包包含符号链接或不支持的文件（' + checked.unsafe.slice(0, 3).join(' / ') + '），已中止更新');
    }
    let archiveVersion = '';
    try { archiveVersion = String(JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf8'))?.version || '').trim(); } catch { /* 下面统一报 */ }
    if (!isVersionString(archiveVersion)) throw new Error('源码包里的 package.json 缺少有效版本号');
    if (normalizeVersion(archiveVersion) !== version) {
      throw new Error(`源码包版本 ${archiveVersion} 与目标版本 ${version} 不一致`);
    }
    if (j.canceled) throw new Error('canceled');
    const root = selfInstallRoot();
    const backup = join(root, `.self-update-backup-${process.pid}-${Date.now().toString(36)}`);
    const moved = [];
    const copied = [];
    let keepBackup = false;
    try {
      mkdirSync(backup, { recursive: true });
      for (const e of SELF_SCRIPT_FILES) {
        if (j.canceled) throw new Error('canceled');
        const target = join(root, e);
        if (existsSync(target)) {
          renameSync(target, join(backup, e));
          moved.push(e);
        }
      }
      for (const e of SELF_SCRIPT_FILES) {
        if (j.canceled) throw new Error('canceled');
        copied.push(e);
        if (e === 'dist') {
          // install.sh / install.ps1 只装 dist/inject.js，源码包 dist 里的旧 wheel/tar 不跟着装
          mkdirSync(join(root, 'dist'), { recursive: true });
          cpSync(join(srcRoot, 'dist', 'inject.js'), join(root, 'dist', 'inject.js'));
        } else {
          cpSync(join(srcRoot, e), join(root, e), { recursive: true });
        }
      }
      if (j.canceled) throw new Error('canceled');
      if (process.platform !== 'win32') chmodSync(join(root, 'bin', 'zcode-pro'), 0o755);
      if (j.canceled) throw new Error('canceled');
    } catch (err) {
      for (const e of copied) { try { rmSync(join(root, e), { recursive: true, force: true }); } catch { /* ignore */ } }
      let restoreFailed = false;
      for (const e of moved) {
        try { renameSync(join(backup, e), join(root, e)); } catch { restoreFailed = true; }
      }
      if (restoreFailed) {
        keepBackup = true; // 还原失败时别删备份，至少把旧文件留在安装目录里
        j.output += `旧文件恢复失败，备份保留在安装目录的 ${basename(backup)} 下\n`;
      }
      throw err;
    } finally {
      if (!keepBackup) { try { rmSync(backup, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

let selfUpgradeJob = null;

export function selfUpgradeSnapshot() {
  const snap = upgradeJobSnapshot(selfUpgradeJob);
  if (snap.output) snap.output = redactHomePath(snap.output, homedir());
  return snap;
}

function cancelSelfUpgrade() { return cancelUpgradeJob(selfUpgradeJob); }

// 启动自身升级（后台任务，面板经 GET /self/upgrade 轮询）。先在任务里检查一次
// 最新版本，确实有更新才执行包管理器命令；完成后核对安装目录的版本号。
function startSelfUpgrade(method, prepared = {}, lang = '') {
  if (selfUpgradeJob && selfUpgradeJob.running) return selfUpgradeSnapshot();
  const j = newUpgradeJob();
  selfUpgradeJob = j;
  void (async () => {
    try {
      if (j.canceled) return;
      const current = await selfCurrentVersion(method);
      if (j.canceled) return;
      const latest = await selfLatestVersion(method, lang);
      if (j.canceled) return;
      j.latest = latest;
      if (!isNewerVersion(latest, current)) {
        j.upToDate = true;
        j.version = current;
        j.output += `已是最新版本 ${current}\n`;
        return;
      }
      if (method === 'npm') {
        const npm = selfNpmBinary();
        const inv = selfNpmInvocation(['install', '-g', ...(npm.prefix ? ['--prefix', npm.prefix] : []), `zcode-pro@${latest}`]);
        if (!inv) throw new Error('未找到 npm，请手动更新：npm install -g zcode-pro');
        await jobRun(j, inv.cmd, inv.args, 10 * 60 * 1000, 'deps', inv.extraEnv, inv.spawnOptions || {});
      } else if (method === 'pypi') {
        const py = prepared.py || await selfFindPython();
        if (!py) throw new Error('未找到安装 zcode-pro 的 Python 环境，请手动更新：pip install --upgrade zcode-pro');
        const pyUser = typeof prepared.pyUser === 'boolean' ? prepared.pyUser : selfPythonUserSite;
        const pipArgs = ['-m', 'pip', 'install', '--upgrade'];
        if (pyUser) pipArgs.push('--user');
        pipArgs.push('zcode-pro', ...selfPipMirrorArgs(lang));
        await jobRun(j, py, pipArgs, 10 * 60 * 1000);
      } else if (method === 'aur') {

        const helper = prepared.helper || selfAurHelper();
        if (!helper) throw new Error('未找到 AUR 助手（yay / paru），请手动更新：yay -S zcode-pro');
        await jobRun(j, helper, ['-S', '--noconfirm', 'zcode-pro'], 10 * 60 * 1000);
      } else if (method === 'script') {
        await selfUpdateScriptInstall(j, latest);
      } else {
        throw new Error('无法识别 ZCode Pro 的安装方式，请自行更新');
      }
      if (j.canceled) return;
      const after = await selfCurrentVersion(method);
      if (!after || !isNewerVersion(after, current)) {
        throw new Error(`更新命令已执行，但当前安装仍是 ${after || '未知版本'}，请手动检查或更新`);
      }
      j.version = after;
      j.output += `\n已更新到 ${j.version}\n`;
    } catch (err) {
      if (!j.canceled) {
        if (j.timedOut) {
          j.error = '升级超时（10 分钟）已终止';
        } else {
          const msg = selfErrText(err);
          const detail = selfLastLine(j.output).slice(0, 300);
          j.error = detail && !msg.includes(detail) ? selfErrText(`${msg}: ${detail}`) : msg;
        }
      }
    } finally {
      j.running = false;
      j.done = true;
      j.kill = null;
    }
  })();
  return selfUpgradeSnapshot();
}

// 运行 headroom 插件钩子：新版插件（≥1.2.0）是跨平台 node 入口 ensure-proxy.mjs
// （Windows 原生实现、POSIX 内部委托 ensure-proxy.sh），经 runNodeScript 跑（自动
// 处理 node/内嵌 node 回退）；旧版只有 .sh 时用 sh 直跑（仅 POSIX）。
// backend/power 写配置并立即生效，status/start/stop/restart 管理代理生命周期。
// 钩子运行注意两点：
// 1. 不注入下载代理（scope 'none'）——钩子不是安装/升级下载，代理范围开关不管它；
// 2. localhost 强制不走代理——钩子里 curl 探测 http://127.0.0.1:<端口> 判断代理
//    是否在跑，环境里残留的 http_proxy（包括 zcode-pro 自己注入的下载代理）会把
//    探测请求送进代理服务器，代理停了就把在跑的 headroom 误判成未运行，面板一直
//    卡在“正在启动”。
async function runHeadroomHook(args, timeoutMs = 30000) {
  const noProxy = ['127.0.0.1', 'localhost', process.env.NO_PROXY || process.env.no_proxy || ''].filter(Boolean).join(',');
  const hookEnv = { NO_PROXY: noProxy, no_proxy: noProxy };
  // headroom 上游代理（两层代理的内层）：配置了就随钩子传进实例环境，
  // 实例连上游（BigModel/MiMo 等）走它；空 = 不带（旧行为）。
  // 钩子与实例本体都认 HEADROOM_HTTP_PROXY（headroom proxy --http-proxy 同款）。
  if (activeHeadroomProxy) hookEnv.HEADROOM_HTTP_PROXY = activeHeadroomProxy;
  const mjs = findMarketplaceHook('headroom', join('hooks', 'ensure-proxy.mjs'));
  if (mjs) return runNodeScript([mjs, ...args], timeoutMs, 'none', hookEnv);
  const hook = findMarketplaceHook('headroom', join('hooks', 'ensure-proxy.sh'));
  if (!hook) {
    return { ok: false, code: 'headroom-plugin', error: '未找到 headroom 插件（先在插件市场安装）' };
  }
  return new Promise((resolveRun) => {
    execFile('sh', [hook, ...args], { timeout: timeoutMs, windowsHide: true, env: { ...process.env, ...hookEnv } }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') {
        resolveRun({ ok: false, code: 'headroom-sh', error: '未找到 sh，无法运行 headroom 插件脚本' });
        return;
      }
      resolveRun({
        ok: !err,
        code: err ? (err.code ?? 'error') : 0,
        error: err ? err.message : null,
        output: `${stdout || ''}${stderr && stderr.trim() ? `${stdout ? '\n' : ''}${stderr.trim()}` : ''}`.trim(),
      });
    });
  });
}

// 启动兜底：整机重启后首次打开应用时恢复的是旧会话，触发 SessionStart(resume)，
// 旧版 headroom 插件的钩子只匹配 startup，代理不会自动启动（要等用户新建会话或
// 手动重启）。helper 就绪后延迟几秒补一次 ensure：动作幂等（已在跑秒回），新版
// 插件侧还带跨进程锁；失败一律静默——没装 headroom 插件/本体的环境不能打扰启动。
function ensureHeadroomAtStartup(state = {}) {
  // noHeadroomHook：测试传入，表示不跑真插件钩子（沙箱里的 helper 不能动真机的 headroom.json）。
  // 以前只有链对齐里的两处认它，启动兜底这一处漏了：沙箱测试启动 helper 5 秒后照样跑真钩子
  if (!state || typeof state !== 'object') return;
  // 按模块实例记（见 HELPER_INSTANCE）：同一实例只排队一次，热替换后的新实例重做
  if (state.headroomEnsureBy === HELPER_INSTANCE) return;
  state.headroomEnsureBy = HELPER_INSTANCE;
  if (state.noHeadroomHook) return;
  const timer = setTimeout(() => {
    runHeadroomHook(['ensure'], 20000).catch(() => { /* 兜底失败不影响启动 */ });
  }, 5000);
  timer.unref?.();
}

// 解析 ensure-proxy(.sh/.mjs) status 输出为结构化字段（字段名以脚本 hr_status 的输出为准；
// headroom 插件 1.3.0+ 多实例模式由 hr-multi 输出同名字段，另附 instance: 行）。
// 导出以便测试脚本直接驱动。
export function parseHeadroomStatus(text) {
  const raw = String(text || '');
  const line = (key) => {
    const m = new RegExp('^' + key + ': *(.*)$', 'm').exec(raw);
    return m ? m[1].trim() : null;
  };
  const proxy = line('proxy') || '';
  const ps = line('power-save-auto-cpu') || '';
  // 多实例模式的实例行：
  //   instance: <端口> <格式> <上游> <up|down> <供应商列表>[ |target=<实际出口>][ |upstreams=a,b][ |proxies=c,d]
  // 上游字段始终是真实厂商地址（旧版插件只输出到这里）；走代理链时行尾追加实际出口。
  // 尾部标记用 | 前缀是为了让不认识它们的旧版解析器把整段并进供应商列表——
  // 只影响显示，不影响运行状态判定。这里逐段剥掉，供应商列表不带标记
  const instances = [];
  for (const m of raw.matchAll(/^instance: (\d+) (\S+) (\S+) (up|down) ?(.*)$/gm)) {
    let rest = m[5] || '';
    const meta = {};
    // 反复从尾部摘标记，直到没有为止（顺序无关，谁在前面先摘谁）
    for (;;) {
      const hit = /\s*\|(target|upstreams|proxies|ids)=(\S*)\s*$/.exec(rest);
      if (!hit) break;
      meta[hit[1]] = hit[2];
      rest = rest.slice(0, hit.index);
    }
    const list = (v) => (v ? String(v).split(',').filter(Boolean) : []);
    instances.push({
      port: Number(m[1]),
      format: m[2],
      upstream: m[3],
      up: m[4] === 'up',
      providers: rest.trim(),
      // 走链时 target 是链转发器地址；空表示没有链，出口就是 upstream
      target: meta.target || '',
      onChain: !!meta.target,
      upstreams: list(meta.upstreams),
      proxies: list(meta.proxies),
      ids: list(meta.ids),
    });
  }
  return {
    up: /^up\b/.test(proxy),
    port: Number(/(\d+)\)?$/.exec(proxy)?.[1]) || null,
    managed: line('managed-by-plugin'),
    multi: instances.length > 0 || /^instances: \d+$/m.test(raw),
    instances,
    backend: line('current-backend'),
    desiredBackend: line('desired-backend'),
    powerMode: line('power-mode'),
    saverDetect: line('saver-detect'),
    // watcher 行存在才是真状态；多实例模式不输出该行时为 null（面板显示 —）
    watcherRunning: /^watcher: /m.test(raw) ? /^watcher: running/m.test(raw) : null,
    saverHint: (raw.split('\n').find((l) => l.startsWith('注意：')) || '').trim() || null,
    powerSaveMode: (/^(battery|saver|off)/.exec(ps) || [])[1] || null,
    watchInterval: Number(/\(interval (\d+)s\)/.exec(ps)?.[1]) || null,
    raw,
  };
}

// —— headroom 启用开关（设置弹窗“Headroom”标签页右上角）：只切换 ZCode 供应商配置
// 里指向本地压缩代理（http://127.0.0.1:<端口>）的条目与直连上游之间的地址，绝不碰
// 代理进程——headroom 是共享程序，其他工具（如 codex）可能同时在用。
// 关闭时把条目改回直连地址（headroom 的默认转发上游），并在 zcodepro.json 的
// headroomRoutes 里记下 { 供应商 id → { proxy, direct } }；开启时按记录切回代理。
const HEADROOM_DIRECT_URL = 'https://open.bigmodel.cn/api/anthropic';
// 旧的“任意本机端口都算走 headroom”正则已废弃：它会把供应商转发器自己的
// 1873x 地址也算进去，关 headroom 时误改这些供应商的地址。改用 isHeadroomUrl
// 按 headroom.json 里真实的 router.port 判断。

// —— Serena（语义代码分析 MCP）：headroom 标签页的启用开关 ——
// 开关写 ~/.zcode/cli/config.json 的 mcp.servers.serena，ZCode 新会话启动时加载，
// 会话内即可用 find_symbol / find_referencing_symbols 等语义检索代替整文件读取。
// 默认关闭：配置里没有 serena 条目就是关闭，不再另设布尔键。
// 启动参数取 headroom 的 serena 集成：PyPI serena-agent 预编译 wheel（git 源码构建
// 在部分文件系统下失败），--open-web-dashboard False 免得每次启动弹浏览器面板。
// --project $CWD 把项目根钉在会话工作区（$CWD 由桥替换成工作目录）：不往上找
// .git/.serena，谁的 home 有没有假项目都不影响（--project-from-cwd 往上撞到 home 的
// .git 就把整个 home 当项目，各人 home 不同、没法逐台清）；多仓库/多工作区父目录则由
// agent 调 activate_project 挑具体那个。
// 服务经 mcp-bridge.mjs 拉起：同一项目的多个会话共用一份 serena（一份语言服务器，不再
// 互抢工作区、不会写坏缓存），不同项目各一份；空闲 30 分钟自退、最多保温 2 份、语言服
// 务器起不来时自动清坏缓存。
const SERENA_SERVICE_ARGS = ['--from', 'serena-agent', 'serena', 'start-mcp-server',
  '--project', '$CWD', '--context', 'ide-assistant', '--open-web-dashboard', 'False'];

function serenaServerSpec() {
  // 桥本身用 ZCode 自带的 Node 运行时跑（同 bin/zcode-pro 的做法，用户机器不用装 node）；
  // 解析不到可执行文件时退回 PATH 的 node
  let command = 'node';
  try { command = resolveZcodeExecutable() || command; } catch { /* 找不到就用 PATH 的 node */ }
  const uvx = findBinFile(['uvx'], [join(homedir(), '.local', 'bin', 'uvx'), '/usr/local/bin/uvx', '/usr/bin/uvx'])
    || 'uvx';
  const bridge = join(dirname(fileURLToPath(import.meta.url)), 'mcp-bridge.mjs');
  return {
    type: 'stdio',
    command,
    args: [bridge, '--', uvx, ...SERENA_SERVICE_ARGS],
    env: { ELECTRON_RUN_AS_NODE: '1', MCP_BRIDGE_IDLE_MS: '1800000' },
    timeoutMs: 60000,
  };
}

export function serenaScan() {
  // cli/config.json 固定按主目录定位（同 /zcode-config），不跟 ZCODE_DATA_BASE_DIR 迁移
  const cfg = readZcodeConfig(join(zcodeDataRoot(), 'cli', 'config.json'));
  return { enabled: !!(cfg.mcp && cfg.mcp.servers && cfg.mcp.servers.serena) };
}

// 切换 Serena：enable=true 写入 mcp.servers.serena，false 删掉该键。
// 只动 serena 一个键，其它 MCP（如 mastergo）原样保留。
export function setSerenaEnabled(enable) {
  const file = join(zcodeDataRoot(), 'cli', 'config.json');
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // 文件存在但解析失败时拒绝写入：按空对象重写会把 provider 等配置清掉
    if (existsSync(file)) return { ok: false, code: 'serena-config-unreadable', error: 'ZCode 配置文件无法解析，已中止写入' };
    cfg = {};
  }
  const mcp = (cfg.mcp && typeof cfg.mcp === 'object' && !Array.isArray(cfg.mcp)) ? { ...cfg.mcp } : {};
  const servers = (mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)) ? { ...mcp.servers } : {};
  if (enable) servers.serena = serenaServerSpec();
  else delete servers.serena;
  mcp.servers = servers;
  cfg.mcp = mcp;
  writeJsonAtomic(file, cfg);
  return { ok: true, serena: serenaScan() };
}

// headroom 路由端口：从 headroom.json 的 router.port 读（插件的 hr-multi.mjs 也这么取），
// 缺省 8787。端口可配，所以不能写死在正则里。
function headroomRouterPort(dataRoot) {
  const hr = readJsonFile(join(dataRoot, 'headroom.json'));
  const p = Number(hr?.router?.port);
  return Number.isFinite(p) && p > 0 && p <= 65535 ? Math.round(p) : 8787;
}

// 判断某地址是不是 headroom 的路由地址。只认这一个端口——旧实现对任何
// 127.0.0.1:<任意端口> 都算“走 headroom”，会把供应商转发器自己的 1873x
// 也算进去，关 headroom 时把这些供应商的地址一并改掉。
function isHeadroomUrl(url, dataRoot) {
  const u = String(url || '').trim();
  if (!u) return false;
  const port = headroomRouterPort(dataRoot);
  return u === `http://127.0.0.1:${port}` || u === `http://127.0.0.1:${port}/`;
}

// 扫描 v2/config.json（provider.<id>.options.baseURL）与 v2/provider_config.json
// （providerRules[].config.api.baseUrl），统计当前走 headroom 路由的条目数
export function headroomUsageScan(dataRoot) {
  let via = 0;
  const v2 = readJsonFile(join(dataRoot, 'v2', 'config.json'));
  for (const p of Object.values((v2 && typeof v2.provider === 'object' && v2.provider) || {})) {
    const u = typeof p?.options?.baseURL === 'string' ? p.options.baseURL.trim() : '';
    if (isHeadroomUrl(u, dataRoot)) via += 1;
  }
  const pc = readJsonFile(join(dataRoot, 'v2', 'provider_config.json'));
  for (const r of pc?.config?.providerConfigRules?.providerRules || []) {
    const u = typeof r?.config?.api?.baseUrl === 'string' ? r.config.api.baseUrl.trim() : '';
    if (isHeadroomUrl(u, dataRoot)) via += 1;
  }
  return { enabled: via > 0, entries: via };
}

// 切换启用状态：enable=false 时 127.0.0.1 条目 → 直连（并记录）；enable=true 时按
// 记录把直连条目切回代理。改写前各留 .zcodepro-backup 备份，与同步导入同款。
export function setHeadroomUsage(dataRoot, configFile, enable) {
  // 同步调用点用同步等锁变体：整段读改写在跨进程锁内完成，防止与别的写入方互相覆盖
  return withConfigLockSync(configFile, () => setHeadroomUsageLocked(dataRoot, configFile, enable));
}

function setHeadroomUsageLocked(dataRoot, configFile, enable) {
  const backupFile = (p) => {
    try { if (existsSync(p)) copyFileSync(p, p + '.zcodepro-backup'); } catch { /* 备份失败不阻塞 */ }
  };
  const atomicWrite = (p, obj) => {
    const tmp = `${p}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者共用同一 .tmp 撕裂
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, p);
  };
  const v2File = join(dataRoot, 'v2', 'config.json');
  const pcFile = join(dataRoot, 'v2', 'provider_config.json');
  const v2 = readJsonFile(v2File);
  const pc = readJsonFile(pcFile);
  if (!v2 && !pc) return { ok: false, code: 'headroom-provider-config', error: '未找到 ZCode 供应商配置（v2/config.json）' };

  const config = loadConfig(configFile);
  const routes = { ...(config.headroomRoutes || {}) };
  let changed = 0;
  // 供应商 id 来自配置文件，跳过保留键：对普通对象按 ["__proto__"] 赋值改的是原型，
  // 不是自有属性，记录会悄悄丢失
  const reserved = (id) => id === '__proto__' || id === 'constructor' || id === 'prototype';
  const apply = (get, set, id) => {
    // 受保护的供应商一律不动：无论开还是关 headroom，都不改写它们的地址
    if (PROVIDER_PROXY_PROTECTED_IDS.has(id)) return false;
    const u = get();
    if (!enable && isHeadroomUrl(u, dataRoot)) {
      routes[id] = { proxy: u, direct: HEADROOM_DIRECT_URL };
      set(HEADROOM_DIRECT_URL);
      changed += 1;
      return true;
    }
    if (enable && routes[id] && u === routes[id].direct) {
      set(routes[id].proxy);
      changed += 1;
      return true;
    }
    return false;
  };

  if (v2 && v2.provider && typeof v2.provider === 'object') {
    let touched = false;
    for (const [id, p] of Object.entries(v2.provider)) {
      if (reserved(id) || !p || typeof p !== 'object' || !p.options || typeof p.options !== 'object') continue;
      const u = typeof p.options.baseURL === 'string' ? p.options.baseURL.trim() : '';
      if (apply(() => u, (v) => { p.options.baseURL = v; }, id)) touched = true;
    }
    if (touched) { backupFile(v2File); atomicWrite(v2File, v2); }
  }
  if (Array.isArray(pc?.config?.providerConfigRules?.providerRules)) {
    let touched = false;
    for (const r of pc.config.providerConfigRules.providerRules) {
      const id = typeof r?.providerId === 'string' ? r.providerId : '';
      const api = r?.config?.api;
      if (!id || reserved(id) || !api || typeof api.baseUrl !== 'string') continue;
      const u = api.baseUrl.trim();
      if (apply(() => u, (v) => { api.baseUrl = v; }, id)) touched = true;
    }
    if (touched) { backupFile(pcFile); atomicWrite(pcFile, pc); }
  }
  config.headroomRoutes = routes;
  if (!saveConfig(configFile, config)) {
    return { ok: false, code: 'config-unreadable', error: 'zcodepro.json 读取失败或已损坏，保存中止（请先修好配置文件）' };
  }
  return { ok: true, changed };
}

// 用 node 跑脚本：优先 PATH 里的 node；桌面环境没有时用自身进程
// （zcode-pro 本就跑在 ELECTRON_RUN_AS_NODE=1 的 ZCode 二进制上）。导出以便测试。
// scope 默认 deps（headroom、rtk 的安装与升级）；插件市场的 zcode CLI 传 plugins；
// extraEnv 是调用方要额外覆盖的环境变量（如 NO_PROXY）
export function runNodeScript(scriptArgs, timeoutMs = 120000, scope = 'deps', extraEnv = {}) {
  const attempt = (cmd, runEnv) => new Promise((resolveRun) => {
    execFile(cmd, scriptArgs, { timeout: timeoutMs, env: { ...process.env, ...proxyEnv({}, scope), ...extraEnv, ...runEnv }, windowsHide: true }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') { resolveRun(null); return; }
      resolveRun({
        ok: !err,
        code: err ? (err.code ?? 'error') : 0,
        error: err ? err.message : null,
        output: `${stdout || ''}${stderr && stderr.trim() ? `${stdout ? '\n' : ''}${stderr.trim()}` : ''}`.trim(),
      });
    });
  });
  return attempt('node', {}).then((r) => r || attempt(process.execPath, { ELECTRON_RUN_AS_NODE: '1' }));
}

// 工具名合规检查的运行时：从配置拿映射表，扫用户级 MCP 配置与各处插件清单，
// 把长服务器键名改短。sourcePackages 取 ZCode 安装目录（bundle 旁的 packages，
// 插件缓存由它生成），找不到就不扫源包，只扫缓存。
// 导出以便测试；设置页按钮走 /tool-names/check，启动时自动跑一次。
// userConfigFile / sourcePackagesDir 平时不传（按真实环境找）；测试传沙箱里的路径，
// 这样“检查 → 写不了的文件 → 写提示”整条流程能在沙箱里跑通，不碰真实的安装目录
export function runToolNameCheck({
  dataRoot, configFile, dryRun = false, state = {}, userConfigFile, sourcePackagesDir: sourcePackagesDirArg,
} = {}) {
  const config = loadConfig(configFile);
  let sourcePackagesDir = typeof sourcePackagesDirArg === 'string' ? sourcePackagesDirArg : '';
  if (typeof sourcePackagesDirArg !== 'string') {
    for (const bundle of zcodeCliBundleCandidates()) {
      const dir = join(dirname(bundle), 'packages');
      if (existsSync(dir)) { sourcePackagesDir = dir; break; }
    }
  }
  const result = applyToolNameMaps({
    dataRoot,
    zcodeConfigFile: userConfigFile || join(zcodeDataRoot(), 'cli', 'config.json'),
    maps: config.toolNameMaps,
    sourcePackagesDir,
    dryRun,
  });
  // 有文件写不了：检查本身已经跳过它继续处理别的文件，这里写一份右下角提示
  if (!dryRun && Array.isArray(result.unwritable) && result.unwritable.length) {
    noteToolNameUnwritable(state, dataRoot, result.unwritable);
  }
  return { ...result, summary: toolNameCheckSummary(result) };
}

// 同一个问题不反复提示：提示文件里记着上次写的内容（key）和时间（at），key 相同且不到
// NOTICE_REMIND_MS 就不再写。按文件记而不是按进程内的 state 记，是为了跨 zcode-pro 重启
// 也算——不然“自带插件目录写不了”这种一直存在的情况每次启动都会弹一张卡。
// 返回 { repeat: boolean }，repeat=true 表示最近提示过、这次不用再写
const NOTICE_REMIND_MS = 24 * 60 * 60 * 1000;
function recentNotice(file, key) {
  const prev = readJsonFile(file);
  const at = prev && typeof prev.at === 'string' ? Date.parse(prev.at) : NaN;
  return { repeat: !!prev && prev.key === key && Number.isFinite(at) && Date.now() - at < NOTICE_REMIND_MS, prev };
}

// 工具名检查里有文件写不了：检查本身跳过它继续处理别的文件，这里写一份右下角提示
//（页面轮询到后弹卡片，见 proxy-chain-notice.js）。同一批文件只提示一次，文件集合
// 变了、或者距上次提示超过 24 小时才再提示。返回这次有没有写（导出以便测试）
export function noteToolNameUnwritable(state, dataRoot, unwritable) {
  const list = (Array.isArray(unwritable) ? unwritable : []).filter((u) => u && typeof u === 'object' && u.file);
  if (!dataRoot || !list.length) return false;
  const file = join(dataRoot, 'tool-name-notice.json');
  const key = [...new Set(list.map((u) => String(u.file)))].sort().join('\n');
  if (recentNotice(file, key).repeat) return false;
  try {
    writeJsonAtomic(file, {
      at: new Date().toISOString(),
      kind: 'tool-name',
      key,
      // 一键解决权限的命令（含真实路径，界面原样显示、可复制）：只读文件多半在系统安装
      // 目录里属于 root（644/444），加上写权限直接覆盖写就能成功。Windows 没有 sudo，
      // 留空由界面换通用说明
      command: toolNameFixCommand(list.map((u) => String(u.file))),
      items: list.map((u) => ({
        file: String(u.file),
        error: String(u.error || ''),
        renames: (Array.isArray(u.renames) ? u.renames : []).map((x) => ({ from: String((x && x.from) || ''), to: String((x && x.to) || '') })),
      })),
    });
    return true;
  } catch { return false; }
}

// 一键加写权限的命令：sudo chmod a+w 加上写权限就够——直接覆盖写只需要文件可写，
// 不需要目录可写。路径逐个单引号包住（目录名里可能有空格、引号，引号按 shell 规则转义）
function toolNameFixCommand(files) {
  if (process.platform === 'win32' || !files.length) return '';
  const quoted = files.map((f) => `'${String(f).replace(/'/g, `'\\''`)}'`).join(' ');
  return `sudo chmod a+w ${quoted}`;
}

// 启动兜底：ZCode 升级/插件更新会把服务器键名改回长名，helper 就绪后延迟几秒补打一次；
// 标志挂 state，热替换不重复排队。失败静默——没配映射的环境不受影响。
// 配置里 toolNameAuto=false 时跳过（用户关掉了自动修复，只用手动按钮）。
function ensureToolNamesAtStartup(state = {}, ctx = {}) {
  if (!state || typeof state !== 'object') return;
  if (state.toolNameEnsureBy === HELPER_INSTANCE) return;
  state.toolNameEnsureBy = HELPER_INSTANCE;
  // noToolNameCheck：测试传入，表示不做启动时的工具名检查（它扫的是 ZCode 安装目录
  // 与真实主目录下的 cli/config.json，不跟沙箱数据根走）
  if (state.noToolNameCheck) return;
  const timer = setTimeout(() => {
    try {
      const config = loadConfig(ctx.configFile);
      if (config.toolNameAuto === false) return; // 用户关了自动修复
      const r = runToolNameCheck({ ...ctx, state });
      state.toolNameLastRun = r;
      if (r.changed.length) console.log(`[zcodepro] tool-name check: ${r.summary}`);
    } catch (err) {
      console.error(`[zcodepro] tool-name check failed: ${err?.message || err}`);
    }
  }, 4000);
  timer.unref?.();
}

// ZCode CLI bundle（plugins 子命令入口）：优先从定位到的 ZCode 可执行文件推导
// （paths.mjs 覆盖 --zcode-path/环境变量/平台默认位置/Windows 注册表，含
// C:\Program Files\ZCode 安装），再退回常见安装位置，可用环境变量覆盖
function zcodeCliBundleCandidates() {
  const fromExe = [];
  try {
    const exe = resolveZcodeExecutable();
    if (exe) fromExe.push(join(dirname(exe), 'resources', 'glm', 'zcode.cjs'));
  } catch { /* 未找到 ZCode 可执行文件时走静态候选 */ }
  return [
    process.env.ZCODEPRO_ZCODE_CLI,
    ...fromExe,
    '/opt/ZCode/resources/glm/zcode.cjs',
    '/usr/lib/zcode/resources/glm/zcode.cjs',
    '/usr/share/zcode/resources/glm/zcode.cjs',
    '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs') : null,
    process.env.PROGRAMFILES ? join(process.env.PROGRAMFILES, 'ZCode', 'resources', 'glm', 'zcode.cjs') : null,
  ].filter(Boolean);
}

// ZCode 3.17+ 的安装不再自带 provider/zcode-builtin.json，无头 CLI 起步就报
// “无法定位 CLI ZCode Built-in Provider Config”退出；官方环境变量
// ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 可以指到运行时生成的版本化副本
// （~/.zcode/v2/runtime/provider/<平台>/<版本>/<endpoint>/zcode-builtin.json）。
// 旧布局（bundle 旁有 provider/zcode-builtin.json）不需要这个变量。
function zcodeBuiltinConfigEnv(bundle) {
  try {
    if (existsSync(join(dirname(bundle), 'provider', 'zcode-builtin.json'))) return {};
    const root = join(homedir(), '.zcode', 'v2', 'runtime', 'provider');
    if (!existsSync(root)) return {};
    let newest = null;
    const stack = [root];
    while (stack.length) {
      const d = stack.pop();
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) stack.push(join(d, e.name));
        else if (e.name === 'zcode-builtin.json') {
          const f = join(d, e.name);
          const m = statSync(f).mtimeMs;
          if (!newest || m > newest.m) newest = { f, m };
        }
      }
    }
    return newest ? { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: newest.f } : {};
  } catch {
    return {};
  }
}

// 运行 zcode CLI 子命令（plugins … 默认走 plugins 代理范围；智能起名的
// 无界面提问传 none——模型 API 直连，不走下载代理）
function runZcodeCli(subArgs, timeoutMs = 120000, scope = 'plugins') {
  const bundle = zcodeCliBundleCandidates().find((c) => existsSync(c));
  if (!bundle) {
    return Promise.resolve({ ok: false, code: 'cli-not-found', error: '未找到 ZCode CLI（resources/glm/zcode.cjs）' });
  }
  return runNodeScript([bundle, ...subArgs], timeoutMs, scope);
}

// 简单版本号比较（a<b 返回 -1，相等 0，a>b 返回 1）：主版本按点分段，
// 数字段按数值比、非数字段按字符串比；主版本相同时带 pre-release 后缀
// （如 1.7.0-beta）低于正式版，后缀内部同样按段比较；空版本视为最旧
// （已装版本未知时当作可更新）
function cmpVersion(a, b) {
  const cmpSegs = (A, B) => {
    for (let i = 0; i < Math.max(A.length, B.length); i++) {
      const x = A[i] || '';
      const y = B[i] || '';
      const nx = /^\d+$/.test(x) ? Number(x) : null;
      const ny = /^\d+$/.test(y) ? Number(y) : null;
      if (nx !== null && ny !== null) {
        if (nx !== ny) return nx < ny ? -1 : 1;
      } else if (x !== y) {
        return x < y ? -1 : 1;
      }
    }
    return 0;
  };
  const parse = (v) => {
    const s = String(v || '');
    const i = s.indexOf('-');
    return { pre: i >= 0 ? s.slice(i + 1) : null, core: (i >= 0 ? s.slice(0, i) : s).split('.') };
  };
  const A = parse(a), B = parse(b);
  const c = cmpSegs(A.core, B.core);
  if (c !== 0) return c;
  if ((A.pre === null) !== (B.pre === null)) return A.pre === null ? 1 : -1;
  if (A.pre !== B.pre) return cmpSegs(A.pre.split('.'), B.pre.split('.'));
  return 0;
}

// 比对市场清单与已装清单：每个插件的已装版本与最新版本。导出以便测试。
export function pluginUpdateStatus() {
  const installedRaw = readJsonFile(join(cliPluginsDir(), 'installed_plugins.json'));
  const mine = new Map();
  for (const p of installedRaw?.plugins || []) {
    if (p?.marketplace === ZCODE_PLUGINS_MARKETPLACE && p.name) mine.set(p.name, p.version || '');
  }
  const mkt = readJsonFile(join(cliPluginsDir(), 'marketplaces', ZCODE_PLUGINS_MARKETPLACE, 'marketplace.json'));
  if (!mkt || !Array.isArray(mkt.plugins)) return null;
  const plugins = mkt.plugins.map((e) => ({
    name: e.name,
    latest: e.version || '',
    installed: mine.get(e.name) || null,
    // 只有市场版本更高才算可更新：本地高于市场（市场回退/降级）不提示、不自动降级
    hasUpdate: mine.has(e.name) && cmpVersion(mine.get(e.name), e.version || '') < 0,
  }));
  return { plugins, updates: plugins.filter((e) => e.hasUpdate) };
}

// 市场未添加时自动补装（新机器上设置面板的“安装/更新”按钮一键可用）：
// 读 known_marketplaces.json 判断，缺失则跑 plugins marketplace add 登记 GitHub 源
// （不回退克隆目录源——GitHub 源靠 CLI 的 marketplace update 自己刷新，能持续拿到
// 新版本）。add 退出后验证登记结果，不能只信退出码——node 26 下 CLI 的 GitHub
// 归档解包会挂死并以退出码 0 静默退出，add 看似成功、登记表却没写。
// 不做失败冷却：用户可能刚配好代理就要重试，限制次数只会让人以为一直装不上。
// 返回 null = 已存在无需处理，{ ok } = 本次执行结果。

// 目录源的 git 克隆位置（sources/ 对 CLI 是无关目录，不干扰它自己的缓存布局）
function zcodePluginsSourceDir() {
  return join(cliPluginsDir(), 'sources', ZCODE_PLUGINS_MARKETPLACE);
}

function zcodePluginsMarketplaceRegistered() {
  const known = readJsonFile(join(cliPluginsDir(), 'known_marketplaces.json'));
  return (known?.marketplaces || []).some((m) => m?.id === ZCODE_PLUGINS_MARKETPLACE);
}

// 目录源市场的内容刷新：marketplace update 对目录源只重读本地目录，
// 新版本靠这里先 git pull（目录源没有克隆时什么都不做）。导出以便测试。
export async function pullZcodePluginsSourceClone() {
  const dir = zcodePluginsSourceDir();
  if (!existsSync(dir)) return null;
  return execCapture('git', ['-C', dir, 'pull', '--ff-only'], 60000, 'plugins');
}

// 目录源刷新：目录不存在返回 null（GitHub 源机器无克隆，不动作）；存在则
// git pull，pull 失败（残目录/上游强推无法快进）删掉重克隆自动恢复——坏目录不能让
// 市场更新永远停摆
async function ensureZcodePluginsCloneFresh() {
  const dir = zcodePluginsSourceDir();
  if (!existsSync(dir)) return null;
  const r = await pullZcodePluginsSourceClone();
  if (r?.ok) return r;
  // pull 失败（残目录/上游强推）：先克隆到临时目录、成功后才替换旧目录——
  // 网络瞬断时保留“过时但可用”的旧目录，别一删了之
  const tmp = dir + '.reclone';
  rmSync(tmp, { recursive: true, force: true });
  const c = await execCapture('git', ['clone', '--depth', '1', `https://github.com/${ZCODE_PLUGINS_MARKETPLACE_SOURCE}.git`, tmp], 120000, 'plugins');
  if (!c.ok) return c;
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  return c;
}

// 市场添加失败的分类与提示：新机器常见两类原因——没装 Git、连不上 GitHub。
// 提示放最前：toast 是单行截断，放末尾会被长长的命令错误挤掉；独立的 code 让
// 英文界面也能显示对应说明（errText 对已登录的错误码用 errEn 文案）。
export function marketplaceAddFailure(raw) {
  const text = String(raw || '');
  if (/spawn git ENOENT/i.test(text)) {
    return { code: 'plugins-market-git', hint: '本机没有 Git，且直连 GitHub 失败；请安装 Git，或在 ZCode Pro 设置 → 代理 填写代理地址后重试。' };
  }
  if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|Failed to materialize|Failed to connect|Could not (?:connect|resolve)|unable to access/i.test(text)) {
    return { code: 'plugins-market-network', hint: '当前网络访问不了 GitHub；如需要代理，请在 ZCode Pro 设置 → 代理 填写代理地址后重试。' };
  }
  return { code: '', hint: '' };
}

export async function ensureZcodePluginsMarketplace() {
  if (zcodePluginsMarketplaceRegistered()) return null;
  // 只走 GitHub 源登记（marketplace add <owner/repo>），不做克隆目录回退——
  // GitHub 源以后由 CLI 的 marketplace update 自己拉新。下载慢只是等，
  // 超时放宽到 10 分钟，别把还在下载的登记杀掉
  const r = await runZcodeCli(['plugins', 'marketplace', 'add', ZCODE_PLUGINS_MARKETPLACE_SOURCE], 600000);
  const ok = r.ok && zcodePluginsMarketplaceRegistered();
  const raw = r.error || 'marketplace add 未生效：登记表里没有该市场';
  if (ok) return { ok, output: r.output, error: raw };
  const failure = marketplaceAddFailure(raw);
  const detail = raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
  return {
    ok,
    output: r.output,
    code: failure.code || undefined,
    error: failure.hint ? `${failure.hint} ${detail}` : detail,
  };
}

// /plugins/update 并发控制：启动自动更新、打开设置弹窗时的自动触发、手动按钮、
// 各插件面板的单插件操作都打到这个端点，而 CLI 同时改同一个插件目录会互相破坏。
// 按目标键（全量 = 空键，或同一插件名）去重：同目标的并发请求共用同一次执行结果，
// 不同目标各占一个槽位互不顶掉、排队串行，后到的等前一个结束再跑
let pluginsUpdateJobs = new Map(); // only 键 → 在跑或排队的任务 promise
// 加源动作的去重键：/plugins/status 也靠它回答“加源任务在不在跑”
const ADD_SOURCE_JOB_KEY = 'add-source';
// 全量检查更新（空键）的去重键：/plugins/status 同样据此回答“更新任务在不在跑”
const UPDATE_JOB_KEY = '';
// 一般后台任务在途标志（市场克隆/刷新、WebDAV 同步）：排队 + 执行期间 +1，跑完 -1
let busyBackground = 0;
// 后台任务占用标志：启动器热替换前查询，有任务在跑就延后换——新模块实例
// 不继承任务锁，立刻换会跟旧实例拉起的子进程（插件更新/同步/转码等）并发互删中间文件。
// 升级任务对象完成后变量不置回 null（只把 running 置 false），必须看 running
export function busyJobs() {
  return !!(pluginsUpdateJobs.size || busyBackground || (headroomUpgradeJob && headroomUpgradeJob.running) || (rtkUpgradeJob && rtkUpgradeJob.running) || (selfUpgradeJob && selfUpgradeJob.running) || transcodeJobs.size);
}
let pluginsUpdateQueue = Promise.resolve();

// 任务在途（排队 + 执行）期间计入忙碌标志，跑完清掉，热替换据此延后
function trackBusy(promise) {
  busyBackground += 1;
  promise.then(() => { busyBackground -= 1; }, () => { busyBackground -= 1; });
  return promise;
}

// 把一步市场操作排进串行队列（状态页的节流同步用）：与更新任务互斥执行
function runPluginsQueued(fn) {
  const promise = pluginsUpdateQueue.then(() => fn());
  pluginsUpdateQueue = promise.then(() => undefined, () => undefined);
  return trackBusy(promise);
}

async function runPluginsUpdateJob(body) {
  // name 指定时只处理该插件：已装且有更新则更新，未装则安装（各插件面板的单插件操作）
  const only = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : null;
  // 市场源只在两类显式动作下注册：点“添加插件源”按钮（addSource: true）、
  // 点 vision/headroom/rtk 安装（name 指定）。检查更新/启动自动更新不代为注册，
  // 缺源时如实回报 marketplace: false
  const allowAddSource = !!only || body?.addSource === true;
  const steps = [];
  if (!allowAddSource && !zcodePluginsMarketplaceRegistered()) {
    return { status: 200, payload: { ok: true, marketplace: false, updated: 0, steps } };
  }
  const added = allowAddSource ? await ensureZcodePluginsMarketplace() : null;
  if (added) steps.push({ step: 'marketplace add', ok: added.ok, output: added.output || added.error });
  if (added && !added.ok) {
    // 市场没登记上时 update 必然报 Marketplace not found，别让它冒头顶掉真实错误
    return { status: 500, payload: { ok: false, code: added.code || 'plugins-update', error: added.error || added.output || 'marketplace add 失败', steps } };
  }
  // “添加插件源”按钮是纯加源动作：注册完就返回，不接着跑市场同步与插件更新——
  // 同步一步常要几十秒、超时被杀还会把“加源成功”拖成整体失败
  if (body?.addSource === true && !only) {
    return { status: 200, payload: { ok: true, updated: 0, steps } };
  }
  const pull = await ensureZcodePluginsCloneFresh();
  // 限时从 60 秒放宽到 300 秒：同一条命令实测要 40-50 秒，GitHub 繁忙时
  // 出现过 90 秒以上，60 秒会把还在跑的同步当失败杀掉（报 Command failed）
  const sync = await runZcodeCli(['plugins', 'marketplace', 'update', ZCODE_PLUGINS_MARKETPLACE], 300000);
  lastMarketplaceSync = Date.now();
  steps.push({
    step: 'marketplace update',
    ok: sync.ok,
    output: [pull && !pull.ok ? `目录源刷新失败（git pull / 重克隆），本地目录源可能不是最新：${pull.output || pull.error}` : '', sync.output].filter(Boolean).join('\n'),
  });
  if (!sync.ok && sync.code !== 'cli-not-found') {
    return { status: 500, payload: { ok: false, code: 'plugins-update', error: sync.error || sync.output || 'marketplace update 失败', steps } };
  }
  const status = pluginUpdateStatus();
  if (!status) return { status: 200, payload: { ok: sync.ok, updated: 0, steps } };
  let updated = 0;
  for (const p of status.plugins) {
    if (only && p.name !== only) continue;
    if (p.installed && p.hasUpdate) {
      const r = await runZcodeCli(['plugins', 'update', `${p.name}@${ZCODE_PLUGINS_MARKETPLACE}`], 120000);
      steps.push({ step: `update ${p.name}`, ok: r.ok, output: r.output });
      if (r.ok) updated += 1;
    } else if (!p.installed && only) {
      // 安装只走单插件入口（name 指定＝各面板的安装卡）：
      // 全量“检查并更新”/启动自动更新只升级已装插件——卸载必须被尊重，
      // 未装插件一律由用户在各 tab 显式点安装
      const r = await runZcodeCli(['plugins', 'install', `${p.name}@${ZCODE_PLUGINS_MARKETPLACE}`], 120000);
      steps.push({ step: `install ${p.name}`, ok: r.ok, output: r.output });
      if (r.ok) updated += 1;
    }
  }
  return { status: 200, payload: { ok: steps.every((s) => s.ok), updated, steps, ...pluginUpdateStatus() } };
}

function enqueuePluginsUpdate(body) {
  const only = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : null;
  // 按目标键去重：单个槽位会被后到的不同目标顶掉，被顶掉的任务随后会重复跑。
  // 加源动作（addSource）单占一键：跟全量更新共用空键会被在途任务吞掉、源加不上
  const key = only || (body?.addSource === true ? ADD_SOURCE_JOB_KEY : UPDATE_JOB_KEY);
  const inflight = pluginsUpdateJobs.get(key);
  if (inflight) return inflight;
  const prev = pluginsUpdateQueue;
  const promise = (async () => {
    await prev;
    try {
      return await runPluginsUpdateJob(body);
    } finally {
      pluginsUpdateJobs.delete(key); // 同键去重保证此刻槽里就是自己，不用再比对
    }
  })();
  pluginsUpdateQueue = promise.then(() => undefined, () => undefined);
  pluginsUpdateJobs.set(key, promise);
  return promise;
}

// 读全局提示词（~/.zcode/AGENTS.md）；文件不存在视为空内容。
export function readAgents(agentsFile) {
  try {
    return [200, { ok: true, content: existsSync(agentsFile) ? readFileSync(agentsFile, 'utf8') : '' }];
  } catch (err) {
    return [500, { ok: false, code: 'agents-read', error: '读取 AGENTS.md 失败: ' + (err?.message || err) }];
  }
}

// 写全局提示词：覆盖前备份，临时文件 + 改名原子写；内容为空时移除文件（= 无全局提示词）。
// 导出以便测试脚本直接驱动。
export function writeAgents(body, agentsFile) {
  if (!body || typeof body.content !== 'string') {
    return [400, { ok: false, code: 'invalid-content', error: 'content 必须是字符串' }];
  }
  const empty = body.content.trim() === '';
  try {
    if (existsSync(agentsFile)) {
      try { copyFileSync(agentsFile, agentsFile + '.zcodepro-backup'); } catch { /* 备份失败不阻塞 */ }
      if (empty) {
        unlinkSync(agentsFile);
        return [200, { ok: true, content: '' }];
      }
    } else if (empty) {
      return [200, { ok: true, content: '' }];
    }
    // 改名目标取真实路径：直接 rename 到 agentsFile 会把符号链接本身替换成
    // 普通文件（dotfiles 管理的链接会丢）
    let real = agentsFile;
    try { real = realpathSync(agentsFile); } catch { /* 文件还不存在：直接写原路径 */ }
    const tmp = `${real}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者共用同一 .tmp 撕裂
    writeFileSync(tmp, body.content, 'utf8');
    renameSync(tmp, real);
  } catch (err) {
    return [500, { ok: false, code: 'agents-write', error: '写入 AGENTS.md 失败: ' + (err?.message || err) }];
  }
  return [200, { ok: true, content: body.content }];
}

// 路径不存在时的还原尝试。宿主把消息里的反斜杠路径渲染成文件 chip 时，markdown
// 会把 “\.” 当转义序列吃掉反斜杠（Administrator\.zcode 变成 Administrator.zcode），
// 其余分隔符再统一显示为 /，chip 上拿到的就是这种坏路径。把每个“段名.点开头后缀”
// 形式的段试着拆回两级（Administrator.zcode → Administrator/.zcode），哪个变体
// 真实存在就用哪个；都不存在返回 null，按原路径走 not-found。导出以便测试脚本直接驱动。
export function recoverSwallowedSeparator(rawPath) {
  const segs = String(rawPath).split(/[\\/]/);
  for (let i = 0; i < segs.length; i++) {
    const dot = segs[i].indexOf('.');
    if (dot <= 0) continue; // 段里没有点，或本身就是 .zcode 这类点开头目录
    const candidate = [...segs.slice(0, i), segs[i].slice(0, dot), segs[i].slice(dot), ...segs.slice(i + 1)].join(sep);
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

// 在系统文件管理器中定位文件：
// Linux 走 freedesktop FileManager1.ShowItems（Dolphin/Nautilus 均支持），无会话服务时回退打开所在目录；
// macOS 用 open -R；Windows 用 explorer /select。导出以便测试脚本直接驱动。
export function revealInFileManager(rawPath) {
  return new Promise((resolveReveal) => {
    let p = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!p || !isAbsolute(p)) {
      resolveReveal([400, { ok: false, code: 'invalid-path', error: '无效的路径' }]);
      return;
    }
    if (process.platform === 'darwin') {
      execFile('open', ['-R', p], { timeout: 5000 }, (err) => resolveReveal(err ? [500, { ok: false, error: err.message }] : [200, { ok: true }]));
      return;
    }
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', ['/select,' + p], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => resolveReveal([500, { ok: false, error: err.message }]));
      child.on('close', () => resolveReveal([200, { ok: true }]));
      return;
    }
    const uri = pathToFileURL(p).href;
    execFile('dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.FileManager1', '/org/freedesktop/FileManager1', 'org.freedesktop.FileManager1.ShowItems', `array:string:${uri}`, 'string:'], { timeout: 5000 }, (err) => {
      if (!err) {
        resolveReveal([200, { ok: true }]);
        return;
      }
      // 无 freedesktop 文件管理器服务时退而打开所在目录
      execFile('xdg-open', [dirname(p)], { timeout: 5000 }, (err2) => resolveReveal(err2 ? [500, { ok: false, error: err2.message }] : [200, { ok: true }]));
    });
  });
}

// 在系统文件管理器中打开文件夹本身（与 revealInFileManager 的定位不同）。
// macOS 用 open；Windows 用 explorer；Linux 用 xdg-open。导出以便测试脚本直接驱动。
export function openFolder(rawPath) {
  return new Promise((resolveOpen) => {
    const p = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!p || !isAbsolute(p)) {
      resolveOpen([400, { ok: false, code: 'invalid-path', error: '无效的路径' }]);
      return;
    }
    try {
      if (!existsSync(p) || !statSync(p).isDirectory()) {
        resolveOpen([400, { ok: false, code: 'not-found', error: '文件夹不存在' }]);
        return;
      }
    } catch (err) {
      resolveOpen([500, { ok: false, error: err?.message || String(err) }]);
      return;
    }
    const done = (err) => resolveOpen(err ? [500, { ok: false, error: err.message }] : [200, { ok: true }]);
    if (process.platform === 'darwin') execFile('open', [p], { timeout: 5000 }, done);
    else if (process.platform === 'win32') {
      const child = spawn('explorer.exe', [p], { detached: true, stdio: 'ignore' });
      child.on('error', done);
      child.on('close', () => done(null));
    } else execFile('xdg-open', [p], { timeout: 5000 }, done);
  });
}

// 用系统默认应用打开文件（或文件夹）：macOS 用 open；Windows 走 rundll32 的
// FileProtocolHandler（等价 ShellExecute，启动失败时退回 cmd start）；Linux 用
// xdg-open。导出以便测试脚本直接驱动。Windows 上不能用 explorer.exe <文件路径>：
// 那只会在资源管理器里定位该文件（打开所在目录并选中），不会启动默认关联应用。
export function openWithDefaultApp(rawPath) {
  return new Promise((resolveOpen) => {
    let p = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!p || !isAbsolute(p)) {
      resolveOpen([400, { ok: false, code: 'invalid-path', error: '无效的路径' }]);
      return;
    }
    if (!existsSync(p)) {
      // chip 带来的路径可能被宿主渲染弄坏（见 recoverSwallowedSeparator），先试还原
      const recovered = recoverSwallowedSeparator(p);
      if (!recovered) {
        resolveOpen([400, { ok: false, code: 'not-found', error: '文件不存在' }]);
        return;
      }
      p = recovered;
    }
    const done = (err) => resolveOpen(err ? [500, { ok: false, error: err.message }] : [200, { ok: true }]);
    if (process.platform === 'darwin') execFile('open', [p], { timeout: 5000 }, done);
    else if (process.platform === 'win32') {
      // rundll32 的参数不经 shell 解释，路径里的空格、%、& 等字符都安全；
      // start 的第一个引号参数是窗口标题，兜底时必须先给空标题再给路径。
      // 进程拉起即算成功：系统里没有该类型的关联应用时 rundll32 会弹
      // “你要如何打开这个文件”对话框并一直挂着，不能等它退出才回话
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        done(err);
      };
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', p], { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('spawn', () => finish(null));
      child.on('error', () => {
        // cmd 兜底里路径不能直接拼进命令行（%VAR% 会被展开改写命令结构）：
        // 走环境变量传入，% 的展开是单遍、变量值不会被二次扫描
        const viaCmd = spawn('cmd.exe', ['/d /s /c start "" "%ZP_OPEN%"'], {
          env: { ...process.env, ZP_OPEN: p },
          windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true,
        });
        viaCmd.on('spawn', () => finish(null));
        viaCmd.on('error', finish);
      });
    } else execFile('xdg-open', [p], { timeout: 5000 }, done);
  });
}

// 设置/清除项目自定义别名（纯渲染层，不动磁盘与任何 ZCode 数据）。
// alias 传空字符串/null 即清除该项目条目。
export async function setAlias(body, configFile) {
  const raw = typeof body?.path === 'string' ? body.path.trim() : '';
  // 先校验再 resolve：resolve 会把相对路径悄悄变绝对，绕过校验
  if (!raw || !isAbsolute(raw)) return [400, { ok: false, error: '无效的项目路径' }];
  const path = resolve(raw);
  const name = typeof body?.alias === 'string' ? body.alias.trim() : '';
  if (name) {
    if (name.length > 100) return [400, { ok: false, error: '别名过长（最多 100 字符）', code: 'name-too-long' }];
    if (/[\r\n\0]/.test(name)) return [400, { ok: false, error: '别名不能包含换行等控制字符', code: 'name-invalid-chars' }];
  }
  // 读改写放进跨进程锁内同步执行，防止与别的写入方互相覆盖整份配置
  return withConfigLock(configFile, () => {
    const config = loadConfig(configFile);
    if (!config.aliases || typeof config.aliases !== 'object') config.aliases = {};
    if (name) config.aliases[path] = name;
    else delete config.aliases[path];
    try {
      if (!saveConfig(configFile, config)) {
        return [500, { ok: false, code: 'config-unreadable', error: 'zcodepro.json 读取失败或已损坏，保存中止（请先修好配置文件）' }];
      }
    } catch (err) {
      return [500, { ok: false, code: 'config-save', error: '保存配置失败: ' + (err?.message || err) }];
    }
    return [200, { ok: true, path, alias: name, aliases: config.aliases }];
  });
}

function invalidProjectName(name) {
  if (typeof name !== 'string') return '名称必须是字符串';
  const n = name.trim();
  if (!n) return '名称不能为空';
  if (n === '.' || n === '..') return '名称不能是 . 或 ..';
  if (n.length > 100) return '名称过长（最多 100 字符）';
  if (/[\\/:*?"<>|\0]/.test(n)) return '名称不能包含 \\ / : * ? " < > | 等字符';
  if (/^\s|\s$/.test(name)) return '名称首尾不能有空格';
  return null;
}

// 修改项目位置：把项目的记录（最近项目/标签页/任务索引/别名）重新指向另一个文件夹。
// 不移动、不修改任何目录；目标文件夹必须已存在。导出以便测试脚本直接驱动。
export async function relocateProject(body, dataRoot) {
  const rawOld = typeof body?.path === 'string' ? body.path.trim() : '';
  const rawNew = typeof body?.newPath === 'string' ? body.newPath.trim() : '';
  if (!rawOld || !isAbsolute(rawOld)) return [400, { ok: false, error: '无效的项目路径' }];
  if (!rawNew || !isAbsolute(rawNew)) return [400, { ok: false, code: 'invalid-path', error: '无效的新位置' }];
  const norm = (p) => p.replace(/[\\/]+$/, '');
  const oldPath = resolve(rawOld);
  const newPath = resolve(rawNew);
  if (norm(newPath) === norm(oldPath)) return [400, { ok: false, code: 'same-path', error: '新位置与当前位置相同' }];
  const nameError = invalidProjectName(basename(norm(newPath)));
  if (nameError) return [400, { ok: false, code: 'invalid-path', error: nameError }];
  // 数据目录护栏：不得指向 ZCode 数据目录内部（优先于存在性检查）
  if (newPath === dataRoot || newPath.startsWith(norm(dataRoot) + sep)) {
    return [400, { ok: false, code: 'protected-path', error: '拒绝指向 ZCode 数据目录内部路径' }];
  }

  let isDir = false;
  try { isDir = existsSync(newPath) && statSync(newPath).isDirectory(); } catch { /* ignore */ }
  if (!isDir) return [404, { ok: false, code: 'new-not-found', error: '目标文件夹不存在: ' + newPath }];

  // 任务索引：存在且有驱动时同步。先预检写锁——任何写入前发现拿不到锁直接失败。
  const indexFile = taskIndexPath(dataRoot);
  const indexExists = existsSync(indexFile);
  const syncIndex = indexExists && (await taskIndexDriverAvailable());
  if (syncIndex) {
    try {
      await probeTaskIndexWritable(dataRoot);
    } catch (err) {
      return [503, { ok: false, code: err.code || 'index-error', error: String(err?.message || err) }];
    }
  }

  // setting.json 路径引用同步（recentProjects / lastWorkspaceSession / webRemoteControl…）；
  // 写回前比对 mtime 的重算逻辑在 remapSettingsPathsAtomic 里
  const settingsFile = join(dataRoot, 'v2', 'setting.json');
  try {
    remapSettingsPathsAtomic(settingsFile, oldPath, newPath);
  } catch (err) {
    return [500, { ok: false, error: '更新 setting.json 失败: ' + (err?.message || err) }];
  }

  // 任务索引同步；失败则回滚 setting.json，保持两边一致
  if (syncIndex) {
    try {
      await remapTaskIndexPaths(dataRoot, oldPath, newPath);
    } catch (err) {
      try {
        remapSettingsPathsAtomic(settingsFile, newPath, oldPath);
      } catch { /* 回滚失败：setting.json.zcodepro-backup 仍有兜底 */ }
      return [500, {
        ok: false,
        code: err.code || 'index-remap-failed',
        error: '更新任务索引失败（已回滚配置更新）: ' + (err?.message || err),
      }];
    }
  }

  // 别名随迁（仅渲染层数据，失败不影响结果）；读改写放进跨进程锁内同步执行，
  // 防止与别的写入方互相覆盖整份配置
  try {
    await withConfigLock(join(dataRoot, 'zcodepro.json'), () => {
      const config = loadConfig(join(dataRoot, 'zcodepro.json'));
      const aliases = config.aliases || {};
      if (Object.prototype.hasOwnProperty.call(aliases, oldPath)) {
        const v = aliases[oldPath];
        delete aliases[oldPath];
        aliases[newPath] = v;
        saveConfig(join(dataRoot, 'zcodepro.json'), config);
      }
    });
  } catch { /* ignore */ }

  return [200, {
    ok: true,
    oldPath,
    newPath,
    reload: true,
    indexSynced: syncIndex || !indexExists,
    ...(indexExists && !syncIndex
      ? { warning: '任务索引未更新：本机缺少 SQLite 支持（需 Node ≥23.4 或 sqlite3 命令），旧任务条目可能仍指向旧路径。' }
      : {}),
  }];
}
