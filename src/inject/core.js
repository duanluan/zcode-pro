// 注入脚本公共工具：与 helper 通信、DOM 构建、多语言文案。
import zh from './locales/zh.js';
import en, { enErrors } from './locales/en.js';
import ja, { jaErrors } from './locales/ja.js';
import ko, { koErrors } from './locales/ko.js';
import ru, { ruErrors } from './locales/ru.js';
import es, { esErrors } from './locales/es.js';
import pt, { ptErrors } from './locales/pt.js';
import id, { idErrors } from './locales/id.js';
import hi, { hiErrors } from './locales/hi.js';
import tr, { trErrors } from './locales/tr.js';
import { RENAME_LABELS } from './locales/host-texts.js';

export const BOOT = typeof window !== 'undefined' ? (window.__ZCODEPRO__ || {}) : {};
export const HELPER_URL = BOOT.helperUrl || 'http://127.0.0.1:47889';

// token/helperUrl 必须在每次调用时实时读 window.__ZCODEPRO__：cli.mjs 重启后 helper 换了
// 随机 token，重新注入会被 index.js 的幂等守卫跳过、页面继续用旧闭包——若在模块求值时
// 固化成常量，旧闭包会永远拿旧 token 报 unauthorized。重注入的 bootstrap 会先更新
// window.__ZCODEPRO__，实时读即可对上新一轮 token。
function liveBoot() {
  return (typeof window !== 'undefined' && window.__ZCODEPRO__) || BOOT;
}
export { liveBoot };

export function rpc(path, options = {}) {
  const boot = liveBoot();
  return fetch((boot.helperUrl || HELPER_URL) + path, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-ZCodePro-Token': boot.token || '',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
    .then((r) => r.json())
    .catch((err) => ({ ok: false, error: String(err && err.message || err) }));
}

// 配置缓存：菜单每次打开时拉取，保证设置弹窗里的开关即时生效。
// 并发合并：config-changed 事件的多个监听方会同时 getConfig(true)（绕过
// 缓存），不合并时一次保存触发 N 个并发全量拉取（每个都是 helper 读盘+序列化）。
// force 不并入在途请求：保存后的刷新必须拿到保存后的内容，并入保存前发起的
// 请求会拿到旧值、还会把旧值写回缓存
let configCache = { value: null, at: 0 };
let configInflight = null;
let configGen = 0; // clearConfigCache 时 +1，作废在途请求写缓存的资格
export async function getConfig(force = false) {
  const now = Date.now();
  if (!force && configCache.value && now - configCache.at < 3000) return configCache.value;
  if (!force && configInflight) return configInflight;
  const gen = configGen;
  const p = (async () => {
    try {
      const res = await rpc('/config');
      if (res.ok && res.config) {
        if (gen === configGen) configCache = { value: res.config, at: Date.now() };
        return res.config;
      }
      return configCache.value || { features: {} };
    } finally {
      if (configInflight === p) configInflight = null;
    }
  })();
  configInflight = p;
  return p;
}
export function clearConfigCache() { configCache = { value: null, at: 0 }; configGen++; }

// 会话快捷切换的默认键位（按住 alt 再按）；settings 的“快捷键”标签页可改，
// 配置存在 config.shortcuts，未写的项回退到这里
export const DEFAULT_SHORTCUTS = {
  switchLast: 'z',       // 立即切到上次会话
  switchPrev: 'x',       // 弹窗中上移
  switchNext: 'c',       // 弹窗中下移
  switchRecent: 'e',     // 打开最近 10 条
  switchAttention: 'r',  // 打开运行中 / 未查看
};

// 状态栏任务统计项的两个组：会话级跟随当前会话，全局级始终显示；
// 设置里两节各自排序，保存时归一化为会话组在前（状态栏两组间一道竖线）
export const STATUS_SESSION_IDS = new Set(['ctx', 'questions', 'tokRate', 'inOut', 'avgHit']);
export const STATUS_GLOBAL_IDS = new Set(['todayTokens', 'totalTokens', 'tasks']);

// 状态栏统计项的默认清单（顺序即默认显示顺序）；设置 → 外观 → 状态栏里
// 可调顺序与显隐，配置存在 config.statusBar.items（整表覆盖）
// 每轮回答统计项（turn-usage.js）：回答末尾标注的四段，各自可显隐（顺序固定）
export const DEFAULT_TURN_ITEMS = [
  { id: 'turnIn', on: true },      // 输入
  { id: 'turnOut', on: true },     // 输出
  { id: 'turnTps', on: true },     // TPS（输出 ÷ 净生成秒数，官方口径）
  { id: 'turnCache', on: true },   // 缓存命中率
  { id: 'turnTtft', on: true },    // 首 token 延迟（本轮首个请求）
  { id: 'turnReasoning', on: true }, // 思考 token（含在输出里）
];

export const DEFAULT_STATUS_ITEMS = [
  { id: 'tokRate', on: true },        // 最近输出 tokens/s（60 秒窗口，本会话）
  { id: 'avgHit', on: true },        // 平均缓存命中率（本会话）
  { id: 'inOut', on: true },         // 累计输入/输出（本会话主轮请求）
  { id: 'ctx', on: true },            // 上下文占用
  { id: 'questions', on: true },     // 主请求数（官方 model_usage 口径）
  { id: 'todayTokens', on: true },    // 今日 token（今天的会话记录完整，数据准确）
  { id: 'totalTokens', on: true },    // 累计 token（官方使用统计，全历史）
  { id: 'tasks', on: true },         // 任务总数
];

// —— ZCode 版本判断（按官方版本启用/停用功能）——
// 版本来源：启动器从 app.asar 读出后写进 bootstrap（window.__ZCODEPRO__.zcodeVersion），
// 只经注入 bootstrap 传进页面（helper 的 /config 响应不带这个字段）。读不到时为空串，
// 各判断保持旧行为。
export function zcodeAppVersion() {
  const v = liveBoot().zcodeVersion;
  return typeof v === 'string' && v ? v : '';
}

export function zcodeVersionGte(version, major, minor, patch = 0) {
  // 允许两段式版本（"3.17"）与前缀 v，缺省段按 0；预发布号（-rc.1 等）截在正式
  // 版段后不参与比较、按正式版处理——取舍：预发布版也按新版启用功能，比误判回
  // 老版本少丢功能
  const m = String(version || '').match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2] || 0), c = Number(m[3] || 0);
  return a > major || (a === major && (b > minor || (b === minor && c >= patch)));
}

