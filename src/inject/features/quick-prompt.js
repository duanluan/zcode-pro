// 快捷提示词：输入框敲触发符（默认 %，可改）弹出预设提示词列表，回车/点击选中，
// 正文替换掉触发符与筛选词插入光标处。外观与交互照 ZCode 客户端的 MentionPanel
// 搬（zcode-client packages/ui/src/mentions/，见 docs/adr/0009）：弹窗贴输入框圆角
// 盒子上方同宽、行高 32、上下键循环、Enter/Tab 选中、Esc 关闭且同词不重开、删字到
// 空回全列表、hover 不抢键盘选中、鼠标按下即选中且焦点回输入框。
// 触发规则与客户端一致：触发符前必须是输入框开头或空白（50% 这类单位写法不触发）。

import { t, rpc, getConfig, h } from '../core.js';
import { ensureStyle } from '../ui.js';
import { flattenComposerState } from './prompt-enhance.js';

const INPUT_SEL = '[data-testid="v4-composer-input"]';
// 客户端自己占的触发符（@ 文件/插件/会话、# 会话、$ 技能、/ 斜杠命令、¥ 是 $ 的别名），
// 快捷提示词的筛选词到这些字符为止（它们会唤起客户端自己的弹窗）
const RESERVED_CHARS = '@#$¥￥/';
const LIST_MAX_HEIGHT_PX = 224; // 照客户端 max-h-56
const DISPLAY_CAP = 200;

// ———— 触发解析（纯函数，测试直接取用）————

function escapeRe(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 在触发符类字符前加反斜杠（放进字符类用）
function escapeClass(ch) {
  return ch.replace(/[\\\]\-^]/g, '\\$&');
}

// 文本尾部匹配"（开头或空白）+ 触发符 + 筛选词"；返回 { query } 或 null。
// 筛选词不含空白、触发符和客户端触发符——遇到它们弹窗关闭（客户端会接走）
export function matchQuickPromptToken(textBefore, trigger) {
  if (typeof textBefore !== 'string' || typeof trigger !== 'string' || !trigger) return null;
  const qClass = `[^\\s${escapeClass(trigger)}${escapeClass(RESERVED_CHARS)}]`;
  const re = new RegExp(`(^|\\s)(${escapeRe(trigger)})(${qClass}*)$`);
  const m = re.exec(textBefore);
  return m ? { query: m[3] } : null;
}

// 触发符 + 筛选词一起占的字符数（替换区间长度）
export function quickPromptTokenLength(query) {
  return 1 + String(query || '').length;
}

// ———— 光标前文本与替换区间（DOM 行走）————

// 光标前的文本：Lexical 顶层块（段落）按 \n 拼接，块内按文本节点顺序走到光标。
// 选区非折叠或光标不在输入框里返回 null
function textBeforeCaret(root) {
  const sel = getSelection();
  if (!sel || !sel.rangeCount || !sel.isCollapsed) return null;
  let node = sel.anchorNode;
  const offset = sel.anchorOffset;
  if (!node || !root.contains(node)) return null;
  // 光标直接落在根上：取 offset 之前的顶层块
  if (node === root) {
    const parts = [];
    for (let i = 0; i < offset && i < root.childNodes.length; i += 1) parts.push(root.childNodes[i].textContent || '');
    return parts.join('\n');
  }
  // 找 node 所在的顶层块
  let block = node;
  while (block.parentElement && block.parentElement !== root) block = block.parentElement;
  const parts = [];
  for (let cur = root.firstChild; cur && cur !== block; cur = cur.nextSibling) parts.push(cur.textContent || '');
  // 块内走到光标
  let inner = '';
  if (node.nodeType === Node.TEXT_NODE) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let cur = walker.nextNode();
    while (cur && cur !== node) { inner += cur.textContent || ''; cur = walker.nextNode(); }
    inner += (node.textContent || '').slice(0, offset);
  } else {
    // 光标落在元素节点上（空段落、<br> 等）：取 offset 之前的子节点文本
    for (let i = 0; i < offset && i < node.childNodes.length; i += 1) inner += node.childNodes[i].textContent || '';
  }
  parts.push(inner);
  return parts.join('\n');
}

