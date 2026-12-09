// 状态栏统计：主界面底部右下角一行小字，按用户配置的顺序显示统计项。
// 会话项（最近输出速率 / 上下文占用 / 提问次数）跟随当前会话，无选中会话时自动隐藏；
// 全局项（今日 / 累计 token、任务总数）优先取官方使用统计（云端，5 分钟刷新），
// 回退本地聚合。数据 2 秒刷新一次；上下文占用读官方输入框工具栏的窗口显示
//（“已用 497,101 / 总量 1,000,000”），按官方同款格式渲染。
import { t, rpc, getConfig, isZhLocale, isCjkLocale, DEFAULT_STATUS_ITEMS } from '../core.js';
import { CTX_WORDS } from '../locales/host-texts.js';
import { ensureStyle } from '../ui.js';

// 上下文显示的判定词（各语言见 locales/host-texts.js）拼成忽略大小写的正则
const CTX_WORD_RE = new RegExp(CTX_WORDS.join('|'), 'i');

let enabled = true;
let items = DEFAULT_STATUS_ITEMS.map((x) => ({ ...x }));
let barEl = null;
let liftedPane = null; // 为状态栏让出底部空间而加过 margin-bottom 的滚动容器
// 状态栏区域只有输入框下的官方留白时上下一共 3px，太挤：把滚动容器底再抬
// 10px（输入框随之上移），状态栏上下留白各约 8px
const BAR_LIFT = 10;
let lastStats = null; // /stats/usage 响应缓存（失败保旧值）
let lastSid = null; // 上次取数的会话 id：切换会话即作废缓存，不显示上个会话的速率
let statsSid = null; // lastStats 取数时的会话 id：渲染时对不上就不用（切会话瞬间不顶旧值）
let tickSeq = 0; // 在途请求序号：过期响应丢弃，不覆盖新值

// 流式输出速率估算：usage 缺失的模型（部分供应商不回传 token 数）和长调用
// 生成期间没有真实数据，按最后一行回答的文本增长估算（约 2 字符/token 折算，
// 标 ≈）。长调用生成中官方 60 秒窗口值要等调用结束才更新，会长时间不动；
// 文本在增长时优先用估算，流停止后切回官方真实值
const EST_CHARS_PER_TOKEN = 2;
const EST_WINDOW_MS = 8000; // 估算窗口：单个 2 秒采样太抖，慢速段会算出 1 tok/s，下个窗口又跳回几十
const EST_MIN_SPAN_MS = 2000; // 刚起步只有一两次采样时的分母下限
let streamSample = null; // 上一次采样 { len, at }
let streamGrowth = []; // 窗口内每次采样的增量 [{ at, chars }]，chars 只记正增长
let streamEst = null; // 最近一次估算 { value, at }
let streamRow = null; // 上一次采样的回答行元素：换了行（新一轮）就清空窗口，不拿两行拼增量

// 输入框（composer）：优先在 main/form 里找，弹窗里的 textarea/contenteditable
//（重命名等）排在文档前面时不会抢位；找不到再退回全文档第一个
function composerEl() {
  return document.querySelector('main textarea, main [contenteditable=true], form textarea, form [contenteditable=true]')
    || document.querySelector('textarea, [contenteditable=true]');
}

// 往窗口里加一次采样并算出速率：窗口内字符增量之和 ÷ 窗口时长。
// 负增量记 0——流式渲染时 markdown 重排会让 textContent 变短，那不是“倒着输出”
function addStreamSample(book, len, prevLen, at) {
  book.push({ at, chars: Math.max(0, len - prevLen) });
  while (book.length > 1 && at - book[0].at > EST_WINDOW_MS) book.shift();
  if (book.length < 2) return null;
  let chars = 0;
  for (const s of book) chars += s.chars;
  const span = Math.max(EST_MIN_SPAN_MS, at - book[0].at);
  return chars / EST_CHARS_PER_TOKEN / (span / 1000);
}

