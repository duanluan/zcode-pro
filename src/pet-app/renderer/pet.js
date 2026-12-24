// 宠物窗渲染层：画精灵动画，处理点击、双击、拖动、右键菜单；气泡画在单独的气泡窗口里。
// 两个窗口加载的是同一个页面，地址带 role=bubble 的只画气泡。
(() => {
  const appEl = document.getElementById('app');
  const canvas = document.getElementById('canvas');
  const hit = document.getElementById('hit');
  const ctx = canvas.getContext('2d', { alpha: true });
  // 气泡窗口加载的也是这个页面，地址带 role=bubble：只画气泡，不画精灵，也不处理点击和拖动（窗口本身点穿）
  const bubbleOnly = typeof location !== 'undefined' && /[?&]role=bubble(?:&|$)/.test(String(location.search || ''));

  const CELL_W = 192;
  const CELL_H = 208;
  const MODE_ROW = {
    idle: 0,
    'running-right': 1,
    'running-left': 2,
    waving: 3,
    jumping: 4,
    failed: 5,
    waiting: 6,
    running: 7,
    review: 8,
    'look-left-side': 9,
    'look-right-side': 10,
  };
  const MODE_FRAMES = {
    idle: 6,
    'running-right': 8,
    'running-left': 8,
    waving: 4,
    jumping: 5,
    failed: 8,
    waiting: 6,
    running: 6,
    review: 6,
    'look-left-side': 8,
    'look-right-side': 8,
  };
  const FALLBACK_EMOJI = {
    idle: '😌',
    running: '⚙️',
    waiting: '🥺',
    failed: '😥',
    review: '🔍',
    waving: '👋',
    jumping: '🤸',
    'running-right': '🏃',
    'running-left': '🏃',
    'look-left-side': '👀',
    'look-right-side': '👀',
  };
  const DEFAULT_FPS = 12;
  const IDLE_FPS = 8;
  // 只有空闲、运行中、失败三种常驻动作有停顿：每轮的最后一帧（收手站姿）按表里的时长播完以后，停多久由主进程按动作下发。
  // 运行中默认不停（0），一轮接一轮连着播；这三个缺省值和宿主 pet-config 的缺省值一致
  const DEFAULT_PAUSE_SEC = { idle: 3, failed: 4, running: 0 };
  // 各动作的逐帧时长（毫秒），按 Petdex 桌面端的定义
  const MODE_FRAME_MS = {
    idle: [280, 110, 110, 140, 140, 320],
    'running-right': [120, 120, 120, 120, 120, 120, 120, 220],
    'running-left': [120, 120, 120, 120, 120, 120, 120, 220],
    waving: [140, 140, 140, 280],
    jumping: [140, 140, 140, 140, 280],
    failed: [140, 140, 140, 140, 140, 140, 140, 240],
    waiting: [150, 150, 150, 150, 150, 260],
    running: [120, 120, 120, 120, 120, 220],
    review: [150, 150, 150, 150, 150, 280],
  };
  // 不停顿的时候用的逐帧时长表：空闲、运行中、失败的最后一帧是收手站姿，原表里就比前面的帧长，
  // 停顿设成 0 秒时它就成了每轮衔接处多出来的一下停顿，所以这时最后一帧按第一帧的时长播；
  // 巡游走动的两行动画没有停顿、一直连着播，最后一帧同样按第一帧的时长播
  const CONTINUOUS_FRAME_MS = {};
  for (const mode of [...Object.keys(DEFAULT_PAUSE_SEC), 'running-left', 'running-right']) {
    const source = MODE_FRAME_MS[mode];
    if (!source) continue;
    const table = source.slice();
    if (table[table.length - 1] > table[0]) table[table.length - 1] = table[0];
    CONTINUOUS_FRAME_MS[mode] = table;
  }
  // 气泡每条显示多久由主进程按气泡类型随状态下发（设置页“更多”里按动作设置），这里只是没下发时的缺省值
  const DEFAULT_NOTICE_MS = 4000;
  const FADE_IN_MS = 250;
  const FADE_OUT_MS = 500;
  const NOTICE_COLOR = { done: '#15803d', error: '#b91c1c', waiting: '#a16207', info: '#2563eb' };
  const TITLE_COLOR = '#202124';
  const FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "HarmonyOS Sans SC", "Hiragino Sans GB", "Noto Sans CJK SC", sans-serif';
  // tail 是气泡框下面指着宠物的小三角的高，和主进程 main.cjs 的 BUBBLE_TAIL 一致
  const BUBBLE = { maxW: 240, padX: 12, padY: 8, stroke: 1.5, maxLines: 2, font: 14, tail: 5 };

  let current = {
    mode: 'idle',
    notice: null,
    scale: 0.5,
    // 每种动作各自的速度（逐帧时长除以它）、空闲运行中失败的停顿秒数、三类气泡的显示毫秒数：主进程随状态下发
    speedByMode: null,
    pauseByMode: null,
    noticeMsByKind: null,
    spriteUrl: '',
    transparent: true,
    canMove: true,
    actionSeq: 0,
    preview: false,
    // 小三角画在气泡窗口的哪个横坐标（像素）：主进程按宠物的位置算好下发
    tailX: null,
  };
  let spriteImg = null;
  let spriteReady = false;
  let notice = null;
  let noticeReceivedAt = 0;
  let localNotice = null;
  let localNoticeAt = 0;
  let localNoticeHoldMs = DEFAULT_NOTICE_MS;
  let localNoticeTimer = null;
  let shownMode = 'idle';
  let pendingMode = null;
  let modeLoops = 0;
  let actionLoops = 0;
  let actionSentSeq = 0;
  let actionHold = false;
  let frameCol = 0;
  let nextCol = 1;
  let frameAcc = 0;
  let lastT = performance.now();
  let paused = false;
  let pauseAcc = 0;
  let timer = null;
  let dirty = true;
  let spriteRows = 9;
  let ambientRow = -1;
  let ambientUntil = 0;
  let nextAmbientAt = 0;

  // 速度、停顿、气泡时长都按动作（或气泡类型）取；主进程没下发时用原来写死的值
  function speedOf(mode) {
    const raw = current.speedByMode ? current.speedByMode[mode] : undefined;
    const v = typeof raw === 'number' ? raw : NaN;
    return Number.isFinite(v) && v > 0 ? Math.min(2, Math.max(0.5, v)) : 1;
  }

  // 只有空闲、运行中、失败有停顿，其余动作一轮接一轮连续播
  function pauseSecOf(mode) {
    const raw = current.pauseByMode ? current.pauseByMode[mode] : undefined;
    const v = typeof raw === 'number' ? raw : NaN;
    const fallback = DEFAULT_PAUSE_SEC[mode] || 0;
    return Number.isFinite(v) ? Math.min(10, Math.max(0, v)) : fallback;
  }

  function noticeMsOf(kind) {
    const raw = current.noticeMsByKind ? current.noticeMsByKind[kind] : undefined;
    const v = typeof raw === 'number' ? raw : NaN;
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_NOTICE_MS;
  }

  // 每条气泡显示多久：今日用量气泡在弹出时就把时长定下来带了过来，其余按类型从主进程下发的表里取
  function noticeHoldMs(n) {
    const own = Number(n && n.holdMs);
    return Number.isFinite(own) && own > 0 ? own : noticeMsOf(n.kind);
  }

  function syncCanvasSize() {
    const dpr = window.devicePixelRatio || 1;
    const cssW = Math.max(1, canvas.clientWidth);
    const cssH = Math.max(1, canvas.clientHeight);
    const pixelW = Math.round(cssW * dpr);
    const pixelH = Math.round(cssH * dpr);
    const changed = canvas.width !== pixelW || canvas.height !== pixelH;
    if (changed) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
    return { dpr, changed };
  }

  function resetAnimation() {
    frameCol = 0;
    nextCol = 1;
    frameAcc = 0;
    paused = false;
    pauseAcc = 0;
    modeLoops = 0;
    actionLoops = 0;
    actionHold = false;
    // 动作从头播，第一帧的时长也从现在开始算
    lastT = performance.now();
  }

  // 一个动作这一刻该用的逐帧时长表：停顿设成 0 秒的空闲、运行中、失败，以及一直连着播的巡游走动，用 CONTINUOUS_FRAME_MS 里那张，
  // 其余用原表；没写表的动作（左右张望）返回 null，按固定帧长播
  function loopFrameMs(mode, pauseMs) {
    const table = MODE_FRAME_MS[mode] || null;
    if (!table || pauseMs > 0 || !Object.hasOwn(CONTINUOUS_FRAME_MS, mode)) return table;
    return CONTINUOUS_FRAME_MS[mode];
  }

  function clearLocalNotice() {
    if (localNoticeTimer) {
      clearTimeout(localNoticeTimer);
      localNoticeTimer = null;
    }
    if (localNotice) send({ type: 'localNotice', open: false });
    localNotice = null;
  }

  function showUsageNotice() {
    if (notice) return;
    const usage = current.usage;
    if (!usage || (!usage.title && !usage.status)) return;
    if (localNoticeTimer) clearTimeout(localNoticeTimer);
    localNotice = {
      kind: 'info',
      title: usage.title || '',
      status: usage.status || '',
      persistent: false,
      key: 'u:' + Date.now(),
    };
    localNoticeAt = performance.now();
    // 这条气泡显示多久在弹出时定下，中途改设置不影响正在显示的这条
    localNoticeHoldMs = noticeMsOf('info');
    // 气泡画在气泡窗口里：内容和这条气泡的显示时长一起交给主进程转过去
    send({ type: 'localNotice', open: true, notice: { ...localNotice, holdMs: localNoticeHoldMs } });
    localNoticeTimer = setTimeout(() => {
      localNoticeTimer = null;
      localNotice = null;
      send({ type: 'localNotice', open: false });
      dirty = true;
      wake(0);
    }, localNoticeHoldMs + 400);
    dirty = true;
    wake(0);
  }

  // 当前该显示的气泡：任务的提醒优先；今日用量气泡是宠物窗口自己弹的，只在这边用来打断左右张望，画面在气泡窗口里
  function activeNotice() {
    if (notice) return { n: notice, at: noticeReceivedAt, hold: noticeHoldMs(notice) };
    if (!bubbleOnly && localNotice && performance.now() - localNoticeAt < localNoticeHoldMs) {
      return { n: localNotice, at: localNoticeAt, hold: localNoticeHoldMs };
    }
    return null;
  }

  function loadSprite(url) {
    // 换图那一刻就会重画：新图还没加载好就把旧图清掉的话，会先画一下占位表情。
    // 所以新图加载完之前先留着旧图，没有地址或加载失败才清掉
    if (!url) {
      spriteImg = null;
      spriteReady = false;
      return;
    }
    const img = new Image();
    img.onload = () => {
      if (current.spriteUrl !== url) return;
      spriteImg = img;
      spriteReady = true;
      spriteRows = Math.max(1, Math.floor((img.naturalHeight || CELL_H) / CELL_H));
      ambientRow = -1;
      nextAmbientAt = performance.now() + 4000 + Math.random() * 3000;
      dirty = true;
      wake(0);
    };
    img.onerror = () => {
      if (current.spriteUrl !== url) return;
      spriteImg = null;
      spriteReady = false;
      dirty = true;
      wake(0);
    };
    img.src = url;
  }

  // 气泡窗口收到的状态只有四样：当前这条提醒（任务的或今日用量的）、三类气泡各自的显示时长、小三角的位置、窗口是否透明
  function handleBubbleRender(data) {
    if (data.notice && typeof data.notice === 'object') {
      if (!notice || notice.key !== data.notice.key) noticeReceivedAt = performance.now();
      notice = { ...data.notice };
    } else {
      notice = null;
    }
    current.noticeMsByKind = data.noticeMsByKind && typeof data.noticeMsByKind === 'object' ? data.noticeMsByKind : null;
    current.tailX = typeof data.tailX === 'number' && Number.isFinite(data.tailX) ? data.tailX : null;
    current.transparent = data.transparent !== false;
    appEl.classList.toggle('rounded', current.transparent === false);
    dirty = true;
    wake(0);
  }

  function handleRender(data) {
    if (!data || typeof data !== 'object') return;
    if (bubbleOnly) {
      handleBubbleRender(data);
      return;
    }
    const prevUrl = current.spriteUrl;
    const prevActionSeq = current.actionSeq || 0;
    const prevPreview = current.preview === true;
    current = { ...current, ...data };
    appEl.classList.toggle('rounded', current.transparent === false);
    hit.style.cursor = current.canMove === false ? 'default' : 'grab';
    if (current.spriteUrl !== prevUrl) loadSprite(current.spriteUrl);
    // 任务的提醒在宠物窗口里只用来暂停左右张望，画面由主进程另外下发给气泡窗口
    if (data.notice) {
      if (!notice || notice.key !== data.notice.key) noticeReceivedAt = performance.now();
      notice = { ...data.notice };
      clearLocalNotice();
    } else {
      notice = null;
    }
    const desired = typeof current.mode === 'string' && current.mode ? current.mode : 'idle';
    const nextActionSeq = current.actionSeq || 0;
    const actionRestart = nextActionSeq !== 0 && nextActionSeq !== prevActionSeq;
    const actionEnded = prevActionSeq !== 0 && nextActionSeq === 0;
    if (desired !== shownMode) {
      // 新动作（点击或预览）立即切换；普通状态切换至少让对方播完当前第一轮，
      // 避免工具事件密集时动作一两帧就被切换打断。
      const immediate = actionRestart || actionEnded || current.preview === true || prevPreview
        || shownMode === 'idle' || modeLoops >= 1;
      ambientRow = -1;
      if (immediate) {
        shownMode = desired;
        pendingMode = null;
        nextAmbientAt = performance.now() + 3500 + Math.random() * 2500;
        resetAnimation();
      } else {
        pendingMode = desired;
      }
    } else {
      pendingMode = null;
      if (actionRestart || actionEnded) {
        ambientRow = -1;
        resetAnimation();
      }
    }
    dirty = true;
    wake(0);
  }

  function roundRectPath(c, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    c.moveTo(x + rr, y);
    c.lineTo(x + w - rr, y);
    c.arcTo(x + w, y, x + w, y + rr, rr);
    c.lineTo(x + w, y + h - rr);
    c.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    c.lineTo(x + rr, y + h);
    c.arcTo(x, y + h, x, y + h - rr, rr);
    c.lineTo(x, y + rr);
    c.arcTo(x, y, x + rr, y, rr);
    c.closePath();
  }

  function wrapTextByMeasure(measure, text, maxW) {
    if (maxW <= 0 || measure(text) <= maxW) return [text];
    const lines = [];
    const words = String(text).split(' ');
    let cur = '';
    for (const word of words) {
      const trial = cur ? cur + ' ' + word : word;
      if (measure(trial) <= maxW) {
        cur = trial;
        continue;
      }
      if (cur) {
        lines.push(cur);
        cur = '';
      }
      if (measure(word) <= maxW) {
        cur = word;
        continue;
      }
      let chunk = '';
      for (const ch of word) {
        if (measure(chunk + ch) > maxW && chunk) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      cur = chunk;
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function clipLinesByMeasure(measure, text, maxW, maxLines) {
    const lines = wrapTextByMeasure(measure, text, maxW);
    if (lines.length <= maxLines) return lines;
    const out = lines.slice(0, maxLines);
    let last = out[maxLines - 1];
    while (last.length > 0 && measure(last + '…') > maxW) last = last.slice(0, -1);
    out[maxLines - 1] = last + '…';
    return out;
  }

  function layoutNotificationSegments(measure, title, status, maxW, maxLines) {
    const statusWithGap = '  ' + status;
    if (!String(title || '').trim()) return [[{ text: status, kind: 'status' }]];
    if (!String(status || '').trim()) return [[{ text: title, kind: 'title' }]];
    // 会话名和状态能放进一行时才并排；放不下时状态另起一行，
    // 标题按整行宽度截断，避免为了给状态让位把会话名提前折成两行。
    if (measure(title) + measure(statusWithGap) <= maxW) {
      return [[{ text: title, kind: 'title' }, { text: statusWithGap, kind: 'status' }]];
    }
    const titleLines = clipLinesByMeasure(measure, title, maxW, Math.max(1, maxLines - 1));
    const rows = titleLines.map((t) => [{ text: t, kind: 'title' }]);
    rows.push([{ text: status, kind: 'status' }]);
    return rows;
  }

  function drawFallback(mode, x, y, w, h) {
    const emoji = FALLBACK_EMOJI[mode] || FALLBACK_EMOJI.idle;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = Math.round(Math.min(w, h) * 0.5) + 'px ' + FONT_STACK;
    ctx.fillText(emoji, x + w / 2, y + h / 2);
    ctx.restore();
  }

  // 气泡窗口里画气泡：气泡框的底边离窗口底部 BUBBLE.tail，小三角从底边往下伸到窗口底部；
  // 窗口底边离宠物头顶 6 像素由主进程摆窗口时留。没提醒或淡到 0 时这里什么都不画，画布在 draw() 里已经清空
  function drawNotice(dpr) {
    const act = activeNotice();
    if (!act) return;
    const shown = act.n;
    const elapsed = performance.now() - act.at;
    let alpha = 1;
    if (!shown.persistent) {
      const hold = act.hold;
      if (elapsed < FADE_IN_MS) alpha = elapsed / FADE_IN_MS;
      else if (elapsed > hold - FADE_OUT_MS) alpha = Math.max(0, (hold - elapsed) / FADE_OUT_MS);
      if (alpha <= 0) return;
    }
    const fontSize = Math.round(BUBBLE.font * dpr);
    const maxW = BUBBLE.maxW * dpr;
    const padX = BUBBLE.padX * dpr;
    const padY = BUBBLE.padY * dpr;
    const stroke = BUBBLE.stroke * dpr;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = '700 ' + fontSize + 'px ' + FONT_STACK;
    const measure = (text) => ctx.measureText(text).width;
    const title = shown.title ? '“' + shown.title + '”' : '';
    const status = shown.status || '';
    // 只有标题或只有状态的一行也要按气泡宽度折行、截断，不能画到气泡框外面去
    let rows;
    if (title && status) {
      rows = layoutNotificationSegments(measure, title, status, maxW, BUBBLE.maxLines);
    } else {
      const only = title || status;
      const kind = title ? 'title' : 'status';
      rows = clipLinesByMeasure(measure, only, maxW, BUBBLE.maxLines).map((t) => [{ text: t, kind }]);
    }
    const lineH = fontSize * 1.5;
    const lineMaxW = Math.max(...rows.map((segments) => segments.reduce((w, s) => w + measure(s.text), 0)));
    const bw = Math.min(lineMaxW, maxW) + padX * 2 + stroke * 2;
    const bh = rows.length * lineH + padY * 2 + stroke * 2;
    const by = canvas.height - BUBBLE.tail * dpr - bh;
    const bx = (canvas.width - bw) / 2;
    const rad = 10 * dpr;
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.beginPath();
    roundRectPath(ctx, bx, by, bw, bh, rad);
    ctx.fill();
    ctx.strokeStyle = '#1a1d24';
    ctx.lineWidth = stroke;
    ctx.setLineDash([3 * dpr, 3 * dpr]);
    ctx.stroke();
    ctx.setLineDash([]);
    // 小三角对着宠物：宠物中心在气泡窗口里的横坐标由主进程下发；宠物贴边时气泡窗口被挪回屏幕内，它就不在窗口正中了。
    // 没下发时画在窗口正中，并且不让三角跑出气泡框
    const tailX = Number.isFinite(current.tailX) ? current.tailX * dpr : canvas.width / 2;
    const tipX = Math.min(Math.max(tailX, bx + 5 * dpr), bx + bw - 5 * dpr);
    ctx.beginPath();
    ctx.moveTo(tipX - 5 * dpr, by + bh);
    ctx.lineTo(tipX + 5 * dpr, by + bh);
    ctx.lineTo(tipX, by + bh + BUBBLE.tail * dpr);
    ctx.closePath();
    ctx.fill();
    const statusColor = NOTICE_COLOR[shown.kind] || NOTICE_COLOR.error;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < rows.length; i++) {
      const y = by + padY + stroke + lineH * i + lineH / 2;
      const rowW = rows[i].reduce((w, s) => w + measure(s.text), 0);
      let x = bx + bw / 2 - rowW / 2;
      for (const segment of rows[i]) {
        const w = measure(segment.text);
        ctx.fillStyle = segment.kind === 'status' ? statusColor : TITLE_COLOR;
        ctx.fillText(segment.text, x + w / 2, y);
        x += w;
      }
    }
    ctx.restore();
  }

  function draw() {
    const { dpr } = syncCanvasSize();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (bubbleOnly) {
      drawNotice(dpr);
      return;
    }
    const scale = Number(current.scale) || 0.3;
    const spriteW = Math.round(CELL_W * scale);
    const spriteH = Math.round(CELL_H * scale);
    const drawMode = ambientRow >= 0 && spriteRows > ambientRow ? ambientRow : MODE_ROW[shownMode];
    const row = drawMode !== undefined ? drawMode : 0;
    const sx = (canvas.width - spriteW * dpr) / 2;
    const sy = canvas.height - spriteH * dpr;
    if (spriteReady && spriteImg) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        spriteImg,
        frameCol * CELL_W,
        row * CELL_H,
        CELL_W,
        CELL_H,
        sx,
        sy,
        spriteW * dpr,
        spriteH * dpr,
      );
    } else {
      drawFallback(shownMode, sx, sy, spriteW * dpr, spriteH * dpr);
    }
  }

  // 气泡窗口的循环：只管气泡的淡入、淡出和画布尺寸。这个窗口里没有精灵动画带着重画，
  // 所以淡入结束那一刻要单独画一帧完全不透明的，否则会停在淡入的最后一帧直到淡出。
  // 淡入、淡出期间每 16 毫秒重画，其余时间到下一个该看的时刻再看；没有气泡时每秒看一眼，只为应付显示器缩放比例变了这类少见情况
  function checkBubble(now) {
    let needDraw = dirty;
    dirty = false;
    let nextDelay = 1000;
    const act = activeNotice();
    if (act && !act.n.persistent) {
      const elapsed = now - act.at;
      if (elapsed <= FADE_IN_MS) {
        needDraw = true;
        nextDelay = Math.max(1, Math.min(16, FADE_IN_MS - elapsed));
      } else if (elapsed >= act.hold) {
        nextDelay = 1000;
      } else if (elapsed > act.hold - FADE_OUT_MS) {
        needDraw = true;
        nextDelay = 16;
      } else {
        nextDelay = Math.max(1, act.hold - FADE_OUT_MS - elapsed);
      }
    }
    if (syncCanvasSize().changed) needDraw = true;
    if (needDraw) draw();
    timer = setTimeout(check, nextDelay);
  }

  function check() {
    timer = null;
    const now = performance.now();
    if (bubbleOnly) {
      checkBubble(now);
      return;
    }
    const baseMode = shownMode;
    // 11 行 v2 精灵图：空闲时偶尔播一段左右张望的动作行，避免一直站在原地
    if (ambientRow >= 0 && (baseMode !== 'idle' || now >= ambientUntil)) {
      ambientRow = -1;
      nextAmbientAt = now + 3500 + Math.random() * 3000;
      resetAnimation();
      dirty = true;
    } else if (
      ambientRow < 0
      && baseMode === 'idle'
      && spriteRows >= 11
      && !notice
      && !localNotice
      && !paused
      // 空闲正播着最后一帧、后面还设了停顿时同样不开始：等这一帧播完、停顿结束。
      // 不然这时来了状态推送，张望会当场开始，最后一帧被截短
      && !(nextCol === 0 && pauseSecOf(baseMode) > 0)
      && !pendingMode
      && nextAmbientAt > 0
      && now >= nextAmbientAt
    ) {
      ambientRow = Math.random() < 0.5 ? 9 : 10;
      ambientUntil = now + 850 / speedOf('look-left-side');
      resetAnimation();
      dirty = true;
    }
    const mode = ambientRow >= 0 && spriteRows > ambientRow ? 'look-left-side' : baseMode;
    const speed = speedOf(mode);
    const frames = MODE_FRAMES[mode] || 8;
    let fps = DEFAULT_FPS;
    if (mode === 'look-left-side') fps = 8;
    else if (mode === 'idle') fps = IDLE_FPS;
    const frameMs = 1000 / fps;
    // 动作之间的停顿：空闲、运行中、失败各有各的秒数，其余动作不停
    const pauseMs = pauseSecOf(mode) * 1000;
    const frameDurations = loopFrameMs(mode, pauseMs);
    // 动作速度：这个动作的逐帧时长除以它的倍数
    const frameMsAt = (col) => (frameDurations ? frameDurations[col] || frameMs : frameMs) / speed;
    const totalMs = (frameDurations ? frameDurations.reduce((sum, ms) => sum + ms, 0) : frameMs * frames) / speed;
    const delta = Math.max(0, now - lastT);
    lastT = now;
    let needDraw = false;
    let nextDelay = 100;
    let switchTo = null;
    if (dirty) {
      dirty = false;
      needDraw = true;
    }
    if (paused) {
      pauseAcc += delta;
      if (pauseAcc >= pauseMs) {
        paused = false;
        pauseAcc = 0;
        frameCol = 0;
        nextCol = 1;
        frameAcc = 0;
        needDraw = true;
        nextDelay = frameMsAt(0);
      } else {
        nextDelay = Math.min(100, Math.max(1, pauseMs - pauseAcc));
      }
    } else if (actionHold) {
      nextDelay = 50;
    } else {
      frameAcc += delta;
      if (frameAcc > totalMs) frameAcc = totalMs;
      const prevCol = frameCol;
      while (frameAcc >= frameMsAt(frameCol)) {
        // 最后一帧播完了：设了停顿就停在这一帧上，停够了再换回第 0 帧
        if (nextCol === 0 && pauseMs > 0) {
          paused = true;
          pauseAcc = 0;
          break;
        }
        frameAcc -= frameMsAt(frameCol);
        frameCol = nextCol;
        nextCol = (nextCol + 1) % frames;
        if (nextCol === 0) {
          modeLoops += 1;
          // 点击动作播满两个完整循环后通知主进程收尾，避免在循环中间被切走
          if (current.actionSeq && actionSentSeq !== current.actionSeq) {
            actionLoops += 1;
            if (actionLoops >= 2) {
              actionSentSeq = current.actionSeq;
              actionHold = true;
              send({ type: 'actionDone', seq: current.actionSeq });
              break;
            }
          }
          // 新的状态换入时，至少等当前这一轮播完
          if (pendingMode && pendingMode !== shownMode) {
            switchTo = pendingMode;
            break;
          }
        }
      }
      // 换了帧，或者进来时就有等着重画的改动（换了动作、精灵图或宠物大小），都要画。
      // 换动作时帧号从 0 重新数，这一下不画的话，新动作的第 0 帧要等它播完才轮到第 1 帧，切换前的那张画面就多停一帧
      if (frameCol !== prevCol) needDraw = true;
      if (actionHold) nextDelay = 50;
      else if (paused) nextDelay = Math.min(100, Math.max(1, pauseMs - pauseAcc));
      else nextDelay = Math.max(1, frameMsAt(frameCol) - frameAcc);
    }
    if (switchTo) {
      shownMode = switchTo;
      pendingMode = null;
      ambientRow = -1;
      nextAmbientAt = now + 3500 + Math.random() * 2500;
      resetAnimation();
      needDraw = true;
      nextDelay = 1;
    }
    // 有提醒显示时打断左右张望；提醒本身画在气泡窗口里，这里不重画
    if (activeNotice() && ambientRow >= 0) {
      ambientRow = -1;
      nextAmbientAt = now + 3500 + Math.random() * 3000;
      resetAnimation();
      needDraw = true;
    }
    if (syncCanvasSize().changed) needDraw = true;
    if (needDraw) draw();
    timer = setTimeout(check, nextDelay);
  }

  function wake(delay = 0) {
    if (timer) clearTimeout(timer);
    // 这里不改 lastT：上一帧已经播了的时间要接着算，不然每收到一次状态，正在播的这一帧都会被拉长
    timer = setTimeout(check, Math.max(0, delay));
  }

  // —— 指针交互：位移 < 3px 算点击，两次点击间隔 < 300ms 算双击 ——
  const CLICK_DIST = 3;
  const DBL_MS = 300;
  const DIR_THRESHOLD = 6;
  let pointer = null;
  let lastTap = 0;
  let tapTimer = null;

  function send(msg) {
    try { window.zcodePet.send(msg); } catch { /* ignore */ }
  }

  hit.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    pointer = {
      id: e.pointerId,
      startX: e.screenX,
      startY: e.screenY,
      lastX: e.screenX,
      lastY: e.screenY,
      anchorX: e.screenX,
      moved: 0,
      direction: null,
      dragStarted: false,
    };
    try { hit.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    e.preventDefault();
  });

  hit.addEventListener('pointermove', (e) => {
    if (!pointer || e.pointerId !== pointer.id) return;
    const moved = Math.max(pointer.moved, Math.abs(e.screenX - pointer.startX) + Math.abs(e.screenY - pointer.startY));
    pointer.moved = moved;
    const canMove = current.canMove !== false;
    if (canMove && !pointer.dragStarted && moved >= CLICK_DIST) {
      pointer.dragStarted = true;
      pointer.lastX = pointer.startX;
      pointer.lastY = pointer.startY;
      send({ type: 'dragStart' });
    }
    if (canMove && pointer.dragStarted) {
      const dx = e.screenX - pointer.lastX;
      const dy = e.screenY - pointer.lastY;
      const deltaX = e.screenX - pointer.anchorX;
      if (Math.abs(deltaX) >= DIR_THRESHOLD) {
        pointer.direction = deltaX > 0 ? 'running-right' : 'running-left';
        pointer.anchorX = e.screenX;
      }
      pointer.lastX = e.screenX;
      pointer.lastY = e.screenY;
      if (dx !== 0 || dy !== 0) {
        send({ type: 'dragMove', dx, dy, direction: pointer.direction });
      }
    }
  });

  function finishPointer(e, allowTap) {
    if (!pointer || e.pointerId !== pointer.id) return;
    const p = pointer;
    pointer = null;
    if (p.dragStarted) {
      send({ type: 'dragEnd' });
    }
    try {
      if (hit.hasPointerCapture(e.pointerId)) hit.releasePointerCapture(e.pointerId);
    } catch { /* ignore */ }
    if (!allowTap || p.dragStarted || p.moved >= CLICK_DIST) return;
    const now = Date.now();
    if (now - lastTap < DBL_MS) {
      lastTap = 0;
      if (tapTimer) {
        clearTimeout(tapTimer);
        tapTimer = null;
      }
      send({ type: 'interact', kind: 'jump' });
      send({ type: 'focusZcode' });
      return;
    }
    lastTap = now;
    if (tapTimer) clearTimeout(tapTimer);
    tapTimer = setTimeout(() => {
      tapTimer = null;
      lastTap = 0;
      send({ type: 'interact', kind: 'wave' });
      send({ type: 'focusZcode' });
      showUsageNotice();
    }, DBL_MS);
  }

  hit.addEventListener('pointerup', (e) => finishPointer(e, true));
  hit.addEventListener('pointercancel', (e) => finishPointer(e, false));
  hit.addEventListener('lostpointercapture', (e) => finishPointer(e, false));
  hit.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    send({ type: 'contextMenu' });
  });

  if (window.zcodePet) {
    window.zcodePet.onRender(handleRender);
    window.zcodePet.send({ type: 'rendererReady' });
  }
  wake(50);
})();
