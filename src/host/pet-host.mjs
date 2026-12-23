// 桌面宠物宿主：管宠物包、Electron 运行环境、宠物子进程、状态合并和宠物提醒。
// 注入页面通过 /pet/report 上报活跃/等待会话，CLI 日志提供完成/失败事件；
// 这里算出一份状态推给宠物窗，宠物窗只负责画。

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultPetConfig, mergePetConfig, pickPetPack } from './pet-config.mjs';
import { listPetPacks, petPacksForClient, BUILTIN_PET_ID } from './pet-pack.mjs';
import { normalizePetLocale, petTexts } from './pet-i18n.mjs';
import { createPetState } from './pet-state.mjs';
import { createPetLogTail } from './pet-log-tail.mjs';
import { ensureElectron, ELECTRON_VERSION } from './pet-electron.mjs';
import { listTaskStatuses } from './taskIndex.mjs';
import { registerPetHooks, hooksEnabled as readHooksEnabled, petHookDescriptorPath, petHookScriptPath } from './pet-hooks.mjs';
import { searchMarket, downloadMarketPet, importPetFile, deletePet as deletePetDir, testMarket, fetchMarketImage, detectImage } from './pet-market.mjs';

const HOST_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PET_APP_DIR = resolve(HOST_DIR, '..', 'pet-app');
const TOOL_THROTTLE_MS = 500;
// “我的宠物”缩略图的缓存：放在数据目录的 desktop-pet/thumbs 下，不写进宠物自己的目录。
// 文件名 = <id 的十六进制>.<精灵图大小>-<修改时间毫秒>.png：id 转成十六进制是为了只留下安全的文件名字符，
// 带上精灵图的大小和修改时间，换图后旧缓存自然不再命中
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const THUMBNAIL_MAX_BASE64 = 400_000;
function thumbnailFile(dataRoot, pack) {
  try {
    const stat = statSync(pack.spritesheetPath);
    const name = `${Buffer.from(pack.id, 'utf8').toString('hex')}.${stat.size}-${Math.floor(stat.mtimeMs)}.png`;
    return join(dataRoot, 'desktop-pet', 'thumbs', name);
  } catch {
    return '';
  }
}
// 设置页交回来的缩略图只收 PNG 的 data URL，别的一律拒掉
function parsePngDataUrl(dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(typeof dataUrl === 'string' ? dataUrl : '');
  if (!m || m[1].length > THUMBNAIL_MAX_BASE64) return null;
  const buf = Buffer.from(m[1], 'base64');
  return buf.subarray(0, 4).equals(PNG_SIGNATURE) ? buf : null;
}
const PREVIEW_MODES = new Set([
  'idle', 'running', 'waiting', 'failed', 'review', 'waving', 'jumping', 'running-left', 'running-right',
]);

