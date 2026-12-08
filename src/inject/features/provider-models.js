// 获取供应商模型：官方 设置 → 模型设置 的“添加模型 / 编辑模型配置”弹窗里，给“模型 ID”
// 输入框右侧加一个“获取供应商模型”按钮。点按钮后由 helper 按页面上当前的 API 地址、
// API Key、API 格式向供应商查询模型列表，结果放进带搜索框的下拉；选中一项只把模型 ID
// 填进输入框，保存仍由用户自己点。
//
// 挂靠的官方结构（app.asar 渲染层）：弹窗组件 ser 里的 data-model-identity-row 那一行。
// 从模型 ID 输入框的 React props 往上能找到 ser 的 onDraftChange / onModelIdBlur（填 ID
// 走它，等同用户在输入框里打字后离开）和模型列表组件 ker 的 models（判断哪些已添加）。
// 官方改了结构、找不到这些标记时按钮不出现，其他功能不受影响。
//
// 下拉必须放在官方弹窗的内容节点里面，不能挂到 body：Radix 弹窗把焦点锁在内容节点内，
// 外面的输入框一获得焦点就会被夺回去。Esc 也要拦在 window 的捕获阶段，不然先轮到
// Radix 挂在 document 上的监听，整个弹窗会被关掉
import { h, t, rpc, getConfig, errText, isCjkLocale } from '../core.js';
import { btnSecondary, textInput } from '../ui.js';

const ROW_SEL = '[data-model-identity-row]';
const BASE_URL_TESTID = 'model-provider-base-url-input';
const API_KEY_TESTID = 'model-provider-api-key-input';
const API_FORMAT_TESTID = 'model-provider-api-format-trigger';
// 官方给每个已添加模型的那一行写的属性，值是模型 ID
const ADDED_ATTR = 'data-model-provider-model-id';
const API_FORMATS = ['anthropic-messages', 'openai-chat-completions', 'openai-responses'];
// 官方各语言的格式下拉按钮文字都是“名称 (接口路径)”，读不到 React props 时按路径认格式
const FORMAT_BY_PATH = [['/v1/messages', 'anthropic-messages'], ['/chat/completions', 'openai-chat-completions'], ['/responses', 'openai-responses']];
// helper 那边整次查询最多 15 秒，这里多留 10 秒；到点还没回音按获取失败处理
const HELPER_TIMEOUT_MS = 25000;
// 模型 ID 那一行改成两列网格：官方那一格（标签 + 输入框）占满剩余宽度，按钮靠右与
// 输入框下沿对齐；失败提示独占下一行。官方这一行原本没有内联样式
const ROW_STYLE = {
  display: 'grid',
  'grid-template-columns': 'minmax(0, 1fr) auto',
  'column-gap': '8px',
  'row-gap': '0',
  'align-items': 'end',
};
// 下拉与模型 ID 那一行的间距，以及下拉高度的上下限
const POP_GAP = 6;
const POP_MIN_H = 160;
const POP_MAX_H = 380;
const POP_MARGIN = 8;

let installed = false;
let enabled = true; // helper features.modelListFetch（默认开）
const states = new WeakMap(); // 模型 ID 那一行元素 → 这个弹窗的状态
const mounted = new Set(); // 已加按钮的状态；功能关闭时逐个撤掉
let scanTimer = null;

// 从元素出发沿 React fiber 往上找第一组满足条件的 props
function findPropOwner(el, match) {
  if (!(el instanceof Element)) return null;
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  if (!key) return null;
  let fiber = el[key];
  for (let i = 0; fiber && i < 80; i += 1) {
    const props = fiber.memoizedProps;
    if (props && typeof props === 'object' && match(props)) return props;
    fiber = fiber.return;
  }
  return null;
}

// 弹窗组件 ser 的 props：改草稿与模型 ID 失焦的处理都在上面
function dialogProps(input) {
  return findPropOwner(input, (p) => typeof p.onDraftChange === 'function' && p.draft && typeof p.draft === 'object');
}

export function apiFormatFromText(text) {
  const s = String(text || '');
  const hit = FORMAT_BY_PATH.find(([path]) => s.includes(path));
  return hit ? hit[1] : '';
}