function sampleStream() {
  // 采样最后一条回答行的文本长度：速率本来就是它的增长。原先取整个 main 的
  // textContent 长度，长会话那是 MB 级字符串，每 2 秒拼一次太贵；回答行不含
  // 输入框，用户打字不会被算成生成，不再需要扣减输入框长度
  const rows = document.querySelectorAll('[class*="@md/conversation"] [class*="assistant-row"]');
  const last = rows.length ? rows[rows.length - 1] : null;
  // 换了回答行 = 新一轮：窗口里留着上一行的增量会把开头几十秒的速率拉高
  if (last !== streamRow) { streamRow = last; streamGrowth = []; }
  const len = last ? (last.textContent || '').length : 0;
  const now = Date.now();
  const prev = streamSample;
  streamSample = { len, at: now };
  if (!prev || now - prev.at < 500) return null; // 没增长 = 没在生成
  const value = addStreamSample(streamGrowth, len, prev.len, now);
  // 只在文本还在增长时更新估算时刻：流停了（工具调用、思考停顿）5 秒后切回官方值
  if (len > prev.len && value != null) streamEst = { value, at: now };
  return len > prev.len ? value : null;
}
let lastRenderedHtml = null; // renderBar 去重：内容没变不重写 DOM

// —— 工具 ——

// 选中会话的 id：优先读会话面板自身的 data-session-id（官方属性，跟着对话视图
// 走——侧栏项目折叠后选中行会从 DOM 卸载，只认行会让整组会话项消失），
// 再回退 bg-selected 行；都没有返回空串
function selectedSessionId() {
  const pane = document.querySelector('[data-session-id]');
  const pid = pane ? pane.getAttribute('data-session-id') : '';
  if (pid && /^(?:sess|session)_/.test(pid)) return pid;
  // 交给选择器引擎找选中行（比全表扫 className 快，语义相同）
  const row = document.querySelector('[data-task-item-key].bg-selected');
  const key = row ? row.getAttribute('data-task-item-key') : '';
  const i = key.lastIndexOf(':sess');
  return i > 0 ? key.slice(i + 1) : '';
}

