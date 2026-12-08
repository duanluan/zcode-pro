// 注入层纯逻辑回归测试：自写假 document/Element 跑真实源码，零依赖。
// node scripts/test-inject-logic.mjs 直接跑，全绿退出码 0，有失败退出码 1。
// 断言风格与 scripts/test-usage-stats.mjs 一致（ok:/FAIL: 输出，结尾 all ok）。
//
// 做法：被测函数大多是模块内私有函数（没 export），没法直接 import。这里按
// 函数名从源文件截出完整源码（按括号配对找起止位置，字符串/模板串/注释/
// 正则里的括号会跳过），拼进 new Function 的函数体里执行，DOM、t()、
// isZhLocale()、rpc 等换成测试里的假实现。截取也支持 const（含 export const）；
// 跨文件常量（locales/host-texts.js 的语言表等）单独截出，按依赖顺序拼在
// 被测函数前面。截取或装配失败时对应断言报 FAIL 并跳过，不中断整个测试。
//
// 各断言对应的源码行为：
// - turn-usage.js scan() 的区间归属（假 DOM 跑真实 scan）：每条回答拥有
//   "自己的提问时刻 <= 桶完成时刻 < 下一条提问时刻" 的全部调用；比窗口里
//   最早的行还早的桶丢弃；桶完成时刻与行的提问时刻分属两天的丢弃；最后一条
//   回答收到其后所有桶；in+out 全为 0 的行不注入；重扫先删旧标注再注入；
//   统计开关关掉时清标注不注入；页面隐藏时不注入；切换会话先清空桶。
// - turn-usage.js rowTimeTs（注入假 Date 固定当前时刻）：今天 HH:MM、
//   昨天|Yesterday HH:MM、月日 HH:MM（算出来在未来的按上一年）、其它文本 null。
// - turn-usage.js fmt、status-bar.js fmtNum/fmtTokens：中文 万/亿（含
//   99,999,999 进位成 1 亿）、英文 k/M/B；injectRow 的缓存命中率保留两位小数。
// - session-switch.js record()/idOf：unseen 按会话 id 归一后删除（两种键形
//   一起删）、MRU 去重置顶与条数上限。"运行结束记 unseen" 的规则在
//   collectEndedUnseen（从 setInterval 抽出的具名函数）里：截取真实函数跑
//   假输入（按 id 判消失、当前会话不记、current 为 null 不抛、超上限留最后 N 条）。
//   新建任务草稿的伪键 newTaskKeyOf/isNewTaskKey 与 alt+z 目标选择 switchTarget
//   同样截取真实函数：路径归一、有当前视图时跳过它、未知视图退回最近一条。
// - taskOrder.mjs spliceSubset：拖动子集按新顺序插回其原有最小位置，未拖动
//   的键保持相对次序。任务里写的是 session-switch.js，实际函数在 host 的
//   taskOrder.mjs（session-switch.js 里没有 spliceSubset），这里测真实现。
// - core.js isTurnStreaming：行所属 assistant-turn 包装层里有 chat-loading 即在
//   流式；没有包装层按不在流式处理（4.1.2 的流式判定，替代已移除的
//   data-is-streaming）。
//
// 没测的部分：
// - attentionList 的弹窗合并顺序：要再造一套 wsRunningKeys 的运行状态才有
//   意义，收益低，跳过。
// - rowTimeTs 对 25:00 这类越界时间不校验（new Date 会自然进位到第二天），
//   属现状，未断言。
// - 成对括号匹配器不处理模板串插值里的正则字面量（现有源码没有这种写法）。
import { readFileSync } from 'node:fs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
// 每段测试各自 try/catch：一段抛错记 FAIL，后面的段继续跑；async 段收集起来
// 在结尾统一 await（process.exit 会掐断未 await 的 promise 续体）
const pendingRuns = [];
const run = (name, fn) => {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pendingRuns.push(r.catch((err) => assert(false, name + ' 抛错: ' + (err && err.message))));
    }
  } catch (err) { assert(false, name + ' 抛错: ' + (err && err.message)); }
};

// —— 源码截取工具 —— //

// 给 src 生成掩码数组：true 表示该字符在字符串/模板串/注释/正则字面量里，
// 括号配对与语句扫描只看掩码为 false 的代码字符
function makeMask(src) {
  const mask = new Array(src.length).fill(false);
  const mark = (a, b) => { for (let j = a; j < b && j < src.length; j++) mask[j] = true; };
  const skipStr = (i) => {
    const q = src[i]; i++;
    while (i < src.length) {
      if (src[i] === '\\') i += 2;
      else if (src[i] === q) return i + 1;
      else i++;
    }
    return src.length;
  };
  // 模板串：整段（含 ${} 插值）都算非代码字符，插值里递归找配对的 }
  const skipTpl = (i) => {
    mark(i, i + 1); i++;
    while (i < src.length) {
      if (src[i] === '\\') { mark(i, i + 2); i += 2; continue; }
      if (src[i] === '`') { mark(i, i + 1); return i + 1; }
      if (src[i] === '$' && src[i + 1] === '{') { mark(i, i + 2); i = skipCode(i + 2); continue; }
      mark(i, i + 1); i++;
    }
    return src.length;
  };
  // 正则字面量：按前一个非空字符/单词判别除号与正则；判错就按除号只挪一位
  const skipRegex = (i) => {
    let cls = false, j = i + 1;
    while (j < src.length) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '\n') return i + 1;
      if (cls) { if (c === ']') cls = false; }
      else if (c === '[') cls = true;
      else if (c === '/') {
        j++;
        while (j < src.length && /[a-z]/i.test(src[j])) j++;
        mark(i, j);
        return j;
      }
      j++;
    }
    return i + 1;
  };
  const regexAllowed = (prevChar, prevWord) =>
    prevChar === '' || '(,=:[!&|?{};+-*%~^<>'.includes(prevChar)
    || ['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'instanceof', 'do', 'else'].includes(prevWord);
  // 模板串插值里的代码段：扫到配对的 } 为止
  const skipCode = (i) => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; mark(i, end); i = end; continue; }
      if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; mark(i, end); i = end; continue; }
      if (c === '"' || c === "'") { const e = skipStr(i); mark(i, e); i = e; continue; }
      if (c === '`') { i = skipTpl(i); continue; }
      if (c === '}') {
        if (depth === 0) { mark(i, i + 1); return i + 1; }
        depth--;
      } else if (c === '{') depth++;
      i++;
    }
    return src.length;
  };
  let i = 0, prevChar = '', prevWord = '', word = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; mark(i, end); i = end; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; mark(i, end); i = end; continue; }
    if (c === '"' || c === "'") { const e = skipStr(i); mark(i, e); i = e; prevChar = '"'; prevWord = ''; continue; }
    if (c === '`') { i = skipTpl(i); prevChar = '"'; prevWord = ''; continue; }
    if (c === '/' && regexAllowed(prevChar, prevWord)) { i = skipRegex(i); prevChar = '"'; prevWord = ''; continue; }
    if (/[A-Za-z0-9_$]/.test(c)) word += c;
    else { prevWord = word; word = ''; }
    prevChar = c;
    i++;
  }
  return mask;
}

// 从 src[open] 的 openCh 找配对的 closeCh，返回闭合字符位置，找不到返回 -1
function matchPair(src, mask, open, openCh, closeCh) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (mask[i]) continue;
    if (src[i] === openCh) depth++;
    else if (src[i] === closeCh) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// 截出 name 的完整源码：function 声明（去掉开头的 export；async 函数带着 async）
// 或 const 赋值语句。找不到、括号配对失败都返回 null，调用方报 FAIL 后跳过相关断言
function extractBinding(src, name, mask) {
  const fnRe = new RegExp('(?:^|[\\n;,{}])\\s*(?:export\\s+)?(async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = fnRe.exec(src);
  if (m) {
    const start = src.indexOf(m[1] ? 'async' : 'function', m.index);
    const paren = src.indexOf('(', start);
    const parenEnd = matchPair(src, mask, paren, '(', ')');
    if (parenEnd < 0) return null;
    let i = parenEnd + 1;
    while (i < src.length && (mask[i] || /\s/.test(src[i]))) i++;
    if (src[i] !== '{') return null;
    const end = matchPair(src, mask, i, '{', '}');
    return end < 0 ? null : src.slice(start, end + 1);
  }
  const cRe = new RegExp('(?:^|[\\n;,{}])\\s*(?:export\\s+)?const\\s+' + name + '\\s*=');
  const cm = cRe.exec(src);
  if (!cm) return null;
  const start = cm.index + cm[0].lastIndexOf('const');
  let depth = 0;
  for (let i = start + 5; i < src.length; i++) {
    if (mask[i]) continue;
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ';' && depth === 0) return src.slice(start, i + 1);
  }
  return null;
}

// —— 假 DOM —— //

const kebab = (s) => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

class FakeEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.parentElement = null;
    this.className = '';
    this.style = {};
    this._text = '';
    this._html = '';
    // dataset 与属性同源（真实 DOM 里 dataset.foo 对应 data-foo 属性），
    // 选择器按属性匹配，dataset 读写走同一张表
    const attrs = this.attrs;
    this.dataset = new Proxy({}, {
      set: (_t, k, v) => { attrs.set('data-' + kebab(String(k)), String(v)); return true; },
      deleteProperty: (_t, k) => { attrs.delete('data-' + kebab(String(k))); return true; },
      get: (_t, k) => (attrs.has('data-' + kebab(String(k))) ? attrs.get('data-' + kebab(String(k))) : undefined),
      has: (_t, k) => attrs.has('data-' + kebab(String(k))),
    });
  }
  get title() { return this.getAttribute('title') || ''; }
  set title(v) { this.setAttribute('title', String(v)); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  append(...els) { for (const e of els) { e.parentElement = this; this.children.push(e); } }
  remove() {
    if (this.parentElement) {
      const sib = this.parentElement.children;
      const i = sib.indexOf(this);
      if (i >= 0) sib.splice(i, 1);
      this.parentElement = null;
    }
  }
  querySelectorAll(sel) { return collectMatches(this.children, sel); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    for (let el = this; el; el = el.parentElement) if (selMatches(el, sel)) return el;
    return null;
  }
}

// 只支持被测代码用到的选择器形态：tag、[attr]、[attr="v"]、[attr^="v"]、
// [attr$="v"]、[attr*="v"]，以及逗号并列
function selMatches(el, sel) {
  const m = /^([a-zA-Z][\w-]*)?((?:\[[^\]]*\])*)$/.exec(sel);
  if (!m) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const g of m[2].match(/\[[^\]]*\]/g) || []) {
    const am = /^([\w-]+)(?:([\^$*]?=)"([\s\S]*)")?$/.exec(g.slice(1, -1));
    if (!am) return false;
    const v = el.getAttribute(am[1]);
    if (v == null) return false;
    if (am[2] === '=' && v !== am[3]) return false;
    if (am[2] === '^=' && !v.startsWith(am[3])) return false;
    if (am[2] === '$=' && !v.endsWith(am[3])) return false;
    if (am[2] === '*=' && !v.includes(am[3])) return false;
  }
  return true;
}

function collectMatches(roots, sel) {
  const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  const walk = (el) => {
    if (parts.some((p) => selMatches(el, p))) out.push(el);
    for (const c of el.children) walk(c);
  };
  for (const r of roots) walk(r);
  return out;
}

function makeDoc() {
  return {
    roots: [],
    hidden: false,
    createElement: (tag) => new FakeEl(tag),
    querySelectorAll(sel) { return collectMatches(this.roots, sel); },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
}

// —— 读源码并截取 —— //

const readSrc = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const turnSrc = readSrc('../src/inject/features/turn-usage.js');
const sbSrc = readSrc('../src/inject/features/status-bar.js');
const ssSrc = readSrc('../src/inject/features/session-switch.js');
const coreSrc = readSrc('../src/inject/core.js');
const htSrc = readSrc('../src/inject/locales/host-texts.js');
const acSrc = readSrc('../src/inject/features/auto-continue.js');
const toSrc = readSrc('../src/host/taskOrder.mjs');
const turnMask = makeMask(turnSrc);
const sbMask = makeMask(sbSrc);
const ssMask = makeMask(ssSrc);
const coreMask = makeMask(coreSrc);
const htMask = makeMask(htSrc);
const acMask = makeMask(acSrc);
const toMask = makeMask(toSrc);

const fmtSrc = extractBinding(turnSrc, 'fmt', turnMask);
assert(!!fmtSrc, '截取 turn-usage.js fmt 成功');
const rowTimeTsSrc = extractBinding(turnSrc, 'rowTimeTs', turnMask);
assert(!!rowTimeTsSrc, '截取 turn-usage.js rowTimeTs 成功');
const datePairSrc = extractBinding(turnSrc, 'datePair', turnMask);
assert(!!datePairSrc, '截取 turn-usage.js datePair 成功');
const findRowsSrc = extractBinding(turnSrc, 'findRows', turnMask);
assert(!!findRowsSrc, '截取 turn-usage.js findRows 成功');
const curSidSrc = extractBinding(turnSrc, 'currentSessionId', turnMask);
assert(!!curSidSrc, '截取 turn-usage.js currentSessionId 成功');
const injectRowSrc = extractBinding(turnSrc, 'injectRow', turnMask);
assert(!!injectRowSrc, '截取 turn-usage.js injectRow 成功');
const scanSrc = extractBinding(turnSrc, 'scan', turnMask);
assert(!!scanSrc, '截取 turn-usage.js scan 成功');
const fmtTokensSrc = extractBinding(sbSrc, 'fmtTokens', sbMask);
assert(!!fmtTokensSrc, '截取 status-bar.js fmtTokens 成功');
const fmtNumSrc = extractBinding(sbSrc, 'fmtNum', sbMask);
assert(!!fmtNumSrc, '截取 status-bar.js fmtNum 成功');
const parseCtxTitleSrc = extractBinding(sbSrc, 'parseCtxTitle', sbMask);
assert(!!parseCtxTitleSrc, '截取 status-bar.js parseCtxTitle 成功');
const spliceSrc = extractBinding(toSrc, 'spliceSubset', toMask);
assert(!!spliceSrc, '截取 taskOrder.mjs spliceSubset 成功');
const idOfSrc = extractBinding(ssSrc, 'idOf', ssMask);
assert(!!idOfSrc, '截取 session-switch.js idOf 成功');
const newTaskIdSrc = extractBinding(ssSrc, 'NEW_TASK_ID', ssMask);
assert(!!newTaskIdSrc, '截取 session-switch.js NEW_TASK_ID 成功');
const normWsSrc = extractBinding(ssSrc, 'normWs', ssMask);
assert(!!normWsSrc, '截取 session-switch.js normWs 成功');
const newTaskKeySrc = extractBinding(ssSrc, 'newTaskKeyOf', ssMask);
assert(!!newTaskKeySrc, '截取 session-switch.js newTaskKeyOf 成功');
const isNewTaskSrc = extractBinding(ssSrc, 'isNewTaskKey', ssMask);
assert(!!isNewTaskSrc, '截取 session-switch.js isNewTaskKey 成功');
const switchTargetSrc = extractBinding(ssSrc, 'switchTarget', ssMask);
assert(!!switchTargetSrc, '截取 session-switch.js switchTarget 成功');
const isLocalPathSrc = extractBinding(ssSrc, 'isLocalPath', ssMask);
assert(!!isLocalPathSrc, '截取 session-switch.js isLocalPath 成功');
const normalizeUiLocaleSrc = extractBinding(coreSrc, 'normalizeUiLocale', coreMask);
assert(!!normalizeUiLocaleSrc, '截取 core.js normalizeUiLocale 成功');
const renameTaskMapSrc = extractBinding(htSrc, 'RENAME_LABELS_MAP', htMask);
assert(!!renameTaskMapSrc, '截取 host-texts.js RENAME_LABELS_MAP 成功');
const renameLabelsSrc = extractBinding(htSrc, 'RENAME_LABELS', htMask);
assert(!!renameLabelsSrc, '截取 host-texts.js RENAME_LABELS 成功');
const isRenameLabelSrc = extractBinding(coreSrc, 'isRenameLabel', coreMask);
assert(!!isRenameLabelSrc, '截取 core.js isRenameLabel 成功');
const isTurnStreamingSrc = extractBinding(coreSrc, 'isTurnStreaming', coreMask);
assert(!!isTurnStreamingSrc, '截取 core.js isTurnStreaming 成功');
const dayFirstSrc = extractBinding(htSrc, 'DAY_FIRST', htMask);
assert(!!dayFirstSrc, '截取 host-texts.js DAY_FIRST 成功');
const dotTimeSrc = extractBinding(htSrc, 'DOT_TIME_LOCALES', htMask);
assert(!!dotTimeSrc, '截取 host-texts.js DOT_TIME_LOCALES 成功');
const yesterdayWordsMapSrc = extractBinding(htSrc, 'YESTERDAY_WORDS_MAP', htMask);
assert(!!yesterdayWordsMapSrc, '截取 host-texts.js YESTERDAY_WORDS_MAP 成功');
const yesterdayWordsSrc = extractBinding(htSrc, 'YESTERDAY_WORDS', htMask);
assert(!!yesterdayWordsSrc, '截取 host-texts.js YESTERDAY_WORDS 成功');
const yesterdayReSrc = extractBinding(turnSrc, 'YESTERDAY_RE', turnMask);
assert(!!yesterdayReSrc, '截取 turn-usage.js YESTERDAY_RE 成功');
const ctxWordsMapSrc = extractBinding(htSrc, 'CTX_WORDS_MAP', htMask);
assert(!!ctxWordsMapSrc, '截取 host-texts.js CTX_WORDS_MAP 成功');
const ctxWordsSrc = extractBinding(htSrc, 'CTX_WORDS', htMask);
assert(!!ctxWordsSrc, '截取 host-texts.js CTX_WORDS 成功');
const ctxWordReSrc = extractBinding(sbSrc, 'CTX_WORD_RE', sbMask);
assert(!!ctxWordReSrc, '截取 status-bar.js CTX_WORD_RE 成功');
const acDefaultsSrc = extractBinding(acSrc, 'DEFAULTS', acMask);
assert(!!acDefaultsSrc, '截取 auto-continue.js DEFAULTS 成功');
const acCompileSrc = extractBinding(acSrc, 'compile', acMask);
assert(!!acCompileSrc, '截取 auto-continue.js compile 成功');
const acIsPermanentSrc = extractBinding(acSrc, 'isPermanent', acMask);
assert(!!acIsPermanentSrc, '截取 auto-continue.js isPermanent 成功');
const acIsCancelledSrc = extractBinding(acSrc, 'isCancelled', acMask);
assert(!!acIsCancelledSrc, '截取 auto-continue.js isCancelled 成功');
const acPermanentCodesSrc = extractBinding(acSrc, 'PERMANENT_CODES', acMask);
assert(!!acPermanentCodesSrc, '截取 auto-continue.js PERMANENT_CODES 成功');
const acIsPermanentCodeSrc = extractBinding(acSrc, 'isPermanentCode', acMask);
assert(!!acIsPermanentCodeSrc, '截取 auto-continue.js isPermanentCode 成功');
const acPermanentStatusSrc = extractBinding(acSrc, 'PERMANENT_STATUS', acMask);
assert(!!acPermanentStatusSrc, '截取 auto-continue.js PERMANENT_STATUS 成功');
const acIsPermanentStatusSrc = extractBinding(acSrc, 'isPermanentStatus', acMask);
assert(!!acIsPermanentStatusSrc, '截取 auto-continue.js isPermanentStatus 成功');
const acDelayForSrc = extractBinding(acSrc, 'delayFor', acMask);
assert(!!acDelayForSrc, '截取 auto-continue.js delayFor 成功');
const acRhythmOfSrc = extractBinding(acSrc, 'rhythmOf', acMask);
assert(!!acRhythmOfSrc, '截取 auto-continue.js rhythmOf 成功');
const acRhythmsSrc = extractBinding(acSrc, 'RHYTHMS', acMask);
assert(!!acRhythmsSrc, '截取 auto-continue.js RHYTHMS 成功');
const recordSrc = extractBinding(ssSrc, 'record', ssMask);
assert(!!recordSrc, '截取 session-switch.js record 成功');
const mruLimitSrc = extractBinding(ssSrc, 'MRU_LIMIT', ssMask);
assert(!!mruLimitSrc, '截取 session-switch.js MRU_LIMIT 成功');
const collectEndedSrc = extractBinding(ssSrc, 'collectEndedUnseen', ssMask);
assert(!!collectEndedSrc, '截取 session-switch.js collectEndedUnseen 成功');
const unseenLimitSrc = extractBinding(ssSrc, 'UNSEEN_LIMIT', ssMask);
assert(!!unseenLimitSrc, '截取 session-switch.js UNSEEN_LIMIT 成功');
const irSrc = readSrc('../src/inject/features/idle-reclaim.js');
const irMask = makeMask(irSrc);
const dueSrc = extractBinding(irSrc, 'dueForReclaim', irMask);
assert(!!dueSrc, '截取 idle-reclaim.js dueForReclaim 成功');
const wsrunSrc = readSrc('../src/inject/features/ws-running.js');
const wsrunMask = makeMask(wsrunSrc);
const cachedIdsSrc = extractBinding(wsrunSrc, 'listActiveIdsCached', wsrunMask);
assert(!!cachedIdsSrc, '截取 ws-running.js listActiveIdsCached 成功');
const ttlSrc = extractBinding(wsrunSrc, 'ACTIVE_IDS_TTL_MS', wsrunMask);
assert(!!ttlSrc, '截取 ws-running.js ACTIVE_IDS_TTL_MS 成功');
const cacheTimeoutSrc = extractBinding(wsrunSrc, 'ACTIVE_IDS_TIMEOUT_MS', wsrunMask);
assert(!!cacheTimeoutSrc, '截取 ws-running.js ACTIVE_IDS_TIMEOUT_MS 成功');
const idsCacheSrc = extractBinding(wsrunSrc, 'activeIdsCache', wsrunMask);
assert(!!idsCacheSrc, '截取 ws-running.js activeIdsCache 成功');

// —— 装配：把截出的函数放进 new Function 的函数体，注入假依赖 —— //

// turn-usage.js 的 fmt/rowTimeTs/findRows/currentSessionId/injectRow/scan 一组
function makeTurnBundle() {
  const factory = new Function(
    'document', 't', 'isZhLocale', 'isCjkLocale', 'uiLocale', 'icon', 'tick',
    [
      'let enabled = true;',
      'let rounds = [];',
      'let liveRounds = [];',
      "let lastSid = '';",
      "let turnCfg = [{ id: 'turnIn', on: true }, { id: 'turnOut', on: true }, { id: 'turnTps', on: true }, { id: 'turnCache', on: true }];",
      fmtSrc,
      dayFirstSrc,
      dotTimeSrc,
      yesterdayWordsMapSrc,
      yesterdayWordsSrc,
      yesterdayReSrc,
      datePairSrc,
      rowTimeTsSrc,
      findRowsSrc,
      curSidSrc,
      injectRowSrc,
      scanSrc,
      'return { scan, fmt, rowTimeTs, findRows, currentSessionId,',
      '  setEnabled: (v) => { enabled = v; },',
      '  setRounds: (r) => { rounds = r; },',
      '  setLive: (r) => { liveRounds = r; },',
      '  getLive: () => liveRounds,',
      '  getRounds: () => rounds,',
      '  setTurnCfg: (c) => { turnCfg = c; } };',
    ].join('\n')
  );
  return factory;
}

// —— 各段测试 —— //

const zhState = { zh: true };
const tickState = { calls: 0 };
const tStub = () => ({ sbLabelIn: 'IN', sbLabelOut: 'OUT', sbLabelTps: 'TPS', sbLabelCache: 'CACHE', turnUsageTitle: 'TURN' });
const iconStub = (name) => '<' + name + '/>';
const tickStub = () => { tickState.calls++; };

// 2. rowTimeTs：五种界面语言的时间形态 + 跨年回拨（假 Date 固定在 2026-06-15 12:00）
run('rowTimeTs', () => {
  if (!rowTimeTsSrc || !datePairSrc || !dayFirstSrc || !dotTimeSrc
    || !yesterdayWordsMapSrc || !yesterdayWordsSrc || !yesterdayReSrc) return;
  const FIXED = new Date(2026, 5, 15, 12, 0, 0).getTime();
  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : [FIXED])); }
  }
  const locState = { loc: 'zh-CN' };
  let rt = null;
  try {
    rt = new Function('Date', 'uiLocale',
      dayFirstSrc + '\n' + dotTimeSrc + '\n' + yesterdayWordsMapSrc + '\n' + yesterdayWordsSrc + '\n'
      + yesterdayReSrc + '\n' + datePairSrc + '\n' + rowTimeTsSrc + '\nreturn rowTimeTs;')(FakeDate, () => locState.loc);
  } catch (err) {
    assert(false, '装配 rowTimeTs 失败: ' + (err && err.message));
    return;
  }
  const at = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi).getTime();
  assert(rt('18:16') === at(2026, 5, 15, 18, 16), '今天形态 HH:MM');
  assert(rt('9:05') === at(2026, 5, 15, 9, 5), '今天形态单位数小时');
  assert(rt('5:41 PM') === at(2026, 5, 15, 17, 41), '英语 12 小时制 PM');
  assert(rt('12:05 AM') === at(2026, 5, 15, 0, 5), '英语 12 小时制 AM 的 12 点');
  assert(rt('昨天 18:16') === at(2026, 5, 14, 18, 16), '昨天形态');
  assert(rt('Yesterday 0:05') === at(2026, 5, 14, 0, 5), 'Yesterday 形态');
  assert(rt('昨日 18:16') === at(2026, 5, 14, 18, 16), '日语昨日形态');
  assert(rt('Вчера 18:16') === at(2026, 5, 14, 18, 16), '俄语 Вчера 形态');
  locState.loc = 'ko-KR';
  assert(rt('어제 오후 5:41') === at(2026, 5, 14, 17, 41), '韩语 어제/오후 形态');
  assert(rt('Ayer 18:16') === at(2026, 5, 14, 18, 16), '西语 Ayer 形态');
  assert(rt('Ontem 18:16') === at(2026, 5, 14, 18, 16), '葡语 Ontem 形态');
  assert(rt('Kemarin 18:16') === at(2026, 5, 14, 18, 16), '印尼语 Kemarin 形态');
  assert(rt('कल 18:16') === at(2026, 5, 14, 18, 16), '印地语 कल 形态');
  assert(rt('Dün 18:16') === at(2026, 5, 14, 18, 16), '土耳其语 Dün 形态');
  locState.loc = 'id-ID';
  assert(rt('15.41') === at(2026, 5, 15, 15, 41), '印尼语点分时间');
  assert(rt('12/5 15.41') === at(2026, 4, 12, 15, 41), '印尼语日/月 + 点分时间');
  assert(rt('21.10, 17:41') === at(2025, 9, 21, 17, 41), '印尼语点分日期 + 冒号时间（冒号优先）');
  locState.loc = 'zh-CN';
  assert(rt('1/1 08:30') === at(2026, 0, 1, 8, 30), '月日形态（过去的日子不回拨）');
  assert(rt('12/25 17:41') === at(2025, 11, 25, 17, 41), '月日形态（未来的日子回拨上一年）');
  assert(rt('6/15 12:00') === at(2026, 5, 15, 12, 0), '月日形态（恰好等于当前时刻不回拨）');
  assert(rt('10/21, 5:41 PM') === at(2025, 9, 21, 17, 41), '英语月日 + 12 小时制（未来回拨上一年）');
  assert(rt('10/21/2025, 5:41 PM') === at(2025, 9, 21, 17, 41), '英语带年份');
  assert(rt('10月21日 17:41') === at(2025, 9, 21, 17, 41), '日语年月日写法');
  assert(rt('2025年10月21日 17:41') === at(2025, 9, 21, 17, 41), '日语带年份');
  locState.loc = 'ko-KR';
  assert(rt('10. 21. 오후 5:41') === at(2025, 9, 21, 17, 41), '韩语月日 + 오후');
  locState.loc = 'ru-RU';
  assert(rt('21.10, 17:41') === at(2025, 9, 21, 17, 41), '俄语日.月');
  assert(rt('21.10.2025, 17:41') === at(2025, 9, 21, 17, 41), '俄语带年份');
  locState.loc = 'zh-CN';
  assert(rt('abc') === null && rt('') === null, '无法识别的文本返回 null');
  assert(rt('18:16:30') === null && rt('10-21 17:41') === null, '非官方形态返回 null');
});

// 3. fmt / fmtNum / fmtTokens：中文万/亿、英文 k/M/B
run('fmt', () => {
  if (!fmtSrc) return;
  let fmt = null;
  try {
    fmt = new Function('isZhLocale', fmtSrc + '\nreturn fmt;')(() => zhState.zh);
  } catch (err) {
    assert(false, '装配 fmt 失败: ' + (err && err.message));
    return;
  }
  zhState.zh = true;
  assert(fmt(0) === '0' && fmt(9999) === '9999', '中文不足一万显示原数');
  assert(fmt(10000) === '1万', '中文整万');
  assert(fmt(12000) === '1.2万', '中文一位小数的万');
  assert(fmt(484000) === '48.4万', '中文 48.4万');
  assert(fmt(9000000) === '900万', '中文 900万');
  assert(fmt(99990000) === '9999万', '中文 9999万');
  assert(fmt(99999999) === '1亿', '中文 99,999,999 的万位进位成 1 亿');
  assert(fmt(1e8) === '1.0亿', '中文整亿带一位小数（fmt 现状）');
  assert(fmt(350000000) === '3.5亿', '中文 3.5亿');
  zhState.zh = false;
  assert(fmt(999) === '999' && fmt(0) === '0', '英文不足一千显示原数');
  assert(fmt(1500) === '1.5k', '英文 1.5k');
  assert(fmt(2.5e6) === '2.5M', '英文 2.5M');
  assert(fmt(1e9) === '1.0B', '英文 1.0B');
  zhState.zh = true;
});