// 页面上当前选中的 API 格式：先读格式下拉的 React props，读不到时按按钮文字里的路径认
function readApiFormat() {
  const trigger = document.querySelector(`[data-testid="${API_FORMAT_TESTID}"]`);
  if (!trigger) return '';
  const props = findPropOwner(trigger, (p) => API_FORMATS.includes(p.value));
  return props ? props.value : apiFormatFromText(trigger.textContent);
}

// 页面上当前的连接信息（含还没保存的修改）。页面上没有密钥输入框的是账号登录类
// 供应商，这类供应商不提供获取。key 把三项连成一个字符串，用来发现其中任一项改过
function readConnection() {
  const baseUrlEl = document.querySelector(`[data-testid="${BASE_URL_TESTID}"]`);
  const keyEl = document.querySelector(`[data-testid="${API_KEY_TESTID}"]`);
  const baseUrl = baseUrlEl && typeof baseUrlEl.value === 'string' ? baseUrlEl.value.trim() : '';
  const apiKey = keyEl && typeof keyEl.value === 'string' ? keyEl.value.trim() : '';
  const apiFormat = readApiFormat();
  return {
    baseUrl,
    apiKey,
    apiFormat,
    available: !!keyEl,
    ready: !!baseUrl && !!apiKey && !!apiFormat,
    key: JSON.stringify([baseUrl, apiKey, apiFormat]),
  };
}

// 这家供应商已经添加的模型 ID：模型列表组件 ker 的 models；读不到时按页面上模型行的属性认
function addedModelIds(input) {
  const ids = new Set();
  const owner = findPropOwner(input, (p) => typeof p.providerId === 'string' && Array.isArray(p.models));
  if (owner) {
    for (const m of owner.models) {
      if (m && typeof m.modelId === 'string') ids.add(m.modelId);
    }
  }
  if (!ids.size) {
    for (const el of document.querySelectorAll(`[${ADDED_ATTR}]`)) ids.add(el.getAttribute(ADDED_ATTR) || '');
  }
  return ids;
}

// 下拉里展示的顺序：先按搜索词过滤（模型 ID 与显示名称不分大小写匹配），再按模型 ID
// 不分大小写排序，已添加的模型排到最后
export function arrangeModels(list, addedIds, query = '') {
  const q = String(query || '').trim().toLowerCase();
  const hit = list.filter((m) => !q || m.id.toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q));
  const cmp = (a, b) => {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : (a < b ? -1 : a > b ? 1 : 0);
  };
  return hit
    .map((m, i) => ({ m, i }))
    .sort((a, b) => (addedIds.has(a.m.id) ? 1 : 0) - (addedIds.has(b.m.id) ? 1 : 0) || cmp(a.m.id, b.m.id) || a.i - b.i)
    .map((x) => x.m);
}

// 失败原因的文字。要带参数的三种在这里按界面语言拼；其余错误码走 errText
// （中文界面显示 helper 的中文原文，其他语言按错误码取文案）
export function failureText(res) {
  const L = t();
  const cjk = isCjkLocale();
  const code = res && res.code;
  if (code === 'pm-http') {
    const detail = res && res.detail ? `${cjk ? '（' : ' ('}${res.detail}${cjk ? '）' : ')'}` : '';
    return L.pmErrHttp.replace('{status}', String((res && res.status) || '?')) + detail;
  }
  if (code === 'pm-timeout') return L.pmErrTimeout.replace('{sec}', String((res && res.detail) || 15));
  if (code === 'pm-network') return L.pmErrNetwork.replace('{err}', (res && (res.detail || res.error)) || '');
  if (code === 'pm-not-list' || code === 'pm-invalid-request') return errText(res) || L.pmErrNotList;
  return res && res.error ? `${L.pmErrGeneric}${cjk ? '：' : ': '}${res.error}` : L.pmErrGeneric;
}

function requestModels(conn) {
  let timer = null;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false }), HELPER_TIMEOUT_MS);
  });
  return Promise.race([
    rpc('/provider-models', {
      method: 'POST',
      body: { baseUrl: conn.baseUrl, apiKey: conn.apiKey, apiFormat: conn.apiFormat },
    }),
    guard,
  ]).finally(() => clearTimeout(timer));
}