function isFileNonEmpty(file) {
  try {
    const st = statSync(file);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function pickString(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function truncateText(text, max = 48) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function toolTarget(toolName, input) {
  if (typeof input === 'string') return truncateText(input, 48);
  if (!input || typeof input !== 'object') return '';
  const file = pickString(input, ['file_path', 'filePath', 'path']);
  if (file) return basename(file).slice(0, 80);
  const command = pickString(input, ['command', 'cmd']);
  if (command) return truncateText(command, 48);
  const pattern = pickString(input, ['pattern', 'glob']);
  if (pattern) return truncateText(pattern, 32);
  const description = pickString(input, ['description']);
  if (description) return truncateText(description, 40);
  const url = pickString(input, ['url']);
  if (url) return truncateText(url, 40);
  const query = pickString(input, ['query']);
  if (query) return truncateText(query, 40);
  const prompt = pickString(input, ['prompt']);
  if (prompt) return truncateText(prompt, 40);
  return '';
}

export function normalizeHookEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = pickString(raw, ['hook_event_name', 'hookEventName', 'event', 'name']);
  if (!name) return null;
  const id = pickString(raw, ['sessionId', 'session_id', 'sessionID']);
  const turnId = pickString(raw, ['turnId', 'turn_id']);
  const tool = pickString(raw, ['toolName', 'tool_name']);
  const input = raw.toolInput ?? raw.tool_input ?? raw.input ?? null;
  const target = toolTarget(tool, input);
  const errRaw = raw.error ?? raw.error_message ?? raw.errorMessage ?? raw.toolError ?? raw.tool_error;
  let detail = '';
  if (typeof errRaw === 'string') detail = errRaw;
  else if (errRaw && typeof errRaw === 'object') detail = pickString(errRaw, ['message', 'code', 'name']);
  if (name === 'SessionStart') return { phase: 'greet', id, turnId, source: pickString(raw, ['source']) };
  if (name === 'UserPromptSubmit') return { phase: 'thinking', id, turnId, tool: '', target: '', detail: '', prompt: pickString(raw, ['prompt']) };
  if (name === 'PreToolUse') return { phase: 'start', id, turnId, tool, target, detail: '' };
  if (name === 'PostToolUse') return { phase: 'done', id, turnId, tool, target, detail: '' };
  if (name === 'PostToolUseFailure') return { phase: 'failed', id, turnId, tool, target, detail };
  if (name === 'PermissionRequest') return { phase: 'permission', id, turnId, tool, target, detail: '' };
  if (name === 'Stop') {
    const responseText = pickString(raw, [
      'last_assistant_message', 'lastAssistantMessage', 'responseText', 'response_text',
      'responsePreview', 'response_preview', 'assistant_message', 'assistantMessage',
    ]);
    return { phase: 'stop', id, turnId, tool: '', target: '', detail: '', responseText };
  }
  return null;
}

export function createPetHost({
  dataRoot,
  configFile,
  loadConfig = () => ({ pet: defaultPetConfig() }),
  saveConfig = () => true,
  withConfigLock = async (_file, fn) => fn(),
  logDirFn = () => '',
  getProxyUrl = () => '',
  // 宠物市场访问 codex-pets.net 时走的代理；不传时沿用 getProxyUrl（运行组件下载用的那一档）
  getMarketProxyUrl = null,
  initialLangFn = () => 'en',
  platform = process.platform,
  arch = process.arch,
  electronEnsure = ensureElectron,
  petAppDir = DEFAULT_PET_APP_DIR,
  homeDir,
  now = () => Date.now(),
  zcodeConfigFile = '',
  hookDescriptorFile = '',
  hooksEnabledFn = null,
  getTodayUsage = () => null,
  focusZcode = null,
  marketFetchImpl = undefined,
} = {}) {
  let currentConfig = defaultPetConfig();
  let locale = normalizePetLocale(initialLangFn());
  let labels = petTexts(locale);
  let packs = [];
  let effectivePack = null;
  let petState = null;
  let logTail = null;
  let tickTimer = null;
  let child = null;
  let startToken = 0;
  let ensurePromise = null;
  let abortDownload = null;
  let disposed = false;
  let previewMode = null;
  let status = { phase: 'stopped', progress: null, error: '' };
  let childReady = false;
  let childStderr = '';
  let lastConfigKey = '';
  let lastStateKey = '';
  let logQueue = Promise.resolve();
  let tickBusy = false;
  let usageCache = { at: 0, value: null };
  let toolTimer = null;
  let toolPending = null;
  let lastToolAt = 0;
  const titleInflight = new Set();
  const titlesCache = new Map();
  const titleMissAt = new Map();
  const uiWaiters = new Set();
  let pendingUiCommand = null;

  const userHome = () => homeDir || homedir();
  const hookDescriptor = () => hookDescriptorFile || petHookDescriptorPath(dataRoot);
  const syncHooks = (enabled) => {
    if (!zcodeConfigFile) return;
    try {
      registerPetHooks({
        configFile: zcodeConfigFile,
        enabled: Boolean(enabled),
        scriptPath: petHookScriptPath(),
        descriptorFile: hookDescriptor(),
      });
    } catch { /* hook 登记失败不影响宠物运行 */ }
  };
  const getUsageRaw = () => {
    if (typeof getTodayUsage !== 'function') return null;
    // 5 秒内算过的结果直接用；取不到（null）也缓存 5 秒，不然每次推送状态（200 毫秒一次）都重扫一遍记录
    if (usageCache.at && now() - usageCache.at < 5000) return usageCache.value;
    let value = null;
    try {
      const raw = getTodayUsage();
      if (raw && typeof raw === 'object') {
        value = { tokens: Math.max(0, Number(raw.tokens) || 0), calls: Math.max(0, Number(raw.calls) || 0) };
      }
    } catch { value = null; }
    usageCache = { at: now(), value };
    return value;
  };
  const formatTokens = (n) => {
    try {
      let tag = locale;
      if (locale === 'zh') tag = 'zh-CN';
      else if (locale === 'en') tag = 'en-US';
      return new Intl.NumberFormat(tag, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
    } catch {
      return String(n);
    }
  };
  const buildUsageText = () => {
    const raw = getUsageRaw();
    if (!raw) return null;
    if (raw.tokens <= 0 && raw.calls <= 0) return { title: labels.usageTitle, status: labels.usageEmpty };
    return {
      title: labels.usageTitle,
      status: labels.usageValue.replaceAll('{tokens}', formatTokens(raw.tokens)).replaceAll('{calls}', String(raw.calls)),
    };
  };
  // 宠物市场用不用代理由宿主按“桌面宠物市场”开关决定：开关关着或没配软件代理时拿到空串，即直连
  const marketProxy = () => {
    const fn = typeof getMarketProxyUrl === 'function' ? getMarketProxyUrl : getProxyUrl;
    return typeof fn === 'function' ? (fn() || '') : '';
  };

  const writeJsonLine = (res, obj) => {
    if (res.writableEnded || res.headersSent) return;
    const body = JSON.stringify(obj);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-ZCodePro-Token',
    });
    res.end(body);
  };

  const refreshPacks = () => {
    const hiddenBuiltinIds = currentConfig.deletedBuiltinPets || [];
    packs = listPetPacks(homeDir ? { home: homeDir, hiddenBuiltinIds } : { hiddenBuiltinIds });
    effectivePack = pickPetPack(packs, currentConfig.petId);
    return packs;
  };

  const updateLocale = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return false;
    const next = normalizePetLocale(raw);
    if (next === locale) return false;
    locale = next;
    labels = petTexts(locale);
    petState?.setTexts(labels);
    pushState();
    return true;
  };

  const sendToChild = (obj) => {
    if (!child || child.killed || !child.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  };

  const sendConfigMessage = () => {
    if (!child) return;
    const pack = effectivePack
      ? { id: effectivePack.id, displayName: effectivePack.displayName, spritesheetPath: effectivePack.spritesheetPath }
      : null;
    const payload = {
      type: 'config',
      config: {
        petId: effectivePack?.id || currentConfig.petId,
        scale: currentConfig.scale,
        alwaysOnTop: currentConfig.alwaysOnTop,
        patrol: currentConfig.patrol,
        patrolPauseMin: currentConfig.patrolPauseMin,
        // 动作节奏表：宠物窗按每种动作的速度、三种常驻动作的停顿和三类气泡的显示时间来播
        actionTiming: currentConfig.actionTiming,
      },
      pack,
      packs: petPacksForClient(packs),
      locale,
    };
    const key = JSON.stringify(payload);
    if (key === lastConfigKey) return;
    lastConfigKey = key;
    sendToChild(payload);
  };

  const sendPreview = () => {
    if (!child) return;
    sendToChild({ type: 'preview', mode: previewMode });
  };

  const fetchTitles = async (ids) => {
    if (!ids.length) return {};
    try {
      const statuses = await listTaskStatuses(dataRoot, ids);
      if (!statuses) return {};
      const out = {};
      for (const id of ids) {
        const title = statuses[id] && typeof statuses[id].title === 'string' ? statuses[id].title.trim().slice(0, 200) : '';
        if (!title) continue;
        out[id] = title;
        titlesCache.set(id, { title, at: now() });
        petState?.setTitle(id, title);
      }
      return out;
    } catch {
      return {};
    }
  };

  const resolveTitle = async (id) => {
    const known = petState?.getTitle(id);
    if (known) return known;
    const cached = titlesCache.get(id);
    if (cached && cached.title && now() - cached.at < 30_000) return cached.title;
    const found = await fetchTitles([id]);
    return found[id] || '';
  };

  const ensureTitles = async (ids) => {
    const missing = [];
    const at = now();
    for (const raw of ids || []) {
      const id = String(raw || '').trim();
      if (!id || titleInflight.has(id)) continue;
      if (petState?.getTitle(id)) continue;
      const cached = titlesCache.get(id);
      if (cached && cached.title && at - cached.at < 30_000) continue;
      const missAt = titleMissAt.get(id);
      if (missAt !== undefined && at - missAt < 10_000) continue;
      titleInflight.add(id);
      missing.push(id);
    }
    if (!missing.length) return;
    let changed = false;
    try {
      const statuses = await listTaskStatuses(dataRoot, missing).catch(() => null);
      for (const id of missing) {
        const title = statuses && statuses[id] && typeof statuses[id].title === 'string'
          ? statuses[id].title.trim().slice(0, 200)
          : '';
        if (!title) {
          titleMissAt.set(id, now());
          continue;
        }
        titleMissAt.delete(id);
        titlesCache.set(id, { title, at: now() });
        if (petState && petState.setTitle(id, title)) changed = true;
      }
    } catch { /* 标题查不到就先用兜底文案 */ } finally {
      for (const id of missing) titleInflight.delete(id);
    }
    if (changed) pushState();
  };

  const pushState = (force = false) => {
    if (!child || !petState) return;
    const snap = petState.snapshot();
    const payload = { type: 'state', mode: snap.mode, notice: snap.notice, usage: buildUsageText() };
    const key = JSON.stringify(payload);
    if (force) lastStateKey = '';
    if (key !== lastStateKey) {
      lastStateKey = key;
      sendToChild(payload);
    }
    if (snap.waitingIds.length) void ensureTitles(snap.waitingIds);
  };

  const handleLogEvent = (evt) => {
    logQueue = logQueue.then(async () => {
      if (!petState || disposed) return;
      const title = await resolveTitle(evt.id);
      if (!petState || disposed) return;
      usageCache = { at: 0, value: null };
      petState.handleLogEvent(evt, { title });
      pushState();
    }).catch(() => {});
  };

  const applyPendingTool = () => {
    toolTimer = null;
    if (disposed || !petState || currentConfig.enabled !== true || currentConfig.toolEvents === false) {
      toolPending = null;
      return;
    }
    const evt = toolPending;
    toolPending = null;
    if (!evt) return;
    lastToolAt = now();
    if (petState.handleHookEvent(evt)) pushState();
  };

  // 连续工具事件之间至少间隔半秒，只保留最新的那条待显示，避免动画一两帧就被下一次切换打断
  const handleToolEvent = (evt) => {
    const t = now();
    if (!toolPending && t - lastToolAt >= TOOL_THROTTLE_MS) {
      lastToolAt = t;
      if (petState.handleHookEvent(evt)) pushState();
      return true;
    }
    toolPending = evt;
    if (!toolTimer) {
      const delay = Math.max(1, TOOL_THROTTLE_MS - Math.max(0, t - lastToolAt));
      toolTimer = setTimeout(applyPendingTool, delay);
      toolTimer.unref?.();
    }
    return true;
  };

  const stopLogAndState = () => {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (toolTimer) {
      clearTimeout(toolTimer);
      toolTimer = null;
    }
    toolPending = null;
    lastToolAt = 0;
    logTail?.stop();
    logTail = null;
    petState = null;
    lastStateKey = '';
    logQueue = Promise.resolve();
  };

  const stopChild = () => {
    const proc = child;
    if (!proc) return;
    child = null;
    childReady = false;
    lastConfigKey = '';
    lastStateKey = '';
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(JSON.stringify({ type: 'quit' }) + '\n');
        proc.stdin.end();
      }
    } catch { /* ignore */ }
    const timer = setTimeout(() => {
      try { if (proc.exitCode === null) proc.kill(); } catch { /* ignore */ }
    }, 500);
    timer.unref?.();
  };

  const patchConfig = async (patch) => {
    if (!configFile) return false;
    let saved = null;
    await withConfigLock(configFile, () => {
      const cur = loadConfig(configFile);
      const next = { ...cur, pet: mergePetConfig(patch, mergePetConfig(cur && cur.pet)) };
      if (!saveConfig(configFile, next)) return;
      saved = next;
    });
    return saved;
  };

  const revertEnabledAfterFailure = async (token) => {
    if (disposed || token !== startToken) return;
    if (!currentConfig.enabled) return;
    currentConfig = { ...currentConfig, enabled: false };
    syncHooks(false);
    stopChild();
    stopLogAndState();
    try {
      await patchConfig({ enabled: false });
    } catch { /* 写不回配置也保持内存里关闭 */ }
  };

  const failStart = async (token, reason) => {
    if (disposed || token !== startToken) return;
    status.phase = 'error';
    status.progress = null;
    status.error = String(reason || '启动失败').slice(0, 300);
    console.warn('[zcodepro] desktop pet failed:', status.error);
    await revertEnabledAfterFailure(token);
  };

  const handlePetMessage = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      if (!child) return;
      childReady = true;
      status.phase = 'running';
      status.progress = null;
      status.error = '';
      lastConfigKey = '';
      lastStateKey = '';
      sendConfigMessage();
      sendPreview();
      pushState(true);
      return;
    }
    if (msg.type === 'contextMenu') {
      refreshPacks();
      sendToChild({
        type: 'showMenu',
        packs: petPacksForClient(packs),
        currentPetId: effectivePack?.id || currentConfig.petId,
        labels,
      });
      return;
    }
    if (msg.type === 'openSettings') {
      enqueueUiCommand({ type: 'openSettings', tab: 'pet' });
      return;
    }
    if (msg.type === 'focusZcode') {
      if (typeof focusZcode === 'function') {
        try { focusZcode(); } catch { /* 唤起失败不影响宠物本身 */ }
      }
      return;
    }
    if (msg.type === 'setPet') {
      const id = typeof msg.petId === 'string' ? msg.petId.trim() : '';
      refreshPacks();
      if (!id || !packs.some((p) => p.id === id)) return;
      void (async () => {
        const saved = await patchConfig({ petId: id }).catch(() => null);
        if (!saved) return;
        await syncConfig(saved);
      })().catch(() => {});
      return;
    }
    if (msg.type === 'disablePet') {
      void (async () => {
        const saved = await patchConfig({ enabled: false }).catch(() => null);
        if (!saved) return;
        await syncConfig(saved);
      })().catch(() => {});
    }
  };

  const spawnPet = (exePath, token) => {
    if (disposed || token !== startToken || !currentConfig.enabled) return;
    if (child) return;
    if (!isFileNonEmpty(join(petAppDir, 'main.cjs'))) {
      void failStart(token, `找不到宠物程序：${join(petAppDir, 'main.cjs')}`);
      return;
    }
    const args = [];
    if (platform === 'linux' && process.env.WAYLAND_DISPLAY && process.env.DISPLAY) {
      args.push('--ozone-platform=x11');
    }
    args.push(petAppDir);
    const posFile = join(dataRoot, 'desktop-pet', 'pet-window.json');
    // 宿主本身可能以 ELECTRON_RUN_AS_NODE=1 复用 ZCode 的 Electron 运行；这个变量
    // 不能传给宠物 Electron，否则它也会以纯 Node 模式启动，窗口出不来
    const childEnv = { ...process.env, ZCODEPRO_PET_POS_FILE: posFile };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    let proc;
    try {
      proc = spawn(exePath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
        windowsHide: true,
      });
    } catch (err) {
      void failStart(token, err?.message || String(err));
      return;
    }
    child = proc;
    childReady = false;
    childStderr = '';
    lastConfigKey = '';
    lastStateKey = '';
    status.phase = 'starting';
    status.progress = null;
    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (!line || !line.trim() || child !== proc) return;
      try {
        handlePetMessage(JSON.parse(line));
      } catch { /* 忽略无法解析的输出 */ }
    });
    proc.stderr?.on('data', (d) => {
      childStderr += d.toString('utf8');
      if (childStderr.length > 4000) childStderr = childStderr.slice(-4000);
    });
    const onFailure = (reason) => {
      if (child !== proc) return;
      child = null;
      childReady = false;
      if (!currentConfig.enabled || disposed) return;
      const tail = childStderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || '';
      const detail = tail ? `${reason}：${tail.slice(0, 200)}` : reason;
      void failStart(token, detail);
    };
    proc.on('error', (err) => onFailure(err?.message || String(err)));
    proc.on('exit', (code, signal) => onFailure(`宠物进程已退出 (${code ?? signal ?? '?'})`));
    // 先推配置：宠物进程的 stdin 管道会缓存这两行，等它开始读就能拿到
    sendConfigMessage();
    sendPreview();
    pushState(true);
  };

  const ensureAndSpawn = (token) => {
    if (disposed || token !== startToken || !currentConfig.enabled) return;
    if (child) {
      sendConfigMessage();
      return;
    }
    if (ensurePromise) return;
    const overrideRaw = (process.env.ZCODEPRO_PET_ELECTRON_PATH || '').trim();
    const override = overrideRaw && isFileNonEmpty(overrideRaw) ? overrideRaw : '';
    if (override) {
      spawnPet(override, token);
      return;
    }
    status.phase = 'starting';
    status.progress = null;
    status.error = '';
    abortDownload = new AbortController();
    const signal = abortDownload.signal;
    let task = null;
    task = electronEnsure({
      dataRoot,
      locale,
      proxyUrl: getProxyUrl() || '',
      platform,
      arch,
      signal,
      onProgress: (p) => {
        if (token !== startToken || disposed) return;
        if (p.phase === 'extracting') {
          status.phase = 'extracting';
          status.progress = {
            phase: 'extracting',
            source: p.source || '',
            entriesDone: p.entriesDone || 0,
            totalEntries: p.totalEntries || 0,
            percent: p.percent || 0,
          };
        } else {
          status.phase = 'downloading';
          status.progress = {
            phase: 'downloading',
            source: p.source || '',
            transferred: p.transferred || 0,
            total: p.total || 0,
            percent: p.percent || 0,
          };
        }
      },
    }).then((result) => {
      if (ensurePromise === task) ensurePromise = null;
      if (abortDownload && abortDownload.signal === signal) abortDownload = null;
      if (disposed || token !== startToken || !currentConfig.enabled) return;
      status.phase = 'starting';
      status.progress = null;
      spawnPet(result.exePath, token);
    }).catch((err) => {
      if (ensurePromise === task) ensurePromise = null;
      if (abortDownload && abortDownload.signal === signal) abortDownload = null;
      if (disposed || token !== startToken) return;
      if (err?.name === 'AbortError') return;
      return failStart(token, err?.message || String(err));
    });
    ensurePromise = task;
  };

  const syncConfig = async (config, opts = {}) => {
    if (disposed) return;
    if (opts && typeof opts.lang === 'string') updateLocale(opts.lang);
    const pet = mergePetConfig(config && config.pet);
    currentConfig = pet;
    usageCache = { at: 0, value: null };
    syncHooks(pet.enabled && pet.toolEvents);
    if (petState) petState.setNotify({ done: pet.notifyDone, fail: pet.notifyFail });
    if (!pet.enabled) {
      startToken += 1;
      try { abortDownload?.abort(); } catch { /* ignore */ }
      abortDownload = null;
      ensurePromise = null;
      stopChild();
      stopLogAndState();
      previewMode = null;
      status.progress = null;
      if (status.phase !== 'error') {
        status.phase = 'stopped';
        status.error = '';
      }
      return;
    }
    refreshPacks();
    if (!effectivePack) {
      status.phase = 'error';
      status.progress = null;
      status.error = '没有可用的宠物包';
      syncHooks(false);
      const saved = await patchConfig({ enabled: false }).catch(() => null);
      currentConfig = { ...currentConfig, enabled: false };
      if (saved) currentConfig = mergePetConfig(saved.pet);
      return;
    }
    if (!petState) {
      petState = createPetState({
        now,
        texts: labels,
        notifyDone: pet.notifyDone,
        notifyFail: pet.notifyFail,
      });
      logTail = createPetLogTail({
        logDirFn,
        now,
        onEvent: handleLogEvent,
      });
      logTail.start();
      tickTimer = setInterval(() => {
        if (tickBusy || !petState) return;
        tickBusy = true;
        try { pushState(); } finally { tickBusy = false; }
      }, 200);
      tickTimer.unref?.();
    }
    // 过场和短动作的停留时间、气泡的显示时间由宿主算（见 pet-state），建出状态对象后和每次改设置时都同步一次
    petState.setTiming(pet.actionTiming);
    if (child) {
      sendConfigMessage();
      pushState();
      return;
    }
    if (ensurePromise) return;
    const token = ++startToken;
    ensureAndSpawn(token);
  };

  const publicStatus = () => {
    let hooksOn = true;
    if (typeof hooksEnabledFn === 'function') hooksOn = Boolean(hooksEnabledFn());
    else if (zcodeConfigFile) hooksOn = readHooksEnabled(zcodeConfigFile);
    return {
      ok: true,
      phase: status.phase,
      progress: status.progress,
      error: status.error,
      enabled: currentConfig.enabled === true,
      pet: { ...currentConfig },
      effectivePetId: effectivePack?.id || '',
      electronVersion: ELECTRON_VERSION,
      language: locale,
      hooksEnabled: hooksOn,
    };
  };

  function enqueueUiCommand(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    const waiter = uiWaiters.values().next().value;
    if (waiter) {
      uiWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.done = true;
      writeJsonLine(waiter.res, { ok: true, command: cmd });
      return;
    }
    pendingUiCommand = cmd;
  }

  return {
    start(config, opts = {}) {
      return syncConfig(config, opts);
    },
    syncConfig,
    report(body) {
      if (!petState || disposed) return false;
      if (body && typeof body === 'object') {
        if (typeof body.lang === 'string') updateLocale(body.lang);
        const ok = petState.report(body);
        if (ok) {
          pushState();
          const snap = petState.snapshot();
          if (snap.waitingIds.length) void ensureTitles(snap.waitingIds);
        }
        return ok;
      }
      return false;
    },
    handleHookEvent(raw) {
      if (disposed || !petState || currentConfig.enabled !== true || currentConfig.toolEvents === false) return false;
      const evt = normalizeHookEvent(raw);
      if (!evt) return false;
      if (evt.id && evt.id.startsWith('sess_subagent_')) return false;
      if (evt.phase === 'stop') {
        if (toolTimer) {
          clearTimeout(toolTimer);
          toolTimer = null;
        }
        toolPending = null;
        logQueue = logQueue.then(async () => {
          if (!petState || disposed) return;
          let title = '';
          if (!evt.responseText && evt.id) title = await resolveTitle(evt.id);
          if (!petState || disposed) return;
          usageCache = { at: 0, value: null };
          petState.handleHookEvent(evt, { title });
          pushState();
        }).catch(() => {});
        return true;
      }
      return handleToolEvent(evt);
    },
    async searchMarket(params = {}) {
      return searchMarket({
        q: params && params.q,
        kind: params && params.kind,
        sort: params && params.sort,
        random: params && params.random,
        page: params && params.page,
        pageSize: params && params.pageSize,
        // 来源：留空是 codex-pets.net，petdex 是 petdex.dev
        source: params && params.source,
        proxyUrl: marketProxy(),
        fetchImpl: marketFetchImpl,
      });
    },
    async testMarket(params = {}) {
      // source 留空时两个来源都测
      return testMarket({ source: (params && params.source) || '', proxyUrl: marketProxy(), fetchImpl: marketFetchImpl });
    },
    async marketImage(url) {
      return fetchMarketImage({ url, proxyUrl: marketProxy(), fetchImpl: marketFetchImpl });
    },
    async downloadMarketPet(id) {
      const petId = String(id || '').trim();
      // 内置宠物“删除”只是记进隐藏列表，包文件还在仓库资源目录里：在市场里再下同一只时
      // 不用真下载，把它从隐藏列表拿掉就恢复了（否则底层会按“内置宠物不能覆盖”拒绝）
      if ((currentConfig.deletedBuiltinPets || []).includes(petId)
        && listPetPacks({ home: userHome(), hiddenBuiltinIds: [] }).some((p) => p.source === 'builtin' && p.id === petId)) {
        const saved = await patchConfig({ deletedBuiltinPets: currentConfig.deletedBuiltinPets.filter((v) => v !== petId) });
        if (!saved) throw new Error('保存宠物配置失败');
        currentConfig = mergePetConfig(saved.pet);
        refreshPacks();
        lastConfigKey = '';
        sendConfigMessage();
        pushState();
        const restored = packs.find((p) => p.id === petId);
        return { id: petId, displayName: restored ? restored.displayName : petId, description: restored ? restored.description : '', source: 'builtin' };
      }
      const pack = await downloadMarketPet({
        id,
        homeDir: userHome(),
        proxyUrl: marketProxy(),
        fetchImpl: marketFetchImpl,
      });
      refreshPacks();
      lastConfigKey = '';
      sendConfigMessage();
      return pack;
    },
    async importPet(payload = {}) {
      const pack = await importPetFile({
        fileName: payload && payload.fileName,
        dataBase64: payload && payload.dataBase64,
        homeDir: userHome(),
      });
      refreshPacks();
      lastConfigKey = '';
      sendConfigMessage();
      return pack;
    },
    async deletePet(id) {
      const petId = String(id || '').trim();
      const pack = packs.find((p) => p.id === petId);
      if (!pack) throw new Error('没有找到这只宠物');
      if (currentConfig.enabled && currentConfig.petId === petId) {
        const err = new Error('正在使用的宠物不能删除，请先关闭桌面宠物或切换宠物');
        err.code = 'pet-delete-in-use';
        throw err;
      }
      if (pack.source === 'builtin') {
        // 内置宠物在仓库资源目录里，不能删文件；记进配置的隐藏列表，扫描时跳过
        const hidden = [...new Set([...(currentConfig.deletedBuiltinPets || []), petId])];
        const remaining = listPetPacks({ home: userHome(), hiddenBuiltinIds: hidden });
        const fallback = currentConfig.petId === petId ? (pickPetPack(remaining, '')?.id || '') : '';
        const patch = { deletedBuiltinPets: hidden };
        if (fallback) patch.petId = fallback;
        const saved = await patchConfig(patch);
        if (!saved) throw new Error('保存宠物配置失败');
        currentConfig = mergePetConfig(saved.pet);
        refreshPacks();
      } else {
        deletePetDir({ id: petId, homeDir: userHome() });
        refreshPacks();
        if (currentConfig.petId === petId) {
          const fallback = effectivePack?.id || BUILTIN_PET_ID;
          const saved = await patchConfig({ petId: fallback }).catch(() => null);
          if (saved) currentConfig = mergePetConfig(saved.pet);
        }
      }
      lastConfigKey = '';
      sendConfigMessage();
      pushState();
      return {
        id: petId,
        pet: { ...currentConfig },
        effectivePetId: effectivePack?.id || '',
        pets: petPacksForClient(packs),
      };
    },
    handleTest(kind) {
      if (!petState || !child || status.phase !== 'running') {
        return { ok: false, code: 'pet-not-running', error: 'desktop pet is not running' };
      }
      if (kind !== 'done' && kind !== 'failed') {
        return { ok: false, code: 'invalid-kind', error: 'kind must be done or failed' };
      }
      petState.handleTest(kind, { title: labels.testTaskTitle });
      pushState();
      return { ok: true };
    },
    setPreview(mode) {
      if (mode === null || mode === undefined || mode === '') previewMode = null;
      else if (typeof mode === 'string' && PREVIEW_MODES.has(mode)) previewMode = mode;
      else return { ok: false, code: 'invalid-preview', error: 'invalid preview mode' };
      sendPreview();
      return { ok: true, mode: previewMode, running: Boolean(child && status.phase === 'running') };
    },
    getStatus() {
      return publicStatus();
    },
    listPets() {
      refreshPacks();
      return { ok: true, pets: petPacksForClient(packs), builtinId: BUILTIN_PET_ID };
    },
    // “我的宠物”卡片的缩略图：精灵图左上角的第一帧。宿主不解码图片：有缓存时直接给缩略图；
    // 没有缓存时把整张精灵图交给设置页，由设置页用 canvas 裁出来，再通过 savePetThumbnail 交回来
    petThumbnail(id) {
      refreshPacks();
      const pack = packs.find((p) => p.id === String(id || ''));
      if (!pack) return { ok: false, code: 'pet-not-found', error: 'pet not found' };
      const file = thumbnailFile(dataRoot, pack);
      if (!file) return { ok: false, code: 'pet-thumbnail-failed', error: 'spritesheet not found' };
      let cached = null;
      try {
        cached = statSync(file);
      } catch { /* 还没有缓存 */ }
      if (cached && cached.isFile() && cached.size > 0) {
        return { ok: true, cached: true, dataUrl: `data:image/png;base64,${readFileSync(file).toString('base64')}` };
      }
      const buf = readFileSync(pack.spritesheetPath);
      const kind = detectImage(buf);
      if (kind !== 'png' && kind !== 'webp') return { ok: false, code: 'pet-thumbnail-failed', error: 'image format not supported' };
      return { ok: true, cached: false, spritesheet: `data:image/${kind};base64,${buf.toString('base64')}` };
    },
    savePetThumbnail({ id, dataUrl } = {}) {
      refreshPacks();
      const pack = packs.find((p) => p.id === String(id || ''));
      if (!pack) return { ok: false, code: 'pet-not-found', error: 'pet not found' };
      const buf = parsePngDataUrl(dataUrl);
      if (!buf) return { ok: false, code: 'invalid-thumbnail', error: 'invalid thumbnail' };
      const file = thumbnailFile(dataRoot, pack);
      if (!file) return { ok: false, code: 'pet-thumbnail-failed', error: 'spritesheet not found' };
      mkdirSync(dirname(file), { recursive: true });
      // 同一只宠物只留当前精灵图对应的一份
      const prefix = basename(file).split('.')[0] + '.';
      for (const name of readdirSync(dirname(file))) {
        if (name.startsWith(prefix) && name !== basename(file)) rmSync(join(dirname(file), name), { force: true });
      }
      writeFileSync(file + '.tmp', buf);
      renameSync(file + '.tmp', file);
      return { ok: true };
    },
    enqueueUiCommand,
    waitUiCommand(req, res) {
      if (pendingUiCommand) {
        const command = pendingUiCommand;
        pendingUiCommand = null;
        writeJsonLine(res, { ok: true, command });
        return;
      }
      const waiter = { res, req, done: false, timer: null };
      const cleanup = () => {
        if (waiter.done) return;
        waiter.done = true;
        clearTimeout(waiter.timer);
        uiWaiters.delete(waiter);
      };
      waiter.timer = setTimeout(() => {
        if (waiter.done) return;
        cleanup();
        writeJsonLine(res, { ok: true, command: null });
      }, 25_000);
      waiter.timer.unref?.();
      uiWaiters.add(waiter);
      const onClose = () => {
        if (waiter.done) return;
        if (!res.writableEnded) {
          waiter.done = true;
          clearTimeout(waiter.timer);
          uiWaiters.delete(waiter);
        } else cleanup();
      };
      req.on('close', onClose);
      res.on('close', onClose);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (toolTimer) {
        clearTimeout(toolTimer);
        toolTimer = null;
      }
      toolPending = null;
      startToken += 1;
      try { abortDownload?.abort(); } catch { /* ignore */ }
      abortDownload = null;
      ensurePromise = null;
      stopChild();
      stopLogAndState();
      for (const waiter of [...uiWaiters]) {
        clearTimeout(waiter.timer);
        waiter.done = true;
        writeJsonLine(waiter.res, { ok: true, command: null });
      }
      uiWaiters.clear();
      pendingUiCommand = null;
    },
    // 测试用：直接看内部状态
    _debug() {
      return {
        petState: petState ? petState.snapshot() : null,
        status: publicStatus(),
        packs: packs.map((p) => p.id),
        effectivePetId: effectivePack?.id || '',
        hasChild: Boolean(child),
        locale,
        labels,
        marketProxy: marketProxy(),
      };
    },
  };
}

export { electronDir, electronExePath, ELECTRON_VERSION } from './pet-electron.mjs';
