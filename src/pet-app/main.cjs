// 宠物窗主进程：建一个透明无边框置顶窗口画精灵，处理拖动/点击/右键菜单/巡游；气泡画在另一个窗口里。
// 与 zcode-pro 宿主用 stdin/stdout 每行一条 JSON 通信；窗口位置单独存本地文件。

const { app, BrowserWindow, ipcMain, screen, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');

const BASE_W = 192;
const BASE_H = 208;
const BUBBLE_MAX_W = 240;
const BUBBLE_PAD_X = 12;
const BUBBLE_PAD_Y = 8;
const BUBBLE_STROKE = 1.5;
const BUBBLE_GAP = 6;
const BUBBLE_LINES = 2;
const BUBBLE_FONT = 14;
const SLOT_W = Math.round(BUBBLE_MAX_W + BUBBLE_PAD_X * 2 + BUBBLE_STROKE * 2);
const SLOT_H = Math.round(BUBBLE_FONT * 1.5 * BUBBLE_LINES + BUBBLE_PAD_Y * 2 + BUBBLE_STROKE * 2);
// 气泡框下面指着宠物的小三角高 5 像素，和渲染层 pet.js 的 BUBBLE.tail 一致
const BUBBLE_TAIL = 5;

const PATROL_SPEED = 40;
const PATROL_TICK = 50;
const EDGE_MARGIN = 16;

let win = null;
// 气泡窗口：宠物窗口只放精灵、大小不变，气泡出现和消失时只显示/隐藏这一个窗口。
// 原来气泡出现时把宠物窗口加高，窗口系统会先把旧画面拉伸到新尺寸（软件渲染）或停住旧画面 75–175 毫秒（KDE），任务结束时看着像闪了一下
let bubbleWin = null;
let bubbleReady = false;
// 页面已经往这个窗口里画过一帧：窗口第一次显示时要满足这一条，否则会先闪一下一整块没画过的画面（虚拟屏幕上实测是白的一帧）
let bubbleReadyToShow = false;
// 宠物中心在气泡窗口里的横坐标：小三角画在这条线上。宠物贴边时气泡窗口被挪回屏幕内，它就不在窗口正中了
let bubbleTailX = SLOT_W / 2;
// 渲染层单击弹出的今日用量气泡的内容，由主进程转给气泡窗口
let localNoticeData = null;
let appReady = false;
let rendererReady = false;
let readySent = false;
let caps = { transparent: true, freePosition: true };
let posFile = '';
let cfg = { petId: 'ikunchick', scale: 0.5, alwaysOnTop: true, patrol: true, patrolPauseMin: 5, actionTiming: null };
let pack = null;
let packs = [];
let locale = 'en';
let hostMode = 'idle';
let hostNotice = null;
let hostUsage = null;
let previewMode = null;
let dragging = false;
let dragDir = null;
// 拖动期间窗口该在的逻辑位置，带小数。拖动中不每次从 getBounds() 读：显示缩放不是整数倍时（比如 1.25），
// setBounds 写进去的逻辑位置会舍去小数换成物理像素，getBounds 读出来再换算回逻辑位置又舍去小数，
// 写 1003 读回来是 1002；每次移动都读一遍再加位移写回去，往左上拖宠物越跑越远，往右下拖越落越远
let dragPos = null;
let action = null;
let actionSeq = 0;
let actionTimer = null;
let noticeVisible = false;
let localNoticeOpen = false;
let targetSize = { width: Math.round(BASE_W * 0.3), height: Math.round(BASE_H * 0.3) };
let saveTimer = null;
let pendingPos = null;
let sizeGuardTimer = null;
let renderQueued = false;
let quitting = false;
let readyTimer = null;

const patrol = {
  phase: 'stopped',
  pauseTimer: null,
  tickTimer: null,
  dir: 'right',
  wa: null,
  lastX: null,
  lastAt: 0,
};

function log(...args) {
  try { console.error('[zcode-pro-pet]', ...args); } catch { /* ignore */ }
}

function sendHost(msg) {
  if (quitting) return;
  try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch { /* ignore */ }
}

function detectCaps() {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return { transparent: true, freePosition: true };
  }
  let ozone = '';
  for (const arg of process.argv) {
    if (arg.startsWith('--ozone-platform=')) {
      ozone = arg.slice('--ozone-platform='.length).trim().toLowerCase();
      break;
    }
  }
  if (!ozone) ozone = String(app.commandLine.getSwitchValue('ozone-platform') || '').trim().toLowerCase();
  if (ozone === 'x11') return { transparent: true, freePosition: true };
  if (ozone === 'wayland') return { transparent: false, freePosition: false };
  const session = String(process.env.XDG_SESSION_TYPE || '').trim().toLowerCase();
  const x11 = session === 'x11' || (!process.env.WAYLAND_DISPLAY && !!process.env.DISPLAY);
  return { transparent: x11, freePosition: x11 };
}

