// 设置弹窗的“桌面宠物”一级页：开关、宠物大小和巡游停顿时长（输入框）、测试、工具级反馈、
// 宠物管理（本地列表/导入/删除）与宠物市场；选择宠物、动画预览和按动作设置的动作节奏收在设置框底部的“更多”里，
// 数值都是输入框，页面上没有滑杆。
import { h, t, rpc, getConfig, clearConfigCache, errText, uiLocale } from '../core.js';
import { btnSmall, showToast } from '../ui.js';

// 每个动作的动作节奏（和宿主 pet-config 的 PET_ACTION_DEFAULTS 一致）：速度是倍数，
// 空闲、运行中、失败的停顿和短动作、过场的停留时间按秒，三类气泡各有一个显示时间
const TIMING_DEFAULTS = {
  idle: { speed: 1, pauseSec: 3 },
  running: { speed: 1, pauseSec: 0 },
  failed: { speed: 1, pauseSec: 4, staySec: 4 },
  toolFailed: { staySec: 2.4 },
  waiting: { speed: 1, staySec: 1.2 },
  review: { speed: 1, staySec: 4 },
  waving: { speed: 1, staySec: 1.2 },
  jumping: { speed: 1, staySec: 1.5 },
  patrol: { speed: 1 },
  look: { speed: 1 },
  noticeDone: { staySec: 4 },
  noticeFail: { staySec: 4 },
  noticeUsage: { staySec: 4 },
};

const DEFAULTS = {
  enabled: false,
  alwaysOnTop: true,
  patrol: true,
  patrolPauseMin: 5,
  scale: 0.5,
  petId: 'ikunchick',
  notifyDone: true,
  notifyFail: true,
  toolEvents: true,
  actionTiming: TIMING_DEFAULTS,
};

const PREVIEW_MODES = [
  ['', 'petPreviewAuto'],
  ['idle', 'petModeIdle'],
  ['running', 'petModeRunning'],
  ['waiting', 'petModeWaiting'],
  ['failed', 'petModeFailed'],
  ['review', 'petModeReview'],
  ['waving', 'petModeWaving'],
  ['jumping', 'petModeJumping'],
  ['running-left', 'petModeRunningLeft'],
  ['running-right', 'petModeRunningRight'],
];

// “更多”里数值项的四种样子：写的字段、范围、名称和说明。气泡时长写的也是 staySec，只是管的换成三类气泡
const TIMING_FIELDS = {
  speed: { min: 0.5, max: 2, step: 0.1, label: 'petTimingSpeed', desc: 'petTimingSpeedDesc', unit: 'times' },
  pauseSec: { min: 0, max: 10, step: 0.1, label: 'petTimingPause', desc: 'petTimingPauseDesc', unit: 'seconds' },
  staySec: { min: 0.5, max: 15, step: 0.1, label: 'petTimingStay', desc: 'petTimingStayDesc', unit: 'seconds' },
  bubbleSec: { field: 'staySec', min: 0.5, max: 15, step: 0.1, label: 'petNoticeDuration', desc: 'petTimingBubbleDesc', unit: 'seconds' },
};
// “动作”下拉里的项：id、文案键、选它时显示哪几种数值项、下拉框下面的一句提示
const TIMING_ACTIONS = [
  ['all', 'petActAll', ['speed', 'pauseSec', 'staySec', 'bubbleSec'], 'petTimingAllDesc'],
  ['idle', 'petModeIdle', ['speed', 'pauseSec']],
  ['running', 'petModeRunning', ['speed', 'pauseSec']],
  ['failed', 'petModeFailed', ['speed', 'pauseSec', 'staySec']],
  ['toolFailed', 'petActToolFailed', ['staySec'], 'petActToolFailedHint'],
  ['waiting', 'petModeWaiting', ['speed', 'staySec'], 'petActWaitingHint'],
  ['review', 'petActReview', ['speed', 'staySec']],
  ['waving', 'petModeWaving', ['speed', 'staySec'], 'petActWavingHint'],
  ['jumping', 'petModeJumping', ['speed', 'staySec'], 'petActJumpingHint'],
  ['patrol', 'petActPatrol', ['speed']],
  ['look', 'petActLook', ['speed']],
  ['noticeDone', 'petActNoticeDone', ['bubbleSec']],
  ['noticeFail', 'petActNoticeFail', ['bubbleSec']],
  ['noticeUsage', 'petActNoticeUsage', ['bubbleSec']],
];
// 选“全部动作”时，每一种数值项写到哪些动作
const TIMING_ALL_TARGETS = {
  speed: ['idle', 'running', 'failed', 'waiting', 'review', 'waving', 'jumping', 'patrol', 'look'],
  pauseSec: ['idle', 'running', 'failed'],
  staySec: ['failed', 'toolFailed', 'waiting', 'review', 'waving', 'jumping'],
  bubbleSec: ['noticeDone', 'noticeFail', 'noticeUsage'],
};

// 市场下载中的宠物 id：设置弹窗关掉再打开也要继续显示“下载中…”
const downloading = new Set();

// 数值收敛到 [min, max] 并按 step 取整；非法值退回 fallback（和宿主 mergePetConfig 的规则一致）
function snapNum(v, min, max, step, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, Math.round(n / step) * step)) * 1000) / 1000;
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULTS };
  for (const k of ['enabled', 'alwaysOnTop', 'patrol', 'notifyDone', 'notifyFail', 'toolEvents']) {
    if (typeof src[k] === 'boolean') out[k] = src[k];
  }
  if (Number.isFinite(Number(src.patrolPauseMin))) out.patrolPauseMin = Math.min(30, Math.max(1, Math.round(Number(src.patrolPauseMin))));
  if (Number.isFinite(Number(src.scale))) out.scale = Math.min(2, Math.max(0.3, Number(src.scale)));
  if (typeof src.petId === 'string' && src.petId.trim()) out.petId = src.petId.trim();
  out.actionTiming = normalizeTiming(src.actionTiming);
  return out;
}

// 动作节奏表逐项逐字段收敛到允许范围；非法值和缺的项回退默认，不认识的项丢掉（规则和宿主的 mergeActionTiming 一致）。
// 宿主另外会把运行中停顿的 0.8 秒（旧版的默认值）改回默认值；页面拿到的配置都是宿主处理过的，这里不用再做
function normalizeTiming(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [id, fields] of Object.entries(TIMING_DEFAULTS)) {
    out[id] = {};
    for (const [field, fallback] of Object.entries(fields)) {
      const { min, max, step } = TIMING_FIELDS[field];
      const entry = src[id] && typeof src[id] === 'object' ? src[id] : {};
      out[id][field] = snapNum(entry[field], min, max, step, fallback);
    }
  }
  return out;
}

