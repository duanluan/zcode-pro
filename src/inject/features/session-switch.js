// 会话快捷切换：alt+z 立即切到上次使用的会话（再按切回）；按住 alt 按 x/c 打开
// MRU 弹窗前后移动高亮（x 更早 / c 更新，c 到底且还有更多时加载 5 条并选中新
// 加载的第一条），alt+e 直接打开同一弹窗（初始显示最近 10 条），alt+r 打开
// “运行中 / 运行完未查看”任务弹窗，Enter 或点击行切换，Esc / 点弹窗外取消。
// MRU（最近使用序）从注入起记录（不回填历史库，上限 50 条），
// 与侧栏展示顺序无关；当前会话靠侧栏条目的 bg-selected 类识别（实测标记），
// 事件驱动扫描（会话行增删/选中标记移动才触发）+ 低频兜底轮询——
// 点击、新建任务自动跳转等任何方式的切换都能捕捉，聊天区流式输出不产生扫描。
// 目标条目在折叠项目下时先展开项目行再点击（展开先例见 pinned-expand.js）。
// 新建任务草稿（项目内或“任务”分区）没有会话行，单独记为伪键
// <工作区路径>:__new_task__；草稿属于哪个工作区从输入框工作区按钮的
// React fiber（workspacePath）读取，切回时点对应入口的“新建任务”按钮。
// 这样会话 ↔ 新建任务、不同项目 / 任务分区的新建任务之间都能用 alt+z 来回切。
import { h, t, rpc, getConfig, DEFAULT_SHORTCUTS } from '../core.js';
import { ensureStyle, showToast } from '../ui.js';
import { findProjectRow } from './ws-rows.js';
import { wsRunningKeys } from './ws-running.js';

const MRU_LIMIT = 50;
const SCAN_DEBOUNCE_MS = 150;   // 相关 DOM 变动后的去抖，合并连续变动
const SCAN_FALLBACK_MS = 5000;  // 兜底轮询周期：仅补观察器覆盖不到的路径
const INITIAL_COUNT = 10;       // 弹窗初始渲染条数（alt+e“最近 10 条”同此）
const PAGE_SIZE = 5;            // c 到底再按时加载的条数
const UNSEEN_LIMIT = 50;
const NEW_TASK_ID = '__new_task__'; // 伪会话 id：新建任务草稿视图（项目内 / 任务分区）
const PROJECT_ROOTS_TTL_MS = 60_000; // /projects-v2 工作区→项目 id 映射的缓存时长

let mru = [];          // 会话键（data-task-item-key），最近使用的在最前
let current = null;    // 当前会话键
let titles = new Map(); // 键 → 会话标题（展示缓存；条目在 DOM 时实时读取）
let popupEl = null;    // 打开的切换弹窗（null = 未打开）
let popupList = null;  // 弹窗打开时的列表快照（null = 弹窗未打开）
let aliasesCache = {}; // 项目路径 → 别名（打开弹窗时预取，renderPopup 同步使用）
let highlight = 0;
let scanDebounce = 0;
let popupMode = 'mru';   // 'mru'：最近使用（x/c/e）；'attention'：运行中 + 未查看（r）
let visibleCount = INITIAL_COUNT;
let unseen = new Set();  // 运行结束以来未再切入查看的会话键
let lastRunKeys = null;  // 上次采样的运行键集合（用于识别“运行→结束”的转变）
// 键位（alt+字母/数字）：默认见 core.js，可在设置 → 快捷键修改；
// 设置保存时会派发 zcodepro:config-changed，这里刷新缓存
let hotkeys = { ...DEFAULT_SHORTCUTS };
let featureOn = true; // features.sessionSwitch 的同步缓存：键按下时先判再拦截
function loadHotkeys() {
  return getConfig(true).then((cfg) => {
    featureOn = !(cfg.features && cfg.features.sessionSwitch === false);
    const sc = cfg && cfg.shortcuts;
    if (sc && typeof sc === 'object') {
      for (const k of Object.keys(DEFAULT_SHORTCUTS)) {
        if (typeof sc[k] === 'string' && /^[a-z0-9]$/.test(sc[k])) hotkeys[k] = sc[k];
      }
    }
  }).catch(() => {});
}