// 官方输入框工具栏的上下文显示：title 形如“上下文已用 61,400 / 总量 1,000,000”，
// 解析出已用与总量；读不到返回 null（ctx 项回退按会话记录估算 token 数）。
// 各语言模板不同：en“Context usage 61,400 of 1,000,000”、ja“コンテキスト使用量
// 61,400 / 1,000,000”、ko/hi 总量在前（“컨텍스트 사용량 1,000,000 중 61,400”、
// “कॉन्टेक्स्ट उपयोग: 10,00,000 में से 61,400”）、ru“Использование контекста:
// 61 400 из 1 000 000”、es/pt“Uso de contexto: 61.400 de 1.000.000”、
// id“Penggunaan konteks: 61.400 dari 1.000.000”、tr“Bağlam kullanımı: 61.400 / 1.000.000”。
// 模板只有两个数，按大小取小的为已用，兼容 ko/hi 的倒序。
function parseCtxTitle(text) {
  if (!CTX_WORD_RE.test(text)) return null;
  // 数字分隔符跟随 Intl.NumberFormat：en/zh/ja 用逗号，ru/ko 用空格（含 NBSP），
  // es/pt/id/tr 用点，hi 用印度分组逗号
  const nums = [...String(text).matchAll(/\d[\d,.\s   ']*/g)]
    .map((m) => Number(m[0].replace(/[^\d]/g, '')));
  if (nums.length < 2) return null;
  const used = Math.min(nums[0], nums[1]);
  const size = Math.max(nums[0], nums[1]);
  return used > 0 && size >= used ? { used, size } : null;
}

// 直接在全文档找（该显示全局唯一），排除自己渲染的 title。
// 命中过的元素记下来：每轮全文档扫 [title] 太贵，元素还在就直接读它
let ctxEl = null;
let ctxMissAt = 0; // 全档扫落空后的时刻：30 秒内不再扫（每 2 秒一轮照扫太贵）
function readCtx() {
  const parse = (el) => parseCtxTitle(el.getAttribute('title') || el.getAttribute('aria-label') || '');
  if (ctxEl && ctxEl.isConnected) {
    const hit = parse(ctxEl);
    if (hit) return hit;
    ctxEl = null; // 内容变了/被替换成自己的 title：重新全量找
  }
  if (Date.now() - ctxMissAt < 30_000) return null; // 上次全档扫落空：退避期内不重扫
  for (const el of document.querySelectorAll('[title], [aria-label]')) {
    if (el.closest('.zcodepro-statusbar')) continue;
    const hit = parse(el);
    if (hit) { ctxEl = el; return hit; }
  }
  ctxMissAt = Date.now();
  return null;
}

// 官方使用统计（设置 → 数据与统计 → 使用统计 的同款服务）：真累计/今日/任务数，
// 比本地 rollout 聚合完整。云端接口低频刷新（5 分钟一次），失败静默回退本地数据
let usageSvc = null;
let official = null; // { todayTokens, totalTokens, totalSessions }
let officialAt = 0;
let officialFails = 0; // 连续失败次数：接口长期不可用时拉长重试间隔，别每 30 秒全量扫一遍 fiber
// 从 React fiber 树遍历（newtab-panels.js 同款）
function eachFiber(visit) {
  const rootEl = document.getElementById('root');
  const key = rootEl && Object.keys(rootEl).find((k) => k.startsWith('__reactContainer$'));
  if (!key) return;
  let visited = 0;
  const walk = (f) => {
    if (!f || visited > 200000) return false;
    visited++;
    if (visit(f)) return true;
    return walk(f.child) || walk(f.sibling);
  };
  walk(rootEl[key]);
}

function findUsageService() {
  let found = null;
  const seen = new Set();
  const scan = (o) => {
    if (!o || typeof o !== 'object' || seen.has(o) || found) return;
    seen.add(o);
    if (typeof o.usageStatsService === 'object' && o.usageStatsService) { found = o.usageStatsService; return; }
    for (const v of Object.values(o)) if (v && typeof v === 'object') scan(v);
  };
  eachFiber((f) => {
    for (const h of [f.memoizedProps, f.memoizedState]) {
      if (!h || typeof h !== 'object') continue;
      scan(h);
      if (found) return true;
    }
    return false;
  });
  return found;
}
function refreshOfficial() {
  // 成功后 5 分钟刷新一次；尚未成功（页面刚加载服务未就绪等）30 秒起试，
  // 连续失败指数退避到 10 分钟封顶——服务缺失时 fiber 全遍历每次几十到几百毫秒
  const period = official ? 5 * 60_000 : Math.min(30_000 * 2 ** officialFails, 10 * 60_000);
  if (Date.now() - officialAt < period) return;
  officialAt = Date.now();
  void (async () => {
    try {
      if (!usageSvc) usageSvc = findUsageService();
      if (!usageSvc || typeof usageSvc.getAppUsageSnapshot !== 'function') return;
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const [all, d7] = await Promise.all([
        usageSvc.getAppUsageSnapshot({ range: 'all', timeZone }),
        usageSvc.getAppUsageSnapshot({ range: '7d', timeZone }),
      ]);
      const now = new Date();
      const key = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
      // 找不到当天条目（日期键形态不符等）时保持 null：显示层回退本地聚合，
      // 不用 0 顶掉明明有值的本地数据
      let todayTokens = null;
      const day = ((d7 && Array.isArray(d7.dailyModelUsage)) ? d7.dailyModelUsage : []).find((d) => d.date === key);
      if (day) { todayTokens = 0; for (const m of day.models || []) todayTokens += Number(m.totalTokens) || 0; }
      official = {
        todayTokens,
        totalTokens: Number(all && all.summary && all.summary.totalTokens) || 0,
        totalSessions: Number(all && all.summary && all.summary.totalSessions) || 0,
      };
      officialFails = 0;
      renderBar();
    } catch {
      usageSvc = null; // 服务失效（页面重载等），下个周期重挖
      officialFails = Math.min(officialFails + 1, 6);
    }
  })();
}

// 全局组统计项（会话组之外的都算会话级）：两组之间渲染竖线分隔
const GLOBAL_GROUP = new Set(['todayTokens', 'totalTokens', 'tasks']);

// 各统计项的 lucide 图标（12px 内联，描边风格与官方一致）
const SB_ICONS = {
  tokRate: '<path d="m12 11 4-4"/><path d="M3.34 16a10 10 0 1 1 17.32 0"/>',
  ctx: '<path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/>',
  asks: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  today: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  total: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>',
  tasks: '<rect x="3" y="5" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>',
  inOut: '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
  hit: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a2 2 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a2 2 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  coins: '<circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/>',
};
const sbIcon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="zcodepro-sb-icon">${SB_ICONS[name]}</svg>`;

function fmtTokens(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

// 数值格式与官方“上下文容量”显示一致：中文界面按数量级用“万/亿”
//（48.4万、900万、3.5亿），不足一万显示原数；其它语言沿用 k/M 缩写
function fmtNum(n) {
  if (!isZhLocale()) return fmtTokens(n);
  if (n < 10000) return String(n);
  if (n >= 100000000) {
    const yi = Math.round((n / 100000000) * 10) / 10;
    return (yi % 1 === 0 ? String(yi) : yi.toFixed(1)) + '亿';
  }
  const wan = Math.round((n / 10000) * 10) / 10;
  if (wan >= 10000) return (Math.round((n / 1e8) * 10) / 10) + '亿'; // 万位四舍五入进到 1 万万 → 显示亿
  return (wan % 1 === 0 ? String(wan) : wan.toFixed(1)) + '万';
}

// —— 渲染 ——

// 文案模板里 {name} 占位符的替换：缺的键原样保留，不显示成 undefined
const fill = (tpl, map) => String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (k in map ? String(map[k]) : m));
// 输出速率的两个窗口：官方值是 helper 的 60 秒窗（rate60），
// 流式估算值是这里自己的 8 秒文本增长窗（EST_WINDOW_MS），悬停提示按来源取
const RATE_WINDOW_SEC_OFFICIAL = 60;
const RATE_WINDOW_SEC_EST = Math.round(EST_WINDOW_MS / 1000);
// 字符数：带千分位的原数，不走万/亿缩写——这里要看的是“差多少字”，
// 缩写成 3.6万 反而不好和别的数对比
const fmtCharCount = (n) => Number(n || 0).toLocaleString();

// 生成一项的 { html, title, tone }；数据不可得返回 null（该项隐藏）。
// 每项 = 图标 + 短标签 + 数值（标签跟随界面语言），悬停 title 给全名与明细
function itemContent(id, L) {
  const g = lastStats && lastStats.global;
  const label = (text) => `<em>${text}</em>`;
  switch (id) {
    case 'tokRate': {
      const sid = selectedSessionId();
      if (!sid) return null; // 无选中会话不显示
      // 官方净生成口径：本会话树（含子代理）最近 60 秒窗内主轮请求的
      // Σ输出 ÷ Σ净生成秒数（与 Token 调试/每轮标注同款公式）；usage 全缺
      //（供应商不回传 token）才用文本增长估算兜底——估算按 2 字符/token 折算，
      // 实测虚高 2-4 倍，有真实数据时绝不能让它抢显示。
      // 例外：长调用正在生成时官方值要等调用结束才更新，文本还在增长的这
      // 几秒内先用估算，流停止后自动切回官方值
      const s = (lastStats && statsSid === sid) ? lastStats.sessionSummary : null;
      const tps = s && s.tps != null ? s.tps : null;
      const est = streamEst ? streamEst.value : null;
      const streaming = !!(streamEst && Date.now() - streamEst.at < 5000);
      const useEst = streaming && est != null;
      const shown = useEst ? est : (tps != null ? tps : est);
      if (shown == null) return null;
      const estMark = useEst || tps == null ? '≈' : '';
      // 提示里的窗口秒数跟着数据来源走：官方值是 60 秒窗，估算值是 8 秒文本增长窗，
      // 说成 60 秒会误导（估算根本没看那么久）。估算值另外说明是按什么估的
      const sec = useEst || tps == null ? RATE_WINDOW_SEC_EST : RATE_WINDOW_SEC_OFFICIAL;
      const detail = useEst
        ? L.sbTokRateStreaming
        : tps != null
          ? ''
          : L.sbTokRateNoData;
      return {
        html: sbIcon('tokRate') + label(L.sbLabelOut) + `<b>${estMark}${fmtNum(Math.round(shown * 10) / 10)} tok/s</b>`,
        title: fill(L.sbTokRateTip, { sec: String(sec), value: `${estMark}${Math.round(shown * 10) / 10}` })
          + (detail ? (isCjkLocale() ? '，' : ', ') + detail : ''),
        tone: '',
      };
    }
    case 'ctx': {
      const dom = readCtx();
      if (dom) {
        const pct = Math.round((dom.used / dom.size) * 1000) / 10;
        const tone = pct >= 95 ? 'danger' : pct >= 80 ? 'warn' : '';
        // 悬停补充构成：工具定义的估算体积与占比（后端从 model-io 末条请求量出来的
        // 字符折算值，标 ≈）。占比按“已用”算：工具定义是这次请求真实带上的内容，
        // 除窗口总量会把“占 79%”显示成“占 25%”，看不出问题在哪
        const cs = (lastStats && statsSid === selectedSessionId()) ? lastStats.ctxShape : null;
        const sep = isCjkLocale() ? '，' : ', ';
        // 提示依次给：窗口占用 → 系统提示词 → 技能清单（技能数 + 体积）。
        // 系统提示词给字符数：折算 token 的误差实测很大（官方 input 对不上），
        // 字符数是确定的。skill 是系统提示词的一部分，写成“其中”
        const sysTip = cs && cs.systemChars > 0
          ? sep + fill(L.sbTipSystem, { chars: fmtCharCount(cs.systemChars) })
            + (cs.skillCount > 0 ? fill(L.sbTipSkills, {
              count: String(cs.skillCount), chars: fmtCharCount(cs.skillChars),
            }) : '')
          : '';
        // 技能那段模板自带前缀（中文用逗号、英文用括号），不要在外面再加分隔符
        return {
          html: sbIcon('ctx') + label(L.sbLabelCtx) + `<b>${fmtNum(dom.used)}/${fmtNum(dom.size)}${isCjkLocale() ? '（' : '('}${pct}%${isCjkLocale() ? '）' : ')'}</b>`,
          title: `${L.sbItemCtx}${isCjkLocale() ? '：' : ': '}${dom.used.toLocaleString()} / ${dom.size.toLocaleString()}${sysTip}`,
          tone,
        };
      }
      return null; // 官方窗口数据不在（视图切换间隙等）时该项隐藏
    }
    case 'questions': {
      // 轮数按 turn_id 去重、请求数是主模型调用条数：同一轮工具循环会发多次请求，
      // 两个数出自同一批 model_usage 行（后端 summary）。子代理是独立会话记录，
      // 悬停里单独给它们的合计，不混进主会话的数
      const s = (lastStats && statsSid === selectedSessionId()) ? lastStats.sessionSummary : null;
      if (!s || !(s.turns > 0 || s.requests > 0)) return null;
      const turns = s.turns || 0;
      const requests = s.requests || 0;
      const subTurns = s.subTurns || 0;
      const subRequests = s.subRequests || 0;
      // 数字与单位各占一个子项：间距由状态项的 flex gap 统一给（ui.js 的
      // .zcodepro-statusbar > span），不在文案里写空格，和“输入/输出”等项一致
      const pair = (n, unit) => `<b>${fmtNum(n)}</b><em>${unit}</em>`;
      return {
        html: sbIcon('asks') + pair(turns, L.sbUnitTurns) + pair(requests, L.sbUnitRequests),
        // 窄屏降级：只留轮数，请求数省掉
        compactHtml: sbIcon('asks') + pair(turns, L.sbUnitTurns),
        // 悬停给精确值（与上下文/输入输出两项一致，不走万/亿缩写）
        title: fill(L.sbQuestionsTip, {
          turns: turns.toLocaleString(),
          requests: requests.toLocaleString(),
          subTurns: subTurns.toLocaleString(),
          subRequests: subRequests.toLocaleString(),
        }),
      };
    }
    case 'inOut': {
      const s = (lastStats && statsSid === selectedSessionId()) ? lastStats.sessionSummary : null;
      return s && s.totalIn + s.totalOut > 0 ? {
        html: sbIcon('inOut') + label(L.sbLabelInOut) + `${fmtNum(s.totalIn)}/${fmtNum(s.totalOut)}`,
        // 子代理单独一段：它们是独立会话记录，不混进主会话的累计
        title: `${L.sbItemInOut}${isCjkLocale() ? '：' : ': '}${s.totalIn.toLocaleString()} / ${s.totalOut.toLocaleString()}`
          + (s.subRequests > 0
            ? (isCjkLocale() ? '，' : ', ') + fill(L.sbTipSubInOut, { in: (s.subIn || 0).toLocaleString(), out: (s.subOut || 0).toLocaleString() })
            : ''),
      } : null;
    }
    case 'avgHit': {
      const s = (lastStats && statsSid === selectedSessionId()) ? lastStats.sessionSummary : null;
      return s && s.hitRate != null ? {
        html: sbIcon('hit') + label(L.sbLabelHit) + `${(s.hitRate * 100).toFixed(2)}%`,
        title: `${L.sbItemHit}${isCjkLocale() ? '：' : ': '}${(s.hitRate * 100).toFixed(2)}%`,
      } : null;
    }
    case 'todayTokens': {
      const n = (official && official.todayTokens != null) ? official.todayTokens : (g ? g.todayTokens : 0);
      return n > 0 ? { html: sbIcon('today') + label(L.sbLabelToday) + fmtNum(n) } : null;
    }
    case 'totalTokens': {
      const n = official ? official.totalTokens : (g ? g.totalTokens : 0);
      return n > 0 ? { html: sbIcon('total') + label(L.sbLabelTotal) + fmtNum(n) } : null;
    }
    case 'tasks': {
      const n = official ? official.totalSessions : (g ? g.tasks : 0);
      return n > 0 ? { html: sbIcon('tasks') + label(L.sbLabelTasks) + String(n) } : null;
    }
    default:
      return null;
  }
}

// 输入框所在的滚动容器：会话视图里输入框区是 sticky 在聊天滚动容器底部的，
// 容器下边缘之外的像素会被裁掉。状态栏挤在输入框后面时，滚一下就被裁没。
function clipPane(el) {
  for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    if (/(auto|scroll|hidden)/.test(getComputedStyle(n).overflowY)) return n;
  }
  return null;
}

function renderBar() {
  // 3.16.1 的输入框是 contenteditable（旧版是 textarea），两种都认
  const ta = composerEl();
  const host = ta && (ta.closest('form') || ta.parentElement);
  if (!enabled || !host || !host.parentElement) {
    if (barEl) barEl.remove();
    barEl = null;
    if (liftedPane) { liftedPane.style.marginBottom = ''; liftedPane = null; }
    lastRenderedHtml = null; // 元素没了，去重基线同步清空，重建后首渲染不被跳过
    return;
  }
  // 会话视图：状态栏挪到滚动容器外（容器父级带定位），按输入框的横向位置绝对
  // 定位、贴容器底，滚动裁不到它；新建会话视图没有滚动裁剪，仍在输入框后面排
  // （下方是官方功能按钮区，不能往下压）。
  // 按选中会话判定视图（按钮区与状态条不在同一父容器，兄弟判断不可用）
  const hasSession = !!selectedSessionId();
  const pane = hasSession ? clipPane(host) : null;
  const mount = pane && pane.parentElement && getComputedStyle(pane.parentElement).position !== 'static'
    ? pane.parentElement
    : host.parentElement;
  if (!barEl || !barEl.isConnected || barEl.parentElement !== mount) {
    if (!barEl) {
      barEl = document.createElement('div');
      barEl.className = 'zcodepro-statusbar';
      lastRenderedHtml = null; // 新元素：内容基线作废
    }
    if (mount === host.parentElement) mount.insertBefore(barEl, host.nextSibling);
    else mount.append(barEl);
  }
  if (mount !== host.parentElement) {
    // 给状态栏让出上下留白：滚动容器底抬 BAR_LIFT，输入框随之上移
    if (liftedPane && liftedPane !== pane) liftedPane.style.marginBottom = '';
    liftedPane = pane;
    liftedPane.style.marginBottom = `${BAR_LIFT}px`;
    const hr = host.getBoundingClientRect();
    const mr = mount.getBoundingClientRect();
    // 横跨输入框底到窗口底，内容垂直居中：上下留白相等
    barEl.style.position = 'absolute';
    // 绝对定位以父级 padding box 为参照，减去边框宽度
    barEl.style.left = `${Math.round(hr.left - mr.left - mount.clientLeft)}px`;
    barEl.style.width = `${Math.round(hr.width)}px`;
    barEl.style.top = `${Math.round(hr.bottom - mr.top - mount.clientTop)}px`;
    // 紧挨窗底（下方只剩几像素留白）才补到窗口底；下方还有终端等面板时只贴
    // 到列底，否则整条会伸进面板区被盖住，只剩上面那截留白
    const below = innerHeight - mr.bottom;
    barEl.style.bottom = `${below >= 0 && below <= 8 ? Math.round(mr.bottom - innerHeight) : 0}px`;
    barEl.style.zIndex = '20';
    barEl.style.marginBottom = '0';
    barEl.style.paddingTop = '0';
    barEl.style.paddingBottom = '0';
  } else {
    if (liftedPane) { liftedPane.style.marginBottom = ''; liftedPane = null; }
    barEl.style.position = '';
    barEl.style.left = '';
    barEl.style.width = '';
    barEl.style.top = '';
    barEl.style.bottom = '';
    barEl.style.zIndex = '';
    barEl.style.paddingTop = '';
    barEl.style.marginBottom = hasSession ? '-14px' : '0';
    barEl.style.paddingBottom = hasSession ? '0' : '7px';
  }
  const L = t();
  const entries = [];
  for (const it of items) {
    if (!it.on) continue;
    const c = itemContent(it.id, L);
    if (!c) continue;
    entries.push({ id: it.id, group: GLOBAL_GROUP.has(it.id) ? 'g' : 's', ...c });
  }
  // 会话项与全局项之间用竖线分隔（比项间的 · 更强的分界）；组内项之间用 ·，
  // 跨组竖线两侧不再叠加 ·。隐藏的项在拼 html 之前就排除，圆点与竖线随
  // 重建渲染，不会悬空在行首行尾
  const SEP = '<span class="zcodepro-statusbar-sep">·</span>';
  const GROUPSEP = '<span class="zcodepro-statusbar-groupsep"></span>';
  const buildHtml = (hidden, compact) => {
    const parts = [];
    let lastGroup = '';
    for (const e of entries) {
      if (hidden.has(e.id)) continue;
      if (lastGroup && e.group !== lastGroup) parts.push(GROUPSEP);
      lastGroup = e.group;
      const body = (compact && e.compactHtml) ? e.compactHtml : e.html;
      // 没有 title 的项不挂悬停提示（今日/累计/任务三项只显示数值）
      const titleAttr = e.title ? ` title="${e.title.replace(/"/g, '&quot;')}"` : '';
      parts.push(`<span${titleAttr}${e.tone ? ` data-tone="${e.tone}"` : ''}>${body}</span>`);
    }
    return parts.reduce((acc, p, i) => {
      if (i === 0) return p;
      if (p === GROUPSEP || parts[i - 1] === GROUPSEP) return acc + p;
      return acc + SEP + p;
    }, '');
  };
  // 数值没变就不重写 DOM：每 2 秒 tick 全量重建会在流式渲染期持续触发布局
  //（CPU 剖析中 renderBar 是我们唯一上榜的函数）
  // 超宽自适应：单行不折行，放不下就按 HIDE_ORDER 隐藏次要项直到放下；
  // 输出/平均命中/上下文 三项不参与隐藏（必够放）
  // 降级分两级：先把有 compactHtml 的项换成精简版（问题项只留轮数），
  // 全换完还放不下，再按 HIDE_ORDER 整项隐藏
  const hidden = new Set();
  let compact = false;
  for (let guard = 0; guard <= HIDE_ORDER.length + 1; guard++) {
    const html = buildHtml(hidden, compact);
    barEl.style.display = html ? '' : 'none';
    if (html !== lastRenderedHtml) {
      lastRenderedHtml = html;
      barEl.innerHTML = html;
    }
    // 子项 flex-shrink:0，子项宽度求和即真实内容宽（scrollWidth 量不出被压缩的）
    const gap = 8;
    let sum = 0;
    for (const c of barEl.children) sum += c.getBoundingClientRect().width + gap;
    if (sum - gap <= host.clientWidth + 2) break;
    if (!compact && entries.some((e) => e.compactHtml && !hidden.has(e.id))) { compact = true; continue; }
    const next = HIDE_ORDER.find((id) => !hidden.has(id));
    if (!next) break;
    hidden.add(next);
  }
}

