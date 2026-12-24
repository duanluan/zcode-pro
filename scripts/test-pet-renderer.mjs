// 宠物窗（src/pet-app）的播放计时：渲染层 renderer/pet.js 和主进程 main.cjs 以前没有任何测试。
// 这里用 Node 的 vm 加上假的 document / canvas / zcodePet / electron 和一个虚拟时钟跑真实的脚本，
// 记录每一帧画出来的时刻，核对动作速度、动作之间的停顿、气泡时长、点击动作的兜底时长，以及气泡窗口的显示和位置。
// 零依赖，node scripts/test-pet-renderer.mjs（或 npm test）直接跑，全绿退出码 0。
import { readFileSync } from 'node:fs';
import path, { dirname, join } from 'node:path';
import url, { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { PET_ACTION_DEFAULTS } from '../src/host/pet-config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rendererSrc = readFileSync(join(root, 'src', 'pet-app', 'renderer', 'pet.js'), 'utf8');
const mainSrc = readFileSync(join(root, 'src', 'pet-app', 'main.cjs'), 'utf8');

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

// 虚拟时钟：定时器按到期时间排队，runUntil 把时间推进到指定毫秒并依次执行期间的定时器
function makeClock() {
  let now = 0;
  let seq = 0;
  let timers = [];
  const add = (fn, ms, interval) => {
    const id = ++seq;
    timers.push({ at: now + Math.max(0, Number(ms) || 0), id, fn, interval });
    return id;
  };
  const clear = (id) => { timers = timers.filter((t) => t.id !== id); };
  return {
    now: () => now,
    setTimeout: (fn, ms) => add(fn, ms, 0),
    setInterval: (fn, ms) => add(fn, ms, Math.max(1, Number(ms) || 1)),
    clearTimeout: clear,
    clearInterval: clear,
    runUntil(untilMs) {
      let ran = 0;
      for (let guard = 0; guard < 500000; guard++) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const t = timers[0];
        if (!t || t.at > untilMs) break;
        timers.shift();
        now = Math.max(now, t.at);
        if (t.interval) timers.push({ at: t.at + t.interval, id: t.id, fn: t.fn, interval: t.interval });
        t.fn();
        ran += 1;
      }
      now = Math.max(now, untilMs);
      return ran;
    },
  };
}

// 两个脚本都用 Date.now() 取当前时间，换成跟着虚拟时钟走的 Date
const virtualDate = (clock) => class extends Date {
  static now() { return 1_700_000_000_000 + clock.now(); }
};

// ms 毫秒之前最后一次画气泡文字时的透明度
const lastAlphaBefore = (h, ms) => {
  const list = h.texts.filter((x) => x.t <= ms);
  return list.length ? list[list.length - 1] : null;
};