function firstLineOf(item) {
  // 条目文本含相对时间等杂项，取首个截断类标题元素，兜底 innerText 首行
  const tEl = item.querySelector('[class*="truncate"]');
  return (tEl ? tEl.textContent : (item.innerText || '').split('\n')[0])?.trim() || '';
}

function workspaceOf(key) {
  // 键格式 <workspace_path>:<task_id>；task_id 有 sess_ 与 session_ 两种前缀
  // （新版应用为 session_），按最后一个 ':' 切（ws-running.js 同款）
  const i = key.lastIndexOf(':');
  return i > 0 ? key.slice(0, i) : key;
}

function findCurrent() {
  // 交给选择器引擎找选中行（比全表扫 className 快，语义相同）
  return document.querySelector('[data-task-item-key].bg-selected');
}

// 会话 id（键的最后一段）：同一会话的键有“权威拼键/DOM 行键”两种形态，
// unseen 的增删与当前会话比较都按 id，别按整键。入参容 null/undefined——
// current 在未知视图（面板等）里可能仍是上一次的键
const idOf = (k) => { const s = String(k || ''); return s.slice(s.lastIndexOf(':') + 1); };

// 工作区路径归一（去尾分隔符）：草稿键用归一后的路径拼，切换时两边都归一比较
const normWs = (ws) => String(ws || '').replace(/[\\/]+$/, '');
// 新建任务草稿伪键：<工作区路径>:__new_task__，与会话键同一套“前缀 + id”结构
const newTaskKeyOf = (ws) => normWs(ws) + ':' + NEW_TASK_ID;
const isNewTaskKey = (k) => idOf(k) === NEW_TASK_ID;

// 当前新建任务草稿属于哪个工作区。主面板的 data-session-id="draft" 是草稿
// 视图的稳定标记；工作区路径从输入框工作区按钮向上走 React fiber 取
// workspacePath（按钮上的文字是项目名，可能是别名/重名，不能拿来对路径）。
// 面板不可见或取不到路径时返回空串——调用方按“未知视图”处理，保持旧行为
function draftWorkspacePath() {
  const focused = document.querySelector('[data-pane-id="workspace-main"][data-focused="true"]');
  const pane = (focused && focused.querySelector('[data-testid="v4-session-pane-workspace-main"]'))
    || document.querySelector('[data-testid="v4-session-pane-workspace-main"]');
  if (!pane || pane.getAttribute('data-session-id') !== 'draft') return '';
  if (!pane.getClientRects().length) return '';
  const trig = pane.querySelector('[data-testid="composer-workspace-trigger"]');
  const fk = trig && Object.keys(trig).find((k) => k.startsWith('__reactFiber$'));
  let f = fk ? trig[fk] : null;
  for (let i = 0; f && i < 40; i++, f = f.return) {
    const p = f.memoizedProps;
    if (p && typeof p.workspacePath === 'string' && p.workspacePath.trim()) {
      return p.workspacePath.trim();
    }
  }
  return '';
}

// 当前视图键：选中的会话行优先；没有选中行时看是不是新建任务草稿。
// 返回 null = 未知视图（自动化/插件面板等），此时不记录也不改 current
function currentViewKey() {
  const row = findCurrent();
  if (row) return row.getAttribute('data-task-item-key');
  const ws = draftWorkspacePath();
  return ws ? newTaskKeyOf(ws) : null;
}

// MRU 里除当前视图外最近的一条；没有当前视图（面板等）时沿用旧行为取最近一条
function switchTarget(list, viewKey) {
  if (!viewKey) return list[0] || null;
  return list.find((k) => k !== viewKey) || null;
}

// 当前是不是停在“新建任务”草稿视图（还没发过消息）。给别的特性判断“用户手上有东西
// 被切走”用：草稿视图里没有会话行可选中，不能让调用方以为当前没有视图、空闲可切
export function inDraftView() {
  const focused = document.querySelector('[data-pane-id="workspace-main"][data-focused="true"]');
  const pane = (focused && focused.querySelector('[data-session-id]'))
    || document.querySelector('[data-session-id]');
  return Boolean(pane && pane.getAttribute('data-session-id') === 'draft' && pane.getClientRects().length);
}