run('fmtNum/fmtTokens', () => {
  if (!fmtNumSrc || !fmtTokensSrc) return;
  let fmtNum = null, fmtTokens = null;
  try {
    const f = new Function('isZhLocale', fmtTokensSrc + '\n' + fmtNumSrc + '\nreturn { fmtTokens, fmtNum };')(() => zhState.zh);
    fmtNum = f.fmtNum; fmtTokens = f.fmtTokens;
  } catch (err) {
    assert(false, '装配 fmtNum 失败: ' + (err && err.message));
    return;
  }
  zhState.zh = true;
  assert(fmtNum(9999) === '9999', 'fmtNum 中文不足一万显示原数');
  assert(fmtNum(10000) === '1万', 'fmtNum 中文整万');
  assert(fmtNum(12345) === '1.2万', 'fmtNum 中文一位小数的万');
  assert(fmtNum(484000) === '48.4万', 'fmtNum 中文 48.4万');
  assert(fmtNum(99990000) === '9999万', 'fmtNum 中文 9999万');
  assert(fmtNum(99999999) === '1亿', 'fmtNum 中文 99,999,999 的万位进位成 1 亿');
  assert(fmtNum(1e8) === '1亿', 'fmtNum 中文整亿不带 .0（与 fmt 的 1.0亿 不同，各自照现状）');
  assert(fmtNum(350000000) === '3.5亿', 'fmtNum 中文 3.5亿');
  zhState.zh = false;
  assert(fmtNum(1500) === '1.5k' && fmtNum(2.5e6) === '2.5M', 'fmtNum 非中文走 k/M 缩写');
  zhState.zh = true;
  assert(fmtTokens(0) === '0' && fmtTokens(999) === '999', 'fmtTokens 不足一千显示原数');
  assert(fmtTokens(5500) === '5.5k', 'fmtTokens 5.5k');
  assert(fmtTokens(1000) === '1.0k', 'fmtTokens 整千带一位小数');
  assert(fmtTokens(1e6) === '1.0M', 'fmtTokens 1.0M');
  assert(fmtTokens(1e9) === '1.0B', 'fmtTokens 1.0B');
});

// 上下文 title 的多语言形态：ko/hi 总量在前，其余已用在前；es/pt/id/tr 千位是点；
// 非上下文 title 返回 null
run('parseCtxTitle', () => {
  if (!parseCtxTitleSrc || !ctxWordsMapSrc || !ctxWordsSrc || !ctxWordReSrc) return;
  let parse = null;
  try {
    parse = new Function(ctxWordsMapSrc + '\n' + ctxWordsSrc + '\n' + ctxWordReSrc + '\n'
      + parseCtxTitleSrc + '\nreturn parseCtxTitle;')();
  } catch (err) {
    assert(false, '装配 parseCtxTitle 失败: ' + (err && err.message));
    return;
  }
  const eq = (text, used, size) => {
    const r = parse(text);
    assert(r && r.used === used && r.size === size, text + ' → ' + used + '/' + size);
  };
  eq('上下文已用 61,400 / 总量 1,000,000', 61400, 1000000);
  eq('Context usage 61,400 of 1,000,000', 61400, 1000000);
  eq('コンテキスト使用量 61,400 / 1,000,000', 61400, 1000000);
  eq('컨텍스트 사용량 1,000,000 중 61,400', 61400, 1000000);
  eq('Использование контекста: 61 400 из 1 000 000', 61400, 1000000);
  eq('Использование контекста: 61 400 из 1 000 000', 61400, 1000000);
  eq('Uso de contexto: 61.400 de 1.000.000', 61400, 1000000);
  eq('Uso de contexto: 61.400 de 1.000.000', 61400, 1000000); // pt 同 es 模板
  eq('Penggunaan konteks: 61.400 dari 1.000.000', 61400, 1000000);
  eq('कॉन्टेक्स्ट उपयोग: 10,00,000 में से 61,400', 61400, 1000000);
  eq('Bağlam kullanımı: 61.400 / 1.000.000', 61400, 1000000);
  assert(parse('没有数字的上下文') === null && parse('Current task 1 of 2') === null, '非上下文或数字不足返回 null');
});

// 1 + 3 的 DOM 部分：假 DOM 跑真实 scan，验区间归属与注入内容
run('scan', () => {
  if (!fmtSrc || !rowTimeTsSrc || !findRowsSrc || !curSidSrc || !injectRowSrc || !scanSrc
    || !dayFirstSrc || !dotTimeSrc || !yesterdayWordsMapSrc || !yesterdayWordsSrc || !yesterdayReSrc) return;
  const fdoc = makeDoc();
  let bun = null;
  try {
    bun = makeTurnBundle()(fdoc, tStub, () => zhState.zh, () => zhState.zh, () => 'zh-CN', iconStub, tickStub);
  } catch (err) {
    assert(false, '装配 turn-usage 测试函数失败: ' + (err && err.message));
    return;
  }
  zhState.zh = true;

  // 回答行：复制按钮 + 赞踩按钮 + 时间文本；按钮的父元素是行
  const makeRow = (timeText) => {
    const row = new FakeEl('div');
    const copy = new FakeEl('button');
    copy.setAttribute('data-testid', 'v4-copy-1');
    const fb = new FakeEl('button');
    fb.setAttribute('data-testid', 'v4-feedback-1');
    const time = new FakeEl('span');
    time.textContent = timeText;
    row.append(copy, fb, time);
    return row;
  };
  const makeTaskRow = (key, selected) => {
    const el = new FakeEl('div');
    el.setAttribute('data-task-item-key', key);
    if (selected) el.className = 'bg-selected';
    return el;
  };
  const dayTs = (dayOffset, h, m) => {
    const d = new Date();
    d.setDate(d.getDate() + dayOffset);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  };
  const bucket = (at, inTok, outTok, cacheRead = 0) => ({ at, in: inTok, out: outTok, cacheRead, genMs: 0, tpsOut: 0 });
  const spansOf = (row) => row.querySelectorAll('[data-zcodepro-turn-span]');
  const htmlOf = (row) => spansOf(row).map((s) => s.innerHTML).join('');

  const taskA = makeTaskRow('/home/me/proj:sess_A', true);
  const row1 = makeRow('10:00');
  const row2 = makeRow('10:05');
  const row3 = makeRow('10:20');
  // DOM 顺序故意打乱，看 scan 按时间排
  fdoc.roots = [taskA, row3, row1, row2];

  bun.scan(); // 首次扫描认会话，桶清空
  const baseBuckets = [
    bucket(dayTs(0, 9, 59), 999999, 1, 0),    // 比最早的行还早：丢弃
    bucket(dayTs(0, 10, 0), 5000, 300, 1000), // 自己的提问时刻等于完成时刻：归 10:00 行
    bucket(dayTs(0, 10, 4), 7000, 255, 500),  // 下一条提问（10:05）之前：归 10:00 行
    bucket(dayTs(0, 10, 5), 101, 11, 0),      // 完成时刻正好是 10:05 行的提问时刻：归 10:05 行
    bucket(dayTs(0, 10, 19), 202, 22, 0),     // 归 10:05 行
    bucket(dayTs(0, 10, 20), 303, 33, 0),     // 归 10:20 行
    bucket(dayTs(0, 10, 45), 404, 44, 0),     // 最后一条之后：全归 10:20 行
  ];
  bun.setRounds(baseBuckets);
  bun.scan();

  assert(spansOf(row1).length === 1 && spansOf(row2).length === 1 && spansOf(row3).length === 1, '每个有用量的行注入一段标注');
  const h1 = htmlOf(row1);
  assert(h1.includes('IN</em>1.2万') && h1.includes('OUT</em>555'), '10:00 行拿到 10:00-10:05 的两个桶求和');
  assert(h1.includes('CACHE</em>12.50%'), '缓存命中率保留两位小数（1500/12000）');
  const h2 = htmlOf(row2);
  assert(h2.includes('IN</em>303') && h2.includes('OUT</em>33'), '完成时刻落在 10:05 的桶归 10:05 行（边界含自身）');
  assert(!h2.includes('CACHE'), '无缓存时不渲染缓存段');
  const h3 = htmlOf(row3);
  assert(h3.includes('IN</em>707') && h3.includes('OUT</em>77'), '最后一条回答收到 10:20 之后的桶');
  assert(!h1.includes('100万') && !h2.includes('100万') && !h3.includes('100万'), '比最早行还早的桶不归属任何行');

  // 重扫：进行中的轮数值增长，旧标注被替换
  bun.setRounds(baseBuckets.map((b) => (b.at === dayTs(0, 10, 45) ? bucket(b.at, 404, 144, 0) : b)));
  bun.scan();
  assert(spansOf(row3).length === 1, '重扫后每行只留一段标注');
  assert(htmlOf(row3).includes('OUT</em>177'), '重扫后数值更新（33+144）');

  // 三段全隐藏：不注入，行标记也撤掉
  bun.setTurnCfg([{ id: 'turnIn', on: false }, { id: 'turnOut', on: false }, { id: 'turnCache', on: false }]);
  bun.scan();
  assert(spansOf(row1).length === 0 && row1.getAttribute('data-zcodepro-turn') == null, '三段全隐藏时不注入且撤掉行标记');
  bun.setTurnCfg([{ id: 'turnIn', on: true }, { id: 'turnOut', on: true }, { id: 'turnCache', on: true }]);

  // 页面隐藏：清理后不注入
  fdoc.hidden = true;
  bun.scan();
  assert(spansOf(row1).length === 0 && spansOf(row3).length === 0, '页面隐藏时不注入');
  fdoc.hidden = false;
  bun.scan();
  assert(spansOf(row1).length === 1 && spansOf(row3).length === 1, '回到前台重新注入');

  // 统计开关关掉：清标注不注入；打开恢复
  bun.setEnabled(false);
  bun.scan();
  assert(spansOf(row1).length === 0 && spansOf(row2).length === 0, '开关关掉时清掉标注');
  bun.setEnabled(true);
  bun.scan();
  assert(spansOf(row1).length === 1, '开关打开后恢复注入');

  // in+out 全为 0 的行不注入（哪怕有缓存读）
  const zrow = makeRow('10:00');
  fdoc.roots = [taskA, zrow];
  bun.setRounds([bucket(dayTs(0, 10, 3), 0, 0, 9)]);
  bun.scan();
  assert(spansOf(zrow).length === 0 && zrow.getAttribute('data-zcodepro-turn') == null, 'in+out 全为 0 的行不注入');

  // 命中率 100% 也保留两位小数（长上下文会话普遍 99%+，取整会全显示 100%）
  const crow = makeRow('10:00');
  fdoc.roots = [taskA, crow];
  bun.setRounds([bucket(dayTs(0, 10, 3), 1000, 1, 1000)]);
  bun.scan();
  assert(htmlOf(crow).includes('CACHE</em>100.00%'), '命中率 100% 显示 100.00%');

  // TPS 段：输出 ÷ 净生成秒数（官方口径）；一轮多请求按总输出/总净生成时长
  const trow = makeRow('10:00');
  fdoc.roots = [taskA, trow];
  bun.setTurnCfg([{ id: 'turnIn', on: true }, { id: 'turnOut', on: true }, { id: 'turnTps', on: true }, { id: 'turnCache', on: true }]);
  bun.setRounds([{ at: dayTs(0, 10, 3), in: 1000, out: 100, cacheRead: 0, genMs: 2000, tpsOut: 100 }]);
  bun.scan();
  assert(htmlOf(trow).includes('OUT</em>50 tok/s'), '输出速度段按官方公式渲染（100 输出 ÷ 2 秒）');
  bun.setRounds([{ at: dayTs(0, 10, 3), in: 1000, out: 100, cacheRead: 0, genMs: 0, tpsOut: 0 }]);
  bun.scan();
  assert(!htmlOf(trow).includes('tok/s'), '无净生成时长时不渲染输出速度段');

  // 同日约束：昨天的行不吞今天的调用
  const y1 = makeRow('昨天 10:00');
  const y2 = makeRow('昨天 10:20');
  fdoc.roots = [taskA, y1, y2];
  bun.scan();
  bun.setRounds([
    bucket(dayTs(-1, 10, 5), 111, 1, 0),    // 昨天：正常归属
    bucket(dayTs(-1, 10, 30), 222, 2, 0),   // 昨天：归 10:20 行
    bucket(dayTs(0, 0, 30), 77777, 3, 0),   // 今天 00:30：跨天丢弃
  ]);
  bun.scan();
  assert(htmlOf(y1).includes('IN</em>111') && htmlOf(y2).includes('IN</em>222'), '同日的桶正常归属');
  assert(!htmlOf(y1).includes('77.8万') && !htmlOf(y2).includes('77.8万'), '跨天的桶丢弃（昨天的行不吞今天的调用）');

  // turnMode：官方每轮汇总按起止分钟匹配回答行；后面轮次的行不在可见区时，
  // 不能把它的用量算到最后一条可见回答上（滚动时数值来回跳的根因）
  const r1 = makeRow('10:00');
  const r2 = makeRow('10:05');
  fdoc.roots = [taskA, r1, r2];
  const turn = (startH, startM, endH, endM, inTok, outTok) => ({
    startAt: dayTs(0, startH, startM), at: dayTs(0, endH, endM),
    in: inTok, out: outTok, cacheRead: 0, genMs: 1000, tpsOut: outTok,
  });
  bun.setRounds([
    turn(9, 58, 10, 4, 1000, 100),
    turn(10, 5, 10, 9, 2000, 200),
    turn(10, 20, 10, 25, 3000, 300), // 这一轮的回答行不在可见区
  ]);
  bun.scan();
  assert(htmlOf(r1).includes('OUT</em>100') && htmlOf(r2).includes('OUT</em>200'), 'turnMode 按每轮起止时间归属可见回答行');
  assert(!htmlOf(r2).includes('OUT</em>500') && !htmlOf(r2).includes('OUT</em>300'), '后面轮次不在可见区时不被最后一条回答吞掉');
  const r3 = makeRow('10:20');
  fdoc.roots = [taskA, r1, r2, r3];
  bun.scan();
  assert(htmlOf(r3).includes('OUT</em>300'), '滚出该轮回答行后重新扫描能补上（不改动其它行）');

  // 进行中的轮次还没有 turn_usage：live 挂到最新一条未占用的可见回答行
  bun.setRounds([turn(9, 58, 10, 4, 1000, 100), turn(10, 5, 10, 9, 2000, 200)]);
  bun.setLive([{ at: dayTs(0, 10, 25), in: 3000, out: 300, cacheRead: 0, genMs: 1000, tpsOut: 300 }]);
  bun.scan();
  assert(htmlOf(r3).includes('OUT</em>300') && !htmlOf(r3).includes('OUT</em>600'), 'live 用量挂到最新未占用的回答行');
  fdoc.roots = [taskA, r1, r2];
  bun.scan();
  assert(!htmlOf(r2).includes('OUT</em>500'), '最新可见行已被完成轮占用时 live 不硬塞');
  const stale = makeRow('09:00');
  fdoc.roots = [taskA, stale];
  bun.scan();
  assert(spansOf(stale).length === 0, '滚到旧消息时 live 不挂到无关旧回答上');

  // 切换会话：桶清空，只清不注，并立即补拉一次
  const taskB = makeTaskRow('/home/me/proj:sess_B', true);
  taskA.className = '';
  fdoc.roots = [taskB, y1, y2];
  const tickBefore = tickState.calls;
  bun.scan();
  assert(spansOf(y1).length === 0 && spansOf(y2).length === 0, '切换会话后先清不注（旧会话的桶不带过来）');
  assert(tickState.calls === tickBefore + 1, '切换会话后立即补拉一次数据');
  assert(bun.getRounds().length === 0, '切换会话后桶清空');
  assert(bun.getLive().length === 0, '切换会话后 live 清空');
});

// 5. currentSessionId：选中行优先，无选中回退最后一行；只认 :sess/:session 键
run('currentSessionId', () => {
  if (!curSidSrc) return;
  const fdoc = makeDoc();
  let curSid = null;
  try {
    curSid = new Function('document', curSidSrc + '\nreturn currentSessionId;')(fdoc);
  } catch (err) {
    assert(false, '装配 currentSessionId 失败: ' + (err && err.message));
    return;
  }
  const mk = (key, selected) => {
    const el = new FakeEl('div');
    el.setAttribute('data-task-item-key', key);
    if (selected) el.className = 'bg-selected';
    return el;
  };
  const r1 = mk('/w/a:sess_1', true);
  const r2 = mk('/w/b:sess_2', false);
  fdoc.roots = [r1, r2];
  assert(curSid() === 'sess_1', '有选中行取选中行的会话 id');
  r1.className = '';
  assert(curSid() === 'sess_2', '无选中行回退最后一行');
  fdoc.roots = [mk('/w/c:session_x', true)];
  assert(curSid() === 'session_x', 'session_ 前缀的键也认');
  fdoc.roots = [mk('/w/d:proj_9', true)];
  assert(curSid() === '', '非会话键返回空串');
});

// 4. spliceSubset（taskOrder.mjs）：拖动子集插回原有最小位置
run('spliceSubset', () => {
  if (!spliceSrc) return;
  let sp = null;
  try {
    sp = new Function(spliceSrc + '\nreturn spliceSubset;')();
  } catch (err) {
    assert(false, '装配 spliceSubset 失败: ' + (err && err.message));
    return;
  }
  const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  assert(eq(sp(['a', 'b', 'c', 'd'], ['c', 'a']), ['c', 'a', 'b', 'd']), '子集重排后插回原有最小位置');
  assert(eq(sp(['a', 'b', 'c', 'd'], ['c']), ['a', 'b', 'c', 'd']), '子集顺序不变时整体不动');
  assert(eq(sp(['a', 'b', 'c', 'd'], ['d', 'b']), ['a', 'd', 'b', 'c']), '未拖动的键保持相对次序');
  assert(eq(sp(['a', 'b'], ['b', 'a']), ['b', 'a']), '全部拖动就是新顺序');
  assert(eq(sp(['a', 'b', 'c'], []), ['a', 'b', 'c']), '空子集原样返回');
  // 混入不在 current 里的键会原样带进结果（调用方先过滤了外键，这里记录现状）
  assert(eq(sp(['a', 'b', 'c'], ['x', 'c']), ['a', 'b', 'x', 'c']), '子集里的外来键带进结果（现状，调用方负责过滤）');
});

// 4. session-switch.js：idOf 归一、unseen 增删、MRU 置顶与上限
run('idOf/record', () => {
  if (!idOfSrc || !recordSrc || !mruLimitSrc) return;
  let rec = null, idOf = null, MRU_LIMIT = null, handles = null;
  try {
    const f = new Function(
      idOfSrc + '\n' + mruLimitSrc + '\nlet unseen = new Set(); let current = null; let mru = [];'
      + '\n' + recordSrc
      + '\nreturn { record, idOf, MRU_LIMIT, getMru: () => mru, getUnseen: () => [...unseen], getCurrent: () => current,'
      + '\n  setUnseen: (a) => { unseen = new Set(a); }, reset: () => { unseen = new Set(); current = null; mru = []; } };'
    )();
    rec = f.record; idOf = f.idOf; MRU_LIMIT = f.MRU_LIMIT;
    handles = f;
  } catch (err) {
    assert(false, '装配 session-switch 测试函数失败: ' + (err && err.message));
    return;
  }
  assert(typeof MRU_LIMIT === 'number' && MRU_LIMIT > 0, 'MRU 上限是正数（' + MRU_LIMIT + '）');
  assert(idOf('/w/a:sess_1') === 'sess_1' && idOf('/w/a/:sess_1') === 'sess_1', 'idOf 取键最后一段（带不带尾斜杠的键形同 id）');
  assert(idOf('w:session_2') === 'session_2', 'session_ 前缀同样取最后一段');
  // 空值守卫：current 在新建任务视图（无选中行）一直是 null，运行结束判定
  // 会对它调 idOf——缺守卫时 10 秒定时器抛 TypeError，这条专抓回退
  assert(idOf(null) === '' && idOf(undefined) === '' && idOf('') === '', 'idOf 对 null/undefined/空串安全（返回空串不抛）');

  // unseen 增删按会话 id 归一：切到一种键形，另一种键形也一起删
  handles.setUnseen(['/w/a:sess_1', '/w/a/:sess_1', '/w/b:sess_2']);
  rec('/w/a/:sess_1');
  assert(handles.getUnseen().length === 1 && handles.getUnseen()[0] === '/w/b:sess_2', '切入后同 id 的两种键形一起从未查看集合删掉');

  // MRU：去重置顶
  handles.reset();
  rec('/w:sess_A');
  rec('/w:sess_B');
  rec('/w:sess_A');
  assert(handles.getMru().length === 2 && handles.getMru()[0] === '/w:sess_A', 'MRU 去重并把刚切入的放最前');
  assert(handles.getCurrent() === '/w:sess_A', '当前会话跟着切');
  rec('/w:sess_A');
  assert(handles.getMru().length === 2, '重复切入当前会话不改 MRU');
  rec('');
  assert(handles.getMru().length === 2 && handles.getCurrent() === '/w:sess_A', '空键不改 MRU 与当前');

  // 上限：超出后留最近的 MRU_LIMIT 条
  for (let i = 0; i < MRU_LIMIT + 9; i++) rec('/w:sess_' + i);
  assert(handles.getMru().length === MRU_LIMIT && handles.getMru()[0] === '/w:sess_' + (MRU_LIMIT + 8), 'MRU 超上限截尾留最近的');
});

// 4. 新建任务草稿伪键与 alt+z 目标选择：草稿不是会话行，靠 <路径>:__new_task__
// 记进 MRU；切换目标必须跳过当前视图，没有当前视图时退回最近一条
run('草稿伪键/切换目标', () => {
  if (!idOfSrc || !newTaskIdSrc || !normWsSrc || !newTaskKeySrc || !isNewTaskSrc || !switchTargetSrc || !isLocalPathSrc) return;
  let f = null;
  try {
    f = new Function(
      idOfSrc + '\n' + newTaskIdSrc + '\n' + normWsSrc + '\n' + newTaskKeySrc + '\n'
      + isNewTaskSrc + '\n' + switchTargetSrc + '\n' + isLocalPathSrc
      + '\nreturn { newTaskKeyOf, isNewTaskKey, switchTarget, isLocalPath };'
    )();
  } catch (err) {
    assert(false, '装配草稿伪键测试函数失败: ' + (err && err.message));
    return;
  }
  assert(f.newTaskKeyOf('/w/a/') === '/w/a:__new_task__', '草稿键用归一后的路径拼');
  assert(f.newTaskKeyOf('/w/a') === '/w/a:__new_task__', '有无尾斜杠得到同一个草稿键');
  assert(f.isNewTaskKey('/w/a:__new_task__') === true, '草稿键能被识别');
  assert(f.isNewTaskKey('/w/a:sess_1') === false && f.isNewTaskKey('') === false, '会话键与空键不算草稿');
  assert(f.switchTarget(['/w/a:__new_task__', '/w/b:sess_2'], '/w/a:__new_task__') === '/w/b:sess_2', '有当前视图时跳过它取最近一条');
  assert(f.switchTarget(['/w/a:sess_1'], '/w/a:sess_1') === null, '只有一个视图时没有可切目标');
  assert(f.switchTarget(['/w/a:sess_1', '/w/b:sess_2'], null) === '/w/a:sess_1', '未知视图（面板等）时退回最近一条');
  assert(f.switchTarget([], '/w/a:sess_1') === null, '空 MRU 返回 null');
  assert(f.isLocalPath('/home/u/.zcode/workspace/draft-1') === true, 'Unix 绝对路径算本地路径');
  assert(f.isLocalPath('C:\\Users\\u\\.zcode\\workspace\\draft-1') === true, 'Windows 盘符路径算本地路径');
  assert(f.isLocalPath('ssh://host/w') === false && f.isLocalPath('') === false, '远程标识与空串不算本地路径');
});

// 5. 界面语言归一：ZCode 支持 zh-CN / en-US / ja-JP / ko-KR / ru-RU，
//    未支持的语言返回空串（调用方回退英文）
run('界面语言归一', () => {
  if (!normalizeUiLocaleSrc) return;
  let n = null;
  try {
    n = new Function(normalizeUiLocaleSrc + '\nreturn normalizeUiLocale;')();
  } catch (err) {
    assert(false, '装配 normalizeUiLocale 失败: ' + (err && err.message));
    return;
  }
  assert(n('zh-CN') === 'zh-CN' && n('zh-Hans-CN') === 'zh-CN' && n('zh_CN') === 'zh-CN', '中文变体归一到 zh-CN');
  assert(n('ja-JP') === 'ja-JP' && n('ja_JP') === 'ja-JP', '日语变体归一到 ja-JP');
  assert(n('ko-KR') === 'ko-KR' && n('ko') === 'ko-KR', '韩语变体归一到 ko-KR');
  assert(n('ru-RU') === 'ru-RU' && n('ru') === 'ru-RU', '俄语变体归一到 ru-RU');
  assert(n('en-US') === 'en-US' && n('en-GB') === 'en-US', '英语变体归一到 en-US');
  assert(n('es-ES') === 'es-ES' && n('es') === 'es-ES', '西语变体归一到 es-ES');
  assert(n('pt-BR') === 'pt-BR' && n('pt') === 'pt-BR', '葡语变体归一到 pt-BR');
  assert(n('id-ID') === 'id-ID' && n('id') === 'id-ID', '印尼语变体归一到 id-ID');
  assert(n('hi-IN') === 'hi-IN' && n('hi') === 'hi-IN', '印地语变体归一到 hi-IN');
  assert(n('tr-TR') === 'tr-TR' && n('tr') === 'tr-TR', '土耳其语变体归一到 tr-TR');
  assert(n('fr-FR') === '' && n('system') === '' && n('') === '' && n(null) === '', '未支持语言、system、空值返回空串');
});

// 6. 官方“重命名任务”菜单项的语言标签（十种）：右键菜单注入与改名弹窗预填都靠它
run('重命名菜单标签', () => {
  if (!renameTaskMapSrc || !renameLabelsSrc || !isRenameLabelSrc) return;
  let f = null;
  try {
    f = new Function(renameTaskMapSrc + '\n' + renameLabelsSrc + '\n' + isRenameLabelSrc + '\nreturn isRenameLabel;')();
  } catch (err) {
    assert(false, '装配 isRenameLabel 失败: ' + (err && err.message));
    return;
  }
  for (const label of ['重命名任务', 'Rename task', 'タスクの名前を変更', '작업 이름 바꾸기', 'Переименовать задачу',
    'Cambiar nombre de la tarea', 'Renomear tarefa', 'Ubah nama tugas', 'टास्क का नाम बदलें', 'Görevi yeniden adlandır']) {
    assert(f(label) === true, label + ' 能识别');
  }
  assert(f('重命名任务…') === true && f('  Rename task  ') === true, '允许尾随省略号与空白');
  assert(f('归档任务') === false && f('Rename group') === false && f('Переименовать группу') === false && f('') === false, '其它菜单项不误判');
});

// 7. 流式判定 isTurnStreaming（core.js）：行所属 assistant-turn 包装层里有
// chat-loading 即在流式；没有包装层按不在流式处理
run('isTurnStreaming', () => {
  if (!isTurnStreamingSrc) return;
  let f = null;
  try {
    f = new Function(isTurnStreamingSrc + '\nreturn isTurnStreaming;')();
  } catch (err) {
    assert(false, '装配 isTurnStreaming 失败: ' + (err && err.message));
    return;
  }
  const mkTurn = (streaming) => {
    const turn = new FakeEl('div');
    turn.setAttribute('class', 'group/assistant-turn');
    if (streaming) {
      const load = new FakeEl('span');
      load.setAttribute('data-testid', 'chat-loading');
      turn.append(load);
    }
    return turn;
  };
  const mkRow = (turn) => {
    const row = new FakeEl('div');
    row.setAttribute('class', 'group/assistant-row');
    turn.append(row);
    return row;
  };
  assert(f(mkRow(mkTurn(true))) === true, '加载标记在场：在流式');
  assert(f(mkRow(mkTurn(false))) === false, '回合已收尾：不在流式');
  const orphan = new FakeEl('div');
  orphan.setAttribute('class', 'group/assistant-row');
  assert(f(orphan) === false, '没有 turn 包装层：按不在流式处理');
  const doc = new FakeEl('div');
  const idleTurn = mkTurn(false);
  const busyTurn = mkTurn(true);
  doc.append(idleTurn, busyTurn);
  assert(f(mkRow(idleTurn)) === false, '别的回合流式不影响本行');
  assert(f(mkRow(busyTurn)) === true, '包装层里有标记的行判在流式');
});

// 7. 自动继续的永久失败/取消识别：五种语言的报错与官方 data-error-code
run('auto-continue 错误识别', () => {
  if (!acDefaultsSrc || !acCompileSrc || !acIsPermanentSrc || !acIsCancelledSrc || !acIsPermanentCodeSrc) return;
  let f = null;
  try {
    f = new Function(
      acDefaultsSrc + '\n' + acCompileSrc + '\n' + acIsPermanentSrc + '\n'
      + acIsCancelledSrc + '\n' + acPermanentCodesSrc + '\n' + acIsPermanentCodeSrc + '\n'
      + acPermanentStatusSrc + '\n' + acIsPermanentStatusSrc
      + '\nreturn { isPermanent, isCancelled, isPermanentCode, isPermanentStatus, DEFAULTS };'
    )();
  } catch (err) {
    assert(false, '装配 auto-continue 错误识别失败: ' + (err && err.message));
    return;
  }
  const cfg = f.DEFAULTS;
  assert(f.isPermanent('本日の無料プランのクォータを使い切りました。', cfg), '日语额度用完');
  assert(f.isPermanent('現在のモデルは利用できなくなりました。', cfg), '日语模型不可用');
  assert(f.isPermanent('モデルがありません', cfg), '日语无可用模型');
  assert(f.isPermanent('로그인 세션이 만료되었습니다. 다시 로그인하세요.', cfg), '韩语登录失效');
  assert(f.isPermanent('모델이 없습니다', cfg), '韩语无可用模型');
  assert(f.isPermanent('Текущая модель не входит в этот тариф.', cfg), '俄语模型不在套餐内');
  assert(f.isPermanent('Нет доступной модели', cfg), '俄语无可用模型');
  assert(f.isPermanent('The current model is unavailable.', cfg), '英语模型不可用');
  assert(f.isPermanent('当前模型不可用', cfg), '中文模型不可用');
  assert(f.isPermanent('model request failed, retry later', cfg) === false, '普通失败不误判');
  assert(f.isCancelled('生成を中止しました') && f.isCancelled('사용자가 중지했습니다') && f.isCancelled('Запрос отменён'), '日/韩/俄取消措辞');
  assert(f.isPermanentCode('providerBusiness.1005') && f.isPermanentCode('zcode.error.providerBusiness.1006'), '官方错误码');
  assert(f.isPermanentCode('1005') && f.isPermanentCode('providerBusiness.3006'), '纯数字与带前缀错误码');
  assert(f.isPermanentCode('model_config_missing') && f.isPermanentCode('zcode.error.ZCODE_RUNTIME_MODEL_UNAVAILABLE'), '模型配置缺失/运行时不可用错误码');
  assert(f.isPermanentCode('ZCODE_BIGMODEL_TEAM_PLAN_MEMBER_REQUIRED'), '团队计划成员错误码');
  assert(f.isPermanentCode('providerBusiness.3002') === false && f.isPermanentCode('') === false, '临时错误码不误判');
  // 状态码：401/402/403 是重试也不会好的（认证、欠费、没权限），429 和空值不是
  assert(f.isPermanentStatus(401) && f.isPermanentStatus(402) && f.isPermanentStatus(403), '状态码 401/402/403 判为永久错误');
  assert(f.isPermanentStatus('402'), '字符串形式的状态码也认');
  assert(f.isPermanentStatus(429) === false && f.isPermanentStatus(500) === false && f.isPermanentStatus(0) === false && f.isPermanentStatus(undefined) === false,
    '429 / 5xx / 没带状态码都不判永久');
});

