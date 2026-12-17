// 提示词增强：输入框语音输入按钮左侧的“增强提示词”按钮。点击后把输入框里写好的
// 提问交给模型改写（helper 的 /prompt-enhance/run），只把“改写后的问题”放回输入框；
// 输入框上方出现一条小条，左边是模型给的说明、右边是“撤销”，5 秒后消失（鼠标停在
// 小条上时不消失），发送消息时立刻消失。增强按钮左边还有一个“撤销增强提示词”按钮，
// 做过增强之后才出现：每次增强前的输入框内容按会话记着，点一下退一步，小条消失
// 以后也还能退。显示开关、供应商与提示词在设置弹窗“行为 → 提示词增强”里。
//
// 引用卡片（命令、技能、文件等）由这里保留，不交给模型自觉：
// - 开头引用（见术语表）：第一个段落开头的命令卡片、技能卡片，或手打的以 /、$
//   开头的第一个词，留在开头不送去改写；
// - 其余卡片换成记号 ⟦n⟧ 送去改写，返回后核对记号（helper 算 marksOk，这里再核对
//   一次），一个不多一个不少才按改写结果重新拼一份编辑器内容，把卡片节点从原文
//   原样搬过去；对不上就不替换。
// 读、写都走应用挂在输入框节点上的编辑器接口（同 auto-continue.js 的草稿读写）：
// 官方的 setText 会清空编辑器只建纯文字，卡片会丢，所以写回用 setEditorStateJson。
// 编辑器内容的结构（段落、文字、换行、引用卡片四类节点）取自官方输入框代码，
// 2026-12-17 读应用包确认；遇到这四类以外的节点按“暂不支持”处理，不动输入框。
import { rpc, getConfig, t, errText, uiLocale, h } from '../core.js';
import { showToast } from '../ui.js';
import { currentSessionId } from './turn-usage.js';
import { sparklesSvg } from './auto-rename.js';

const INPUT_SEL = '[data-testid="v4-composer-input"]';
const VOICE_SEL = 'button[data-testid="v4-composer-voice-input"]';
const SEND_SEL = 'button[data-testid="v4-composer-send"]';
const STOP_SEL = 'button[data-testid="v4-stop"]';
const MODEL_TRIGGER_SEL = '[data-testid="chat-model-select-trigger"]';
const COMPOSER_BOX_SEL = '[data-composer-layout]';   // 视觉上的输入框圆角条
const COMPOSER_SEL = '[data-testid="v4-composer"]';
const ITEM = 'prompt-enhance';
const UNDO_ITEM = 'prompt-enhance-undo';
const DRAFT_SCOPE = 'draft';    // 新会话（还没发出第一条消息）的会话面板上的编号
const UNDO_LIMIT = 50;          // 最多留多少步可撤销的增强（只在内存里，窗口重新加载就没了）
const SCAN_DEBOUNCE_MS = 300;   // 输入框相关 DOM 变动后的去抖
const BAR_TTL_MS = 5000;        // 撤销小条停留时间
const BAR_TICK_MS = 250;        // 小条在位期间重定位、查看有没有发送的间隔
const MAX_TEXT = 60000;         // 草稿送入模型的长度上限（与 helper 一致）
// 引用记号：与 helper 的 PROMPT_ENHANCE_MARKS 同表；草稿里本来就有同形字符时换后一对
const MARKS = [['⟦', '⟧'], ['⟪', '⟫'], ['⦑', '⦒']];
const LEADING_CATEGORIES = ['commands', 'skills'];

let installed = false;
let enabled = true;   // 设置里的显示开关（promptEnhance.button）
let btn = null;       // 页面上那个“增强提示词”按钮
let undoBtn = null;   // 页面上那个“撤销增强提示词”按钮（做过增强之后才出现）
let busy = false;     // 一次增强进行中
let undoBar = null;   // 正在显示的撤销小条
// 增强前的输入框内容，按会话各记一个栈，撤销一次退一步
const undoHistory = createUndoHistory(UNDO_LIMIT);
let undoScopeSeen = null;       // 上一次扫描时所在的会话，用来发现“新会话变成了某个会话”
let draftKnownSessions = null;  // 在新会话里增强时，侧边栏里已经有哪些会话

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// —— 编辑器内容的读写（纯函数，导出以便测试）—— //