// 从光标往回 count 个字符的替换区间（Range）；跨出当前文本节点（遇到引用卡片等
// 原子元素）就放弃返回 null，此时不替换只把弹窗关掉
// 把 textBeforeCaret 拼接文本里的全局偏移映射回 DOM 区间。比按节点+偏移存区间
// 稳：事件结束后 Lexical 常重建文本节点（选区甚至会停到元素节点上），早算好的
// 区间会指到失效节点；文本内容没变时偏移映射就不受重建影响。区间跨不出一个
// 顶层块（触发符与筛选词都不含换行）。
function rangeForTextRange(root, start, end) {
  let pos = 0;
  let startNode = null, startOff = 0;
  for (let block = root.firstChild; block; block = block.nextSibling) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      const len = (cur.textContent || '').length;
      if (!len) continue;
      if (startNode === null && pos + len >= start && start >= pos) {
        startNode = cur; startOff = start - pos;
        if (pos + len >= end) {
          const range = document.createRange();
          range.setStart(startNode, startOff);
          range.setEnd(cur, end - pos);
          return range;
        }
      } else if (startNode !== null && pos + len >= end) {
        const range = document.createRange();
        range.setStart(startNode, startOff);
        range.setEnd(cur, end - pos);
        return range;
      }
      pos += len;
    }
    pos += 1; // 顶层块之间 textBeforeCaret 用 \n 连接
  }
  return null;
}

// ———— 状态 ————

let installed = false;
let featureOn = true;
let cfg = { trigger: '%', prompts: [] };
// 弹窗状态：query 为筛选词；open 时 items 为过滤后的提示词
let panel = null;
let openState = null; // { query, items, selectedIndex, hoveredIndex }
let dismissedSig = '';

function sigOf(query) {
  return cfg.trigger + '\u0000' + query;
}

async function loadConfig() {
  try {
    const c = await getConfig();
    featureOn = !(c && c.features && c.features.quickPrompt === false);
  } catch { /* 拿不到就按开启处理 */ }
  try {
    const r = await rpc('/quick-prompt');
    if (r && r.ok && r.config) cfg = { trigger: r.config.trigger || '%', prompts: r.config.prompts || [] };
  } catch { /* helper 不可用时保留现有配置 */ }
}

// Esc 同词判定（纯逻辑）：hasToken=false = 触发词没了（删掉/移走），Esc 记忆一并失效，
// 重敲触发词算新词要重开；同词保持关闭；换词失效并打开
export function quickPromptDecision(hasToken, sig, dismissedSig) {
  if (!hasToken) return { open: false, dismissedSig: '' };
  if (sig === dismissedSig) return { open: false, dismissedSig };
  return { open: true, dismissedSig: '' };
}

// ———— 过滤（照客户端打分：前缀 > 子串 > 英文子序列，只按名称）————

function scoreMatch(name, query) {
  const n = name.trim().toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const idx = n.indexOf(q);
  if (idx === 0) return n.length - q.length; // 前缀最优（差值小的在前）
  if (idx > 0) return 100 + idx;             // 子串次之
  if (/[^\x00-\x7f]/.test(q)) return null;    // 中文查询不走子序列
  // 子序列（仅英文）
  let j = 0;
  for (let i = 0; i < n.length && j < q.length; i += 1) if (n[i] === q[j]) j += 1;
  return j === q.length ? 200 + n.length : null;
}