run('auto-continue 继续延迟', () => {
  if (!acDefaultsSrc || !acDelayForSrc || !acRhythmOfSrc) return;
  let f = null;
  try {
    f = new Function(acRhythmsSrc + '\n' + acDefaultsSrc + '\n' + acRhythmOfSrc + '\n' + acDelayForSrc + '\nreturn { delayFor, rhythmOf, DEFAULTS, RHYTHMS };')();
  } catch (err) {
    assert(false, '装配 auto-continue delayFor 失败: ' + (err && err.message));
    return;
  }
  const { delayFor, rhythmOf, DEFAULTS, RHYTHMS } = f;
  // 三档预设的数字（与设置页文案、宿主 helper.mjs 一致）
  assert(RHYTHMS.fast.startSec === 30 && RHYTHMS.fast.factor === 1.5, '快档 30 秒 ×1.5');
  assert(RHYTHMS.standard.startSec === 120 && RHYTHMS.standard.factor === 1.5, '标准档 2 分钟 ×1.5');
  assert(RHYTHMS.safe.startSec === 300 && RHYTHMS.safe.factor === 2, '保守档 5 分钟 ×2');
  assert(DEFAULTS.rhythm === 'standard' && DEFAULTS.maxConsecutive === 5, '默认标准档、上限 5 次');
  assert(delayFor(1, DEFAULTS) === 120000, '标准档第一次等 2 分钟');
  assert(delayFor(2, DEFAULTS) === 180000, '标准档第二次 3 分钟（×1.5）');
  assert(delayFor(3, DEFAULTS) === 270000, '标准档第三次 4.5 分钟');
  assert(delayFor(1, { ...DEFAULTS, rhythm: 'fast' }) === 30000, '快档第一次 30 秒');
  assert(delayFor(1, { ...DEFAULTS, rhythm: 'safe' }) === 300000, '保守档第一次 5 分钟');
  // 自定义：用自己填的两个数，不被预设覆盖
  const custom = { ...DEFAULTS, rhythm: 'custom', custom: { startSec: 90, factor: 2 } };
  assert(delayFor(1, custom) === 90000, '自定义起步 90 秒');
  assert(delayFor(3, custom) === 360000, '自定义第三次 90×4=360 秒');
  assert(delayFor(2, { ...custom, custom: { startSec: 90, factor: 1 } }) === 90000, '倍数 1 不递增');
  assert(delayFor(3, { ...custom, custom: { startSec: 90, factor: 0 } }) === 90000, '倍数小于 1 按 1 处理');
  assert(delayFor(1, { ...custom, custom: { startSec: 0, factor: 1.3 } }) === 0, '起步 0 秒立即续');
  // 未知档名回落到标准
  assert(rhythmOf({ rhythm: 'nope' }).startSec === 120, '未知节奏名回落标准档');
  // 自定义缺字段时回落到默认数字
  assert(rhythmOf({ rhythm: 'custom', custom: {} }).startSec === DEFAULTS.custom.startSec, '自定义缺字段用默认起步');
});

// 回归：turn.failed 的条目必须在 turn.completed 时消失。曾经只增不删，一个会话只要
// 历史上失败过一次，之后跑到天亮都被当成「还没续上」：既弹假卡片，又往已经恢复的
// 会话里多插一次继续（2026-12-04 实测：07:46 失败、3 毫秒后重开、11 小时后仍被当待救）
// 继续决策：把真实的 attemptContinue 抽出来，配上假 DOM / 假 rpc / 假状态，
// 覆盖「发不发、发几次、什么时候到上限」这几条规则
run('auto-continue 继续决策', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  for (const name of ['RHYTHMS', 'HOURLY_LIMIT', 'TRUNCATION_LIMIT', 'DEFAULTS', 'rhythmOf', 'delayFor', 'BUSY_RE', 'isBusy', 'isTrailing', 'brokenTail',
    'STOP_SEL', 'INPUT_SEL', 'SEND_SEL', 'ROW_SEL', 'fetchState', 'sendContinue', 'refreshRow', 'logEntry', 'dequeueStuck',
    'inPageCardFor', 'dropInPageCard', 'sendInPage', 'settleInPage', 'fillComposer', 'clickSend', 'attemptContinue', 'cardForRejected']) {
    parts[name] = extractBinding(src, name, mask);
  }
  const missing = Object.keys(parts).filter((k) => !parts[k]);
  if (missing.length) { assert(false, '截取继续决策相关函数失败: ' + missing.join(',')); return; }
  const selOf = (name) => /'([^']+)'/.exec(parts[name])[1];
  const SEL = { stop: selOf('STOP_SEL'), input: selOf('INPUT_SEL'), send: selOf('SEND_SEL'), row: selOf('ROW_SEL') };

  // 假页面（窗口内继续用）：输入框、发送按钮、停止按钮、会话行。写入和点击都记在 env 里，
  // 点击不会真的发消息。composer：输入框里已有的文字；sendDisabled：发送按钮一直不可点；
  // failFill：怎么写都写不进去；trailing：横幅还在会话收尾处；tail：收尾之后多出来的那一行
  const mkPage = (opts = {}) => {
    const page = { composer: '', sendDisabled: false, stop: false, failFill: false, trailing: true, tail: null, ...opts };
    const env = { commands: [], clicks: [], events: [], refreshes: [] };
    const state = { text: page.composer };
    const input = {
      focus() {},
      get textContent() { return state.text; },
      dispatchEvent(ev) {
        env.events.push(ev.type);
        if (ev.type === 'input' && !page.failFill) state.text += ev.data;
      },
    };
    const send = {
      get disabled() { return page.sendDisabled; },
      click() { env.clicks.push(state.text); state.text = ''; },
    };
    const row = { isConnected: true, dataset: {}, className: 'assistant', innerText: 'x'.repeat(400) + '…' };
    const other = { isConnected: true, dataset: {}, className: 'user', innerText: '继续' };
    // 横幅始终在 row 里；trailing 为假时收尾处又多了一行（other），横幅所在的行不再是最后一行
    const banner = { isConnected: true, dataset: {}, closest: () => row };
    const document = {
      querySelector(sel) {
        if (sel === SEL.stop) return page.stop ? { click() {} } : null;
        if (sel === SEL.input) return input;
        if (sel === SEL.send) return send;
        if (sel.includes('task-item-')) { env.refreshes.push(sel); return null; }
        return null;
      },
      querySelectorAll(sel) {
        if (sel !== SEL.row) return [];
        if (page.tail) return [row, other, page.tail];
        return page.trailing ? [row] : [row, other];
      },
      createRange() { return { selectNodeContents() {} }; },
      execCommand(cmd, ui, text) {
        env.commands.push(cmd);
        if (page.failFill) return false;
        if (cmd === 'delete') state.text = '';
        if (cmd === 'insertText') state.text += text;
        return true;
      },
    };
    return {
      env, page, state, document, banner, row,
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      InputEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init || {}); } },
    };
  };

  const SID = 'sess_target';
  // verify：核对结果的替身；sendOk / sendErr：/ac-continue 的应答；inPage：宿主状态里
  // “只能在窗口里继续”的会话；page：假页面的初始状态；config：继续配置里要改的几项
  const mkRun = ({ sessions = {}, stamps = [], sendOk = true, verify = 'unknown', sendErr = { ok: false, code: 'x', error: 'boom' }, inPage = [], unlimited = [], page = {}, config = {} } = {}) => {
    const pg = mkPage(page);
    let active = SID;
    const hooks = { shown: [], closed: 0, slept: [], onSleep: null, settled: 0, onSettle: null };
    const env = { sent: [], logs: [], states: [], sessions, hooks, pg };
    env.setActive = (sid) => { active = sid; };
    const body = [
      'const rejectedSessions = new Set();', 'const inPageAway = new Set();',
      'let stuckQueue = [];', 'let stuckCard = null;', 'let stuckCardTask = null;', 'let inPageLock = false;',
      parts.RHYTHMS, parts.HOURLY_LIMIT, parts.TRUNCATION_LIMIT, parts.DEFAULTS, parts.rhythmOf, parts.delayFor,
      parts.BUSY_RE, parts.isBusy,
      // 等待换成立即返回，只记下等了多久；onSleep 用来模拟等待期间页面上的变化
      'async function sleep(ms) { hooks.slept.push(ms); if (hooks.onSleep) await hooks.onSleep(ms); }',
      // 真实的 waitComposerSettled 读写输入框之前先等它换成当前会话的内容（至少 800 毫秒，单独测）；
      // 测试里立刻返回，onSettle 用来模拟这段等待里页面上的变化
      'async function waitComposerSettled() { hooks.settled += 1; if (hooks.onSettle) await hooks.onSettle(); }',
      parts.fetchState, parts.isTrailing, parts.brokenTail, parts.refreshRow, parts.sendContinue, parts.logEntry,
      // 真实 verifyContinue 会等 90 秒；测试里换成按参数返回的替身
      `async function verifyContinue() { return ${JSON.stringify(verify)}; }`,
      parts.dequeueStuck,
      // 弹卡用的是真实的 cardForRejected；closeStuckCard / showNextStuckCard 依赖整套卡片界面，
      // 这里只记调用，并像真实代码那样记下“正在显示的卡片对应队列里的哪一条”（撤卡时要认条目）
      'function closeStuckCard() { if (stuckCard) { hooks.closed += 1; stuckCard = null; stuckCardTask = null; } }',
      'function showNextStuckCard() { hooks.shown.push(stuckQueue.length); if (stuckCard || !stuckQueue.length) return; stuckCard = { isOpen: true }; stuckCardTask = stuckQueue[0]; }',
      parts.inPageCardFor, parts.dropInPageCard, parts.sendInPage, parts.settleInPage, parts.fillComposer, parts.clickSend,
      parts.cardForRejected, parts.attemptContinue,
      'return { attemptContinue, isBusy, queue: () => stuckQueue, rejected: () => [...rejectedSessions], rejectedSet: rejectedSessions, away: () => [...inPageAway] };',
    ].join('\n');
    const getConfig = async () => ({ enabled: true, rhythm: 'custom', custom: { startSec: 0, factor: 2 }, maxConsecutive: 3, continueText: '继续', ...config });
    const fns = new Function(
      'getConfig', 'document', 'rpc', 'errText', 'activeSessionId', 'hooks', 't', 'getSelection', 'InputEvent',
      'STOP_SEL', 'INPUT_SEL', 'SEND_SEL', 'ROW_SEL',
      body,
    )(
      getConfig,
      pg.document,
      // rpc：/ac-state 回状态、/ac-continue 记发送、/ac-log 记日志
      async (path, opt) => {
        if (path === '/ac-state' && (!opt || opt.method !== 'POST')) return { ok: true, sessions, stamps, unlimited, inPage };
        if (path === '/ac-state' && opt.method === 'POST') {
          env.states.push(opt.body);
          if (opt.body.op === 'record-send') {
            const rec = sessions[opt.body.sessionId] || { failures: 0, truncations: 0 };
            if (opt.body.kind === 'truncation') rec.truncations += 1; else rec.failures += 1;
            rec.sentFor = opt.body.failedAt || rec.sentFor;
            sessions[opt.body.sessionId] = rec;
            if (opt.body.kind !== 'truncation') stamps.push(Date.now());
          }
          return { ok: true };
        }
        if (path === '/ac-log') { env.logs.push(opt.body.entry); return { ok: true }; }
        if (path === '/ac-continue') {
          if (!sendOk) return sendErr;
          env.sent.push(opt.body);
          return { ok: true, started: true };
        }
        return { ok: false };
      },
      (r) => (r && r.error) || '',
      () => active,
      hooks,
      () => ({ acCardPartSep: '；', acInPageReason: 'IN-PAGE-REASON', acInPageSendFailed: 'IN-PAGE-SEND-FAILED' }),
      pg.getSelection,
      pg.InputEvent,
      SEL.stop, SEL.input, SEL.send, SEL.row,
    );
    return { ...fns, env, pg };
  };
  // 等不阻塞扫描的核对（几个 await）跑完
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const el = { isConnected: true, dataset: {} };
  const failedAt = '2026-01-01T00:00:00Z';
  // 官方横幅（供应商业务码 3009）和日志里记的失败原因，Start Plan 繁忙时的原样
  const BUSY = '当前系统繁忙，请更换模型、切换到 Coding Plan 订阅，或稍后再试。';
  const LOGGED = '模型繁忙，请稍后重试或切换模型。';
  const inPageCall = (run, extra = {}) => run.attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: run.pg.banner, bannerText: BUSY, loggedMsg: LOGGED, ...extra });

  // 1) 首次失败：发一次、记一次计数、写一条记录
  {
    const { attemptContinue, env } = mkRun({});
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el });
    assert(r === 'sent', '首次失败发一次继续（实际 ' + r + '）');
    assert(env.sent.length === 1 && env.sent[0].sessionId === SID, '继续请求带对会话');
    assert(env.states.some((b) => b.op === 'record-send' && b.kind === 'failure'), '发送后记 failure 计数');
    assert(env.logs.length === 1 && /sent/.test(env.logs[0].result), '写了一条 sent 记录');
    assert(el.dataset.zcodeproAc === '1', '元素标记为已处理');
  }

  // 2) 同一失败重复扫描：不再发
  {
    const { attemptContinue, env } = mkRun({ sessions: { [SID]: { failures: 1, truncations: 0, sentFor: failedAt } }, stamps: [1] });
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: { isConnected: true, dataset: {} } });
    assert(r === 'already-sent', '同一次失败不重复发（实际 ' + r + '）');
    assert(env.sent.length === 0, '没有新增发送');
  }

  // 3) 到连续失败上限：不发，只记一条 cap
  {
    const el2 = { isConnected: true, dataset: {} };
    const { attemptContinue, env } = mkRun({ sessions: { [SID]: { failures: 3, truncations: 0 } } });
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt: 'other', text: '继续', el: el2 });
    assert(r === 'cap', '连续失败到 3 次停（实际 ' + r + '）');
    assert(env.sent.length === 0, '到上限不发送');
    assert(env.logs.length === 1 && /cap/.test(env.logs[0].result), '记录里写明 cap');
    assert(el2.dataset.zcodeproAc === 'cap', '元素标记为 cap');
    // 再扫一轮：不重复写记录（防刷屏）
    await attemptContinue({ sessionId: SID, kind: 'banner', failedAt: 'other', text: '继续', el: el2 });
    assert(env.logs.length === 1, 'cap 只记一次，不随扫描刷屏');
  }

  // 4) 截断续写：独立额度，不受失败次数影响
  {
    const { attemptContinue, env } = mkRun({ sessions: { [SID]: { failures: 3, truncations: 0, sentFor: 'x' } } });
    const r = await attemptContinue({ sessionId: SID, kind: 'truncation', text: '续写', el: { isConnected: true, dataset: {} } });
    assert(r === 'sent', '失败次数到上限不影响截断续写（实际 ' + r + '）');
    assert(env.states.some((b) => b.op === 'record-send' && b.kind === 'truncation'), '截断记的是 truncation 计数');
  }

  // 5) 截断额度 3 次用尽
  {
    const { attemptContinue, env } = mkRun({ sessions: { [SID]: { failures: 0, truncations: 3 } } });
    const r = await attemptContinue({ sessionId: SID, kind: 'truncation', text: '续写', el: { isConnected: true, dataset: {} } });
    assert(r === 'cap', '截断续写到 3 次停（实际 ' + r + '）');
    assert(env.sent.length === 0, '截断到上限不发送');
  }

  // 6) 每小时总量兜底
  {
    const stamps = Array.from({ length: 20 }, (_, i) => i);
    const { attemptContinue, env } = mkRun({ stamps });
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt: 'y', text: '继续', el: { isConnected: true, dataset: {} } });
    assert(r === 'cap', '一小时 20 次后停（实际 ' + r + '）');
    assert(env.logs.some((l) => /hourly-cap/.test(l.result)), '记录里写明 hourly-cap');
  }

  // 7) 宿主带错误码拒绝：计入失败，写 error 记录，并当场弹一张写清原因的卡片
  {
    const { attemptContinue, env, queue, rejected } = mkRun({ sendOk: false });
    const el3 = { isConnected: true, dataset: {} };
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: el3, bannerText: '模型繁忙', failedAgeSec: 37 });
    assert(r === 'send-failed', '宿主拒绝返回 send-failed（实际 ' + r + '）');
    assert(env.sent.length === 0, '拒绝时没有发送');
    // 行为变更（2026-12-05）：宿主拒绝继续也要计入失败。原来不计数，导致
    // 账号型供应商这类必然失败的会话被无限重试。上限到了就停，交还用户。
    assert(env.states.some((b) => b.op === 'record-send'), '宿主拒绝也计入失败（避免无限重试）');
    assert(env.logs.some((l) => /error:/.test(l.result)), '记录里写明 error');
    assert(el3.dataset.zcodeproAc === 'fail', '元素标记为 fail');
    const q = queue();
    assert(q.length === 1 && q[0].sticky === true && q[0].fullMsg === true && q[0].failedMsg === '模型繁忙；boom' && q[0].ageSec === 37 && q[0].inPage === undefined,
      '宿主带错误码拒绝：弹一张卡片，写明横幅正文和宿主给的原因，带上失败距今的时间（实际 ' + JSON.stringify(q.map((x) => [x.failedMsg, x.ageSec, x.inPage])) + '）');
    assert(env.hooks.shown.length === 1, '卡片当场请求显示');
    assert(rejected().includes(SID), '这个会话记为“不再自动重发”');
  }

  // 7b) 宿主没带错误码（没起来、请求断了）：不弹“不再重发”的卡，到重发窗口还会再试
  {
    const { attemptContinue, env, queue, rejected } = mkRun({ sendOk: false, sendErr: { ok: false, error: '宿主没响应' } });
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: { isConnected: true, dataset: {} } });
    assert(r === 'send-failed' && queue().length === 0 && !rejected().includes(SID), '宿主没带错误码时不弹卡片、不停止重发（实际 queue=' + queue().length + '）');
  }

  // 7c) 截断继续被拒：只记日志，不弹卡片（用户正看着这个会话的回答）
  {
    const { attemptContinue, queue, rejected } = mkRun({ sendOk: false });
    const r = await attemptContinue({ sessionId: SID, kind: 'truncation', failedAt: '', text: '续写', el: { isConnected: true, dataset: {} } });
    assert(r === 'send-failed' && queue().length === 0 && !rejected().includes(SID), '截断继续被拒不弹卡片');
  }

  // 7d) 发出去了但会话没跑回合：补记一次失败，并弹卡片
  {
    const { attemptContinue, env, queue, rejected } = mkRun({ verify: 'no-turn' });
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: { isConnected: true, dataset: {} }, bannerText: '模型繁忙' });
    assert(r === 'sent', '宿主回 ok 时按已发送处理（实际 ' + r + '）');
    await flush(); // 等不阻塞扫描的核对跑完
    assert(env.states.some((b) => b.op === 'record-send' && b.failedAt === ''), '没跑回合时补记一次失败（计数上涨）');
    assert(env.logs.some((l) => /no-turn:/.test(l.result)), '记录里写明 no-turn');
    const q = queue();
    assert(q.length === 1 && q[0].sticky === true && q[0].failedMsg === '模型繁忙',
      '没跑回合：弹一张卡片，说明里只放错误原文（标题已经说清没接上，实际 ' + JSON.stringify(q.map((x) => x.failedMsg)) + '）');
    assert(env.hooks.shown.length === 1 && rejected().includes(SID), '卡片当场请求显示，会话记为“不再自动重发”');
  }

  // 7e) 发出去之后会话起了新回合（还在跑）：不算失败、不弹卡
  {
    const { attemptContinue, env, queue, rejected } = mkRun({ verify: 'started' });
    await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: { isConnected: true, dataset: {} } });
    await flush();
    assert(!env.states.some((b) => b.op === 'record-send' && b.failedAt === '') && queue().length === 0 && !rejected().includes(SID),
      '会话起了新回合：不补记失败、不弹卡片');
  }

  // 7f) 等待期间另一条路（卡死看门狗）已经继续过并被宿主拒绝：不再发第二次、不弹第二张卡
  {
    const { attemptContinue, env, queue, rejected, rejectedSet } = mkRun({ sendOk: false });
    rejectedSet.add(SID);
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: { isConnected: true, dataset: {} }, bannerText: '模型繁忙' });
    assert(r === 'rejected', '这个会话已被宿主拒绝过：不再发（实际 ' + r + '）');
    assert(env.sent.length === 0 && env.states.length === 0 && queue().length === 0 && rejected().length === 1,
      '不发请求、不记计数、不弹第二张卡（实际 sent=' + env.sent.length + ' states=' + env.states.length + ' queue=' + queue().length + '）');
  }

  // 8) 等待期间回合被重新发起：不发
  {
    const { attemptContinue, env } = mkRun({ page: { stop: true } });
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: { isConnected: true, dataset: {} } });
    assert(r === 'turn-running', '等待期间有新回合就不发（实际 ' + r + '）');
    assert(env.sent.length === 0, '没有发送');
  }

  // 9) 元素已从 DOM 移除：不发
  {
    const { attemptContinue, env } = mkRun({});
    const r = await attemptContinue({ sessionId: SID, kind: 'banner', failedAt, text: '继续', el: { isConnected: false, dataset: {} } });
    assert(r === 'stale', '目标行已消失就不发（实际 ' + r + '）');
    assert(env.sent.length === 0, '没有发送');
  }

  // 10) Start Plan 会话（只能在窗口里继续）、繁忙：在当前打开的会话里发，不请求无头继续
  {
    const run = mkRun({ inPage: [SID] });
    const r = await inPageCall(run);
    assert(r === 'sent', '窗口内继续返回 sent（实际 ' + r + '）');
    assert(run.env.sent.length === 0, '没有请求宿主的无头继续');
    assert(run.pg.env.commands.join(',') === 'delete,insertText' && run.pg.state.text === '' && run.pg.env.clicks.length === 1 && run.pg.env.clicks[0] === '继续',
      '输入框先清空再写入“继续”，点发送（实际 commands=' + run.pg.env.commands.join(',') + ' clicks=' + JSON.stringify(run.pg.env.clicks) + '）');
    assert(run.env.states.some((b) => b.op === 'record-send' && b.kind === 'failure' && b.failedAt === failedAt), '记一次失败计数，带上这次失败的时间');
    assert(run.env.logs.length === 1 && run.env.logs[0].path === 'in-page' && run.env.logs[0].result === 'sent (第 1 次连投，在会话窗口里发送)',
      '记录写明在会话窗口里发送（实际 ' + JSON.stringify(run.env.logs.map((l) => [l.path, l.result])) + '）');
    assert(run.pg.banner.dataset.zcodeproAc === '1', '横幅标记为已处理');
    assert(run.pg.env.refreshes.length === 0, '窗口内发送后不点侧栏行（界面自己会显示新回合）');
    assert(run.env.hooks.settled === 1, '读写输入框之前先等它换成当前会话的内容（等了 ' + run.env.hooks.settled + ' 次）');
  }

  // 11) 繁忙不计次数：连续失败早就过了上限、一小时总额也用完，照样发；每次只等节奏档的起步时间
  {
    const stamps = Array.from({ length: 20 }, (_, i) => i);
    const run = mkRun({ inPage: [SID], stamps, sessions: { [SID]: { failures: 9, truncations: 0 } }, config: { custom: { startSec: 30, factor: 2 } } });
    const r = await inPageCall(run);
    assert(r === 'sent' && run.pg.env.clicks.length === 1, 'Start Plan 的“繁忙”失败：连续失败次数和一小时总量都到了上限也照样继续（实际 ' + r + '）');
    assert(run.env.hooks.slept.join(',') === '30000', '每次只等所选节奏档的起步时间 30 秒（实际 ' + run.env.hooks.slept.join(',') + '）');
    assert(run.env.states.filter((b) => b.op === 'record-send').length === 1, '照常记一次计数');
  }

  // 12) 不是繁忙的失败：照常计次数，到了上限就停；没到上限时按连续失败次数退避
  {
    const run = mkRun({ inPage: [SID], sessions: { [SID]: { failures: 3, truncations: 0 } } });
    const r = await inPageCall(run, { bannerText: '出错了', loggedMsg: '网络错误' });
    assert(r === 'cap' && run.pg.env.clicks.length === 0 && run.env.sent.length === 0, '不是繁忙的失败：连续失败到上限就停（实际 ' + r + '）');
    assert(run.env.logs.length === 1 && run.env.logs[0].path === 'in-page' && /cap: 已有 3 次连续失败/.test(run.env.logs[0].result), '记录写明到上限（实际 ' + JSON.stringify(run.env.logs.map((l) => [l.path, l.result])) + '）');
  }
  {
    const run = mkRun({ inPage: [SID], sessions: { [SID]: { failures: 1, truncations: 0 } }, config: { custom: { startSec: 30, factor: 2 } } });
    const r = await inPageCall(run, { bannerText: '出错了', loggedMsg: '网络错误' });
    assert(r === 'sent' && run.pg.env.clicks.length === 1, '不是繁忙的失败：没到上限时照常在窗口里继续（实际 ' + r + '）');
    assert(run.env.hooks.slept.join(',') === '60000', '等待时间按连续失败次数退避：第 2 次 = 起步 30 秒 × 2（实际 ' + run.env.hooks.slept.join(',') + '）');
  }
  {
    const stamps = Array.from({ length: 20 }, (_, i) => i);
    const run = mkRun({ inPage: [SID], stamps });
    const r = await inPageCall(run, { bannerText: '出错了', loggedMsg: '网络错误' });
    assert(r === 'cap' && run.pg.env.clicks.length === 0 && /hourly-cap/.test(run.env.logs[0].result), '不是繁忙的失败：一小时总量到了上限也停');
  }

  // 13) 这个会话第一次失败（宿主状态里还没有它）：失败清单带来的 inPage 标志让它走窗口内
  {
    const run = mkRun({});
    const r = await inPageCall(run, { inPageHint: true });
    assert(r === 'sent' && run.pg.env.clicks.length === 1 && run.env.sent.length === 0, '失败清单带 inPage 标志：走窗口内发送（实际 ' + r + '）');
  }

  // 14) 宿主状态和失败清单都没带标志：/ac-continue 回绝并说明只能在窗口里继续，当场改在窗口里发
  {
    const run = mkRun({ sendOk: false, sendErr: { ok: false, code: 'ac-provider-unsupported', error: '这个会话用的是 Start Plan，另起的继续进程里没有它的登录信息，只能在这个会话的窗口里发送“继续”。', inPage: true } });
    const r = await inPageCall(run);
    assert(r === 'sent' && run.pg.env.clicks.length === 1, '宿主拒绝无头继续并带 inPage：当场改在窗口里发（实际 ' + r + '）');
    assert(run.env.states.filter((b) => b.op === 'record-send').length === 1, '只记一次计数');
    assert(run.env.logs.length === 1 && run.env.logs[0].path === 'in-page' && /sent/.test(run.env.logs[0].result), '不记宿主拒绝，记录写的是窗口内发送');
    assert(run.queue().length === 0 && !run.rejected().includes(SID), '不弹卡片、不记为“不再自动重发”');
  }

  // 15) 输入框里有用户的草稿：不发送、不计数、不弹卡（soft，后面的扫描接着看）
  {
    const run = mkRun({ inPage: [SID], page: { composer: '我写到一半的话' } });
    const r = await inPageCall(run);
    assert(r === 'soft' && run.pg.env.clicks.length === 0 && run.pg.state.text === '我写到一半的话', '输入框里有用户的草稿：不发送，草稿原样留着（实际 ' + r + '）');
    assert(run.env.states.length === 0 && run.queue().length === 0 && run.env.logs.length === 0 && !run.rejected().includes(SID), '不计数、不弹卡、不写记录');
    assert(run.pg.banner.dataset.zcodeproAc === undefined, '横幅不做标记');
  }

  // 16) 输入框里留下的正好是同一句“继续”（上次写进去了但没点成发送）：不再写一遍，直接点发送
  {
    const run = mkRun({ inPage: [SID], page: { composer: '继续' } });
    const r = await inPageCall(run);
    assert(r === 'sent' && run.pg.env.commands.length === 0 && run.pg.env.clicks.length === 1, '输入框里已经是这句“继续”：不再写一遍，直接点发送（实际 ' + r + '）');
    assert(run.pg.state.text === '', '点发送后输入框清空');
  }

  // 17) 发送按钮一直不可点：记一次失败，弹卡片（卡片上的“继续”走窗口内发送），会话记为不再自动重发
  {
    const run = mkRun({ inPage: [SID], page: { sendDisabled: true } });
    const r = await inPageCall(run, { failedAgeSec: 37 });
    assert(r === 'send-failed' && run.pg.env.clicks.length === 0 && run.pg.state.text === '继续', '发送按钮不可点：文本已写入但没发出去（实际 ' + r + '）');
    assert(run.env.states.some((b) => b.op === 'record-send' && b.failedAt === failedAt), '记一次失败');
    assert(run.env.logs.some((l) => l.path === 'in-page' && l.result === 'error: 窗口内发送没成功（send-failed）'), '记录写明没发成的原因');
    const q = run.queue();
    assert(q.length === 1 && q[0].sticky === true && q[0].inPage === true && q[0].fullMsg === true && q[0].failedMsg === BUSY + '；IN-PAGE-SEND-FAILED' && q[0].ageSec === 37,
      '弹一张带窗口内标志的卡片，写明怎么手动继续（实际 ' + JSON.stringify(q.map((x) => [x.failedMsg, x.inPage, x.ageSec])) + '）');
    assert(run.rejected().includes(SID) && run.env.hooks.shown.length === 1, '会话记为不再自动重发，卡片当场请求显示');
    assert(run.pg.banner.dataset.zcodeproAc === 'fail', '横幅标记为 fail');
  }

  // 18) 输入框写不进去：同样记一次失败、弹卡片
  {
    const run = mkRun({ inPage: [SID], page: { failFill: true } });
    const r = await inPageCall(run);
    assert(r === 'send-failed' && run.pg.env.clicks.length === 0 && run.pg.state.text === '', '输入框写不进去：没有发送（实际 ' + r + '）');
    assert(run.pg.env.commands.join(',') === 'delete,insertText' && run.pg.env.events.join(',') === 'beforeinput,input', 'execCommand 和事件派发两种写法都试过了');
    assert(run.env.states.filter((b) => b.op === 'record-send').length === 1, '记一次失败');
    const q = run.queue();
    assert(q.length === 1 && q[0].inPage === true && q[0].failedMsg === BUSY + '；IN-PAGE-SEND-FAILED', '弹一张带窗口内标志的卡片（实际 ' + JSON.stringify(q.map((x) => x.failedMsg)) + '）');
  }

  // 19) 等待期间用户切走了（会话不在窗口里）：不发送、不计数，弹“只能在窗口里继续”的卡片
  {
    const run = mkRun({ inPage: [SID] });
    run.env.hooks.onSleep = async () => { run.env.setActive('sess_other'); };
    const r = await inPageCall(run);
    assert(r === 'not-active' && run.pg.env.clicks.length === 0 && run.pg.env.commands.length === 0, '会话已不在窗口里：不发送（实际 ' + r + '）');
    assert(run.env.states.length === 0, '不算失败、不计数');
    assert(run.env.logs.length === 1 && run.env.logs[0].path === 'in-page' && run.env.logs[0].result === 'skip: 会话已不在窗口里，没有发送', '记录写明跳过的原因');
    const q = run.queue();
    assert(q.length === 1 && q[0].sticky === true && q[0].inPage === true && q[0].failedMsg === BUSY + '；IN-PAGE-REASON', '弹一张带窗口内标志的卡片（实际 ' + JSON.stringify(q.map((x) => x.failedMsg)) + '）');
    assert(run.rejected().includes(SID) && run.away().includes(SID), '会话记为不再自动重发，并记下卡片是因为“不在窗口里”弹的');
    assert(run.pg.banner.dataset.zcodeproAc === undefined, '软结果：横幅不做标记（由调用方决定）');
  }

  // 19b) 等输入框换过来的这一不到一秒里用户切走了：同样不发送、不计数，弹“只能在窗口里继续”的卡片
  {
    const run = mkRun({ inPage: [SID] });
    run.env.hooks.onSettle = async () => { run.env.setActive('sess_other'); };
    const r = await inPageCall(run);
    assert(r === 'not-active' && run.pg.env.clicks.length === 0 && run.pg.env.commands.length === 0, '等输入框换过来的时候用户切走了：不发送（实际 ' + r + '）');
    assert(run.env.states.length === 0 && run.env.logs.length === 1 && run.env.logs[0].result === 'skip: 会话已不在窗口里，没有发送', '不算失败、不计数，记录写明跳过的原因');
    const q = run.queue();
    assert(q.length === 1 && q[0].sticky === true && q[0].inPage === true && run.away().includes(SID), '弹一张带窗口内标志的卡片，记下是因为“不在窗口里”弹的');
  }

  // 20) 等待期间用户自己已经在会话里发了消息（横幅不再是最后一行）：这次作废
  {
    const run = mkRun({ inPage: [SID] });
    run.env.hooks.onSleep = async () => { run.pg.page.trailing = false; };
    const r = await inPageCall(run);
    assert(r === 'stale' && run.pg.env.clicks.length === 0 && run.env.states.length === 0 && run.env.logs.length === 0, '横幅不再是会话收尾处：不发、不计数、不写记录（实际 ' + r + '）');
  }

  // 21) 等待期间卡死看门狗那条路已经把这次失败后继续出去了：不再发第二遍
  {
    const run = mkRun({ inPage: [SID] });
    run.env.hooks.onSleep = async () => { run.env.sessions[SID] = { failures: 1, truncations: 0, sentFor: failedAt }; };
    const r = await inPageCall(run);
    assert(r === 'already-sent' && run.pg.env.clicks.length === 0 && run.env.states.length === 0, '这次失败已经发过：不再发第二遍（实际 ' + r + '）');
  }

  // 22) 窗口内发送后 90 秒没看到回合：补记一次失败，弹卡片
  {
    const run = mkRun({ inPage: [SID], verify: 'no-turn' });
    const r = await inPageCall(run);
    await flush();
    assert(r === 'sent', '点成发送先按已发送处理（实际 ' + r + '）');
    assert(run.env.states.filter((b) => b.op === 'record-send').map((b) => b.failedAt).join('|') === failedAt + '|', '发出后记一次（带失败时间），没看到回合再补记一次（不带）');
    assert(run.env.logs.some((l) => l.path === 'in-page' && /^no-turn:/.test(l.result)), '记录写明没看到回合');
    const q = run.queue();
    assert(q.length === 1 && q[0].inPage === true && q[0].failedMsg === BUSY && run.rejected().includes(SID), '弹一张带窗口内标志的卡片，说明里只放错误原文，会话记为不再自动重发');
  }

  // 23) 截断续写：Start Plan 会话同样在窗口里发，额度照旧
  {
    const run = mkRun({ inPage: [SID] });
    const r = await run.attemptContinue({ sessionId: SID, kind: 'truncation', failedAt: '', text: '请把剩下的写完', el: run.pg.row });
    assert(r === 'sent' && run.pg.env.clicks.length === 1 && run.pg.env.clicks[0] === '请把剩下的写完' && run.env.sent.length === 0, '截断续写在窗口里发（实际 ' + r + '）');
    assert(run.env.states.some((b) => b.op === 'record-send' && b.kind === 'truncation'), '截断记的是 truncation 计数');
    assert(run.env.logs.length === 1 && run.env.logs[0].path === 'in-page' && run.env.logs[0].result === 'sent (截断续写，在会话窗口里发送)', '记录写明窗口内发送');
    assert(run.pg.row.dataset.zcodeproAc === '1', '那一行标记为已处理');
  }
  {
    const run = mkRun({ inPage: [SID], sessions: { [SID]: { failures: 0, truncations: 3 } } });
    const r = await run.attemptContinue({ sessionId: SID, kind: 'truncation', failedAt: '', text: '请把剩下的写完', el: run.pg.row });
    assert(r === 'cap' && run.pg.env.clicks.length === 0, '窗口内继续的截断额度一样是 3 次（实际 ' + r + '）');
  }
  // 等待期间会话里有了新内容，原来那一行不再是收尾：这次作废
  {
    const run = mkRun({ inPage: [SID] });
    run.env.hooks.onSleep = async () => { run.pg.page.tail = { isConnected: true, dataset: {}, className: 'assistant', innerText: 'y'.repeat(500) }; };
    const r = await run.attemptContinue({ sessionId: SID, kind: 'truncation', failedAt: '', text: '请把剩下的写完', el: run.pg.row });
    assert(r === 'stale' && run.pg.env.clicks.length === 0 && run.env.states.length === 0, '收尾那一行变了：不往输入框里写（实际 ' + r + '）');
  }

  // 24) 之前因为“会话不在窗口里”弹过卡片：用户切到这个会话后，横幅那条路接着在窗口里发，
  // 发成功后卡片撤掉、“不再自动重发”解除
  {
    const run = mkRun({ inPage: [SID] });
    run.env.setActive('sess_other');
    const r1 = await inPageCall(run);
    assert(r1 === 'not-active' && run.queue().length === 1 && run.rejected().includes(SID) && run.away().includes(SID) && run.env.hooks.shown.length === 1, '会话不在窗口里时先弹卡片');
    run.env.setActive(SID);
    const r2 = await inPageCall(run);
    assert(r2 === 'sent' && run.pg.env.clicks.length === 1, '用户切到这个会话后：接着在窗口里发（实际 ' + r2 + '）');
    assert(run.queue().length === 0 && run.env.hooks.closed === 1 && !run.rejected().includes(SID) && !run.away().includes(SID), '发送成功后卡片撤掉、限制解除（实际 queue=' + run.queue().length + ' closed=' + run.env.hooks.closed + '）');
  }
  // 对照：不能在窗口里继续的会话被宿主拒绝过，就不一样——卡片还在时不再发（7f 已测）
  {
    const run = mkRun({ sendOk: false });
    run.rejectedSet.add(SID);
    const r = await inPageCall(run);
    assert(r === 'rejected' && run.pg.env.clicks.length === 0 && run.queue().length === 0, '无头继续的会话被拒绝过：仍然不再发（实际 ' + r + '）');
  }

  // 25) “繁忙”的判定：官方横幅的十种界面语言（供应商业务码 3009）和日志里记的原因都算；
  // 普通的网络错误、余额不足不算（后者属于永久性错误，更早就被跳过了）
  {
    const { isBusy } = mkRun({});
    const busyBanners = [
      '当前系统繁忙，请更换模型、切换到 Coding Plan 订阅，或稍后再试。',
      'The system is busy. Please switch models, switch to a Coding Plan subscription, or try again later.',
      'El sistema está ocupado. Cambia de modelo, cambia a una suscripción Coding Plan o inténtalo de nuevo más tarde.',
      'O sistema está ocupado. Mude de modelo, mude para uma assinatura do Coding Plan ou tente novamente mais tarde.',
      'Sistem meşgul. Lütfen başka bir modele veya Coding Plan aboneliğine geçin ya da daha sonra tekrar deneyin.',
      'Sistem sedang sibuk. Ganti model, beralih ke langganan Coding Plan, atau coba lagi nanti.',
      'システムが混雑しています。モデルを切り替えるか、Coding Plan サブスクリプションに切り替えるか、しばらくしてからもう一度お試しください。',
      '시스템이 혼잡합니다. 모델을 전환하거나, Coding Plan 구독으로 전환하거나, 잠시 후 다시 시도하세요.',
      'Система занята. Смените модель, перейдите на подписку Coding Plan или повторите попытку позже.',
      'सिस्टम व्यस्त है। मॉडल बदलें, Coding Plan सब्सक्रिप्शन चुनें या थोड़ी देर बाद फिर कोशिश करें।',
    ];
    const notBusy = busyBanners.filter((s) => !isBusy(s));
    assert(notBusy.length === 0, '官方横幅的十种界面语言都判为繁忙（漏了 ' + notBusy.length + ' 种：' + JSON.stringify(notBusy.map((s) => s.slice(0, 24))) + '）');
    for (const s of [LOGGED, 'An error occurred: rate limit exceeded', 'Upstream returned 429', 'HTTP 429 Too Many Requests', 'The server is overloaded, please try again later.']) {
      assert(isBusy(s), '日志原因判为繁忙：' + s);
    }
    for (const s of ['网络错误', 'ECONNRESET', 'Insufficient balance', '模型不存在', '', undefined]) {
      assert(!isBusy(s), '这些不算繁忙：' + s);
    }
    // 横幅正文是通用文案时，日志里的原因也参与判定；两处都不像繁忙才算普通失败
    assert(isBusy('出错了', LOGGED) === true && isBusy('出错了', '网络错误') === false, '横幅正文和日志原因合起来判');
  }
});