// —— 渲染层：pet.js ——
// 同一个页面开在两个窗口里：role 为 pet 时是宠物窗口（115×125），为 bubble 时是气泡窗口（267×66，地址带 role=bubble）
const BUBBLE_SIZE = { width: 267, height: 66 };
const PET_SIZE = { width: 115, height: 125 };
function createRenderer({ rows = 9, random = () => 0.5, role = 'pet', width = PET_SIZE.width, height = PET_SIZE.height } = {}) {
  const clock = makeClock();
  const draws = []; // 每次画精灵：时刻、第几列（帧）、第几行（动作）
  const texts = []; // 每次画气泡文字：时刻、透明度
  const paths = []; // 气泡和小三角的轮廓点：时刻、moveTo 还是 lineTo、x、y
  const sent = []; // 渲染层发给主进程的消息
  const ctxState = {};
  const ctx = new Proxy(ctxState, {
    get(target, prop) {
      if (prop === 'drawImage') return (_img, sx, sy) => { draws.push({ t: clock.now(), col: sx / 192, row: sy / 208 }); };
      if (prop === 'fillText') return () => { texts.push({ t: clock.now(), alpha: target.globalAlpha === undefined ? 1 : target.globalAlpha }); };
      if (prop === 'measureText') return () => ({ width: 10 });
      if (prop === 'moveTo' || prop === 'lineTo') return (x, y) => { paths.push({ t: clock.now(), op: prop, x, y }); };
      if (prop in target) return target[prop];
      return () => {};
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  const makeEl = () => ({
    style: {}, width: 0, height: 0, clientWidth: width, clientHeight: height, handlers: {},
    classList: { toggle() {} },
    addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
    setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {},
  });
  const canvas = makeEl();
  canvas.getContext = () => ctx;
  const hit = makeEl();
  const appEl = makeEl();
  class FakeImage {
    // 精灵图同步“加载”完成，第一帧就画在第 0 毫秒，后面各帧的时刻可以直接和逐帧时长对
    set src(value) {
      this._src = value;
      this.naturalHeight = rows * 208;
      if (this.onload) this.onload();
    }
    get src() { return this._src; }
  }
  let onRender = null;
  const fakeMath = Object.create(Math);
  fakeMath.random = random;
  vm.runInNewContext(rendererSrc, {
    document: { getElementById: (id) => ({ app: appEl, canvas, hit })[id] || null },
    location: { search: role === 'bubble' ? '?role=bubble' : '' },
    window: {
      devicePixelRatio: 1,
      zcodePet: {
        onRender: (fn) => { onRender = fn; },
        send: (msg) => { sent.push({ t: clock.now(), msg }); },
      },
    },
    performance: { now: clock.now },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Image: FakeImage,
    Math: fakeMath,
    Date: virtualDate(clock),
  }, { filename: 'pet.js' });
  return {
    clock, draws, texts, paths, sent,
    render: (data) => onRender(data),
    click: () => {
      const ev = { button: 0, pointerId: 1, screenX: 10, screenY: 10, preventDefault() {} };
      for (const fn of hit.handlers.pointerdown || []) fn(ev);
      for (const fn of hit.handlers.pointerup || []) fn(ev);
    },
    run: clock.runUntil,
  };
}

// 把画帧记录压成“每次换帧”的时刻（相对第一帧），再列出各轮开始（换回第 0 帧）的时刻
function timeline(draws) {
  const starts = [];
  let last = null;
  for (const d of draws) {
    if (d.col !== last) { starts.push(d); last = d.col; }
  }
  const t0 = starts.length ? starts[0].t : 0;
  const loopStarts = [];
  for (let i = 1; i < starts.length; i++) {
    if (starts[i].col === 0 && starts[i - 1].col !== 0) loopStarts.push(Math.round(starts[i].t - t0));
  }
  return {
    offsets: starts.map((d) => Math.round(d.t - t0)),
    loopStarts,
    rows: [...new Set(draws.map((d) => d.row))],
  };
}

// 主进程下发给渲染层的三张对照表，测试里按动作改其中一项；运行中的停顿单独给 2.5 秒，一轮正好 3.1 秒好数
const TIMING = {
  speedByMode: { idle: 1, running: 1, failed: 1, waiting: 1, review: 1, waving: 1, jumping: 1, 'running-left': 1, 'running-right': 1, 'look-left-side': 1, 'look-right-side': 1 },
  pauseByMode: { idle: 3, running: 2.5, failed: 4 },
  noticeMsByKind: { done: 4000, error: 4000, info: 4000 },
};
const speed = (mode, v) => ({ speedByMode: { ...TIMING.speedByMode, [mode]: v } });
const pause = (mode, v) => ({ pauseByMode: { ...TIMING.pauseByMode, [mode]: v } });
const bubble = (kind, v) => ({ noticeMsByKind: { ...TIMING.noticeMsByKind, [kind]: v } });
const BASE = { mode: 'idle', spriteUrl: 'file:///sprite.webp', scale: 0.6, transparent: true, canMove: true, actionSeq: 0, preview: false, ...TIMING };
// 主进程发给气泡窗口的状态：当前这条提醒、三类气泡的时长、小三角的横坐标（没贴边时在窗口正中，267 宽的窗口是 133.5）
const BUBBLE_BASE = { type: 'render', notice: null, tailX: 133.5, transparent: true, noticeMsByKind: { ...TIMING.noticeMsByKind } };
const play = (extra, untilMs, opts) => {
  const h = createRenderer(opts);
  h.render({ ...BASE, ...extra });
  h.run(untilMs);
  return timeline(h.draws);
};
const same = (got, want, tol = 2) => got.length === want.length && got.every((v, i) => near(v, want[i], tol));

// —— 1. 每个动作自己的速度和停顿 ——
{
  const d = play({}, 9000);
  assert(same(d.offsets.slice(0, 6), [0, 280, 390, 500, 640, 780]) && d.rows.join(',') === '0', '默认：空闲一轮 1.1 秒，6 帧的时刻和写死的逐帧时长一致');
  // 每个动作的最后一帧是收手站姿，停顿从这一帧开始算：一轮里前面 5 帧 0.78 秒，最后一帧连同停顿一起停 3 秒
  assert(same(d.loopStarts, [3780, 7560]), `默认：空闲每轮的最后一帧停 3 秒，一轮加停顿 3.78 秒（各轮开始的时刻 ${JSON.stringify(d.loopStarts)}）`);

  const fast = play(speed('idle', 2), 8000);
  assert(same(fast.offsets.slice(0, 6), [0, 140, 195, 250, 320, 390]), '空闲速度 2 倍：逐帧时长减半，一轮 0.55 秒');
  assert(same(fast.loopStarts, [3390, 6780]), `空闲速度 2 倍：停顿还是 3 秒（各轮开始的时刻 ${JSON.stringify(fast.loopStarts)}）`);

  const slow = play(speed('idle', 0.5), 9000);
  assert(same(slow.offsets.slice(0, 6), [0, 560, 780, 1000, 1280, 1560]), '空闲速度 0.5 倍：逐帧时长加倍，一轮 2.2 秒');
  assert(same(slow.loopStarts, [4560]), `空闲速度 0.5 倍：停顿还是 3 秒（各轮开始的时刻 ${JSON.stringify(slow.loopStarts)}）`);

  // 速度是按动作设的：只调空闲，运行中不受影响
  const runFastIdle = play({ mode: 'running', ...speed('idle', 2) }, 8000);
  assert(same(runFastIdle.offsets.slice(0, 6), [0, 120, 240, 360, 480, 600]) && same(runFastIdle.loopStarts, [3100, 6200]), '只把空闲速度调到 2 倍：运行中一轮还是 0.82 秒、一轮加停顿 3.1 秒');
  const runFast = play({ mode: 'running', ...speed('running', 2) }, 5000);
  assert(same(runFast.offsets.slice(0, 6), [0, 60, 120, 180, 240, 300]) && same(runFast.loopStarts, [2800]), '运行中速度 2 倍：运行中逐帧时长减半，停顿还是 2.5 秒');

  const noPause = play(pause('idle', 0), 5000);
  assert(same(noPause.loopStarts, [1100, 2200, 3300, 4400]), `空闲停顿 0 秒：一轮接一轮连续播（各轮开始的时刻 ${JSON.stringify(noPause.loopStarts)}）`);

  const short = play(pause('idle', 1), 5000);
  assert(same(short.loopStarts, [1780, 3560]), `空闲停顿 1 秒：空闲每轮的最后一帧停 1 秒（各轮开始的时刻 ${JSON.stringify(short.loopStarts)}）`);

  const running = play({ mode: 'running' }, 8000);
  assert(same(running.offsets.slice(0, 6), [0, 120, 240, 360, 480, 600]), '运行中一轮 0.82 秒');
  assert(same(running.loopStarts, [3100, 6200]), `运行中停 2.5 秒时各轮隔 3.1 秒（各轮开始的时刻 ${JSON.stringify(running.loopStarts)}）`);

  // 停顿也是按动作设的，空闲和运行中不再按比例绑在一起
  const runningShort = play({ mode: 'running', ...pause('running', 1) }, 4000);
  assert(same(runningShort.loopStarts, [1600, 3200]), `运行中的停顿单独设 1 秒：一轮 1.6 秒，和空闲的停顿无关（各轮开始的时刻 ${JSON.stringify(runningShort.loopStarts)}）`);

  const failed = play({ mode: 'failed', ...pause('failed', 2) }, 8000);
  assert(same(failed.offsets.slice(0, 3), [0, 140, 280]), '失败一轮 1.22 秒');
  assert(same(failed.loopStarts, [2980, 5960]), `失败的停顿单独设 2 秒：一轮 2.98 秒（各轮开始的时刻 ${JSON.stringify(failed.loopStarts)}）`);

  const waving = play({ mode: 'waving', ...speed('waving', 0.5) }, 5000);
  assert(same(waving.offsets.slice(0, 4), [0, 280, 560, 840]), '挥手在 0.5 倍速度下一轮 1.4 秒');
  assert(same(waving.loopStarts, [1400, 2800, 4200]), `短动作之间不停顿，速度调慢后照样一轮接一轮（各轮开始的时刻 ${JSON.stringify(waving.loopStarts)}）`);

  const jumping = play({ mode: 'jumping', ...speed('jumping', 0.5) }, 5000);
  assert(same(jumping.offsets.slice(0, 5), [0, 280, 560, 840, 1120]), '跳跃在 0.5 倍速度下一轮 1.68 秒');

  // 11 行 v2 精灵图：空闲 4 秒后播一段左右张望（动作行是第 9、10 行），持续时长随“左右张望”的速度变。
  // 张望要等到当时的停顿结束才开始；时长到了之后画面不会立刻切回空闲，要等空闲动作换到下一帧，
  // 所以量的是“第一次画第 9 行”到“第一次重新画第 0 行”：到期时间加最多一个张望帧，再加空闲第 0 帧剩下的时间
  const playLook = (lookSpeed) => {
    const h = createRenderer({ rows: 11, random: () => 0 });
    h.render({ ...BASE, ...speed('look-left-side', lookSpeed) });
    h.run(9000);
    const first = h.draws.find((d) => d.row === 9);
    const back = first && h.draws.find((d) => d.row === 0 && d.t > first.t);
    return { start: first ? first.t - h.draws[0].t : null, span: first && back ? Math.round(back.t - first.t) : null };
  };
  const look1 = playLook(1);
  const look2 = playLook(2);
  assert(look1.start !== null && look1.start >= 4000 && look1.start <= 4400, `空闲满 4 秒后播左右张望（实测 ${look1.start} 毫秒处开始，等当时的停顿结束）`);
  assert(look1.span >= 850 && look1.span <= 850 + 125 + 280 + 2, `默认速度下张望 0.85 秒到期，再等到空闲的下一帧才切回（实测 ${look1.span} 毫秒）`);
  assert(look2.span !== null && look2.span >= 425 + 280 - 62.5 && look2.span <= 425 + 62.5 + 280 + 2 && look2.span < look1.span - 350, `“左右张望”速度 2 倍时 0.43 秒到期，比默认速度短 0.44 秒（实测 ${look2.span} 毫秒，同样要等到空闲的下一帧）`);
}

// —— 2. 气泡画在气泡窗口里，每类气泡自己的显示时间 ——
{
  const notice = { kind: 'done', title: '任务', status: '已完成', persistent: false, key: 't:1' };
  const mk = (kind, ms, tailX = 133.5) => {
    const h = createRenderer({ role: 'bubble', ...BUBBLE_SIZE });
    h.render({ ...BUBBLE_BASE, notice: { ...notice, kind }, ...bubble(kind, ms), tailX });
    h.run(6000);
    return h;
  };
  const first = mk('done', 4000).texts[0];
  assert(first && first.alpha < 0.1, `气泡窗口收到提醒后从接近透明开始淡入（第一次画文字时透明度 ${first && first.alpha.toFixed(2)}）`);
  const short = mk('done', 4000);
  const long = mk('done', 6000);
  const s37 = lastAlphaBefore(short, 3700);
  const l37 = lastAlphaBefore(long, 3700);
  assert(s37 && s37.alpha >= 0.55 && s37.alpha < 0.7, `默认 4 秒的气泡在 3.7 秒时已经在淡出（透明度 ${s37 && s37.alpha.toFixed(2)}）`);
  assert(l37 && l37.alpha === 1, '完成气泡设 6 秒时，3.7 秒处还是完全显示、没有开始淡出');
  const l57 = lastAlphaBefore(long, 5700);
  assert(l57 && l57.alpha >= 0.55 && l57.alpha < 0.7, `完成气泡设 6 秒时在 5.7 秒处才开始淡出（透明度 ${l57 && l57.alpha.toFixed(2)}）`);
  const afterShort = short.texts.filter((x) => x.t > 4001);
  assert(afterShort.length === 0, '默认 4 秒的气泡过了 4 秒就不再画');
  // 失败气泡可以设得和完成气泡不一样：各自按各自那类气泡的时长淡出
  const quickError = mk('error', 2000);
  const e17 = lastAlphaBefore(quickError, 1700);
  assert(e17 && e17.alpha >= 0.55 && e17.alpha < 0.7, `失败气泡设 2 秒时在 1.7 秒处已经在淡出（透明度 ${e17 && e17.alpha.toFixed(2)}）`);
  assert(quickError.texts.filter((x) => x.t > 2001).length === 0, '失败气泡 2 秒后不再画');

  // 小三角：气泡框底边在 61 像素高处（66 高的窗口减 5 像素的小三角），三角尖在窗口底边、横坐标是主进程下发的那条线
  const tipOf = (h) => h.paths.find((p) => p.op === 'lineTo' && p.y === BUBBLE_SIZE.height);
  const centered = mk('done', 4000);
  assert(centered.paths.some((p) => p.op === 'moveTo' && p.y === 61), '气泡框的底边离窗口底部 5 像素，下面留给小三角');
  assert(tipOf(centered) && tipOf(centered).x === 133.5, `没贴边时小三角尖在窗口正中，对着宠物（实测横坐标 ${tipOf(centered) && tipOf(centered).x}）`);
  const shifted = mk('done', 4000, 40);
  // 假的字宽每段 10 像素：气泡框宽 47、从 110 开始，三角不跑出气泡框，所以尖最靠左到 115
  assert(tipOf(shifted) && tipOf(shifted).x === 115, `下发的位置太靠左时小三角不跑出气泡框（实测横坐标 ${tipOf(shifted) && tipOf(shifted).x}）`);

  // 宠物窗口里只画精灵：收到同样的提醒也不画气泡
  const petSide = createRenderer();
  petSide.render({ ...BASE, notice });
  petSide.run(3000);
  assert(petSide.draws.length > 0 && petSide.texts.length === 0, '宠物窗口里只画精灵，收到提醒也不再画气泡');
  const bubbleSide = createRenderer({ role: 'bubble', ...BUBBLE_SIZE });
  bubbleSide.render({ ...BUBBLE_BASE, notice });
  bubbleSide.run(3000);
  assert(bubbleSide.texts.length > 0 && bubbleSide.draws.length === 0, '气泡窗口里只画气泡，不画精灵');
  // 提醒撤掉（比如等待确认结束时）气泡窗口不再画任何文字
  bubbleSide.render({ ...BUBBLE_BASE, notice: null });
  const drawnBefore = bubbleSide.texts.length;
  bubbleSide.run(6000);
  assert(bubbleSide.texts.length === drawnBefore && drawnBefore > 0, '提醒撤掉后气泡窗口不再画气泡');
}

// —— 3. 今日用量气泡按它自己的时长 ——
{
  const run = (infoMs) => {
    const h = createRenderer();
    h.render({ ...BASE, usage: { title: '今日用量', status: '1.2万 · 3 次调用' }, ...bubble('info', infoMs) });
    h.run(100);
    h.click();
    h.run(8000);
    const opened = h.sent.find((s) => s.msg.type === 'localNotice' && s.msg.open === true);
    const closed = h.sent.find((s) => s.msg.type === 'localNotice' && s.msg.open === false);
    // 气泡窗口照主进程转过来的内容画：按这条气泡自己带的时长淡出
    const b = createRenderer({ role: 'bubble', ...BUBBLE_SIZE });
    b.render({ ...BUBBLE_BASE, notice: opened ? opened.msg.notice : null, ...bubble('info', 4000) });
    b.run(8000);
    return { opened, closed, h, b };
  };
  const d = run(4000);
  const l = run(6000);
  assert(d.opened && d.closed && near(d.closed.t - d.opened.t, 4400), `默认时单击弹出的今日用量气泡 4 秒后收起（实测 ${(d.closed && d.opened && d.closed.t - d.opened.t) + ' 毫秒，含 0.4 秒留白'}）`);
  assert(l.opened && l.closed && near(l.closed.t - l.opened.t, 6400), `今日用量气泡设 6 秒时 6 秒后收起（实测 ${(l.closed && l.opened && l.closed.t - l.opened.t) + ' 毫秒，含 0.4 秒留白'}）`);
  const sent = l.opened && l.opened.msg.notice;
  assert(sent && sent.kind === 'info' && sent.title === '今日用量' && sent.status === '1.2万 · 3 次调用' && sent.holdMs === 6000, '单击时渲染层把今日用量气泡的内容和这一条的显示时长一起交给主进程');
  // 这里给气泡窗口的下发表里今日用量写的是 4 秒：气泡按它自己带的时长走，带 6 秒的 3.7 秒处还完全显示，到 5.7 秒处才在淡出
  const b37 = lastAlphaBefore(l.b, 3700);
  const b57 = lastAlphaBefore(l.b, 5700);
  const d37 = lastAlphaBefore(d.b, 3700);
  assert(b37 && b37.alpha === 1 && b57 && b57.alpha >= 0.55 && b57.alpha < 0.7, '气泡窗口按这条气泡自己带的时长淡出，不看下发表里的默认时长：带 6 秒的在 3.7 秒处还完全显示、5.7 秒处正在淡出');
  assert(d37 && d37.alpha >= 0.55 && d37.alpha < 0.7, `带 4 秒的在 3.7 秒处已经在淡出（透明度 ${d37 && d37.alpha.toFixed(2)}）`);
  assert(d.h.texts.length === 0 && d.b.texts.length > 0, '今日用量气泡也画在气泡窗口里，宠物窗口里不画');
}

// —— 4. 主进程 main.cjs：下发的字段、点击动作的兜底时长、气泡窗口 ——
{
  const clock = makeClock();
  const sent = []; // 主进程发给渲染层的 pet:render 载荷，按窗口分开
  const calls = []; // 主进程对窗口做的操作（挪位置、显示、隐藏……），按先后记
  const ipc = {};
  const rl = {};
  // 每次建窗口都返回一个新的假窗口，记下建窗参数、加载地址的参数和对它做过的操作
  const makeWindow = (name) => {
    const w = {
      name, options: null, shown: false, ignoreMouse: null, loads: [], handlers: {},
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      once(evt, fn) { (this.handlers[evt] = this.handlers[evt] || []).push(fn); },
      on(evt, fn) { (this.handlers[evt] = this.handlers[evt] || []).push(fn); },
      emit(evt) { for (const fn of this.handlers[evt] || []) fn(); },
      webContents: {
        handlers: {},
        send: (channel, payload) => { sent.push({ t: clock.now(), win: name, channel, payload }); },
        once(evt, fn) { (this.handlers[evt] = this.handlers[evt] || []).push(fn); },
        on(evt, fn) { (this.handlers[evt] = this.handlers[evt] || []).push(fn); },
        emit(evt) { for (const fn of this.handlers[evt] || []) fn(); },
      },
    };
    const record = (op, fn) => (...args) => { calls.push({ t: clock.now(), win: name, op, args }); return fn(...args); };
    const base = {
      isDestroyed: () => false,
      isVisible: () => w.shown,
      getBounds: () => ({ ...w.bounds }),
      showInactive: record('showInactive', () => { w.shown = true; }),
      show: record('show', () => { w.shown = true; }),
      hide: record('hide', () => { w.shown = false; }),
      close: record('close', () => { w.shown = false; }),
      setBounds: record('setBounds', (b) => { Object.assign(w.bounds, b); }),
      setSize: record('setSize', (width, height) => { Object.assign(w.bounds, { width, height }); }),
      setIgnoreMouseEvents: record('setIgnoreMouseEvents', (v) => { w.ignoreMouse = v; }),
      loadFile: record('loadFile', (_file, options) => { w.loads.push(options || null); return Promise.resolve(); }),
    };
    return new Proxy(w, {
      get(target, prop) {
        if (prop === 'options') return target.options;
        if (prop in target) return target[prop];
        if (prop in base) return base[prop];
        return () => {};
      },
    });
  };
  const petWin = makeWindow('pet');
  const bubbleWin = makeWindow('bubble');
  const queue = [petWin, bubbleWin];
  const workArea = { x: 0, y: 0, width: 1600, height: 1000 };
  const electron = {
    app: {
      whenReady: () => Promise.resolve(),
      getPath: () => '/nonexistent-pet-user-data',
      commandLine: { getSwitchValue: () => '' },
      on() {},
      quit() {},
      dock: { hide() {} },
    },
    BrowserWindow: function BrowserWindow(options) {
      const w = queue.length > 1 ? queue.shift() : queue[0];
      w.options = options;
      // 真窗口建出来时的位置和大小就是建窗参数里的，没有给位置的（气泡窗口）从 0 开始
      if (options && Number.isFinite(options.width)) {
        w.bounds = {
          x: Number.isFinite(options.x) ? options.x : 0,
          y: Number.isFinite(options.y) ? options.y : 0,
          width: options.width,
          height: options.height,
        };
      }
      return w;
    },
    ipcMain: { on: (channel, handler) => { ipc[channel] = handler; } },
    screen: {
      getPrimaryDisplay: () => ({ workArea }),
      getDisplayMatching: () => ({ workArea }),
      getDisplayNearestPoint: () => ({ workArea }),
      on() {},
    },
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
  };
  // 文件读写全部换成不落盘的假实现：窗口位置文件读不到就当没有
  const fakeFs = {
    readFileSync: () => { throw new Error('ENOENT'); },
    writeFileSync() {}, mkdirSync() {}, renameSync() {},
    createReadStream: () => ({ on() {} }),
  };
  const fakeRequire = (name) => {
    if (name === 'electron') return electron;
    if (name === 'node:fs') return fakeFs;
    if (name === 'node:readline') return { createInterface: () => ({ on: (evt, fn) => { rl[evt] = fn; } }) };
    if (name === 'node:path') return path;
    if (name === 'node:url') return url;
    throw new Error('main.cjs 引用了测试没预料到的模块: ' + name);
  };
  vm.runInNewContext(mainSrc, {
    require: fakeRequire,
    module: { exports: {} },
    exports: {},
    __dirname: join(root, 'src', 'pet-app'),
    // 带 DISPLAY 的 Linux 按 X11 处理：可以透明、可以由程序定位
    process: { platform: 'linux', argv: [], env: { DISPLAY: ':0' }, stdout: { write() {} }, stdin: {}, on() {}, exit() {} },
    console,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    setImmediate: (fn) => clock.setTimeout(fn, 0),
    clearImmediate: clock.clearInterval,
    Date: virtualDate(clock),
    Buffer,
  }, { filename: 'main.cjs' });
  // app.whenReady().then(...) 的回调在微任务里执行，等它把 stdin 的读取挂上
  await new Promise((resolve) => setImmediate(resolve));
  const lastTo = (name) => {
    const list = sent.filter((s) => s.win === name);
    return list.length ? list[list.length - 1].payload : null;
  };
  const main = {
    hostLine: (msg) => rl.line(JSON.stringify(msg)),
    renderer: (msg) => ipc['pet:toMain']({ sender: petWin.webContents }, msg),
    last: () => lastTo('pet'),
    lastBubble: () => lastTo('bubble'),
    run: clock.runUntil,
    // 把虚拟时钟往前拨几毫秒，让排队中的下发执行掉
    tick: () => clock.runUntil(clock.now() + 10),
    now: clock.now,
  };
  const configMsg = (extra) => ({
    type: 'config',
    config: { petId: 'ikunchick', scale: 0.6, alwaysOnTop: true, patrol: false, patrolPauseMin: 5, ...extra },
    pack: { id: 'ikunchick', displayName: 'ikunchick', spritesheetPath: join(root, 'assets', 'pets', 'ikunchick', 'spritesheet.webp') },
    packs: [],
    locale: 'zh-CN',
  });
  // 宿主的动作节奏表（pet-config）原样下发，主进程按每种动画、三类气泡整理成三张对照表
  const timingCfg = (patch) => ({ actionTiming: { ...PET_ACTION_DEFAULTS, ...patch } });
  main.hostLine(configMsg(timingCfg({ idle: { speed: 2, pauseSec: 1 }, noticeDone: { staySec: 6 } })));
  main.run(10);
  main.renderer({ type: 'rendererReady' });
  main.run(10);
  let p = main.last();
  assert(sent.length > 0 && p.speedByMode.idle === 2 && p.pauseByMode.idle === 1 && p.noticeMsByKind.done === 6000, '主进程下发给渲染层的状态带每种动作的速度、三种常驻动作的停顿和三类气泡的时长');
  assert(p.speedByMode.running === 1 && p.pauseByMode.running === 0.8 && p.pauseByMode.failed === 4 && p.noticeMsByKind.error === 4000 && p.noticeMsByKind.info === 4000, '没改的动作和气泡还是默认值');
  main.hostLine(configMsg(timingCfg({ idle: { speed: 0.5, pauseSec: 0.5 }, noticeDone: { staySec: 4 } })));
  main.run(10);
  p = main.last();
  assert(p.speedByMode.idle === 0.5 && p.pauseByMode.idle === 0.5 && p.noticeMsByKind.done === 4000, '设置改了以后立刻按新值下发，不用重启宠物');
  // 巡游走动的速度下发给“向左跑 / 向右跑”两个动画，左右张望的速度下发给张望的两个动画
  main.hostLine(configMsg(timingCfg({ patrol: { speed: 1.5 }, look: { speed: 0.8 } })));
  main.run(10);
  p = main.last();
  assert(p.speedByMode['running-left'] === 1.5 && p.speedByMode['running-right'] === 1.5 && p.speedByMode['look-left-side'] === 0.8 && p.speedByMode['look-right-side'] === 0.8, '巡游走动和左右张望的速度下发给对应的动画');

  // 点击动作的兜底定时：渲染层一直不回 actionDone 时，由主进程在“两轮时间 + 余量”后收掉，按这个动作自己的速度算
  const clickThen = (kind, holdMs) => {
    const at = main.now();
    main.renderer({ type: 'interact', kind });
    main.run(at + 10);
    const started = main.last();
    main.run(at + holdMs);
    const before = main.last();
    main.run(at + holdMs + 40);
    // 每次单击的动作序号都会加一，收掉之后变回 0
    return { seq: started.actionSeq, playing: before.actionSeq === started.actionSeq, ended: main.last().actionSeq === 0 };
  };
  assert(main.last().mode === 'idle' && main.last().actionSeq === 0, '没单击时下发的是空闲状态');
  main.hostLine(configMsg(timingCfg({ idle: { speed: 0.5 }, waving: { speed: 0.5, staySec: 1.2 }, jumping: { speed: 1, staySec: 1.5 } })));
  main.run(10);
  const slow = clickThen('wave', 4400);
  assert(slow.seq === 1 && slow.playing, '单击后主进程下发挥手动作');
  assert(slow.ended, '挥手速度 0.5 倍时点击动作的兜底时长是 4.4 秒：4.4 秒时还在播，4.44 秒后收掉');
  main.hostLine(configMsg(timingCfg({ waving: { speed: 2, staySec: 1.2 } })));
  main.run(10);
  const fast = clickThen('wave', 1100);
  assert(fast.seq === 2 && fast.playing && fast.ended, '挥手速度 2 倍时兜底时长缩到 1.1 秒：1.1 秒时还在播，1.14 秒后收掉');
  // 空闲调慢、跳跃调快，挥手的兜底时长只看挥手自己的速度
  main.hostLine(configMsg(timingCfg({ idle: { speed: 0.5 }, waving: { speed: 1, staySec: 1.2 }, jumping: { speed: 2, staySec: 1.5 } })));
  main.run(10);
  const normal = clickThen('wave', 2200);
  assert(normal.seq === 3 && normal.playing && normal.ended, '空闲 0.5 倍、挥手 1 倍时兜底时长还是 2.2 秒：2.2 秒时还在播，2.24 秒后收掉');
  const fastJump = clickThen('jump', 1100);
  assert(fastJump.seq === 4 && fastJump.playing && fastJump.ended, '双击的跳跃按它自己的速度：跳跃 2 倍时 1.1 秒时还在播，1.14 秒后收掉');
  main.hostLine(configMsg(timingCfg({ jumping: { speed: 0.5, staySec: 1.5 } })));
  main.run(10);
  const slowJump = clickThen('jump', 4400);
  assert(slowJump.seq === 5 && slowJump.playing && slowJump.ended, '跳跃 0.5 倍时兜底时长是 4.4 秒：4.4 秒时还在播，4.44 秒后收掉');

  // —— 5. 气泡窗口：宠物窗口只放精灵、大小不变，气泡显示在它头顶上方的另一个窗口里 ——
  const petBounds = () => ({ ...petWin.getBounds() });
  const bubbleBounds = () => ({ ...bubbleWin.getBounds() });
  const sameBounds = (a, b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  const bo = bubbleWin.options;
  assert(petWin.options && bo && queue.length === 1, '主进程建了两个窗口：宠物窗口和气泡窗口');
  assert(bo.width === 267 && bo.height === 66 && bo.show === false && bo.focusable === false && bo.frame === false && bo.skipTaskbar === true && bo.transparent === true, '气泡窗口 267×66（气泡位 61 加小三角 5），无边框、透明、不占任务栏、建出来时是隐藏的、不抢焦点');
  assert(bubbleWin.ignoreMouse === true, '鼠标点在气泡窗口上时点穿到下面的窗口');
  assert(bubbleWin.loads[0] && bubbleWin.loads[0].query && bubbleWin.loads[0].query.role === 'bubble', '气泡窗口加载的是同一个页面，地址带 role=bubble');
  assert(petWin.loads[0] === null, '宠物窗口加载的页面地址不带 role=bubble');
  assert(bubbleWin.isVisible() === false, '没有提醒时气泡窗口是隐藏的');
  assert(main.lastBubble() === null, '气泡窗口的页面没加载完之前，主进程不往它发状态');
  bubbleWin.webContents.emit('did-finish-load');
  main.tick();
  const bp0 = main.lastBubble();
  assert(bp0 && bp0.notice === null && bp0.noticeMsByKind.done === 4000 && bp0.transparent === true, '气泡窗口的页面加载完后收到状态：没有提醒、三类气泡的时长');

  // 宠物默认停在右下角：气泡窗口以宠物为中心放，右边放不下就贴着右边缘留 8 像素，宠物不动
  const before = petBounds();
  const notice = { kind: 'done', title: '任务', status: '已完成', persistent: false, key: 't:1' };
  main.hostLine({ type: 'state', mode: 'review', notice, usage: null });
  main.tick();
  assert(sameBounds(petBounds(), before), '有提醒时宠物窗口的位置和大小都不变');
  assert(bubbleWin.isVisible() === false, '气泡页面还没画出第一帧时先不显示气泡窗口（否则第一次显示会闪一下没画过的画面）');
  bubbleWin.emit('ready-to-show');
  assert(bubbleWin.isVisible() === true, '气泡页面画出第一帧后，等着显示的气泡窗口这时显示出来');
  main.tick();
  const atEdge = bubbleBounds();
  assert(atEdge.x === 1325 && atEdge.y === 784 && atEdge.width === 267 && atEdge.height === 66, `宠物在右下角时气泡窗口贴着右边缘（留 8 像素）、底边离宠物头顶 6 像素（实际 x ${atEdge.x}、y ${atEdge.y}、${atEdge.width}×${atEdge.height}）`);
  const firstShow = calls.findIndex((c) => c.win === 'bubble' && (c.op === 'showInactive' || c.op === 'show'));
  const firstPlace = calls.findIndex((c) => c.win === 'bubble' && c.op === 'setBounds');
  assert(firstPlace !== -1 && firstPlace < firstShow, '气泡窗口先放好位置再显示，不会先出现在别处再跳到宠物头顶');
  const bp = main.lastBubble();
  assert(bp.notice && bp.notice.key === 't:1' && bp.tailX === 193.5 && bp.noticeMsByKind.done === 4000, '气泡窗口收到的状态带这条提醒、小三角的位置（贴着右边缘时不在窗口正中）和三类气泡的时长');
  assert(main.last().notice && main.last().notice.key === 't:1', '宠物窗口也收到这条提醒，只用来暂停左右张望');

  // 拖着宠物走：气泡窗口跟着走，左右回到以宠物为中心
  main.renderer({ type: 'dragStart' });
  main.renderer({ type: 'dragMove', dx: -1286, dy: -334 });
  main.renderer({ type: 'dragEnd' });
  main.tick();
  const mid = petBounds();
  const bubbleMid = bubbleBounds();
  assert(mid.x === 175 && mid.y === 517, `拖动后宠物窗口在 (${mid.x}, ${mid.y})`);
  assert(bubbleMid.x === 99 && bubbleMid.y === 450 && main.lastBubble().tailX === 133.5, `气泡窗口跟着宠物走，左右以宠物为中心（实际 x ${bubbleMid.x}、y ${bubbleMid.y}，小三角横坐标 ${main.lastBubble().tailX}）`);
  assert(petBounds().width === 115 && petBounds().height === 125, '拖动时宠物窗口的大小不变');

  // 提醒显示着的时候改宠物大小：宠物脚底位置不变，气泡窗口跟着挪到新的头顶
  main.hostLine(configMsg({ scale: 1.2, ...timingCfg({}) }));
  main.tick();
  const grown = petBounds();
  const bubbleGrown = bubbleBounds();
  assert(grown.x === 118 && grown.y === 392 && grown.width === 230 && grown.height === 250, `宠物改到 120%：窗口 230×250，脚底位置不变（实际 x ${grown.x}、y ${grown.y}、${grown.width}×${grown.height}）`);
  assert(bubbleGrown.x === 100 && bubbleGrown.y === 325 && bubbleWin.isVisible() === true, `气泡窗口跟着挪到新的头顶（实际 x ${bubbleGrown.x}、y ${bubbleGrown.y}）`);

  // 提醒结束：气泡窗口隐藏，宠物窗口不动
  const beforeEnd = petBounds();
  main.hostLine({ type: 'state', mode: 'idle', notice: null, usage: null });
  main.tick();
  assert(bubbleWin.isVisible() === false && sameBounds(petBounds(), beforeEnd), '提醒结束后气泡窗口隐藏，宠物窗口的位置和大小不变');
  assert(main.lastBubble().notice === null, '隐藏时气泡窗口收到的状态里没有提醒，画面清空');

  // 隐藏期间宠物再动，不碰气泡窗口
  const bubbleCallsBefore = calls.filter((c) => c.win === 'bubble').length;
  main.renderer({ type: 'dragStart' });
  main.renderer({ type: 'dragMove', dx: -100, dy: 0 });
  main.renderer({ type: 'dragEnd' });
  main.tick();
  assert(petBounds().x === 18 && calls.filter((c) => c.win === 'bubble').length === bubbleCallsBefore, '气泡窗口隐藏着的时候，宠物移动不会去动气泡窗口');

  // 单击弹出的今日用量气泡：渲染层把内容交给主进程，气泡窗口照着显示，收起时隐藏
  const usage = { kind: 'info', title: '今日用量', status: '1.2万 · 3 次调用', persistent: false, key: 'u:1', holdMs: 6000 };
  main.renderer({ type: 'localNotice', open: true, notice: usage });
  main.tick();
  const usageBounds = bubbleBounds();
  assert(bubbleWin.isVisible() === true && main.lastBubble().notice && main.lastBubble().notice.key === 'u:1' && main.lastBubble().notice.holdMs === 6000, '今日用量气泡也显示在气泡窗口里，内容和这一条的时长是渲染层交来的');
  assert(usageBounds.x === 8 && usageBounds.y === 325 && main.lastBubble().tailX === 125, `宠物贴着屏幕左边缘时气泡窗口只挪到边距 8 像素处，宠物不动，小三角仍对着宠物（实际 x ${usageBounds.x}、y ${usageBounds.y}，小三角横坐标 ${main.lastBubble().tailX}）`);
  // 贴着上边缘：气泡窗口放到放不下时贴着上边，不会把宠物往下推
  main.renderer({ type: 'dragStart' });
  main.renderer({ type: 'dragMove', dx: 0, dy: -390 });
  main.renderer({ type: 'dragEnd' });
  main.tick();
  const topBounds = bubbleBounds();
  assert(petBounds().y === 8 && topBounds.y === 8, `宠物贴着屏幕上边缘时气泡窗口贴着上边放（边距 8 像素），不会把宠物往下推（宠物 y ${petBounds().y}，气泡 y ${topBounds.y}）`);
  main.renderer({ type: 'localNotice', open: false });
  main.tick();
  assert(bubbleWin.isVisible() === false && main.lastBubble().notice === null, '今日用量气泡收起后气泡窗口隐藏');

  // 任务的提醒和今日用量气泡同时有：任务的优先；任务的结束后今日用量还在显示时段内就接着显示它
  main.renderer({ type: 'localNotice', open: true, notice: usage });
  main.hostLine({ type: 'state', mode: 'review', notice, usage: null });
  main.tick();
  assert(bubbleWin.isVisible() === true && main.lastBubble().notice.key === 't:1', '任务的提醒和今日用量气泡同时有时，气泡窗口显示任务的提醒');
  main.hostLine({ type: 'state', mode: 'idle', notice: null, usage: null });
  main.tick();
  assert(bubbleWin.isVisible() === true && main.lastBubble().notice.key === 'u:1', '任务的提醒结束后，还在显示时段内的今日用量气泡接着显示');
  main.renderer({ type: 'localNotice', open: false });
  main.tick();
  assert(bubbleWin.isVisible() === false, '今日用量气泡收起后气泡窗口隐藏');
}

console.log(failed ? 'FAILED' : 'all ok');
process.exit(failed);