// 把编辑器内容（getEditorState().toJSON()）摊平成片段：文字、引用卡片、段落间的
// 空行（parabreak）。只认段落里的文字、换行、引用卡片三类；遇到别的节点返回 null
export function flattenComposerState(state) {
  const root = state && state.root;
  if (!root || !Array.isArray(root.children)) return null;
  const out = [];
  for (const block of root.children) {
    if (!block || block.type !== 'paragraph' || !Array.isArray(block.children)) return null;
    if (out.length) out.push({ kind: 'parabreak' });
    for (const child of block.children) {
      if (!child || typeof child !== 'object') return null;
      if (child.type === 'text' && typeof child.text === 'string') out.push({ kind: 'text', text: child.text });
      else if (child.type === 'linebreak') out.push({ kind: 'text', text: '\n' });
      else if (child.type === 'prompt-mention' && typeof child.markdown === 'string') out.push({ kind: 'mention', node: child });
      else return null;
    }
  }
  return out;
}

// 片段的纯文字（卡片取它发给模型用的 Markdown）
export function partsText(parts) {
  return parts.map((p) => (p.kind === 'parabreak' ? '\n\n' : p.kind === 'mention' ? p.node.markdown : p.text)).join('');
}

// 开头引用：第一个片段是命令卡片或技能卡片，或第一段文字以 /xxx、$xxx 开头。
// 返回 { head, rest }：head 留在开头不改，rest 是送去增强的正文
export function splitLeadingReference(parts) {
  if (!parts.length) return { head: [], rest: parts };
  const first = parts[0];
  if (first.kind === 'mention' && LEADING_CATEGORIES.includes(first.node.category)) {
    const head = [first];
    const rest = parts.slice(1);
    // 卡片后面紧跟着的空白跟着卡片留在开头（应用插入卡片时会补一个空格），不送去改写
    const lead = rest[0];
    if (lead && lead.kind === 'text') {
      const m = lead.text.match(/^(\s*)([\s\S]*)$/);
      if (m[1]) head.push({ kind: 'text', text: m[1] });
      if (m[2]) rest[0] = { kind: 'text', text: m[2] };
      else rest.shift();
    }
    return { head, rest };
  }
  if (first.kind === 'text') {
    const m = first.text.match(/^([/$]\S+)(\s*)([\s\S]*)$/);
    if (m) {
      const rest = parts.slice(1);
      if (m[3]) rest.unshift({ kind: 'text', text: m[3] });
      return { head: [{ kind: 'text', text: m[1] + m[2] }], rest };
    }
  }
  return { head: [], rest: parts };
}

// 正文片段 → 送进模型的文字 + 记号对照：文字原样，卡片按出现顺序换成 ⟦1⟧、⟦2⟧……
export function markMentions(parts, mark) {
  const mentions = [];
  let text = '';
  for (const p of parts) {
    if (p.kind === 'mention') {
      mentions.push(p.node);
      text += `${mark[0]}${mentions.length}${mark[1]}`;
    } else if (p.kind === 'parabreak') text += '\n\n';
    else text += p.text;
  }
  return { text, mentions };
}