function scaleOf() {
  const s = Number(cfg.scale);
  return Number.isFinite(s) ? Math.min(2, Math.max(0.3, s)) : 0.3;
}

// 动作节奏按动作配（设置页“更多”里选动作设置，范围和宿主的 pet-config 一致）：速度是倍数，
// 空闲、运行中、失败的停顿和三类气泡的显示时间按秒。这里是宿主没下发时的缺省值，和宿主 pet-config 的缺省值一致
const ACTION_DEFAULTS = {
  idle: { speed: 1, pauseSec: 3 },
  running: { speed: 1, pauseSec: 0 },
  failed: { speed: 1, pauseSec: 4 },
  waiting: { speed: 1 },
  review: { speed: 1 },
  waving: { speed: 1 },
  jumping: { speed: 1 },
  patrol: { speed: 1 },
  look: { speed: 1 },
  noticeDone: { staySec: 4 },
  noticeFail: { staySec: 4 },
  noticeUsage: { staySec: 4 },
};
// 渲染层的每种动画对应哪个动作、三类气泡对应哪一项
const MODE_ACTION = {
  idle: 'idle', running: 'running', failed: 'failed', waiting: 'waiting', review: 'review', waving: 'waving', jumping: 'jumping',
  'running-left': 'patrol', 'running-right': 'patrol', 'look-left-side': 'look', 'look-right-side': 'look',
};
const NOTICE_ACTION = { done: 'noticeDone', error: 'noticeFail', info: 'noticeUsage' };

function actionValue(action, field) {
  const fallback = ACTION_DEFAULTS[action] ? ACTION_DEFAULTS[action][field] : undefined;
  const entry = cfg.actionTiming && cfg.actionTiming[action];
  const v = entry ? Number(entry[field]) : NaN;
  return Number.isFinite(v) ? v : fallback;
}

function speedOf(mode) {
  const v = actionValue(MODE_ACTION[mode] || 'idle', 'speed');
  return Number.isFinite(v) ? Math.min(2, Math.max(0.5, v)) : 1;
}

function pauseSecOf(mode) {
  const v = actionValue(mode, 'pauseSec');
  return Number.isFinite(v) ? Math.min(10, Math.max(0, v)) : 0;
}

function noticeMsOf(kind) {
  const v = actionValue(NOTICE_ACTION[kind] || 'noticeFail', 'staySec');
  return Number.isFinite(v) ? Math.round(Math.min(60, Math.max(0.1, v)) * 1000) : 4000;
}

// 点击动作的兜底时长要大于播满两轮的时间（jumping 一轮 840ms × 2 = 1680ms），动作调慢时跟着变长
function actionMs(mode) {
  return Math.round(2200 / speedOf(mode));
}

// 下发给渲染层的三张对照表：每种动画各自的速度、三种常驻动作的停顿秒数、三类气泡的显示毫秒数
function timingMaps() {
  const speed = {};
  for (const mode of Object.keys(MODE_ACTION)) speed[mode] = speedOf(mode);
  return {
    speed,
    pauseSec: { idle: pauseSecOf('idle'), running: pauseSecOf('running'), failed: pauseSecOf('failed') },
    noticeMs: { done: noticeMsOf('done'), error: noticeMsOf('error'), info: noticeMsOf('info') },
  };
}

// 宠物窗口只放精灵，大小不随气泡变；气泡窗口的大小和位置见 bubbleLayoutFor
function layoutFor() {
  const s = scaleOf();
  const spriteW = Math.max(1, Math.round(BASE_W * s));
  const spriteH = Math.max(1, Math.round(BASE_H * s));
  return { spriteW, spriteH, windowW: spriteW, windowH: spriteH };
}

// 气泡窗口放在宠物头顶上方：气泡框的底边离宠物头顶 BUBBLE_GAP，小三角往下再伸 BUBBLE_TAIL，左右以宠物为中心。
// 宠物贴边时只把气泡窗口挪回屏幕内，宠物自己不动
function bubbleLayoutFor(pet, wa) {
  const width = SLOT_W;
  const height = SLOT_H + BUBBLE_TAIL;
  const centerX = pet.x + pet.width / 2;
  const cl = clampWindow(Math.round(centerX - width / 2), pet.y - BUBBLE_GAP - SLOT_H, width, height, wa, 8);
  return { x: cl.x, y: cl.y, width, height, tailX: centerX - cl.x };
}