// 官方“编辑项目”（修改项目名称 + 多文件夹）自 3.16.1 起提供
export function officialRenameSupported() {
  return zcodeVersionGte(zcodeAppVersion(), 3, 16, 1);
}

// 新侧栏检测（3.16.1 起“虚拟项目”重构，workspace-item 系列节点已下线）：
// 版本 >= 3.16.1，或页面出现 section[data-project-id] 项目行（覆盖版本读不到的
// 构建）。一旦命中即记住——同一会话内侧栏不会退回旧结构。
let newSidebarCached = false;
export function isNewProjectSidebar() {
  if (newSidebarCached) return true;
  if (officialRenameSupported()) { newSidebarCached = true; return true; }
  try {
    if (document.querySelector('section[data-project-id]')) { newSidebarCached = true; return true; }
  } catch { /* ignore */ }
  return false;
}

// 界面语言：与官方 IntlProvider 的解析一致——先读应用的 localStorage 偏好
// （zcode-locale-preference：zh-CN/en-US/ja-JP/ko-KR/ru-RU/system），显式偏好直接生效；
// 'system' 或未设置时官方在主进程用系统首选语言解析（macOS 上可能与渲染进程的
// navigator.language 不一致：系统是中文而 Chromium 报 en-US，导致注入界面误判成英文）。
// 这里通过 preload 暴露的 window.zcode.getSystemLocale()（IPC，异步）取主进程结果并缓存；
// 取回前先按 navigator.language 兜底，避免阻塞首次渲染。
// 语言代码按前缀归一：zh/ja/ko/ru/en/es/pt/id/hi/tr → 官方支持的十种，其余视为未知。
// 4.1.2 新增 es-ES/pt-BR/id-ID/hi-IN/tr-TR；自有界面文案十种语言全覆盖，
// 未识别的语言在 t() 回退英文
export function normalizeUiLocale(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (!s || s === 'system') return '';
  if (s.startsWith('zh')) return 'zh-CN';
  if (s.startsWith('en')) return 'en-US';
  if (s.startsWith('ja')) return 'ja-JP';
  if (s.startsWith('ko')) return 'ko-KR';
  if (s.startsWith('ru')) return 'ru-RU';
  if (s.startsWith('es')) return 'es-ES';
  if (s.startsWith('pt')) return 'pt-BR';
  if (s.startsWith('id')) return 'id-ID';
  if (s.startsWith('hi')) return 'hi-IN';
  if (s.startsWith('tr')) return 'tr-TR';
  return '';
}

let cachedSystemLocale = null; // 官方语言代码之一 | null（尚未取回）

export function startLocaleResolver() {
  if (cachedSystemLocale !== null) return; // 已取回则跳过，避免重复 IPC（index.js 会调用两次）
  const get = typeof window !== 'undefined' ? window.zcode?.getSystemLocale : null;
  if (typeof get !== 'function') return;
  Promise.resolve(get())
    .then((locale) => {
      if (typeof locale === 'string' && locale) {
        // 兼容 'zh-Hans-CN'、'ja_JP' 等原始格式，按前缀归一到官方语言代码
        cachedSystemLocale = normalizeUiLocale(locale) || 'en-US';
      }
    })
    .catch(() => { /* 取回失败：沿用 navigator.language 兜底 */ });
}