// 改写结果里的记号是否完好：1 到 count 每个恰好出现一次，没有别的记号。
// helper 已经算过 marksOk，写回输入框前这里再核对一次，对不上就不替换
export function marksIntact(text, count, [open, close]) {
  const re = new RegExp(`${escapeRegExp(open)}(\\d+)${escapeRegExp(close)}`, 'g');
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

// 设置页提示词输入框里的文字该存成什么：留空（或只有空白）、和内置默认提示词
// 相同（首尾空白不算差别），都存成空串，表示继续用内置的那份，内置的更新会跟着
// 变；其余按输入的原样保存，作为自己的提示词
export function promptSettingFromInput(value, defaultPrompt) {
  const text = String(value ?? '');
  const def = String(defaultPrompt ?? '').trim();
  if (!text.trim()) return '';
  if (def && text.trim() === def) return '';
  return text;
}

// 可撤销的增强按会话各记一个栈（只在内存里，窗口重新加载或应用重启就没了）：撤销
// 一次退一步，每个会话最多留 limit 步，超出的丢最早的。scope 用会话面板上的会话
// 编号；新会话（还没发出第一条消息）面板上的编号是固定的 draft
export function createUndoHistory(limit = 50) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : 50;
  const stacks = new Map();
  const keyOf = (scope) => String(scope || '');
  const stackOf = (scope) => {
    const k = keyOf(scope);
    let s = stacks.get(k);
    if (!s) { s = []; stacks.set(k, s); }
    return s;
  };
  return {
    push(scope, state) {
      const s = stackOf(scope);
      s.push(String(state));
      if (s.length > max) s.splice(0, s.length - max);
    },
    pop(scope) {
      const s = stacks.get(keyOf(scope));
      const state = s ? s.pop() : undefined;
      if (s && !s.length) stacks.delete(keyOf(scope));
      return state === undefined ? null : state;
    },
    count(scope) { return (stacks.get(keyOf(scope)) || []).length; },
    // 把 from 名下的那几步挪到 to 名下（新会话有了自己的编号时用）
    move(from, to) {
      const a = stacks.get(keyOf(from));
      if (!a || !a.length) return;
      stacks.delete(keyOf(from));
      const b = stackOf(to);
      b.push(...a);
      if (b.length > max) b.splice(0, b.length - max);
    },
  };
}

// 侧边栏会话行的键里取会话编号（同 currentSessionId 的取法）：形如 项目:sess_xxx；
// 不是这种形态的返回空串。导出以便测试
export function sessionIdOfRow(rowKey) {
  const key = String(rowKey || '');
  const i = key.lastIndexOf(':sess');
  return i > 0 ? key.slice(i + 1) : '';
}

// 新会话里记下的那几步，在新会话有了自己的编号以后跟不跟过去：这个会话在增强时
// 侧边栏里还没有（也就是刚由这个新会话变成的），跟过去；行早就有，说明是用户放下
// 新会话、点开了别的会话，不跟
export function draftRecordsFollow(targetScope, knownSessionIds) {
  return !(knownSessionIds || []).includes(targetScope);
}

// 按改写结果重新拼编辑器内容：空行分段（同官方 setText），段内换行是换行节点，
// 记号换回原来的卡片节点，开头引用原样放在第一个段落最前。调用方已核对过记号
export function buildComposerState(origState, headParts, rewritten, mentions, mark) {
  const root = origState.root;
  const tpl = root.children.find((c) => c && c.type === 'paragraph')
    || { direction: null, format: '', indent: 0, type: 'paragraph', version: 1, textFormat: 0, textStyle: '' };
  const { children: _children, ...paraMeta } = tpl;
  const textNode = (text) => ({ detail: 0, format: 0, mode: 'normal', style: '', text, type: 'text', version: 1 });
  const linebreak = () => ({ type: 'linebreak', version: 1 });
  // 一段文字 → 文字节点与换行节点
  const inlineOf = (str) => {
    const nodes = [];
    String(str).split('\n').forEach((piece, i) => {
      if (i > 0) nodes.push(linebreak());
      if (piece) nodes.push(textNode(piece));
    });
    return nodes;
  };
  const markRe = new RegExp(`${escapeRegExp(mark[0])}(\\d+)${escapeRegExp(mark[1])}`, 'g');
  const paragraphs = String(rewritten).split(/\n{2,}/).map((block) => {
    const nodes = [];
    let last = 0;
    for (const m of block.matchAll(markRe)) {
      if (m.index > last) nodes.push(...inlineOf(block.slice(last, m.index)));
      nodes.push({ ...mentions[Number(m[1]) - 1] });
      last = m.index + m[0].length;
    }
    if (last < block.length) nodes.push(...inlineOf(block.slice(last)));
    return { ...paraMeta, children: nodes };
  }).filter((p) => p.children.length);
  if (!paragraphs.length) paragraphs.push({ ...paraMeta, children: [] });
  if (headParts.length) {
    const headNodes = [];
    for (const p of headParts) headNodes.push(...(p.kind === 'mention' ? [{ ...p.node }] : inlineOf(p.text)));
    paragraphs[0].children.unshift(...headNodes);
  }
  return { root: { ...root, children: paragraphs } };
}

