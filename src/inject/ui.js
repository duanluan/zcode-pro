// ZCode 风格的弹窗与提示组件。
// 复用应用自身的 Tailwind 设计令牌（bg-surface、border-border、text-foreground 等），
// 因此自动适配亮/暗主题，与原生弹窗观感一致。
import { h, t } from './core.js';

let toastTimer = null;

// 提示条：设置弹窗里触发的提示居中叠在弹窗上，其余居中显示在 ZCode 窗体中间。
// kind 区分成功 / 警告 / 失败 / 信息（'ok' 是旧调用点的成功写法，按成功处理）；
// 配色走 ensureStyle 的自有样式，不依赖宿主 Tailwind 生成配色工具类
const TOAST_KINDS = {
  success: { name: 'success', glyph: '✓', ms: 2600 },
  warning: { name: 'warning', glyph: '！', ms: 3600 },
  error: { name: 'error', glyph: '✕', ms: 5000 },
  info: { name: 'info', glyph: 'ⓘ', ms: 2600 },
};

export function showToast(text, kind = 'info') {
  document.getElementById('__zcodepro_toast__')?.remove();
  clearTimeout(toastTimer);
  const v = TOAST_KINDS[kind === 'ok' ? 'success' : kind] || TOAST_KINDS.info;
  const chip = h('div', {
    class: `zcodepro-toast zcodepro-toast-${v.name}`,
    style: 'animation:zcodepro-fade-in .18s ease;',
  },
    h('span', { class: 'zcodepro-toast-glyph' }, v.glyph),
    h('span', { class: 'zcodepro-toast-text' }, text));
  const wrap = h('div', { id: '__zcodepro_toast__', class: 'pointer-events-none flex items-center justify-center' });
  // 设置弹窗可拖动、内部可滚动：按弹窗当前盒子定位（fixed），
  // 提示始终落在可见弹窗的正中间；不属于弹窗的提示落到窗体正中间
  const host = document.querySelector('[data-zcodepro-settings]');
  if (host) {
    const r = host.getBoundingClientRect();
    wrap.style.cssText = `position:fixed; left:${Math.round(r.left)}px; top:${Math.round(r.top)}px;`
      + ` width:${Math.round(r.width)}px; height:${Math.round(r.height)}px; z-index:100;`;
  } else {
    wrap.style.cssText = 'position:fixed; inset:0; z-index:100;';
  }
  wrap.append(chip);
  document.body.append(wrap);
  toastTimer = setTimeout(() => wrap.remove(), v.ms);
}

// 角落提示卡片：固定贴在窗体角落（目前各功能都用右下角），用于“需要用户留意但不打断
// 操作”的提示（居中 toast 会盖住正文，且 2.6 秒自动消失，操作类提示来不及处理）。
// 所有角落卡片都从 showCornerCard 弹，调用方只管给内容，下面三件事在这里统一做：
//   - 同一位置同一时间只放一张：位置被占时新卡片排队，前面的关掉后按先后顺序弹出
//   - 不动别的功能的卡片：每张卡片只能由拿到它句柄的调用方关掉
//   - 右下角的卡片避让聊天输入框（见下方 keepCardClearOfComposer）
// 视觉：12px 圆角、主题变量边框与底色、24px 阴影；主题变量缺失时回退字面量，
// 跟亮/暗主题都能对上。
//
// 底色不能用 --color-surface：该 token 在应用里是 ~3% 不透明度的着色层
// （#0d0d0d08），拿来做卡片底会整卡透明（见下方 AlertDialog 注释）。这里用
// --color-popover（实体底色），缺失时回退深色字面量。
//
// showCornerCard({ position, title, desc, descRich, kind, actions, closable, key, onShow }) 返回卡片句柄：
//   position  'br'（右下角，默认）| 'bl' 左下 | 'tl' 左上 | 'tr' 右上
//   kind      success | warning | error | info：标题前画对应图标；其他值不画
//   closable  右上角画不画 ×，默认 true。按钮里已经有“知道了”这类关闭按钮时传 false
//   desc      说明文字（纯文本）
//   descRich  说明要加粗某几段时用它：形如 [{ text, bold }]，按顺序拼成一句。
//             传了 descRich 就忽略 desc（两者都留一份是为了 setDesc 还能改回纯文本）
//   actions   [{ label, primary, onClick(card, btn) }]，点击后不自动关闭，由调用方调
//             card.close()。btn 是被点的那个按钮，card.setDesc(text) 改说明文字
//   key       可选。排队期间同 key 再调，替换排队的那张，不会排出两张
//   onShow    可选。卡片真正显示出来时调一次（排队后弹出也算）。“已提示过”这类
//             记录写在里面，被占排队期间就不算提示过
//   onClose   可选。卡片真正显示过、又被关掉时调一次（右上角 ×、按钮里调 close 都算）。
//             排队中被取消不算：那张卡用户没见过。清理“已处理过”的队列条目写在这里，
//             否则调用方每轮扫描会把同一件事重新弹一遍
// 句柄：card.isOpen（正在显示）、card.queued（排队中）、card.close()、card.setDesc(text)。
const cornerQueue = []; // 位置被占时等待的卡片，先来先弹
const cornerQueueWatch = { timer: null };

// 位置表：bl=左下、br=右下、tl=左上、tr=右上
const CORNER_POS = {
  bl: 'left:16px;bottom:16px;',
  br: 'right:16px;bottom:16px;',
  tl: 'left:16px;top:16px;',
  tr: 'right:16px;top:16px;',
};

// 这个位置上有没有卡片。只认页面上的 data-zcodepro-corner 标记：卡片可能被界面
// 整体重建从 DOM 里带走，模块里存着的引用会失效，查 DOM 才准
function cornerBusy(position) {
  return !!document.querySelector(`[data-zcodepro-corner="${position}"]`);
}

export function showCornerCard(spec = {}) {
  // 位置只认位置表里的四个值：写错的位置按右下角处理，不然占位判断对不上，会叠卡
  const card = {
    spec: { ...spec, position: CORNER_POS[spec.position] ? spec.position : 'br' },
    el: null, // 卡片元素；排队中还没画出来
    descEl: null,
    queued: false,
    get isOpen() { return !!this.el && this.el.isConnected; },
    close() { closeCard(this); },
    // 改说明：默认写回纯文本，同时清掉 descRich，否则渲染时分段内容会盖过新文本
    setDesc(text) { this.spec.desc = text; this.spec.descRich = null; renderCornerDesc(this); },
  };
  if (cornerBusy(card.spec.position)) {
    // 同 key 的卡片已经在排队：换成这张新的，它在队列里的位置不变
    const i = card.spec.key ? cornerQueue.findIndex((c) => c.spec.key === card.spec.key) : -1;
    if (i >= 0) { cornerQueue[i].queued = false; cornerQueue[i] = card; }
    else cornerQueue.push(card);
    card.queued = true;
    // 有卡片在排队时每秒看一次位置空了没有（见 drainCornerQueue）
    if (!cornerQueueWatch.timer) cornerQueueWatch.timer = setInterval(drainCornerQueue, 1000);
  } else {
    mountCornerCard(card);
  }
  return card;
}