// 当前新建任务草稿视图的视图键（<工作区路径>:__new_task__），不在草稿视图返回空串。
// 调用方要在切走之前记下它，切回来时交给 switchTo：草稿视图得按工作区路径定位到
// 对应项目，点那个项目的“新建任务”按钮。不能拿页面上第一个“新建任务”按钮——
// 那是侧栏里第一个项目，可能是“日报周报”之类的别的项目，切回去会落到它的草稿里
export function currentDraftKey() {
  if (!inDraftView()) return '';
  const ws = draftWorkspacePath();
  return ws ? newTaskKeyOf(ws) : '';
}

// 工作区路径 → 项目 id（/projects-v2 的 roots 映射），用于折起/从未展开、
// DOM 里拿不到路径的项目行定位。失败沿用上一份映射，60 秒后再试
let projectRootsCache = { at: 0, map: new Map(), ok: false };
let projectRootsInflight = null;
async function loadProjectRoots() {
  if (Date.now() - projectRootsCache.at <= PROJECT_ROOTS_TTL_MS) return projectRootsCache.map;
  if (projectRootsInflight) return projectRootsInflight;
  projectRootsInflight = (async () => {
    const now = Date.now();
    const res = await rpc('/projects-v2').catch(() => null);
    if (res && res.ok && res.available && Array.isArray(res.projects)) {
      const map = new Map();
      // 同一目录可能同时是多个项目的 root（一个主目录、一个附加目录）：
      // 先收主 root，再补附加 root 且不覆盖，草稿才能落到项目的主归属上
      for (const p of res.projects) {
        for (const r of p.roots || []) {
          const path = normWs(r && r.path);
          if (path && p.id && r.primary) map.set(path, String(p.id));
        }
      }
      for (const p of res.projects) {
        for (const r of p.roots || []) {
          const path = normWs(r && r.path);
          if (path && p.id && !map.has(path)) map.set(path, String(p.id));
        }
      }
      projectRootsCache = { at: now, map, ok: true };
    } else {
      projectRootsCache = { at: now, map: projectRootsCache.map, ok: projectRootsCache.ok };
    }
    return projectRootsCache.map;
  })().finally(() => { projectRootsInflight = null; });
  return projectRootsInflight;
}
async function projectIdOfRoot(ws) {
  const want = normWs(ws);
  if (!want) return '';
  const map = await loadProjectRoots();
  return map.get(want) || '';
}

// “任务”分区的草稿（不在任何项目里，工作区是 ~/.zcode/workspace/draft-*）：
// 任务分区头的新建任务按钮会回到最近这一份草稿，没有别的入口能按路径打开它。
// 记住最近一次见到的任务草稿路径，目标不是它时不要乱点（按钮只会打开最近的）
let lastTaskDraftPath = '';
const isLocalPath = (p) => /^(?:[A-Za-z]:[\\/]|\/)/.test(String(p || ''));
async function noteDraftWorkspace(ws) {
  const want = normWs(ws);
  if (!want || !isLocalPath(want)) return;
  await loadProjectRoots();
  if (!projectRootsCache.ok) return; // 映射取不到：判断不了归属，不记
  if (!projectRootsCache.map.has(want)) lastTaskDraftPath = want;
}

// 草稿键对应的项目行：先按任务行/缓存里的路径找；折叠且从未展开过的项目
// 拿不到路径，改查 /projects-v2 的 roots → 项目 id。没有别的猜测路径——
// 按目录名猜可能把“任务”分区的草稿误当同名项目，切到错误的视图
async function findProjectSection(ws) {
  const row = findProjectRow(ws);
  if (row) return row;
  const id = await projectIdOfRoot(ws);
  return id ? document.querySelector(`section[data-project-id="${CSS.escape(id)}"]`) : null;
}

// 记录一次“切到 key”；顺带刷新在场条目的标题缓存。切入即视为已查看
function record(key) {
  if (key) for (const k of unseen) if (idOf(k) === idOf(key)) unseen.delete(k);
  if (key && key !== current) {
    current = key;
    mru = mru.filter((k) => k !== key);
    mru.unshift(key);
    if (mru.length > MRU_LIMIT) mru.length = MRU_LIMIT;
  }
}