function clampWindow(x, y, w, h, wa, pad = 8) {
  const minX = wa.x + pad;
  const minY = wa.y + pad;
  const maxX = Math.max(minX, wa.x + wa.width - w - pad);
  const maxY = Math.max(minY, wa.y + wa.height - h - pad);
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, x))),
    y: Math.round(Math.min(maxY, Math.max(minY, y))),
  };
}

// 按窗口中心所在的显示器钳制，多屏拖拽时切到目标屏，不让人把宠物拖出屏幕丢掉
function clampToNearestDisplay(x, y, w, h, pad = 8) {
  const cx = Math.round(x + w / 2);
  const cy = Math.round(y + h / 2);
  const display = screen.getDisplayNearestPoint({ x: cx, y: cy });
  const wa = display && display.workArea ? display.workArea : screen.getPrimaryDisplay().workArea;
  return clampWindow(x, y, w, h, wa, pad);
}

function loadPos() {
  if (!posFile) return null;
  try {
    const data = JSON.parse(fs.readFileSync(posFile, 'utf8'));
    return data && Number.isFinite(data.x) && Number.isFinite(data.y) ? { x: data.x, y: data.y } : null;
  } catch {
    return null;
  }
}

function writePosNow(pos) {
  if (!posFile || !pos) return;
  try {
    fs.mkdirSync(path.dirname(posFile), { recursive: true });
    fs.writeFileSync(posFile, JSON.stringify(pos, null, 2), 'utf8');
  } catch { /* 保存失败不影响宠物运行 */ }
}

function schedulePersist(pos) {
  pendingPos = pos;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (pendingPos) {
      const p = pendingPos;
      pendingPos = null;
      writePosNow(p);
    }
  }, 400);
}

function flushPosition() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (pendingPos) {
    const p = pendingPos;
    pendingPos = null;
    writePosNow(p);
  }
}

function toNormalPos(bounds) {
  const normal = layoutFor();
  const feetX = bounds.x + bounds.width / 2;
  const feetY = bounds.y + bounds.height;
  return {
    x: Math.round(feetX - normal.windowW / 2),
    y: Math.round(feetY - normal.windowH),
  };
}

function applyAlwaysOnTop() {
  for (const w of [win, bubbleWin]) {
    if (!w || w.isDestroyed()) continue;
    try {
      if (cfg.alwaysOnTop !== false) w.setAlwaysOnTop(true, 'floating');
      else w.setAlwaysOnTop(false);
    } catch { /* ignore */ }
  }
}

// 宠物大小变了：按“脚底位置不变”改宠物窗口的大小和位置；气泡窗口显示着的话跟着重新放
function reflow() {
  if (!win) return;
  const layout = layoutFor();
  targetSize = { width: layout.windowW, height: layout.windowH };
  if (!caps.freePosition) {
    try { win.setSize(targetSize.width, targetSize.height); } catch { /* ignore */ }
    return;
  }
  const b = win.getBounds();
  const feetX = b.x + b.width / 2;
  const feetY = b.y + b.height;
  const x = Math.round(feetX - layout.windowW / 2);
  const y = Math.round(feetY - layout.windowH);
  const wa = screen.getDisplayMatching(b).workArea;
  const cl = clampWindow(x, y, layout.windowW, layout.windowH, wa, 8);
  try {
    win.setBounds({ x: cl.x, y: cl.y, width: layout.windowW, height: layout.windowH });
  } catch { /* ignore */ }
  if (bubbleShown()) placeBubble();
}

function bubbleShouldShow() {
  return Boolean(noticeVisible || localNoticeOpen);
}

function bubbleShown() {
  return Boolean(bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible());
}

// 把气泡窗口放到宠物头顶上方。小三角的位置变了就重新下发一次
function placeBubble() {
  if (!win || !bubbleWin || bubbleWin.isDestroyed() || !caps.freePosition) return;
  const b = win.getBounds();
  const layout = bubbleLayoutFor(b, screen.getDisplayMatching(b).workArea);
  try {
    bubbleWin.setBounds({ x: layout.x, y: layout.y, width: layout.width, height: layout.height });
  } catch { /* ignore */ }
  if (layout.tailX !== bubbleTailX) {
    bubbleTailX = layout.tailX;
    queueRender();
  }
}

// 有提醒（任务的或今日用量的）时把气泡窗口显示出来，没有时隐藏；宠物窗口本身不动。
// 先放好位置再显示，免得窗口先出现在别处再跳到宠物头顶
function syncBubble() {
  if (!bubbleWin || bubbleWin.isDestroyed() || !bubbleReadyToShow) return;
  if (bubbleShouldShow()) {
    placeBubble();
    if (!bubbleWin.isVisible()) {
      try { bubbleWin.showInactive(); } catch { try { bubbleWin.show(); } catch { /* ignore */ } }
    }
  } else if (bubbleWin.isVisible()) {
    try { bubbleWin.hide(); } catch { /* ignore */ }
  }
}