// —— 界面 —— //

function currentModelValue() {
  const trigger = document.querySelector(MODEL_TRIGGER_SEL);
  return trigger ? trigger.getAttribute('data-model-current-value') || '' : '';
}

function composerApi() {
  const input = document.querySelector(INPUT_SEL);
  const api = input && input.__zcodeLexicalInputE2E;
  return api && typeof api.getEditorState === 'function' && typeof api.setEditorStateJson === 'function' ? api : null;
}

// 输入框的文字：和 auto-continue.js 的 composerText 同一做法
function composerText(input) {
  const api = input && input.__zcodeLexicalInputE2E;
  if (api && typeof api.getText === 'function') {
    try { return String(api.getText() || ''); } catch { /* 读不了就按页面上的文字算 */ }
  }
  return String((input && (input.innerText || input.textContent)) || '');
}

// 现在能不能增强、增强了送什么：{ orig, head, rest, plain }。接口不在返回 null
function readDraft() {
  const api = composerApi();
  if (!api) return null;
  let orig = null;
  try { orig = api.getEditorState().toJSON(); } catch { return null; }
  const parts = flattenComposerState(orig);
  if (!parts) return { orig, head: [], rest: [], plain: '', unsupported: true };
  const { head, rest } = splitLeadingReference(parts);
  const plain = rest.filter((p) => p.kind !== 'parabreak').map((p) => (p.kind === 'mention' ? p.node.markdown : p.text)).join('');
  return { api, orig, head, rest, plain, unsupported: false };
}

function refreshDisabled() {
  if (!btn) return;
  // 没有可增强的文字时置灰：输入框是空的，或只有开头引用、后面没写字。
  // 内容暂不支持的仍然可点，点了有提示说明原因
  const draft = readDraft();
  const nothing = draft ? (draft.unsupported ? false : !draft.plain.trim()) : true;
  btn.disabled = busy || nothing;
}

const ICON_BTN_CLASS = 'group/button inline-flex items-center justify-center border border-transparent bg-clip-padding text-ui-base/relaxed whitespace-nowrap transition-colors outline-none select-none disabled:pointer-events-none disabled:opacity-50 text-foreground hover:bg-hover hover:text-foreground size-7 shrink-0 rounded-full';
const SPINNER_PATH = 'M21 12a9 9 0 1 1-6.219-8.56';

function setBusy(on) {
  if (!btn) return;
  const icon = btn.querySelector('svg');
  if (!icon) return;
  icon.remove();
  if (on) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'size-4 animate-spin');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', SPINNER_PATH);
    svg.append(path);
    btn.prepend(svg);
  } else {
    btn.prepend(sparklesSvg('size-4'));
  }
}

// 克隆一个工具栏按钮（换标识、图标与文案）。点击不抢输入框的焦点（官方语音按钮
// 同样在 mousedown 上阻止默认行为）；官方工具栏会在捕获阶段拦掉点击的传播，这里
// 也在捕获阶段接
function makeToolbarButton(template, keepClass, item, label, icon, onClick) {
  const b = template.cloneNode(false);
  if (!keepClass) b.className = ICON_BTN_CLASS;
  b.removeAttribute('data-testid');
  for (const a of ['data-voice-state', 'data-state', 'aria-pressed', 'aria-expanded', 'aria-busy']) b.removeAttribute(a);
  // 模板当时是灰的（输入框为空时增强按钮就是），灰的状态不带到新按钮上
  b.disabled = false;
  b.setAttribute('type', 'button');
  b.setAttribute('data-zcodepro-item', item);
  b.setAttribute('aria-label', label);
  b.setAttribute('title', label);
  b.append(icon, h('span', { class: 'sr-only' }, label));
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('pointerdown', (e) => e.stopPropagation());
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  }, true);
  return b;
}