// “运行结束记未查看”的判定（10 秒采样定时器每轮调用）：对比上一轮运行键集合
// prevKeys 与本轮 nowKeys，从运行集合消失（转终态）且结束时不是当前会话的键
// 并入 unseen 集合。按会话 id 判“消失”——同一会话的键形会随行挂载/卸载在
// “权威拼的键”与“DOM 行键”之间切换，按整键比较会把键形切换误判成运行结束，
// 生成一行点不动的“未查看”幽灵行；当前查看中的会话同样按 id 排除，currentKey
// 容 null/undefined（新建任务视图无选中行）。超上限留最近 UNSEEN_LIMIT 条。
// 返回处理后的新 unseen 集合（不改入参）；从 setInterval 抽成具名函数供测试截取
function collectEndedUnseen(prevKeys, nowKeys, currentKey, unseenSet) {
  const out = new Set(unseenSet);
  if (prevKeys) {
    const nowIds = new Set([...nowKeys].map(idOf));
    const curId = currentKey == null ? '' : idOf(currentKey);
    for (const k of prevKeys) {
      if (!nowIds.has(idOf(k)) && idOf(k) !== curId) out.add(k);
    }
  }
  return out.size > UNSEEN_LIMIT ? new Set([...out].slice(-UNSEEN_LIMIT)) : out;
}

// 扫描：bg-selected 标记识别当前会话（新建任务自动跳转等非点击切换也能捕捉）；
// 标记缺失时由点击兜底记录。顺带刷新在场条目的标题缓存
function scan() {
  const cur = findCurrent();
  if (cur) record(cur.getAttribute('data-task-item-key'));
  else {
    // 新建任务草稿没有选中行：按工作区记伪键，MRU 才能把草稿当作可切回的视图
    const ws = draftWorkspacePath();
    if (ws) { record(newTaskKeyOf(ws)); void noteDraftWorkspace(ws); }
  }
  const seen = new Set();
  for (const el of document.querySelectorAll('[data-task-item-key]')) {
    const key = el.getAttribute('data-task-item-key');
    seen.add(key);
    titles.set(key, firstLineOf(el));
  }
  // 标题缓存兜底清理：会话键只增不减会慢慢攒内存；保留弹窗要用的（最近使用 +
  // 当前在场），删掉的以后要用会按“无缓存”重新取
  if (titles.size > 500) {
    const keep = new Set([...seen, current, ...mru, ...(popupList || []), ...unseen]);
    for (const k of titles.keys()) if (!keep.has(k)) titles.delete(k);
  }
}

// 只有任务条目相关变动才值得重扫：会话行新增（项目展开/新任务）、行内 class 变化
// （bg-selected 选中标记移动）。聊天区流式输出等全页高频变动在此滤掉——
// 这是本功能从 800ms 固定轮询改为事件驱动的关键。
const rowSel = '[data-task-item-key]';
const inTaskRow = (node) => node instanceof Element && !!node.closest && !!node.closest(rowSel);
function taskRowMutations(muts) {
  for (const m of muts) {
    if (m.type === 'attributes') {
      if (inTaskRow(m.target)) return true;
    } else if (m.type === 'characterData') {
      if (m.target.parentElement && inTaskRow(m.target.parentElement)) return true;
    } else if (inTaskRow(m.target)) {
      return true;
    } else {
      for (const n of m.addedNodes) {
        if (n instanceof Element && (n.matches(rowSel) || !!n.querySelector(rowSel))) return true;
      }
    }
  }
  return false;
}

function scheduleScan() {
  if (scanDebounce) return;
  scanDebounce = setTimeout(() => { scanDebounce = 0; scan(); }, SCAN_DEBOUNCE_MS);
}