// 显示名：名称为空时取正文开头（用户可以只写正文不写名称）
export function quickPromptLabel(p) {
  const name = String(p.name || '').trim();
  if (name) return name;
  return String(p.content || '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

export function filterQuickPrompts(prompts, query) {
  const q = String(query || '').trim();
  if (!q) return prompts.slice(0, DISPLAY_CAP);
  const scored = [];
  for (const p of prompts) {
    const s = scoreMatch(quickPromptLabel(p), q);
    if (s !== null) scored.push({ p, s });
  }
  scored.sort((a, b) => a.s - b.s); // 稳定排序：同分保持原序
  return scored.slice(0, DISPLAY_CAP).map((x) => x.p);
}

// ———— 弹窗渲染 ————

function ensurePanel() {
  if (panel && document.body.contains(panel)) return panel;
  panel = h('div', { class: 'zcodepro-qp-panel', style: 'display:none' });
  document.body.append(panel);
  return panel;
}

function renderPanel() {
  const el = ensurePanel();
  if (!openState) { el.style.display = 'none'; return; }
  const L = t();
  el.textContent = '';
  const list = h('div', { class: 'zcodepro-qp-list' });
  if (!openState.items.length) {
    list.append(h('div', { class: 'zcodepro-qp-empty' }, cfg.prompts.length ? L.qpPanelEmpty : L.qpPanelNoPrompts));
  }
  openState.items.forEach((p, i) => {
    const item = h('button', {
      class: 'zcodepro-qp-item'
        + (i === openState.selectedIndex ? ' zcodepro-qp-item-selected' : '')
        + (i === openState.hoveredIndex && i !== openState.selectedIndex ? ' zcodepro-qp-item-hover' : ''),
      onMousedown: (e) => {
        e.preventDefault(); // 不抢输入框焦点
        selectItem(i);
      },
      onMouseenter: () => {
        openState.hoveredIndex = i;
        renderPanel();
      },
    },
    h('span', { class: 'zcodepro-qp-name' }, quickPromptLabel(p)),
    );
    list.append(item);
  });
  el.append(list);
  el.style.display = '';
  placePanel();
  // 选中项滚进视野
  const sel = el.querySelector('.zcodepro-qp-item-selected');
  if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
}

function placePanel() {
  const el = ensurePanel();
  const input = document.querySelector(INPUT_SEL);
  if (!input) return;
  // 贴输入框圆角盒子（视觉输入区）上方同宽，照客户端 bottom-full 的贴法；
  // 上方放不下时翻到下方（auto-continue 卡片同款取锚点法）
  let anchor = null;
  for (let cur = input, i = 0; cur && i < 12; i += 1, cur = cur.parentElement) {
    if (parseFloat(getComputedStyle(cur).borderTopLeftRadius) > 4) { anchor = cur; break; }
  }
  const box = anchor || input;
  const r = box.getBoundingClientRect();
  el.style.width = r.width + 'px';
  el.style.left = Math.max(6, r.left) + 'px';
  const top = r.top - 4 - el.offsetHeight;
  if (top >= 6) {
    el.style.top = top + 'px';
  } else {
    el.style.top = (r.bottom + 4) + 'px';
  }
}

function closePanel(clearDismissed = false) {
  if (clearDismissed) dismissedSig = '';
  openState = null;
  if (panel) panel.style.display = 'none';
}

function openFor(query) {
  openState = {
    query,
    items: filterQuickPrompts(cfg.prompts, query),
    selectedIndex: 0,
    hoveredIndex: -1,
  };
  renderPanel();
}

// ———— 选中与插入 ————

async function selectItem(i) {
  if (!openState || !openState.items[i]) return;
  const p = openState.items[i];
  const input = document.querySelector(INPUT_SEL);
  const before = input ? textBeforeCaret(input) : null;
  const tokenLen = quickPromptTokenLength(openState.query);
  closePanel(true);
  if (before === null || before.length < tokenLen) return;
  // 记下触发词+筛选词原文与光标前文本长度。插入本身要放到按键/点击事件派发之外
  // 执行：在事件处理器里直接改编辑器，文本会先进 DOM、随后被 Lexical 的更新周期
  // 还原（真机实测：同一段代码在事件里插入被冲掉，在独立任务里插入能留住）。
  setTimeout(() => { void insertToken(input, before.slice(0, before.length - tokenLen), before.slice(-tokenLen), p); }, 0);
}

// 把触发词+筛选词换成提示词正文。优先走编辑器接口整份重写——官方 setText 会丢
// 引用卡片，这里照 prompt-enhance 的做法取状态 JSON 手工拼一份写回；接口不可用
// 或遇到不认识的节点时退回 execCommand 原生插入。
async function insertToken(input, headText, tokenString, p) {
  input.focus();
  // 正文后补一个空格（照客户端插入后带尾随空白），正文自带空白就不补
  const insertText = /\s$/.test(p.content) ? p.content : p.content + ' ';
  if (insertTokenBridge(input, headText, tokenString, insertText)) {
    requestAnimationFrame(() => input.focus());
    return;
  }
  const range = rangeForTextRange(input, headText.length, headText.length + tokenString.length);
  if (!range) return; // 区间跨了引用卡片之类原子元素，或触发词已不在：放弃替换，免得误删
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  try { document.execCommand('insertText', false, insertText); } catch { /* 走兜底 */ }
  // 等异步提交（Windows 上约 300ms，照 fillComposer 的做法），确认真没写进去才兜底：
  // 事件派发只作 execCommand 无产出后的兜底，早派发会双份文本
  const landed = () => (input.textContent || '').includes(p.content.slice(0, 50));
  for (let k = 0; k < 12 && !landed(); k += 1) await new Promise((r) => setTimeout(r, 50));
  if (!landed()) {
    // 兜底：走原生输入路径（Lexical 处理 beforeinput）
    input.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: insertText }));
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: insertText }));
  }
  requestAnimationFrame(() => input.focus());
}