function ensureTargetSize() {
  if (!win || !caps.freePosition) return;
  const b = win.getBounds();
  if (b.width === targetSize.width && b.height === targetSize.height) return;
  const wa = screen.getDisplayMatching(b).workArea;
  const cl = clampWindow(b.x, b.y, targetSize.width, targetSize.height, wa, 8);
  try {
    win.setBounds({ x: cl.x, y: cl.y, width: targetSize.width, height: targetSize.height });
  } catch { /* ignore */ }
}

function moveTo(x, y) {
  if (!win || !caps.freePosition) return;
  const w = targetSize.width;
  const h = targetSize.height;
  const cl = clampToNearestDisplay(x, y, w, h, 8);
  try {
    win.setBounds({ x: cl.x, y: cl.y, width: w, height: h });
  } catch { /* ignore */ }
  // 气泡窗口显示着的时候跟着宠物走
  if (bubbleShown()) placeBubble();
  schedulePersist(toNormalPos({ x: cl.x, y: cl.y, width: w, height: h }));
  return cl;
}

function moveBy(dx, dy) {
  if (!win || !caps.freePosition) return;
  // 只有刚开始拖的那一下从窗口读，之后按上次设的位置加位移算，舍去的小数留到下一次
  const base = dragPos || win.getBounds();
  const tx = base.x + dx;
  const ty = base.y + dy;
  const placed = moveTo(tx, ty);
  if (!placed) return;
  // 被屏幕边缘拦住的方向从边缘重新算，回头拖宠物马上跟过来
  dragPos = {
    x: placed.x === Math.round(tx) ? tx : placed.x,
    y: placed.y === Math.round(ty) ? ty : placed.y,
  };
}

function resetPosition() {
  if (!win || !caps.freePosition) return;
  const layout = layoutFor();
  const wa = screen.getPrimaryDisplay().workArea;
  const x = wa.x + wa.width - 24 - layout.windowW;
  const y = wa.y + wa.height - 24 - layout.windowH;
  const cl = clampWindow(x, y, layout.windowW, layout.windowH, wa, 8);
  moveTo(cl.x, cl.y);
}

function sendRenderNow() {
  if (win && !win.isDestroyed() && rendererReady) {
    const timing = timingMaps();
    const payload = {
      type: 'render',
      mode: displayMode(),
      // 提醒本身画在气泡窗口里；宠物窗口只拿它来暂停左右张望
      notice: noticeVisible ? hostNotice : null,
      usage: hostUsage,
      actionSeq: action ? action.seq : 0,
      preview: Boolean(previewMode),
      scale: scaleOf(),
      speedByMode: timing.speed,
      pauseByMode: timing.pauseSec,
      noticeMsByKind: timing.noticeMs,
      spriteUrl: pack && pack.spritesheetPath ? pathToFileURL(pack.spritesheetPath).href : '',
      transparent: caps.transparent,
      canMove: caps.freePosition,
    };
    try {
      win.webContents.send('pet:render', payload);
    } catch { /* ignore */ }
  }
  sendBubbleRender();
}

// 气泡窗口只收和气泡有关的部分：当前这条提醒、三类气泡各自的显示时长、小三角画在窗口的哪个横坐标
function sendBubbleRender() {
  if (!bubbleWin || bubbleWin.isDestroyed() || !bubbleReady) return;
  const notice = noticeVisible ? hostNotice : localNoticeData;
  const payload = {
    type: 'render',
    notice: notice || null,
    noticeMsByKind: timingMaps().noticeMs,
    tailX: bubbleTailX,
    transparent: caps.transparent,
  };
  try {
    bubbleWin.webContents.send('pet:render', payload);
  } catch { /* ignore */ }
}

function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  setImmediate(() => {
    renderQueued = false;
    sendRenderNow();
  });
}

function sendReadyOnce() {
  if (readySent) return;
  readySent = true;
  if (readyTimer) {
    clearTimeout(readyTimer);
    readyTimer = null;
  }
  sendHost({ type: 'ready' });
}

// 两个窗口的窗口类型：Mac 用 panel、Linux 用 utility，其余平台不设。
// Electron 在 Linux 不支持 skipTaskbar；KDE 任务栏会把 utility 类型窗口排除
function windowTypeOptions() {
  if (process.platform === 'darwin') return { type: 'panel' };
  if (process.platform === 'linux') return { type: 'utility' };
  return {};
}