// 横幅扫描（tick，2 秒一轮）：每张横幅向宿主要一次失败清单，取失败时间、日志里的失败
// 原因和“只能在窗口里继续”的标志（Start Plan 会话第一次失败时宿主状态里还没有它，
// 只能从清单上拿）。窗口内发送没发成、后面的扫描接着处理同一张横幅时，这些信息要还在
run('auto-continue 横幅扫描：失败清单的信息一张横幅只查一次', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  for (const name of ['BANNER_SEL', 'STOP_SEL', 'INPUT_SEL', 'PERMANENT_CODES', 'PERMANENT_STATUS', 'DEFAULTS', 'compile', 'isPermanent', 'isCancelled', 'isPermanentCode', 'isPermanentStatus', 'permanentShown', 'permanentNotedAt', 'notePermanentHandled', 'isPermanentHandled', 'ackedFailures', 'ackKey', 'trailingBanner', 'fetchState', 'logEntry', 'bannerInfo', 'draftNoted', 'tick']) {
    parts[name] = extractBinding(src, name, mask);
  }
  const missing = Object.keys(parts).filter((k) => !parts[k]);
  if (missing.length) { assert(false, '截取横幅扫描相关函数失败: ' + missing.join(',')); return; }

  // stuckOk：宿主的失败清单拿不拿得到；results：继续决策每次的返回（只用一个时每次都返回它）；
  // stateInPage：宿主状态里“只能在窗口里继续”的会话清单；stateOk：宿主状态拿不拿得到
  const mk = ({ failed = null, stuckOk = true, results = [], stateInPage = [], stateOk = true } = {}) => {
    const env = { stuckCalls: 0, stateCalls: 0, attempts: [], logs: [] };
    const banners = [];
    const rows = [{}, {}];
    const document = {
      querySelector(sel) {
        if (sel.includes('v4-stop')) return null;
        if (sel.includes('composer-input')) return { textContent: env.composer || '' };
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes('chat-error-banner')) return banners.filter((b) => !b.dataset.zcodeproAc);
        return sel.includes('v4-row-') ? rows : [];
      },
    };
    const fns = new Function(
      'document', 'rpc', 'activeSessionId', 'continueTextFor', 'attemptContinue',
      ['let inflight = false;', 'const rescueUntil = 0;',
        parts.BANNER_SEL, parts.STOP_SEL, parts.INPUT_SEL, parts.PERMANENT_CODES, parts.PERMANENT_STATUS, parts.DEFAULTS,
        parts.compile, parts.isPermanent, parts.isCancelled, parts.isPermanentCode, parts.isPermanentStatus,
        // 永久性错误“已经报过”的记录：横幅判掉时写，看门狗据此不再弹重复的卡
        parts.permanentShown, parts.permanentNotedAt, parts.notePermanentHandled, parts.isPermanentHandled,
        parts.ackedFailures, parts.ackKey,
        // 配置：只用到开关和永久性错误关键词（代码里的默认表）
        'async function getConfig() { return { enabled: true, permanentPatterns: DEFAULTS.permanentPatterns }; }',
        parts.trailingBanner, parts.fetchState, parts.logEntry, parts.bannerInfo, parts.draftNoted, parts.tick,
        'return { tick, busy: () => inflight };'].join('\n'),
    )(
      document,
      async (path, opt) => {
        if (path === '/ac-stuck') {
          env.stuckCalls += 1;
          return stuckOk ? { ok: true, tasks: [], failed: failed ? [failed] : [], completed: [], started: [] } : null;
        }
        if (path === '/ac-state') {
          env.stateCalls += 1;
          return stateOk ? { ok: true, sessions: {}, stamps: [], unlimited: [], inPage: stateInPage } : null;
        }
        if (path === '/ac-log') { env.logs.push(opt.body.entry); return { ok: true }; }
        return { ok: false };
      },
      () => 'sess_target',
      () => '继续',
      // 继续决策的替身：只记下每次调用带过来的参数
      async (args) => { env.attempts.push({ ...args }); return results.length > 1 ? results.shift() : results[0]; },
    );
    env.addBanner = (text, code = '') => {
      const b = { isConnected: true, dataset: {}, innerText: text, getAttribute: () => code, closest: () => rows[1] };
      banners.push(b);
      return b;
    };
    return { fns, env };
  };
  const SID = 'sess_target';
  const BUSY = '当前系统繁忙，请更换模型、切换到 Coding Plan 订阅，或稍后再试。';
  // 宿主失败清单里的那一条（/ac-stuck 的 failed 条目，带 inPage 标志）
  const F = { sessionId: SID, failedAt: '2026-12-05T07:07:46.382Z', message: '模型繁忙，请稍后重试或切换模型。', ageSec: 12, quietSec: 12, inPage: true };

  // 1) 失败清单带着窗口内标志：交给继续决策时标志、失败时间、日志原因、失败距今的时间都带过去
  let h = mk({ failed: F, results: ['sent'] });
  let b = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  const a = h.env.attempts[0];
  assert(h.env.attempts.length === 1 && a.inPageHint === true && a.failedAt === F.failedAt && a.loggedMsg === F.message && a.failedAgeSec === 12
    && a.bannerText === BUSY && a.kind === 'banner' && a.text === '继续' && a.sessionId === SID,
    '失败清单的标志、失败时间、日志原因原样交给继续决策（实际 ' + JSON.stringify(h.env.attempts.map((x) => [x.inPageHint, x.failedAt, x.loggedMsg, x.failedAgeSec])) + '）');
  assert(h.env.stuckCalls === 1 && b.dataset.zcodeproAc === 'pending' && !h.fns.busy(), '查了一次失败清单；扫描只打“处理中”标记，发没发成由继续决策自己标记（实际 ' + b.dataset.zcodeproAc + '）');
  // 继续决策发成功后会把横幅标成已处理：之后的扫描不再碰它
  b.dataset.zcodeproAc = '1';
  await h.fns.tick();
  assert(h.env.attempts.length === 1, '横幅标成已处理之后不再进继续决策');

  // 2) 失败清单没拿到（宿主没响应）：这次照常继续、不带标志，并且不缓存，下一轮再查
  h = mk({ stuckOk: false, results: ['sent'] });
  const b2 = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 1 && h.env.attempts[0].inPageHint === false && h.env.attempts[0].failedAt === '' && h.env.attempts[0].loggedMsg === '',
    '失败清单拿不到时照常继续、不带标志');
  // 继续决策发成功后会把横幅标成已处理；这里撤掉标记，模拟下一轮又遇到一张没处理完的横幅
  delete b2.dataset.zcodeproAc;
  await h.fns.tick();
  assert(h.env.attempts.length === 2 && h.env.stuckCalls === 2 && h.env.attempts.every((x) => x.inPageHint === false && x.failedAt === ''),
    '失败清单拿不到时不缓存，下一轮再查一次（实际 attempts=' + h.env.attempts.length + ' stuckCalls=' + h.env.stuckCalls + '）');

  // 3) 窗口内发送没发成（有回合在跑、用户在写草稿）：横幅不做标记，下一轮接着处理；
  // 失败清单不再查第二次，带过去的信息和上一轮一样
  h = mk({ failed: F, results: ['soft', 'soft', 'sent'] });
  const b3 = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(b3.dataset.zcodeproAc === undefined, '“没发成但不赖继续”的结果：横幅不做标记，后面的扫描接着处理');
  await h.fns.tick();
  await h.fns.tick();
  assert(h.env.stuckCalls === 1, '同一张横幅只向宿主查一次失败清单（实际 ' + h.env.stuckCalls + ' 次）');
  const last = h.env.attempts[h.env.attempts.length - 1];
  assert(h.env.attempts.length === 3 && last.inPageHint === true && last.failedAt === F.failedAt && last.loggedMsg === F.message && last.failedAgeSec === 12,
    '第三轮处理同一张横幅：窗口内标志、失败时间、日志原因、失败距今的时间都还在（实际 ' + JSON.stringify([last.inPageHint, last.failedAt, last.loggedMsg, last.failedAgeSec]) + '）');

  // 4) 跳过的几种结果：用户切走了、横幅不再是收尾、另一条路已经处理过、回合在跑
  for (const res of ['not-active', 'stale', 'rejected', 'turn-running']) {
    h = mk({ results: [res] });
    const b4 = h.env.addBanner(BUSY, 'providerBusiness.3009');
    await h.fns.tick();
    assert(b4.dataset.zcodeproAc === 'skip', '结果 ' + res + '：横幅标记为跳过（实际 ' + b4.dataset.zcodeproAc + '）');
  }
  // 发送没成功（输入框写不进去）：横幅的标记由继续决策写，扫描这里不动
  h = mk({ results: ['send-failed'] });
  const b5 = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(b5.dataset.zcodeproAc === 'pending', '结果 send-failed：扫描不另做标记（继续决策自己标成 fail）');

  // 5) 永久性错误码、日志里的永久性错误：跳过，不进继续决策
  h = mk({ failed: { ...F, message: 'Insufficient balance' }, results: ['sent'] });
  const b6 = h.env.addBanner(BUSY, 'providerBusiness.1005');
  await h.fns.tick();
  assert(b6.dataset.zcodeproAc === 'skip' && h.env.attempts.length === 0 && h.env.stuckCalls === 0, '横幅带永久性错误码：跳过，不查失败清单');
  h = mk({ failed: { ...F, message: 'Insufficient balance' }, results: ['sent'] });
  const b7 = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(b7.dataset.zcodeproAc === 'skip' && h.env.attempts.length === 0 && h.env.stuckCalls === 1, '日志里是永久性错误（余额不足）：跳过');

  // 6) 输入框里有草稿：不进继续决策，写一条跳过的记录
  h = mk({ failed: F, results: ['sent'] });
  h.env.composer = '写到一半';
  h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 0 && h.env.logs.some((l) => /skip: 输入框里有草稿/.test(l.result)), '输入框里有草稿：不打扰，记一条跳过（实际 attempts=' + h.env.attempts.length + ' logs=' + JSON.stringify(h.env.logs.map((l) => l.result)) + '）');
  // 这条记录标的是会话继续时会走的那条路：失败清单带着窗口内标志（Start Plan）的会话标“窗口内”
  const draftRec = h.env.logs.find((l) => /skip: 输入框里有草稿/.test(l.result));
  assert(draftRec && draftRec.path === 'in-page' && draftRec.kind === 'failure' && draftRec.sessionId === SID,
    'Start Plan 会话的草稿跳过记录标“窗口内”（实际 ' + JSON.stringify(draftRec) + '）');
  assert(h.env.stateCalls === 0, '失败清单已经带着窗口内标志：不用再问宿主状态（实际问了 ' + h.env.stateCalls + ' 次）');
  // 同一张横幅每 2 秒扫一次：草稿一直在，记录只写一条（记录只留最近 200 条，设置页分页显示）
  await h.fns.tick();
  await h.fns.tick();
  assert(h.env.attempts.length === 0 && h.env.logs.filter((l) => /skip: 输入框里有草稿/.test(l.result)).length === 1,
    '草稿一直在：同一张横幅扫描三轮只记一条（实际 ' + h.env.logs.filter((l) => /skip: 输入框里有草稿/.test(l.result)).length + ' 条）');
  // 用户把草稿清掉：下一轮照常进继续决策（记过一条不影响后面的发送）
  h.env.composer = '';
  await h.fns.tick();
  assert(h.env.attempts.length === 1, '草稿清掉之后：下一轮进继续决策（实际 attempts=' + h.env.attempts.length + '）');

  // 7) 只能在窗口里继续的会话，输入框里正好是上次没发出去的“继续”：和卡死看门狗、卡片两条路一样，
  // 进继续决策重试发送（不再当成草稿），也不记跳过
  h = mk({ failed: F, results: ['sent'] });
  h.env.composer = '继续';
  h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 1 && h.env.attempts[0].inPageHint === true,
    'Start Plan 会话的输入框里正好是“继续”：进继续决策，重试发送（实际 attempts=' + h.env.attempts.length + '）');
  assert(!h.env.logs.some((l) => /skip: 输入框里有草稿/.test(l.result)), '输入框里正好是“继续”：不记成草稿跳过');
  // 不是 Start Plan 的会话（失败清单里不带标志）：输入框里有“继续”也照旧不打扰——那可能是用户自己写好还没发的
  h = mk({ failed: { ...F, inPage: false }, results: ['sent'] });
  h.env.composer = '继续';
  h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 0 && h.env.logs.filter((l) => /skip: 输入框里有草稿/.test(l.result)).length === 1,
    '别的会话输入框里是“继续”：照旧不打扰，记一条跳过（实际 attempts=' + h.env.attempts.length + '）');
  const other = h.env.logs.find((l) => /skip: 输入框里有草稿/.test(l.result));
  assert(other && other.path === 'headless', '不是 Start Plan 的会话：草稿跳过记录标“无头”（实际 ' + JSON.stringify(other) + '）');
  assert(h.env.stateCalls === 1, '失败清单不带窗口内标志时：写记录前向宿主状态问一次（实际 ' + h.env.stateCalls + ' 次）');
  // Start Plan 会话，输入框里是别的内容（用户自己写的，哪怕带着“继续”两个字）：不打扰
  h = mk({ failed: F, results: ['sent'] });
  h.env.composer = '继续写，不过先把上一段展开说说';
  h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 0 && h.env.logs.some((l) => /skip: 输入框里有草稿/.test(l.result)), 'Start Plan 会话输入框里是别的内容：不打扰');
  // 失败清单拿不到时不知道是不是 Start Plan 会话：输入框里有“继续”也不发
  h = mk({ stuckOk: false, results: ['sent'] });
  h.env.composer = '继续';
  h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 0, '不知道会话是不是只能在窗口里继续时：输入框里有“继续”也不发');

  // 8) 不在失败清单里的会话（失败早于宿主读的日志范围，或宿主没响应），清单带不来窗口内标志。
  // 宿主状态里记着它是 Start Plan 会话时，草稿跳过记录照样标“窗口内”；一张横幅只向宿主状态问一次
  h = mk({ failed: null, results: ['sent'], stateInPage: [SID] });
  h.env.composer = '写到一半';
  h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  await h.fns.tick();
  await h.fns.tick();
  const old8 = h.env.logs.find((l) => /skip: 输入框里有草稿/.test(l.result));
  assert(h.env.attempts.length === 0 && old8 && old8.path === 'in-page',
    '不在失败清单里、宿主状态里记着是 Start Plan 会话：草稿跳过记录标“窗口内”（实际 ' + JSON.stringify(old8) + '）');
  assert(h.env.stateCalls === 1, '同一张横幅只向宿主状态问一次（实际 ' + h.env.stateCalls + ' 次）');
  // 两边都没有窗口内标志（不在失败清单里、也不在宿主状态的清单上；或宿主状态拿不到）：按无头记
  for (const opt of [{}, { stateOk: false }]) {
    h = mk({ failed: null, results: ['sent'], ...opt });
    h.env.composer = '写到一半';
    h.env.addBanner(BUSY, 'providerBusiness.3009');
    await h.fns.tick();
    const rec8 = h.env.logs.find((l) => /skip: 输入框里有草稿/.test(l.result));
    assert(h.env.attempts.length === 0 && rec8 && rec8.path === 'headless',
      '两边都没有窗口内标志（' + JSON.stringify(opt) + '）：草稿跳过记录标“无头”（实际 ' + JSON.stringify(rec8) + '）');
  }
});

// Start Plan 会话不做无头继续：无头进程解析不到 Start Plan，启动后一个回合都不跑就退出
//（2026-12-05 sess_819916f3 实测）。宿主明确拒绝并带上 inPage 标志，在 /ac-state 和
// /ac-stuck 里标出哪些会话只能在窗口里继续；注入层据此在会话窗口里发“继续”。
// 不往供应商配置里写东西，也不改会话的模型选择（上一次这么改，把会话的模型选择改坏了）
run('auto-continue Start Plan 会话：宿主拒绝无头继续，并标明只能在窗口里继续', () => {
  const src = readSrc('../src/host/helper.mjs');
  const mask = makeMask(src);
  assert(/async function readSessionModelSelection/.test(src), '有读取会话模型选择的实现');
  const start = src.indexOf("url.pathname === '/ac-continue'");
  const route = src.slice(start, src.indexOf("url.pathname === '/vision/providers'", start));
  assert(start > 0 && route.length > 0, '找到 /ac-continue 的处理代码');
  assert(/readSessionModelSelection\(sessionId\)/.test(route), '/ac-continue 里读了会话模型选择');
  assert(/isInPageOnlyProvider\(sel\.providerId\)/.test(route), '/ac-continue 按会话当前选的供应商判定是不是只能在窗口里继续');
  const iReject = route.indexOf("code: 'ac-provider-unsupported'");
  const iSpawn = route.indexOf('spawn(process.execPath');
  assert(iReject > 0 && iSpawn > iReject, 'Start Plan 的拒绝在启动无头进程之前');
  const iSel = route.indexOf('const sel = await readSessionModelSelection(sessionId)');
  const rejectBlock = route.slice(iSel, iSpawn);
  assert(iSel > 0 && /json\(res, 400, \{\s*ok: false,/.test(rejectBlock), '拒绝应答带 ok: false');
  assert(/inPage:\s*true/.test(rejectBlock), '拒绝应答带 inPage: true（注入层据此改在会话窗口里发）');
  const errLine = /error: '([^']+)'/.exec(rejectBlock);
  assert(Boolean(errLine) && /Start Plan/.test(errLine[1]) && /会话的窗口/.test(errLine[1]),
    '原因里说明是 Start Plan 会话、只能在它的会话窗口里发（实际 ' + (errLine ? errLine[1].slice(0, 40) : '没找到') + '）');
  assert(!/patch-start-plan-retry|sudo|补丁/.test(rejectBlock), '原因里不再让用户装补丁（不改 ZCode 本体）');
  assert(!/startPlanPatchScript|patch-start-plan-retry/.test(src), 'helper 里不再有补丁脚本相关的代码');
  // 供应商判定规则：account: 和 builtin: 两种前缀的 Start Plan 都算（旧版把会话改成了
  // builtin: 前缀，这种会话留在库里）；其它供应商不算
  const fnSrc = extractBinding(src, 'isInPageOnlyProvider', mask);
  assert(Boolean(fnSrc), '截取到 isInPageOnlyProvider');
  if (fnSrc) {
    const isInPageOnly = new Function('return ' + fnSrc)();
    for (const id of ['account:bigmodel-start-plan', 'builtin:bigmodel-start-plan', 'account:zai-start-plan']) {
      assert(isInPageOnly(id), id + ' 只能在窗口里继续');
    }
    for (const id of ['builtin:bigmodel', 'account:bigmodel', '95e62afc-0000-4000-8000-000000000001', 'new-provider-3', '', undefined, null]) {
      assert(!isInPageOnly(id), JSON.stringify(id) + ' 不属于只能在窗口里继续的');
    }
  }
  // /ac-stuck 给每个失败会话标上 inPage：会话第一次失败时状态文件里还没有它，
  // /ac-state 的清单里查不到，注入层要从这张清单拿到标志
  const iStuck = src.indexOf("url.pathname === '/ac-stuck'");
  const stuckRoute = src.slice(iStuck, start);
  assert(iStuck > 0 && iStuck < start && /readSessionModelSelection\(f\.sessionId\)/.test(stuckRoute)
    && /f\.inPage = Boolean\(sel && isInPageOnlyProvider\(sel\.providerId\)\)/.test(stuckRoute),
    '/ac-stuck 给每个失败会话标上 inPage（按会话当前选的供应商）');
  assert(/json\(res, 200, \{ ok: true, tasks: r\.tasks, failed: r\.failed, completed: r\.completed, started: r\.started \}\)/.test(stuckRoute),
    '/ac-stuck 把带标志的失败清单原样返回');
  // /ac-state 回两张清单：不限次数的、只能在窗口里继续的，都按会话当前选的供应商判定；
  // 另外带回用户点过“知道了”的失败（acked），重载后据此不再弹同一张卡
  assert(/json\(res, 200, \{ ok: true, sessions, stamps, unlimited: unlimitedSessions, inPage: inPageSessions, acked \}\)/.test(src),
    '/ac-state 的应答带 unlimited 和 inPage 两张清单，以及已确认的失败清单');
  assert(/\{ unlimited: unlimitedSessions, inPage: inPageSessions \} = await readProviderSessions\(Object\.keys\(sessions\)\)/.test(src),
    '两张清单由 readProviderSessions 按有状态记录的会话逐个判定');
  // 镜像供应商、临时改写会话供应商的代码全部移除；这条路由里不再写任何配置文件
  //（restoreProviders 是供应商备份的还原，和这里无关，按整词区分）
  assert(!/\b(?:builtinFallbackFor|patchSessionProvider|restoreProvider|MIRROR_PREFIX)\b|ac-mirror:/.test(src), '镜像供应商与临时改写会话供应商的代码已移除');
  assert(!/writeFileSync|copyFileSync|renameSync|\.prepare\(/.test(route), '/ac-continue 不写文件、不改会话库');
});

// 继续发出后 90 秒核对会话是不是真的跑起来了（真实 verifyContinue，等待换成立即返回）。
// 2026-12-04 的日志：无头继续发出后 3 秒就有 turn.started，回合跑了 7 分多钟才完成。
// 只看完成记录和失败时间，这种会被误判成“没跑起来”；没跑起来的判定现在会让卡片弹出、
// 自动重发停止，必须判准
run('auto-continue 继续生效核对', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const wait = extractBinding(src, 'VERIFY_WAIT_MS', mask);
  const fn = extractBinding(src, 'verifyContinue', mask);
  if (!wait || !fn) { assert(false, '截取 verifyContinue 失败'); return; }
  const SID = 'sess_v';
  const sentAt = Date.parse('2026-12-04T18:49:42.713Z');
  const failedAt = '2026-12-04T18:44:00.000Z';
  const mk = (stuck) => {
    const waited = [];
    const verify = new Function('sleep', 'rpc', wait + '\n' + fn + '\nreturn verifyContinue;')(
      async (ms) => { waited.push(ms); },
      async () => stuck,
    );
    return { verify, waited };
  };
  const base = {
    ok: true, tasks: [], completed: [], started: [],
    failed: [{ sessionId: SID, failedAt, message: '模型繁忙', stopped: false, ageSec: 342, quietSec: 300 }],
  };
  let h = mk(base);
  let v = await h.verify(SID, sentAt, failedAt);
  assert(h.waited.join() === '90000' && v === 'no-turn', '没有新回合、失败时间没变：发出 90 秒后判为没跑起来（实际 ' + v + '）');
  v = await mk(base).verify(SID, sentAt);
  assert(v === 'no-turn', '不传发出前的失败时间：只要还挂在失败清单里就判没跑起来（实际 ' + v + '）');
  v = await mk({ ...base, started: [{ sessionId: SID, startedAt: '2026-12-04T18:49:45.800Z' }] }).verify(SID, sentAt, failedAt);
  assert(v === 'started', '发出 3 秒后有 turn.started、回合还没结束：判为跑了回合（实际 ' + v + '）');
  v = await mk({ ...base, started: [{ sessionId: SID, startedAt: '2026-12-04T18:48:40.000Z' }] }).verify(SID, sentAt, failedAt);
  assert(v === 'no-turn', '发出前一分钟的 turn.started 不算这次继续的回合（实际 ' + v + '）');
  v = await mk({ ...base, started: [{ sessionId: 'sess_other', startedAt: '2026-12-04T18:49:45.800Z' }] }).verify(SID, sentAt, failedAt);
  assert(v === 'no-turn', '别的会话的 turn.started 不算（实际 ' + v + '）');
  v = await mk({ ...base, completed: [{ sessionId: SID, completedAt: '2026-12-04T18:57:10.000Z' }] }).verify(SID, sentAt, failedAt);
  assert(v === 'completed', '发出之后回合跑完：判为成功（实际 ' + v + '）');
  v = await mk({ ...base, failed: [{ ...base.failed[0], failedAt: '2026-12-04T18:49:50.000Z' }] }).verify(SID, sentAt, failedAt);
  assert(v === 'refailed', '失败时间变了：继续跑了回合、只是又失败，交给下一轮扫描（实际 ' + v + '）');
  v = await mk({ ...base, failed: [] }).verify(SID, sentAt, failedAt);
  assert(v === 'unknown', '会话不在失败清单里：判不出来，不补记失败（实际 ' + v + '）');
  // 旧版宿主没有 started 字段：退回只看完成记录和失败时间
  h = mk({ ...base, started: undefined });
  v = await h.verify(SID, sentAt, failedAt);
  assert(v === 'no-turn', '宿主没给 started 字段时照常按失败清单判（实际 ' + v + '）');
  v = await mk(null).verify(SID, sentAt, failedAt);
  assert(v === 'unknown', '宿主没响应：判不出来');
});