function stateOf(row) {
  let st = states.get(row);
  if (!st) {
    st = {
      row,
      input: null,
      btn: null,
      errorEl: null,
      error: null, // helper 的失败响应；没有失败时为 null
      list: null, // 供应商模型列表；没取到过为 null
      conn: '', // 当前列表或报错对应的连接信息（readConnection().key）
      truncated: false,
      loading: false,
      reqId: 0,
      skipOpen: false, // 获取期间用户把下拉关掉了：结果回来后不再自动展开
      added: new Set(),
      dropdown: null,
    };
    states.set(row, st);
  }
  return st;
}

function closeDropdown(st) {
  const d = st.dropdown;
  if (!d) return;
  st.dropdown = null;
  if (st.loading) st.skipOpen = true;
  // 焦点还在下拉里时先还给模型 ID 输入框：直接移除节点的话焦点会掉到页面上
  if (d.pop.contains(document.activeElement)) {
    try { st.input?.focus(); } catch { /* ignore */ }
  }
  d.pop.remove();
  document.removeEventListener('mousedown', d.onDown, true);
}

function teardown(st) {
  closeDropdown(st);
  st.error = null;
  st.list = null;
  st.conn = '';
  st.loading = false;
  st.btn?.remove();
  st.btn = null;
  st.errorEl?.remove();
  st.errorEl = null;
  for (const prop of Object.keys(ROW_STYLE)) st.row.style.removeProperty(prop);
  mounted.delete(st);
}

function renderError(st) {
  st.errorEl?.remove();
  st.errorEl = null;
  if (!st.error) return;
  st.errorEl = h('div', { class: 'zcodepro-pm-error', role: 'alert' }, failureText(st.error));
  st.row.append(st.errorEl);
}

// 按钮的文字与可用状态。每次都重新读页面上的连接信息：API 地址、API Key、API 格式
// 任一项改过，上次的列表与报错就对不上了，在这里作废
function refreshButton(st) {
  const btn = st.btn;
  if (!btn) return;
  const L = t();
  const conn = readConnection();
  if (st.conn && st.conn !== conn.key) {
    st.conn = '';
    st.list = null;
    st.truncated = false;
    if (st.error) {
      st.error = null;
      renderError(st);
    }
    closeDropdown(st);
  }
  btn.style.display = conn.available ? '' : 'none';
  const hint = !conn.baseUrl || !conn.apiKey ? L.pmNeedConn : (!conn.apiFormat ? L.pmNeedFormat : '');
  btn.disabled = st.loading || !!hint;
  btn.title = hint;
  // 置灰时保留指针事件，悬停才看得到 title 里的说明
  btn.style.pointerEvents = hint && !st.loading ? 'auto' : '';
  btn.textContent = st.loading ? L.pmLoading : L.pmFetch;
  matchButtonSize(st);
}

// 按钮的高度与字号跟着官方输入框走：官方这个弹窗里输入框和按钮都是 32px 高、14px 字，
// zcode-pro 的次级按钮默认 36px 高、12px 字，放在这一行会高出一截
function matchButtonSize(st) {
  const { btn, input } = st;
  if (!btn || !input) return;
  const height = input.offsetHeight;
  if (height) btn.style.height = `${height}px`;
  btn.style.fontSize = getComputedStyle(input).fontSize || '';
  btn.style.padding = '0 12px';
}