function createWindow() {
  if (win) return;
  const layout = layoutFor();
  targetSize = { width: layout.windowW, height: layout.windowH };
  const isMac = process.platform === 'darwin';
  const w = layout.windowW;
  const h = layout.windowH;
  let x;
  let y;
  if (caps.freePosition) {
    const saved = loadPos();
    const display = saved
      ? screen.getDisplayMatching({ x: saved.x, y: saved.y, width: w, height: h })
      : screen.getPrimaryDisplay();
    const wa = display.workArea;
    const raw = saved || { x: wa.x + wa.width - w - 24, y: wa.y + wa.height - h - 24 };
    const cl = clampWindow(raw.x, raw.y, w, h, wa, 8);
    x = cl.x;
    y = cl.y;
  }
  const options = {
    width: w,
    height: h,
    ...(caps.freePosition ? { x, y } : {}),
    ...windowTypeOptions(),
    frame: false,
    transparent: caps.transparent,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: cfg.alwaysOnTop !== false,
    backgroundColor: caps.transparent ? '#00000000' : '#eef0f3',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  };
  win = new BrowserWindow(options);
  hookDisplayChanges();
  applyAlwaysOnTop();
  if (isMac) {
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* ignore */ }
  }
  win.once('ready-to-show', () => {
    // Windows 上刚建出来的窗口会比目标大小差几个像素（宠物贴着窗口底边画，窗口偏高时宠物就偏低），
    // 第一次显示前先按目标大小摆一次，不留到 5 秒一次的大小检查才改
    try { ensureTargetSize(); } catch { /* ignore */ }
    try { win.showInactive(); } catch { try { win.show(); } catch { /* ignore */ } }
  });
  win.webContents.once('did-finish-load', () => {
    sendReadyOnce();
    queueRender();
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => log('load failed', code, desc));
  win.webContents.on('render-process-gone', (_e, details) => log('renderer gone', details && details.reason));
  win.on('moved', () => {
    if (!win || !caps.freePosition || !win.isVisible()) return;
    schedulePersist(toNormalPos(win.getBounds()));
  });
  win.on('closed', () => {
    win = null;
    // 宠物窗口关了，气泡窗口跟着关
    const b = bubbleWin;
    bubbleWin = null;
    if (b && !b.isDestroyed()) {
      try { b.close(); } catch { /* ignore */ }
    }
    if (!quitting) app.quit();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html')).catch((err) => log('loadFile failed', err));
  if (caps.freePosition) {
    sizeGuardTimer = setInterval(ensureTargetSize, 5000);
    sizeGuardTimer.unref?.();
  }
  createBubbleWindow();
}

// 气泡窗口：和宠物窗口同一套外观（透明、无边框、置顶、不占任务栏），平时隐藏，有提醒时才显示。
// 鼠标点在它上面时点穿到下面的窗口，所以气泡不能拖着走
function createBubbleWindow() {
  if (bubbleWin) return;
  const isMac = process.platform === 'darwin';
  bubbleWin = new BrowserWindow({
    width: SLOT_W,
    height: SLOT_H + BUBBLE_TAIL,
    ...windowTypeOptions(),
    title: 'zcode-pro-pet-bubble',
    frame: false,
    transparent: caps.transparent,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: cfg.alwaysOnTop !== false,
    backgroundColor: caps.transparent ? '#00000000' : '#eef0f3',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  try { bubbleWin.setIgnoreMouseEvents(true); } catch { /* ignore */ }
  if (isMac) {
    try { bubbleWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* ignore */ }
  }
  bubbleWin.webContents.once('did-finish-load', () => {
    bubbleReady = true;
    queueRender();
    // 等不到 ready-to-show 的平台上，加载完 1 秒后也允许显示
    const t = setTimeout(() => {
      bubbleReadyToShow = true;
      if (bubbleShouldShow()) syncBubble();
    }, 1000);
    t.unref?.();
  });
  // 页面画出第一帧：这时才第一次显示窗口。页面加载完之前就来了提醒的话，也等到这时再显示
  bubbleWin.once('ready-to-show', () => {
    bubbleReadyToShow = true;
    if (bubbleShouldShow()) syncBubble();
  });
  bubbleWin.webContents.on('did-fail-load', (_e, code, desc) => log('bubble load failed', code, desc));
  bubbleWin.webContents.on('render-process-gone', (_e, details) => log('bubble renderer gone', details && details.reason));
  bubbleWin.on('closed', () => {
    bubbleWin = null;
  });
  // 同一个页面，地址带 role=bubble 时只画气泡
  bubbleWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { role: 'bubble' } }).catch((err) => log('loadFile failed', err));
}

function applyConfig(msg) {
  const next = msg && typeof msg.config === 'object' && msg.config ? msg.config : {};
  const prevScale = scaleOf();
  const prevPatrol = cfg.patrol !== false;
  const prevPause = cfg.patrolPauseMin;
  cfg = {
    ...cfg,
    ...next,
  };
  if (typeof msg.locale === 'string') locale = msg.locale;
  if (Array.isArray(msg.packs)) packs = msg.packs;
  if (msg.pack && typeof msg.pack === 'object') pack = msg.pack;
  else if (msg.pack === null) pack = null;
  if (!win) {
    createWindow();
  } else if (scaleOf() !== prevScale) {
    reflow();
  }
  applyAlwaysOnTop();
  if (cfg.patrol === false) {
    stopPatrol();
  } else if ((!prevPatrol || cfg.patrolPauseMin !== prevPause) && eligiblePatrol()) {
    stopPatrol();
    startPatrol();
  } else if (eligiblePatrol()) {
    startPatrol();
  }
  queueRender();
}

function applyHostState(msg) {
  hostMode = typeof msg.mode === 'string' && msg.mode ? msg.mode : 'idle';
  const nextNotice = msg.notice && typeof msg.notice === 'object' ? msg.notice : null;
  hostNotice = nextNotice;
  const u = msg.usage && typeof msg.usage === 'object' ? msg.usage : null;
  hostUsage = u && (u.title || u.status)
    ? { title: String(u.title || ''), status: String(u.status || '') }
    : null;
  const wantNotice = Boolean(nextNotice);
  if (wantNotice !== noticeVisible) {
    noticeVisible = wantNotice;
    syncBubble();
  }
  if (hostMode !== 'idle' || noticeVisible) {
    stopPatrol();
  } else if (eligiblePatrol()) {
    startPatrol();
  }
  queueRender();
}

let displayHooked = false;
function hookDisplayChanges() {
  if (displayHooked || !caps.freePosition) return;
  displayHooked = true;
  const clampBack = () => {
    if (!win || !caps.freePosition) return;
    const b = win.getBounds();
    const cl = clampToNearestDisplay(b.x, b.y, b.width, b.height, 8);
    if (cl.x === b.x && cl.y === b.y) return;
    try { win.setBounds({ x: cl.x, y: cl.y, width: b.width, height: b.height }); } catch { /* ignore */ }
    if (bubbleShown()) placeBubble();
    schedulePersist(toNormalPos({ x: cl.x, y: cl.y, width: b.width, height: b.height }));
  };
  try {
    screen.on('display-metrics-changed', clampBack);
    screen.on('display-removed', clampBack);
    screen.on('display-added', clampBack);
  } catch { /* ignore */ }
}

function eligiblePatrol() {
  return caps.freePosition
    && cfg.patrol !== false
    && hostMode === 'idle'
    && !previewMode
    && !dragging
    && !action;
}

function workAreaOfWindow() {
  if (!win) return null;
  const b = win.getBounds();
  return screen.getDisplayMatching(b).workArea;
}

function pickPatrolDirection() {
  if (!win) return;
  const wa = workAreaOfWindow();
  if (!wa) return;
  const b = win.getBounds();
  const left = b.x - wa.x;
  const right = wa.x + wa.width - (b.x + targetSize.width);
  patrol.dir = right >= left ? 'right' : 'left';
}

function clearPatrolTimers() {
  if (patrol.pauseTimer) {
    clearTimeout(patrol.pauseTimer);
    patrol.pauseTimer = null;
  }
  if (patrol.tickTimer) {
    clearInterval(patrol.tickTimer);
    patrol.tickTimer = null;
  }
}

function stopPatrol() {
  clearPatrolTimers();
  patrol.phase = 'stopped';
  patrol.wa = null;
  patrol.lastX = null;
}

function startPatrol() {
  if (patrol.phase !== 'stopped') return;
  if (!eligiblePatrol()) return;
  patrol.phase = 'waiting';
  const min = Math.max(1, Number(cfg.patrolPauseMin) || 5);
  const pauseMs = min * 60_000 * (0.8 + Math.random() * 0.4);
  patrol.pauseTimer = setTimeout(() => {
    patrol.pauseTimer = null;
    if (!eligiblePatrol()) {
      patrol.phase = 'stopped';
      return;
    }
    beginWalk();
  }, pauseMs);
  patrol.pauseTimer.unref?.();
}

function beginWalk() {
  if (!eligiblePatrol()) {
    patrol.phase = 'stopped';
    return;
  }
  const wa = workAreaOfWindow();
  if (!wa) {
    patrol.phase = 'stopped';
    return;
  }
  pickPatrolDirection();
  patrol.phase = 'walking';
  patrol.wa = wa;
  patrol.lastX = null;
  patrol.lastAt = Date.now();
  patrol.tickTimer = setInterval(patrolTick, PATROL_TICK);
  patrol.tickTimer.unref?.();
  queueRender();
}

function endWalk() {
  if (patrol.tickTimer) {
    clearInterval(patrol.tickTimer);
    patrol.tickTimer = null;
  }
  patrol.phase = 'stopped';
  patrol.wa = null;
  patrol.lastX = null;
  queueRender();
  if (eligiblePatrol()) startPatrol();
}

function patrolX(x, wa, w) {
  const minX = wa.x + EDGE_MARGIN;
  const maxX = wa.x + wa.width - w - EDGE_MARGIN;
  if (maxX < minX) return Math.round((minX + maxX) / 2);
  return Math.round(Math.min(maxX, Math.max(minX, x)));
}

function patrolTick() {
  if (patrol.phase !== 'walking' || !win) {
    stopPatrol();
    return;
  }
  if (!eligiblePatrol()) {
    stopPatrol();
    queueRender();
    return;
  }
  const wa = patrol.wa;
  if (!wa) {
    stopPatrol();
    queueRender();
    return;
  }
  const now = Date.now();
  let dt = now - patrol.lastAt;
  patrol.lastAt = now;
  if (dt > 500 || dt < 0) dt = PATROL_TICK;
  const step = (PATROL_SPEED * dt) / 1000;
  const b = win.getBounds();
  const w = targetSize.width;
  if (patrol.lastX !== null) {
    const expected = patrol.lastX + (patrol.dir === 'right' ? step : -step);
    if (Math.abs(b.x - expected) > step * 3 + 8) {
      stopPatrol();
      queueRender();
      if (eligiblePatrol()) startPatrol();
      return;
    }
  }
  patrol.lastX = b.x;
  const leftEdge = wa.x + EDGE_MARGIN;
  const rightEdge = wa.x + wa.width - w - EDGE_MARGIN;
  if (patrol.dir === 'right') {
    const nx = patrolX(b.x + step, wa, w);
    moveTo(nx, b.y);
    if (b.x + step >= rightEdge) endWalk();
  } else {
    const nx = patrolX(b.x - step, wa, w);
    moveTo(nx, b.y);
    if (b.x - step <= leftEdge) endWalk();
  }
}

function displayMode() {
  if (previewMode) return previewMode;
  if (action) return action.mode;
  if (dragging) return dragDir || 'idle';
  if (hostMode !== 'idle') return hostMode;
  if (patrol.phase === 'walking') return patrol.dir === 'right' ? 'running-right' : 'running-left';
  return 'idle';
}

function clearAction() {
  if (actionTimer) {
    clearTimeout(actionTimer);
    actionTimer = null;
  }
  action = null;
}

function startAction(kind) {
  if (previewMode) return;
  const mode = kind === 'jump' ? 'jumping' : 'waving';
  clearAction();
  stopPatrol();
  actionSeq += 1;
  const fallbackMs = actionMs(mode);
  action = { mode, seq: actionSeq, until: Date.now() + fallbackMs };
  // 正常由渲染层播完两个完整循环后发 actionDone 收尾；这个定时器只是渲染层没回应时的兜底
  actionTimer = setTimeout(() => {
    actionTimer = null;
    if (!action) return;
    action = null;
    if (eligiblePatrol()) startPatrol();
    queueRender();
  }, fallbackMs + 20);
  actionTimer.unref?.();
  queueRender();
}

function showMenuMessage(msg) {
  if (!win) return;
  const labels = msg && msg.labels && typeof msg.labels === 'object' ? msg.labels : {};
  const list = Array.isArray(msg.packs) ? msg.packs : packs;
  let current = '';
  if (typeof msg.currentPetId === 'string') current = msg.currentPetId;
  else if (pack) current = pack.id;
  const template = [
    {
      label: labels.switchPet || 'Switch pet',
      submenu: list.length
        ? list.map((p) => ({
          label: p.displayName || p.id,
          type: 'radio',
          checked: p.id === current,
          click: () => sendHost({ type: 'setPet', petId: p.id }),
        }))
        : [{ label: '-', enabled: false }],
    },
    {
      label: labels.openSettings || 'Desktop pet settings',
      click: () => sendHost({ type: 'openSettings' }),
    },
    {
      label: labels.resetPosition || 'Move to bottom-right',
      enabled: caps.freePosition,
      click: () => resetPosition(),
    },
    { type: 'separator' },
    {
      label: labels.closePet || 'Turn off desktop pet',
      click: () => sendHost({ type: 'disablePet' }),
    },
  ];
  const menu = Menu.buildFromTemplate(template);
  menu.popup({ window: win });
}

function handleHostMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'config') {
    applyConfig(msg);
    return;
  }
  if (msg.type === 'state') {
    applyHostState(msg);
    return;
  }
  if (msg.type === 'preview') {
    previewMode = typeof msg.mode === 'string' && msg.mode ? msg.mode : null;
    if (previewMode) stopPatrol();
    else if (eligiblePatrol()) startPatrol();
    queueRender();
    return;
  }
  if (msg.type === 'showMenu') {
    showMenuMessage(msg);
    return;
  }
  if (msg.type === 'quit') {
    quitting = true;
    app.quit();
  }
}

function handleRendererMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'rendererReady') {
    rendererReady = true;
    queueRender();
    return;
  }
  if (msg.type === 'interact') {
    if (msg.kind === 'wave' || msg.kind === 'jump') startAction(msg.kind);
    return;
  }
  if (msg.type === 'focusZcode') {
    if (!previewMode) sendHost({ type: 'focusZcode' });
    return;
  }
  if (msg.type === 'dragStart') {
    if (!caps.freePosition || dragging) return;
    dragging = true;
    dragDir = null;
    dragPos = null;
    stopPatrol();
    queueRender();
    return;
  }
  if (msg.type === 'dragMove') {
    if (!dragging || !caps.freePosition) return;
    const dx = Number(msg.dx);
    const dy = Number(msg.dy);
    if (Number.isFinite(dx) && Number.isFinite(dy) && (dx !== 0 || dy !== 0)) moveBy(dx, dy);
    const dir = msg.direction === 'running-left' || msg.direction === 'running-right' ? msg.direction : null;
    if (dir !== dragDir) {
      dragDir = dir;
      queueRender();
    }
    return;
  }
  if (msg.type === 'dragEnd') {
    if (!dragging) return;
    dragging = false;
    dragDir = null;
    dragPos = null;
    if (eligiblePatrol()) startPatrol();
    queueRender();
    return;
  }
  if (msg.type === 'contextMenu') {
    sendHost({ type: 'contextMenu' });
    return;
  }
  if (msg.type === 'localNotice') {
    // 渲染层单击弹出今日用量气泡时把气泡内容一起发来，由气泡窗口显示
    const open = msg.open === true && Boolean(msg.notice && typeof msg.notice === 'object');
    if (open === localNoticeOpen) {
      // 还开着又发来一条 open（气泡没走完又单击了一次）：内容换了就替换旧的，气泡按新的一条重新计时
      if (open && msg.notice.key !== (localNoticeData && localNoticeData.key)) {
        localNoticeData = msg.notice;
        queueRender();
      }
      return;
    }
    localNoticeOpen = open;
    localNoticeData = open ? msg.notice : null;
    syncBubble();
    if (hostMode !== 'idle' || noticeVisible || localNoticeOpen) {
      stopPatrol();
    } else if (eligiblePatrol()) {
      startPatrol();
    }
    queueRender();
    return;
  }
  if (msg.type === 'actionDone') {
    if (!action || (msg.seq && msg.seq !== action.seq)) return;
    clearAction();
    if (eligiblePatrol()) startPatrol();
    queueRender();
    return;
  }
}