// “增强提示词”按钮：外观照抄语音输入按钮；语音输入按钮不在时退回发送按钮左边，
// 样式按语音按钮的那一套写死。keepClass 为假时不沿用模板的 class
function makeButton(template, keepClass) {
  const L = t();
  return makeToolbarButton(template, keepClass, ITEM, L.peBtnTitle, sparklesSvg('size-4'), () => { void runEnhance(); });
}

// “撤销增强提示词”的图标：四角星上画一道禁止线。线经过的地方先把星形擦掉一截
// （用蒙版擦，不依赖按钮的背景色），免得叠在一起看不清
let sparklesOffSeq = 0;
function sparklesOffSvg(cls) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = sparklesSvg(cls);
  const id = `zcodepro-sparkles-off-${++sparklesOffSeq}`;
  const mask = document.createElementNS(ns, 'mask');
  mask.setAttribute('id', id);
  mask.setAttribute('maskUnits', 'userSpaceOnUse');
  mask.setAttribute('x', '0');
  mask.setAttribute('y', '0');
  mask.setAttribute('width', '24');
  mask.setAttribute('height', '24');
  const all = document.createElementNS(ns, 'rect');
  all.setAttribute('width', '24');
  all.setAttribute('height', '24');
  all.setAttribute('fill', '#fff');
  const gap = document.createElementNS(ns, 'path');
  gap.setAttribute('d', 'M4 3l17 17');
  gap.setAttribute('stroke', '#000');
  gap.setAttribute('stroke-width', '3');
  gap.setAttribute('stroke-linecap', 'round');
  mask.append(all, gap);
  const star = document.createElementNS(ns, 'g');
  star.setAttribute('mask', `url(#${id})`);
  while (svg.firstChild) star.append(svg.firstChild);
  const slash = document.createElementNS(ns, 'path');
  slash.setAttribute('d', 'M4 3l17 17');
  slash.setAttribute('stroke-width', '1.8');
  svg.append(mask, star, slash);
  return svg;
}

// 把记住的输入框内容写回去，光标放到末尾。写不进去（找不到输入框）返回 false
function restoreState(stateJson) {
  const api = composerApi();
  if (!api) return false;
  try {
    api.setEditorStateJson(stateJson);
  } catch {
    return false;
  }
  caretToEnd();
  return true;
}

// 撤销记录按会话分，按的是会话面板上的会话编号。新会话（还没发出第一条消息）的
// 面板编号是固定的 draft；面板上没有可认的编号时退回 currentSessionId 的取法
function undoScopeKey() {
  const pane = document.querySelector('[data-session-id]');
  const id = pane ? pane.getAttribute('data-session-id') : '';
  if (id && /^(?:sess|session)_/.test(id)) return id;
  if (id === DRAFT_SCOPE) return DRAFT_SCOPE;
  return currentSessionId();
}

// 侧边栏里现在有哪些会话
function sidebarSessionIds() {
  const out = [];
  for (const row of document.querySelectorAll('[data-task-item-key]')) {
    const id = sessionIdOfRow(row.getAttribute('data-task-item-key'));
    if (id) out.push(id);
  }
  return out;
}

// 每次扫描时看一眼会话换没换。从新会话换到某个会话时：这个会话是新会话发出第一条
// 消息变成的，新会话里记下的那几步跟过去；是用户放下新会话点开的别的会话，那几步
// 留在新会话那儿（下次开新会话还能退）
function syncUndoScope() {
  const scope = undoScopeKey();
  const prev = undoScopeSeen;
  undoScopeSeen = scope;
  if (prev !== DRAFT_SCOPE || scope === DRAFT_SCOPE) return;
  // 面板还没换成正式的会话编号：先不动，等下一次扫描
  if (!/^(?:sess|session)_/.test(scope)) { undoScopeSeen = prev; return; }
  const known = draftKnownSessions;
  draftKnownSessions = null;
  if (known && draftRecordsFollow(scope, known)) undoHistory.move(DRAFT_SCOPE, scope);
}