// 把下拉摆到模型 ID 那一行下方。下拉放在官方弹窗的节点里面（见文件头的说明），弹窗
// 自带 overflow-clip，伸出弹窗范围的部分会被裁掉，所以上下左右都按弹窗的可视范围算：
// 下方放不下最小高度而上方更宽裕时向上展开
function positionPop(st) {
  const d = st.dropdown;
  if (!d) return;
  const r = st.row.getBoundingClientRect();
  const box = st.row.closest('[role="dialog"]')?.getBoundingClientRect();
  const limitTop = box ? Math.max(POP_MARGIN, Math.round(box.top) + POP_MARGIN) : POP_MARGIN;
  const limitBottom = Math.min(window.innerHeight - POP_MARGIN, Math.round((box ? box.bottom : window.innerHeight) - POP_MARGIN));
  const limitLeft = box ? Math.round(box.left) + POP_MARGIN : POP_MARGIN;
  const limitRight = box ? Math.round(box.right) - POP_MARGIN : window.innerWidth - POP_MARGIN;
  const width = Math.min(limitRight - limitLeft, Math.max(260, Math.round(r.width)));
  const below = limitBottom - Math.round(r.bottom) - POP_GAP;
  const above = Math.round(r.top) - POP_GAP - limitTop;
  const up = below < POP_MIN_H && above > below;
  const height = Math.max(Math.min(POP_MIN_H, Math.max(below, above)), Math.min(POP_MAX_H, up ? above : below));
  const left = Math.max(limitLeft, Math.min(Math.round(r.left), limitRight - width));
  d.up = up;
  d.pop.style.width = `${width}px`;
  d.pop.style.maxHeight = `${height}px`;
  // 向上展开时下沿要贴着那一行，高度定死；向下展开时只限最大高度，条数少就只占实际高度
  d.pop.style.height = up ? `${height}px` : '';
  // 先把下拉摆到视口左上角再量它的实际位置：弹窗如果带 transform 这类属性，fixed 定位
  // 会以弹窗为参照，量出来的差值就是参照点的偏移，补回去即可
  d.pop.style.left = '0px';
  d.pop.style.top = '0px';
  const at = d.pop.getBoundingClientRect();
  const y = up ? Math.round(r.top) - POP_GAP - height : Math.round(r.bottom) + POP_GAP;
  d.pop.style.left = `${left - Math.round(at.left)}px`;
  d.pop.style.top = `${y - Math.round(at.top)}px`;
}

function renderItem(st, model) {
  const L = t();
  const item = h('div',
    { class: 'zcodepro-pm-item', role: 'option', 'data-id': model.id, 'aria-selected': 'false' },
    h('span', { class: 'zcodepro-pm-id' }, model.id));
  if (model.name) item.append(h('span', { class: 'zcodepro-pm-name' }, model.name));
  if (st.added.has(model.id)) item.append(h('span', { class: 'zcodepro-pm-tag' }, L.pmAdded));
  // 按下时不抢走搜索框的焦点，键盘上下键接着可用
  item.addEventListener('mousedown', (e) => e.preventDefault());
  item.addEventListener('click', () => choose(st, model.id));
  return item;
}

function highlightActive(st) {
  const d = st.dropdown;
  if (!d) return;
  const els = d.listBox.children;
  for (const el of els) {
    el.dataset.active = 'false';
    el.setAttribute('aria-selected', 'false');
  }
  const el = els[d.active];
  if (!el) return;
  el.dataset.active = 'true';
  el.setAttribute('aria-selected', 'true');
  el.scrollIntoView({ block: 'nearest' });
}

function renderList(st) {
  const d = st.dropdown;
  if (!d) return;
  const L = t();
  d.listBox.replaceChildren();
  d.items = [];
  if (st.loading) {
    d.listBox.append(h('div', { class: 'zcodepro-pm-msg' }, L.pmLoading));
  } else if (st.list) {
    const items = arrangeModels(st.list, st.added, d.query);
    if (!items.length) {
      d.listBox.append(h('div', { class: 'zcodepro-pm-msg' }, st.list.length ? L.pmNoMatch : L.pmEmpty));
    } else {
      d.items = items;
      for (const m of items) d.listBox.append(renderItem(st, m));
    }
  }
  d.foot.replaceChildren();
  if (!st.loading) {
    if (st.truncated && st.list) d.foot.append(h('span', { class: 'zcodepro-pm-note' }, L.pmTruncated.replace('{n}', String(st.list.length))));
    d.foot.append(h('button', {
      type: 'button',
      class: 'zcodepro-btn-sm zcodepro-pm-refresh',
      onclick: () => {
        const conn = readConnection();
        if (conn.ready) void load(st, conn);
      },
    }, L.pmRefresh));
  }
  if (d.active >= d.items.length) d.active = d.items.length - 1;
  highlightActive(st);
}