// 把卡片画出来放到页面上。卡片元素只在这里拼
function mountCornerCard(card) {
  const { position, title, desc, actions = [], kind = 'info', closable = true } = card.spec;
  const glyph = { success: '✓', warning: '！', error: '✕', info: 'ⓘ' }[kind] || '';
  const el = h('div', {
    class: 'zcodepro-corner-card',
    'data-zcodepro-corner': position,
    style: `position:fixed;${CORNER_POS[position]}z-index:2147483000;max-width:360px;padding:12px;`
      + `border-radius:12px;border:1px solid var(--color-border, #3f3f46);`
      + `background:var(--color-popover, #1f1f23);color:var(--color-foreground, #eee);`
      + `font-size:13px;line-height:1.5;box-shadow:0 4px 24px rgba(0,0,0,.4);animation:zcodepro-fade-in .18s ease;`,
  });
  const head = h('div', { style: 'display:flex;align-items:flex-start;gap:6px;font-weight:600;margin-bottom:4px;' });
  if (glyph) head.append(h('span', { style: 'flex:none;' }, glyph));
  // 标题里也可能有没有空格的长串（文件名、工具名），允许在任意处折行，不然会画出卡片外面
  head.append(h('span', { style: 'flex:1;min-width:0;overflow-wrap:anywhere;' }, String(title ?? '')));
  if (closable) {
    head.append(h('button', {
      type: 'button',
      'aria-label': '关闭',
      style: 'flex:none;cursor:pointer;border:none;background:transparent;color:inherit;opacity:.6;font-size:14px;line-height:1;padding:0 2px;',
      onclick: () => card.close(),
    }, '×'));
  }
  el.append(head);
  // 说明元素一直都在，没文字时隐藏：setDesc 只改它的文字，不用管插在哪个位置。
  // pre-wrap 只在空格处换行，文件路径这种没有空格的长串会画出卡片外面，所以再加 anywhere
  card.descEl = h('div', { style: 'opacity:.85;white-space:pre-wrap;overflow-wrap:anywhere;' });
  el.append(card.descEl);
  renderCornerDesc(card);
  const usable = actions.filter((a) => a && typeof a.onClick === 'function');
  if (usable.length) {
    const row = h('div', { style: 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;' });
    for (const a of usable) {
      const btn = h('button', {
        type: 'button',
        style: a.primary
          ? 'cursor:pointer;border:none;border-radius:8px;padding:5px 12px;background:var(--color-primary, #4a7cf7);color:var(--color-primary-foreground, #fff);font-size:12px;'
          : 'cursor:pointer;border-radius:8px;padding:5px 12px;background:transparent;border:1px solid var(--color-border, #666);color:inherit;font-size:12px;',
        onclick: () => a.onClick(card, btn),
      }, String(a.label ?? ''));
      row.append(btn);
    }
    el.append(row);
  }
  document.body.append(el);
  card.el = el;
  if (position === 'br') keepCardClearOfComposer(el);
  if (typeof card.spec.onShow === 'function') card.spec.onShow(card);
}

function renderCornerDesc(card) {
  if (!card.descEl) return; // 排队中还没画出来：文字留在 spec 里，弹出时再画
  const text = String(card.spec.desc ?? '');
  // descRich：说明里要加粗某几段时给的分段内容，形如 [{ text, bold }]，空串段跳过。
  // 加粗用 <strong>，不加粗的段仍是纯文本节点
  const parts = Array.isArray(card.spec.descRich) ? card.spec.descRich : null;
  if (parts) {
    card.descEl.textContent = '';
    let wrote = false;
    for (const p of parts) {
      const seg = String(p?.text ?? '');
      if (!seg) continue;
      wrote = true;
      // 700 而不是 600：卡片用的是等宽中文字体（文泉驿等宽微米黑），它没有 600 这一档，
      // 600 会被画成和 400 一样粗（实测同一段字 400/600 墨量都是 247，700 是 375）
      card.descEl.append(p.bold
        ? h('strong', { style: 'font-weight:700;color:var(--color-foreground, #eee);' }, seg)
        : document.createTextNode(seg));
    }
    card.descEl.style.display = wrote ? '' : 'none';
    return;
  }
  card.descEl.textContent = text;
  card.descEl.style.display = text ? '' : 'none';
}

// 关卡片：只能关自己这张。排队中的卡片直接取消排队；正在显示的移出页面。
// 关完立刻看一次队列，有等着弹的马上弹出来
function closeCard(card) {
  if (card.queued) {
    const i = cornerQueue.indexOf(card);
    if (i >= 0) cornerQueue.splice(i, 1);
    card.queued = false;
  } else {
    card.el?.remove();
  }
  drainCornerQueue();
  // 画出来过才算用户见过：排队中被取消的那张没显示过，不通知。
  // 只通知一次：close 可能被调用方调两次（按钮里清一遍、外层再关一遍）
  if (card.el && !card.closeNotified && typeof card.spec.onClose === 'function') {
    card.closeNotified = true;
    try { card.spec.onClose(card); } catch { /* 单个回调失败不影响关卡片 */ }
  }
}

// 排队弹出：位置空出来的卡片按先后顺序弹出。closeCard 关掉卡片后立刻调一次；
// 有卡片在排队时每秒也调一次——卡片可能被界面整体重建从 DOM 里带走，
// 没有 close 调用，只能靠重新查 DOM 发现位置空了
function drainCornerQueue() {
  for (let i = 0; i < cornerQueue.length;) {
    const next = cornerQueue[i];
    if (cornerBusy(next.spec.position)) { i += 1; continue; }
    cornerQueue.splice(i, 1);
    next.queued = false;
    mountCornerCard(next);
  }
  if (!cornerQueue.length && cornerQueueWatch.timer) {
    clearInterval(cornerQueueWatch.timer);
    cornerQueueWatch.timer = null;
  }
}

// 右下角卡片避让聊天输入框：右下角放得下（不压住输入框）就待在原位
//（right:16px/bottom:16px）；窗口拖窄到卡片会压住输入框时，整体抬到输入框
// 上沿上方 8px，拖宽后自动落回右下角。每秒按当前几何重算并监听 resize：
// 输入框是宿主界面渲染的，元素常被重建、高度随打字变化，定时重测比挂观察器稳。
// 只管右下角（br），其他角落的位置不动。
const BR_LIFT_GAP = 8;
const brCards = new Set();
const brWatch = { timer: null };

function composerBox() {
  // 视觉上的输入框圆角条（data-composer-layout）；找不到退回 composer 区域。
  // 输入框藏起来时盒子尺寸为 0，按没有输入框处理（卡片回右下角）
  const el = document.querySelector('[data-composer-layout]')
    || document.querySelector('[data-testid="v4-composer"]');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? r : null;
}

function boxesOverlap(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function repositionBrCards() {
  for (const card of brCards) {
    if (!card.isConnected) { brCards.delete(card); continue; }
    const r = card.getBoundingClientRect();
    // 卡片在右下角时的盒子：抬高只改 bottom，宽高和横边不变，按当前实测推算
    const atCorner = {
      left: r.left,
      right: r.right,
      top: window.innerHeight - 16 - r.height,
      bottom: window.innerHeight - 16,
    };
    const input = composerBox();
    if (input && boxesOverlap(atCorner, input)) {
      // 抬到输入框上沿上方 8px；窗口太矮放不下时贴住窗口顶 8px
      const bottom = Math.min(window.innerHeight - input.top + BR_LIFT_GAP, window.innerHeight - r.height - 8);
      card.style.bottom = `${Math.max(8, Math.round(bottom))}px`;
    } else if (card.style.bottom !== '16px') {
      card.style.bottom = '16px';
    }
  }
  if (!brCards.size && brWatch.timer) {
    clearInterval(brWatch.timer);
    brWatch.timer = null;
    window.removeEventListener('resize', repositionBrCards);
  }
}

function keepCardClearOfComposer(card) {
  brCards.add(card);
  repositionBrCards();
  if (!brWatch.timer) {
    brWatch.timer = setInterval(repositionBrCards, 1000);
    window.addEventListener('resize', repositionBrCards);
  }
}

// 确认小弹窗：贴在触发按钮下方、带尖角指向按钮（视觉与划词翻译面板同款）。
// confirmTip(anchorEl, { title, desc, confirmLabel, onConfirm })
//   返回 close 函数；确认/取消/点击外部/按 Esc 都会关掉。
// 一次只开一个：再调时先关上一个（连点不同按钮不会叠一堆卡片）
let tipEl = null;
export function confirmTip(anchorEl, { title, desc = '', confirmLabel, onConfirm, buttons } = {}) {
  closeConfirmTip();
  if (!anchorEl || !anchorEl.isConnected) return () => {};
  ensureStyle();
  const el = h('div', { class: 'zcodepro-confirm-tip', role: 'dialog' },
    h('div', { class: 'zcodepro-tip-arrow', 'aria-hidden': 'true' }));
  const body = h('div', { style: 'padding:10px 12px;min-width:200px;max-width:300px;' });
  if (title) body.append(h('div', { style: 'font-weight:600;margin-bottom:2px;' }, String(title)));
  // 说明文字与右下角卡片用同一套折行规则：没有空格的长串（文件路径这类）允许在任意处折行，不画出弹窗
  if (desc) body.append(h('div', { style: 'opacity:.85;white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:8px;' }, String(desc)));
  const row = h('div', { style: 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;' });
  const mkBtn = (label, primary, onClick) => h('button', {
    type: 'button',
    style: primary
      ? 'cursor:pointer;border:none;border-radius:8px;padding:4px 10px;background:var(--color-primary, #4a7cf7);color:var(--color-primary-foreground, #fff);font-size:12px;'
      : 'cursor:pointer;border-radius:8px;padding:4px 10px;background:transparent;border:1px solid var(--color-border, #666);color:inherit;font-size:12px;',
    onclick: () => { closeConfirmTip(); onClick && onClick(); },
  }, String(label));
  // buttons 传入时完全替代默认的「取消/确认」：双选择场景（比如还原到链地址还是直连）
  // 每个按钮点击后同样关掉弹窗，取消路径由调用方自己给一个按钮
  if (Array.isArray(buttons) && buttons.length) {
    for (const b of buttons) {
      if (b && typeof b.label === 'string') row.append(mkBtn(b.label, !!b.primary, b.onClick));
    }
  } else {
    row.append(mkBtn('取消', false, null), mkBtn(confirmLabel || '确认', true, onConfirm));
  }
  body.append(row);
  el.append(body);
  document.body.append(el);
  tipEl = el;
  // 落位：按钮下方，水平对准按钮中心并夹取到视口；尖角按实际左边距反算
  const r = anchorEl.getBoundingClientRect();
  const w = el.offsetWidth;
  let left = r.left + r.width / 2 - w / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(r.bottom + 8)}px`;
  el.style.setProperty('--tip-arrow-x', `${Math.round(Math.min(Math.max(r.left + r.width / 2 - left, 10), w - 10))}px`);
  // 点外部 / Esc 关闭（mousedown 而非 click：点确认/取消时这里先跑，别把刚开的弹窗当场关了）
  const onDown = (e) => { if (tipEl && !tipEl.contains(e.target)) closeConfirmTip(); };
  const onKey = (e) => { if (e.key === 'Escape') closeConfirmTip(); };
  // 设置弹窗自己也有 Esc 栈：按 Esc 时它的 handler 先跑（关掉整个设置弹窗），
  // 这里的 keydown 收不到——靠 settings-closed 事件兜住，弹窗关时 tip 不留孤儿
  // （translate-panel 用的是同一个事件）
  const onSettingsClosed = () => closeConfirmTip();
  setTimeout(() => {
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('zcodepro:settings-closed', onSettingsClosed);
  }, 0);
  tipEl.__cleanup = () => {
    document.removeEventListener('mousedown', onDown);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('zcodepro:settings-closed', onSettingsClosed);
  };
  return closeConfirmTip;
}

export function closeConfirmTip() {
  if (!tipEl) return;
  try { tipEl.__cleanup && tipEl.__cleanup(); } catch { /* ignore */ }
  tipEl.remove();
  tipEl = null;
}

// 复用应用自身 AlertDialog 的真实类名组合（逆向自 app.asar 渲染层源码）：
// 遮罩 fixed inset-0 z-50 bg-black/60 + 毛玻璃 + Linux 下 top-12（让出自绘标题栏），
// 内容卡 rounded-2xl bg-popover/98 ring-border shadow-2xl。
// 注意：绝不能用 bg-surface 做面板底色——该 token 在应用里是 ~3% 不透明度的着色层（#0d0d0d08），
// 会导致整卡透明。关键视觉另在 ensureStyle 里以自有样式表兜底（ID 选择器 + 主题变量 + 字面量回退），
// 应用 Tailwind 类随版本更新变动时遮罩/面板仍能正确绘制。
// 垂直方向 items-start + 卡片 margin-top：切 tab 内容高度变化时卡片顶边不动
// （此前 items-center 上下双向伸缩，顶部随内容高度跳动，顶部 tab 没法稳着点）
const overlayClass = 'fixed inset-0 isolate z-50 flex items-start justify-center bg-black/60 supports-backdrop-filter:backdrop-blur-xs duration-100 p-4 platform-linux-desktop:top-12';
const overlayClassBare = 'fixed inset-0 isolate z-50 flex items-start justify-center duration-100 p-4 platform-linux-desktop:top-12';
const contentClass = 'w-full sm:max-w-md rounded-2xl border-none bg-popover/98 p-5 text-ui-base/relaxed text-foreground ring-border shadow-2xl';

// overlay: 'dim'（默认，半透明遮罩）| 'none'（透明遮罩）——设置弹窗用 'none'，方便边调样式边看会话。
// dismissOnOutside: 点弹窗外部是否关闭（默认 true）。为 false 时遮罩不再拦截鼠标，
// 可以直接操作弹窗后面的会话（滚动/选中），弹窗只通过关闭按钮或 Esc 关闭。
// draggable: 允许按住标题栏拖动弹窗。posKey: 记住拖动位置（localStorage）。
// resizable: 允许拖四边与四角改变宽高。sizeKey: 记住宽高（localStorage，与位置分开存）。
// 弹窗栈：同时打开多层弹窗（如“切换文件夹”上叠二次确认）时，
// Esc 只关最上层，避免一次 Esc 把两层一起关掉
let dialogStack = [];

export function openDialog({ title, description, onMount, onClose, width = 'sm:max-w-md', overlay = 'dim', draggable = false, posKey = '', resizable = false, minWidth = 320, minHeight = 240, sizeKey = '', dismissOnOutside = true, bodyClass = '', closable = false }) {
  const L = t();
  const prevActive = document.activeElement;
  let cleanupDrag = null;
  const close = () => {
    // 先 blur 弹窗内焦点元素：输入框靠 change 提交，直接 remove 不触发 change，
    // Esc 关弹窗会把没失焦的输入悄悄丢掉
    const active = document.activeElement;
    if (active && overlayEl.contains(active)) { try { active.blur(); } catch { /* ignore */ } }
    overlayEl.remove();
    dialogStack = dialogStack.filter((e) => e !== overlayEl);
    document.removeEventListener('keydown', onKey);
    if (cleanupDrag) cleanupDrag();
    if (cleanupResize) cleanupResize();
    if (prevActive && prevActive.focus) { try { prevActive.focus(); } catch { /* ignore */ } }
    onClose && onClose();
  };
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    if (dialogStack[dialogStack.length - 1] === overlayEl) close();
  };
  const content = h('div', {
    role: 'dialog',
    'aria-modal': 'true',
    class: contentClass.replace('sm:max-w-md', width) + ' zcodepro-card',
    style: 'margin-top:12vh;max-height:calc(88vh - 3rem);',
  });
  const overlayEl = h('div', {
    'data-overlay': overlay,
    class: (overlay === 'none' ? overlayClassBare : overlayClass) + ' zcodepro-overlay',
    onMousedown: (e) => { if (dismissOnOutside && e.target === overlayEl) close(); },
  }, content);
  dialogStack.push(overlayEl);
  if (!dismissOnOutside) {
    overlayEl.style.pointerEvents = 'none';
    content.style.pointerEvents = 'auto';
  }

  const titleEl = h('h2', { class: 'text-lg font-semibold leading-none tracking-tight text-foreground' }, title);
  // closable：标题行右侧加 ✕（样式与设置弹窗的自绘关闭钮同款）；拖动把手仍是标题文字本身
  const titleRow = closable
    ? h('div', { class: 'flex items-start justify-between gap-2' },
        titleEl,
        h('button', {
          type: 'button',
          class: 'zcodepro-close',
          title: L.close,
          'aria-label': L.close,
          onMousedown: (e) => { e.stopPropagation(); },
          onClick: () => { close(); },
        }, '✕'))
    : titleEl;
  content.append(
    titleRow,
    // 注意不能把 null 直接传给 append：DOM 会把 null 渲染成字面量 "null" 文本
    ...(description ? [h('p', { class: 'mt-2 text-ui-sm/relaxed text-foreground-subtle' }, description)] : [])
  );
  // bodyClass 覆盖默认的 mt-4（标题与内容间距）：设置弹窗标题下还有状态行和
  // 标签栏，需要更紧凑时传更小的间距类
  const body = h('div', { class: 'zcodepro-dialog-body ' + (bodyClass || 'mt-4') });
  content.append(body);
  let restorePos = null;
  let cleanupResize = null;
  let ox = 0, oy = 0;
  let dragging = false;
  let resizing = false;
  const applyPos = () => {
    content.style.transform = (ox || oy) ? `translate(${ox}px, ${oy}px)` : '';
  };
  // 应用自绘标题栏高度：标题栏带 -webkit-app-region:drag，是合成层区域、
  // 在所有页面内容之上——卡片钻到它下面后拖动把手和关闭按钮就再也点不到。
  // 实测 3.16.2 起宿主样式表不再编译 platform-linux-desktop:top-12，遮罩
  // 让位旧机制失效，因此运行时实测标题栏（结果短缓存，视图切换后能跟上）
  let tbCache = { at: 0, h: 0 };
  const titleBarHeight = () => {
    if (Date.now() - tbCache.at < 2000) return tbCache.h;
    let h = 0;
    try {
      for (const el of document.querySelectorAll('[class*="app-region"], [style*="app-region"], header')) {
        const st = getComputedStyle(el);
        if ((st.webkitAppRegion || st.appRegion) !== 'drag') continue;
        const r = el.getBoundingClientRect();
        if (r.top <= 2 && r.height > 8 && r.height < 120) h = Math.max(h, r.bottom);
      }
    } catch { /* ignore */ }
    tbCache = { at: Date.now(), h };
    return h;
  };
  // 卡片未平移时的矩形（当前矩形扣除平移量）。平移边界按卡片实际边缘不出
  // 窗体算（旧算法按遮罩内居中对称取值：顶部能钻进标题栏、底部也够不到边）
  const baseRect = () => {
    const r = content.getBoundingClientRect();
    return { left: r.left - ox, top: r.top - oy, right: r.right - ox, bottom: r.bottom - oy };
  };
  // 单轴夹取：范围倒挂（卡片比可用空间还宽/高）时取中点，保证两边均可见
  const clampAxis = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, v)));
  const clampPos = (x, y) => {
    const M = 8; // 距窗体边缘的留白
    const b = baseRect();
    return [
      clampAxis(x, M - b.left, (window.innerWidth - M) - b.right),
      clampAxis(y, (titleBarHeight() + M) - b.top, (window.innerHeight - M) - b.bottom),
    ];
  };
  // 内容异步加载变高、窗口尺寸变化都会改变可拖范围，随时把当前位置收回边界内
  const reclamp = () => {
    if (dragging || resizing) return;
    [ox, oy] = clampPos(ox, oy);
    applyPos();
  };
  const savePos = () => {
    if (!posKey) return;
    try {
      const r = content.getBoundingClientRect();
      localStorage.setItem('zcodepro-dialog-pos:' + posKey, JSON.stringify({
        x: Math.round(ox), y: Math.round(oy),
        left: Math.round(r.left), top: Math.round(r.top),
      }));
    } catch { /* ignore */ }
  };
  if (draggable) {
    titleEl.style.cursor = 'move';
    titleEl.style.userSelect = 'none';
    let sx = 0, sy = 0;
    const onDown = (e) => {
      if (e.button !== 0) return;
      dragging = true;
      sx = e.clientX - ox; sy = e.clientY - oy;
      e.preventDefault();
    };
    const onMove = (e) => {
      if (!dragging) return;
      [ox, oy] = clampPos(e.clientX - sx, e.clientY - sy);
      applyPos();
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      savePos();
    };
    titleEl.addEventListener('mousedown', onDown);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    const posObserver = new ResizeObserver(reclamp);
    posObserver.observe(content);
    window.addEventListener('resize', reclamp);
    cleanupDrag = () => {
      titleEl.removeEventListener('mousedown', onDown);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      posObserver.disconnect();
      window.removeEventListener('resize', reclamp);
    };
    restorePos = () => {
      if (!posKey) return;
      try {
        const saved = JSON.parse(localStorage.getItem('zcodepro-dialog-pos:' + posKey) || 'null');
        if (!saved) return;
        if (Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
          // 保存过绝对位置：按当前尺寸算回相对居中位置的偏移
          const b = baseRect();
          [ox, oy] = clampPos(saved.left - b.left, saved.top - b.top);
        } else if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
          [ox, oy] = clampPos(saved.x, saved.y);
        }
        applyPos();
      } catch { /* ignore */ }
    };
  }
  // 缩放：四边与四角各一条透明热区，拖动改宽高，松开写 localStorage。
  // 与起始尺寸一起记下，下次打开在恢复位置之前先应用尺寸。
  // 位置用 transform 偏移保存：拖左边/上边时同步调整偏移，视觉上那一条边跟着鼠标走。
  if (resizable) {
    const MIN_W = minWidth;
    const MIN_H = minHeight;
    let activeResizeCleanup = null;
    const edges = [
      ['n', 'top:0;left:8px;right:8px;height:5px;cursor:ns-resize'],
      ['s', 'bottom:0;left:8px;right:8px;height:5px;cursor:ns-resize'],
      ['w', 'left:0;top:8px;bottom:8px;width:5px;cursor:ew-resize'],
      ['e', 'right:0;top:8px;bottom:8px;width:5px;cursor:ew-resize'],
      ['nw', 'left:0;top:0;width:12px;height:12px;cursor:nwse-resize'],
      ['ne', 'right:0;top:0;width:12px;height:12px;cursor:nesw-resize'],
      ['sw', 'left:0;bottom:0;width:12px;height:12px;cursor:nesw-resize'],
      ['se', 'right:0;bottom:0;width:12px;height:12px;cursor:nwse-resize'],
    ];
    const edgeEls = edges.map(([dir, css]) => {
      const el = h('div', { class: 'zcodepro-dialog-edge', 'data-dir': dir, 'aria-hidden': 'true', style: css });
      el.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        resizing = true;
        const r = content.getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const startW = r.width;
        const startH = r.height;
        const startLeft = r.left;
        const startTop = r.top;
        const startRight = r.right;
        const startBottom = r.bottom;
        const startOx = ox;
        const startOy = oy;
        const hasN = dir.includes('n');
        const hasS = dir.includes('s');
        const hasW = dir.includes('w');
        const hasE = dir.includes('e');
        const topLimit = titleBarHeight() + 8;
        let w = startW;
        let h = startH;
        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          let newW = startW;
          let newH = startH;
          let newLeft = startLeft;
          let newTop = startTop;
          if (hasE) newW = Math.max(MIN_W, Math.min(startW + dx, window.innerWidth - startLeft - 8));
          if (hasW) {
            newLeft = Math.max(8, Math.min(startLeft + dx, startRight - MIN_W));
            newW = startRight - newLeft;
          }
          if (hasS) newH = Math.max(MIN_H, Math.min(startH + dy, window.innerHeight - startTop - 8));
          if (hasN) {
            newTop = Math.max(topLimit, Math.min(startTop + dy, startBottom - MIN_H));
            newH = startBottom - newTop;
          }
          // 宽度变化时居中基准左右各移一半，用偏移把目标边钉在原处
          if (hasE) ox = startOx + (newW - startW) / 2;
          if (hasW) ox = startOx + (newLeft - startLeft) - (startW - newW) / 2;
          // 高度变化时顶部基准不动（align-items: flex-start），只有拖上边才移动偏移
          if (hasN) oy = startOy + (newTop - startTop);
          if (hasS) oy = startOy;
          w = newW;
          h = newH;
          content.style.width = w + 'px';
          content.style.maxWidth = 'none';
          content.style.height = h + 'px';
          content.style.maxHeight = 'none';
          applyPos();
        };
        const onUp = () => {
          resizing = false;
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          activeResizeCleanup = null;
          if (sizeKey) {
            try { localStorage.setItem('zcodepro-dialog-size:' + sizeKey, JSON.stringify({ w: Math.round(w), h: Math.round(h) })); } catch { /* ignore */ }
          }
          savePos();
        };
        activeResizeCleanup = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
      return el;
    });
    content.style.position = 'relative';
    content.append(...edgeEls);
    // 恢复上次宽高；旧数据只有宽度时高度仍按内容/调用方决定
    if (sizeKey) {
      try {
        const saved = JSON.parse(localStorage.getItem('zcodepro-dialog-size:' + sizeKey) || 'null');
        if (saved && Number.isFinite(saved.w)) {
          content.style.width = Math.max(MIN_W, Math.min(saved.w, window.innerWidth - 16)) + 'px';
          content.style.maxWidth = 'none';
        }
        if (saved && Number.isFinite(saved.h)) {
          content.style.height = Math.max(MIN_H, Math.min(saved.h, window.innerHeight - 16)) + 'px';
          content.style.maxHeight = 'none';
        }
      } catch { /* ignore */ }
    }
    cleanupResize = () => {
      if (activeResizeCleanup) activeResizeCleanup();
    };
  }
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlayEl);
  // 恢复位置要在挂载后测尺寸（未挂载时 offsetWidth 为 0，边界算不出来）
  if (restorePos) restorePos();
  try {
    onMount && onMount({ body, close, content });
  } catch (err) {
    console.error('[zcodepro] dialog onMount 失败:', err);
  }
  return { close };
}

export function dialogFooter(...buttons) {
  return h('div', { class: 'mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end' }, buttons);
}

export function btnSecondary(text, onClick, extra = '') {
  return h('button', {
    type: 'button',
    class: 'inline-flex h-9 items-center justify-center whitespace-nowrap rounded-lg border border-border bg-surface px-4 text-ui-sm font-medium text-foreground transition-colors hover:bg-surface-hover disabled:pointer-events-none disabled:opacity-50 ' + extra,
    onClick,
  }, text);
}

export function btnPrimary(text, onClick, extra = '') {
  return h('button', {
    type: 'button',
    class: 'inline-flex h-9 items-center justify-center whitespace-nowrap rounded-lg bg-primary px-4 text-ui-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50 ' + extra,
    onClick,
  }, text);
}

// 紧凑小按钮（面板内与文本同行的操作按钮）：高度对齐 .zcodepro-tab（24px）。
// 不能走 btnSecondary + 'h-7' 追加类——基类的 h-9 与 h-7 同属性冲突，
// Tailwind 按样式表顺序决胜，h-7 永远盖不过 h-9，按钮会一直是 36px。
// variant='primary' 用于需要强调的小按钮（如“保存”）。
export function btnSmall(text, onClick, extra = '', variant = '') {
  return h('button', {
    type: 'button',
    class: 'zcodepro-btn-sm ' + extra,
    'data-variant': variant || undefined,
    onClick,
  }, text);
}

export function textInput({ value = '', placeholder = '', onInput, onEnter, autofocus = true } = {}) {
  const input = h('input', {
    type: 'text',
    value,
    placeholder,
    class: 'h-9 w-full rounded-lg border border-border bg-input px-3 text-ui-sm text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40',
  });
  if (onInput) input.addEventListener('input', onInput);
  if (onEnter) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') onEnter(); });
  if (autofocus) {
    const tryFocus = () => {
      if (!input.isConnected) return;
      input.focus();
      if (document.activeElement === input) input.select();
    };
    tryFocus();
    // 原生弹层（Radix 菜单等）关闭时会把焦点还给触发元素，可能晚于首次聚焦；
    // 分段检查：只要焦点落到弹窗外就收回输入框，用户点到弹窗内其他控件则不打扰。
    for (const ms of [120, 300, 600]) {
      setTimeout(() => {
        if (!input.isConnected) return;
        const dialog = input.closest('[role="dialog"]');
        if (dialog && !dialog.contains(document.activeElement)) tryFocus();
      }, ms);
    }
  }
  return input;
}

// 数字输入框（样式调整用，交互对齐 gemini-pro 的滚轮数字框）：
// 滚轮向上增大/向下减小（步进 step）、回车/失焦提交手输值、非法或越界回退到上次有效值。
// onCommit 只在值确定变化时回调；显示层始终是纯数字，单位由调用方放在框外标签。
export function numberField({ value = null, fallback = 0, min = 0, max = 48, step = 1, onCommit }) {
  let current = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const input = h('input', {
    type: 'text',
    inputmode: 'decimal',
    value: String(current),
    class: 'h-8 w-16 rounded-lg border border-border bg-input px-2 text-right text-ui-sm tabular-nums text-foreground outline-none transition-shadow focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40',
  });
  const clamp = (v) => Math.min(max, Math.max(min, v));
  // 按步长对齐后再清洗浮点误差（0.05 步长下 24*0.05 会得到 1.2000000000000002）
  const quantize = (v) => step >= 1 ? Math.round(v) : Math.round(Math.round(v / step) * step * 1e4) / 1e4;
  const display = (v) => { input.value = String(v); };
  const commit = (v) => {
    const next = clamp(v);
    if (next === current) { display(next); return; }
    current = next;
    display(next);
    onCommit && onCommit(next);
  };
  // 滚轮调值（需 preventDefault，阻止页面滚动）；有小数步进时按 step 对齐
  input.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dir = (e.deltaY || 0) < 0 ? 1 : -1;
    commit(quantize(current + dir * step));
  }, { passive: false });
  // 手输：回车/失焦提交；非法或空回退。整数步进项保留手输小数（如 3.5px），
  // 仅小数步进项按步长对齐
  const submitTyped = () => {
    const parsed = parseFloat(String(input.value).trim());
    if (!Number.isFinite(parsed)) { display(current); return; }
    commit(step >= 1 ? parsed : quantize(parsed));
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitTyped(); } });
  input.addEventListener('blur', submitTyped);
  return {
    el: input,
    set(v) { current = clamp(v); display(current); },
    reset() { current = fallback; display(current); },
    get() { return current; },
  };
}

// 数值+单位同框的输入框（内容宽度等需要 px/% 切换的设置项，交互对齐 gemini-pro）：
// 框内显示如“900px”“85%”；滚轮按单位各自步进（px 大步、% 小步）；
// 手输可带单位（缺省沿用当前单位），非法或越界回退。onCommit 回调 { value, unit }。
export function unitField({ value = null, fallback = { value: 100, unit: '%' }, step = { px: 10, '%': 1 }, onCommit }) {
  const RANGES = { px: [320, 3840], '%': [20, 100] };
  const norm = (v) => {
    if (!v || !RANGES[v.unit]) return null;
    const [min, max] = RANGES[v.unit];
    const n = v.unit === 'px' ? Math.round(v.value) : Math.round(v.value * 10) / 10;
    return Number.isFinite(n) ? { value: Math.min(max, Math.max(min, n)), unit: v.unit } : null;
  };
  let current = norm(value) || norm(fallback) || { value: 100, unit: '%' };
  const input = h('input', {
    type: 'text',
    inputmode: 'decimal',
    value: `${current.value}${current.unit}`,
    class: 'h-8 w-20 rounded-lg border border-border bg-input px-2 text-right text-ui-sm tabular-nums text-foreground outline-none transition-shadow focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40',
  });
  const display = () => { input.value = `${current.value}${current.unit}`; };
  const commit = (v) => {
    const next = norm(v);
    if (!next || (next.value === current.value && next.unit === current.unit)) { display(); return; }
    current = next;
    display();
    onCommit && onCommit({ ...current });
  };
  input.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dir = (e.deltaY || 0) < 0 ? 1 : -1;
    commit({ value: current.value + dir * (step[current.unit] || 1), unit: current.unit });
  }, { passive: false });
  const parseTyped = (s) => {
    const m = String(s).trim().match(/^(\d+(?:\.\d+)?)\s*(px|%)?$/i);
    if (!m) return null;
    return { value: parseFloat(m[1]), unit: (m[2] || current.unit).toLowerCase() === 'px' ? 'px' : '%' };
  };
  const submitTyped = () => {
    const parsed = parseTyped(input.value);
    if (!parsed) { display(); return; }
    commit(parsed);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitTyped(); } });
  input.addEventListener('blur', submitTyped);
  return {
    el: input,
    reset() { current = norm(fallback) || current; display(); },
    get() { return { ...current } },
  };
}

// 设置项行：名称 + 描述 + 开关；extra 可携带一个行内控件（如数值输入），
// 排在开关左侧，其上的点击/滚轮不触发行开关
// 开关样式完全由 ensureStyle 中的自有规则驱动（几何/配色固定写入，
// 颜色取主题变量），不依赖应用的 Tailwind 工具类——v4 只为应用源码
// 实际用过的类生成 CSS，注入标记里"长得像"的类名不保证有样式。
// desc 留空时只渲染名称行、内边距也收紧（紧凑变体，Vision/rtk 面板用，那里顶部已有简介）。
export function settingRow(name, desc, checked, onToggle, extra) {
  const knob = h('span', { class: 'zcodepro-switch-knob' });
  const track = h('span', {
    class: 'zcodepro-switch',
    'data-zcodepro-switch': '',
    'data-state': checked ? 'on' : 'off',
  }, knob);
  const extraEl = extra
    ? h('div', {
      class: 'flex shrink-0 items-center',
      onClick: (e) => { e.stopPropagation(); },
      onMousedown: (e) => { e.stopPropagation(); },
      onWheel: (e) => { e.stopPropagation(); },
    }, extra)
    : null;
  // items-center：简介换行成多行时，开关与整个“标题+简介”块垂直居中
  //（顶对齐会把开关吊在第一行的高度上）
  const row = h('div', {
    class: `flex cursor-pointer items-center gap-2 rounded-lg ${desc ? 'p-2' : 'p-1.5'} transition-colors hover:bg-surface-hover`,
    onClick: () => { onToggle(); },
  },
    h('div', { class: 'min-w-0 flex-1' },
      h('div', { class: 'text-ui-sm font-medium text-foreground' }, name),
      h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc', 'data-zcodepro-row-desc': '', title: desc ?? '' }, desc ?? '')),
    ...(extraEl ? [extraEl] : []),
    h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': String(checked),
      class: 'relative inline-flex shrink-0 cursor-pointer items-center',
    }, track));
  return row;
}

// 把一段 <style> 注入页面（弹窗关键视觉兜底 + toast 动画 keyframes）
export function ensureStyle() {
  if (document.getElementById('__zcodepro_style__')) return;
  const root = document.head || document.documentElement;
  if (!root) return;
  root.append(h('style', { id: '__zcodepro_style__' }, `
    @keyframes zcodepro-fade-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
    /* 会话 ID 显示为任务名链接（session-link.js）：观感贴近正文链接，主题变量缺失时回退字面量 */
    .zcodepro-sess-link {
      color: var(--color-link, var(--color-primary, #4a9eff));
      cursor: pointer; text-decoration: underline; text-underline-offset: 2px;
    }
    .zcodepro-sess-link:hover { opacity: .8; }
    /* 提示条四态（成功/警告/失败/信息）：配色用主题变量加字面量兜底，
       不依赖宿主 Tailwind 生成配色工具类 */
    .zcodepro-toast {
      display: flex; align-items: flex-start; gap: .5rem;
      max-width: 28rem; padding: .75rem 1rem;
      border-radius: .5rem; border: 1px solid var(--color-border, #555);
      background: var(--color-menu, #1f1f1f); color: var(--color-foreground, #eee);
      font-size: .875rem; box-shadow: 0 10px 15px -3px rgb(0 0 0 / .3);
    }
    .zcodepro-toast .zcodepro-toast-glyph { font-weight: 600; }
    /* 文本换行显示（原来单行截断出省略号，长报错看不全）：保留消息里的换行，
       超长无空格串（路径/命令行）在任意位置折行 */
    .zcodepro-toast .zcodepro-toast-text { white-space: pre-wrap; overflow-wrap: anywhere; }
    /* 动态状态/报错文本的通用换行样式：不截断，长串任意位置折行 */
    .zcodepro-wrap-text { white-space: pre-wrap; overflow-wrap: anywhere; }
    .zcodepro-toast-success { border-color: #22c55e; }
    .zcodepro-toast-success .zcodepro-toast-glyph { color: #22c55e; }
    .zcodepro-toast-warning { border-color: #f59e0b; }
    .zcodepro-toast-warning .zcodepro-toast-glyph { color: #f59e0b; }
    .zcodepro-toast-error { border-color: var(--color-destructive, #ef4444); }
    .zcodepro-toast-error .zcodepro-toast-glyph { color: var(--color-destructive, #ef4444); }
    .zcodepro-toast-info .zcodepro-toast-glyph { color: var(--color-foreground-subtle, #999); }
    /* 弹窗遮罩/面板兜底：不依赖应用 Tailwind 类是否仍存在；主题色走 --color-* 变量，缺失时回退字面量 */
    .zcodepro-overlay { background-color: rgba(0, 0, 0, 0.6); }
    /* 弹窗缩放热区：四边四角透明细条，没有可见图标 */
    .zcodepro-dialog-edge { position: absolute; touch-action: none; z-index: 5; }
    .zcodepro-overlay[data-overlay="none"] { background-color: transparent; }
    .zcodepro-card {
      background-color: var(--color-popover, #fff);
      border-radius: 16px;
      outline: none;
      box-shadow: 0 0 0 1px var(--color-border, rgba(0, 0, 0, 0.1)), 0 25px 50px -12px rgba(0, 0, 0, 0.25);
      /* 限高 + 纵向布局：内容比窗口高时（如视觉代理多卡片）不再溢出窗口，
         由正文区内部滚动；标题与关闭按钮固定可见。max-height 用百分比跟随
         遮罩实际高度（Linux 下顶部让出自绘标题栏），不用 vh 手算 */
      display: flex;
      flex-direction: column;
      max-height: 100%;
    }
    /* 标题/描述不参与压缩，正文区独占收缩（flex 布局下的保险写法） */
    .zcodepro-card > * { flex-shrink: 0; }
    .zcodepro-dialog-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      /* 滚到底不再把滚动传给弹窗后面的页面 */
      overscroll-behavior: contain;
    }
    /* 双列网格（功能页）里的行描述最多两行省略：长描述撑出的参差行高是
       网格观感差的根源；单列场景（其他面板）不受影响 */
    .grid.grid-cols-2 > div > div > .zcodepro-row-desc {
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    /* 开关（设置弹窗）：几何固定写入，颜色随主题变量 */
    [data-zcodepro-switch] {
      position: relative;
      display: inline-flex;
      align-items: center;
      width: 32px;
      height: 18px;
      border-radius: 9999px;
      padding: 1px;
      transition: background-color 0.15s ease;
      background-color: color-mix(in oklab, var(--color-primary, #000) 30%, transparent);
    }
    [data-zcodepro-switch][data-state="on"] { background-color: var(--color-primary, #000); }
    .zcodepro-switch-knob {
      display: block;
      width: 16px;
      height: 16px;
      border-radius: 9999px;
      background-color: var(--color-primary-foreground, #fff);
      transition: transform 0.15s ease;
    }
    [data-zcodepro-switch][data-state="on"] .zcodepro-switch-knob { transform: translateX(14px); }
    /* 标签页切换（设置弹窗）：胶囊容器 + 激活高亮，视觉参考侧栏“分组/项目”切换；
       与开关同理，几何/配色写入自有规则并取主题变量，不依赖应用 Tailwind 类 */
    .zcodepro-tablist {
      display: inline-flex;
      align-items: center;
      height: 28px;
      padding: 2px;
      border-radius: 9999px;
      background-color: color-mix(in oklab, var(--color-foreground, #888) 8%, transparent);
    }
    /* 一级 tab 栏可横向滚动：tab 多、弹窗窄时不被裁掉。
       滚动条默认隐藏（保持胶囊外观），但内容溢出时鼠标滚轮可横向滚、
       按住 tab 可拖动滚动（见 settings-dialog.js 的 bindTabDragScroll）。
       边缘渐隐只在“确实还有内容被挡住”时由 JS 加 data-overflow 才出现，
       全部能显示时不加任何遮罩 */
    .zcodepro-tablist.zcodepro-tablist-scroll {
      max-width: 100%;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: none;          /* Firefox */
      -ms-overflow-style: none;       /* 旧 Edge */
      cursor: grab;
      user-select: none;              /* 拖动时不要选中 tab 文字 */
    }
    .zcodepro-tablist.zcodepro-tablist-scroll[data-dragging="1"] { cursor: grabbing; }
    .zcodepro-tablist.zcodepro-tablist-scroll::-webkit-scrollbar { display: none; }
    .zcodepro-tablist.zcodepro-tablist-scroll > * { flex-shrink: 0; }
    /* 内容溢出时两端渐隐；滚到某一端时该端不再渐隐（该侧已无内容） */
    .zcodepro-tablist.zcodepro-tablist-scroll[data-overflow="1"] {
      -webkit-mask-image: linear-gradient(to right, transparent 0, #000 14px, #000 calc(100% - 14px), transparent 100%);
      mask-image: linear-gradient(to right, transparent 0, #000 14px, #000 calc(100% - 14px), transparent 100%);
    }
    .zcodepro-tablist.zcodepro-tablist-scroll[data-overflow="start"] {
      -webkit-mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 14px), transparent 100%);
      mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 14px), transparent 100%);
    }
    .zcodepro-tablist.zcodepro-tablist-scroll[data-overflow="end"] {
      -webkit-mask-image: linear-gradient(to right, transparent 0, #000 14px, #000 100%);
      mask-image: linear-gradient(to right, transparent 0, #000 14px, #000 100%);
    }
    .zcodepro-tab {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 24px;
      padding: 0 8px;
      border: none;
      border-radius: 9999px;
      background: transparent;
      cursor: pointer;
      font-size: 12px;
      line-height: 1;
      white-space: nowrap;
      color: var(--color-muted-foreground, #888);
      transition: color 0.15s ease, background-color 0.15s ease;
    }
    .zcodepro-tab[data-state="active"] {
      background-color: var(--color-background, #fff);
      color: var(--color-foreground, #111);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
    }
    /* 设置弹窗：左侧导航与正文并排；默认宽度 56rem，高度按运行时页内容高度固定 */
    .zcodepro-settings-card { width: 100%; max-width: 56rem; }
    .zcodepro-settings-layout {
      display: flex;
      flex: 1 1 auto;
      min-height: 0;
      gap: 12px;
      margin-top: 10px;
    }
    .zcodepro-settings-layout > .zcodepro-dialog-body {
      flex: 1 1 0;
      min-width: 0;
    }
    /* 设置弹窗的滚动条：不滚动时透明隐藏，滚动时短暂显示滑块。
       皮肤给滑块颜色加了 !important，这里的选择器要比它更具体并带 !important 才能盖过 */
    .zcodepro-settings-layout > .zcodepro-dialog-body::-webkit-scrollbar,
    .zcodepro-settings-nav::-webkit-scrollbar { width: 8px; height: 8px; }
    .zcodepro-settings-layout > .zcodepro-dialog-body::-webkit-scrollbar-track,
    .zcodepro-settings-nav::-webkit-scrollbar-track { background: transparent; }
    html body .zcodepro-settings-card .zcodepro-settings-layout > .zcodepro-dialog-body::-webkit-scrollbar-thumb,
    html body .zcodepro-settings-card .zcodepro-settings-layout > .zcodepro-settings-nav::-webkit-scrollbar-thumb {
      border-radius: 9999px;
      background-color: transparent !important;
    }
    html body .zcodepro-settings-card .zcodepro-settings-layout > .zcodepro-dialog-body.zcodepro-scrolling::-webkit-scrollbar-thumb,
    html body .zcodepro-settings-card .zcodepro-settings-layout > .zcodepro-settings-nav.zcodepro-scrolling::-webkit-scrollbar-thumb {
      background-color: color-mix(in oklab, var(--color-foreground, #888) 28%, transparent) !important;
    }
    .zcodepro-settings-nav {
      /* 宽度贴合当前语言的最长条目：中文较窄，换成更长的译文时自动增宽 */
      flex: 0 0 auto;
      width: max-content;
      min-width: 6rem;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding-right: 8px;
      border-right: 1px solid color-mix(in oklab, var(--color-foreground, #888) 10%, transparent);
    }
    .zcodepro-settings-nav-item,
    .zcodepro-settings-nav-group {
      display: flex;
      align-items: center;
      width: 100%;
      min-height: 26px;
      padding: 0 8px;
      border: none;
      border-radius: 8px;
      background: transparent;
      cursor: pointer;
      text-align: left;
      font-size: 12px;
      line-height: 1.2;
      white-space: nowrap;
      color: var(--color-muted-foreground, #888);
      transition: color 0.15s ease, background-color 0.15s ease;
    }
    .zcodepro-settings-nav-group { font-weight: 600; }
    .zcodepro-settings-nav-sub { padding-left: 18px; }
    /* 一级分组之间留一点间距，子项紧跟所属一级项 */
    .zcodepro-settings-nav > .zcodepro-settings-nav-group:not(:first-child),
    .zcodepro-settings-nav > .zcodepro-settings-nav-item:not(.zcodepro-settings-nav-sub):not(:first-child) {
      margin-top: 6px;
    }
    .zcodepro-settings-nav-item:not([data-state="active"]):hover,
    .zcodepro-settings-nav-group:not([data-state="active"]):hover {
      background-color: color-mix(in oklab, var(--color-foreground, #888) 6%, transparent);
      color: var(--color-foreground, #111);
    }
    .zcodepro-settings-nav-group[data-state="active"] { color: var(--color-foreground, #111); }
    .zcodepro-settings-nav-item[data-state="active"] {
      background-color: var(--color-background, #fff);
      color: var(--color-foreground, #111);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
    }
    /* 侧边栏导航没有顶部标签栏，各页最上方不再保留以前标签栏下方的间距 */
    .zcodepro-settings-layout [role="tabpanel"] { margin-top: 0; }
    .zcodepro-settings-layout [role="tabpanel"] > :first-child { margin-top: 0; }
    /* 主题（样式 → 主题）：皮肤卡片（色块预览 + 名称）与背景缩略图 */
    .zcodepro-skin-card {
      display: flex; flex-direction: column; gap: 6px;
      padding: 8px; border: 1px solid var(--color-card-border, #8883);
      border-radius: 10px; background: transparent; cursor: pointer; text-align: left;
      transition: border-color 0.15s ease, background-color 0.15s ease;
    }
    .zcodepro-skin-card:hover { background-color: color-mix(in oklab, var(--color-foreground, #888) 6%, transparent); }
    .zcodepro-skin-card[data-state="active"] { border-color: var(--color-primary, #333); }
    .zcodepro-skin-swatches { display: flex; height: 18px; border-radius: 5px; overflow: hidden; }
    .zcodepro-skin-swatches > span { flex: 1; }
    .zcodepro-bg-card {
      position: relative; width: 100%; aspect-ratio: 16 / 9;
      border-radius: 8px; border: 2px solid transparent; padding: 0;
      background-size: cover; background-position: center; cursor: pointer; overflow: hidden;
    }
    .zcodepro-bg-card:hover { filter: brightness(1.15); }
    .zcodepro-bg-card[data-state="active"] { border-color: var(--color-primary, #333); }
    .zcodepro-bg-card img, .zcodepro-bg-card video { width: 100%; height: 100%; object-fit: cover; display: block; }
    .zcodepro-bg-del {
      position: absolute; top: 4px; right: 4px; width: 20px; height: 20px;
      border-radius: 6px; border: none; cursor: pointer; font-size: 11px; line-height: 1;
      color: #fff; background: rgba(0, 0, 0, 0.55);
      display: flex; align-items: center; justify-content: center;
    }
    .zcodepro-bg-del:hover { background: rgba(220, 38, 38, 0.85); }
    /* 紧凑小按钮：几何/配色写入自有规则并取主题变量（高度=24px，与标签页一致） */
    .zcodepro-btn-sm {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 24px;
      padding: 0 10px;
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.12));
      border-radius: 8px;
      background-color: transparent;
      cursor: pointer;
      font-size: 12px;
      line-height: 1;
      white-space: nowrap;
      color: var(--color-foreground, #111);
      transition: background-color 0.12s ease;
    }
    .zcodepro-btn-sm:hover:not(:disabled) {
      background-color: color-mix(in oklab, var(--color-foreground, #888) 8%, transparent);
    }
    .zcodepro-btn-sm:disabled {
      opacity: 0.5;
      pointer-events: none;
    }
    .zcodepro-btn-sm[data-variant="primary"] {
      border-color: transparent;
      background-color: var(--color-primary, #111);
      color: var(--color-primary-foreground, #fff);
    }
    .zcodepro-btn-sm[data-variant="primary"]:hover:not(:disabled) {
      background-color: color-mix(in oklab, var(--color-primary, #111) 88%, #fff);
    }
    /* 弹窗右上角关闭按钮：用文字字形而非 SVG 描边（应用环境里注入的 SVG 描边不可见），
       几何/配色写入自有规则并取主题变量，保证常显 */
    .zcodepro-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border: none;
      border-radius: 8px;
      background: transparent;
      cursor: pointer;
      font-size: 15px;
      line-height: 1;
      color: var(--color-muted-foreground, #888);
      transition: background-color 0.12s ease, color 0.12s ease;
    }
    .zcodepro-close:hover {
      background-color: color-mix(in oklab, var(--color-foreground, #888) 8%, transparent);
      color: var(--color-foreground, #111);
    }
    /* 全局提示词编辑框（设置弹窗）：与开关/标签页同理，几何/配色写入自有规则并取主题变量。
       边框用 border 而非 box-shadow：应用全局样式对 :focus/:focus-visible 强制
       box-shadow:none !important、outline:none !important，box-shadow 边框聚焦瞬间会被清掉；
       应用自身输入框的聚焦反馈同样只走 border 变色 */
    .zcodepro-textarea {
      display: block;
      width: 100%;
      min-height: 11rem;
      max-height: 22rem;
      resize: vertical;
      padding: 10px 12px;
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.12));
      border-radius: 10px;
      outline: none;
      background-color: var(--color-input, var(--color-popover, #fff));
      color: var(--color-foreground, #111);
      font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
      font-size: 12px;
      line-height: 1.6;
    }
    .zcodepro-textarea:focus-visible {
      border-color: var(--color-primary, #111);
    }
    .zcodepro-textarea::placeholder { color: var(--color-muted-foreground, #888); }
    .zcodepro-textarea:disabled { opacity: 0.5; }
    /* 小型文本域（视觉代理提示词等）：11rem 最小高度只属于全局提示词大编辑框，这里按 rows 定高 */
    .zcodepro-textarea.zcodepro-textarea-sm { min-height: 0; }
    /* 全局提示词大编辑框：默认/最大高度都比默认文本域更高 */
    .zcodepro-textarea.zcodepro-textarea-lg { min-height: 20rem; max-height: 40rem; }
    /* 提示词注入编辑框：比全局提示词编辑框略矮 */
    .zcodepro-textarea.zcodepro-textarea-inject { min-height: 11.25rem; max-height: 40rem; }
    /* 提示词增强编辑框：初始高度是普通 8 行输入框的两倍 */
    .zcodepro-textarea.zcodepro-textarea-xl { min-height: 31.5rem; max-height: 40rem; }
    /* 设置页下拉框：壁纸开着时表面 token 被换成 color-mix 半透明，原生下拉列表
       会渲染成黑底 + 默认黑字（深色模式看不清）。给选项写死主题的不透明底色与
       正文色，并按明暗给 select 一个 color-scheme，列表在两种模式下都可读 */
    [data-zcodepro-settings] select { color-scheme: light; }
    html.theme-zai-dark [data-zcodepro-settings] select,
    html.dark [data-zcodepro-settings] select { color-scheme: dark; }
    [data-zcodepro-settings] select option {
      background-color: var(--color-popover, #fff);
      color: var(--color-foreground, #111);
    }
    /* 行高滑杆（样式调整标签页） */
    .zcodepro-range {
      -webkit-appearance: none;
      appearance: none;
      width: 100%;
      /* 不给 padding：padding 会缩小 thumb 的可滑区间（拖不到最左/最右）。
      轨道起点对齐由弹窗里的固定标签列宽负责 */
      height: 4px;
      border-radius: 9999px;
      background: color-mix(in oklab, var(--color-foreground, #888) 18%, transparent);
      outline: none;
    }
    /* 会话快捷切换弹窗（alt+x/c）：居中列表卡，类 alt+tab */
    .zcodepro-switcher-overlay {
      position: fixed;
      inset: 0;
      z-index: 90;
      display: flex;
      align-items: center;
      justify-content: center;
      background-color: rgba(0, 0, 0, 0.35);
    }
    .zcodepro-switcher {
      display: flex;
      flex-direction: column;
      min-width: 440px;
      max-width: min(560px, calc(100vw - 2rem));
      max-height: 60vh;
      padding: 8px;
      border-radius: 14px;
      background-color: var(--color-popover, #fff);
      box-shadow: 0 0 0 1px var(--color-border, rgba(0, 0, 0, 0.1)), 0 25px 50px -12px rgba(0, 0, 0, 0.35);
    }
    .zcodepro-switcher-hint {
      padding: 4px 10px 8px;
      font-size: 11px;
      color: var(--color-muted-foreground, #888);
    }
    .zcodepro-switcher-list {
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    /* 两行布局（标题 + 项目名）全部居左；标题行的“当前”标签与文本垂直居中 */
    .zcodepro-switcher-row {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 2px;
      padding: 8px 12px;
      border-radius: 8px;
      cursor: pointer;
      text-align: left;
    }
    .zcodepro-switcher-row:hover { background-color: color-mix(in oklab, var(--color-foreground, #888) 6%, transparent); }
    .zcodepro-switcher-row[data-active] {
      background-color: color-mix(in oklab, var(--color-foreground, #888) 12%, transparent);
    }
    .zcodepro-switcher-title {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      text-align: left;
      font-size: 13px;
      color: var(--color-foreground, #111);
    }
    /* 标题文本承载 span：截断省略放在文本节点上，避免 flex 容器 ellipsis 失效 */
    .zcodepro-switcher-title > span:last-child {
      min-width: 0;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .zcodepro-switcher-tag {
      flex-shrink: 0;
      padding: 1px 5px;
      border-radius: 5px;
      font-size: 10px;
      background-color: color-mix(in oklab, var(--color-primary, #111) 12%, transparent);
      color: var(--color-foreground-subtle, #666);
    }
    /* attention 弹窗（alt+r）的行状态标签：运行中绿、未查看琥珀 */
    .zcodepro-switcher-tag-run {
      background-color: color-mix(in oklab, var(--color-emerald-500, #10b981) 20%, transparent);
    }
    .zcodepro-switcher-tag-new {
      background-color: color-mix(in oklab, var(--color-amber-500, #f59e0b) 22%, transparent);
    }
    /* 列表底部“还有 N 条”提示行 */
    .zcodepro-switcher-more {
      padding: 6px 12px 2px;
      font-size: 11px;
      text-align: center;
      color: var(--color-muted-foreground, #888);
    }
    /* 状态栏统计（status-bar.js）：输入框下方右对齐的一行小字，每项带 lucide 小图标。
       会话视图里绝对定位到滚动容器外的底部（避开滚动裁剪），新建会话视图在输入框后
       按原样排；位置与间距由脚本控制 */
    .zcodepro-statusbar {
      display: flex;
      justify-content: flex-end;
      align-items: center;
      gap: 8px;
      padding: 7px 14px 0;
      font-size: 11px;
      line-height: 1.4;
      color: var(--color-muted-foreground, #888);
      user-select: none;
      pointer-events: none;
    }
    .zcodepro-statusbar span[data-tone='warn'] { color: var(--color-amber-500, #f59e0b); }
    /* 子项不压缩：超宽时按 HIDE_ORDER 隐藏条目（status-bar.js），不靠挤压文字 */
    .zcodepro-statusbar > * { flex-shrink: 0; }
    .zcodepro-statusbar span[data-tone='danger'] { color: var(--color-red-500, #ef4444); }
    .zcodepro-statusbar-sep { opacity: 0.45; }
    /* 会话组与全局组之间的分界竖线 */
    .zcodepro-statusbar-groupsep {
      width: 1px;
      height: 10px;
      background: currentColor;
      opacity: 0.3;
      margin: 0 2px;
    }
    /* 每项内部用 flex 对齐：图标、标签、数值垂直居中，间距统一。
       pointer-events 必须显式恢复：容器设 none 是为了不挡住输入框区域的点击，
       但 none 会被子项继承，原生 title 提示就永远弹不出来（所有项的悬停说明都失效）。
       选择器不能挂 title：今日/累计/任务三项没有悬停提示，挂 title 会让它们丢掉
       inline-flex 与 nowrap，退化成普通 span 后文字折行 */
    .zcodepro-statusbar > span:not(.zcodepro-statusbar-sep):not(.zcodepro-statusbar-groupsep) {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      white-space: nowrap;
      pointer-events: auto;
    }
    .zcodepro-sb-icon {
      width: 12px;
      height: 12px;
      flex-shrink: 0;
      opacity: 0.6;
      /* 11px 字体的视觉中心（x-height 中点）高于行盒几何中心约 1px（下伸部
          预留），几何居中的图标看起来偏下——整体上移 1px 对齐视觉中心 */
      transform: translateY(-1px);
    }
    .zcodepro-statusbar b { font-weight: 600; color: var(--color-foreground-subtle, #666); }
    .zcodepro-statusbar i {
      font-style: normal;
      opacity: 0.7;
      font-size: 10px;
    }
    /* 项内短标签（如“上下文”“累计”），弱化不抢数值 */
    .zcodepro-statusbar em {
      font-style: normal;
      opacity: 0.75;
    }
    .zcodepro-switcher-ws {
      font-size: 11px;
      color: var(--color-muted-foreground, #888);
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .zcodepro-range::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 14px;
      height: 14px;
      border-radius: 9999px;
      background: var(--color-primary, #111);
      cursor: pointer;
    }
    /* 图片右键菜单项悬停高亮：同上不依赖应用 Tailwind hover 类是否存在 */
    .zcodepro-imgmenu-item { transition: background-color 0.12s ease; }
    .zcodepro-imgmenu-item:hover {
      background-color: var(--color-accent, color-mix(in oklab, var(--color-foreground, #888) 10%, transparent));
    }
    /* 表格图片下拉菜单（table-image.js）：样式、包含表头、留白与自定义输入框 */
    .zcodepro-tableimg-menu {
      position: fixed;
      z-index: 2147483000;
      min-width: 13.5rem;
      box-shadow: 0 10px 30px rgba(0, 0, 0, .18);
      pointer-events: auto;
    }
    .zcodepro-tableimg-item {
      display: flex; align-items: center; gap: .375rem;
      cursor: pointer; user-select: none;
      border-radius: .5rem; padding: .375rem .5rem;
      transition: background-color 0.12s ease;
    }
    .zcodepro-tableimg-item:hover {
      background-color: var(--color-accent, color-mix(in oklab, var(--color-foreground, #888) 10%, transparent));
    }
    .zcodepro-tableimg-check {
      flex: 0 0 1rem; width: 1rem;
      text-align: center; font-size: .75rem; opacity: 0;
    }
    .zcodepro-tableimg-item[data-active="1"] .zcodepro-tableimg-check { opacity: 1; }
    .zcodepro-tableimg-label {
      padding: .25rem .5rem .125rem;
      font-size: .7rem;
      color: var(--color-foreground-subtle, #888);
    }
    .zcodepro-tableimg-sep {
      height: 1px; margin: .25rem 0;
      background: var(--color-border, rgba(128, 128, 128, .25));
    }
    .zcodepro-tableimg-input {
      width: 3.25rem; margin-left: auto; padding: 1px 4px;
      border: 1px solid var(--color-border, #555); border-radius: .375rem;
      background: transparent; color: var(--color-foreground, #eee);
      font-size: .75rem; text-align: right; outline: none;
    }
    .zcodepro-tableimg-input:focus { border-color: var(--color-primary, #4a9eff); }
    /* 折叠项目运行提示：folder 图标让位给 loader（loader 由脚本插入，
       folder 可能被 React 随时重建，靠类选择器统一隐藏，后代写法兼容包装层） */
    span.zcodepro-ws-running svg:not(.zcodepro-ws-loader) { display: none !important; }
    /* 子代理运行提示（subagent-icon.js）：折叠项目 folder 让位给机器人/终端，
       loader 在转时（zcodepro-ws-loader）优先显示，不跟机器人互相藏 */
    span.zcodepro-subagent-on svg:not(.zcodepro-subagent-icon):not(.zcodepro-terminal-icon):not(.zcodepro-ws-loader) { display: none !important; }
    /* 未读圆点让位机器人：原点隐藏，行尾复制品常显（不跟悬浮操作图标一起隐藏） */
    li.zcodepro-subagent-unread-moved [data-unread-indicator] { display: none !important; }
    .zcodepro-subagent-unread-tail { display: inline-flex; align-items: center; align-self: center; }
    /* 项目蓝色未读徽标忽略错误行：项目里未读全是错误态（红点）时不亮蓝徽标 */
    .zcodepro-unread-error-only [data-workspace-unread-indicator] { display: none !important; }
    /* 无感探查期间盖在项目行上的冻结克隆：固定定位、不响应指针 */
    .zcodepro-ws-frozen {
      position: fixed;
      z-index: 2147483000;
      pointer-events: none;
      margin: 0;
    }
    /* 侧栏菜单并入顶栏（toolbar-icons.js）：自有图标按钮 + 悬停提示 + 原菜单隐藏。
       几何对齐应用导航按钮（icon-md：28×28、圆角 8px），颜色走主题变量，
       与开关/标签页同理不依赖应用 Tailwind 类 */
    .zcodepro-tb-row {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-left: 6px;
      -webkit-app-region: no-drag;
    }
    .zcodepro-tb-btn {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      padding: 0;
      border: none;
      border-radius: 8px;
      background-color: transparent;
      color: var(--color-foreground-subtle, #666);
      cursor: pointer;
      flex-shrink: 0;
      transition: background-color 0.12s ease, color 0.12s ease;
    }
    .zcodepro-tb-btn:hover,
    .zcodepro-tb-btn:focus-visible {
      outline: none;
      background-color: var(--color-hover, color-mix(in oklab, var(--color-foreground, #888) 8%, transparent));
      color: var(--color-foreground, #111);
    }
    .zcodepro-tb-btn[data-active="1"] {
      background-color: color-mix(in oklab, var(--color-foreground, #888) 10%, transparent);
      color: var(--color-foreground, #111);
    }
    .zcodepro-tb-icon {
      display: block;
      width: 16px;
      height: 16px;
    }
    /* 悬停提示：按钮下方居中出现（约 0.3s 延迟，对齐应用提示节奏），移开立即消失 */
    .zcodepro-tb-btn::after {
      content: attr(data-zcodepro-tip);
      position: absolute;
      top: calc(100% + 6px);
      left: 50%;
      transform: translateX(-50%);
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid var(--color-border, rgba(127, 127, 127, 0.25));
      background-color: var(--color-menu, #171717);
      color: var(--color-foreground, #fff);
      font-size: 11px;
      line-height: 1.5;
      white-space: nowrap;
      pointer-events: none;
      opacity: 0;
      visibility: hidden;
      z-index: 60;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
    }
    .zcodepro-tb-btn:hover::after,
    .zcodepro-tb-btn:focus-visible::after {
      opacity: 1;
      visibility: visible;
      transition: opacity 0.15s ease 0.3s;
    }
    /* 原侧栏菜单整体隐藏（toolbar-icons 开启时） */
    .zcodepro-tb-hidden { display: none !important; }
    /* 原生顶栏新建任务按钮（文件查看等子页展开的那个）：常驻 DOM、靠动画容器
       在 w-7/w-0 间切换显隐。功能开启期间整体钉死收起态——新建入口统一由我们
       的按钮行提供，也就不再需要随子页进出动态显隐自己的新建按钮 */
    .zcodepro-tb-hidden-native div[class*="transition-[opacity,width]"] {
      width: 0 !important;
      opacity: 0 !important;
      pointer-events: none !important;
    }
    /* 已置顶分区可折叠（pinned-collapse.js）：标题整行可点，折叠时藏起任务列表，
       chevron 旋向与“项目”分区一致（收起指向右侧） */
    .zcodepro-pin-head {
      display: flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
      transition: color 0.15s ease;
    }
    .zcodepro-pin-head:hover { color: var(--color-foreground, #111); }
    .zcodepro-pin-chevron {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: none;
      background-color: transparent;
      color: inherit;
      cursor: pointer;
    }
    .zcodepro-pin-chevron svg {
      width: 14px;
      height: 14px;
      opacity: 0.55;
      transition: transform 0.15s ease, opacity 0.15s ease;
    }
    .zcodepro-pin-head:hover .zcodepro-pin-chevron svg { opacity: 1; }
    .zcodepro-pin-collapsed .zcodepro-pin-chevron svg { transform: rotate(-90deg); }
    .zcodepro-pin-collapsed > :is(ul, div):has(li[data-task-item-key]) { display: none !important; }
    /* 折叠后去掉标题自带的底部留白，与下一分区的间隔和其他分区节奏一致 */
    .zcodepro-pin-collapsed .zcodepro-pin-head { padding-bottom: 0; }
    /* 确认小弹窗（实例行「还原」等危险操作用）：与划词翻译面板同一套视觉
       （popover 配色/圆角/阴影/尖角），贴在触发按钮下方 */
    .zcodepro-confirm-tip {
      position: fixed;
      z-index: 2147483000;
      background: var(--color-popover, #fff);
      color: var(--color-foreground, #222);
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.12));
      border-radius: 12px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
      font-size: 13px;
      line-height: 1.6;
      animation: zcodepro-fade-in .12s ease;
    }
    /* 尖角贴顶边朝上，指向触发按钮：--tip-arrow-x 由定位函数按按钮中心反算 */
    .zcodepro-confirm-tip .zcodepro-tip-arrow {
      position: absolute;
      top: -8px;
      width: 0;
      height: 0;
      left: var(--tip-arrow-x, 50%);
      transform: translateX(-50%);
      pointer-events: none;
      border-left: 8px solid transparent;
      border-right: 8px solid transparent;
      border-bottom: 8px solid var(--color-border, rgba(0, 0, 0, 0.12));
    }
    .zcodepro-confirm-tip .zcodepro-tip-arrow::after {
      content: '';
      position: absolute;
      left: -7px;
      top: 1px;
      border-left: 7px solid transparent;
      border-right: 7px solid transparent;
      border-bottom: 7px solid var(--color-popover, #fff);
    }
    /* 获取供应商模型（provider-models.js）：官方弹窗“模型 ID”旁的按钮与带搜索的下拉。
       下拉放在官方弹窗内容节点里面，fixed 定位贴在模型 ID 那一行下方 */
    .zcodepro-pm-btn {
      flex: none;
      cursor: pointer;
    }
    .zcodepro-pm-btn:disabled { cursor: not-allowed; }
    .zcodepro-pm-pop {
      position: fixed;
      z-index: 2147483000;
      display: flex;
      flex-direction: column;
      background: var(--color-popover, #fff);
      color: var(--color-foreground, #222);
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.12));
      border-radius: 12px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
      font-size: 13px;
      line-height: 1.6;
    }
    .zcodepro-pm-pop .zcodepro-pm-search {
      flex: none;
      padding: 8px;
      border-bottom: 1px solid var(--color-border, rgba(0, 0, 0, 0.08));
    }
    .zcodepro-pm-pop .zcodepro-pm-list {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 4px;
    }
    .zcodepro-pm-pop .zcodepro-pm-item {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px 8px;
      padding: 5px 8px;
      border-radius: 8px;
      cursor: pointer;
    }
    .zcodepro-pm-pop .zcodepro-pm-item:hover,
    .zcodepro-pm-pop .zcodepro-pm-item[data-active="true"] {
      background: var(--color-hover, rgba(0, 0, 0, 0.06));
    }
    .zcodepro-pm-pop .zcodepro-pm-id {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      overflow-wrap: anywhere;
    }
    .zcodepro-pm-pop .zcodepro-pm-name {
      color: var(--color-foreground-subtle, #888);
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .zcodepro-pm-pop .zcodepro-pm-tag {
      flex: none;
      margin-left: auto;
      padding: 0 6px;
      border-radius: 999px;
      font-size: 11px;
      line-height: 18px;
      color: var(--color-foreground-subtle, #888);
      background: color-mix(in oklab, var(--color-foreground, #888) 10%, transparent);
    }
    .zcodepro-pm-pop .zcodepro-pm-msg {
      padding: 12px 8px;
      text-align: center;
      color: var(--color-foreground-subtle, #888);
    }
    .zcodepro-pm-pop .zcodepro-pm-foot {
      flex: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border-top: 1px solid var(--color-border, rgba(0, 0, 0, 0.08));
    }
    .zcodepro-pm-pop .zcodepro-pm-note {
      color: var(--color-foreground-subtle, #888);
      font-size: 12px;
    }
    .zcodepro-pm-pop .zcodepro-pm-refresh { flex: none; }
    /* 获取失败的提示：官方那一行是两列网格，这条独占下一行 */
    .zcodepro-pm-error {
      grid-column: 1 / -1;
      margin-top: 6px;
      color: var(--color-destructive, #ef4444);
      font-size: 13px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    /* 划词翻译面板：fixed 浮层（右键菜单同级的最高层），配色全走主题变量 */
    .zcodepro-translate-panel {
      position: fixed;
      z-index: 2147483000;
      display: flex;
      flex-direction: column;
      background: var(--color-popover, #fff);
      color: var(--color-foreground, #222);
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.12));
      border-radius: 12px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
      overflow: visible; /* 尖角探出面板边界 */
      font-size: 13px;
      line-height: 1.6;
    }
    /* 面板内滚动区自己裁切（面板不能 overflow:hidden，否则尖角被切掉） */
    /* 面板内的块元素用相对定位（给尖角与缩放手柄做定位参照）。
       必须排除同样是绝对定位的子元素：尖角与缩放热区若被这条覆盖成
       relative 会掉进普通流、跑到面板左下角 */
    .zcodepro-translate-panel > :not(.zcodepro-tr-arrow):not(.zcodepro-tr-edge) { position: relative; }
    /* 指向选中文字的尖角：--tr-arrow-x 由 positionPanel 按选区中心反算。
       外层画描边色三角、after 画面板底色三角，叠出带边框的尖角 */
    .zcodepro-tr-arrow {
      position: absolute;
      width: 0;
      height: 0;
      left: var(--tr-arrow-x, 50%);
      transform: translateX(-50%);
      pointer-events: none;
      border-left: 8px solid transparent;
      border-right: 8px solid transparent;
    }
    .zcodepro-tr-arrow::after {
      content: '';
      position: absolute;
      left: -7px;
      border-left: 7px solid transparent;
      border-right: 7px solid transparent;
    }
    /* 面板在选区上方：尖角贴面板底边、朝下 */
    .zcodepro-translate-panel[data-placement="top"] .zcodepro-tr-arrow {
      bottom: -8px;
      border-top: 8px solid var(--color-border, rgba(0, 0, 0, 0.12));
    }
    .zcodepro-translate-panel[data-placement="top"] .zcodepro-tr-arrow::after {
      top: -9px;
      border-top: 7px solid var(--color-popover, #fff);
    }
    /* 面板在选区下方：尖角贴面板顶边、朝上 */
    .zcodepro-translate-panel[data-placement="bottom"] .zcodepro-tr-arrow {
      top: -8px;
      border-bottom: 8px solid var(--color-border, rgba(0, 0, 0, 0.12));
    }
    .zcodepro-translate-panel[data-placement="bottom"] .zcodepro-tr-arrow::after {
      top: 1px;
      border-bottom: 7px solid var(--color-popover, #fff);
    }
    /* 手动拖动过：尖角不再指向选区，隐藏 */
    .zcodepro-translate-panel[data-dragged] .zcodepro-tr-arrow { display: none; }
    /* 缩放热区：四边四角各一条透明的绝对定位细条，没有可见图标。
       具体位置与光标由内联样式按方向给出（见 translate-panel.js 的 edges 表）。
       放在最上层（z-index:3）以保证边缘优先于内容接收鼠标 */
    .zcodepro-tr-edge {
      position: absolute;
      touch-action: none;
      z-index: 3;
    }
    /* 设了像素高度后，正文区自己滚动 */
    .zcodepro-translate-panel[style*="height:"] .zcodepro-tr-body { overflow: auto; }
    /* overflow:visible 后圆角不再被父级裁切：首尾子元素各自补圆角（11px = 12px 减去 1px 边框） */
    .zcodepro-translate-panel > .zcodepro-tr-head { border-top-left-radius: 11px; border-top-right-radius: 11px; }
    .zcodepro-translate-panel > .zcodepro-tr-body { border-bottom-left-radius: 11px; border-bottom-right-radius: 11px; }
    /* flex 子项要能收缩，否则 body 的 overflow:auto 不起作用、高内容撑破 max-height */
    .zcodepro-tr-body { min-height: 0; }
    /* 面板主题：data-theme=light/dark 在面板根上覆盖主题变量（follow 不设，跟随宿主） */
    .zcodepro-translate-panel[data-theme="light"] {
      --color-popover: #fff; --color-foreground: #222; --color-border: rgba(0, 0, 0, 0.12);
      --color-muted: rgba(0, 0, 0, 0.04); --color-muted-foreground: #777; --color-accent: rgba(0, 0, 0, 0.08);
      --color-input: #fff; --color-primary: #2563eb; --color-primary-foreground: #fff; --color-destructive: #dc2626;
    }
    .zcodepro-translate-panel[data-theme="dark"] {
      --color-popover: #202124; --color-foreground: #e8eaed; --color-border: rgba(255, 255, 255, 0.14);
      --color-muted: rgba(255, 255, 255, 0.06); --color-muted-foreground: #9aa0a6; --color-accent: rgba(255, 255, 255, 0.1);
      --color-input: #2a2b2e; --color-primary: #4c8dff; --color-primary-foreground: #fff; --color-destructive: #f2635f;
    }
    .zcodepro-tr-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 8px 5px 12px;
      cursor: move;
      user-select: none;
      border-bottom: 1px solid var(--color-border, rgba(0, 0, 0, 0.1));
      background: var(--color-muted, rgba(0, 0, 0, 0.04));
    }
    .zcodepro-tr-title { font-weight: 600; font-size: 12px; }
    .zcodepro-tr-headbtns { display: flex; gap: 2px; }
    .zcodepro-tr-ibtn {
      border: none;
      background: transparent;
      color: inherit;
      cursor: pointer;
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 12px;
      line-height: 1.5;
    }
    .zcodepro-tr-ibtn:hover { background: var(--color-accent, rgba(0, 0, 0, 0.08)); }
    /* 按钮内图标与文字居中对齐（lucide 描边图标统一纯色） */
    .zcodepro-tr-ibtn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .zcodepro-tr-ibtn svg { display: block; }
    /* 历史条目的类型图标跟文字基线对齐 */
    .zcodepro-tr-histtext { display: inline-flex; align-items: center; gap: 4px; }
    .zcodepro-tr-ibtn-primary { background: var(--color-primary, #2563eb); color: var(--color-primary-foreground, #fff); }
    .zcodepro-tr-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 7px 10px;
      border-bottom: 1px solid var(--color-border, rgba(0, 0, 0, 0.1));
    }
    .zcodepro-tr-select, .zcodepro-tr-input {
      height: 26px;
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.15));
      background: var(--color-input, #fff);
      color: inherit;
      border-radius: 7px;
      padding: 0 6px;
      font-size: 12px;
      min-width: 0;
    }
    .zcodepro-tr-select { max-width: 220px; }
    .zcodepro-tr-textarea {
      width: 100%;
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.15));
      background: var(--color-input, #fff);
      color: inherit;
      border-radius: 8px;
      padding: 6px 8px;
      font-size: 12px;
      resize: vertical;
    }
    .zcodepro-tr-inputrow { display: flex; gap: 6px; padding: 8px 10px 0; }
    .zcodepro-tr-inputrow .zcodepro-tr-input { flex: 1; height: 28px; }
    .zcodepro-tr-body { padding: 10px; overflow: auto; flex: 1; min-height: 48px; }
    .zcodepro-tr-loading { color: var(--color-muted-foreground, #888); }
    .zcodepro-tr-err { color: var(--color-destructive, #dc2626); }
    .zcodepro-tr-wordrow { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .zcodepro-tr-word { font-size: 15px; font-weight: 600; }
    .zcodepro-tr-phon { color: var(--color-muted-foreground, #777); font-size: 12px; }
    .zcodepro-tr-defs { margin-top: 4px; }
    .zcodepro-tr-pos { display: inline-block; margin-right: 6px; color: var(--color-muted-foreground, #777); font-style: italic; font-size: 12px; }
    .zcodepro-tr-example {
      border-left: 2px solid var(--color-border, rgba(0, 0, 0, 0.15));
      padding-left: 8px;
      margin: 6px 0 0;
      color: var(--color-muted-foreground, #666);
      font-size: 12px;
    }
    .zcodepro-tr-example-dst { margin-top: 2px; }
    .zcodepro-tr-forms { margin-top: 6px; color: var(--color-muted-foreground, #777); font-size: 12px; }
    .zcodepro-tr-out { white-space: pre-wrap; word-break: break-word; }
    .zcodepro-tr-details summary { cursor: pointer; color: var(--color-muted-foreground, #888); font-size: 12px; }
    .zcodepro-tr-src-text { color: var(--color-muted-foreground, #888); font-size: 12px; margin-top: 4px; white-space: pre-wrap; }
    .zcodepro-tr-actions { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
    .zcodepro-tr-meta { color: var(--color-muted-foreground, #888); font-size: 12px; margin-right: auto; }
    .zcodepro-tr-hint { margin-top: 6px; color: var(--color-muted-foreground, #888); font-size: 12px; }
    .zcodepro-tr-empty { color: var(--color-muted-foreground, #888); }
    .zcodepro-tr-histitem {
      display: flex;
      gap: 8px;
      padding: 4px 6px;
      border-radius: 6px;
      cursor: pointer;
      align-items: baseline;
    }
    .zcodepro-tr-histitem:hover { background: var(--color-accent, rgba(0, 0, 0, 0.06)); }
    .zcodepro-tr-histtime { color: var(--color-muted-foreground, #999); font-size: 11px; flex-shrink: 0; }
    .zcodepro-tr-histtext { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    /* ———— 快捷提示词弹窗（quick-prompt.js）：外观照客户端 MentionPanel ———— */
    .zcodepro-qp-panel {
      position: fixed; /* placePanel 按视口坐标摆位，必须 fixed 才生效 */
      z-index: 99999;
      box-sizing: border-box;
      background: var(--color-menu, var(--color-popover, #fff));
      color: var(--color-foreground, #1f2329);
      border: 1px solid var(--color-border, rgba(0, 0, 0, 0.1));
      border-radius: 16px;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
      overflow: hidden;
      font-size: 13px;
    }
    .zcodepro-qp-list {
      max-height: 224px; /* 照客户端 max-h-56 */
      overflow-y: auto;
      padding: 3px 4px;
    }
    .zcodepro-qp-item {
      display: flex;
      align-items: center;
      gap: 12px;
      width: 100%;
      height: 32px;
      padding: 0 12px;
      border: none;
      border-radius: 12px;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .zcodepro-qp-item:hover { background: var(--color-hover, rgba(0, 0, 0, 0.05)); }
    .zcodepro-qp-item-hover { background: var(--color-hover, rgba(0, 0, 0, 0.05)); }
    .zcodepro-qp-item-selected { background: var(--color-selected, rgba(0, 0, 0, 0.08)); }
    .zcodepro-qp-name {
      flex: 1;
      min-width: 0;
      font-weight: 500;
      color: var(--color-foreground, #1f2329);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .zcodepro-qp-empty {
      padding: 12px 16px;
      color: var(--color-muted-foreground, #888);
    }
  `));
}