// 撤销最近一次增强：退一步，把那次增强之前的输入框内容放回去（输入框里现有的
// 内容被替换，按 Ctrl+Z 能找回）。只退当前会话里记下的；小条还在的话一并关掉
function undoLastEnhance() {
  const L = t();
  const scope = undoScopeKey();
  const state = undoHistory.pop(scope);
  if (state === null) return;
  if (!restoreState(state)) {
    // 没写回去：这一步放回去，别把它丢了
    undoHistory.push(scope, state);
    showToast(L.peNoEditor, 'error');
    return;
  }
  closeUndoBar();
  injectButton();
}

// “撤销增强提示词”按钮放在增强按钮左边，当前会话里做过增强才出现，都撤销完了就
// 撤掉。外观克隆增强按钮，图标换成带禁止线的四角星
function placeUndoButton() {
  if (!btn) return;
  if (undoHistory.count(undoScopeKey()) === 0) {
    undoBtn?.remove();
    undoBtn = null;
    return;
  }
  const existing = document.querySelector(`[data-zcodepro-item="${UNDO_ITEM}"]`);
  if (existing && existing.parentElement === btn.parentElement && existing.nextSibling === btn) {
    undoBtn = existing;
    return;
  }
  existing?.remove();
  const L = t();
  undoBtn = makeToolbarButton(btn, true, UNDO_ITEM, L.peUndoBtnTitle, sparklesOffSvg('size-4'), undoLastEnhance);
  btn.parentElement.insertBefore(undoBtn, btn);
}

// 找到按钮该在的位置并把按钮放进去。已经在位就不动（避免每次扫描都重建）
function injectButton() {
  syncUndoScope();
  const voice = document.querySelector(VOICE_SEL);
  // 回合进行中发送按钮会换成停止按钮（位置相同），两个都认
  const send = document.querySelector(SEND_SEL) || document.querySelector(STOP_SEL);
  const anchor = voice ? voice.parentElement : send;   // 语音按钮外面有一层录音时会展开的容器，放在容器左侧
  if (!enabled) {
    btn?.remove();
    btn = null;
    undoBtn?.remove();
    undoBtn = null;
    return;
  }
  // 两个按钮都不在（输入框整体重画的那一瞬）：已有的按钮先留着，下一轮再对位置
  if (!anchor || !anchor.parentElement) return;
  const existing = document.querySelector(`[data-zcodepro-item="${ITEM}"]`);
  if (existing && existing.parentElement === anchor.parentElement && existing.nextSibling === anchor) {
    btn = existing;
    refreshDisabled();
    placeUndoButton();
    return;
  }
  existing?.remove();
  const next = voice
    ? makeButton(voice, true)
    : makeButton(send, false);
  anchor.parentElement.insertBefore(next, anchor);
  btn = next;
  refreshDisabled();
  placeUndoButton();
}

// 替换、撤销之后把光标放到输入框最后：恢复的内容不带光标位置，光标会停在开头，
// 接着打字就插到最前面去了。这里直接设置页面的选区，编辑器会跟着同步
function caretToEnd() {
  const input = document.querySelector(INPUT_SEL);
  if (!input || !input.lastChild) return;
  const range = document.createRange();
  range.selectNodeContents(input.lastChild);
  range.collapse(false);
  const sel = window.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  sel.addRange(range);
}