function openDropdown(st) {
  if (st.dropdown) return;
  const L = t();
  st.skipOpen = false;
  st.added = addedModelIds(st.input);
  // 放进官方弹窗的内容节点里（见文件头的说明）；找不到时才退到 body
  const host = st.row.closest('[role="dialog"]') || document.body;
  const search = textInput({ placeholder: L.pmSearchPh, autofocus: false });
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-expanded', 'true');
  search.setAttribute('aria-label', L.pmSearchPh);
  search.setAttribute('autocomplete', 'off');
  search.setAttribute('spellcheck', 'false');
  const listBox = h('div', { class: 'zcodepro-pm-list', role: 'listbox' });
  const foot = h('div', { class: 'zcodepro-pm-foot' });
  const pop = h('div', { class: 'zcodepro-pm-pop' }, h('div', { class: 'zcodepro-pm-search' }, search), listBox, foot);
  const d = { pop, search, listBox, foot, query: '', active: -1, items: [], onDown: null };
  st.dropdown = d;
  host.append(pop);
  positionPop(st);
  search.addEventListener('input', () => {
    d.query = search.value;
    d.active = -1;
    renderList(st);
  });
  search.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    if (!d.items.length) return;
    if (e.key === 'Enter') {
      // 没有用方向键选过时不替用户挑第一个，回车只保留给用户明确选中的那一项
      if (d.active < 0) return;
      e.preventDefault();
      choose(st, d.items[d.active].id);
      return;
    }
    e.preventDefault();
    const n = d.items.length;
    d.active = e.key === 'ArrowDown' ? (d.active + 1) % n : (d.active - 1 + n) % n;
    highlightActive(st);
  });
  // 稍后再挂外部点击的监听：这次点击还在往上传，立刻挂上会把刚打开的下拉当场关掉
  const onDown = (e) => {
    if (st.dropdown !== d) return;
    if (d.pop.contains(e.target) || st.btn?.contains(e.target)) return;
    closeDropdown(st);
  };
  d.onDown = onDown;
  setTimeout(() => {
    if (st.dropdown === d) document.addEventListener('mousedown', onDown, true);
  }, 0);
  renderList(st);
  search.focus();
}