function openExternal(url) {
  try {
    if (typeof window.zcode?.openExternal === 'function') void window.zcode.openExternal(url);
  } catch { /* ignore */ }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    reader.onerror = () => reject(new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

// 把换行和连续空白压成一个空格：描述里的分段在卡片里按一段显示
function flattenSpaces(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// 卡片左侧的缩略图框：“我的宠物”和市场卡片同一个尺寸和样式
function thumbBox(img) {
  return h('div', {
    class: 'flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-hover',
    style: 'width:48px;height:52px;flex:0 0 48px',
  }, img);
}

function truncate(text, max) {
  const s = flattenSpaces(text);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// 随机排序每次请求带一个新的值，市场接口靠它决定这一批抽到哪些
function randomToken() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* 页面环境不支持时退到时间戳加随机数 */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// 市场来源在页面存活期间记住上次选的：设置弹窗每次打开都会重建宠物页，不记的话每次都回到 codex-pets.net。
// 只放在页面内存里，不写配置，重启 ZCode 后回到 codex-pets.net
let lastMarketSource = 'codex';
// 卡片里只占一行的文字（两列时文字只有一半宽，放不下用省略号，全文放在鼠标提示里）、卡片分隔线的颜色、两列的网格
const ONE_LINE = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
const DIVIDER = 'var(--color-border, #3f3f46)';
const TWO_COLUMNS = 'repeat(2, minmax(0, 1fr))';
// “我的宠物”每页的张数：两列时正好 6 行
const LOCAL_PAGE_SIZE = 12;
// 导入的宠物包/精灵图的大小上限
const IMPORT_MAX_BYTES = 16 * 1024 * 1024;

export function createPetPane(config) {
  const L = t();
  const pane = h('div', { role: 'tabpanel', class: 'mt-2', style: 'display:none' });
  let state = normalize(config && config.pet);
  let pets = [];
  let localPage = 1;
  // “我的宠物”卡片的缩略图，按宠物 id 记在页面里；refreshPets 每次都换一批新的宠物对象，不能记在对象上
  const thumbCache = new Map();
  let builtinId = 'ikunchick';
  let status = null;
  let pollTimer = null;
  let visible = false;
  let lastErrorToast = '';
  const market = { loading: false, loaded: false, error: '', pets: [], page: 1, totalPages: 1, random: false, source: lastMarketSource === 'petdex' ? 'petdex' : 'codex' };
  let marketSeq = 0;

  const statusEl = h('div', { class: 'hidden px-2 pb-2 text-ui-xs/relaxed text-foreground-subtle' });
  const hooksHint = h('div', { class: 'hidden px-2 pb-2 text-ui-xs/relaxed', style: 'color:#b45309' });

  // 请求失败的统一提示：操作失败加原因
  function toastRpcError(res) {
    showToast(L.failed + ': ' + errText(res), 'error');
  }

  function makeSwitch(name, desc, checked, onToggle, extraClass = '') {
    const knob = h('span', { class: 'zcodepro-switch-knob' });
    const track = h('span', {
      class: 'zcodepro-switch',
      'data-zcodepro-switch': '',
      'data-state': checked ? 'on' : 'off',
    }, knob);
    let disabled = false;
    const btn = h('button', {
      type: 'button', role: 'switch', 'aria-checked': String(checked),
      class: 'relative inline-flex shrink-0 cursor-pointer items-center',
      disabled: false,
    }, track);
    const row = h('div', {
      class: `flex items-center gap-2 rounded-lg p-2 transition-colors hover:bg-surface-hover ${extraClass}`,
      onClick: () => { if (!disabled) onToggle(); },
    },
      h('div', { class: 'min-w-0 flex-1' },
        h('div', { class: 'text-ui-sm font-medium text-foreground' }, name),
        desc ? h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc', title: desc }, desc) : null),
      btn);
    return {
      row,
      set(v) {
        track.setAttribute('data-state', v ? 'on' : 'off');
        btn.setAttribute('aria-checked', String(Boolean(v)));
      },
      setDisabled(v) {
        disabled = Boolean(v);
        btn.disabled = disabled;
        row.style.opacity = disabled ? '0.55' : '';
      },
    };
  }

  // 宠物页的数值项（宠物大小、巡游停顿时长和“更多”里按动作的各项）用输入框而不用滑杆：滑杆拖不准 0.8 秒这样的值。
  // 框里只放数字，单位写在框右边。
  // 输入后按回车或点到别处生效；鼠标停在框上时滚一下滚轮，按步长加减（和样式页的数字框一致）。
  // 非法值退回原样，越界的收回边界，小数按步长取整。
  // 和原来的滑杆一样，停下 300 毫秒再保存：连着滚轮、连着输入时只保存最后一次。
  // mixedText：选“全部动作”而各项的值不相同时，框里空着、灰字显示它；这时滚轮和输入都从其中最小的那个值起步。
  // onCommit 把值写进配置，返回保存的结果（true 写进去了，false 失败，null 被更晚的一次保存盖过去）；onSaved 在保存结束后刷新
  function makeNumberRow(label, desc, { min, max, step, value, unit, mixedText, onCommit, onSaved }) {
    const input = h('input', {
      type: 'text', inputmode: 'decimal', 'aria-label': label,
      class: 'h-8 w-20 shrink-0 rounded-lg border border-border bg-input px-2 text-right text-ui-sm tabular-nums text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40',
    });
    let current = value;
    let mixed = false;
    let timer = null;
    // 有还没保存完的改动（在等定时器，或者保存的请求还没回来）
    let unsaved = false;
    const show = () => {
      input.value = mixed ? '' : String(current);
      input.placeholder = mixed ? mixedText : '';
    };
    const commit = (raw) => {
      const next = snapNum(raw, min, max, step, current);
      if (!mixed && next === current) { show(); return; }
      mixed = false;
      current = next;
      show();
      unsaved = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const settled = (applied) => {
          if (timer) return;
          unsaved = false;
          // 响应被更晚的一次保存盖过去时不在这里刷新：更晚那次回来后，会连同这次的值一起刷新
          if (applied !== null) onSaved();
        };
        void Promise.resolve(onCommit(current)).then(settled, () => settled(false));
      }, 300);
    };
    input.addEventListener('wheel', (e) => {
      e.preventDefault();
      commit(current + ((e.deltaY || 0) < 0 ? 1 : -1) * step);
    }, { passive: false });
    const submitTyped = () => {
      const parsed = parseFloat(String(input.value).trim());
      // 没输入或输入的不是数字：退回原样（“各不相同”时还是空着）
      if (!Number.isFinite(parsed)) { show(); return; }
      commit(parsed);
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitTyped(); } });
    input.addEventListener('blur', submitTyped);
    show();
    const row = h('div', { class: 'rounded-lg p-2 transition-colors hover:bg-surface-hover' },
      h('div', { class: 'flex items-center gap-2' },
        h('span', { class: 'min-w-0 flex-1 text-ui-sm font-medium text-foreground' }, label),
        input,
        h('span', { class: 'shrink-0 text-ui-sm text-foreground-subtle' }, unit)),
      desc ? h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc', title: desc }, desc) : null);
    return {
      row,
      // v 传 null 表示各项的值不相同。有改动还没保存完时不跟着配置刷新走，否则刚输入的值会被改回去
      setValue(v) { if (unsaved) return; mixed = v === null; if (!mixed) current = v; show(); },
    };
  }

  const enabledSwitch = makeSwitch(L.petEnabled, L.petEnabledDesc, state.enabled, () => {
    const next = !state.enabled;
    state.enabled = next;
    enabledSwitch.set(next);
    if (next) lastErrorToast = '';
    updateControls();
    void savePet({ enabled: next });
  });

  const alwaysSwitch = makeSwitch(L.petAlwaysOnTop, L.petAlwaysOnTopDesc, state.alwaysOnTop, () => {
    state.alwaysOnTop = !state.alwaysOnTop;
    alwaysSwitch.set(state.alwaysOnTop);
    void savePet({ alwaysOnTop: state.alwaysOnTop });
  });

  const patrolSwitch = makeSwitch(L.petPatrol, L.petPatrolDesc, state.patrol, () => {
    state.patrol = !state.patrol;
    patrolSwitch.set(state.patrol);
    void savePet({ patrol: state.patrol });
  });

  // 巡游停顿时长按整分钟填，1–30
  const pauseField = makeNumberRow(L.petPatrolPause, L.petPatrolPauseDesc, {
    min: 1, max: 30, step: 1, value: state.patrolPauseMin,
    // 单位（分钟）从“{n} 分钟”这条文案里取出来，不用另加文案
    unit: L.petMinutes.replaceAll('{n}', '').trim(),
    onCommit: (v) => { state.patrolPauseMin = v; return savePet({ patrolPauseMin: v }); },
    onSaved: refreshMainNumbers,
  });
  // 宠物大小按百分比填，30–200，默认 50（配置里存的是倍数，50% 存成 0.5）
  const scaleField = makeNumberRow(L.petSize, L.petSizeDesc, {
    min: 30, max: 200, step: 1, value: Math.round(state.scale * 100),
    unit: '%',
    onCommit: (v) => { state.scale = v / 100; return savePet({ scale: v / 100 }); },
    onSaved: refreshMainNumbers,
  });
  // 配置刷新时把这两项改回配置里的值（有改动还没保存完的那一项不动）
  function refreshMainNumbers() {
    pauseField.setValue(state.patrolPauseMin);
    scaleField.setValue(Math.round(state.scale * 100));
  }

  // “更多”里的动作节奏：选一个动作，改它的速度、停顿、停留时间或气泡时长；选“全部动作”是把这些动作的这一项一起改。
  // 折叠状态和选中的动作只记在页面里，重开设置弹窗回到收起、选中“全部动作”
  let moreOpen = false;
  let timingAction = 'all';
  const moreBtn = h('button', {
    type: 'button',
    class: 'flex w-full items-center gap-1 rounded-lg p-2 text-left text-ui-sm text-foreground-subtle transition-colors hover:bg-surface-hover',
    style: 'grid-column:1 / -1',
    'aria-expanded': 'false',
    onClick: () => { moreOpen = !moreOpen; renderMore(); },
  }, '▸ ' + L.petMore);
  // 展开后的内容是和外层同样的两列网格，占满整行
  const timingBody = h('div', {
    class: 'grid grid-cols-2 gap-1',
    style: 'grid-column:1 / -1;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));display:none',
  });
  const timingSelect = h('select', {
    class: 'h-8 min-w-32 max-w-48 rounded-lg border border-border bg-input px-2 text-ui-sm text-foreground outline-none',
    'aria-label': L.petActionPick,
  });
  for (const [id, key] of TIMING_ACTIONS) timingSelect.append(h('option', { value: id }, L[key]));
  timingSelect.addEventListener('change', () => { timingAction = timingSelect.value; renderTimingSliders(); });
  const timingHint = h('div', {
    class: 'text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc',
    style: 'margin-top:2px;padding:0 8px 6px',
  });
  // “动作”下拉占一行，选中项的说明写在它下面单独一行、占满整行，不被两行省略截断
  const timingRow = h('div', { style: 'grid-column:1 / -1' },
    h('div', { class: 'flex items-center gap-2 rounded-lg p-2 transition-colors hover:bg-surface-hover' },
      h('span', { class: 'shrink-0 whitespace-nowrap text-ui-sm font-medium text-foreground', style: 'min-width:88px' }, L.petActionPick),
      timingSelect),
    timingHint);
  let timingItems = [];
  function renderMore() {
    moreBtn.textContent = (moreOpen ? '▾ ' : '▸ ') + L.petMore;
    moreBtn.setAttribute('aria-expanded', moreOpen ? 'true' : 'false');
    timingBody.style.display = moreOpen ? 'grid' : 'none';
  }
  // 换了选中的动作就重建这些数值项：每一项的范围和名称是建的时候定下的
  function renderTimingSliders() {
    const [, , fields, hintKey] = TIMING_ACTIONS.find(([id]) => id === timingAction);
    timingHint.textContent = hintKey ? L[hintKey] : '';
    timingHint.title = timingHint.textContent;
    timingItems = fields.map((field) => {
      const spec = TIMING_FIELDS[field];
      const key = spec.field || field;
      const targets = timingAction === 'all' ? TIMING_ALL_TARGETS[field] : [timingAction];
      const item = makeNumberRow(L[spec.label], L[spec.desc], {
        min: spec.min, max: spec.max, step: spec.step,
        // 选“全部动作”时各项的值可能不一样：建的时候先放其中最小的，刷新时各项不相同就显示“各不相同”
        value: Math.min(...targets.map((id) => state.actionTiming[id][key])),
        // 单位（秒、倍）从“{n} 秒”“{n} 倍”这两条文案里取出来，不用另加文案
        unit: (spec.unit === 'times' ? L.petTimes : L.petSeconds).replaceAll('{n}', '').trim(),
        mixedText: timingAction === 'all' ? L.petTimingMixed : '',
        onCommit: (v) => {
          const table = {};
          for (const id of targets) table[id] = { [key]: v };
          return savePet({ actionTiming: table });
        },
        onSaved: () => refreshTimingSliders(),
      });
      return { key, targets, item };
    });
    // “更多”里从上到下：选择宠物 / 动画预览、动作下拉、选中动作的数值项。换动作时整块重建
    timingBody.replaceChildren(petRow, previewRow, timingRow, ...timingItems.map((s) => s.item.row));
    refreshTimingSliders();
  }
  // 各项的值不相同时（选“全部动作”）框里空着、显示“各不相同”
  function refreshTimingSliders() {
    for (const s of timingItems) {
      const values = s.targets.map((id) => state.actionTiming[id][s.key]);
      s.item.setValue(values.every((x) => x === values[0]) ? values[0] : null);
    }
  }

  const petSelect = h('select', {
    class: 'h-8 min-w-32 max-w-48 rounded-lg border border-border bg-input px-2 text-ui-sm text-foreground outline-none',
    'aria-label': L.petChoose,
  });
  petSelect.addEventListener('change', () => {
    state.petId = petSelect.value;
    void savePet({ petId: state.petId });
  });
  const petRow = h('div', { class: 'flex items-center gap-2 rounded-lg p-2 transition-colors hover:bg-surface-hover' },
    h('div', { class: 'min-w-0 flex-1' },
      h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.petChoose),
      h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc', title: L.petChooseDesc }, L.petChooseDesc)),
    petSelect);

  const previewSelect = h('select', {
    class: 'h-8 min-w-32 max-w-48 rounded-lg border border-border bg-input px-2 text-ui-sm text-foreground outline-none',
    'aria-label': L.petPreview,
  });
  for (const [value, key] of PREVIEW_MODES) {
    previewSelect.append(h('option', { value }, L[key]));
  }
  previewSelect.addEventListener('change', () => {
    const mode = previewSelect.value || null;
    void (async () => {
      const res = await rpc('/pet/preview', { method: 'POST', body: { mode } });
      if (!res.ok) {
        toastRpcError(res);
        previewSelect.value = '';
      }
    })();
  });
  const previewRow = h('div', { class: 'flex items-center gap-2 rounded-lg p-2 transition-colors hover:bg-surface-hover' },
    h('div', { class: 'min-w-0 flex-1' },
      h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.petPreview),
      h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc', title: L.petPreviewDesc }, L.petPreviewDesc)),
    previewSelect);

  const testFailedBtn = btnSmall(L.petTestFailed, () => { void runTest('failed'); });
  const testDoneBtn = btnSmall(L.petTestDone, () => { void runTest('done'); });
  const testRow = h('div', { class: 'rounded-lg p-2 transition-colors hover:bg-surface-hover' },
    h('div', { class: 'min-w-0' },
      h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.petTests),
      h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc', title: L.petTestDesc }, L.petTestDesc)),
    h('div', { class: 'mt-1.5 flex items-center gap-1.5' }, testFailedBtn, testDoneBtn));

  const notifyDoneSwitch = makeSwitch(L.petNotifyDone, L.petNotifyDoneDesc, state.notifyDone, () => {
    state.notifyDone = !state.notifyDone;
    notifyDoneSwitch.set(state.notifyDone);
    void savePet({ notifyDone: state.notifyDone });
  });
  const notifyFailSwitch = makeSwitch(L.petNotifyFail, L.petNotifyFailDesc, state.notifyFail, () => {
    state.notifyFail = !state.notifyFail;
    notifyFailSwitch.set(state.notifyFail);
    void savePet({ notifyFail: state.notifyFail });
  });

  const toolSwitch = makeSwitch(L.petToolEvents, L.petToolEventsDesc, state.toolEvents, () => {
    state.toolEvents = !state.toolEvents;
    toolSwitch.set(state.toolEvents);
    renderHooksHint();
    void savePet({ toolEvents: state.toolEvents });
  });

  // —— 我的宠物：本地列表 + 导入 ——
  // 和 petdex.dev 市场一样排两列，每页 12 只；卡片分隔线画在卡片上，所以不用 divide-y
  const localList = h('div', { class: 'rounded-xl border border-border', style: `display:grid;grid-template-columns:${TWO_COLUMNS}` });
  // 翻页条放在标题行里、不放在列表下面：最后一页不满 12 只时列表框会变矮，放在下面的话刚点过的翻页键会从鼠标底下跑掉
  const localPager = h('div', { class: 'flex items-center gap-1.5' });
  const fileInput = h('input', { type: 'file', accept: '.png,.webp,.zip', style: 'display:none' });
  fileInput.addEventListener('change', () => {
    void handleImportFile();
  });
  const importBtn = btnSmall(L.petImport, () => fileInput.click());
  const localSection = h('div', { class: 'mt-3' },
    h('div', { class: 'mb-1.5 flex items-center gap-2' },
      h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.petMyPets),
      h('div', { class: 'ml-auto flex items-center gap-3' }, localPager, importBtn, fileInput)),
    h('div', { class: 'mb-1.5 text-ui-xs/relaxed text-foreground-subtle' }, L.petImportHint),
    localList);

  // —— 宠物市场 ——
  const searchInput = h('input', {
    type: 'text',
    placeholder: L.petSearchPlaceholder,
    class: 'h-8 min-w-0 flex-1 rounded-lg border border-border bg-input px-2 text-ui-sm text-foreground outline-none',
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void runMarketSearch(1); }
  });
  const selectCls = 'h-8 shrink-0 rounded-lg border border-border bg-input px-2 text-ui-sm text-foreground outline-none';
  // 两个来源各自的筛选项。codex-pets.net 的取值和它的接口一致：new 最新、popular 最多点赞、
  // views 最多浏览、discussed 最多讨论、random 随机；petdex.dev 是宿主按清单在本地筛，只有名称和随机两种排序
  const MARKET_SOURCES = {
    codex: {
      site: 'codex-pets.net',
      url: 'https://codex-pets.net',
      sort: [['new', 'petSortNewest'], ['popular', 'petSortLiked'], ['views', 'petSortViewed'], ['discussed', 'petSortDiscussed'], ['random', 'petSortRandom']],
      kind: [['', 'petKindAll'], ['person', 'petKindPerson'], ['animal', 'petKindAnimal'], ['creature', 'petKindCreature'], ['object', 'petKindObject']],
    },
    petdex: {
      site: 'petdex.dev',
      url: 'https://petdex.dev',
      sort: [['alpha', 'petSortName'], ['random', 'petSortRandom']],
      kind: [['', 'petKindAll'], ['character', 'petKindCharacter'], ['creature', 'petKindCreature'], ['object', 'petKindObject']],
    },
  };
  const fillSelect = (select, options) => {
    select.replaceChildren(...options.map(([value, key]) => h('option', { value }, L[key])));
  };
  const sourceSelect = h('select', { class: selectCls, 'aria-label': L.petSourceLabel });
  for (const [value, s] of Object.entries(MARKET_SOURCES)) sourceSelect.append(h('option', { value }, s.site));
  sourceSelect.value = market.source;
  const kindSelect = h('select', { class: selectCls });
  const sortSelect = h('select', { class: selectCls, 'aria-label': L.petSortLabel });
  const marketLink = h('button', {
    type: 'button',
    class: 'ml-auto cursor-pointer text-ui-xs/relaxed underline underline-offset-2 text-foreground-subtle hover:text-foreground',
    // “更多宠物”的说明原来单独占页面底部一块，现在只在鼠标移到这个链接上时显示
    title: L.petPetdexHint,
    onClick: () => openExternal(MARKET_SOURCES[market.source].url),
  });
  // 切换来源：排序和种类的选项跟着换，排序回到该来源的第一项
  const applyMarketSource = () => {
    const s = MARKET_SOURCES[market.source];
    fillSelect(sortSelect, s.sort);
    fillSelect(kindSelect, s.kind);
    marketLink.textContent = s.site;
  };
  applyMarketSource();
  sourceSelect.addEventListener('change', () => {
    // 上一批结果同样留到新来源的结果回来（变淡），列表高度不变
    lastMarketSource = market.source = sourceSelect.value === 'petdex' ? 'petdex' : 'codex';
    applyMarketSource();
    void runMarketSearch(1);
  });
  kindSelect.addEventListener('change', () => { void runMarketSearch(1); });
  sortSelect.addEventListener('change', () => { void runMarketSearch(1); });
  const searchBtn = btnSmall(L.petSearch, () => { void runMarketSearch(1); });
  // 框高在 renderMarketList 里按来源定：一列 5 行 346 像素，两列 6 行 415 像素（每行 68 像素、行间 1 像素分隔线、
  // 框本身上下各 1 像素边框）。卡片之间的分隔线画在卡片上，所以这里不用 divide-y
  const marketList = h('div', { class: 'rounded-xl border border-border', style: 'max-height:346px;overflow:auto' });
  const marketPager = h('div', { class: 'mt-1.5 flex items-center justify-center gap-2' });
  const marketSection = h('div', { class: 'mt-3' },
    h('div', { class: 'mb-1.5 flex items-center gap-2' },
      h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.petMarket),
      marketLink),
    h('div', { class: 'mb-1.5 flex items-center gap-1.5' }, sourceSelect, searchInput, sortSelect, kindSelect, searchBtn),
    marketList,
    marketPager);

  // 能并排的选项放两列：窗口窄时自动退回单列，避免滑杆和下拉框被挤坏。
  // 选择宠物和动画预览不在这里，在“更多”里；放进去要在它们两个建好之后
  renderTimingSliders();
  const settingsGrid = h('div', {
    class: 'grid grid-cols-2 gap-1 border-t border-border p-2',
    style: 'grid-template-columns:repeat(auto-fit,minmax(280px,1fr))',
  },
    scaleField.row,
    alwaysSwitch.row,
    pauseField.row,
    patrolSwitch.row,
    notifyDoneSwitch.row,
    notifyFailSwitch.row,
    toolSwitch.row,
    testRow,
    // “更多”占满一行，展开后的内容在它下面
    moreBtn,
    timingBody);

  pane.append(
    h('div', { class: 'mb-2 text-ui-xs/relaxed text-foreground-subtle' }, L.petDesc),
    h('div', { class: 'mb-2 text-ui-xs/relaxed text-foreground-subtle' }, L.petUsageHint),
    h('div', { class: 'rounded-xl border border-border' },
      enabledSwitch.row,
      statusEl,
      settingsGrid,
      hooksHint),
    localSection,
    marketSection,
  );

  function updateControls() {
    const running = state.enabled && status && status.phase === 'running';
    previewSelect.disabled = !running;
    previewRow.style.opacity = !running ? '0.55' : '';
    testFailedBtn.disabled = !running;
    testDoneBtn.disabled = !running;
    testRow.style.opacity = !running ? '0.55' : '';
    renderHooksHint();
  }

  function renderHooksHint() {
    const show = state.toolEvents && status && status.hooksEnabled === false;
    hooksHint.className = show ? 'border-t border-border px-2 py-2 text-ui-xs/relaxed' : 'hidden';
    hooksHint.textContent = show ? L.petHooksOffHint : '';
  }

  function applyPetConfig(raw) {
    const next = normalize(raw);
    state = { ...state, ...next };
    enabledSwitch.set(state.enabled);
    alwaysSwitch.set(state.alwaysOnTop);
    patrolSwitch.set(state.patrol);
    refreshMainNumbers();
    refreshTimingSliders();
    notifyDoneSwitch.set(state.notifyDone);
    notifyFailSwitch.set(state.notifyFail);
    toolSwitch.set(state.toolEvents);
    renderPetOptions();
    renderLocalPets();
    renderMarketList();
    updateControls();
  }

  // 连着保存时，早一次的响应可能比晚一次的还晚到（实测晚半秒）：只认最后一次保存带回来的配置，
  // 否则界面会被旧响应改回旧值。被更晚的一次保存盖过去的，这里返回 null；写进去了返回 true，失败返回 false
  let saveSeq = 0;
  async function savePet(patch) {
    const seq = ++saveSeq;
    const res = await rpc('/config', { method: 'POST', body: { pet: patch, lang: uiLocale() } });
    clearConfigCache();
    window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
    if (!res.ok) {
      toastRpcError(res);
      const fresh = await getConfig(true).catch(() => null);
      if (fresh && fresh.pet) applyPetConfig(fresh.pet);
      return false;
    }
    if (res.config && res.config.pet && seq === saveSeq) applyPetConfig(res.config.pet);
    void pollStatus();
    return seq === saveSeq ? true : null;
  }

  function renderPetOptions() {
    if (!pets.length) {
      petSelect.replaceChildren(h('option', { value: '' }, L.petNoPets));
      petSelect.value = '';
      petSelect.disabled = true;
      return;
    }
    petSelect.disabled = false;
    const list = pets;
    const ids = new Set(list.map((p) => p.id));
    const selected = ids.has(state.petId) ? state.petId : (ids.has(builtinId) ? builtinId : list[0].id);
    petSelect.replaceChildren(...list.map((p) => h('option', { value: p.id }, p.displayName || p.id)));
    petSelect.value = selected;
  }

  // “我的宠物”卡片：和 petdex.dev 市场同一种两列卡片（缩略图、名称、一行标签、使用和删除），不显示描述。
  // 宠物多时分页，每页 12 只正好 6 行
  function renderLocalPets() {
    if (!pets.length) {
      localPage = 1;
      localList.replaceChildren(h('div', { class: 'p-3 text-center text-ui-xs/relaxed text-foreground-subtle', style: 'grid-column:1 / -1' }, L.petNoPets));
      localPager.replaceChildren();
      return;
    }
    // 列表变短后页码可能超出范围：退到最后一页
    const totalPages = Math.ceil(pets.length / LOCAL_PAGE_SIZE);
    localPage = Math.min(Math.max(1, localPage), totalPages);
    const start = (localPage - 1) * LOCAL_PAGE_SIZE;
    const rows = pets.slice(start, start + LOCAL_PAGE_SIZE).map((p, i) => {
      const isBuiltin = p.source === 'builtin';
      const current = p.id === state.petId;
      const name = p.displayName || p.id;
      const img = h('img', { alt: '', style: 'width:100%;height:100%;object-fit:cover;display:block' });
      const thumb = thumbBox(img);
      void loadLocalThumb(p, img);
      const useBtn = btnSmall(L.petUse, () => {
        if (p.id === state.petId) return;
        state.petId = p.id;
        void savePet({ petId: p.id }).then(() => refreshPets());
      });
      useBtn.disabled = current;
      useBtn.style.opacity = current ? '0.55' : '';
      const inUse = state.enabled && current;
      const deleteBtn = btnSmall(L.petDelete, () => { void deletePet(p); });
      deleteBtn.disabled = inUse;
      deleteBtn.style.opacity = inUse ? '0.55' : '';
      if (inUse) deleteBtn.title = L.petDeleteInUse;
      // 卡片之间的分隔线：本页第二行起加上边线，右列加左边线
      const borders = [];
      if (i >= 2) borders.push(`border-top:1px solid ${DIVIDER}`);
      if (i % 2 === 1) borders.push(`border-left:1px solid ${DIVIDER}`);
      return h('div', { class: 'flex items-start gap-2 p-2', style: ['min-width:0', ...borders].join(';') },
        thumb,
        h('div', { class: 'min-w-0 flex-1' },
          h('div', { class: 'text-ui-sm font-medium text-foreground', style: ONE_LINE, title: name }, name),
          h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, isBuiltin ? L.petBuiltinTag : L.petInstalledTag)),
        h('div', { class: 'flex shrink-0 items-center gap-1.5' }, useBtn, deleteBtn));
    });
    localList.replaceChildren(...rows);
    localPager.replaceChildren();
    if (totalPages > 1) {
      const prev = btnSmall('‹', () => { localPage -= 1; renderLocalPets(); });
      prev.disabled = localPage <= 1;
      const next = btnSmall('›', () => { localPage += 1; renderLocalPets(); });
      next.disabled = localPage >= totalPages;
      localPager.append(prev, h('span', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, `${localPage}/${totalPages}`), next);
    }
  }

  // 把“我的宠物”翻到包含这只宠物的那一页（下载或导入之后能马上看到它）
  function showLocalPet(id) {
    const at = pets.findIndex((x) => x.id === id);
    if (at < 0) return;
    localPage = Math.floor(at / LOCAL_PAGE_SIZE) + 1;
    renderLocalPets();
  }

  // “我的宠物”卡片的缩略图：精灵图左上角的第一帧。宿主不解码图片：有缓存时直接给缩略图，
  // 没有缓存时把整张精灵图交过来，这里用 canvas 裁出来再交回去存成缓存
  async function loadLocalThumb(p, img) {
    const id = p.id;
    if (thumbCache.has(id)) {
      img.src = thumbCache.get(id);
      return;
    }
    const res = await rpc('/pet/thumbnail?id=' + encodeURIComponent(id)).catch(() => null);
    let dataUrl = res && res.ok && typeof res.dataUrl === 'string' ? res.dataUrl : '';
    if (!dataUrl && res && res.ok && typeof res.spritesheet === 'string') {
      dataUrl = await renderFirstFrame(res.spritesheet);
      if (dataUrl) void rpc('/pet/thumbnail', { method: 'POST', body: { id, dataUrl } }).catch(() => null);
    }
    if (!dataUrl || !img.isConnected) return;
    thumbCache.set(id, dataUrl);
    img.src = dataUrl;
  }

  function renderFirstFrame(dataUrl) {
    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => {
        try {
          // 精灵图每帧 192×208，第一帧在左上角。按原尺寸裁出来，显示时再缩到 48×52，高分屏上也清楚
          const canvas = document.createElement('canvas');
          canvas.width = 192;
          canvas.height = 208;
          const ctx = canvas.getContext('2d');
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(image, 0, 0, 192, 208, 0, 0, 192, 208);
          resolve(canvas.toDataURL('image/png'));
        } catch {
          resolve('');
        }
      };
      image.onerror = () => resolve('');
      image.src = dataUrl;
    });
  }

  function renderPager() {
    marketPager.replaceChildren();
    // 随机排序每次请求都是重新抽的一批，翻页没有意义：和站点一样只留一个“换一批”
    if (market.random) {
      const shuffle = btnSmall(L.petMarketShuffle, () => { void runMarketSearch(1); });
      shuffle.disabled = Boolean(market.loading);
      shuffle.style.opacity = market.loading ? '0.55' : '';
      marketPager.append(shuffle);
      return;
    }
    if (!market.totalPages || market.totalPages <= 1) return;
    const prev = btnSmall('‹', () => { void runMarketSearch(market.page - 1); });
    prev.disabled = market.loading || market.page <= 1;
    const next = btnSmall('›', () => { void runMarketSearch(market.page + 1); });
    next.disabled = market.loading || market.page >= market.totalPages;
    marketPager.append(prev, h('span', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, `${market.page}/${market.totalPages}`), next);
  }

  async function loadMarketPoster(p, img) {
    if (!p.posterUrl) return;
    if (p._posterDataUrl) {
      img.src = p._posterDataUrl;
      return;
    }
    if (!p._posterPromise) {
      p._posterPromise = rpc('/pet/market/image?url=' + encodeURIComponent(p.posterUrl))
        .then((res) => {
          if (res && res.ok && typeof res.dataUrl === 'string') {
            p._posterDataUrl = res.dataUrl;
            return res.dataUrl;
          }
          return '';
        })
        .catch(() => '');
    }
    const dataUrl = await p._posterPromise;
    if (dataUrl) {
      if (img.isConnected) img.src = dataUrl;
    } else {
      p._posterPromise = null;
    }
  }

  // 卡片的第二行。petdex.dev：作者和种类，11 行精灵图的新版末尾再加 v2（清单里有少数宠物没填作者，
  // 这时只显示种类；两个都没有时不显示这一行）。codex-pets.net：作者、浏览数、喜欢数、上传日期
  function marketMetaLine(p) {
    if (!p) return '';
    const bits = [];
    if (p.author) bits.push(L.petAuthor.replace('{name}', () => p.author));
    if (market.source === 'petdex') {
      const kindOption = MARKET_SOURCES.petdex.kind.find(([value]) => value === p.kind);
      if (kindOption) bits.push(L[kindOption[1]]);
      if (p.spriteVersionNumber === 2) bits.push('v2');
      return bits.join(' · ');
    }
    bits.push(L.petMarketViews.replace('{n}', (p.viewCount || 0).toLocaleString()));
    bits.push(L.petMarketLikes.replace('{n}', (p.likeCount || 0).toLocaleString()));
    const date = String(p.uploadedAt || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) bits.push(L.petMarketUploaded.replace('{date}', date));
    return bits.join(' · ');
  }

  // 市场卡片的名称：有网页地址时是个链接，点一下交给系统浏览器打开，不让 ZCode 窗口自己跳走
  function marketNameLink(p, name, style) {
    // 网页地址来自市场接口，只认 http/https：javascript: 之类的协议不当链接，防止点了执行脚本
    const rawUrl = typeof p.pageUrl === 'string' ? p.pageUrl : '';
    const pageUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';
    const link = h('a', {
      class: 'text-ui-sm font-medium text-foreground',
      // 按块级元素排，名称这一行的高度和原来不是链接时一样，两列时的省略号也要块级才生效。
      // 下划线平时是透明的，鼠标移上来才显出来；用内联样式而不用页面的 hover 样式类，页面没带这个类时也有效
      style: `display:block;${style ? style + ';' : ''}cursor:pointer;text-decoration-line:underline;text-decoration-color:transparent;text-underline-offset:2px`,
      // 鼠标移上去第一行显示完整名称，第二行显示要打开的网址
      title: pageUrl ? `${name}\n${pageUrl}` : name,
      ...(pageUrl ? { href: pageUrl, target: '_blank', rel: 'noopener noreferrer' } : {}),
      onMouseenter: () => { link.style.textDecorationColor = 'currentColor'; },
      onMouseleave: () => { link.style.textDecorationColor = 'transparent'; },
      onClick: (e) => {
        if (pageUrl && typeof window.zcode?.openExternal === 'function') {
          e.preventDefault();
          e.stopPropagation();
          openExternal(pageUrl);
        }
      },
    }, style ? name : truncate(name, 40));
    return link;
  }

  function renderMarketList() {
    // petdex.dev 的清单里没有描述，卡片是名称加“作者 · 种类”两行，排成两列；
    // codex-pets.net 的卡片带第二行和描述、高低不一，保持一列：框高正好放下 5 张标准卡片（描述两行）
    const twoCol = market.source === 'petdex';
    marketList.style.display = twoCol ? 'grid' : '';
    marketList.style.gridTemplateColumns = twoCol ? TWO_COLUMNS : '';
    marketList.style.maxHeight = twoCol ? '415px' : '440px';
    // 第一次搜索（还没有结果）才换成“正在搜索”那一行。翻页或改条件重新搜索时，上一批结果先留着：
    // 否则列表会先缩成一行，设置弹窗正文的滚动位置被浏览器压小，等结果回来才弹回原处，
    // 看起来就是每翻一页界面跳一下。留着的这一批变淡、按钮不可点
    const keepStale = market.loading && market.pets.length > 0;
    marketList.style.opacity = keepStale ? '0.55' : '';
    if (market.loading && !keepStale) {
      marketList.replaceChildren(noteLine(L.petMarketLoading, 'text-foreground-subtle'));
      renderPager();
      return;
    }
    if (market.error) {
      marketList.replaceChildren(noteLine(market.error, 'text-destructive'));
      renderPager();
      return;
    }
    if (!market.pets.length) {
      marketList.replaceChildren(noteLine(L.petMarketEmpty, 'text-foreground-subtle'));
      renderPager();
      return;
    }
    const installed = new Set(pets.map((p) => p.id));
    const rows = market.pets.map((p, i) => {
      // petdex.dev 的预览图是 6 帧左右拼成的长条，居中裁切只露出中间两个半截；靠左对齐后第一帧
      // （192×208，和 48×52 的缩略图框比例一致）正好填满。codex-pets.net 的方图照旧居中
      const img = h('img', {
        alt: '',
        style: 'width:100%;height:100%;object-fit:cover;display:block' + (p.posterLayout === 'row' ? ';object-position:left top' : ''),
      });
      const thumb = thumbBox(img);
      void loadMarketPoster(p, img);
      const isInstalled = installed.has(p.id);
      const isDownloading = downloading.has(p.id);
      const btn = btnSmall(isDownloading ? L.petDownloadingShort : (isInstalled ? L.petUse : L.petDownload), () => {
        if (isDownloading) return;
        if (isInstalled) {
          state.petId = p.id;
          void savePet({ petId: p.id }).then(() => refreshPets());
        } else {
          void downloadMarketPet(p, btn);
        }
      });
      btn.disabled = isDownloading || keepStale;
      btn.style.opacity = isDownloading ? '0.55' : '';
      const name = p.displayName || p.id;
      const meta = marketMetaLine(p);
      // 卡片之间的分隔线：一列时第二张起加上边线；两列时第二行起加上边线，右列加左边线
      const borders = [];
      if (i >= (twoCol ? 2 : 1)) borders.push(`border-top:1px solid ${DIVIDER}`);
      if (twoCol && i % 2 === 1) borders.push(`border-left:1px solid ${DIVIDER}`);
      return h('div', { class: 'flex items-start gap-2 p-2', style: ['min-width:0', ...borders].join(';') },
        thumb,
        h('div', { class: 'min-w-0 flex-1' },
          // 名称可以点：在浏览器里打开这只宠物在来源网站上的网页，鼠标移上去时加下划线。
          // 两列时文字只有一半宽，名称和第二行各占一行，放不下的用省略号，鼠标移上去看全文
          marketNameLink(p, name, twoCol ? ONE_LINE : ''),
          // 第二行只占一行，放不下的用省略号，鼠标移上去看全文
          meta ? h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle', style: ONE_LINE, title: meta }, meta) : null,
          // 描述完整显示：不截字数也不限高。overflow-wrap 防止没有空格的长串把卡片撑宽
          p.description ? h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle', style: 'overflow-wrap:anywhere' }, flattenSpaces(p.description)) : null),
        btn);
    });
    marketList.replaceChildren(...rows);
    renderPager();
  }

  // 列表里的提示行（正在搜索、出错、没有结果）：两列时横跨两列
  function noteLine(text, tone) {
    return h('div', { class: `p-3 text-center text-ui-xs/relaxed ${tone}`, style: 'grid-column:1 / -1' }, text);
  }

  async function runMarketSearch(page = 1) {
    market.loading = true;
    market.error = '';
    // 排序或关键词连着改时，旧请求可能比新请求晚回来：只认最后一次发起的结果
    const seq = ++marketSeq;
    const params = new URLSearchParams();
    const q = searchInput.value.trim();
    if (q) params.set('q', q);
    const kind = kindSelect.value;
    if (kind) params.set('kind', kind);
    const sort = sortSelect.value;
    if (sort) params.set('sort', sort);
    if (market.source === 'petdex') params.set('source', 'petdex');
    market.random = sort === 'random';
    if (market.random) params.set('random', randomToken());
    params.set('page', String(Math.max(1, page)));
    params.set('pageSize', '12');
    // 先定下随机与否再重绘：加载中时分页区就要按新的排序显示
    renderMarketList();
    const res = await rpc('/pet/market/search?' + params.toString()).catch(() => null);
    if (seq !== marketSeq) return;
    market.loading = false;
    market.loaded = true;
    if (res && res.ok) {
      market.pets = Array.isArray(res.pets) ? res.pets : [];
      market.page = Number(res.page) || page;
      market.totalPages = Number(res.totalPages) || 1;
      market.error = '';
    } else {
      market.pets = [];
      market.page = 1;
      market.totalPages = 1;
      market.error = res ? errText(res) : L.failed;
    }
    // 新一批结果从列表顶部开始看（加载中留着上一批时，列表自己的滚动位置不会自动归零）
    marketList.scrollTop = 0;
    renderMarketList();
  }

  async function downloadMarketPet(p, btn) {
    if (downloading.has(p.id)) return;
    downloading.add(p.id);
    if (btn) {
      btn.disabled = true;
      btn.textContent = L.petDownloadingShort;
      btn.style.opacity = '0.55';
    }
    try {
      const res = await rpc('/pet/market/download', { method: 'POST', body: { id: p.id } }).catch(() => null);
      if (!res || !res.ok) {
        toastRpcError(res);
        return;
      }
      showToast(L.petMarketDownloaded.replace('{name}', () => (res.pet && res.pet.displayName) || p.displayName || p.id), 'success');
      await refreshPets();
      showLocalPet((res.pet && res.pet.id) || p.id);
      state.petId = (res.pet && res.pet.id) || p.id;
      await savePet({ petId: state.petId });
      await refreshPets();
    } finally {
      downloading.delete(p.id);
      const top = marketList.scrollTop;
      renderMarketList();
      marketList.scrollTop = top;
    }
  }

  async function handleImportFile() {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    if (file.size > IMPORT_MAX_BYTES) {
      showToast(L.failed, 'error');
      return;
    }
    let b64;
    try {
      b64 = await fileToBase64(file);
    } catch {
      showToast(L.failed, 'error');
      return;
    }
    const res = await rpc('/pet/import', { method: 'POST', body: { fileName: file.name, dataBase64: b64 } }).catch(() => null);
    if (!res || !res.ok) {
      toastRpcError(res);
      return;
    }
    showToast(L.petImportSuccess.replace('{name}', () => (res.pet && res.pet.displayName) || file.name), 'success');
    await refreshPets();
    showLocalPet((res.pet && res.pet.id) || state.petId);
    state.petId = (res.pet && res.pet.id) || state.petId;
    await savePet({ petId: state.petId });
    await refreshPets();
  }

  async function deletePet(p) {
    if (state.enabled && p.id === state.petId) {
      showToast(L.petDeleteInUse, 'warning');
      return;
    }
    if (!window.confirm(L.petDeleteConfirm.replace('{name}', () => p.displayName || p.id))) return;
    const res = await rpc('/pet/delete', { method: 'POST', body: { id: p.id } }).catch(() => null);
    if (!res || !res.ok) {
      toastRpcError(res);
      return;
    }
    showToast(L.petDeleted, 'success');
    if (res.pet) applyPetConfig(res.pet);
    await refreshPets();
  }

  function renderStatus() {
    if (!status) {
      statusEl.className = 'hidden';
      statusEl.textContent = '';
      return;
    }
    const phase = status.phase;
    let text = '';
    let isError = false;
    if (phase === 'downloading') {
      const p = status.progress || {};
      const version = status.electronVersion || '';
      if (p.total > 0) {
        text = L.petDownloading
          .replaceAll('{version}', version)
          .replaceAll('{percent}', String(Math.min(100, Math.max(0, Math.round(p.percent || 0)))));
      } else {
        text = L.petDownloadingUnknown
          .replaceAll('{version}', version)
          .replaceAll('{mb}', ((p.transferred || 0) / 1048576).toFixed(1));
      }
    } else if (phase === 'extracting') {
      const p = status.progress || {};
      text = L.petExtracting.replaceAll('{percent}', String(p.percent || 0));
    } else if (phase === 'starting') {
      text = L.petStarting;
    } else if (phase === 'error') {
      text = L.petDownloadFailed.replaceAll('{error}', () => status.error || '');
      isError = true;
    }
    if (!text) {
      statusEl.className = 'hidden';
      statusEl.textContent = '';
      return;
    }
    statusEl.className = 'px-2 pb-2 text-ui-xs/relaxed ' + (isError ? 'text-destructive' : 'text-foreground-subtle');
    statusEl.textContent = text;
    if (isError && status.error && status.error !== lastErrorToast) {
      lastErrorToast = status.error;
      showToast(text, 'error');
    }
  }

  async function pollStatus(force = false) {
    if (!visible && !force) return;
    const res = await rpc('/pet/status').catch(() => null);
    if (!res || !res.ok) return;
    status = res;
    if (typeof res.enabled === 'boolean' && res.enabled !== state.enabled) {
      state.enabled = res.enabled;
      enabledSwitch.set(state.enabled);
      renderLocalPets();
    }
    if (res.pet && typeof res.pet.petId === 'string' && res.pet.petId && res.pet.petId !== state.petId) {
      state.petId = res.pet.petId;
      renderPetOptions();
      renderLocalPets();
      renderMarketList();
    }
    renderStatus();
    updateControls();
  }

  async function runTest(kind) {
    const res = await rpc('/pet/test', { method: 'POST', body: { kind } });
    if (!res.ok) {
      const msg = res.code === 'pet-not-running' ? L.petNotRunning : (L.failed + ': ' + errText(res));
      showToast(msg, 'warning');
    }
  }

  async function refreshPets() {
    const res = await rpc('/pet/pets').catch(() => null);
    if (res && res.ok && Array.isArray(res.pets)) {
      pets = res.pets;
      if (typeof res.builtinId === 'string' && res.builtinId) builtinId = res.builtinId;
    }
    renderPetOptions();
    renderLocalPets();
    renderMarketList();
  }

  pane.__setVisible = (next) => {
    visible = Boolean(next);
    if (visible) {
      void refreshPets();
      void pollStatus(true);
      if (!market.loaded && !market.loading) {
        market.loading = true;
        renderMarketList();
        void runMarketSearch(1);
      }
      if (!pollTimer) {
        pollTimer = setInterval(() => { if (visible) void pollStatus(); }, 1000);
      }
    } else if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  pane.__onClose = () => {
    visible = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    previewSelect.value = '';
    void rpc('/pet/preview', { method: 'POST', body: { mode: null } });
  };

  renderPetOptions();
  renderLocalPets();
  renderMarketList();
  updateControls();
  return pane;
}