async function runEnhance() {
  const L = t();
  if (busy) return;
  const draft = readDraft();
  if (!draft) { showToast(L.peNoEditor, 'error'); return; }
  if (draft.unsupported) { showToast(L.peUnsupported, 'error'); return; }
  if (!draft.plain.trim()) return;
  // 全文（含开头引用）里已经有的记号字符不能再用
  const all = flattenComposerState(draft.orig);
  const mark = MARKS.find(([o, c]) => !partsText(all).includes(o) && !partsText(all).includes(c));
  if (!mark) { showToast(L.peUnsupported, 'error'); return; }
  const { text, mentions } = markMentions(draft.rest, mark);
  if (text.trim().length > MAX_TEXT) { showToast(L.peTooLong, 'error'); return; }
  busy = true;
  setBusy(true);
  refreshDisabled();
  const api = draft.api;
  const before = JSON.stringify(draft.orig);
  const sessId = currentSessionId();
  // 撤销记录按会话分，不用 sessId：新会话还没有会话编号时它取到的是别的会话
  const scope = undoScopeKey();
  try {
    const res = await rpc('/prompt-enhance/run', {
      method: 'POST',
      body: {
        text: text.trim(),
        locale: uiLocale(),
        sessId,
        modelValue: currentModelValue(),
        mentions: mentions.map((n) => n.markdown),
        mark: MARKS.indexOf(mark),
      },
    }).catch(() => null);
    if (!res || !res.ok) { showToast(errText(res) || L.failed, 'error'); return; }
    // 模型判定不需要增强：输入框不动。提示用固定的一句，不显示模型的原话（它的说法常带
    // “发给我”这种口吻，容易被读成应用在向用户要问题）
    if (res.skipped) { showToast(L.peNotNeeded, 'info'); return; }
    // 等待期间输入框已经换了内容（或换了会话）：不替换
    const now = composerApi();
    let same = undoScopeKey() === scope && now === api;
    if (same) {
      try { same = JSON.stringify(api.getEditorState().toJSON()) === before; } catch { same = false; }
    }
    if (!same) { showToast(L.peChanged, 'warning'); return; }
    const rewritten = String(res.rewritten || '').trim();
    if (!rewritten || !marksIntact(rewritten, mentions.length, mark)) { showToast(L.peMentionLost, 'error'); return; }
    api.setEditorStateJson(JSON.stringify(buildComposerState(draft.orig, draft.head, rewritten, mentions, mark)));
    caretToEnd();
    // 增强前的内容记一步，之后在工具栏的撤销按钮里还能退回来
    undoHistory.push(scope, before);
    // 在新会话里：记下侧边栏现在有哪些会话，之后用它判断新会话变成了哪一个
    if (scope === DRAFT_SCOPE) draftKnownSessions = sidebarSessionIds();
    showUndoBar(before, scope, String(res.note || ''));
    injectButton();
  } finally {
    busy = false;
    setBusy(false);
    refreshDisabled();
  }
}

// 撤销小条：贴在输入框上方（fixed 定位，按输入框位置算，不往官方的输入框节点里
// 塞东西——那些节点会被 React 重渲染带走）。左边是模型给的说明，全文显示；右边
// “撤销”。5 秒后消失，鼠标停在小条上时不消失、移开后接着计时；输入框空了（发送
// 或清空）立刻消失。小条没了不影响撤销：那一步还记在 undoHistory 里
// （origJson 是这次增强之前输入框内容的 JSON）
function showUndoBar(origJson, scope, note) {
  closeUndoBar();
  const L = t();
  const bar = h('div', {
    'data-zcodepro-pe-bar': '',
    role: 'status',
    style: 'position:fixed;z-index:2147482900;box-sizing:border-box;display:flex;align-items:center;gap:12px;'
      + 'padding:8px 8px 8px 12px;border-radius:12px;border:1px solid var(--color-border, #3f3f46);'
      + 'background:var(--color-popover, #1f1f23);color:var(--color-foreground, #eee);font-size:13px;line-height:1.5;'
      + 'box-shadow:0 4px 24px rgba(0,0,0,.4);animation:zcodepro-fade-in .18s ease;',
  },
    // 说明全文显示，不截断；特别长时（高过视口的四成）在小条里滚动看。
    // 文字都在页面上了，鼠标移上不再弹提示框
    h('span', {
      style: 'flex:1;min-width:0;max-height:40vh;overflow-y:auto;opacity:.85;overflow-wrap:anywhere;',
    }, note || L.peDone),
    h('button', {
      type: 'button',
      style: 'flex:none;cursor:pointer;border-radius:8px;padding:4px 12px;background:transparent;'
        + 'border:1px solid var(--color-border, #666);color:inherit;font-size:12px;',
      // 点击不抢输入框的焦点，撤销后光标还留在输入框里
      onMousedown: (e) => e.preventDefault(),
      onClick: () => {
        // 用户已经换了会话：原文是另一个会话的草稿，不往这里放（记下的那一步留着，
        // 工具栏的撤销按钮还能退）。没换会话就退一步，同工具栏的撤销按钮
        if (undoScopeKey() === scope && restoreState(origJson)) undoHistory.pop(scope);
        closeUndoBar();
        injectButton();
      },
    }, L.peUndo));
  document.body.append(bar);
  // 剩余停留时间：鼠标停在小条上时暂停计时，移开后从剩下的时间接着算
  const entry = { bar, timer: 0, tick: 0, remain: BAR_TTL_MS, deadline: 0 };
  undoBar = entry;
  const startTimer = () => {
    entry.deadline = Date.now() + entry.remain;
    entry.timer = setTimeout(() => closeUndoBar(), entry.remain);
  };
  bar.addEventListener('mouseenter', () => {
    clearTimeout(entry.timer);
    entry.remain = Math.max(0, entry.deadline - Date.now());
  });
  bar.addEventListener('mouseleave', () => { if (undoBar === entry) startTimer(); });
  startTimer();
  entry.tick = setInterval(() => {
    if (!bar.isConnected) { closeUndoBar(); return; }
    // 换了会话：小条是上一个会话增强的说明，不留在别的会话里
    if (undoScopeKey() !== scope) { closeUndoBar(); return; }
    positionBar(bar);
    const input = document.querySelector(INPUT_SEL);
    if (input && !composerText(input).trim()) closeUndoBar();
  }, BAR_TICK_MS);
  positionBar(bar);
}