let uiLocaleCache = { at: 0, v: null };
export function uiLocale() {
  // 结果缓存 3 秒：一轮渲染里要调十几次，localStorage 每次读有成本；
  // 语言切换本来就会重载界面，短缓存跟得上
  if (uiLocaleCache.v && Date.now() - uiLocaleCache.at < 3000) return uiLocaleCache.v;
  let pref = null;
  try { pref = window.localStorage.getItem('zcode-locale-preference'); } catch { /* ignore */ }
  const v = normalizeUiLocale(pref)
    || normalizeUiLocale(cachedSystemLocale)
    || normalizeUiLocale(navigator.language)
    || 'en-US';
  uiLocaleCache = { at: Date.now(), v };
  return v;
}

export function isZhLocale() {
  // 中文界面判断：只用于中文标点、数字单位等格式差异；界面文案由 t() 按五种语言取
  return uiLocale() === 'zh-CN';
}

// 中文/日文共用全角标点（括号、冒号、顿号、分号）
export function isCjkLocale() {
  const loc = uiLocale();
  return loc === 'zh-CN' || loc === 'ja-JP';
}

// 官方任务菜单“重命名任务”的各语言标签（i18n 键 taskList.rename，见
// locales/host-texts.js）；右键菜单注入与重命名弹窗预填都按它识别
export function isRenameLabel(text) {
  const s = String(text || '').trim().toLowerCase();
  return RENAME_LABELS.some((label) => s.includes(label.toLowerCase()));
}

// 行是否还在流式输出：4.1.2 起宿主不再给流式中的行挂 [data-is-streaming]，
// 改看行所属 assistant-turn 包装层里的 [data-testid="chat-loading"]（思考/工具/
// 续写期间在场，回合结束消失）。找不到包装层或加载标记都按不在流式处理，
// 与旧行为一致（判不出就先处理）。
export function isTurnStreaming(el) {
  const turn = el && el.closest && el.closest('[class*="assistant-turn"]');
  return !!(turn && turn.querySelector('[data-testid="chat-loading"]'));
}

// 界面文案：ZCode 支持的十种语言各一套（字典在 locales/，zh/en/ja/ko/ru/es/pt/id/hi/tr
// 各一本）；未识别的语言回退英文
const LOCALE_DICTS = {
  'zh-CN': zh, 'en-US': en, 'ja-JP': ja, 'ko-KR': ko, 'ru-RU': ru,
  'es-ES': es, 'pt-BR': pt, 'id-ID': id, 'hi-IN': hi, 'tr-TR': tr,
};
export function t() {
  return LOCALE_DICTS[uiLocale()] || en;
}

// helper 错误消息的本地化映射（code → 文案）：helper 原文为中文，非中文界面按 code
const LOCALE_ERR_DICTS = {
  'en-US': enErrors, 'ja-JP': jaErrors, 'ko-KR': koErrors, 'ru-RU': ruErrors,
  'es-ES': esErrors, 'pt-BR': ptErrors, 'id-ID': idErrors, 'hi-IN': hiErrors, 'tr-TR': trErrors,
};

export function errText(res) {
  if (!res) return '';
  const loc = uiLocale();
  if (loc !== 'zh-CN') {
    // 本地语言缺该错误码时回退英文，不要露出 helper 的中文原文
    const msg = res.code && ((LOCALE_ERR_DICTS[loc] || {})[res.code] || enErrors[res.code]);
    if (msg) return msg;
  }
  return res.error || '';
}

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'style') el.setAttribute('style', v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) el.setAttribute(k, '');
      else if (v !== false && v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function closeRadixMenu(contentEl) {
  try {
    contentEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
  } catch { /* ignore */ }
}

// 观察 Radix 弹层（下拉菜单/弹出框）出现，回调 content 元素
export function observeRadixPopups(onPopup) {
  const seen = new WeakSet();
  const check = (node) => {
    if (!(node instanceof HTMLElement)) return;
    if (node.hasAttribute('data-radix-popper-content-wrapper')) {
      // wrapper 先出现，content 在下一帧内插入
      requestAnimationFrame(() => {
        const content = node.firstElementChild;
        if (content && !seen.has(content)) {
          seen.add(content);
          onPopup(content);
        }
      });
    }
    // 兜底：直接观察 role=menu 的 content。延迟一帧再回调——Radix 偶尔分两帧渲染
    // （先挂 menu 容器、下一帧才填菜单项），立即回调时菜单项为空，调用方找不到
    // 参照的菜单项就永远漏注入（菜单项填入不会再产生 role=menu 节点添加事件）
    if (node.getAttribute && node.getAttribute('role') === 'menu' && !seen.has(node)) {
      seen.add(node);
      requestAnimationFrame(() => {
        if (node.isConnected) onPopup(node);
      });
    }
  };
  const process = (mutations) => {
    for (const m of mutations) for (const n of m.addedNodes) check(n);
  };
  const observer = new MutationObserver(process);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  return observer;
}

export function itemsOf(menuEl) {
  return [...menuEl.querySelectorAll('[role="menuitem"]')];
}

export function itemText(item) {
  return (item.textContent || '').trim();
}