run('auto-continue 失败条目在回合恢复后消失', () => {
  const src = readSrc('../src/host/helper.mjs');
  // 源码级守护：turnFailed.delete 必须存在，且落在 turn.completed 分支里
  assert(/turnFailed\.delete\(sid\)/.test(src), 'turn.completed 时删除待救条目');
  const iCompleted = src.indexOf("evName === 'turn.completed'");
  const iDelete = src.indexOf('turnFailed.delete(sid)');
  const iFailed = src.indexOf('turnFailed.set(sid');
  assert(iCompleted > 0 && iDelete > iCompleted && iDelete > iFailed, '删除在 completed 分支内、且位于 failed 写入之后');
  // 等价逻辑模拟：失败后完成，就不该再留在待救里
  const tf = new Map();
  const onFailed = (sid) => tf.set(sid, { failedAt: 'x' });
  const onCompleted = (sid) => tf.delete(sid);
  onFailed('a'); onCompleted('a');
  assert(!tf.has('a'), '失败后正常完成的会话不再待救');
  onFailed('b');
  assert(tf.has('b'), '没完成的会话仍待救');
});

run('auto-continue 配置迁移与两边节奏表一致', async () => {
  const hostMod = await import('../src/host/auto-continue-config.mjs');
  const { migrateAutoContinueConfig, sanitizeAutoContinueConfig, AUTO_CONTINUE_RHYTHMS } = hostMod;
  // 两份节奏表必须一致（注入层一份、宿主一份，改一处忘了另一处会在这里失败）
  const injectSrc = acSrc;
  const m = injectSrc.match(/const RHYTHMS = \{([\s\S]*?)\n\};/);
  assert(!!m, '源码里有注入层节奏表');
  const injectStr = m[1].replace(/\/\/.*$/gm, '').replace(/(\w+):/g, '"$1":').replace(/'/g, '"');
  const injectTable = eval('({' + injectStr + '})');
  assert(JSON.stringify(injectTable) === JSON.stringify(AUTO_CONTINUE_RHYTHMS), '注入层与宿主节奏表一致');

  // 迁移：老配置 → 自定义档，行为不变
  const old = {
    enabled: true,
    maxRetries: 8,
    cooldownBaseSec: 10,
    continueDelaySec: 120,
    continueDelayFactor: 1.3,
    failedAfterMin: 3,
    permanentPatterns: ['billing', '自定义关键词'],
    transientPatterns: ['x'],
    stuckAfterMin: 45,
  };
  const r1 = migrateAutoContinueConfig(old);
  assert(r1.changed === true, '老配置被识别为需要迁移');
  assert(r1.cfg.rhythm === 'custom', '迁移成自定义档');
  assert(r1.cfg.custom.startSec === 120 && r1.cfg.custom.factor === 1.3, '迁移保留原来的 120 秒 / 1.3 倍');
  assert(r1.cfg.maxConsecutive === 5, '老 8 次不照搬，用新默认 5');
  assert(r1.cfg.stuckAfterMin === 45, '无关键保留');
  for (const k of ['maxRetries','cooldownBaseSec','continueDelaySec','continueDelayFactor','failedAfterMin','permanentPatterns','transientPatterns']) {
    assert(!(k in r1.cfg), '旧键已删：' + k);
  }
  // 老配置从没写过等待参数（只有 cooldownBaseSec 这种死键）：旧行为来自代码默认
  // 120 秒 ×1.3，迁移必须原样保留，不能静默变成标准档的 ×1.5
  const bare = migrateAutoContinueConfig({ enabled: true, maxRetries: 8, cooldownBaseSec: 10, permanentPatterns: ['billing'] });
  assert(bare.cfg.rhythm === 'custom', '只有死键的老配置也迁移成自定义档');
  assert(bare.cfg.custom.startSec === 120 && bare.cfg.custom.factor === 1.3, '没写过等待参数时按老默认 120 秒 ×1.3');
  // 显式写过等待参数时用写过的值
  const explicit = migrateAutoContinueConfig({ continueDelaySec: 90, continueDelayFactor: 2 });
  assert(explicit.cfg.custom.startSec === 90 && explicit.cfg.custom.factor === 2, '显式写过的等待参数原样保留');
  // 老上限很小（1-3）时取老值；老上限大于 3 用新默认
  assert(migrateAutoContinueConfig({ maxRetries: 2 }).cfg.maxConsecutive === 2, '老上限 2 时沿用 2');
  // 已经是新结构的配置不再迁移
  const fresh = { enabled: true, rhythm: 'safe', custom: { startSec: 60, factor: 2 }, maxConsecutive: 4 };
  const r2 = migrateAutoContinueConfig(fresh);
  assert(r2.changed === false && r2.cfg === fresh, '新结构不动');
  // 空/异常输入
  assert(migrateAutoContinueConfig(null).changed === false, 'null 不迁移');
  assert(migrateAutoContinueConfig({}).changed === false, '空对象不迁移');

  // 收窄：非法值回默认/被丢弃
  const s2 = sanitizeAutoContinueConfig({ rhythm: 'bogus', maxConsecutive: 999, custom: { startSec: -5, factor: 99 }, extraPermanentPatterns: ['a', 1, 'b'] });
  assert(!('rhythm' in s2), '非法节奏名被丢弃');
  assert(s2.maxConsecutive === 20, '次数上限收到 20');
  assert(s2.custom.startSec === 0 && s2.custom.factor === 10, '自定义数字收到边界');
  assert(JSON.stringify(s2.extraPermanentPatterns) === '["a","b"]', '追加关键词只留字符串');
  const s3 = sanitizeAutoContinueConfig({ rhythm: 'custom', continueDelaySec: 60 });
  assert(s3.rhythm === 'custom', '合法的 custom 保留');
  assert(!('continueDelaySec' in s3), '旧键不再进白名单');
  // 自动切换的两个开关：布尔值原样保留；不是布尔值的丢掉（注入层按默认值处理）
  const s4 = sanitizeAutoContinueConfig({ inPageAutoSwitch: false, inPageSwitchBack: true });
  assert(s4.inPageAutoSwitch === false && s4.inPageSwitchBack === true, '自动切换的两个开关：布尔值原样保留');
  const s5 = sanitizeAutoContinueConfig({ inPageAutoSwitch: 'no', inPageSwitchBack: 0 });
  assert(!('inPageAutoSwitch' in s5) && !('inPageSwitchBack' in s5), '自动切换的两个开关：不是布尔值的丢掉');
  // 等输入框稳定的最短时间（毫秒）：0 到 30 秒之间，不是数字用默认的 800；没写的键不补，由注入层取默认值
  const s6 = sanitizeAutoContinueConfig({ inPageSettleMs: 1500 });
  assert(s6.inPageSettleMs === 1500, '等输入框稳定的最短时间：1500 原样保留');
  const s7 = sanitizeAutoContinueConfig({ inPageSettleMs: 999999 });
  assert(s7.inPageSettleMs === 30000, '等输入框稳定的最短时间：最大 30 秒（实际 ' + s7.inPageSettleMs + '）');
  const s8 = sanitizeAutoContinueConfig({ inPageSettleMs: -5 });
  assert(s8.inPageSettleMs === 0, '等输入框稳定的最短时间：负数按 0（实际 ' + s8.inPageSettleMs + '）');
  const s9 = sanitizeAutoContinueConfig({ inPageSettleMs: 'abc' });
  assert(s9.inPageSettleMs === 800, '等输入框稳定的最短时间：不是数字用默认的 800（实际 ' + s9.inPageSettleMs + '）');
  const s10 = sanitizeAutoContinueConfig({});
  assert(!('inPageSettleMs' in s10), '没写等输入框稳定的时间：不补默认值');
  // null、空白是“没配置”：这个键不写，磁盘上已有的值由合并规则保留；不当成 0
  const s11 = sanitizeAutoContinueConfig({ inPageSettleMs: null });
  assert(!('inPageSettleMs' in s11), '等输入框稳定的时间写了 null：不当成 0，这个键不写');
  const s12 = sanitizeAutoContinueConfig({ inPageSettleMs: '   ' });
  assert(!('inPageSettleMs' in s12), '等输入框稳定的时间写了空白：不当成 0，这个键不写');
  const s13 = sanitizeAutoContinueConfig({ inPageSettleMs: '2500' });
  assert(s13.inPageSettleMs === 2500, '等输入框稳定的时间写成数字字符串“2500”：按 2500（实际 ' + s13.inPageSettleMs + '）');
  assert(/const DEFAULTS = \{[\s\S]*?inPageAutoSwitch: true,[\s\S]*?inPageSwitchBack: true,[\s\S]*?\n\};/.test(acSrc),
    '注入层的默认值：两个开关都开着（老配置里没有这两个键时按开处理）');
});

// 4. "运行结束记 unseen" 的规则：截取 session-switch.js 真实的 collectEndedUnseen
//（从 setInterval 抽出的具名函数）跑假输入；规则断言全走真实函数，
// 不再写规范实现对照、也不做源码子串匹配
run('unseen 运行结束规则', () => {
  if (!collectEndedSrc || !idOfSrc || !unseenLimitSrc) return;
  let collect = null;
  let LIMIT = null;
  try {
    const f = new Function(
      idOfSrc + '\n' + unseenLimitSrc + '\n' + collectEndedSrc
      + '\nreturn { collectEndedUnseen, UNSEEN_LIMIT };'
    )();
    collect = f.collectEndedUnseen;
    LIMIT = f.UNSEEN_LIMIT;
  } catch (err) {
    assert(false, '装配 collectEndedUnseen 失败: ' + (err && err.message));
    return;
  }
  const ids = (set) => [...set].map((k) => k.slice(k.lastIndexOf(':') + 1)).sort().join(',');
  const none = new Set();
  assert(collect(['/w:sess_1'], ['/w/:sess_1'], '', none).size === 0, '键形切换不算运行结束（按 id 判消失）');
  const s2 = collect(['/w:sess_1', '/w:sess_2'], ['/w:sess_2'], '/w:sess_2', none);
  assert(ids(s2) === 'sess_1', `真结束的记为未查看，当前会话不记（实际 ${ids(s2)}）`);
  assert(collect(['/w:sess_3'], [], '/w:sess_3', none).size === 0, '结束时正看着的会话不记为未查看');
  const s4 = collect(['/w:sess_4', '/w:sess_5'], [], null, none);
  assert(ids(s4) === 'sess_4,sess_5', `current 为 null（新建任务视图无选中行）不抛、结束的都记下（实际 ${ids(s4)}）`);
  assert(collect(null, ['/w:sess_6'], null, none).size === 0, '首轮采样（无上一轮集合）不记');
  assert(collect(['/w:sess_6'], ['/w:sess_6'], null, none).size === 0, '还在运行的不记');
  // 超上限留最后 UNSEEN_LIMIT 条（按集合插入序取尾部），且不动入参集合
  const many = new Set(Array.from({ length: LIMIT + 3 }, (_, i) => '/w:m' + i));
  const trimmed = collect([], [], null, many);
  assert(trimmed.size === LIMIT && [...trimmed][0] === '/w:m3',
    `超上限留最后 ${LIMIT} 条（实际 ${trimmed.size} 条，首条 ${[...trimmed][0]}）`);
  assert(many.size === LIMIT + 3, '入参集合不被改动');
  assert(collect([], [], null, new Set(['/w:a1', '/w:a2'])).size === 2, '没超上限不动');
});

// 5. idle-reclaim.js：dueForReclaim 的到点判定与空闲计时维护。回收前的后台命令
// 扫描已改为只扫这批到点的工作区（不再每 30 秒全量扫），到点集合算错就直接
// 决定回收成败——截取真实函数跑假输入把边界钉住
run('dueForReclaim 到点判定', () => {
  if (!dueSrc) return;
  let due = null;
  try {
    due = new Function(dueSrc + '\nreturn dueForReclaim;')();
  } catch (err) {
    assert(false, '装配 dueForReclaim 失败: ' + (err && err.message));
    return;
  }
  const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  // 没起表的起表、不入列；已到点的入列并扣表
  let idleSince = new Map();
  let out = due(['/w/a'], new Set(), idleSince, new Map(), 1000, 60_000, false);
  assert(out.length === 0 && idleSince.get('/w/a') === 1000, '首次见到的工作区起表不入列');
  out = due(['/w/a'], new Set(), idleSince, new Map(), 30_000, 60_000, false);
  assert(out.length === 0, '没到点不入列');
  out = due(['/w/a'], new Set(), idleSince, new Map(), 61_000, 60_000, false);
  assert(eq(out, ['/w/a']) && !idleSince.has('/w/a'), '到点入列并扣表（调用方决定回收或重计）');
  // busy 的清表不入列（清表后下轮重新累计）
  idleSince = new Map([['/w/b', 0]]);
  out = due(['/w/b'], new Set(['/w/b']), idleSince, new Map(), 999_999, 60_000, false);
  assert(out.length === 0 && !idleSince.has('/w/b'), '运行中的工作区清表不入列');
  // 冷却中的不动表不入列，冷却过后到点即重试
  idleSince = new Map([['/w/c', 0]]);
  out = due(['/w/c'], new Set(), idleSince, new Map([['/w/c', 100_000]]), 61_000, 60_000, false);
  assert(out.length === 0 && idleSince.has('/w/c'), '冷却中的不入列也不扣表');
  out = due(['/w/c'], new Set(), idleSince, new Map([['/w/c', 100_000]]), 200_000, 60_000, false);
  assert(eq(out, ['/w/c']) && !idleSince.has('/w/c'), '冷却过后到点即重试');
  // 启动扫：不等空闲时长全入列，busy/冷却中的除外；与常规到点重合只入列一次
  idleSince = new Map();
  out = due(['/w/a', '/w/b', '/w/c'], new Set(['/w/b']), idleSince,
    new Map([['/w/c', 999_999]]), 1000, 60_000, true);
  assert(eq(out, ['/w/a']), `启动扫只入列非 busy 非冷却的（实际 ${out.join(',')}）`);
  idleSince = new Map([['/w/a', 0]]);
  out = due(['/w/a'], new Set(), idleSince, new Map(), 1000, 60_000, true);
  assert(eq(out, ['/w/a']), '启动扫与常规到点重合只入列一次');
  out = due(['/w/a'], new Set(), new Map(), new Map(), 1000, 60_000, false);
  assert(out.length === 0, 'startupDue=false 不做全量入列');
});

// 6. ws-running.js：listActiveIdsCached 的缓存与去重——两种尾斜杠合并成一次
// 查询、TTL 内命中不重查、查询中同键共享同一个 Promise（subagent-icon 与
// 全局扫描共用这份缓存，TTL/去重算错就白改）
run('listActiveIdsCached 缓存与去重', async () => {
  if (!cachedIdsSrc || !ttlSrc || !cacheTimeoutSrc || !idsCacheSrc) return;
  let cached = null;
  let TTL = 0;
  try {
    const f = new Function('Date', 'findServices',
      ttlSrc + '\n' + cacheTimeoutSrc + '\n' + idsCacheSrc + '\n' + cachedIdsSrc
      + '\nreturn { listActiveIdsCached, ACTIVE_IDS_TTL_MS };');
    const calls = [];
    let now = 1000;
    const fakeTs = {
      listActiveTaskIds: async ({ workspacePath }) => {
        calls.push(workspacePath);
        return workspacePath.endsWith('/') ? ['b1'] : ['a1'];
      },
    };
    const r = f({ now: () => now }, () => ({ zcodeTaskService: fakeTs }));
    cached = r.listActiveIdsCached;
    TTL = r.ACTIVE_IDS_TTL_MS;
    // 一次调用查两种尾斜杠并合并
    const ids1 = await cached('/w/x');
    assert(calls.length === 2 && calls.includes('/w/x') && calls.includes('/w/x/'),
      `一次调用查两种尾斜杠（实际 ${calls.join(',')}）`);
    assert(ids1.join(',') === 'a1,b1', `两种尾斜杠结果合并（实际 ${ids1.join(',')}）`);
    // TTL 内命中缓存，不再发查询
    now += TTL - 1;
    const ids2 = await cached('/w/x');
    assert(calls.length === 2 && ids2.join(',') === 'a1,b1', 'TTL 内命中缓存不重查');
    // 过期重查
    now += 2;
    await cached('/w/x');
    assert(calls.length === 4, 'TTL 过期重查');
    // 尾斜杠归一：/w/x/ 与 /w/x 共用同一条缓存
    await cached('/w/x/');
    assert(calls.length === 4, '带尾斜杠的键与去尾斜杠键共用缓存');
    // 查询中同键共享同一个 Promise（同时并发两次只查一轮）
    now += TTL + 1;
    const p1 = cached('/w/y');
    const p2 = cached('/w/y');
    const [y1, y2] = await Promise.all([p1, p2]);
    assert(calls.filter((c) => c.startsWith('/w/y')).length === 2, '并发同键只查一轮两种尾斜杠');
    assert(y1 === y2, '并发同键共享同一结果');
    // 服务不可用返回 null
    const f2 = new Function('Date', 'findServices',
      ttlSrc + '\n' + cacheTimeoutSrc + '\n' + idsCacheSrc + '\n' + cachedIdsSrc
      + '\nreturn listActiveIdsCached;')({ now: () => now }, () => null);
    assert(await f2('/w/z') === null, '服务不可用（≤3.15.x）返回 null');
  } catch (err) {
    assert(false, '装配 listActiveIdsCached 失败: ' + (err && err.message));
  }
});

// 5. composer-edit-model.js decodeProviderId：只解析 custom: 前缀
run('decodeProviderId', () => {
  const src = readSrc('../src/inject/features/composer-edit-model.js');
  const fnSrc = extractBinding(src, 'decodeProviderId', makeMask(src));
  if (!fnSrc) { assert(false, '截取 decodeProviderId 失败'); return; }
  let decode = null;
  try {
    decode = new Function(fnSrc + '\nreturn decodeProviderId;')();
  } catch (err) {
    assert(false, '装配 decodeProviderId 失败: ' + (err && err.message));
    return;
  }
  assert(decode('custom:p%3A1:model') === 'p:1', 'custom 值解出 provider');
  assert(decode('custom:plain') === 'plain', '无模型名时整段是 provider');
  assert(decode('deepseek-v4') === null, '非 custom 值返回 null');
});

// 6. ui.js 右下角卡片避让输入框（repositionBrCards/keepCardClearOfComposer）：
// 放得下待右下角（bottom 16px）；压住输入框时抬到输入框上沿上方 8px；
// 拖宽后落回右下角；卡片从 DOM 移走后停止监视；窗口太矮时贴住窗口顶。
run('keepCardClearOfComposer', () => {
  const src = readSrc('../src/inject/ui.js');
  const mask = makeMask(src);
  const parts = [
    extractBinding(src, 'BR_LIFT_GAP', mask),
    extractBinding(src, 'brCards', mask),
    extractBinding(src, 'brWatch', mask),
    extractBinding(src, 'composerBox', mask),
    extractBinding(src, 'boxesOverlap', mask),
    extractBinding(src, 'repositionBrCards', mask),
    extractBinding(src, 'keepCardClearOfComposer', mask),
  ];
  if (!parts.every(Boolean)) { assert(false, '截取 ui.js 避让函数失败'); return; }
  // 假 window/document/定时器：卡片矩形按 style.bottom 推算（宽 300 高 120），
  // 输入框矩形直接给定；setInterval 记下回调以便手动驱动重算
  const win = {
    innerWidth: 1800, innerHeight: 1000,
    listeners: new Set(),
    addEventListener: (ev, fn) => win.listeners.add(fn),
    removeEventListener: (ev, fn) => win.listeners.delete(fn),
  };
  const inputRect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
  const doc = {
    querySelector: (sel) => (sel === '[data-composer-layout]'
      ? { getBoundingClientRect: () => ({ ...inputRect }) }
      : null),
  };
  let timerFn = null;
  let cleared = 0;
  const fns = new Function('document', 'window', 'setInterval', 'clearInterval',
    parts.join('\n') + '\nreturn { repositionBrCards, keepCardClearOfComposer, brCards, brWatch };')(
    doc, win, (fn) => { timerFn = fn; return 7; }, () => { cleared++; });
  const mkCard = () => ({
    isConnected: true,
    style: { bottom: '16px' },
    getBoundingClientRect() {
      const b = parseFloat(this.style.bottom) || 16;
      return {
        left: win.innerWidth - 16 - 300, right: win.innerWidth - 16,
        top: win.innerHeight - b - 120, bottom: win.innerHeight - b,
        width: 300, height: 120,
      };
    },
  });
  // 宽窗：输入框居中（右缘 1200），卡片角落盒子（左缘 1484）不压输入框
  Object.assign(inputRect, { left: 600, right: 1200, top: 800, bottom: 960, width: 600, height: 160 });
  const card = mkCard();
  fns.keepCardClearOfComposer(card);
  assert(card.style.bottom === '16px', '宽窗放得下待右下角');
  assert(typeof timerFn === 'function' && win.listeners.size === 1, '挂上定时重算与 resize 监听');
  // 拖窄：输入框全宽（右缘 784），卡片压住输入框 → 抬到上沿上方 8px
  win.innerWidth = 800;
  Object.assign(inputRect, { left: 16, right: 784, top: 800, bottom: 960, width: 768, height: 160 });
  fns.repositionBrCards();
  assert(card.style.bottom === '208px', '压住输入框时抬到上沿上方 8px');
  // 拖宽：落回右下角
  win.innerWidth = 1800;
  Object.assign(inputRect, { left: 600, right: 1200, top: 800, bottom: 960, width: 600, height: 160 });
  fns.repositionBrCards();
  assert(card.style.bottom === '16px', '拖宽后落回右下角');
  // 窗口太矮：抬高会顶出窗口时贴住窗口顶 8px
  win.innerWidth = 800;
  win.innerHeight = 250;
  Object.assign(inputRect, { left: 16, right: 784, top: 100, bottom: 200, width: 768, height: 100 });
  fns.repositionBrCards();
  assert(card.style.bottom === '122px', '窗口太矮时贴住窗口顶');
  win.innerHeight = 1000;
  // 输入框藏起来（盒子尺寸 0）按没有输入框处理
  Object.assign(inputRect, { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  fns.repositionBrCards();
  assert(card.style.bottom === '16px', '输入框隐藏时待右下角');
  // 卡片从 DOM 移走后：从监视集合删除、定时器与 resize 监听收掉
  card.isConnected = false;
  fns.repositionBrCards();
  assert(fns.brCards.size === 0, '移走的卡片不再监视');
  assert(fns.brWatch.timer === null && cleared === 1, '无卡片时收掉定时器');
  assert(win.listeners.size === 0, '无卡片时摘掉 resize 监听');
});

// 7. 角落卡片统一管理（ui.js showCornerCard）。同一位置同一时间只放一张：位置空着就
// 立刻弹，被占就排队，前面的关掉后按先后顺序弹出；卡片被界面重建带走后位置也算空。
// 每张卡片只能由自己的句柄关掉；动作按钮把句柄和被点的按钮交给调用方。
run('showCornerCard 弹出/排队/关闭', () => {
  const uiSrc = readSrc('../src/inject/ui.js');
  const uiMask = makeMask(uiSrc);
  const parts = [
    extractBinding(coreSrc, 'h', coreMask),
    extractBinding(uiSrc, 'cornerQueue', uiMask),
    extractBinding(uiSrc, 'cornerQueueWatch', uiMask),
    extractBinding(uiSrc, 'CORNER_POS', uiMask),
    extractBinding(uiSrc, 'cornerBusy', uiMask),
    extractBinding(uiSrc, 'showCornerCard', uiMask),
    extractBinding(uiSrc, 'mountCornerCard', uiMask),
    extractBinding(uiSrc, 'renderCornerDesc', uiMask),
    extractBinding(uiSrc, 'closeCard', uiMask),
    extractBinding(uiSrc, 'drainCornerQueue', uiMask),
  ];
  if (!parts.every(Boolean)) { assert(false, '截取 ui.js 卡片管理函数失败'); return; }
  // 假 document：body 是根；querySelector 按 data-zcodepro-corner 标记找；元素的
  // isConnected 按“还挂在 body 上”算；addEventListener 记下回调，用 fire('click') 触发。
  // setInterval 记下回调手动驱动；keepCardClearOfComposer 换成记录调用的桩
  const mkEnv = () => {
    const body = new FakeEl('body');
    const kept = [];
    const doc = {
      body,
      createElement: (tag) => {
        const e = new FakeEl(tag);
        e.listeners = {};
        e.addEventListener = (type, fn) => { (e.listeners[type] ||= []).push(fn); };
        e.fire = (type) => { for (const fn of e.listeners[type] || []) fn({}); };
        Object.defineProperty(e, 'isConnected', {
          get: () => { let p = e; while (p.parentElement) p = p.parentElement; return p === body; },
        });
        return e;
      },
      createTextNode: (s) => { const n = new FakeEl('#text'); n.textContent = s; return n; },
      querySelector: (sel) => body.querySelector(sel),
    };
    let timerFn = null;
    let cleared = 0;
    const fns = new Function('document', 'setInterval', 'clearInterval', 'keepCardClearOfComposer',
      parts.join('\n') + '\nreturn { showCornerCard, cornerQueue, cornerQueueWatch };')(
      doc, (fn) => { timerFn = fn; return 3; }, () => { cleared++; }, (el) => kept.push(el));
    return {
      fns, kept,
      get timer() { return timerFn; },
      get cleared() { return cleared; },
      // 页面上带位置标记的卡片
      shown: () => body.children.filter((c) => c.getAttribute('data-zcodepro-corner')),
      // 卡片上文字为 label 的按钮
      button: (card, label) => card.el.querySelectorAll('button').find((b) => b.textContent === label),
    };
  };
  // 空位：立刻弹出；图标、标题、说明、按钮、右上角的 × 都画出来；交给避让输入框的函数
  let env = mkEnv();
  const shownA = [];
  const a = env.fns.showCornerCard({
    title: 'A', desc: '说明A', kind: 'warning',
    actions: [{ label: '去', primary: true, onClick: () => {} }],
    onShow: (c) => shownA.push(c),
  });
  assert(a.isOpen && !a.queued && env.shown().length === 1, '空位时立刻弹出');
  assert(['！', 'A', '说明A', '去', '×'].every((s) => a.el.textContent.includes(s)), '画出图标、标题、说明、按钮和右上角的 ×');
  assert(shownA.length === 1 && shownA[0] === a, '立刻弹出时 onShow 调一次并收到句柄');
  assert(env.kept.length === 1 && env.kept[0] === a.el, '右下角的卡片交给避让输入框的函数处理');
  // 位置被占：第二张排队，页面上还是一张，挂上每秒一次的位置检查
  const b = env.fns.showCornerCard({ title: 'B' });
  assert(b.queued && !b.isOpen && env.shown().length === 1, '位置被占时第二张排队');
  assert(typeof env.timer === 'function', '有卡片排队时挂上定时检查');
  // 关掉第一张：第二张立刻弹出；队列空了，定时检查收掉
  a.close();
  assert(!a.isOpen && b.isOpen && !b.queued && env.shown().length === 1, '前面的关掉后，排队的那张立刻弹出');
  assert(env.cleared === 1 && env.fns.cornerQueueWatch.timer === null, '队列空了收掉定时检查');
  // 右上角的 × 关掉自己这张
  env.button(b, '×').fire('click');
  assert(!b.isOpen && env.shown().length === 0, '点 × 关掉自己这张');
  // 动作按钮把句柄和被点的按钮交给调用方；setDesc 改说明、卡片不自动关；
  // closable:false 不画 ×；kind 写表外的值不画图标
  let got = null;
  const c = env.fns.showCornerCard({
    title: 'C', closable: false, kind: 'plain',
    actions: [{
      label: '继续', primary: true,
      onClick: (card, btn) => { got = { card, btn }; btn.disabled = true; card.setDesc('启动失败'); },
    }],
  });
  assert(c.el.children[0].children.length === 1 && c.el.children[0].textContent === 'C', '不画 × 和图标时标题行只有标题');
  env.button(c, '继续').fire('click');
  assert(got && got.card === c && got.btn === env.button(c, '继续') && got.btn.disabled === true, 'onClick 收到句柄和被点的按钮');
  assert(c.descEl.textContent === '启动失败' && c.isOpen, 'setDesc 改说明文字，卡片不自动关');
  c.setDesc('');
  assert(c.descEl.style.display === 'none', '说明清空时隐藏说明元素');
  c.close();
  // onClose：画出来过又被关掉时调一次；重复 close 不再调；排队中被取消的卡片没显示过，不调
  let closedNotified = 0;
  const d = env.fns.showCornerCard({ title: 'D', onClose: () => { closedNotified += 1; } });
  d.close();
  d.close();
  assert(closedNotified === 1, 'onClose 在卡片关掉时调一次（重复 close 不再调，实际 ' + closedNotified + '）');
  // descRich：加粗的段画成 <strong>，其余是纯文本；拼起来就是整句
  const rich = env.fns.showCornerCard({
    title: 'R',
    descRich: [{ text: '任务“', bold: false }, { text: 'print 1', bold: true }, { text: '”失败：', bold: false }, { text: 'boom', bold: true }],
  });
  const strongs = rich.descEl.children.filter((c) => c.tagName === 'STRONG');
  assert(strongs.length === 2 && strongs.map((c) => c.textContent).join('|') === 'print 1|boom', 'descRich 里标了 bold 的段画成 strong');
  assert(rich.descEl.textContent === '任务“print 1”失败：boom' && rich.descEl.style.display === '', 'descRich 拼出完整说明并显示');
  // setDesc 改回纯文本时 descRich 让位，否则分段内容会盖过新文字
  rich.setDesc('改成纯文本');
  assert(rich.descEl.textContent === '改成纯文本' && rich.descEl.children.filter((c) => c.tagName === 'STRONG').length === 0,
    'setDesc 改纯文本时清掉分段加粗');
  rich.close();
  const occupied = env.fns.showCornerCard({ title: '占位3' });
  let queuedNotified = 0;
  const qc = env.fns.showCornerCard({ title: 'QC', onClose: () => { queuedNotified += 1; } });
  qc.close();
  assert(queuedNotified === 0, '排队中被取消的卡片没显示过，不调 onClose');
  occupied.close();
  // 排队：先来先弹；同 key 排队期间再调，换成新的那张、位置不变；排队中 setDesc
  // 等弹出时生效；排队中的卡片 close 只是取消排队
  const first = env.fns.showCornerCard({ title: '占位' });
  const q1 = env.fns.showCornerCard({ title: 'Q1', key: 'k1' });
  const q2 = env.fns.showCornerCard({ title: 'Q2' });
  const q1b = env.fns.showCornerCard({ title: 'Q1新', key: 'k1' });
  assert(!q1.queued && !q1.isOpen, '同 key 再调后，旧的那张不再排队');
  assert(env.fns.cornerQueue.length === 2 && env.fns.cornerQueue[0] === q1b && env.fns.cornerQueue[1] === q2,
    '同 key 替换排队的那张，先后顺序不变');
  q2.setDesc('排队时改的说明');
  first.close();
  assert(q1b.isOpen && !q2.isOpen && q2.queued && q1b.el.textContent.includes('Q1新'), '先来先弹：排在最前的先弹出');
  q1b.close();
  assert(q2.isOpen && q2.descEl.textContent === '排队时改的说明', '下一张弹出，排队时改的说明生效');
  assert(env.fns.cornerQueueWatch.timer === null, '队列空了收掉定时检查');
  q2.close();
  const occ = env.fns.showCornerCard({ title: '占位' });
  const qx = env.fns.showCornerCard({ title: 'X' });
  qx.close();
  assert(!qx.queued && env.fns.cornerQueue.length === 0 && env.shown().length === 1 && occ.isOpen,
    '排队中的卡片 close 只是取消排队，不影响显示中的那张');
  assert(env.fns.cornerQueueWatch.timer === null, '取消排队后队列空了，收掉定时检查');
  occ.close();
  // 显示中的卡片被界面重建带走（没人调 close）：下一次定时检查发现位置空了，队首弹出
  const gone = env.fns.showCornerCard({ title: '被带走' });
  const qy = env.fns.showCornerCard({ title: 'Y' });
  gone.el.remove();
  assert(!gone.isOpen && qy.queued && env.shown().length === 0, '卡片被带走后句柄报未显示，排队的不受影响');
  env.timer();
  assert(qy.isOpen && env.shown().length === 1, '定时检查发现位置空了，队首弹出');
  assert(env.fns.cornerQueueWatch.timer === null, '队列空了收掉定时检查');
  // onShow：排队期间不调，真正弹出后才调一次
  const shownOcc = [];
  const occ2 = env.fns.showCornerCard({ title: '占位2', onShow: (c2) => shownOcc.push(c2) });
  assert(occ2.queued && shownOcc.length === 0, '排队期间不调 onShow');
  qy.close();
  assert(occ2.isOpen && shownOcc.length === 1 && shownOcc[0] === occ2, '弹出后才调 onShow');
  occ2.close();
  // 位置写错按右下角处理：标记和样式都按 br，占位判断才对得上；其他位置不交避让函数
  const bad = env.fns.showCornerCard({ title: 'P', position: 'nope' });
  assert(bad.isOpen && bad.el.getAttribute('data-zcodepro-corner') === 'br'
    && String(bad.el.getAttribute('style')).includes('right:16px;bottom:16px;'), '位置写错按右下角处理');
  const bad2 = env.fns.showCornerCard({ title: 'P2', position: 'nope' });
  assert(bad2.queued, '位置写错的卡片也按右下角算占位，不会叠上去');
  bad2.close();
  bad.close();
  const keptBefore = env.kept.length;
  const tl = env.fns.showCornerCard({ title: 'TL', position: 'tl' });
  assert(tl.el.getAttribute('data-zcodepro-corner') === 'tl' && env.kept.length === keptBefore,
    '非右下角的卡片不交避让输入框的函数');
});

// 8. 卡死卡改用 showCornerCard（auto-continue.js showNextStuckCard）：这里只拼标题、
// 说明和三个按钮；句柄显示中或排队中时不重复弹，句柄失效（被界面重建带走）才再弹。
// 按钮行为：跳转后卡片留着；继续启动失败时恢复按钮、改说明；启动成功或点“知道了”才关
run('showNextStuckCard 改用 showCornerCard', async () => {
  const acSrc2 = readSrc('../src/inject/features/auto-continue.js');
  const acMask2 = makeMask(acSrc2);
  const dequeueSrc = extractBinding(acSrc2, 'dequeueStuck', acMask2);
  const closeSrc = extractBinding(acSrc2, 'closeStuckCard', acMask2);
  const kindSrc = extractBinding(acSrc2, 'kindLabel', acMask2);
  const descSrc = extractBinding(acSrc2, 'stuckDesc', acMask2);
  const splitSrc = extractBinding(acSrc2, 'splitOnPlaceholders', acMask2);
  const showSrc = extractBinding(acSrc2, 'showNextStuckCard', acMask2);
  if (![dequeueSrc, closeSrc, kindSrc, descSrc, splitSrc, showSrc].every(Boolean)) { assert(false, '截取卡死卡相关函数失败'); return; }
  const L = {
    acCardKindSubagent: '子代理', acCardKindTurn: '主轮', acCardKindTerminal: '终端',
    acCardKindSep: '/', acCardMore: '（还有{n}）', acCardFailedTitle: '自动继续失败',
    acCardFailedDesc: '任务名：{title}\n失败原因：{msg}',
    acCardStuckDesc: '任务{title}：{parts}。点知道了即可。', acCardPartSep: '；',
    acCardTurnStalled: '主轮停了{mins}分钟', acCardSubagentSilent: '子代理{count}个没动静{mins}分钟',
    acCardTerminalSilent: '终端{count}个没回报{mins}分钟', acCardJump: '跳转任务', acCardContinue: '继续',
    acCardDismiss: '知道了', acCardContinueStartFailed: '继续失败：', acCardHeadlessFailed: '无头继续失败',
  };
  // 假 showCornerCard：记下收到的内容，返回可手动置为“显示中/排队中”的假句柄
  const mkEnv = () => {
    const calls = [];
    const mkHandle = (spec) => ({
      spec, queued: false, open: false, closed: 0, descs: [],
      get isOpen() { return this.open; },
      close() { this.closed += 1; this.queued = false; this.open = false; },
      setDesc(text) { this.descs.push(text); },
    });
    // setTimeout 不真跑：记下安排的回调，用例里手动执行（× 关掉卡片后“关自己、弹下一张”靠它）
    const env = { calls, jumps: [], rescue: async () => true, rpcRes: { ok: true }, timers: [] };
    const acked = [];
    env.fns = new Function(
      't', 'taskTitle', 'showCornerCard', 'switchToTask', 'getConfig', 'rpc', 'continueTextFor', 'errText',
      'rescueStuck', 'setTimeout', 'pruneStuckQueue', 'DEFAULTS', 'logEntry', 'refreshRow', 'acked',
      ['let stuckCard = null;', 'let stuckCardTask = null;', 'let stuckQueue = [];',
        // 这组用例不测窗口内继续：卡片上“继续”的窗口内分支给个占位（8b 里测真实的）
        'async function continueInPageFromCard() { return "not-under-test"; }',
        // 点“知道了”写宿主状态：这组只关心卡片行为，记下来即可
        'function markAcked(sessionId, failedAt) { acked.push(sessionId + ":" + failedAt); }',
        dequeueSrc, closeSrc, kindSrc, descSrc, splitSrc, showSrc,
        'return { showNextStuckCard, setQueue: (q) => { stuckQueue = q; }, getQueue: () => stuckQueue, getCard: () => stuckCard };',
      ].join('\n'),
    )(
      () => L, () => '任务T',
      (spec) => { const hd = mkHandle(spec); calls.push(hd); return hd; },
      (sid) => env.jumps.push(sid),
      async () => ({}), (...a) => (typeof env.rpcRes === 'function' ? env.rpcRes(...a) : env.rpcRes), () => '继续', (r) => (r && r.error) || '',
      (task) => env.rescue(task), (fn) => { env.timers.push(fn); }, () => {}, { stuckAfterMin: 10 },
      () => {}, () => {}, acked,
    );
    return env;
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  // 执行目前已安排的回调（只执行这一批，回调里新安排的留到下次）
  const runTimers = async (e) => { e.timers.splice(0).forEach((fn) => fn()); await flush(); };
  const TASK = { kinds: ['terminal'], tasks: [{ taskId: 't1' }], ageSec: 600, sessionId: 's1', taskIds: ['t1'] };
  // 队列空：不弹
  let env = mkEnv();
  env.fns.showNextStuckCard();
  assert(env.calls.length === 0, '队列空时不弹卡片');
  // 给 showCornerCard 的内容：固定 key、画 ×（要能用右上角关掉）、不画图标、标题带队列里还有几张、三个按钮
  env.fns.setQueue([{ ...TASK }, { ...TASK, sessionId: 's2' }]);
  env.fns.showNextStuckCard();
  const spec = env.calls[0] && env.calls[0].spec;
  assert(env.calls.length === 1 && spec && spec.key === 'stuck' && spec.closable === true && spec.kind === 'plain',
    '卡死卡的内容交给 showCornerCard：固定 key，画 ×，不画图标');
  assert(spec.title === '终端（还有1）' && spec.desc === '任务任务T：终端1个没回报10分钟。点知道了即可。', '标题和说明按任务拼出来');
  assert(spec.actions.length === 3 && spec.actions.map((x) => x.label).join(',') === '跳转任务,继续,知道了' && spec.actions[1].primary === true,
    '三个按钮，继续是主按钮');
  // 句柄显示中或排队中：不重复弹
  const handle = env.fns.getCard();
  handle.open = true;
  env.fns.showNextStuckCard();
  handle.open = false;
  handle.queued = true;
  env.fns.showNextStuckCard();
  assert(env.calls.length === 1, '句柄显示中或排队中时不重复弹');
  // 句柄失效（界面重建把卡片带走了）：再弹一张
  handle.queued = false;
  env.fns.showNextStuckCard();
  assert(env.calls.length === 2, '句柄失效后重新弹');
  // 跳转任务：切到任务所在会话，卡片留着
  const h2 = env.fns.getCard();
  const spec2 = env.calls[1].spec;
  spec2.actions[0].onClick();
  assert(env.jumps[0] === 's1' && h2.closed === 0, '跳转任务后卡片留着');
  // 继续：救援启动失败时恢复按钮、改说明，卡片不关。宿主没给原因时用通用提示
  env.rescue = async () => ({ ok: false });
  const btn = { disabled: false };
  spec2.actions[1].onClick(h2, btn);
  await flush();
  assert(btn.disabled === false && h2.descs[0] === L.acCardHeadlessFailed && h2.closed === 0, '继续启动失败：恢复按钮、改说明，卡片不关');
  // 宿主给了原因（比如这个会话用的是 Start Plan）：原样显示在说明里
  env.rescue = async () => ({ ok: false, reason: '这个会话用的是 Start Plan，继续进程里没有它的登录信息' });
  spec2.actions[1].onClick(h2, btn);
  await flush();
  assert(btn.disabled === false && h2.descs[1] === '这个会话用的是 Start Plan，继续进程里没有它的登录信息' && h2.closed === 0,
    '宿主给了原因：说明里原样显示宿主的原因');
  // 继续：救援启动成功，任务出队、卡片关掉
  env.rescue = async () => ({ ok: true });
  spec2.actions[1].onClick(h2, btn);
  await flush();
  assert(h2.closed === 1 && env.fns.getCard() === null, '继续启动成功后关卡片');
  // 知道了：任务出队、卡片关掉
  env = mkEnv();
  env.fns.setQueue([{ ...TASK }]);
  env.fns.showNextStuckCard();
  const h3 = env.fns.getCard();
  env.calls[0].spec.actions[2].onClick();
  assert(h3.closed === 1 && env.fns.getCard() === null, '点知道了后关卡片');
  // 回合失败的会话：继续走无头继续；启动失败时把报错写进说明
  env.fns.setQueue([{ ...TASK, failedMsg: 'boom', failedAt: 1 }]);
  env.fns.showNextStuckCard();
  const spec4 = env.calls[1].spec;
  assert(spec4.title === '自动继续失败' && spec4.desc === '任务名：任务T\n失败原因：boom', '失败卡的标题和说明（两行：任务名 / 失败原因）');
  // 任务名和错误原文加粗：分段里标 bold 的就是这两段，其余是普通文本
  assert(spec4.descRich.map((p2) => (p2.bold ? p2.text : null)).filter(Boolean).join('|') === '任务T|boom',
    '任务名和错误原文各自加粗（实际 ' + JSON.stringify(spec4.descRich) + '）');
  assert(spec4.descRich.map((p2) => p2.text).join('') === spec4.desc, '分段拼起来正好是说明全文');
  env.rpcRes = { ok: false, error: 'E1' };
  const h4 = env.fns.getCard();
  const btn4 = { disabled: false };
  spec4.actions[1].onClick(h4, btn4);
  await flush();
  assert(btn4.disabled === false && h4.descs[0] === '继续失败：E1' && h4.closed === 0, '无头继续失败：恢复按钮、说明里带报错');
  env.rpcRes = { ok: true };
  spec4.actions[1].onClick(h4, btn4);
  await flush();
  assert(h4.closed === 1, '无头继续启动成功后关卡片');
  // 错误原文长（[1308][已达到 5 小时的使用上限…][202612071807052c7d1e48f0b54241] 这种）：
  // 整段显示，不截半路、也不加省略号；任务名和错误原文各是一段加粗
  env = mkEnv();
  const LONG_MSG = '[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-07 20:12:54 重置。][202612071807052c7d1e48f0b54241]';
  env.fns.setQueue([{ ...TASK, failedMsg: LONG_MSG, failedAt: 3 }]);
  env.fns.showNextStuckCard();
  const spec6 = env.calls[0].spec;
  assert(spec6.desc.includes(LONG_MSG), '超长错误原文整段显示（实际 ' + String(spec6.desc).slice(0, 80) + '…）');
  assert(!/…$|\.\.\.$/.test(spec6.desc), '没有额外补省略号');
  assert(spec6.descRich.filter((p2) => p2.bold).map((p2) => p2.text).join('|') === '任务T|' + LONG_MSG,
    '任务名和超长错误原文各自加粗');
  // 永久性错误（用量上限、认证失败…）：卡片上只有跳转和知道了，不给“继续”——
  // 点它照样会起一个回合，额度没恢复前必然再失败一次，只在界面上多出新的失败卡
  env = mkEnv();
  env.fns.setQueue([{ ...TASK, failedMsg: 'usage limit', failedAt: 2, permanent: true }]);
  env.fns.showNextStuckCard();
  const spec5 = env.calls[0].spec;
  assert(spec5.actions.map((x) => x.label).join(',') === '跳转任务,知道了',
    '永久性错误的卡片没有“继续”按钮（实际: ' + spec5.actions.map((x) => x.label).join('/') + '）');
  // 右上角的 × 关掉后要出队，否则下一轮扫描把同一条失败重新弹出来
  const h5 = env.fns.getCard();
  spec5.onClose();
  assert(env.fns.getQueue().length === 0, '卡片关闭时把队列条目去掉（× 关掉后不再重复弹）');
  assert(h5.closed === 0, 'onClose 只是清队列，关卡片本身仍由界面做');

  // 右上角 × 关掉后接着弹下一张（以前要等下一轮扫描，最多 60 秒）。界面是先把卡片从
  // 页面上拿掉、再调 onClose，这里按同样的顺序：句柄先置为没在显示，再调 onClose
  env = mkEnv();
  env.fns.setQueue([{ ...TASK }, { ...TASK, sessionId: 's2' }]);
  env.fns.showNextStuckCard();
  const hx = env.fns.getCard();
  hx.open = true;
  env.calls[0].spec.onClose(hx);
  hx.open = false;
  assert(env.fns.getQueue().length === 1 && env.fns.getQueue()[0].sessionId === 's2', '× 关掉：这一张出队，下一张留在队列里');
  assert(env.timers.length === 1, `× 关掉后安排了“关掉自己这一张”（实际安排 ${env.timers.length} 个）`);
  await runTimers(env);
  assert(hx.closed === 1 && env.fns.getCard() === null, `回调关的是自己这一张（close 调用 ${hx.closed} 次）`);
  assert(env.timers.length === 1, '接着安排了稍后弹下一张');
  await runTimers(env);
  assert(env.calls.length === 2 && env.fns.getCard() === env.calls[1], '下一张弹出来了（实际弹出 ' + env.calls.length + ' 张）');
  // 队列里只有这一张：× 关掉后没有下一张可弹
  env = mkEnv();
  env.fns.setQueue([{ ...TASK }]);
  env.fns.showNextStuckCard();
  const hl = env.fns.getCard();
  hl.open = true;
  env.calls[0].spec.onClose(hl);
  hl.open = false;
  await runTimers(env);
  assert(hl.closed === 1 && env.timers.length === 0 && env.fns.getCard() === null, '× 关掉最后一张：只关掉它，不安排弹下一张');

  // 点了“继续”还在等宿主回话，这时用 × 关掉卡片、下一张已经弹出来：宿主回话后不把
  // 新弹出的那张关掉，它的条目也还在队列里
  env = mkEnv();
  let answer;
  env.rpcRes = (path) => (path === '/ac-continue' ? new Promise((r) => { answer = r; }) : { ok: true });
  env.fns.setQueue([{ ...TASK, failedMsg: 'boom', failedAt: 1 }, { ...TASK, sessionId: 's2' }]);
  env.fns.showNextStuckCard();
  const hg = env.fns.getCard();
  hg.open = true;
  const gBtn = { disabled: false };
  env.calls[0].spec.actions[1].onClick(hg, gBtn); // 点“继续”，宿主还没回话
  await flush();
  assert(typeof answer === 'function', '点“继续”后确实在等宿主回话');
  env.calls[0].spec.onClose(hg); // 用户点了 ×
  hg.open = false;
  await runTimers(env); // 关掉自己这一张，安排弹下一张
  await runTimers(env); // 下一张弹出来
  const gNext = env.fns.getCard();
  assert(env.calls.length === 2 && gNext === env.calls[1] && gNext !== hg, '× 之后下一张弹出来了（实际弹出 ' + env.calls.length + ' 张）');
  answer({ ok: true }); // 宿主这时才回话：继续已启动
  await flush();
  await flush();
  assert(gNext.closed === 0 && env.fns.getCard() === gNext, `宿主回话后没有关掉新弹出的那张（close 调用 ${gNext.closed} 次）`);
  assert(env.fns.getQueue().length === 1 && env.fns.getQueue()[0].sessionId === 's2', '下一张的条目还在队列里');
  assert(env.timers.length === 0, '宿主回话后没有再安排“弹下一张”（下一张已经在显示）');
});

// 8b. 宿主拒绝继续 / 继续没跑回合的卡片（cardForRejected + 真实 showNextStuckCard、
// pruneStuckQueue）：失败原因 + 宿主给的原因和办法全文显示；这种卡片不跟失败条目走，
// 会话在卡片弹出之后跑完新回合才撤。只能在窗口里继续的会话（Start Plan）的卡片上，
// “继续”切到那个会话、在它的输入框里发
run('宿主拒绝继续的卡片：原因全文显示，会话跑完新回合才撤', async () => {
  const acSrc2 = readSrc('../src/inject/features/auto-continue.js');
  const acMask2 = makeMask(acSrc2);
  const dequeueSrc = extractBinding(acSrc2, 'dequeueStuck', acMask2);
  const closeSrc = extractBinding(acSrc2, 'closeStuckCard', acMask2);
  const kindSrc = extractBinding(acSrc2, 'kindLabel', acMask2);
  const descSrc = extractBinding(acSrc2, 'stuckDesc', acMask2);
  const splitSrc = extractBinding(acSrc2, 'splitOnPlaceholders', acMask2);
  const showSrc = extractBinding(acSrc2, 'showNextStuckCard', acMask2);
  const rejectSrc = extractBinding(acSrc2, 'cardForRejected', acMask2);
  const pruneSrc = extractBinding(acSrc2, 'pruneStuckQueue', acMask2);
  const fetchSrc = extractBinding(acSrc2, 'fetchState', acMask2);
  const logSrc = extractBinding(acSrc2, 'logEntry', acMask2);
  const sels = ['STOP_SEL', 'INPUT_SEL', 'SEND_SEL'].map((n) => extractBinding(acSrc2, n, acMask2));
  // switchToTask 在这个测试里是替身（参数），switchAndWait 用真的
  const inPageFns = ['inPageCardFor', 'sendInPage', 'fillComposer', 'clickSend', 'switchAndWait', 'continueInPageFromCard'].map((n) => extractBinding(acSrc2, n, acMask2));
  if (![dequeueSrc, closeSrc, kindSrc, descSrc, splitSrc, showSrc, rejectSrc, pruneSrc, fetchSrc, logSrc, ...sels, ...inPageFns].every(Boolean)) { assert(false, '截取卡片相关函数失败'); return; }
  const L = {
    acCardFailedTitle: '自动继续失败',
    acCardFailedDesc: '任务名：{title}\n失败原因：{msg}',
    acCardPartSep: '；', acCardJump: '跳转任务', acCardContinue: '继续',
    acCardDismiss: '知道了', acCardContinueStartFailed: '继续失败：',
    acInPageReason: 'IN-PAGE-REASON', acInPageSwitchFailed: 'IN-PAGE-SWITCH-FAILED',
    acInPageDraft: 'IN-PAGE-DRAFT', acInPageSendFailed: 'IN-PAGE-SEND-FAILED',
  };
  const calls = [];
  const jumps = [];
  const logs = [];
  let rpcRes = { ok: false, error: 'E1' };
  const mkHandle = (spec) => ({
    spec, queued: false, open: false, closed: 0, descs: [],
    get isOpen() { return this.open; },
    close() { this.closed += 1; this.queued = false; this.open = false; },
    setDesc(text) { this.descs.push(text); },
  });
  // 窗口内发送用的假页面和假宿主状态：写入、点击都记下来，点击不会真的发消息
  // sendDisabled：发送按钮一直不可点；stop：会话里有回合在跑（停止按钮在）；
  // onSettle：等输入框稳定的那段时间里发生的事（比如用户切到了别的会话）
  const page = { text: '', clicks: 0, commands: [], switchedTo: null, switchFails: false, sendDisabled: false, stop: false, onSettle: null };
  const input = { focus() {}, get textContent() { return page.text; }, dispatchEvent() {} };
  const send = { get disabled() { return page.sendDisabled; }, click() { page.clicks += 1; page.text = ''; } };
  const document = {
    querySelector(sel) {
      if (sel.includes('v4-stop')) return page.stop ? { click() {} } : null;
      if (sel.includes('v4-composer-input')) return input;
      if (sel.includes('v4-composer-send')) return send;
      return null;
    },
    createRange() { return { selectNodeContents() {} }; },
    execCommand(cmd, ui, text) {
      page.commands.push(cmd);
      if (cmd === 'delete') page.text = '';
      if (cmd === 'insertText') page.text += text;
      return true;
    },
  };
  const st = { sessions: {}, stamps: [], unlimited: [], inPage: [] };
  const fns = new Function(
    't', 'taskTitle', 'showCornerCard', 'switchToTask', 'getConfig', 'rpc', 'continueTextFor', 'errText', 'refreshRow', 'setTimeout',
    'activeSessionId', 'document', 'getSelection', 'InputEvent', 'onSettle',
    ['let stuckCard = null;', 'let stuckCardTask = null;', 'let stuckQueue = [];', 'let inPageLock = false;',
      'const rejectedSessions = new Set();', 'const inPageAway = new Set();',
      'async function sleep() {}', // 等界面切过去、等按钮启用：测试里不等
      // 读写输入框之前等它稳定：这里只计数并交给 onSettle，函数本身单独测
      'let settleWaits = 0; async function waitComposerSettled() { settleWaits += 1; await onSettle(); }',
      ...sels, fetchSrc, logSrc,
      dequeueSrc, closeSrc, kindSrc, descSrc, splitSrc, rejectSrc, pruneSrc, ...inPageFns, showSrc,
      'return { cardForRejected, pruneStuckQueue, showNextStuckCard, queue: () => stuckQueue, rejected: () => [...rejectedSessions], away: () => [...inPageAway], waits: () => settleWaits, drop: dequeueStuck };',
    ].join('\n'),
  )(
    () => L, () => '任务T',
    (spec) => { const hd = mkHandle(spec); calls.push(hd); return hd; },
    // 切会话：记下切到了谁；switchFails 模拟侧栏虚拟列表没渲染出那一行
    (sid) => { jumps.push(sid); if (page.switchFails) return false; page.switchedTo = sid; return true; },
    async () => ({}),
    // rpc：/ac-state 回假状态并记下继续计数，/ac-log 记记录；其它路径回 rpcRes（/ac-continue 的应答）
    async (path, opt) => {
      if (path === '/ac-state') {
        if (opt && opt.method === 'POST' && opt.body.op === 'record-send') {
          const cur = st.sessions[opt.body.sessionId] || { failures: 0, truncations: 0 };
          if (opt.body.kind === 'truncation') cur.truncations += 1; else cur.failures += 1;
          cur.sentFor = opt.body.failedAt || cur.sentFor || '';
          st.sessions[opt.body.sessionId] = cur;
        }
        return { ok: true, ...st };
      }
      if (path === '/ac-log') { logs.push(opt.body.entry); return { ok: true }; }
      return rpcRes;
    },
    () => '继续', (r) => (r && r.error) || '', () => {},
    // closeStuckCard 关卡后 500 毫秒会重新拉一次清单再弹下一张：测试里不跑这段
    () => {},
    // 当前打开的会话：切过去之后就是切到的那个
    () => page.switchedTo || 'sess_now', document,
    () => ({ removeAllRanges() {}, addRange() {} }),
    class { constructor(type, init) { this.type = type; Object.assign(this, init || {}); } },
    async () => { if (page.onSettle) await page.onSettle(); },
  );
  // 等点“继续”之后的那串异步（读配置、切会话、写入、点发送）跑完
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const SID = 'sess_rej';
  const RAW = '模型繁忙，请稍后重试。后面是供应商返回的一大段报错原文，卡片上放不下，要截到 60 个字';
  const REASON = '这个会话用的是 Start Plan，另起的继续进程里没有它的登录信息，只能在这个会话的窗口里发送“继续”。';
  // 宿主的说明没有这么长：另接一句，核对超过 60 个字的说明不被截断
  const LONG = REASON + '如果输入框里写不进去，点“跳转任务”到会话里手动继续。';
  const F = { sessionId: SID, failedAt: '2026-12-05T07:07:06.000Z', message: RAW, ageSec: 600 };
  fns.cardForRejected(SID, F, LONG);
  assert(fns.rejected().includes(SID), '会话记为“本页内不再自动重发”');
  assert(fns.queue().length === 1 && fns.queue()[0].sticky === true && fns.queue()[0].taskId === 'rejected:' + SID, '卡片进队列，标为不跟失败条目走');
  fns.showNextStuckCard();
  const h = calls[0];
  const spec = h && h.spec;
  assert(calls.length === 1 && spec.title === '自动继续失败' && spec.actions.length === 3, '卡片标题是“自动继续失败”，带跳转任务 / 继续 / 知道了三个按钮');
  assert(spec.desc === `任务名：任务T\n失败原因：${RAW}；${LONG}`, '说明 = 两行（任务名 / 失败原因 + 宿主给的原因和办法，全文显示）');
  assert(LONG.length > 60 && spec.desc.includes(LONG), '宿主的说明超过 60 字也完整显示');
  // 跳转任务：卡片留着
  spec.actions[0].onClick();
  assert(jumps[0] === SID && h.closed === 0, '点“跳转任务”切到会话，卡片留着');
  // 点“继续”：宿主还是拒绝 → 恢复按钮，说明里带宿主的原因，卡片不关
  rpcRes = { ok: false, code: 'ac-provider-unsupported', error: '自动继续用不了：Start Plan' };
  const btn = { disabled: false };
  spec.actions[1].onClick(h, btn);
  await settle();
  assert(btn.disabled === false && h.descs[0] === '继续失败：自动继续用不了：Start Plan' && h.closed === 0,
    '点“继续”仍被宿主拒绝：恢复按钮、说明里带原因，卡片不关');
  // 撤卡的时机：不看失败清单，只看会话有没有在卡片弹出之后跑完新回合
  const empty = { ok: true, tasks: [], failed: [], started: [] };
  let removed = fns.pruneStuckQueue({ ...empty, failed: [] }, 600);
  assert(fns.queue().length === 1 && removed === false, '失败条目消失后卡片仍在（等用户处理）');
  removed = fns.pruneStuckQueue({ ...empty, completed: [{ sessionId: SID, completedAt: new Date(Date.now() - 1000).toISOString() }] }, 600);
  assert(fns.queue().length === 1 && removed === false, '卡片弹出之前的完成记录不撤卡');
  removed = fns.pruneStuckQueue({ ...empty, completed: [{ sessionId: SID, completedAt: new Date(Date.now() + 1000).toISOString() }] }, 600);
  assert(fns.queue().length === 0 && removed === true, '会话在卡片弹出之后跑完新回合：卡片撤掉，并告诉调用方“正在显示的那张没了”');
  // 点“知道了”：卡片出队关掉（会话仍在“不再自动重发”名单里，卡片上的继续可以手动再试）
  h.close();
  fns.cardForRejected(SID, F, REASON);
  fns.showNextStuckCard();
  const h2 = calls[1];
  assert(calls.length === 2 && h2.spec.title === '自动继续失败', '上一张关掉后，重新入队的卡片能再弹出来');
  h2.spec.actions[2].onClick();
  assert(h2.closed === 1 && fns.queue().length === 0, '点“知道了”后卡片出队关掉');

  // 只能在窗口里继续的会话（Start Plan）的卡片：点“继续”切到那个会话、在它的输入框里发，
  // 记一次继续；卡片出队关掉，“不再自动重发”解除
  const SP = 'sess_sp';
  const FSP = { sessionId: SP, failedAt: '2026-12-05T07:07:46.382Z', message: RAW, ageSec: 600 };
  // 这个会话的自动继续记录：点了卡片上的“继续”却没发成时，界面上只换一行说明，只能靠记录排查
  const spLogs = () => logs.filter((l) => l.sessionId === SP && l.path === 'in-page').map((l) => l.result);
  page.switchedTo = null;
  let n = calls.length;
  fns.cardForRejected(SP, FSP, L.acInPageReason, true);
  fns.showNextStuckCard();
  const hs = calls[n];
  assert(calls.length === n + 1 && hs.spec.desc === `任务名：任务T\n失败原因：${RAW}；IN-PAGE-REASON`, '窗口内继续的卡片：说明 = 两行（任务名 / 失败原因 + 只能在窗口里继续的原因）');
  hs.spec.actions[1].onClick(hs, { disabled: false });
  await settle();
  assert(page.switchedTo === SP && page.commands.join(',') === 'delete,insertText' && page.clicks === 1 && page.text === '',
    '点“继续”：切到会话，输入框清空后写入“继续”并点发送（实际 switchedTo=' + page.switchedTo + ' commands=' + page.commands.join(',') + ' clicks=' + page.clicks + '）');
  assert(fns.waits() === 1, '切过去之后、读写输入框之前，先等输入框换成新会话的内容（等了 ' + fns.waits() + ' 次）');
  assert(logs.some((l) => l.path === 'in-page' && l.result === 'sent (卡片按钮)'), '记录写明窗口内发送');
  assert(st.sessions[SP] && st.sessions[SP].failures === 1 && st.sessions[SP].sentFor === FSP.failedAt, '记一次继续，带这次失败的时间（横幅和卡死两条路不会再发一遍）');
  assert(hs.closed === 1 && fns.queue().length === 0 && !fns.rejected().includes(SP), '卡片出队关掉，“不再自动重发”解除');
  // 切不过去（侧栏是虚拟列表，那一行没渲染出来）：卡片留着，说明里写原因，没有发送
  // 下一次失败（失败时间变了）的卡片
  const FSP2 = { ...FSP, failedAt: '2026-12-05T08:30:00.000Z' };
  page.switchFails = true; page.switchedTo = null;
  n = calls.length;
  fns.cardForRejected(SP, FSP2, L.acInPageReason, true);
  fns.showNextStuckCard();
  const hs2 = calls[n];
  hs2.spec.actions[1].onClick(hs2, { disabled: false });
  await settle();
  assert(hs2.descs[0] === 'IN-PAGE-SWITCH-FAILED' && hs2.closed === 0 && page.clicks === 1 && fns.queue().length === 1, '切不到会话：卡片留着并说明原因，没有发送');
  assert(fns.waits() === 1, '切不过去时没有去等输入框（等待次数仍是 ' + fns.waits() + '）');
  assert(spLogs().includes('card: 点了卡片上的“继续”，3 秒内没有切到这个会话，没有发送'), '切不到会话：自动继续记录里写明是点了卡片上的“继续”没切过去（实际 ' + JSON.stringify(spLogs()) + '）');
  // 切过去了，但输入框里有用户的草稿：不发送，草稿原样留着，卡片说明原因
  page.switchFails = false; page.text = '我写到一半的话';
  hs2.spec.actions[1].onClick(hs2, { disabled: false });
  await settle();
  assert(page.switchedTo === SP && hs2.descs[1] === 'IN-PAGE-DRAFT' && hs2.closed === 0 && page.clicks === 1 && page.text === '我写到一半的话',
    '输入框里有草稿：不发送，草稿原样留着，卡片说明原因');
  assert(spLogs().includes('card: 点了卡片上的“继续”，输入框里有没发出去的内容，没有替他发送'), '输入框里有草稿：自动继续记录里写明没有替他发送（实际 ' + JSON.stringify(spLogs()) + '）');
  // 切过去之前横幅那条路已经把这次失败后继续出去了：不再发第二遍，卡片照常撤掉
  page.text = '';
  st.sessions[SP] = { failures: 2, truncations: 0, sentFor: FSP2.failedAt };
  hs2.spec.actions[1].onClick(hs2, { disabled: false });
  await settle();
  assert(page.clicks === 1 && hs2.closed === 1 && fns.queue().length === 0 && !fns.rejected().includes(SP), '这次失败已经继续过：不再发第二遍，卡片撤掉、限制解除');

  // 发送按钮一直不可点（等满 6 秒还是灰的）：写入的“继续”留在输入框里，卡片留着并说明原因，
  // 自动继续记录里写明原因
  page.text = ''; page.sendDisabled = true; page.stop = false;
  n = calls.length;
  fns.cardForRejected(SP, { ...FSP, failedAt: '2026-12-05T09:00:00.000Z' }, L.acInPageReason, true);
  fns.showNextStuckCard();
  const hs3 = calls[n];
  hs3.spec.actions[1].onClick(hs3, { disabled: false });
  await settle();
  assert(hs3.descs[0] === 'IN-PAGE-SEND-FAILED' && hs3.closed === 0 && page.clicks === 1 && page.text === '继续',
    '发送按钮一直不可点：卡片留着并说明原因，输入框里的“继续”留着（实际 descs=' + JSON.stringify(hs3.descs) + ' text=' + page.text + '）');
  assert(spLogs().includes('error: 点了卡片上的“继续”，窗口内发送没成功（send-failed）'), '发送按钮一直不可点：自动继续记录里写明没发成的原因（实际 ' + JSON.stringify(spLogs()) + '）');
  fns.drop(fns.queue()[0]); // 这张卡片用户还没处理：下一种情况从空队列开始，先把它拿掉

  // 切过去之后这个会话已经有回合在跑：不用再发，卡片照常关掉，自动继续记录里写明没有再发
  page.sendDisabled = false; page.text = ''; page.stop = true;
  n = calls.length;
  fns.cardForRejected(SP, { ...FSP, failedAt: '2026-12-05T09:30:00.000Z' }, L.acInPageReason, true);
  fns.showNextStuckCard();
  const hs4 = calls[n];
  hs4.spec.actions[1].onClick(hs4, { disabled: false });
  await settle();
  assert(hs4.descs.length === 0 && hs4.closed === 1 && page.clicks === 1 && page.text === '' && fns.queue().length === 0, '会话里已经有回合在跑：不再发，卡片关掉');
  assert(spLogs().includes('skip: 点了卡片上的“继续”，这个会话已经有回合在跑，没有再发'), '会话里已经有回合在跑：自动继续记录里写明没有再发（实际 ' + JSON.stringify(spLogs()) + '）');

  // 等输入框稳定的那段时间里用户切到了别的会话：发送之前发现不是目标会话，不发送，
  // 卡片留着并说明原因，自动继续记录里写明
  page.stop = false; page.onSettle = () => { page.switchedTo = 'sess_other'; };
  n = calls.length;
  fns.cardForRejected(SP, { ...FSP, failedAt: '2026-12-05T10:00:00.000Z' }, L.acInPageReason, true);
  fns.showNextStuckCard();
  const hs5 = calls[n];
  hs5.spec.actions[1].onClick(hs5, { disabled: false });
  await settle();
  page.onSettle = null;
  assert(hs5.descs[0] === 'IN-PAGE-SWITCH-FAILED' && hs5.closed === 0 && page.clicks === 1 && page.text === '', '发送之前切到了别的会话：不发送，卡片留着并说明原因');
  assert(spLogs().includes('card: 点了卡片上的“继续”，发送之前切到了别的会话，没有发送'), '发送之前切到了别的会话：自动继续记录里写明（实际 ' + JSON.stringify(spLogs()) + '）');
  // 每种没发成各记一条，成功的和跳过的都算上共 6 条（最早已发送的那条 + 上面五种）
  assert(spLogs().length === 6, '点了“继续”每次只记一条（实际 ' + spLogs().length + ' 条：' + JSON.stringify(spLogs()) + '）');
});


// 8b-2. 窗口内发送（sendInPage）读写输入框之前，先等输入框稳定（waitComposerSettled）。
// 2026-12-06 实测：切会话时输入框不一定和侧栏选中项同一批更新，上一个会话的输入框里有内容时
// 晚 16 到 64 毫秒才换过来，也有同一批就换的；选中项一变就去读写，读到的是上一个会话留下的
// 内容。规则：至少等 800 毫秒（配置 inPageSettleMs 可改），之后输入框连续 300 毫秒没有变动才算换完；
// 一直有变动时最多等 3 秒（最短等待比 3 秒还长时放到“最短等待 + 300 毫秒”）。
// 时间由测试推进（Date.now、sleep 换成假的）
run('切会话后等输入框稳定：至少 800 毫秒（可配置），变动后要再安静 300 毫秒，最多 3 秒', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const inputSel = extractBinding(src, 'INPUT_SEL', mask);
  const fnSrc = extractBinding(src, 'waitComposerSettled', mask);
  const settleParts = {};
  for (const name of ['DEFAULTS', 'SETTLE_MS_MAX', 'settleMsOf']) settleParts[name] = extractBinding(src, name, mask);
  if (!inputSel || !fnSrc || Object.values(settleParts).some((p) => !p)) { assert(false, '截取 waitComposerSettled 失败'); return; }
  const SEL_INPUT = /'([^']+)'/.exec(inputSel)[1]; // 选择器本身（inputSel 是它的声明）
  // mutationsAt：进入函数之后第几毫秒输入框里发生变动；settleMs：配置文件里写的 inPageSettleMs（不传 = 没有这个键）
  const wait = async ({ hasInput = true, mutationsAt = [], settleMs, cfg } = {}) => {
    const start = 5000000;
    const clock = { now: start };
    const observers = [];
    const input = {};
    let observed = null;
    let disconnected = 0;
    const fn = new Function(
      'document', 'Date', 'MutationObserver', 'sleep', 'getConfig',
      [inputSel, settleParts.DEFAULTS, settleParts.SETTLE_MS_MAX, settleParts.settleMsOf, fnSrc, 'return waitComposerSettled;'].join('\n'),
    )(
      { querySelector: (sel) => (sel === SEL_INPUT && hasInput ? input : null) },
      { now: () => clock.now },
      class {
        constructor(cb) { this.cb = cb; observers.push(this); }
        observe(target, init) { observed = { target, init }; }
        disconnect() { disconnected += 1; }
      },
      async (ms) => {
        const target = clock.now + ms;
        for (const at of [...mutationsAt].filter((o) => start + o > clock.now && start + o <= target).sort((a, b) => a - b)) {
          clock.now = start + at;
          if (observers[0]) observers[0].cb();
        }
        clock.now = target;
      },
      // cfg：宿主返回的整份配置（连 null “没响应”也能模拟）；不传时按 settleMs 拼
      async () => (cfg !== undefined ? cfg : (settleMs === undefined ? {} : { inPageSettleMs: settleMs })),
    );
    await fn();
    return { elapsed: clock.now - start, observed, observers: observers.length, disconnected, input };
  };
  let r = await wait();
  assert(r.elapsed === 800 && r.observers === 1 && r.disconnected === 1, '输入框一直没有变动：等满 800 毫秒就返回，监听已断开（实际 ' + r.elapsed + ' 毫秒）');
  assert(Boolean(r.observed) && r.observed.target === r.input && r.observed.init.subtree === true && r.observed.init.childList === true && r.observed.init.characterData === true,
    '监听的是输入框内部的文字和子节点变动');
  r = await wait({ mutationsAt: [64] });
  assert(r.elapsed === 800, '切换后 64 毫秒才有一次变动（实测的间隔）：仍是最少 800 毫秒（实际 ' + r.elapsed + '）');
  r = await wait({ mutationsAt: [700] });
  assert(r.elapsed === 1000, '700 毫秒处还在变：等它之后再安静满 300 毫秒（实际 ' + r.elapsed + '）');
  r = await wait({ mutationsAt: Array.from({ length: 40 }, (_, i) => i * 100 + 50) });
  assert(r.elapsed === 3000 && r.disconnected === 1, '输入框一直在变：最多等 3 秒，监听照样断开（实际 ' + r.elapsed + ' 毫秒）');
  r = await wait({ hasInput: false });
  assert(r.elapsed === 0 && r.observers === 0, '页面上找不到输入框：立刻返回，不装监听');
  // 最短等待时间可以配置（auto-continue.json 的 inPageSettleMs，毫秒）：机器慢时改大
  r = await wait({ settleMs: 1500 });
  assert(r.elapsed === 1500, '配置成 1500：输入框没变动时等满 1500 毫秒（实际 ' + r.elapsed + '）');
  r = await wait({ settleMs: 1500, mutationsAt: [1400] });
  assert(r.elapsed === 1700, '配置成 1500、1400 毫秒处还在变：等它之后再安静满 300 毫秒（实际 ' + r.elapsed + '）');
  r = await wait({ settleMs: 5000, mutationsAt: [4900] });
  assert(r.elapsed === 5200 && r.disconnected === 1, '配置成 5000（比平时的上限 3 秒长）：上限放到 5300 毫秒，等够且安静后返回（实际 ' + r.elapsed + '）');
  r = await wait({ settleMs: 0 });
  assert(r.elapsed === 300, '配置成 0：只等输入框安静满 300 毫秒（实际 ' + r.elapsed + '）');
  // 手改配置文件时宿主原样返回这个值，注入层自己收窄：不是数字用默认的 800，负数按 0，带小数的取整
  r = await wait({ settleMs: 'abc' });
  assert(r.elapsed === 800, '配置成了文字：用默认的 800 毫秒（实际 ' + r.elapsed + '）');
  r = await wait({ settleMs: -5 });
  assert(r.elapsed === 300, '配置成负数：按 0 算（实际 ' + r.elapsed + '）');
  r = await wait({ settleMs: '1500' });
  assert(r.elapsed === 1500, '配置成数字字符串“1500”：按 1500 算（实际 ' + r.elapsed + '）');
  r = await wait({ settleMs: 1200.6 });
  assert(r.elapsed === 1250, '配置成带小数的 1200.6：四舍五入成 1201，再按 50 毫秒一格等到 1250（实际 ' + r.elapsed + '）');
  // 没配置不等于配成 0：宿主没响应、写了 null、写了空白，都按默认的 800 等
  r = await wait({ cfg: null });
  assert(r.elapsed === 800, '配置没读到（宿主没响应）：按默认的 800 毫秒等，不是不等（实际 ' + r.elapsed + '）');
  r = await wait({ cfg: { inPageSettleMs: null } });
  assert(r.elapsed === 800, '配置里写了 null：按默认的 800 毫秒等（实际 ' + r.elapsed + '）');
  r = await wait({ cfg: { inPageSettleMs: '' } });
  assert(r.elapsed === 800, '配置里写了空字符串：按默认的 800 毫秒等（实际 ' + r.elapsed + '）');
  r = await wait({ cfg: { inPageSettleMs: false } });
  assert(r.elapsed === 800, '配置里写了 false：按默认的 800 毫秒等（实际 ' + r.elapsed + '）');
});


// 8c. stuckTick（每 60 秒一轮）处理失败会话（界面外的会话只能靠它），几种去向：
// 宿主带错误码拒绝（会话用的是 Start Plan 等）→ 弹卡片，本页内不再自动重发；
// 继续发出但会话没跑回合 → 补记一次失败、弹卡片，不再自动重发；
// 宿主没响应 → 普通卡片，过重发窗口还会再试。会话跑完新回合后解除“不再自动重发”。
// 只能在窗口里继续的会话（Start Plan）：会话正开着就在它的输入框里发——“繁忙”一直继续，
// 其它失败照常计次数；不在窗口里时，设置里开了自动切换就切过去发、发完切回原来的会话，
// 没开就弹卡片，用户切过去之后接着发。
// 时间由测试推进（Date.now 换成固定值），核对函数换成按参数返回的替身
run('stuckTick：宿主拒绝 / 没跑回合 / 没响应 / 窗口内继续', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  for (const n of ['RHYTHMS', 'HOURLY_LIMIT', 'RESEND_AFTER_MS', 'DEFAULTS', 'rhythmOf', 'delayFor', 'BUSY_RE', 'isBusy', 'compile', 'isPermanent', 'isCancelled', 'PERMANENT_STATUS', 'isPermanentStatus',
    'STOP_SEL', 'INPUT_SEL', 'SEND_SEL', 'TYPING_QUIET_MS', 'fetchState', 'dequeueStuck', 'inPageCardFor', 'dropInPageCard', 'sendInPage', 'settleInPage', 'fillComposer', 'clickSend',
    'taskRowRendered', 'switchToTask', 'switchAndWait', 'continueInPageBySwitch',
    'permanentShown', 'permanentNotedAt', 'notePermanentHandled', 'isPermanentHandled',
    'ackedFailures', 'loadAckedFailures', 'ackKey', 'markAcked',
    'cardForRejected', 'pruneStuckQueue', 'stuckTick']) {
    parts[n] = extractBinding(src, n, mask);
  }
  const missing = Object.keys(parts).filter((k) => !parts[k]);
  if (missing.length) { assert(false, '截取 stuckTick 相关函数失败: ' + missing.join(',')); return; }
  const selOf = (name) => /'([^']+)'/.exec(parts[name])[1];
  const SEL = { stop: selOf('STOP_SEL'), input: selOf('INPUT_SEL'), send: selOf('SEND_SEL') };

  // startSec：起步等待秒数；sendDisabled：发送按钮一直不可点；verify：继续发出后核对的结果；
  // continueRes：/ac-continue 的应答；autoSwitch / switchBack：设置里的“自动切过去发送”“发完切回”
  const mkEnv = ({ continueRes = { ok: true, started: true }, verify = 'started', startSec = 0, maxConsecutive = 3, sendDisabled = false, autoSwitch = true, switchBack = true } = {}) => {
    const env = {
      now: Date.parse('2026-12-05T10:00:00.000Z'),
      sends: [], logs: [], states: [], shown: 0, closed: 0, stamps: [], acked: [],
      sessions: {}, unlimited: [], inPage: [],
      scan: { ok: true, tasks: [], failed: [], completed: [], started: [] },
      continueRes,
      // 假页面的状态：clicks 是点发送时输入框里的文字，commands 是往输入框写入用到的命令
      clicks: [], commands: [], composer: '', stop: false, active: 'sess_now',
      // 假侧栏：rows 是渲染出来的会话行，rowClicks 是按先后点过的行；switchStuck 为真时点了行也不切换
      rows: [], rowClicks: [], switchStuck: false,
      // 按会话留着的草稿（没发出去的内容跟着各自的会话走）
      drafts: {},
      autoSwitch, switchBack,
    };
    // 假页面（窗口内继续用）：输入框、发送按钮、停止按钮。写入和点击都记下来，点击不会真的发消息
    const input = { focus() {}, get textContent() { return Object.prototype.hasOwnProperty.call(env.drafts, env.active) ? env.drafts[env.active] : env.composer; }, dispatchEvent() {} };
    const send = { get disabled() { return sendDisabled; }, click() { env.clicks.push(input.textContent); env.composer = ''; } };
    const rowRe = /^\[data-testid="task-item-([^"]+)"\]$/;
    const document = {
      querySelector(sel) {
        if (sel === SEL.stop) return env.stop ? { click() {} } : null;
        if (sel === SEL.input) return input;
        if (sel === SEL.send) return send;
        const row = rowRe.exec(sel);
        // 虚拟列表只渲染出一部分行：没渲染出来的会话找不到它的行
        if (row && env.rows.includes(row[1])) {
          const sid = row[1];
          return { click() { env.rowClicks.push(sid); if (!env.switchStuck) env.active = sid; } };
        }
        return null;
      },
      createRange() { return { selectNodeContents() {} }; },
      execCommand(cmd, ui, text) {
        env.commands.push(cmd);
        if (cmd === 'delete') env.composer = '';
        if (cmd === 'insertText') env.composer += text;
        return true;
      },
    };
    const hooks = { shown: () => { env.shown += 1; }, closed: () => { env.closed += 1; } };
    // Date.now 换成测试推进的固定时间；Date.parse、new Date() 照常可用
    const fakeDate = new Proxy(Date, {
      get: (target, prop) => (prop === 'now' ? () => env.now : Reflect.get(target, prop)),
      construct: (target, args) => new target(...args),
    });
    const fns = new Function(
      'Date', 'rpc', 'logEntry', 'refreshRow', 'verifyContinue', 'continueTextFor', 'errText', 't', 'hooks',
      'document', 'getSelection', 'InputEvent', 'activeSessionId', 'env',
      ['const stuckShown = new Set();', 'const failedShownAt = new Map();', 'const lastReset = new Map();',
        'let stuckQueue = [];', 'let stuckCard = null;', 'let stuckCardTask = null;', 'let rescueUntil = 0;', 'let inflight = false;', 'let inPageLock = false;',
        'const rejectedSessions = new Set();', 'const inPageAway = new Set();', 'const typingNoted = new Set();', 'let lastKeyAt = 0;',
        'async function sleep() {}', // 等写入提交、等按钮启用、等界面切过去：测试里不等
        'async function waitComposerSettled() {}', // 读写输入框之前等它换成当前会话的内容：单独测，这里不等
        parts.RHYTHMS, parts.HOURLY_LIMIT, parts.RESEND_AFTER_MS, parts.DEFAULTS, parts.rhythmOf, parts.delayFor,
        parts.BUSY_RE, parts.isBusy, parts.isCancelled, parts.compile, parts.isPermanent, parts.PERMANENT_STATUS, parts.isPermanentStatus,
        parts.permanentShown, parts.permanentNotedAt, parts.notePermanentHandled, parts.isPermanentHandled,
        parts.ackedFailures, 'let ackedLoaded = false;', parts.loadAckedFailures, parts.ackKey, parts.markAcked,
        parts.STOP_SEL, parts.INPUT_SEL, parts.SEND_SEL, parts.TYPING_QUIET_MS,
        parts.taskRowRendered, parts.switchToTask, parts.switchAndWait,
        parts.fetchState, parts.dequeueStuck, parts.inPageCardFor, parts.dropInPageCard,
        parts.sendInPage, parts.settleInPage, parts.fillComposer, parts.clickSend, parts.continueInPageBySwitch,
        parts.cardForRejected, parts.pruneStuckQueue, parts.stuckTick,
        // 配置：起步等待按参数（不拖慢测试）、连续失败次数上限按参数、永久性错误关键词用代码里的默认表；
        // 两个自动切换的开关每次取 env 上的现值（测试中途改设置）
        'async function getConfig() { return { enabled: true, rhythm: "custom", custom: { startSec: ' + startSec + ', factor: 2 }, maxConsecutive: ' + maxConsecutive + ', stuckAfterMin: 30, continueText: "继续", permanentPatterns: DEFAULTS.permanentPatterns, inPageAutoSwitch: env.autoSwitch, inPageSwitchBack: env.switchBack }; }',
        // showNextStuckCard / closeStuckCard 依赖整套卡片界面：按真实行为维护“正在显示的卡片
        // 对应队列里的哪一条”（撤卡时要认条目），显示和关闭各记一次；关掉后隔 500 毫秒再弹
        // 下一张的那段不在测试里跑
        'function closeStuckCard() { if (stuckCard) { stuckCard.close(); stuckCard = null; stuckCardTask = null; } }',
        'function showNextStuckCard() { if (stuckCard) { if (stuckCard.isOpen || stuckCard.queued) return; stuckCard = null; } if (!stuckQueue.length) return; stuckCard = { isOpen: true, queued: false, close() { hooks.closed(); } }; stuckCardTask = stuckQueue[0]; hooks.shown(); }',
        'return { stuckTick, queue: () => stuckQueue, rejected: () => [...rejectedSessions], away: () => [...inPageAway], ack: markAcked, ackedHas: (sid, at) => ackedFailures.has(ackKey(sid, at)), setInflight: (v) => { inflight = v; }, setLastKeyAt: (v) => { lastKeyAt = v; } };',
      ].join('\n'),
    )(
      fakeDate,
      async (path, opt) => {
        if (path === '/ac-stuck' && (!opt || opt.method !== 'POST')) return env.scan;
        if (path === '/ac-state' && (!opt || opt.method !== 'POST')) return { ok: true, sessions: env.sessions, stamps: env.stamps, unlimited: env.unlimited, inPage: env.inPage, acked: env.acked };
        if (path === '/ac-state' && opt.method === 'POST') {
          const b = opt.body;
          env.states.push(b);
          // 和宿主的 record-send 一致：failedAt 传了字符串就用它（空串也算），没传才沿用旧值
          if (b.op === 'record-send') {
            const cur = env.sessions[b.sessionId] || {};
            const rec = {
              failures: Number(cur.failures) || 0, truncations: Number(cur.truncations) || 0, lastAt: env.now,
              sentFor: typeof b.failedAt === 'string' ? b.failedAt.slice(0, 40) : (cur.sentFor || ''),
            };
            if (b.kind === 'truncation') rec.truncations += 1;
            else { rec.failures += 1; env.stamps.push(env.now); }
            env.sessions[b.sessionId] = rec;
          } else if (b.op === 'reset') {
            delete env.sessions[b.sessionId];
          } else if (b.op === 'ack') {
            env.acked.push(b.sessionId + ':' + b.failedAt);
          }
          return { ok: true };
        }
        if (path === '/ac-continue') { env.sends.push(opt.body); return env.continueRes; }
        return { ok: false };
      },
      (e) => { env.logs.push(e); },
      () => {},
      async () => verify,
      () => '继续',
      (r) => (r && r.error) || '',
      () => ({ acCardPartSep: '；', acInPageReason: 'IN-PAGE-REASON', acInPageSendFailed: 'IN-PAGE-SEND-FAILED', acInPageDraft: 'IN-PAGE-DRAFT' }),
      hooks,
      document,
      () => ({ removeAllRanges() {}, addRange() {} }),
      class { constructor(type, init) { this.type = type; Object.assign(this, init || {}); } },
      () => env.active,
      env,
    );
    return { fns, env };
  };
  // 等不阻塞扫描的核对（几个 await）跑完
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const SP = 'sess_startplan';
  const F1 = { sessionId: SP, failedAt: '2026-12-05T09:50:00.000Z', message: '模型繁忙，请稍后重试', stopped: false, ageSec: 600, quietSec: 600 };
  const UNSUPPORTED = { ok: false, code: 'ac-provider-unsupported', error: '自动继续用不了：这个会话用的是 Start Plan' };
  // Start Plan 繁忙时日志里记的失败原因（2026-12-05 sess_819916f3 实测）
  const BUSY_MSG = '模型繁忙，请稍后重试或切换模型。';
  const spFailed = (extra = {}) => ({ ...F1, message: BUSY_MSG, inPage: true, ...extra });
  const recordsOf = (e) => e.env.states.filter((b) => b.op === 'record-send' && b.sessionId === SP);

  // 0) 正常：发出后核对到会话起了新回合 → 不弹卡、不停止重发
  let e = mkEnv();
  e.env.scan.failed = [{ ...F1, sessionId: 'sess_ok' }];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.sends.length === 1 && e.fns.queue().length === 0 && e.fns.rejected().length === 0, '继续正常跑起来：不弹卡片');
  assert(e.env.logs.some((l) => /sent \(安静 10 分, 第 1 次\)/.test(l.result)), '记录里写明已发送');

  // 1) 宿主带错误码拒绝（旧宿主：清单、状态、应答里都没有“窗口内”标志）
  e = mkEnv({ continueRes: UNSUPPORTED });
  e.env.unlimited = [SP]; // 宿主把 Start Plan 会话判为不限次数，和真实情况一致
  e.env.scan.failed = [F1];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.sends.length === 1, '失败会话安静够久后发出一次继续');
  assert(e.env.logs.some((l) => /^card: 宿主拒绝继续/.test(l.result)), '记录里写明宿主拒绝（' + (e.env.logs.map((l) => l.result).join(' | ')) + '）');
  assert(e.fns.rejected().includes(SP), '会话记为“本页内不再自动重发”');
  let card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(card && card.sticky === true && card.fullMsg === true && card.failedMsg === '模型繁忙，请稍后重试；自动继续用不了：这个会话用的是 Start Plan' && card.inPage === undefined,
    '卡片写明失败原因和宿主给的原因（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');
  assert(e.env.shown === 1, '卡片当场请求显示');
  // 过了重发窗口再扫两轮：不再重发，卡片不重复堆
  e.env.now += 20 * 60 * 1000;
  e.env.scan.failed = [{ ...F1, ageSec: 1800, quietSec: 1800 }];
  await e.fns.stuckTick();
  await e.fns.stuckTick();
  assert(e.env.sends.length === 1, '被拒绝的会话过了重发窗口也不自动重发（实际发了 ' + e.env.sends.length + ' 次）');
  assert(e.fns.queue().filter((q) => q.sessionId === SP).length === 1, '卡片只有一张');
  // 同一会话新的失败：情况没变（没跑完过回合），照样不发
  e.env.scan.failed = [{ ...F1, failedAt: '2026-12-05T10:20:00.000Z', ageSec: 60, quietSec: 60 }];
  await e.fns.stuckTick();
  assert(e.env.sends.length === 1, '会话跑完新回合之前，新的失败也不自动重发');
  // 失败条目过了保留期消失：卡片还留着等用户处理
  e.env.scan.failed = [];
  await e.fns.stuckTick();
  assert(e.fns.queue().some((q) => q.sessionId === SP && q.sticky), '失败条目消失后卡片仍保留');
  // 用户手动续上了（会话跑完新回合）：卡片撤掉，“不再重发”解除，之后的失败照常继续
  e.env.continueRes = { ok: true, started: true };
  e.env.scan.completed = [{ sessionId: SP, completedAt: new Date(e.env.now).toISOString() }];
  e.env.scan.failed = [{ ...F1, failedAt: '2026-12-05T10:25:00.000Z', ageSec: 60, quietSec: 60 }];
  await e.fns.stuckTick();
  await flush();
  assert(!e.fns.queue().some((q) => q.sessionId === SP) && !e.fns.rejected().includes(SP), '会话跑完新回合：卡片撤掉，“不再重发”解除');
  assert(e.env.sends.length === 2, '解除之后，新的失败照常继续（实际发了 ' + e.env.sends.length + ' 次）');

  // 2) 继续发出去了，但会话没跑回合（核对结果 no-turn）
  e = mkEnv({ verify: 'no-turn' });
  e.env.scan.failed = [{ ...F1, sessionId: 'sess_noturn', message: '网络错误' }];
  await e.fns.stuckTick();
  await flush();
  // 记录的先后：发出后记一次（带这次失败的时间），核对到没跑回合再补记一次（不带失败时间）
  const records = e.env.states.filter((b) => b.op === 'record-send' && b.sessionId === 'sess_noturn').map((b) => b.failedAt);
  assert(e.env.sends.length === 1 && records.join('|') === F1.failedAt + '|',
    '发出后记一次继续，核对到没跑回合再补记一次（实际 ' + JSON.stringify(records) + '）');
  assert(e.env.sessions.sess_noturn.failures === 2, '补记之后计数涨到 2（实际 ' + e.env.sessions.sess_noturn.failures + '）');
  assert(e.env.logs.some((l) => /^no-turn:/.test(l.result)), '记录里写明没跑回合');
  card = e.fns.queue().find((q) => q.sessionId === 'sess_noturn');
  assert(card && card.sticky === true && card.failedMsg === '网络错误', '没跑回合：弹卡片，说明里只放错误原文（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');
  assert(e.fns.rejected().includes('sess_noturn') && e.env.shown >= 1, '会话记为“本页内不再自动重发”，卡片请求显示');
  e.env.now += 20 * 60 * 1000;
  e.env.scan.failed = [{ ...F1, sessionId: 'sess_noturn', message: '网络错误', ageSec: 1800, quietSec: 1800 }];
  await e.fns.stuckTick();
  assert(e.env.sends.length === 1, '没跑回合的会话过了重发窗口也不自动重发（实际发了 ' + e.env.sends.length + ' 次）');

  // 3) 宿主没响应（没起来、请求断了）：先弹一张普通卡片，过重发窗口还会再试
  e = mkEnv({ continueRes: null });
  e.env.scan.failed = [{ ...F1, sessionId: 'sess_noresp', message: '网络错误' }];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.sends.length === 1 && !e.fns.rejected().includes('sess_noresp'), '宿主没响应不算“不再重发”');
  card = e.fns.queue().find((q) => q.sessionId === 'sess_noresp');
  assert(card && !card.sticky && card.failedMsg === 'ac-continue failed', '宿主没响应：弹一张普通卡片留个记录');
  e.env.now += 20 * 60 * 1000;
  e.env.scan.failed = [{ ...F1, sessionId: 'sess_noresp', message: '网络错误', ageSec: 1800, quietSec: 1800 }];
  await e.fns.stuckTick();
  assert(e.env.sends.length === 2, '宿主没响应的会话过了重发窗口再试一次（实际发了 ' + e.env.sends.length + ' 次）');

  // 4) 只能在窗口里继续的会话（Start Plan）不在窗口里、设置里关着自动切换：不请求无头继续、
  //    不往输入框写、不切会话，弹一张带窗口内标志的卡片；过了重发窗口也不重复弹
  e = mkEnv({ autoSwitch: false });
  e.env.inPage = [SP];
  e.env.rows = ['sess_now', SP];
  e.env.scan.failed = [spFailed()];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.sends.length === 0 && e.env.clicks.length === 0 && e.env.commands.length === 0 && e.env.rowClicks.length === 0,
    'Start Plan 会话不在窗口里、自动切换关着：既不请求无头继续，也不碰输入框，也不切会话');
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(card && card.sticky === true && card.fullMsg === true && card.inPage === true && card.failedMsg === BUSY_MSG + '；IN-PAGE-REASON',
    '卡片写明失败原因和“只能在窗口里继续”，带上窗口内标志（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');
  assert(e.fns.rejected().includes(SP) && e.fns.away().includes(SP) && e.env.shown === 1, '会话记为“本页内不再自动重发”，卡片当场请求显示');
  assert(e.env.logs.some((l) => l.path === 'in-page' && l.result === 'card: 会话不在窗口里，继续不了'), '记录写明原因（实际 ' + JSON.stringify(e.env.logs.map((l) => l.result)) + '）');
  e.env.now += 20 * 60 * 1000;
  e.env.scan.failed = [spFailed({ ageSec: 1800, quietSec: 1800 })];
  await e.fns.stuckTick();
  assert(e.fns.queue().filter((q) => q.sessionId === SP).length === 1 && e.env.sends.length === 0, '过了重发窗口：不重复弹卡、不请求无头继续');

  // 4b-1) 设置里开着自动切换（默认）：会话不在窗口里时切过去发，发完切回原来的会话。
  //      不请求无头继续、不弹卡片；重发窗口内同一次失败不再切换
  const awayFailed = () => { e.env.inPage = [SP]; e.env.rows = ['sess_now', SP]; e.env.scan.failed = [spFailed()]; };
  e = mkEnv();
  awayFailed();
  await e.fns.stuckTick();
  await flush();
  assert(e.env.rowClicks.join(',') === SP + ',sess_now' && e.env.active === 'sess_now',
    '自动切换：先点目标会话的行，发完点回原来的会话，最后停在原来的会话（实际点了 ' + JSON.stringify(e.env.rowClicks) + '，当前 ' + e.env.active + '）');
  assert(e.env.clicks.length === 1 && e.env.clicks[0] === '继续' && e.env.sends.length === 0,
    '在目标会话的输入框里写入“继续”、点发送，不请求无头继续（实际 clicks=' + JSON.stringify(e.env.clicks) + '）');
  assert(e.fns.queue().length === 0 && e.fns.rejected().length === 0 && e.fns.away().length === 0, '发成功：不弹卡片');
  assert(e.env.logs.some((l) => l.path === 'in-page' && l.result === 'sent (安静 10 分, 第 1 次，自动切到会话窗口发送)'),
    '记录写明是自动切过去发的（实际 ' + JSON.stringify(e.env.logs.map((l) => l.result)) + '）');
  assert(e.env.sessions[SP] && e.env.sessions[SP].failures === 1 && e.env.sessions[SP].sentFor === F1.failedAt, '记一次继续，带这次失败的时间');
  await e.fns.stuckTick();
  assert(e.env.rowClicks.length === 2 && e.env.clicks.length === 1, '重发窗口内：同一次失败不再切换、不再发');

  // 4b-2) “发完切回原来的会话”关着：停在发了“继续”的会话里
  e = mkEnv({ switchBack: false });
  awayFailed();
  await e.fns.stuckTick();
  await flush();
  assert(e.env.rowClicks.join(',') === SP && e.env.active === SP && e.env.clicks.length === 1, '切回关着：只切过去发，停在目标会话（实际点了 ' + JSON.stringify(e.env.rowClicks) + '）');

  // 4b-3) 用户正在输入：这一轮不切、不弹卡片，同一次失败只记一条；停手满 3 秒后的下一轮照常切
  e = mkEnv();
  awayFailed();
  e.fns.setLastKeyAt(e.env.now - 1000); // 1 秒前还在按键
  await e.fns.stuckTick();
  assert(e.env.rowClicks.length === 0 && e.fns.queue().length === 0 && e.env.clicks.length === 0, '用户正在输入：这一轮不切过去，也不弹卡片');
  e.env.now += 60 * 1000;
  e.fns.setLastKeyAt(e.env.now - 1000);
  await e.fns.stuckTick();
  const typingLogs = e.env.logs.filter((l) => /skip: 用户正在输入/.test(l.result));
  assert(typingLogs.length === 1 && e.env.rowClicks.length === 0, '两轮都在输入：都没有切，只记了一条（实际 ' + typingLogs.length + ' 条）');
  e.env.now += 60 * 1000; // 上一次按键在 61 秒前，早已停手
  await e.fns.stuckTick();
  await flush();
  assert(e.env.rowClicks.join(',') === SP + ',sess_now' && e.env.clicks.length === 1, '停手之后的下一轮：切过去发，再切回来（实际点了 ' + JSON.stringify(e.env.rowClicks) + '）');

  // 4b-4) 侧栏里没渲染出它的行（列表太长）：切不过去，退回弹卡片
  e = mkEnv();
  e.env.inPage = [SP];
  e.env.rows = ['sess_now'];
  e.env.scan.failed = [spFailed()];
  await e.fns.stuckTick();
  await flush();
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(e.env.rowClicks.length === 0 && e.env.clicks.length === 0 && card && card.inPage === true && card.failedMsg === BUSY_MSG + '；IN-PAGE-REASON' && e.fns.away().includes(SP),
    '侧栏里没有它的行：不切换，弹“只能在窗口里继续”的卡片');

  // 4b-5) 点了行、3 秒内没有切过去：退回弹卡片
  e = mkEnv();
  awayFailed();
  e.env.switchStuck = true;
  await e.fns.stuckTick();
  await flush();
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(e.env.rowClicks.join(',') === SP && e.env.clicks.length === 0 && card && card.inPage === true && card.failedMsg === BUSY_MSG + '；IN-PAGE-REASON' && e.env.shown === 1,
    '切不过去：不往输入框写，弹卡片');
  assert(e.env.logs.some((l) => l.path === 'in-page' && l.result === 'card: 点了侧栏行，3 秒内没有切到这个会话'), '记录写明没能切过去');

  // 4b-6) 目标会话的输入框里有没发出去的草稿：不发送、不计数，弹卡片告诉用户，照样切回原来的
  //      会话；卡片交给用户之后，下一轮不再为它切换
  e = mkEnv();
  awayFailed();
  e.env.drafts[SP] = '写到一半的话';
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 0 && e.env.states.length === 0 && e.env.drafts[SP] === '写到一半的话', '有草稿：不发送、不计数、草稿原样留着');
  assert(e.env.rowClicks.join(',') === SP + ',sess_now' && e.env.active === 'sess_now', '有草稿：切回原来的会话（实际点了 ' + JSON.stringify(e.env.rowClicks) + '）');
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(card && card.inPage === true && card.failedMsg === BUSY_MSG + '；IN-PAGE-DRAFT' && e.fns.rejected().includes(SP),
    '用户没在看这个会话：弹卡片告诉他输入框里有草稿（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');
  await e.fns.stuckTick();
  assert(e.env.rowClicks.length === 2 && e.env.clicks.length === 0, '卡片交给用户之后：不再为它切换');

  // 4b-7) 横幅那条路正在处理当前打开的会话：这一轮不切也不弹卡片，它处理完的下一轮再切
  e = mkEnv();
  awayFailed();
  e.fns.setInflight(true);
  await e.fns.stuckTick();
  assert(e.env.rowClicks.length === 0 && e.fns.queue().length === 0, '横幅那条路正在忙：这一轮不切、不弹卡片');
  e.fns.setInflight(false);
  await e.fns.stuckTick();
  await flush();
  assert(e.env.rowClicks.join(',') === SP + ',sess_now' && e.env.clicks.length === 1, '它处理完之后：切过去发，再切回来');

  // 4b-8) 自动切换关着时弹过“会话不在窗口里”的卡片，之后设置里打开了：过了重发窗口自动切过去
  //      发，发成功后卡片撤掉、限制解除
  e = mkEnv({ autoSwitch: false });
  awayFailed();
  await e.fns.stuckTick();
  assert(e.fns.queue().some((q) => q.sessionId === SP) && e.fns.rejected().includes(SP) && e.fns.away().includes(SP) && e.env.shown === 1, '自动切换关着：先弹了卡片');
  e.env.autoSwitch = true;
  e.env.now += 20 * 60 * 1000;
  await e.fns.stuckTick();
  await flush();
  assert(e.env.rowClicks.join(',') === SP + ',sess_now' && e.env.clicks.length === 1, '打开自动切换之后：过了重发窗口，切过去发，再切回来（实际点了 ' + JSON.stringify(e.env.rowClicks) + '）');
  assert(!e.fns.queue().some((q) => q.sessionId === SP) && !e.fns.rejected().includes(SP) && !e.fns.away().includes(SP) && e.env.closed === 1,
    '发成功后卡片撤掉，“不再自动重发”解除（实际 closed=' + e.env.closed + '）');

  // 5) 用户切到这个会话：下一轮在它的输入框里发，卡片撤掉、限制解除；同一次失败不再发
  e = mkEnv({ autoSwitch: false });
  e.env.inPage = [SP];
  e.env.scan.failed = [spFailed()];
  await e.fns.stuckTick(); // 先弹卡片（和上面第 4 种情况一样）
  e.env.now += 20 * 60 * 1000; // 过了重发窗口
  e.env.scan.failed = [spFailed({ ageSec: 1800, quietSec: 1800 })];
  await e.fns.stuckTick(); // 还不在窗口里：卡片不重复弹
  e.env.active = SP;
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 1 && e.env.clicks[0] === '继续' && e.env.commands.join(',') === 'delete,insertText' && e.env.composer === '' && e.env.sends.length === 0,
    '用户切到这个会话后：输入框清空、写入“继续”、点发送，不请求无头继续（实际 clicks=' + JSON.stringify(e.env.clicks) + ' commands=' + e.env.commands.join(',') + '）');
  assert(e.env.sessions[SP] && e.env.sessions[SP].failures === 1 && e.env.sessions[SP].sentFor === F1.failedAt, '记一次继续，带这次失败的时间');
  assert(!e.fns.queue().some((q) => q.sessionId === SP) && !e.fns.rejected().includes(SP) && !e.fns.away().includes(SP) && e.env.closed === 1,
    '发送成功后卡片撤掉，“不再自动重发”解除（实际 closed=' + e.env.closed + '）');
  assert(e.env.logs.some((l) => l.path === 'in-page' && l.result === 'sent (安静 30 分, 第 1 次，在会话窗口里发送)'),
    '记录写明窗口内发送（实际 ' + JSON.stringify(e.env.logs.map((l) => l.result)) + '）');
  await e.fns.stuckTick();
  assert(e.env.clicks.length === 1, '发过之后、重发窗口之内：同一次失败不再发');
  // 过了重发窗口、失败时间还没变（继续没跑起来才会这样）：回合还在跑就不往输入框里再发一句
  e.env.now += 20 * 60 * 1000;
  e.env.stop = true;
  e.env.scan.failed = [spFailed({ ageSec: 3000, quietSec: 3000 })];
  await e.fns.stuckTick();
  assert(e.env.clicks.length === 1 && recordsOf(e).length === 1, '回合在跑：不再往输入框里发，也不记失败');

  // 6) 繁忙不计次数：连续失败早就过了上限、一小时总量也用完，照样在窗口里发；
  //    每次只等起步时间（没安静够不发）；照常记计数
  e = mkEnv({ startSec: 30 });
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.sessions[SP] = { failures: 5, truncations: 0 };
  e.env.stamps = Array.from({ length: 20 }, (_, i) => i);
  e.env.scan.failed = [spFailed({ quietSec: 10 })];
  await e.fns.stuckTick();
  assert(e.env.clicks.length === 0, '还没安静够起步时间（30 秒）：这一轮不发');
  // 第 6 次失败按退避要等 30 秒 × 2⁵ = 16 分钟；繁忙只等起步的 30 秒
  e.env.scan.failed = [spFailed({ quietSec: 40 })];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 1 && e.env.sends.length === 0, 'Start Plan 的“繁忙”失败：连续失败次数、一小时总量都到了上限，照样在窗口里继续');
  assert(e.env.sessions[SP].failures === 6 && recordsOf(e).length === 1, '照常记一次计数（实际 ' + e.env.sessions[SP].failures + '）');
  assert(e.fns.queue().length === 0 && e.fns.rejected().length === 0, '不弹卡片');
  // 清单上没带标志、只有宿主状态里有（会话不是第一次失败）：一样处理
  e = mkEnv();
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.sessions[SP] = { failures: 5, truncations: 0 };
  e.env.scan.failed = [{ ...F1, message: BUSY_MSG }];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 1 && e.env.sessions[SP].failures === 6, '宿主状态里标了窗口内继续（清单上没带标志）：同样在窗口里发');

  // 7) 不是繁忙的失败：到了上限就停，弹带窗口内标志的卡片；没到上限时照常继续并计数
  e = mkEnv();
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.sessions[SP] = { failures: 3, truncations: 0 };
  e.env.scan.failed = [{ ...F1, message: '网络错误', inPage: true }];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 0 && e.env.sends.length === 0 && e.env.states.length === 0, '不是繁忙的失败：连续失败到上限就停，不往输入框里发');
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(card && card.inPage === true && card.failedMsg === '网络错误', '卡片带上窗口内标志，卡片上的“继续”走窗口内发送（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');
  assert(e.env.logs.some((l) => l.path === 'in-page' && l.result === 'card: 连续失败 3 次到上限'), '记录写明到上限');
  e = mkEnv();
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.sessions[SP] = { failures: 2, truncations: 0 };
  e.env.scan.failed = [{ ...F1, message: '网络错误', inPage: true }];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 1 && e.env.sessions[SP].failures === 3, '不是繁忙的失败：没到上限时照常在窗口里继续并计数');

  // 8) 输入框里有用户的草稿：不发送、不计数、不弹卡；草稿清掉后的下一轮照常发
  e = mkEnv();
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.composer = '我写到一半的话';
  e.env.scan.failed = [spFailed()];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 0 && e.env.states.length === 0 && e.fns.queue().length === 0 && e.env.logs.length === 0 && e.env.composer === '我写到一半的话',
    '输入框里有用户的草稿：不发送、不计数、不弹卡、不写记录，草稿原样留着');
  e.env.composer = '';
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 1, '草稿清掉之后的下一轮照常发送');

  // 9) 有回合在跑（停止按钮在）、或横幅那条路正在处理当前会话：都不插手
  e = mkEnv();
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.stop = true;
  e.env.scan.failed = [spFailed()];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 0 && e.env.commands.length === 0 && e.env.states.length === 0 && e.fns.queue().length === 0, '有回合在跑：不往输入框里写');
  e = mkEnv();
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.scan.failed = [spFailed()];
  e.fns.setInflight(true);
  await e.fns.stuckTick();
  assert(e.env.clicks.length === 0 && e.env.states.length === 0, '横幅那条路正在处理这个会话：这一轮不插手，也不记处理时刻');
  e.fns.setInflight(false);
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 1, '横幅那条路处理完之后，这一路接着发');

  // 10) 清单、状态里都没有窗口内标志，宿主拒绝时才说明：卡片带窗口内标志，“继续”走窗口内发送
  e = mkEnv({ continueRes: { ...UNSUPPORTED, error: '这个会话用的是 Start Plan，另起的继续进程里没有它的登录信息，只能在这个会话的窗口里发送“继续”。', inPage: true } });
  e.env.scan.failed = [F1];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.sends.length === 1, '没有窗口内标志时先请求一次无头继续');
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(card && card.sticky === true && card.inPage === true && card.fullMsg === true && card.failedMsg === F1.message + '；IN-PAGE-REASON',
    '宿主说明只能在窗口里继续：卡片带窗口内标志，原因用界面语言（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');
  assert(e.env.logs.some((l) => l.path === 'in-page' && /^card: 宿主拒绝继续/.test(l.result)), '记录写的是窗口内这条路');
  assert(e.fns.rejected().includes(SP) && e.env.clicks.length === 0 && e.env.states.length === 0, '记为不再自动重发；这次没有发出任何东西，不计数');

  // 11) 文本写进去了、发送按钮一直不可点：记一次失败，弹卡片交还用户
  e = mkEnv({ sendDisabled: true });
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.scan.failed = [spFailed()];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 0 && e.env.composer === '继续', '发送按钮不可点：文本写进去了，没发出去');
  assert(recordsOf(e).length === 1 && recordsOf(e)[0].failedAt === F1.failedAt, '记一次失败，带这次失败的时间');
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(card && card.sticky === true && card.inPage === true && card.failedMsg === BUSY_MSG + '；IN-PAGE-SEND-FAILED', '弹一张带窗口内标志的卡片，写明怎么手动继续（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');
  assert(e.fns.rejected().includes(SP) && e.env.logs.some((l) => l.result === 'error: 窗口内发送没成功（send-failed）'), '会话记为不再自动重发，记录写明原因');

  // 12) 窗口内发出后 90 秒没看到回合：补记一次失败，弹卡片
  e = mkEnv({ verify: 'no-turn' });
  e.env.inPage = [SP];
  e.env.active = SP;
  e.env.scan.failed = [spFailed()];
  await e.fns.stuckTick();
  await flush();
  assert(e.env.clicks.length === 1 && recordsOf(e).map((b) => b.failedAt).join('|') === F1.failedAt + '|',
    '发出后记一次（带失败时间），没看到回合再补记一次（实际 ' + JSON.stringify(recordsOf(e).map((b) => b.failedAt)) + '）');
  assert(e.env.sessions[SP].failures === 2 && e.env.logs.some((l) => l.path === 'in-page' && /^no-turn:/.test(l.result)), '补记之后计数涨到 2，记录写明没看到回合');
  card = e.fns.queue().find((q) => q.sessionId === SP);
  assert(card && card.sticky === true && card.inPage === true && card.failedMsg === BUSY_MSG && e.fns.rejected().includes(SP),
    '弹一张带窗口内标志的卡片，会话记为不再自动重发（实际 ' + JSON.stringify((card || {}).failedMsg) + '）');

  // 13) 永久性错误：当场弹一张不带“继续”的卡片，记录里的原因不截断
  //     （设置页那一行按可用宽度收省略号；源码里截成 40 字只会存进半句话）
  e = mkEnv();
  const PERM_LONG = 'the organization is out of credit, add more to continue —— 后面还有供应商原样返回的一段说明，用来确认记录里没有在 40 字处被截断';
  e.env.scan.failed = [{ ...F1, sessionId: 'sess_perm', message: PERM_LONG, statusCode: 402 }];
  await e.fns.stuckTick();
  const permCard = e.fns.queue().find((q) => q.sessionId === 'sess_perm');
  assert(permCard && permCard.permanent === true && permCard.failedMsg === PERM_LONG, '402 判成永久错误：弹卡并标明不给“继续”（实际 ' + JSON.stringify(permCard && permCard.failedMsg) + '）');
  assert(e.env.sends.length === 0, '永久错误不往会话里发继续');
  const permLog = e.env.logs.find((l) => /^card: 重试也不会好/.test(l.result));
  assert(permLog && permLog.result.includes(PERM_LONG), '记录里的原因整段写进去，不截到 40 字（实际 ' + JSON.stringify(permLog && permLog.result) + '）');

  // 14) 点过“知道了”的失败写进宿主状态文件，重载后不再弹同一张卡
  assert(e.fns.ackedHas('sess_perm', F1.failedAt) === false, '还没点“知道了”：不算已确认（宿主清单里那条要等会话跑完回合才消失）');
  const shownBefore = e.env.shown;
  e.fns.ack('sess_perm', F1.failedAt);
  await flush();
  assert(e.env.acked.includes('sess_perm:' + F1.failedAt), '点“知道了”把 sessionId:failedAt 写进宿主状态（实际 ' + JSON.stringify(e.env.acked) + '）');
  assert(e.fns.ackedHas('sess_perm', F1.failedAt) === true, '本页立刻算已确认');
  // 宿主清单里同一条失败还在：重扫不再为它入队、不再弹卡（卡片是用户点掉的，队列里已经没有了）
  const permEntries = () => e.fns.queue().filter((q) => q.sessionId === 'sess_perm').length;
  const entriesBefore = permEntries();
  await e.fns.stuckTick();
  assert(e.env.shown === shownBefore && permEntries() === entriesBefore, '同一条失败确认过之后不再入队、不再弹卡（实际弹了 ' + (e.env.shown - shownBefore) + ' 张，队列 ' + permEntries() + ' 条）');
  // 新的失败（failedAt 变了）照样弹
  e.env.scan.failed = [{ ...F1, sessionId: 'sess_perm', failedAt: '2026-12-05T10:30:00.000Z', statusCode: 402, message: PERM_LONG }];
  await e.fns.stuckTick();
  assert(e.env.shown === shownBefore + 1 && permEntries() === 1, '失败时间变了：当成一条新失败，照常弹卡');
  // 模拟重载：新的沙箱，宿主状态里带着上次确认过的那条失败
  const e2 = mkEnv();
  e2.env.acked = ['sess_perm:' + F1.failedAt];
  e2.env.scan.failed = [{ ...F1, sessionId: 'sess_perm', statusCode: 402, message: PERM_LONG }];
  await e2.fns.stuckTick();
  assert(e2.fns.queue().length === 0 && e2.env.shown === 0, '重载后从宿主读回“已确认”，同一条失败不再弹卡（实际弹了 ' + e2.env.shown + ' 张）');
});