function positionBar(bar) {
  const box = document.querySelector(COMPOSER_BOX_SEL) || document.querySelector(COMPOSER_SEL);
  if (!box) return;
  const r = box.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return;
  const width = Math.min(r.width, 640);
  bar.style.left = `${Math.round(r.left)}px`;
  bar.style.width = `${Math.round(width)}px`;
  bar.style.bottom = `${Math.max(8, Math.round(window.innerHeight - r.top + 6))}px`;
}

function closeUndoBar() {
  if (!undoBar) return;
  clearTimeout(undoBar.timer);
  clearInterval(undoBar.tick);
  undoBar.bar.remove();
  undoBar = null;
}

export function startPromptEnhance() {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  const applyConfig = (cfg) => {
    enabled = !cfg || !cfg.promptEnhance || cfg.promptEnhance.button !== false;
    injectButton();
  };
  void getConfig().then(applyConfig).catch(() => {});
  // 设置弹窗改了显示开关后立即生效
  window.addEventListener('zcodepro:config-changed', () => {
    void getConfig(true).then(applyConfig).catch(() => {});
  });

  // 输入框相关变动去抖后重新检查按钮在不在该在的位置、刷新置灰状态（流式输出的高频变动在这里滤掉）。
  // 输入框里的文字变动也要看：置灰状态跟着有没有文字走；换会话（面板上的会话编号
  // 变了）也要看：撤销按钮只在做过增强的那个会话里出现
  const COMPOSER_ANY = `${INPUT_SEL}, ${VOICE_SEL}, ${SEND_SEL}, ${COMPOSER_SEL}`;
  const inComposer = (node) => !!(node instanceof Element && node.closest && node.closest(COMPOSER_SEL));
  const relevant = (muts) => {
    for (const m of muts) {
      // 换会话：面板上的会话编号变了，撤销按钮要跟着出现或撤掉
      if (m.type === 'attributes' && m.attributeName === 'data-session-id') return true;
      if (m.type === 'childList') {
        // 变化发生的那个元素就在输入框里：加进来、删掉的都算（删掉的节点已经离开
        // 文档树，从它自己身上查不出在不在输入框里，要看它原来所在的那个元素）
        if (m.target instanceof Element && inComposer(m.target)) return true;
        for (const n of m.addedNodes) {
          if (n instanceof Element && (n.matches?.(COMPOSER_ANY) || n.querySelector?.(COMPOSER_ANY) || inComposer(n))) return true;
        }
      } else if (m.type === 'characterData') {
        if (inComposer(m.target.parentElement)) return true;
      }
    }
    return false;
  };
  let scanTimer = 0;
  const schedule = () => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = 0; injectButton(); }, SCAN_DEBOUNCE_MS);
  };
  new MutationObserver((muts) => { if (relevant(muts)) schedule(); })
    .observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-session-id'] });

  injectButton();
}