// 超宽时的隐藏顺序（先隐左边的）：剩 输出/平均命中/上下文 三项必够放
const HIDE_ORDER = ['tasks', 'questions', 'totalTokens', 'todayTokens', 'inOut'];

async function tick() {
  if (!enabled || document.hidden) return;
  refreshOfficial();
  // 全局项优先取官方快照（5 分钟一更）：就绪后不再每 2 秒拉本地聚合——
  // helper 侧聚合每次都要遍历全部 rollout 记录（稳态实测约 13ms/次），
  // 官方不可用（刚启动/接口失败）时才回退本地轮询。
  // 例外：tokRate 项的速率与 ctx 项的构成提示都是会话级数据，要每 2 秒更新，
  // 启用时官方就绪也继续拉取；带 session 让速率只算本会话（今日/累计仍是全局，
  // 不受影响），两项都关时不带 session，helper 免掉会话级查询
  const wantRate = items.some((it) => it.on && it.id === 'tokRate');
  const wantSession = wantRate || items.some((it) => it.on && it.id === 'ctx');
  // 取数用严格选中行的会话 id（无选中就不取）：新建会话视图不白算，
  // 也保证 lastStats 与 itemContent 的隐藏判定同口径
  const sid = wantSession ? selectedSessionId() : '';
  if (!official || (wantSession && sid)) {
    // 切换会话即作废缓存与估算：不顶着“本会话”显示上一个会话的速率
    if (sid !== lastSid) { lastSid = sid; lastStats = null; streamSample = null; streamEst = null; streamGrowth = []; }
    sampleStream(); // 2 秒一次采样流式文本增长（估算与真实数据互补）
    const seq = ++tickSeq;
    // turns=0：状态栏只读 global，让 helper 跳过每轮分钟桶聚合
    const res = await rpc('/stats/usage?turns=0' + (sid ? '&session=' + encodeURIComponent(sid) : '')).catch(() => null);
    // 乱序的在途响应不采纳：快速切会话/切可见性会让旧请求晚到
    if (res && res.ok && seq === tickSeq) { lastStats = res; statsSid = sid; }
  }
  renderBar();
}