// 编辑器接口写回：状态 JSON 里把触发词片段换成正文，引用卡片等节点原样保留。
// 找片段用「光标前文本 + 触发词」做前缀比对（前缀对不上——前面有卡片时它的
// 显示文字与状态里的量法不同——退回在文本片段里找触发词的最后一次出现）。
// 成功返回 true；状态里有不认识的节点、找不到触发词等一律返回 false 交兜底。
function insertTokenBridge(input, headText, tokenString, insertText) {
  const api = input.__zcodeLexicalInputE2E;
  if (!api || typeof api.getEditorState !== 'function' || typeof api.setEditorStateJson !== 'function') return false;
  let state = null;
  try { state = api.getEditorState().toJSON(); } catch { return false; }
  const parts = flattenComposerState(state);
  if (!parts) return false;
  // 累计纯文本找触发词所在片段：parabreak 按 \n 计（与 textBeforeCaret 的拼法一致）。
  // 触发词与筛选词是连续敲入的纯文本，整个落在一个文字片段里
  let plain = '';
  let found = -1, foundIdx = -1;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const text = part.kind === 'parabreak' ? '\n' : part.kind === 'mention' ? part.node.markdown : part.text;
    const local = headText.length - plain.length; // 光标前文本终点在本片段里的偏移
    if (part.kind === 'text' && local >= 0 && local <= text.length
      && text.slice(0, local) === headText.slice(plain.length)
      && text.slice(local, local + tokenString.length) === tokenString) {
      found = i; foundIdx = local; break;
    }
    plain += text;
  }
  if (found < 0) {
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const part = parts[i];
      if (part.kind !== 'text') continue;
      const idx = part.text.lastIndexOf(tokenString);
      if (idx >= 0) { found = i; foundIdx = idx; break; }
    }
  }
  if (found < 0) return false;
  const part = parts[found];
  const out = parts.slice(0, found);
  const head = part.text.slice(0, foundIdx);
  const tail = part.text.slice(foundIdx + tokenString.length);
  if (head) out.push({ kind: 'text', text: head });
  out.push({ kind: 'text', text: insertText });
  if (tail) out.push({ kind: 'text', text: tail });
  out.push(...parts.slice(found + 1));
  try {
    api.setEditorStateJson(JSON.stringify(stateFromParts(state, out)));
  } catch { return false; }
  // 光标放到插入正文的末尾
  const caretPos = headText.length + insertText.length;
  const range = rangeForTextRange(input, caretPos, caretPos);
  if (range) {
    range.collapse(true);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
  return true;
}