function setNativeValue(el, text) {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set.call(el, text);
  } else {
    el.textContent = text;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

// 选中一个模型：只把模型 ID 填进输入框，不点保存
function choose(st, id) {
  closeDropdown(st);
  const props = dialogProps(st.input);
  if (props) {
    try {
      // 与用户在输入框里打字后离开是同一条路径：改草稿，再走官方的失焦处理
      props.onDraftChange({ idValue: id });
      if (typeof props.onModelIdBlur === 'function') props.onModelIdBlur();
      return;
    } catch { /* 官方回调抛错时退回直接改输入框的值 */ }
  }
  setNativeValue(st.input, id);
}

async function load(st, conn) {
  const reqId = (st.reqId = st.reqId + 1);
  st.skipOpen = false;
  st.loading = true;
  st.error = null;
  renderError(st);
  refreshButton(st);
  if (st.dropdown) renderList(st);
  else openDropdown(st);
  const res = await requestModels(conn);
  // 等待期间又发起了一次获取，这次的结果不要了
  if (st.reqId !== reqId) return;
  st.loading = false;
  if (!st.row.isConnected || !mounted.has(st)) return;
  if (res && res.ok && Array.isArray(res.models)) {
    st.list = res.models.filter((m) => m && typeof m.id === 'string' && m.id);
    st.truncated = res.truncated === true;
    st.conn = conn.key;
    if (st.dropdown) renderList(st);
    else if (!st.skipOpen) openDropdown(st);
  } else {
    st.list = null;
    st.truncated = false;
    st.conn = conn.key;
    st.error = res || {};
    closeDropdown(st);
    renderError(st);
  }
  st.skipOpen = false;
  refreshButton(st);
}

function onButtonClick(st) {
  if (!enabled || st.loading) return;
  if (st.dropdown) {
    closeDropdown(st);
    return;
  }
  const conn = readConnection();
  if (!conn.ready) return;
  // 连接信息没变时用上次取到的列表，不再发请求
  if (st.list && st.conn === conn.key) openDropdown(st);
  else void load(st, conn);
}

function mount(row) {
  const st = stateOf(row);
  const input = row.querySelector('input');
  // 模型 ID 只读的是官方内置模型；拿不到弹窗回调时也加不了按钮
  if (!input || input.readOnly || !dialogProps(input)) {
    if (st.btn) teardown(st);
    return;
  }
  st.input = input;
  // 按钮被官方的重新渲染带走时（React 不认这个外来节点），补回来
  if (st.btn && !st.btn.isConnected) {
    st.btn = null;
    mounted.delete(st);
  }
  if (!st.btn) {
    for (const [prop, value] of Object.entries(ROW_STYLE)) row.style.setProperty(prop, value);
    const btn = btnSecondary(t().pmFetch, () => onButtonClick(st));
    btn.classList.add('zcodepro-pm-btn');
    row.append(btn);
    st.btn = btn;
    mounted.add(st);
  }
  refreshButton(st);
  // 弹窗内容有增减（展开高级配置、报错文案出现）时那一行会挪位置，下拉跟着重新定位
  if (st.dropdown) positionPop(st);
}

function scan() {
  scanTimer = null;
  if (!enabled) return;
  for (const st of [...mounted]) {
    if (st.row.isConnected) continue;
    closeDropdown(st);
    mounted.delete(st);
    st.btn = null;
    st.errorEl = null;
  }
  for (const row of document.querySelectorAll(ROW_SEL)) mount(row);
}

function scheduleScan() {
  if (scanTimer) return;
  scanTimer = setTimeout(scan, 40);
}

// 先过滤再调度：弹窗那一行的出现与消失、或者按钮被官方重新渲染带走时才需要重新检查
function relevant(muts) {
  for (const m of muts) {
    for (const n of m.addedNodes) {
      if (n instanceof Element && (n.matches(ROW_SEL) || n.querySelector(ROW_SEL))) return true;
    }
    for (const n of m.removedNodes) {
      if (!(n instanceof Element)) continue;
      if (n.matches(ROW_SEL) || n.querySelector(ROW_SEL)) return true;
      if (n.matches('.zcodepro-pm-btn') || n.querySelector('.zcodepro-pm-btn')) return true;
    }
  }
  return false;
}

function onPageInput(e) {
  if (!enabled || !(e.target instanceof Element)) return;
  const id = e.target.getAttribute('data-testid');
  if (id !== BASE_URL_TESTID && id !== API_KEY_TESTID) return;
  for (const st of mounted) refreshButton(st);
}

// Esc 只关下拉、不关官方弹窗：在 window 的捕获阶段拦下，不再往 Radix 的 document 监听传
function onKeyCapture(e) {
  if (!enabled || e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
  for (const st of mounted) {
    if (!st.dropdown) continue;
    e.stopPropagation();
    e.preventDefault();
    closeDropdown(st);
    return;
  }
}

// 弹窗内容滚动、窗口缩放后那一行挪了位置：下拉跟着重新定位；那一行已经滚出弹窗的
// 可视范围时收起下拉（摆到哪儿都会被裁掉大半）
function repositionAll() {
  for (const st of mounted) {
    if (!st.dropdown) continue;
    const r = st.row.getBoundingClientRect();
    const box = st.row.closest('[role="dialog"]')?.getBoundingClientRect();
    const top = box ? box.top : 0;
    const bottom = box ? box.bottom : window.innerHeight;
    if (r.bottom < top || r.top > bottom) closeDropdown(st);
    else positionPop(st);
  }
}

function applyEnabled() {
  if (enabled) {
    scan();
    return;
  }
  clearTimeout(scanTimer);
  scanTimer = null;
  for (const st of [...mounted]) teardown(st);
}

export function startProviderModels() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  void getConfig()
    .then((cfg) => {
      enabled = cfg.features ? cfg.features.modelListFetch !== false : true;
      applyEnabled();
    })
    .catch(() => {});
  window.addEventListener('zcodepro:config-changed', () => {
    void getConfig(true)
      .then((cfg) => {
        const next = cfg.features ? cfg.features.modelListFetch !== false : true;
        if (next === enabled) return;
        enabled = next;
        applyEnabled();
      })
      .catch(() => {});
  });
  new MutationObserver((muts) => { if (enabled && relevant(muts)) scheduleScan(); })
    .observe(document.body, { childList: true, subtree: true });
  document.addEventListener('input', onPageInput, true);
  window.addEventListener('keydown', onKeyCapture, true);
  window.addEventListener('resize', repositionAll);
  // scroll 不冒泡，捕获阶段才听得到弹窗内容与下拉里列表的滚动
  document.addEventListener('scroll', repositionAll, true);
}