export function startStatusBar() {
  ensureStyle();
  const refreshCfg = () => {
    void getConfig().then((cfg) => {
      enabled = cfg.features ? cfg.features.statusBar !== false : true;
      const saved = cfg.statusBar && Array.isArray(cfg.statusBar.items) ? cfg.statusBar.items : null;
      if (saved) {
        // 保存的顺序为准（会话组在前已由设置保存时归一化；这里再归一化一次
        // 防御旧版本保存的交错顺序）；新版本新增的默认项按默认组位补齐
        // on 归一化与设置页同口径（on !== false 为开）：旧存档缺 on 字段时
        // 两处显隐判定一致
        const list = saved.filter((x) => DEFAULT_STATUS_ITEMS.some((d) => d.id === x.id)).map((x) => ({ ...x, on: x.on !== false }));
        const known = new Set(list.map((x) => x.id));
        for (const d of DEFAULT_STATUS_ITEMS) {
          if (!known.has(d.id)) {
            // 新默认项按默认位插入（而不是补到组末尾）：存量保存顺序下
            // 也能落在预期位置（本例 tokRate 在 index 0 = 上下文左边）
            list.splice(Math.min(DEFAULT_STATUS_ITEMS.indexOf(d), list.length), 0, { ...d });
          }
        }
        items = [
          ...list.filter((x) => !GLOBAL_GROUP.has(x.id)),
          ...list.filter((x) => GLOBAL_GROUP.has(x.id)),
        ];
      } else {
        items = DEFAULT_STATUS_ITEMS.map((x) => ({ ...x }));
      }
      renderBar();
    }).catch(() => {});
  };
  refreshCfg();
  window.addEventListener('zcodepro:config-changed', refreshCfg);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void tick(); });
  setInterval(() => { void tick(); }, 2000);
  // 视图切换（进新建会话、换会话等）时 DOM 变动立即重渲染（去抖 300ms）：
  // 否则状态条要等下一个 2 秒周期，期间残留上一个视图的统计项与间距
  let rerenderTimer = 0;
  new MutationObserver(() => {
    if (rerenderTimer) return;
    rerenderTimer = setTimeout(() => { rerenderTimer = 0; renderBar(); }, 300);
  }).observe(document.body, { childList: true, subtree: true });
}