function setupStdin() {
  // Windows 上 Electron 的 process.stdin 不是可读管道（会立刻 end），直接按 fd 0 建流；
  // 不用 autoClose，免得关闭流时把宿主给的 stdin 句柄一起关掉
  const input = fs.createReadStream('', { fd: 0, autoClose: false });
  input.on('error', () => { /* 宿主断开时由 close/quit 处理 */ });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line || !line.trim()) return;
    if (!appReady) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    handleHostMessage(msg);
  });
  rl.on('close', () => {
    if (!quitting) {
      quitting = true;
      app.quit();
    }
  });
}

ipcMain.on('pet:toMain', (event, msg) => {
  if (!win || event.sender !== win.webContents) return;
  handleRendererMessage(msg);
});

app.whenReady().then(() => {
  caps = detectCaps();
  posFile = process.env.ZCODEPRO_PET_POS_FILE || path.join(app.getPath('userData'), 'pet-window.json');
  if (process.platform === 'darwin') {
    try { app.dock?.hide(); } catch { /* ignore */ }
  }
  appReady = true;
  setupStdin();
  readyTimer = setTimeout(() => {
    readyTimer = null;
    if (!win) createWindow();
  }, 5000);
  readyTimer.unref?.();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  quitting = true;
  clearAction();
  stopPatrol();
  if (readyTimer) {
    clearTimeout(readyTimer);
    readyTimer = null;
  }
  if (sizeGuardTimer) {
    clearInterval(sizeGuardTimer);
    sizeGuardTimer = null;
  }
  flushPosition();
});
process.on('exit', flushPosition);
process.on('uncaughtException', (err) => log('uncaught', err && err.stack ? err.stack : err));
process.on('unhandledRejection', (err) => log('unhandled', err && err.stack ? err.stack : err));