// 9. 代理链提示（proxy-chain-notice.js tick）：每种提示只拼内容，弹出统一交给
// showCornerCard；排队期间不记“已提示”，卡片真正显示出来（onShow）才记；
// 没有可显示条目的提示不弹卡片、照样记为已提示
run('proxy-chain-notice tick：显示出来才记已提示', async () => {
  const src = readSrc('../src/inject/features/proxy-chain-notice.js');
  const mask = makeMask(src);
  const parts = ['listSep', 'MAX_AGE_MS', 'fresh', 'cardAutoUnchecked', 'cardMigration', 'cardOf', 'cardHealth',
    'cardTitleGen', 'cardToolName', 'KINDS', 'markSeen', 'tick'].map((n) => extractBinding(src, n, mask));
  if (!parts.every(Boolean)) { assert(false, '截取代理链提示相关函数失败'); return; }
  const L = {
    noticeTitleGenSession: '会话', noticeTitleGenItem: '{provider}/{model}：{error}', noticeTitleGenTitle: '起名失败',
    noticeTitleGenDesc: '说明', noticeTitleGenHow: '怎么办', noticeTitleGenGo: '去设置',
  };
  const now = new Date().toISOString();
  const res = { ok: true, health: { at: now, items: [] }, titleGen: { at: now, providerName: 'P', model: 'M', error: 'E' } };
  const store = new Map();
  const shown = [];
  const fns = new Function('getConfig', 'isCjkLocale', 'rpc', 't', 'openSettingsDialog', 'showCornerCard', 'storeGet', 'storeSet',
    ['const shownBy = {};', ...parts, 'return { tick };'].join('\n'))(
    async () => ({}), () => false, async () => res, () => L, () => {},
    (spec) => { shown.push(spec); return { close() {} }; },
    (k) => store.get(k) || '', (k, v) => store.set(k, String(v)),
  );
  await fns.tick();
  assert(shown.length === 0 && store.get('zcodeproProxyHealthNoticeSeen') === now, '没有条目的巡检提示不弹卡片，照样记为已提示');
  await fns.tick();
  assert(shown.length === 1 && shown[0].key === 'titleGen' && shown[0].kind === 'error'
    && typeof shown[0].onShow === 'function', '任务名提示交给 showCornerCard，带固定的 key 和 onShow');
  await fns.tick();
  assert(shown.length === 2 && !store.get('zcodeproTitleGenNoticeSeen'), '排队期间（onShow 没调）不记已提示，下一轮再交一次');
  shown[1].onShow();
  await fns.tick();
  assert(shown.length === 2 && store.get('zcodeproTitleGenNoticeSeen') === now, '显示出来后才记已提示，之后不再弹');
});