// 片段列表 → 编辑器状态 JSON（节点形状照 prompt-enhance 的 buildComposerState）。
// parabreak 开新段；文字里的 \n 变 linebreak 节点；卡片节点原样搬。
function stateFromParts(origState, parts) {
  const root = origState.root;
  const tpl = root.children.find((c) => c && c.type === 'paragraph')
    || { direction: null, format: '', indent: 0, type: 'paragraph', version: 1, textFormat: 0, textStyle: '' };
  const { children: _drop, ...paraMeta } = tpl;
  const nodesOf = (list) => {
    const nodes = [];
    for (const part of list) {
      if (part.kind === 'mention') { nodes.push({ ...part.node }); continue; }
      String(part.text).split('\n').forEach((piece, i) => {
        if (i > 0) nodes.push({ type: 'linebreak', version: 1 });
        if (piece) nodes.push({ detail: 0, format: 0, mode: 'normal', style: '', text: piece, type: 'text', version: 1 });
      });
    }
    return nodes;
  };
  const paragraphs = [];
  let cur = [];
  for (const part of parts) {
    if (part.kind === 'parabreak') { paragraphs.push({ ...paraMeta, children: nodesOf(cur) }); cur = []; }
    else cur.push(part);
  }
  paragraphs.push({ ...paraMeta, children: nodesOf(cur) });
  return { root: { ...root, children: paragraphs } };
}

// ———— 重算（每次输入/移动光标）————

function recompute() {
  if (!featureOn) { closePanel(); return; }
  const input = document.querySelector(INPUT_SEL);
  if (!input || !input.isConnected) { closePanel(); return; }
  const before = textBeforeCaret(input);
  if (before === null) {
    // 选区读不出来 ≠ 触发词没了：Lexical 重排的瞬间 anchorNode 会短暂失效，
    // 这时不动弹窗（关窗走失焦/点别处/真删掉触发词的路径）
    return;
  }
  const m = matchQuickPromptToken(before, cfg.trigger);
  const d = quickPromptDecision(!!m, m ? sigOf(m.query) : '', dismissedSig);
  dismissedSig = d.dismissedSig;
  if (!m) {
    closePanel(); // 触发词没了：关窗；Esc 记忆已失效，重敲会重开
    return;
  }
  if (!d.open) return; // Esc 后同词不重开
  if (openState && openState.query === m.query) {
    placePanel(); // 纯光标/布局变化：只跟着挪
    return;
  }
  openFor(m.query);
}

// ———— 键盘与生命周期 ————

function isComposing(e) {
  return e.isComposing || e.keyCode === 229;
}

function onKeydown(e) {
  if (!openState) return;
  if (isComposing(e)) return; // 输入法组合中的 Enter 不能抢
  const items = openState.items;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!items.length) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    openState.selectedIndex = (openState.selectedIndex + delta + items.length) % items.length;
    renderPanel();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    if (!items.length) return;
    if (!items[openState.selectedIndex]) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    selectItem(openState.selectedIndex);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopImmediatePropagation();
    dismissedSig = sigOf(openState.query);
    closePanel();
  }
}

export function startQuickPrompt() {
  if (installed) return;
  installed = true;
  try { ensureStyle(); } catch { /* 样式缺失不挡功能 */ }
  try {
    void loadConfig();
    window.addEventListener('zcodepro:config-changed', () => { void loadConfig(); });
    // 输入与光标变化都重算（照客户端 update listener 的粒度）
    document.addEventListener('input', (e) => {
      const input = document.querySelector(INPUT_SEL);
      if (!input || !(e.target === input || input.contains(e.target))) return;
      recompute();
    }, true);
    document.addEventListener('selectionchange', () => {
      const input = document.querySelector(INPUT_SEL);
      if (!input || document.activeElement !== input) { if (openState) closePanel(); return; }
      recompute();
    });
    // 失焦关窗（Tab 走、点别处都算；点弹窗项走 mousedown 的 preventDefault 不失焦）
    document.addEventListener('focusout', (e) => {
      if (!openState) return;
      const input = document.querySelector(INPUT_SEL);
      if (input && (e.target === input || input.contains(e.target))) closePanel(true);
    });
    document.addEventListener('keydown', onKeydown, true);
    // 点到弹窗外关掉；点在弹窗项上由 mousedown 处理（preventDefault 保焦点）
    document.addEventListener('mousedown', (e) => {
      if (!openState) return;
      if (panel && panel.contains(e.target)) return;
      closePanel(true);
    }, true);
    // 滚动/缩放时跟着挪
    window.addEventListener('resize', () => { if (openState) placePanel(); });
    window.addEventListener('scroll', () => { if (openState) placePanel(); }, true);
  } catch { /* 单个功能失败不影响其他 */ }
}