// 切到指定会话：条目不在 DOM（项目折叠）时先展开项目行，等条目出现再点击
//（session-link.js 的会话 ID 链接也走这里切换）
export async function switchTo(key) {
  // 新建任务草稿：项目草稿点项目的“新建任务”按钮回到该项目草稿（项目行折叠
  // 也可见）；“任务”分区草稿没有项目行，点任务分区头的新建任务按钮（应用会
  // 回到最近那一份任务草稿）。已经在这个草稿里时直接返回，避免重复点击清掉
  // 已输入的内容
  if (isNewTaskKey(key)) {
    const ws = workspaceOf(key);
    const curWs = draftWorkspacePath();
    if (curWs && normWs(curWs) === normWs(ws)) return true;
    const sec = await findProjectSection(ws);
    const btn = sec && sec.querySelector('[data-testid="virtual-project-create-task"]');
    if (btn) {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    }
    // 任务草稿的按钮只会打开最近一份：目标不是它时没有可用的入口，别切错
    if (!lastTaskDraftPath || lastTaskDraftPath !== normWs(ws)) return false;
    const taskBtn = document.querySelector('[data-testid="virtual-project-new-task"]');
    if (!taskBtn) return false;
    taskBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  }
  // 权威扫描拼出的键（工作区前缀无尾斜杠）可能与行键（可能带尾斜杠）不同形，
  // 精确匹配落空时按会话 id 后缀兜底（会话 id 全局唯一，不会命中别的会话）
  const id = key.slice(key.lastIndexOf(':') + 1);
  const find = () => document.querySelector(`[data-task-item-key="${CSS.escape(key)}"]`)
    || (id ? document.querySelector(`[data-task-item-key$=":${CSS.escape(id)}"]`) : null);
  let item = find();
  if (!item) {
    const ws = workspaceOf(key);
    // 项目行按路径定位：旧结构查 testid，新结构（3.16.1 起）按 data-project-id
    // 分区匹配（分区与路径的关联需该项目本次会话展开过一次，见 ws-rows.js）
    const header = findProjectRow(ws);
    const expander = header && header.querySelector('[aria-expanded]');
    if (expander && expander.getAttribute('aria-expanded') === 'false') {
      expander.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 20 && !(item = find()); i++) await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (!item) return false;
  item.scrollIntoView({ block: 'nearest' });
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  return true;
}

// —— 切换弹窗（类 alt+tab）：居中列表卡，x/c 移动高亮，Enter / 点击提交 ——

// attention 弹窗的列表：正在运行或运行完未查看的任务。MRU 只记录切入过的
// 会话，而“未查看”的任务可能从未切入，不在 MRU 里——这部分（先运行中、
// 再未查看，各按发现序）追加在 MRU 命中项之后。
// 同一会话有两种键形（行在场与否决定：DOM 行键可能带尾斜杠、权威拼的键
// 不带），按会话 id 去重——同一会话只出一行，运行中的键形优先（标签按它
// 判定才是“运行中”，点击也命中在场行）
function attentionList() {
  const run = wsRunningKeys();
  const runKeyById = new Map([...run].map((k) => [idOf(k), k]));
  const listed = new Set();
  const head = [];
  for (const k of mru) {
    if (isNewTaskKey(k)) continue; // 草稿视图不会运行，也不存在“未查看”
    const id = idOf(k);
    if (listed.has(id)) continue;
    const runForm = runKeyById.get(id);
    if (run.has(k) || unseen.has(k) || runForm) { head.push(runForm || k); listed.add(id); }
  }
  const tail = [];
  const push = (k) => {
    if (isNewTaskKey(k)) return;
    const id = idOf(k);
    if (listed.has(id)) return;
    listed.add(id);
    tail.push(k);
  };
  for (const k of run) push(k);
  for (const k of unseen) push(k);
  return [...head, ...tail];
}

// 弹窗当前列表：普通模式为 MRU 全量；attention 模式为运行中 + 未查看。
// 弹窗开着期间 10 秒采样定时器会增删“运行中/未查看”条目、点击记录会改 MRU，
// 用实时列表对渲染时的高亮下标取目标会错位切错会话——打开时存下快照，
// 移动与提交一律用它，弹窗关闭即丢弃
function activeList() {
  return popupList || (popupMode === 'attention' ? attentionList() : mru);
}

function closePopup(commit) {
  if (!popupEl) return;
  const idx = highlight;
  const list = activeList();
  popupEl.remove();
  popupEl = null;
  popupList = null;
  if (commit && list[idx] && list[idx] !== current) {
    void switchTo(list[idx]).then((ok) => { if (!ok) showToast(t().switcherFailed, 'error'); });
  }
}

function findTitle(key) {
  // 草稿视图没有标题：显示固定文案，项目名由行下的工作区标签给出
  if (isNewTaskKey(key)) return t().switcherNewTask;
  const item = document.querySelector(`[data-task-item-key="${CSS.escape(key)}"]`);
  if (item) titles.set(key, firstLineOf(item));
  const id = key.slice(key.lastIndexOf(':') + 1);
  return titles.get(key) || `sess ${id.slice(0, 8)}`;
}

// 折叠项目的会话行不在场，标题缓存里没有：打开 attention 弹窗时按会话 id 批量
// 查任务索引（helper /task-statuses 附带 title）；查不到保持 "sess xxx" 兜底
async function fetchMissingTitles(keys) {
  const sessIdOf = (k) => k.slice(k.lastIndexOf(':') + 1);
  const missing = keys.filter((k) => {
    if (isNewTaskKey(k)) return false; // 草稿标题是固定文案，不用查任务索引
    const id = sessIdOf(k);
    return id && !titles.get(k) && !document.querySelector(`[data-task-item-key$=":${CSS.escape(id)}"]`);
  });
  if (!missing.length) return;
  const st = await rpc('/task-statuses?ids=' + encodeURIComponent(missing.map(sessIdOf).join(','))).catch(() => null);
  if (!st || !st.ok || !st.available || !st.statuses) return;
  for (const k of missing) {
    const rec = st.statuses[sessIdOf(k)];
    if (rec && rec.title) titles.set(k, String(rec.title));
  }
}

// 项目显示名：优先自定义别名（与侧栏一致），无别名退回目录名
function projLabelOf(key, aliases) {
  const ws = workspaceOf(key);
  if (!ws) return '';
  // 任务分区的草稿不属于任何项目：显示固定文案，不显示 draft-<uuid> 目录名
  if (isNewTaskKey(key) && projectRootsCache.ok && !projectRootsCache.map.has(normWs(ws))) {
    return t().switcherTaskDraft;
  }
  return aliases[ws] || ws.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
}

function renderPopup() {
  if (!popupEl) return;
  const L = t();
  const list = popupEl.querySelector('[data-zcodepro-switcher-list]');
  const full = activeList();
  const shown = full.slice(0, visibleCount);
  // attention 模式每行标状态：运行中（绿）/ 未查看（琥珀）；普通模式不加
  const run = popupMode === 'attention' ? wsRunningKeys() : null;
  list.replaceChildren(...shown.map((key) => {
    const proj = projLabelOf(key, aliasesCache);
    return h('div', {
      class: 'zcodepro-switcher-row',
      'data-active': full[highlight] === key ? '' : undefined,
      onClick: () => { highlight = full.indexOf(key); closePopup(true); },
    },
      // 标题文本包 span：截断省略作用在文本节点上（flex 容器自身 ellipsis 无效）
      h('div', { class: 'zcodepro-switcher-title' },
        key === current ? h('span', { class: 'zcodepro-switcher-tag' }, L.switcherCurrent) : null,
        run && run.has(key) ? h('span', { class: 'zcodepro-switcher-tag zcodepro-switcher-tag-run' }, L.switcherRunning) : null,
        run && !run.has(key) ? h('span', { class: 'zcodepro-switcher-tag zcodepro-switcher-tag-new' }, L.switcherUnseen) : null,
        h('span', null, findTitle(key))),
      // 无项目归属（如置顶）时不渲染空行
      proj ? h('div', { class: 'zcodepro-switcher-ws' }, proj) : null);
  }));
  if (full.length > shown.length) {
    list.append(h('div', { class: 'zcodepro-switcher-more' },
      L.switcherMore.replaceAll('{n}', String(full.length - shown.length))));
  }
}

// 打开进行中的 Promise：连按（r 后紧接 x/c）等同一次打开，等弹窗真正挂载完
// 再移动——移动若落在打开流程的 await 窗口里，会被打开时的状态重置冲掉
let openPopupInflight = null;

function openPopup(mode = 'mru') {
  if (popupEl) return;
  if (openPopupInflight) return openPopupInflight;
  openPopupInflight = openPopupInner(mode).finally(() => { openPopupInflight = null; });
  return openPopupInflight;
}

async function openPopupInner(mode) {
  popupMode = mode;
  visibleCount = INITIAL_COUNT;
  highlight = 0;
  popupList = null;
  const cfg = await getConfig().catch(() => null);
  aliasesCache = (cfg && cfg.aliases && typeof cfg.aliases === 'object') ? cfg.aliases : {};
  // attention 模式的行可能整段来自权威扫描（折叠项目），先补齐它们的标题再渲染
  if (mode === 'attention') await fetchMissingTitles(attentionList()).catch(() => {});
  // 快照定格在这一刻的列表（渲染、移动、提交共用，见 activeList 注释）
  popupList = activeList();
  ensureStyle();
  const L = t();
  popupEl = h('div', {
    class: 'zcodepro-switcher-overlay',
    // 点弹窗外 = 取消（不切）
    onMousedown: (e) => { if (e.target === popupEl) closePopup(false); },
  },
    h('div', { class: 'zcodepro-switcher' },
      // 提示行键位跟随当前配置（改键后新开的弹窗即用新键位）
      h('div', { class: 'zcodepro-switcher-hint' },
        (mode === 'attention' ? L.switcherAttentionHint : L.switcherHint)
          .replaceAll('{prev}', hotkeys.switchPrev)
          .replaceAll('{next}', hotkeys.switchNext)),
      h('div', { 'data-zcodepro-switcher-list': '1', class: 'zcodepro-switcher-list' })));
  document.body.append(popupEl);
  renderPopup();
}

function scrollHighlight() {
  const row = popupEl && popupEl.querySelector('[data-active]');
  if (row) row.scrollIntoView({ block: 'nearest' });
}

function moveUp() {
  const len = Math.min(activeList().length, visibleCount);
  if (len < 2) return;
  highlight = highlight > 0 ? highlight - 1 : len - 1; // 到顶循环回已加载的末尾
  renderPopup();
  scrollHighlight();
}

function moveDown() {
  const full = activeList();
  const len = Math.min(full.length, visibleCount);
  if (len < 2) return;
  if (highlight < len - 1) {
    highlight += 1;
  } else if (visibleCount < full.length) {
    // 到底且还有更多：加载 5 条，高亮落在新加载的第一条
    visibleCount = Math.min(visibleCount + PAGE_SIZE, full.length);
    highlight = len;
  } else {
    highlight = 0; // 全部加载完后再到底：循环回顶部
  }
  renderPopup();
  scrollHighlight();
}

export function startSessionSwitch() {
  scan();
  void loadHotkeys();
  // 提前取工作区→项目映射：草稿归属判断（项目草稿 / 任务草稿）要用
  void loadProjectRoots();
  window.addEventListener('zcodepro:config-changed', () => { void loadHotkeys(); });
  // 事件驱动为主：任务条目相关变动（去抖 150ms）立即重扫
  new MutationObserver((muts) => { if (taskRowMutations(muts)) scheduleScan(); })
    .observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  // 低频兜底轮询 + 页面隐藏时不扫、回到前台立即补一次
  setInterval(() => { if (!document.hidden) scan(); }, SCAN_FALLBACK_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scan(); });

  // “运行完未查看”跟踪：周期采样运行键集合（ws-running 维护的实时状态），
  // 判定规则在 collectEndedUnseen（键形切换不算结束、当前会话不记、超上限截尾，
  // 见其注释）。用户切入该会话（record）即清除。注入前已结束的任务无从判定，
  // 不追溯
  setInterval(() => {
    if (document.hidden) return;
    const now = wsRunningKeys();
    unseen = collectEndedUnseen(lastRunKeys, now, current, unseen);
    lastRunKeys = now;
  }, 10_000);

  // 点击兜底：bg-selected 标记不可用/未出现时，点条目（含本功能派发的合成点击）即记录
  document.addEventListener('click', (e) => {
    const item = e.target instanceof Element && e.target.closest('[data-task-item-key]');
    if (item) { record(item.getAttribute('data-task-item-key')); return; }
    // 点“新建任务”（项目行按钮 / 顶栏入口）后主视图进草稿，这个变化不在任务行
    // 变动过滤里：主动补扫两次，草稿挂载后立即记入 MRU（不等 5 秒兜底轮询）
    if (e.target instanceof Element
      && e.target.closest('[data-testid="virtual-project-create-task"], [data-testid="virtual-project-new-task"], [data-testid="task-new-button"]')) {
      scheduleScan();
      setTimeout(scan, 400);
    }
  }, true);

  document.addEventListener('keydown', (e) => {
    // 裸 Esc 也允许取消弹窗（alt 按住期间通常带 alt 修饰，但松开前后瞬间可能没有）
    if (e.key === 'Escape' && popupEl) {
      e.preventDefault();
      e.stopImmediatePropagation();
      closePopup(false);
      return;
    }
    // 弹窗开着时松开 alt 后裸按 x/c 也移动高亮：提示文案一直是
    // “x / c 或 ↑ / ↓ 选择”，与方向键同规则（下到底加载 5 条）
    const bareK = e.key.toLowerCase();
    if (popupEl && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing
      && (bareK === hotkeys.switchPrev || bareK === hotkeys.switchNext)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (bareK === hotkeys.switchPrev) moveUp(); else moveDown();
      return;
    }
    // 弹窗开着时方向键 / Enter 也可操作（此时用户往往已松开 alt）：
    // ↑/↓ 与 x/c 同规则（下到底加载 5 条），Enter 提交高亮项
    if (popupEl && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Enter')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'ArrowUp') moveUp();
      else if (e.key === 'ArrowDown') moveDown();
      else if (!e.repeat) closePopup(true);
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    // 我们的设置弹窗开着时不抢键（它有自己的 Esc/焦点逻辑）
    if (document.querySelector('.zcodepro-overlay')) return;
    const k = e.key.toLowerCase();
    const isHot = k === hotkeys.switchLast || k === hotkeys.switchPrev || k === hotkeys.switchNext
      || k === hotkeys.switchRecent || k === hotkeys.switchAttention;
    if (!isHot) return;
    // 功能关闭时不拦截按键（先同步判再 preventDefault，别吞掉应用自己的键位）
    if (!featureOn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void (async () => {
    const cfg = await getConfig(); // 带 3s 缓存
    if (cfg.features && cfg.features.sessionSwitch === false) return;
    if (k === hotkeys.switchLast) {
      if (e.repeat) return;
      // 即时切换：关掉可能开着的弹窗，切到最近使用的会话（上次使用的会话）
      closePopup(false);
      // 先按侧栏选中标记实时识别当前视图；新建任务草稿没有选中行，按草稿的
      // 工作区识别。识别不出（面板等）时“当前视图”为空，直接回最近一条
      const live = currentViewKey();
      if (live) record(live);
      const target = switchTarget(mru, live);
      if (!target) { showToast(t().switcherEmpty, 'warning'); return; }
      void switchTo(target).then((ok) => { if (!ok) showToast(t().switcherFailed, 'error'); });
      return;
    }
    // r：运行中 / 运行完未查看的任务（attention 弹窗）
    if (k === hotkeys.switchAttention) {
      if (e.repeat) return;
      closePopup(false);
      if (!attentionList().length) {
        showToast(t().switcherAttentionEmpty, 'warning');
        return;
      }
      await openPopup('attention');
      return;
    }
    // e 打开最近 10 条（c 可继续加载更早的）。attention 弹窗（r）开着时切到
    // 最近列表（关掉重开，与 r 在 mru 弹窗开着时的行为对称）；mru 已开着则
    // 不动作。只在 mru 为空（连当前会话都没有，如停在新建任务页）才提示——
    // 首次仅开着当前会话时照常打开，列表里就是它这一条
    if (k === hotkeys.switchRecent) {
      if (e.repeat) return;
      if (openPopupInflight) await openPopupInflight;
      if (popupEl && popupMode !== 'attention') return;
      if (!mru.length) { showToast(t().switcherEmpty, 'warning'); return; }
      if (popupEl) closePopup(false);
      await openPopup('mru');
      return;
    }
    // x/c：弹窗已开着（含 attention 模式）直接在当前列表移动——attention 的
    // 列表不是 mru，不能用 mru 的条数门槛拦截；正在打开（r 的异步流程没走完，
    // popupEl 还没挂上）就等它开完再移动，否则要么被 mru 门槛拦成“空”，要么
    // 移动被打开流程的状态重置冲掉；没开则以 mru 打开再移动（mru 为空才提示，
    // 单条=当前会话时打开，移动自然无效）
    if (openPopupInflight) {
      await openPopupInflight;
    } else if (!popupEl) {
      if (!mru.length) { showToast(t().switcherEmpty, 'warning'); return; }
      await openPopup('mru');
    }
    // 键位对调：alt+x 上移一位（更靠上/更近的键管向上），alt+c 下移
    if (k === hotkeys.switchPrev) moveUp(); else moveDown();
    })();
  }, true);

  // 松开 alt 不做任何事（曾按 alt+tab 语义在松开时提交，但 Electron 的应用
  // 菜单会抢走按松 Alt 的焦点，keyup 时有时无，行为不可靠，已移除）；切换只
  // 认 Enter 与点击行。窗口失焦（alt+tab 到别的应用、系统抢焦点）视同取消
  window.addEventListener('blur', () => closePopup(false));
}