// 10. headroom 登记提示（hr-notice.js tick）：同第 9 节，显示出来才记“已提示”
run('hr-notice tick：显示出来才记已提示', async () => {
  const src = readSrc('../src/inject/features/hr-notice.js');
  const mask = makeMask(src);
  const parts = ['MAX_AGE_FIXED_MS', 'MAX_AGE_PENDING_MS', 'LAUNCH_KEY', 'SEEN_KEY', 'readStore', 'writeStore',
    'alreadyShownThisLaunch', 'cardOf', 'tick'].map((n) => extractBinding(src, n, mask));
  if (!parts.every(Boolean)) { assert(false, '截取 headroom 登记提示相关函数失败'); return; }
  const local = new Map();
  const session = new Map();
  const notice = { at: new Date().toISOString(), fixed: [], pending: [{ name: 'S1' }] };
  const shown = [];
  const fns = new Function('getConfig', 'rpc', 'showCornerCard', 'localStorage', 'sessionStorage',
    ['let shownAt = null;', 'let shownThisLaunch = false;', ...parts, 'return { tick };'].join('\n'))(
    async () => ({}), async () => ({ ok: true, notice }),
    (spec) => { shown.push(spec); return { close() {} }; },
    { getItem: (k) => (local.has(k) ? local.get(k) : null), setItem: (k, v) => local.set(k, String(v)) },
    { getItem: (k) => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, String(v)) },
  );
  await fns.tick();
  assert(shown.length === 1 && shown[0].key === 'hr-notice' && shown[0].kind === 'warning'
    && typeof shown[0].onShow === 'function', '登记提示交给 showCornerCard，带固定的 key 和 onShow');
  assert(!local.get('zcodeproHrNoticeShownAt') && !session.get('zcodeproHrNoticeSeen'), '排队期间不记已提示');
  await fns.tick();
  assert(shown.length === 2, '还没显示出来时下一轮再交一次');
  shown[1].onShow();
  assert(session.get('zcodeproHrNoticeSeen') === notice.at && !!local.get('zcodeproHrNoticeShownAt'), '显示出来后才记已提示');
  await fns.tick();
  assert(shown.length === 2, '记过之后不再弹');
});

await Promise.all(pendingRuns);
console.log(failed ? 'FAILED' : 'all ok');
process.exit(failed);
