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
import zhDict from '../src/inject/locales/zh.js';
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
  // 程序点击。真实 DOM 的 click() 会派发点击事件、界面跟着变；这里只记次数，
  // 点了之后界面怎么变由各段测试自己在这个元素上改写 click 来模拟
  click() { this.clicks = (this.clicks || 0) + 1; }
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
const acNoRetryReasonsSrc = extractBinding(acSrc, 'NO_RETRY_REASONS', acMask);
assert(!!acNoRetryReasonsSrc, '截取 auto-continue.js NO_RETRY_REASONS 成功');
const acIsNoRetrySrc = extractBinding(acSrc, 'isNoRetryFailure', acMask);
assert(!!acIsNoRetrySrc, '截取 auto-continue.js isNoRetryFailure 成功');
const acDelayForSrc = extractBinding(acSrc, 'delayFor', acMask);
assert(!!acDelayForSrc, '截取 auto-continue.js delayFor 成功');
const acRhythmOfSrc = extractBinding(acSrc, 'rhythmOf', acMask);
assert(!!acRhythmOfSrc, '截取 auto-continue.js rhythmOf 成功');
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
  if (!acDefaultsSrc || !acCompileSrc || !acIsPermanentSrc || !acIsCancelledSrc || !acIsPermanentCodeSrc || !acNoRetryReasonsSrc || !acIsNoRetrySrc) return;
  let f = null;
  try {
    f = new Function(
      acDefaultsSrc + '\n' + acCompileSrc + '\n' + acIsPermanentSrc + '\n'
      + acIsCancelledSrc + '\n' + acPermanentCodesSrc + '\n' + acIsPermanentCodeSrc + '\n'
      + acPermanentStatusSrc + '\n' + acIsPermanentStatusSrc + '\n' + acNoRetryReasonsSrc + '\n' + acIsNoRetrySrc
      + '\nreturn { isPermanent, isCancelled, isPermanentCode, isPermanentStatus, isNoRetryFailure, DEFAULTS };'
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
  // 429 也不算“重试也不会好的错误码”：它是“太忙，等会儿再来”（7 天里 81 次 429，ZCode 自己判 54 次可重试）
  assert(f.isPermanentCode('providerBusiness.429') === false && f.isPermanentCode('429') === false, '429 不判为重试也不会好的错误码');
  // ZCode 自己判了“这次请求不再重试”、而且原因属于再发也不会好的那几种：不自动继续
  for (const reason of ['auth_failed', 'provider_not_configured', 'invalid_request', 'context_exceeded', 'rate_limited']) {
    assert(f.isNoRetryFailure({ retryable: false, reason }), 'ZCode 判定不再重试的 ' + reason + '：不自动继续');
  }
  assert(!f.isNoRetryFailure({ retryable: true, reason: 'auth_failed' }), 'ZCode 说还能重试的不算');
  for (const reason of ['cancelled', 'unknown', 'server_error', 'network_error', '']) {
    assert(!f.isNoRetryFailure({ retryable: false, reason }), '原因 ' + (reason || '(空)') + ' 不在名单里：照常按别的规则判断');
  }
  assert(!f.isNoRetryFailure({ reason: 'auth_failed' }) && !f.isNoRetryFailure({}) && !f.isNoRetryFailure(null) && !f.isNoRetryFailure(undefined),
    '老版本宿主不带这两个字段：不判');
});

run('auto-continue 继续延迟', () => {
  if (!acDefaultsSrc || !acDelayForSrc || !acRhythmOfSrc) return;
  let f = null;
  try {
    f = new Function(acDefaultsSrc + '\n' + acRhythmOfSrc + '\n' + acDelayForSrc + '\nreturn { delayFor, rhythmOf, DEFAULTS };')();
  } catch (err) {
    assert(false, '装配 auto-continue delayFor 失败: ' + (err && err.message));
    return;
  }
  const { delayFor, rhythmOf, DEFAULTS } = f;
  // 设置页只留一个数字（起步等待），倍数固定 1.5（原来的标准档）
  assert(DEFAULTS.maxConsecutive === 5, '上限默认 5 次');
  assert(rhythmOf(DEFAULTS).factor === 1.2, '默认倍数 1.2');
  assert(delayFor(1, DEFAULTS) === 30000, '默认起步 30 秒');
  assert(delayFor(2, DEFAULTS) === 36000, '第二次 36 秒（×1.2）');
  assert(delayFor(3, DEFAULTS) === 43200, '第三次 43.2 秒（×1.2²）');
  // 起步等待取设置里的数
  assert(delayFor(1, { custom: { startSec: 90 } }) === 90000, '起步 90 秒');
  assert(delayFor(3, { custom: { startSec: 90 } }) === 129600, '第三次 90×1.2² 秒');
  assert(delayFor(1, { custom: { startSec: 0 } }) === 0, '起步 0 秒立即续');
  // 旧的 rhythm 字段（预设名）不再影响结果
  assert(delayFor(1, { rhythm: 'fast', custom: { startSec: 90 } }) === 90000, '旧的 rhythm 字段不再覆盖起步');
  assert(rhythmOf({ rhythm: 'safe' }).startSec === 30, '旧预设名不改变起步，回到默认 30 秒');
  // 倍数可配置：1 表示不递增，超过 10 按 10 算
  assert(delayFor(3, { custom: { startSec: 100, factor: 2 } }) === 400000, '倍数 2：第三次 400 秒');
  assert(delayFor(3, { custom: { startSec: 100, factor: 1 } }) === 100000, '倍数 1：不递增');
  assert(delayFor(3, { custom: { startSec: 100, factor: 99 } }) === 10000000, '倍数超过 10 按 10 算（100×10²=10000 秒）');
  assert(delayFor(3, { custom: { startSec: 100, factor: 0.2 } }) === 100000, '倍数小于 1 按 1 算');
  // 缺字段时回落到默认起步
  assert(rhythmOf({}).startSec === DEFAULTS.custom.startSec, '缺字段用默认起步');
});

// 回归：turn.failed 的条目必须在 turn.completed 时消失。曾经只增不删，一个会话只要
// 历史上失败过一次，之后跑到天亮都被当成「还没续上」：既弹假卡片，又往已经恢复的
// 会话里多插一次继续（2026-12-04 实测：07:46 失败、3 毫秒后重开、11 小时后仍被当待救）
// 继续决策：把真实的 attemptContinue 抽出来，配上假 DOM / 假 rpc / 假状态，
// 覆盖「发不发、发几次、什么时候到上限」这几条规则

// 横幅扫描（tick，2 秒一轮）：每张横幅向宿主要一次失败清单，取失败时间和日志里的失败原因。
// 窗口内发送没发成、后面的扫描接着处理同一张横幅时，这些信息要还在
run('auto-continue 横幅扫描：失败清单的信息一张横幅只查一次', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  for (const name of ['BANNER_SEL', 'STOP_SEL', 'INPUT_SEL', 'PERMANENT_CODES', 'PERMANENT_STATUS', 'DEFAULTS', 'compile', 'isPermanent', 'isCancelled', 'isPermanentCode', 'isPermanentStatus', 'permanentShown', 'permanentNotedAt', 'notePermanentHandled',
    'NO_RETRY_REASONS', 'isNoRetryFailure', 'ourStops', 'stoppedByUs', 'settleBanner', 'isPermanentHandled', 'ackedFailures', 'ackKey', 'trailingBanner', 'fetchState', 'logEntry', 'bannerInfo', 'unsupportedNoted', 'tick']) {
    parts[name] = extractBinding(src, name, mask);
  }
  const missing = Object.keys(parts).filter((k) => !parts[k]);
  if (missing.length) { assert(false, '截取横幅扫描相关函数失败: ' + missing.join(',')); return; }

  // stuckOk：宿主的失败清单拿不拿得到；results：继续决策每次的返回（只用一个时每次都返回它）；
  // stateOk：宿主状态拿不拿得到
  const mk = ({ failed = null, stuckOk = true, results = [], stateOk = true } = {}) => {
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
      'document', 'rpc', 'activeSessionId', 'continueTextFor', 'attemptContinue', 'errText',
      ['let inflight = false;', 'const rescueUntil = 0;',
        parts.BANNER_SEL, parts.STOP_SEL, parts.INPUT_SEL, parts.PERMANENT_CODES, parts.PERMANENT_STATUS, parts.DEFAULTS,
        parts.compile, parts.isPermanent, parts.isCancelled, parts.isPermanentCode, parts.isPermanentStatus,
        parts.NO_RETRY_REASONS, parts.isNoRetryFailure, parts.ourStops, parts.stoppedByUs, parts.settleBanner,
        // 永久性错误“已经报过”的记录：横幅判掉时写，看门狗据此不再弹重复的卡
        parts.permanentShown, parts.permanentNotedAt, parts.notePermanentHandled, parts.isPermanentHandled,
        parts.ackedFailures, parts.ackKey,
        // 配置：只用到开关和永久性错误关键词（代码里的默认表）
        'async function getConfig() { return { enabled: true, permanentPatterns: DEFAULTS.permanentPatterns }; }',
        parts.trailingBanner, parts.fetchState, parts.logEntry, parts.bannerInfo, parts.unsupportedNoted, parts.tick,
        'return { tick, busy: () => inflight, ourStops };'].join('\n'),
    )(
      document,
      async (path, opt) => {
        if (path === '/ac-stuck') {
          env.stuckCalls += 1;
          return stuckOk ? { ok: true, tasks: [], failed: failed ? [failed] : [], completed: [], started: [] } : null;
        }
        if (path === '/ac-state') {
          env.stateCalls += 1;
          return stateOk ? { ok: true, sessions: {}, unlimited: [] } : null;
        }
        if (path === '/ac-log') { env.logs.push(opt.body.entry); return { ok: true }; }
        return { ok: false };
      },
      () => 'sess_target',
      () => '继续',
      // 继续决策的替身：只记下每次调用带过来的参数。结果写成一个 Error 就让替身抛出它
      async (args) => { env.attempts.push({ ...args }); const r = results.length > 1 ? results.shift() : results[0]; if (r instanceof Error) throw r; return r; },
      (e) => String((e && e.message) || e),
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
  // 宿主失败清单里的那一条（/ac-stuck 的 failed 条目）
  const F = { sessionId: SID, failedAt: '2026-12-05T07:07:46.382Z', message: '模型繁忙，请稍后重试或切换模型。', ageSec: 12, quietSec: 12 };

  // 1) 失败清单拿得到：交给继续决策时失败时间、日志原因、失败距今的时间都带过去。
  //    不再带“只能在窗口里继续”的标志：2026-12-14 起所有会话都在会话窗口里发，这个标志没有了
  let h = mk({ failed: F, results: ['sent'] });
  let b = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  const a = h.env.attempts[0];
  assert(h.env.attempts.length === 1 && !('inPageHint' in a) && a.failedAt === F.failedAt && a.loggedMsg === F.message && a.failedAgeSec === 12
    && a.bannerText === BUSY && a.kind === 'banner' && a.text === '继续' && a.sessionId === SID,
    '失败时间、日志原因原样交给继续决策，不带“只能在窗口里继续”的标志（实际 ' + JSON.stringify(h.env.attempts.map((x) => [x.failedAt, x.loggedMsg, x.failedAgeSec])) + '）');
  assert(h.env.stuckCalls === 1 && b.dataset.zcodeproAc === 'pending' && !h.fns.busy(), '查了一次失败清单；扫描只打“处理中”标记，发没发成由继续决策自己标记（实际 ' + b.dataset.zcodeproAc + '）');
  // 继续决策发成功后会把横幅标成已处理：之后的扫描不再碰它
  b.dataset.zcodeproAc = '1';
  await h.fns.tick();
  assert(h.env.attempts.length === 1, '横幅标成已处理之后不再进继续决策');

  // 2) 失败清单没拿到（宿主没响应）：这次照常继续、不带失败时间，并且不缓存，下一轮再查
  h = mk({ stuckOk: false, results: ['sent'] });
  const b2 = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 1 && !('inPageHint' in h.env.attempts[0]) && h.env.attempts[0].failedAt === '' && h.env.attempts[0].loggedMsg === '',
    '失败清单拿不到时照常继续、不带失败时间');
  // 继续决策发成功后会把横幅标成已处理；这里撤掉标记，模拟下一轮又遇到一张没处理完的横幅
  delete b2.dataset.zcodeproAc;
  await h.fns.tick();
  assert(h.env.attempts.length === 2 && h.env.stuckCalls === 2 && h.env.attempts.every((x) => !('inPageHint' in x) && x.failedAt === ''),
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
  assert(h.env.attempts.length === 3 && !('inPageHint' in last) && last.failedAt === F.failedAt && last.loggedMsg === F.message && last.failedAgeSec === 12,
    '第三轮处理同一张横幅：失败时间、日志原因、失败距今的时间都还在（实际 ' + JSON.stringify([last.failedAt, last.loggedMsg, last.failedAgeSec]) + '）');

  // 4) 跳过的几种结果：横幅不再是收尾、另一条路已经处理过、回合在跑、同一次失败已经发过、自动继续关着
  for (const res of ['stale', 'rejected', 'turn-running', 'already-sent', 'disabled']) {
    h = mk({ results: [res] });
    const b4 = h.env.addBanner(BUSY, 'providerBusiness.3009');
    await h.fns.tick();
    assert(b4.dataset.zcodeproAc === 'skip', '结果 ' + res + '：横幅标记为跳过（实际 ' + b4.dataset.zcodeproAc + '）');
  }
  // 等待期间用户切走了（not-active）：没有发送，也不弹卡。横幅不做标记，用户切回来后接着处理；
  // 一直不回来，由卡死看门狗按“不在窗口里的会话”处理
  h = mk({ results: ['not-active'] });
  const bAway = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(bAway.dataset.zcodeproAc === undefined, '等待期间用户切走了：横幅不做标记，切回来后接着处理（实际 ' + bAway.dataset.zcodeproAc + '）');
  assert(!/inPageAway\.add\(sessionId\)/.test(extractBinding(src, 'settleInPage', mask)), '用户切走时不再记成“会话不在窗口里”、不再由这里弹卡');
  await h.fns.tick();
  assert(h.env.attempts.length === 2, '切回来之后再处理一次');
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

  // 6) 会话错误就在当前会话、输入框里有草稿：扫描这里不拦（2026-12-13 改），交给继续决策——它在
  //    当前会话里弹倒计时卡，不取消就发“继续”、发完把草稿放回。决策没发成（用户点了取消、还在
  //    冷却窗口里、草稿里有摘得走放不回的内容）：横幅不做标记，后面的扫描接着处理
  h = mk({ failed: F, results: ['sent'] });
  h.env.composer = '写到一半';
  const b8 = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(h.env.attempts.length === 1 && b8.dataset.zcodeproAc === 'pending' && !h.env.logs.some((l) => /输入框里有草稿/.test(l.result)),
    '输入框里有草稿：照常进继续决策，扫描这里不记跳过（实际 attempts=' + h.env.attempts.length + ' 标记 ' + b8.dataset.zcodeproAc + '）');
  for (const res of ['soft', 'cooldown', 'draft-unsupported']) {
    h = mk({ failed: F, results: [res] });
    const bx = h.env.addBanner(BUSY, 'providerBusiness.3009');
    await h.fns.tick();
    assert(bx.dataset.zcodeproAc === undefined, '结果 ' + res + '：横幅不做标记，后面的扫描接着处理（实际 ' + bx.dataset.zcodeproAc + '）');
  }
  for (const res of ['stale', 'rejected', 'turn-running']) {
    h = mk({ failed: F, results: [res] });
    const bx = h.env.addBanner(BUSY, 'providerBusiness.3009');
    await h.fns.tick();
    assert(bx.dataset.zcodeproAc === 'skip', '结果 ' + res + '：横幅标记为跳过（实际 ' + bx.dataset.zcodeproAc + '）');
  }

  // 没处理成的几种：撤掉“处理中”标记，下一轮重新处理；每张横幅只写一条记录
  //（以前标记留在横幅上没人撤，这张横幅之后再也不会被处理，记录里也什么都看不到）
  h = mk({ failed: F, results: ['state-unavailable'] });
  const bNoState = h.env.addBanner(BUSY, 'providerBusiness.3009');
  for (let i = 0; i < 3; i += 1) await h.fns.tick();
  assert(bNoState.dataset.zcodeproAc === undefined && h.env.attempts.length === 3, '没拿到宿主的状态：不做标记，下一轮重新处理（实际 attempts=' + h.env.attempts.length + '）');
  assert(h.env.logs.filter((l) => /没拿到宿主的自动继续状态/.test(l.result)).length === 1, '没拿到宿主的状态：记录只写一条（实际 ' + h.env.logs.filter((l) => /没拿到宿主的自动继续状态/.test(l.result)).length + ' 条）');
  h = mk({ failed: F, results: [new Error('读输入框出错')] });
  const bErr = h.env.addBanner(BUSY, 'providerBusiness.3009');
  for (let i = 0; i < 3; i += 1) await h.fns.tick();
  assert(bErr.dataset.zcodeproAc === undefined && h.env.attempts.length === 3 && !h.fns.busy(), '处理时出异常：不做标记、“只许一路在发”放开，下一轮重新处理');
  assert(h.env.logs.filter((l) => /处理这张失败横幅时出异常.*读输入框出错/.test(l.result)).length === 1, '处理时出异常：记录只写一条，带上异常内容');
  h = mk({ failed: F, results: ['sent'] });
  const bOk = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(!h.env.logs.some((l) => /error:/.test(l.result || '')), '处理成功时不写异常记录');

  // ZCode 自己判了“这次请求不再重试”、原因又是再发也不会好的那几种（宿主在失败条目里带
  // retryable 和 reason）：和永久性错误一样跳过，不进继续决策
  h = mk({ failed: { ...F, retryable: false, reason: 'auth_failed' }, results: ['sent'] });
  const bNr = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(bNr.dataset.zcodeproAc === 'skip' && h.env.attempts.length === 0, 'ZCode 判定不再重试的鉴权失败：跳过，不进继续决策');
  assert(h.env.logs.some((l) => /ZCode 已判定这次失败不再重试（auth_failed）/.test(l.result)), '记录写明是 ZCode 判的不再重试和原因');
  for (const extra of [{ retryable: true, reason: 'auth_failed' }, { retryable: false, reason: 'server_error' }, { retryable: false, reason: 'unknown' }, { retryable: false }]) {
    h = mk({ failed: { ...F, ...extra }, results: ['sent'] });
    const bx = h.env.addBanner(BUSY, 'providerBusiness.3009');
    await h.fns.tick();
    assert(h.env.attempts.length === 1, '失败条目 ' + JSON.stringify(extra) + '：不算“再发也不会好”，照常进继续决策');
  }

  // 停止是自动继续自己点的（用户在无响应卡片上点了“继续”）：随后的取消类失败不算用户停的，照常继续
  const CANCEL_TEXT = 'Model request was cancelled.';
  const justNow = new Date().toISOString();
  h = mk({ failed: { ...F, failedAt: justNow, message: CANCEL_TEXT, stopped: true }, results: ['sent'] });
  h.fns.ourStops.set(SID, Date.now() - 1000);
  const bOurs = h.env.addBanner(CANCEL_TEXT, '');
  await h.fns.tick();
  assert(h.env.attempts.length === 1, '自己点的停止：取消类失败照常进继续决策（实际 attempts=' + h.env.attempts.length + '）');
  // 点停止的时间太久之前的失败不认（可能是用户自己点的）
  h = mk({ failed: { ...F, failedAt: justNow, message: CANCEL_TEXT, stopped: true }, results: ['sent'] });
  h.fns.ourStops.set(SID, Date.now() - 3600 * 1000);
  const bOld = h.env.addBanner(CANCEL_TEXT, '');
  await h.fns.tick();
  assert(bOld.dataset.zcodeproAc === 'skip' && h.env.attempts.length === 0, '一小时前点的停止不算数：按用户停的处理');

  // 9) 取消类的横幅（Model request was cancelled.）：是不是用户停的看宿主按停止事件给的
  //    stopped 标志，不看文案。2026-12-11 的日志：32 条取消里 27 条前面有点停止的事件，
  //    另外 5 条是用户在回合还在跑时又发了一条新消息
  const CANCELLED = 'Model request was cancelled.';
  // 用户点停的：跳过，不进继续决策
  h = mk({ failed: { ...F, message: CANCELLED, stopped: true }, results: ['sent'] });
  const b9a = h.env.addBanner(CANCELLED, '');
  await h.fns.tick();
  assert(b9a.dataset.zcodeproAc === 'skip' && h.env.attempts.length === 0, '用户点停的取消：跳过，不进继续决策');
  assert(h.env.logs.some((l) => /skip: 已取消/.test(l.result)), '跳过时记一条“已取消”');
  // 宿主说不是用户停的，也没有回合在跑：照常进继续决策
  h = mk({ failed: { ...F, message: CANCELLED, stopped: false }, results: ['sent'] });
  const b9b = h.env.addBanner(CANCELLED, '');
  await h.fns.tick();
  assert(h.env.attempts.length === 1 && b9b.dataset.zcodeproAc === 'pending',
    '不是用户停的取消：进继续决策（实际 attempts=' + h.env.attempts.length + '）');
  // 宿主没响应：拿不到答案，按用户停的处理
  h = mk({ stuckOk: false, results: ['sent'] });
  const b9c = h.env.addBanner(CANCELLED, '');
  await h.fns.tick();
  assert(b9c.dataset.zcodeproAc === 'skip' && h.env.attempts.length === 0, '宿主没响应：取消类横幅按用户停的处理');
  // 宿主有响应、清单里还没有这条失败：不下结论，每轮再问一次；问满 5 轮还查不到才按用户停的处理
  h = mk({ failed: null, results: ['sent'] });
  const b9d = h.env.addBanner(CANCELLED, '');
  for (let i = 1; i <= 5; i += 1) await h.fns.tick();
  assert(h.env.stuckCalls === 5 && b9d.dataset.zcodeproAc === undefined && h.env.attempts.length === 0,
    '清单里查不到这条失败：先不下结论，每轮再问一次（实际问了 ' + h.env.stuckCalls + ' 次，标记 ' + b9d.dataset.zcodeproAc + '）');
  await h.fns.tick();
  assert(h.env.stuckCalls === 6 && b9d.dataset.zcodeproAc === 'skip', '问满 5 轮还查不到：按用户停的处理（实际问了 ' + h.env.stuckCalls + ' 次，标记 ' + b9d.dataset.zcodeproAc + '）');
  await h.fns.tick();
  assert(h.env.stuckCalls === 6, '处理完的横幅不再扫描');
  // 横幅正文是通用文案、日志里才是取消：同样按 stopped 判断
  h = mk({ failed: { ...F, message: CANCELLED, stopped: true }, results: ['sent'] });
  const b9e = h.env.addBanner(BUSY, 'providerBusiness.3009');
  await h.fns.tick();
  assert(b9e.dataset.zcodeproAc === 'skip' && h.env.attempts.length === 0, '日志里是取消且用户点停的：跳过');
});

// 不做无头继续：无头进程解析不到 Start Plan，启动后一个回合都不跑就退出（2026-12-05
// sess_819916f3 实测）。所有会话都在会话窗口里发“继续”，宿主状态和 /ac-stuck 里不再有
//“只能在窗口里继续”的标志。不往供应商配置里写东西，也不改会话的模型选择
//（上一次这么改，把会话的模型选择改坏了）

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

run('auto-continue 倒计时秒数能保存（宿主不丢字段）；草稿静置秒数不再保存', async () => {
  const { sanitizeAutoContinueConfig } = await import('../src/host/auto-continue-config.mjs');
  // 回归：之前宿主只收已知键，paused / switchCountdownSec 写进去就被丢掉
  const a = sanitizeAutoContinueConfig({ switchCountdownSec: 20, draftPromptSec: 90 });
  assert(a.switchCountdownSec === 20, '倒计时秒数能保存');
  // 草稿静置秒数：设置页那一行已经删掉，没有地方读它，宿主也不再保存
  assert(!('draftPromptSec' in a), '草稿静置秒数不再保存');
  // 暂停功能已删：配置里带 paused 也不收，迁移时清掉
  assert(sanitizeAutoContinueConfig({ paused: true }).paused === undefined, '暂停字段不再保存');
  const migrated = (await import('../src/host/auto-continue-config.mjs')).migrateAutoContinueConfig({ paused: true, maxRetries: 1 });
  assert(!('paused' in migrated.cfg), '迁移时清掉废弃的 paused 字段');
  assert(sanitizeAutoContinueConfig({ switchCountdownSec: 999 }).switchCountdownSec === 300, '倒计时秒数上限 300');
  assert(sanitizeAutoContinueConfig({ switchCountdownSec: 0 }).switchCountdownSec === 1, '倒计时秒数下限 1');
  assert(!('switchCountdownSec' in sanitizeAutoContinueConfig({})), '没写过不补默认值（由注入层取默认）');
  // 2026-12-16：四个整数键只认数字和非空白的数字字符串。null、空串、布尔值、对象算“没配置”，整个键
  // 丢掉（保存时回落到磁盘上的旧值）。以前先被 Number() 变成 0、再收窄到下限：设置页输入框清空后
  // 存进来的空值，会让这类设置悄悄变成最小值
  for (const [key, min] of [['maxConsecutive', 1], ['stuckAfterMin', 5], ['switchCountdownSec', 1], ['resendAfterMin', 1]]) {
    for (const bad of [null, '', '   ', true, false, {}, []]) {
      const out = sanitizeAutoContinueConfig({ [key]: bad });
      assert(!(key in out), key + ' 给 ' + JSON.stringify(bad) + '：整个键丢掉（实际 ' + JSON.stringify(out[key]) + '）');
    }
    assert(sanitizeAutoContinueConfig({ [key]: 0 })[key] === min, key + ' 给数字 0：仍收窄到下限（这是真填了 0）');
  }
  assert(sanitizeAutoContinueConfig({ maxConsecutive: 'abc' }).maxConsecutive === 5, '非数字的字符串：按默认值收窄（和以前一样）');
  assert(sanitizeAutoContinueConfig({ resendAfterMin: '12' }).resendAfterMin === 12, '数字字符串：照常收窄');
});

run('失败后会话已在跑就不再弹；取消冷却可配；旧状态升级清空', async () => {
  const injectSrc = readSrc('../src/inject/features/auto-continue.js');
  // 普通失败也要判“失败后已经起过回合”，不能只在永久错误那条判
  assert(/const startedAfter = \(Array\.isArray\(res\.started\)/.test(injectSrc), '统一判失败后是否已起回合');
  const idxStarted = injectSrc.indexOf('失败后会话已又在跑回合');
  const idxPerm = injectSrc.indexOf('永久性错误（认证、余额、模型不存在）');
  assert(idxStarted > 0 && idxPerm > idxStarted, '这段判断在所有分支之前');
  // 冷却窗口可配
  assert(/function resendAfterMs\(cfg\)/.test(injectSrc), '重发窗口按配置算');
  assert(/resendAfterMin: 5/.test(injectSrc), '重发窗口默认 5 分钟');
  assert(/RESEND_AFTER_MIN_DEFAULT = 5/.test(injectSrc), '重发窗口兜底常量也是 5');
  assert(!/RESEND_AFTER_MS/.test(injectSrc), '不再用硬编码常量');
  const host = readSrc('../src/host/auto-continue-config.mjs');
  assert(/resendAfterMin/.test(host), '宿主收窄重发窗口');
  // 状态版本：旧结构清空
  const helper = readSrc('../src/host/helper.mjs');
  assert(/AC_STATE_VERSION/.test(helper), '状态文件有版本号');
  assert(/ensureStateVersion/.test(helper), '读到旧版本时重建状态');
});

run('失败卡显示会话标题、倒计时卡配色跟随主题', () => {
  const injectSrc = readSrc('../src/inject/features/auto-continue.js');
  // 侧栏没渲染时不再截成 sess_xxx…，改用会话库标题
  assert(/function taskTitle\(sessionId, preferTitle\)/.test(injectSrc), 'taskTitle 支持外部标题');
  assert(!/slice\(0, 20\) \+ '…'/.test(injectSrc), '不再把会话号截成 20 字加省略号');
  assert(/taskTitle\(task\.sessionId, task\.title\)/.test(injectSrc), '卡片用宿主给的标题');
  // 倒计时卡不用硬编码深色
  assert(!/background:#1f2329/.test(injectSrc), '倒计时卡不再写死深色背景');
  assert(/var\(--color-popover/.test(injectSrc), '倒计时卡用主题变量（日夜自适应）');
  // 定位贴着输入框的圆角盒子，不用 dock（dock 顶边比圆角盒子高一截，卡片会浮太远）
  assert(/parseFloat\(getComputedStyle\(cur\)\.borderTopLeftRadius\) > 4/.test(injectSrc), '往上找有圆角的输入框盒子');
  assert(!/const r = dock\.getBoundingClientRect\(\);\n\s*const h = card\.offsetHeight;/.test(injectSrc), '定位不再以 dock 顶边为准');
  const hostSrc = readSrc('../src/host/helper.mjs');
  assert(/function readSessionTitle/.test(hostSrc), '宿主有读会话标题的函数');
  assert(/f\.title = await readSessionTitle/.test(hostSrc), '/ac-stuck 失败条目带标题');
});

run('倒计时卡：主按钮加“发完切回”勾选，不再单给“切换继续不切回”', () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  // 按钮：切换继续（发送模式是“继续”）、发完切回的勾选、取消、关闭自动继续
  for (const k of ['acSwitchNow', 'acCardContinue', 'acSwitchBackCheck', 'acCancelThis', 'acSwitchOff']) {
    assert(src.includes('t().' + k), '卡上有按钮/勾选文案 ' + k);
  }
  assert(!/t\(\)\.acSwitchStay/.test(src), '不再单给“切换继续不切回”按钮');
  assert(/backCheck\.type = 'checkbox'/.test(src), '“发完切回”是勾选框');
  assert(/backCheck\.checked = switchBack !== false/.test(src), '勾选初值跟设置里的“继续后切回”走');
  assert(/mode = 'switch', switchBack = true/.test(src), '卡片支持“就地发送”模式');
  // 点按钮和倒计时走完按同一个规则算结果。以前倒计时走完不看勾选框：用户取消了勾选、没点按钮
  // 等它自己走完，还是被切回原来的会话了
  assert(/const outcome = \(\) => \(mode !== 'send' && backCheck && !backCheck\.checked \? 'switch-stay' : 'switch'\);/.test(src), '勾掉“发完切回”时结果是 switch-stay');
  assert((src.match(/done\(outcome\(\)\)/g) || []).length === 2, '倒计时走完和点主按钮都按勾选框算（实际 ' + (src.match(/done\(outcome\(\)\)/g) || []).length + ' 处）');
  // 发完切不切回：没弹卡按设置；弹了卡按用户当次勾没勾。以前设置里关了“继续后切回”时，用户在卡上
  // 勾上也不切回；设置开着时取消勾选、等倒计时走完，照样被切回去
  assert(/let switchBack = cfg\.inPageSwitchBack !== false;/.test(src), '没弹卡（用户空闲）时按设置里的“继续后切回”');
  assert(/switchBack = action === 'switch';/.test(src), '弹了卡：按用户当次勾没勾决定切不切回');
  assert(/if \(switched && switchBack && \(prev \|\| wasDraft\) && prev !== sid\) \{/.test(src), '勾掉“发完切回”时跳过切回');
});

run('当前会话认官方属性；归档会话静默跳过', () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  // 侧栏折叠、会话归档时 bg-selected 行会从 DOM 卸载，只认行会让“你在看别的会话”失效，
  // 自动切换就静默发生了。先读会话面板的 data-session-id（官方属性，跟着对话视图走）
  assert(/querySelector\('\[data-session-id\]'\)/.test(src), '当前会话优先读 data-session-id');
  assert(/if \(pid && \/\^\(\?:sess\|session\)_\/\.test\(pid\)\) return pid/.test(src), '读到会话号就用它');
  const paneIdx = src.indexOf("document.querySelector('[data-session-id]')");
  const rowIdx = src.indexOf("document.querySelector('[data-task-item-key].bg-selected')");
  assert(paneIdx > 0 && rowIdx > paneIdx, 'data-session-id 在 bg-selected 之前判');
  // 新建会话视图（data-session-id=draft）要当成“没有打开会话”，不能回退看侧栏残留行
  assert(/if \(pid === 'draft'\) return ''/.test(src), '草稿视图当成没有打开会话');
  // 归档、删除过的会话不归自动继续管：静默跳过，不弹卡片催用户处理
  assert(/skip: 会话已归档，不自动继续也不弹卡/.test(src) && /skip: 会话已删除，不自动继续也不弹卡/.test(src), '归档、删除过的会话静默跳过并记日志');
  assert(/if \(f\.archived === true \|\| f\.deleted === true\) \{/.test(src), '归档、删除过的会话在弹卡之前就 continue');
  assert(!/f\.archived === true \? t\(\)\.acInPageArchived/.test(src), '归档不再弹“去取消归档”的卡');
  // 归档、删除的判断排在永久性错误、到上限之前：这两种卡片它也不该弹
  const goneAt = src.indexOf('if (f.archived === true || f.deleted === true) {');
  assert(goneAt > 0 && goneAt < src.indexOf('if (isPermanent(f.message || \'\', cfg) || isPermanentStatus(f.statusCode) || noRetry) {')
    && goneAt < src.indexOf('if (!noCaps && failures >= maxConsecutive) {'), '先判归档和删除，再判永久性错误和到上限');
  // 悬空的任务也一样：会话归档、删除之后侧栏里没有它的行，卡片上的“跳转任务”点不过去
  assert(/if \(task\.archived === true \|\| task\.deleted === true\) continue;/.test(src), '归档、删除过的会话的悬空任务不进卡片队列');
  const host = readSrc('../src/host/helper.mjs');
  assert(/async function readTaskArchived/.test(host), '宿主能读任务索引的归档标记');
  assert(/f\.archived = taskInfo\.archived;/.test(host) && /f\.deleted = taskInfo\.deleted;/.test(host), '失败条目带上归档、删除标记');
});

run('新建会话视图：弹卡提示 + 发完切回', () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  // 草稿视图里没有会话行可选中，activeSessionId() 是空串，但用户手上有这个视图
  assert(/if \(inDraftView\(\)\) return L\.acWhyNewChat/.test(src), '停在新建会话视图时也算“在用界面”（文案取自语言文件）');
  // 切走前记下草稿视图的键（带工作区路径），回来时按它定位到同一个项目
  assert(/const prevDraftKey = !prev \? currentDraftKey\(\) : ''/.test(src), '切走时记下草稿视图的键');
  assert(/\(prev \|\| wasDraft\)/.test(src), '只有草稿视图时也切回');
  assert(/const backOk = wasDraft \? await switchTo\(prevDraftKey\) : await switchAndWait\(prev, null, 'inpage-probe', undo\)/.test(src),
    '草稿视图用 switchTo 按工作区切回；会话视图切回由切换函数现查归属、先让它的行显示出来');
  // 不能直接点页面上第一个“新建任务”按钮：那是侧栏第一个项目（实测点成了别的项目的草稿）
  assert(!/switchToDraft/.test(src), '不再用“点第一个新建任务按钮”的写法');
  const sw = readSrc('../src/inject/features/session-switch.js');
  assert(/export function inDraftView\(\)/.test(sw), 'session-switch 暴露 inDraftView');
  assert(/export function currentDraftKey\(\)/.test(sw), 'session-switch 暴露 currentDraftKey');
  assert(/return ws \? newTaskKeyOf\(ws\) : ''/.test(sw), '草稿键带上工作区路径');
  // session-switch 自己那条草稿分支是按 findProjectSection 定位项目的，复用同一套
  assert(/const sec = await findProjectSection\(ws\)/.test(sw), '草稿视图按工作区找项目分组');
  // 会话名不再取整行文本（含相对时间），优先用宿主给的会话库标题
  assert(/name: String\(f\.title \|\| ''\)\.trim\(\) \|\| sessionNameOf\(sid\)/.test(src), '卡片名优先用会话库标题');
});

run('上限只数真正跑起来的失败；到上限的卡片点“继续”顺带清零恢复', () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  // 发出后一个回合都没跑起来（no-turn）：撤回这次计数，不算“失败了一次”。
  // 否则自动继续自己发不出去也会把次数攒满，会话被永久锁死——上限判断在切换和倒计时
  // 之前就 continue 了，用户永远等不到弹窗（实测 5 次全是同一秒发出即失败）
  assert(/op: 'unrecord'/.test(src), 'no-turn 时撤回这次计数');
  assert(!/body: \{ op: 'record-send', sessionId, kind: 'failure', failedAt: '' \}/.test(src), 'no-turn 不再额外加一次失败');
  const host = readSrc('../src/host/helper.mjs');
  assert(/op === 'unrecord'/.test(host), '宿主支持 unrecord');
  assert(/failures: Math\.max\(0, \(Number\(cur\.failures\) \|\| 0\) - 1\)/.test(host), 'unrecord 只减 1 且不低于 0');
  // 到上限的卡片不再单给“重新开始”按钮（2026-12-13 用户说看不懂它是干什么的）：
  // 点“继续”顺带把失败次数清零、恢复自动继续，卡片正文补一句说明
  assert(!/acCardRestart/.test(src), '不再单给“重新开始”按钮');
  assert(/if \(task\.capped\) \{[\s\S]{0,400}?op: 'reset', sessionId: task\.sessionId \}/.test(src), '到上限的卡片点“继续”先把失败次数清零');
  assert(/acCardCapped/.test(src) && /if \(cappedText && rich\) rich\.push\(\{ text: '\\n' \+ cappedText \}\)/.test(src), '到上限的卡片正文另起一行补上说明');
  assert(/cappedCount: failures/.test(src), '到上限的条目带上连续失败次数');
  assert(/capped: true/.test(src), '到上限的条目带上 capped 标记');
});

run('没有全局每小时上限；繁忙类失败继续后不计数；取消按停止事件判断', () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const host = readSrc('../src/host/helper.mjs');
  // 1) 全局每小时 20 次上限和它用的全局时间戳都去掉了：这个上限不分会话，满了之后把
  //    之后所有会话的继续静默丢掉（只写记录、不弹卡）
  assert(!/HOURLY_LIMIT/.test(src), '注入层没有每小时上限常量');
  assert(!/hourly-cap/.test(src), '注入层没有每小时上限的跳过分支');
  assert(!/\.stamps|stamps:/.test(src), '注入层不再读全局时间戳');
  assert(!/\.stamps|stamps:/.test(host), '宿主不再记全局时间戳');
  // 2) 繁忙类失败：任何会话都不计次数（以前只有只能在窗口里继续的会话才算），
  //    继续已经发出去了，不算失败
  assert(!/inPageOnly && isBusy\(/.test(src), '繁忙判定不再限定只能在窗口里继续的会话');
  assert(/const noCaps = busyError \|\| unlimited;/.test(src), '繁忙类失败不受次数上限约束（两处都是这个写法）');
  assert((src.match(/const noCaps = busyError \|\| unlimited;/g) || []).length === 2, '横幅和看门狗两条路都按繁忙跳过上限');
  assert(/noCount: !counted/.test(src), '窗口内发送按 counted 决定记不记失败');
  assert(/body\?\.noCount !== true\) rec\.failures \+= 1/.test(host), '宿主收到 noCount 时不加失败次数');
  assert(/if \(counted\) \{\s*await rpc\('\/ac-state', \{\s*method: 'POST',\s*body: \{ op: 'unrecord', sessionId \}/.test(src), '没计数的发送没跑起来时不撤回计数');
  // 3) 取消：是不是用户停的看宿主按停止事件给的 stopped 标志，不看失败文案。
  //    用户新发消息把上一回合顶掉时文案也是 Model request was cancelled.，那种靠
  //    “失败后会话又起过回合”拦住；两者都不是的取消才继续
  assert(!/if \(isCancelled\(f\.message/.test(src), '看门狗不再按失败文案判取消');
  // 例外只有一种：停止是自动继续自己点的（用户在无响应卡片上点了“继续”，见 rescueStuck）
  assert(/if \(f\.stopped === true && !stoppedByUs\(f\.sessionId, f\.failedAt\)\) \{/.test(src), '看门狗按 stopped 标志跳过用户点停的（自己点的停止除外）');
  assert(!/if \(f\.stopped\) continue;/.test(host), '宿主不再把用户点停的条目从失败清单里过滤掉');
  assert(/if \(info\.stopped !== false && !stoppedByUs\(sid, info\.failedAt\)\) \{/.test(src), '横幅扫描只有宿主明确说不是用户停的才继续（自己点的停止除外）');
});

// 侧栏里一个项目只显示最近 5 个会话，每点一次“显示更多”多显示 5 个；项目折起时一个都不显示
//（应用包里任务列表的实现，2026-12-12 对照过当前页面）。会话的行不在页面里时，自动切过去之前
// 只展开它所属的那一个分区、点它自己的“显示更多”，别的项目不碰。
// 侧栏结构按 2026-12-12 的页面搭：项目分区 section[data-project-id]，标题按钮带 aria-expanded，
// “显示更多”按钮带 data-task-list-show-more；不属于任何项目的会话在“任务”分区
// section[data-testid="conversation-section"] 里，标题按钮没有 testid
run('自动切换前只展开目标会话所属的那一个分区，不碰别的项目', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  const FN_NAMES = ['SHOW_MORE_MAX_CLICKS', 'headerToggleOf', 'toggleOf', 'showMoreBtnOf', 'rowsShownOf', 'sectionByKey',
    'noteReveal', 'restoreSidebar', 'switchToTask', 'taskRowRendered', 'ownerSectionOf', 'revealTaskRow'];
  for (const name of FN_NAMES) {
    parts[name] = extractBinding(src, name, mask);
  }
  const missing = Object.keys(parts).filter((k) => !parts[k]);
  if (missing.length) { assert(false, '截取展开分区的函数失败: ' + missing.join(',')); return; }
  // 把抽出的函数装进一个可跑的环境：假 DOM + 空 sleep + 记录 logEntry
  const assemble = (doc, logs, ret) => new Function('document', 'CSS', 'sleep', 'logEntry',
    [FN_NAMES.map((n) => parts[n]).join('\n'), 'return ' + ret + ';'].join('\n'))(
    doc, { escape: (x) => String(x) }, async () => {}, (e) => logs.push(e),
  );

  const rowOf = (sid) => {
    const li = new FakeEl('li');
    li.setAttribute('data-task-item-key', '/p:' + sid);
    li.setAttribute('data-testid', 'task-item-' + sid);
    return li;
  };
  // 搭一个项目分区。open 为 null 表示这个分区没有标题按钮（只用来当“别的项目”）
  const mkSection = (doc, attrs, { open, rows = [], more = null, toggleTestid = 'virtual-project-toggle' } = {}) => {
    const sec = new FakeEl('section');
    for (const [k, v] of Object.entries(attrs)) sec.setAttribute(k, v);
    let toggle = null;
    if (open !== null && open !== undefined) {
      toggle = new FakeEl('button');
      if (toggleTestid) toggle.setAttribute('data-testid', toggleTestid);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      sec.append(toggle);
    }
    const list = new FakeEl('div');
    if (open) for (const r of rows) list.append(r);
    if (open && more) list.append(more);
    sec.append(list);
    doc.roots.push(sec);
    return { sec, toggle, list };
  };
  const mkMore = () => {
    const b = new FakeEl('button');
    b.setAttribute('data-task-list-show-more', 'true');
    return b;
  };
  const SID = 'sess_hidden_target';
  // 一套固定的页面：项目 A 折着（目标会话在它里面，展开就出现在前 5 个里）；项目 B 开着、
  // 显示了 5 个别的会话，它一共 25 个会话，目标排在第 16 个（点 3 次显示更多才出来），
  // 点第 4 次时会话全部显示完、按钮消失；项目 C 折着；另有“全部展开/折叠”按钮一个
  const mk = () => {
    const doc = makeDoc();
    const logs = [];
    const A = mkSection(doc, { 'data-project-id': 'p-a' }, { open: false });
    const B = mkSection(doc, { 'data-project-id': 'p-b' }, {
      open: true,
      rows: Array.from({ length: 5 }, (_, i) => rowOf('sess_b_' + i)),
      more: mkMore(),
    });
    const C = mkSection(doc, { 'data-project-id': 'p-c' }, { open: false });
    const all = new FakeEl('button');
    all.setAttribute('data-testid', 'virtual-project-toggle-all');
    doc.roots.push(all);
    A.toggle.click = () => { A.toggle.clicks = 1; A.toggle.setAttribute('aria-expanded', 'true'); A.list.append(rowOf(SID)); };
    // 每点一次显示更多多挂 5 个；挂满 25 个时按钮消失
    const moreB = B.list.children[5];
    moreB.click = () => {
      moreB.clicks = (moreB.clicks || 0) + 1;
      const shown = B.list.children.length - 1;
      for (let i = shown; i < Math.min(shown + 5, 25); i += 1) B.list.append(i === 15 ? rowOf(SID) : rowOf('sess_b_' + i));
      if (B.list.children.length - 1 >= 25) moreB.remove();
    };
    const fns = assemble(doc, logs, '{ revealTaskRow, ownerSectionOf, taskRowRendered }');
    return { doc, logs, A, B, C, all, moreB, fns };
  };
  const clicksOf = (h) => ({ a: h.A.toggle.clicks || 0, b: h.moreB.clicks || 0, c: h.C.toggle.clicks || 0, all: h.all.clicks || 0 });

  // 1) 行已经在页面里：什么都不点
  let h = mk();
  h.B.list.append(rowOf(SID));
  let r = await h.fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-b', indexed: true });
  assert(r === true && JSON.stringify(clicksOf(h)) === '{"a":0,"b":0,"c":0,"all":0}' && h.logs.length === 0,
    '行已经显示出来：不点任何东西，也不写记录（实际 ' + JSON.stringify({ r, clicks: clicksOf(h), logs: h.logs.length }) + '）');

  // 2) 不知道它属于哪个分区（宿主没带）：不去展开任何东西
  h = mk();
  for (const owner of [undefined, null, {}, { sessionId: SID }]) {
    r = await h.fns.revealTaskRow(SID, owner);
    assert(r === false && JSON.stringify(clicksOf(h)) === '{"a":0,"b":0,"c":0,"all":0}' && h.logs.length === 0,
      '不知道属于哪个分区（' + JSON.stringify(owner) + '）：不展开任何项目（实际 ' + JSON.stringify({ r, clicks: clicksOf(h) }) + '）');
  }

  // 3) 项目折着：只展开它，别的项目、“全部展开”都不碰
  h = mk();
  const undoA = [];
  r = await h.fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-a', indexed: true }, 'failure', undoA);
  assert(r === true, '项目折着：展开它之后会话的行出来了（实际 ' + JSON.stringify(r) + '）');
  // 动过的侧栏记在这一次操作的清单里（第四个参数 undo），这一次结束时由调用方按它收回原样
  assert(undoA.length === 1 && undoA[0].key === 'p-a' && undoA[0].wasOpen === false, '展开的改动记进这一次的清单（实际 ' + JSON.stringify(undoA) + '）');
  assert(clicksOf(h).a === 1 && clicksOf(h).b === 0 && clicksOf(h).c === 0 && clicksOf(h).all === 0, '只点了它所在项目的标题（实际 ' + JSON.stringify(clicksOf(h)) + '）');
  assert(h.A.toggle.getAttribute('aria-expanded') === 'true' && h.C.toggle.getAttribute('aria-expanded') === 'false', '展开后它所在的项目是开着的，别的项目还是折着');
  assert(h.logs.length === 1 && /侧栏: 展开了它所在的项目/.test(h.logs[0].result) && h.logs[0].sessionId === SID && h.logs[0].path === 'in-page',
    '侧栏的样子变了：写一条记录（实际 ' + JSON.stringify(h.logs) + '）');

  // 4) 项目开着、会话排在“显示更多”后面：只点它自己的“显示更多”，点到会话出来为止
  h = mk();
  r = await h.fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-b', indexed: true });
  assert(r === true, '点了 3 次显示更多之后会话的行出来了（实际 ' + JSON.stringify(r) + '）');
  assert(clicksOf(h).a === 0 && clicksOf(h).b === 3 && clicksOf(h).c === 0 && clicksOf(h).all === 0, '只点了它所在分区的显示更多（实际 ' + JSON.stringify(clicksOf(h)) + '）');
  assert(h.logs.length === 1 && h.logs[0].result === '侧栏: 点了 3 次“显示更多”', '记录里写明点了几次（实际 ' + JSON.stringify(h.logs.map((l) => l.result)) + '）');
  // 再调一次：行已经在页面里，不再点
  r = await h.fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-b', indexed: true });
  assert(r === true && clicksOf(h).b === 3 && h.logs.length === 1, '行出来之后再调：不再点，也不再写记录');

  // 5) 项目折着、会话还排在“显示更多”后面：先展开，再点显示更多。
  //    展开后界面重画、分区换成了新的节点：后面的显示更多要在新节点上找
  {
    const doc = makeDoc();
    const logs = [];
    const D = mkSection(doc, { 'data-project-id': 'p-d' }, { open: false });
    mkSection(doc, { 'data-project-id': 'p-c2' }, { open: false });
    const D2 = mkSection(doc, {}, { open: null }); // 只为拿一个新节点，下面替换进去；先从页面里拿掉
    doc.roots.pop();
    let moreClicks = 0;
    D.toggle.click = () => {
      D.toggle.clicks = 1;
      const i = doc.roots.indexOf(D.sec);
      doc.roots.splice(i, 1, D2.sec);
      D2.sec.setAttribute('data-project-id', 'p-d');
      const more = mkMore();
      D2.list.append(rowOf('sess_d_0'), more);
      more.click = () => {
        moreClicks += 1;
        if (moreClicks >= 2) D2.list.append(rowOf(SID));
      };
    };
    const fns = assemble(doc, logs, '{ revealTaskRow }');
    r = await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-d', indexed: true });
    assert(r === true && moreClicks === 2 && logs.length === 1 && logs[0].result === '侧栏: 展开了它所在的项目、点了 2 次“显示更多”' && doc.roots[1].children[0].clicks === undefined,
      '展开后分区换了节点：显示更多是在新节点上点的，别的项目没动（实际 ' + JSON.stringify({ r, moreClicks }) + '）');
  }

  // 6) 这个会话其实不在那个项目里：会话全部显示完（按钮消失）就停，不无限点；别的项目不碰
  h = mk();
  r = await h.fns.revealTaskRow('sess_nobody', { sessionId: 'sess_nobody', projectId: 'p-b', indexed: true });
  assert(r === false && clicksOf(h).b === 4 && clicksOf(h).a === 0 && clicksOf(h).c === 0,
    '会话全部显示完还是没有它：停手（实际点了 ' + clicksOf(h).b + ' 次，结果 ' + JSON.stringify(r) + '）');
  assert(h.logs.length === 1 && /还是没有这个会话的行/.test(h.logs[0].result), '写一条记录说明没找到（实际 ' + JSON.stringify(h.logs.map((l) => l.result)) + '）');

  // 7) “显示更多”一直都在、会话一直不出来：点满上限就停
  h = mk();
  h.moreB.click = () => { h.moreB.clicks = (h.moreB.clicks || 0) + 1; };
  r = await h.fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-b', indexed: true });
  assert(r === false && clicksOf(h).b === 20, '点满 20 次还没出来就停（实际 ' + clicksOf(h).b + ' 次）');

  // 8) 不属于任何项目的会话（“任务”分区）：只展开这一个分区。分区里任务行上也有带展开状态的
  //    按钮，不能点错成它
  {
    const doc = makeDoc();
    const logs = [];
    const conv = mkSection(doc, { 'data-testid': 'conversation-section' }, { open: false, toggleTestid: null });
    const innerBtn = new FakeEl('button');
    innerBtn.setAttribute('aria-expanded', 'false');
    const otherRow = rowOf('sess_conv_other');
    otherRow.append(innerBtn);
    conv.list.append(otherRow);
    const P = mkSection(doc, { 'data-project-id': 'p-x' }, { open: false });
    conv.toggle.click = () => { conv.toggle.clicks = 1; conv.toggle.setAttribute('aria-expanded', 'true'); conv.list.append(rowOf(SID)); };
    const fns = assemble(doc, logs, '{ revealTaskRow }');
    r = await fns.revealTaskRow(SID, { sessionId: SID, projectId: '', indexed: true });
    assert(r === true && logs.length === 1 && logs[0].result === '侧栏: 展开了“任务”分区' && conv.toggle.clicks === 1 && innerBtn.clicks === undefined && P.toggle.clicks === undefined,
      '“任务”分区里的会话：只展开这一个分区，没点任务行上的按钮，也没碰项目（实际 ' + JSON.stringify({ r, conv: conv.toggle.clicks, inner: innerBtn.clicks }) + '）');
  }

  // 9) 宿主说属于某个项目，页面上没有这个项目的分区：什么都不点
  h = mk();
  r = await h.fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-not-on-page', indexed: true });
  assert(r === false && JSON.stringify(clicksOf(h)) === '{"a":0,"b":0,"c":0,"all":0}' && h.logs.length === 0, '页面上没有这个分区：不点任何东西');

  // 10-1) 最外层“项目”大分区折着：里面的项目分区都不在页面里，先展开它（只放项目标题行
  //      出来），再照常找项目分区。“全部展开/折叠”按钮不碰
  {
    const doc = makeDoc();
    const logs = [];
    const outer = new FakeEl('section');
    outer.setAttribute('data-testid', 'project-section');
    const outerToggle = new FakeEl('button');
    outerToggle.setAttribute('aria-expanded', 'false');
    outer.append(outerToggle);
    const allBtn = new FakeEl('button');
    allBtn.setAttribute('data-testid', 'virtual-project-toggle-all');
    outer.append(allBtn);
    doc.roots.push(outer);
    outerToggle.click = () => {
      outerToggle.clicks = (outerToggle.clicks || 0) + 1;
      outerToggle.setAttribute('aria-expanded', 'true');
      // 大分区展开：项目分区带着它的前 5 行出现在页面里
      mkSection(doc, { 'data-project-id': 'p-a' }, { open: true, rows: [rowOf(SID)] });
    };
    const fns = assemble(doc, logs, '{ revealTaskRow }');
    r = await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-a', indexed: true });
    assert(r === true && outerToggle.clicks === 1 && allBtn.clicks === undefined,
      '最外层“项目”大分区折着：先展开它，会话的行跟着出来了（实际 ' + JSON.stringify({ r, outer: outerToggle.clicks, all: allBtn.clicks }) + '）');
    assert(logs.length === 1 && logs[0].result === '侧栏: 展开了“项目”大分区',
      '记录写明展开了“项目”大分区（实际 ' + JSON.stringify(logs.map((x) => x.result)) + '）');
  }

  // 10) 接进自动切换的两条路：卡死看门狗的自动切换、卡片上的“继续”都把宿主给的归属带进去；
  //     “能不能自动切”不再要求行已经显示出来
  assert(/taskRowRendered\(f\.sessionId\) \|\| canReveal\(f\)/.test(src), '能不能自动切：行没显示出来但知道显示出来的办法时也算能');
  assert(/switched = await switchAndWait\(sid, f, undefined, undo\);/.test(src), '自动切换把失败清单里的那一条交给切换函数，改动记在这一轮自己的清单里');
  assert(/switchAndWait\(task\.sessionId, task, 'inpage-probe', undo\)/.test(src), '卡片上的“跳转任务”和“继续”都把卡片条目交给切换函数，各用各的清单');
  assert(/if \(!\(await revealTaskRow\(sessionId, info, kind, undo\)\)\) return false;/.test(src), '切换函数先让行显示出来，显示不出来就不切');
  assert(!/\brevealUndo\b/.test(src), '不再有所有路共用的一份改动清单：每一路用自己的，互不掺和');
  assert(/const info = owner && \(owner\.projectId \|\| owner\.indexed === true\) \? owner : await ownerInfoOf\(sessionId\);/.test(src),
    '切换函数对没带归属的条目现问宿主');
  assert(!/virtual-project-toggle-all/.test(src), '自动继续里没有“全部展开/折叠”按钮');
  assert((src.match(/section\[data-project-id=/g) || []).length === 2 && !/querySelectorAll\('section\[data-project-id/.test(src),
    '按项目找分区只找说的那一个（归属查询、按记录找回各一处），不遍历所有项目');
  assert(/const why = await continueInPageFromCard\(task, continueTextFor\(cfg\.continueText\)\);/.test(src) && !/走无头继续，不切界面/.test(src),
    '卡片上的“继续”对所有失败会话都切过去发（不再只记一笔）');
  assert(/await restoreSidebar\(sid, undo\);/.test(src), '自动切换一轮结束把侧栏收回原样');
  assert(!/cfg\.inPageAutoSwitch/.test(src), '自动继续不再读旧的“自动切换”开关');
  const host = readSrc('../src/host/helper.mjs');
  assert(/select archived, deleted, project_id from tasks where task_id = \? limit 1/.test(host), '宿主读任务索引时一并读出它属于哪个项目');
  assert(/f\.projectId = taskInfo\.projectId;/.test(host) && /f\.indexed = true;/.test(host), '/ac-stuck 的失败条目带上它属于哪个项目');
  assert(/\[\.\.\.\(Array\.isArray\(r\.failed\) \? r\.failed : \[\]\), \.\.\.\(Array\.isArray\(r\.tasks\) \? r\.tasks : \[\]\)\]/.test(host),
    '悬空任务条目也带会话归属（卡片“跳转任务”“继续”要用）');
});

// 8b-5. 一轮切过去发“继续”结束之后，把为它动过的侧栏收回原样（restoreSidebar）：
// 我们展开的项目折回去；点过“显示更多”、原来就开着的项目折起再展开把行数回到 5，再按
// 原来显示的行数补点几次“显示更多”——折起再展开是回到 5 行的唯一办法（多显示的行数记在
// 任务列表组件自己的状态里，应用包里是 useState）。用户在期间自己动过的项目不碰
run('发完把侧栏收回原样：展开的折回去、多显示的行数缩回原来的行数', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  const FN_NAMES = ['SHOW_MORE_MAX_CLICKS', 'headerToggleOf', 'toggleOf', 'showMoreBtnOf', 'rowsShownOf', 'sectionByKey',
    'noteReveal', 'restoreSidebar', 'switchToTask', 'taskRowRendered', 'ownerSectionOf', 'revealTaskRow'];
  for (const name of FN_NAMES) parts[name] = extractBinding(src, name, mask);
  const missing = Object.keys(parts).filter((k) => !parts[k]);
  if (missing.length) { assert(false, '截取侧栏恢复的函数失败: ' + missing.join(',')); return; }

  const SID = 'sess_restore_target';
  const rowOf = (sid) => {
    const li = new FakeEl('li');
    li.setAttribute('data-task-item-key', '/p:' + sid);
    li.setAttribute('data-testid', 'task-item-' + sid);
    return li;
  };
  // 一个项目分区：一共 total 个会话，目标会话排在第 target 位（0 起），初始多显示 preClicks 次。
  // 折起再展开会把会话列表整个重建——显示的行数回到 5（行数的复原办法）
  const mkProj = (doc, { id, name, sid = SID, open = true, total = 25, target = -1, preClicks = 0 } = {}) => {
    const sec = new FakeEl('section');
    sec.setAttribute('data-project-id', id);
    sec.setAttribute('data-project-name', name);
    const toggle = new FakeEl('button');
    toggle.setAttribute('data-testid', 'virtual-project-toggle');
    sec.append(toggle);
    const list = new FakeEl('div');
    sec.append(list);
    let isOpen = open;
    let l = 5 + 5 * preClicks;
    const build = () => {
      list.children.length = 0;
      if (!isOpen) return;
      for (let i = 0; i < Math.min(l, total); i += 1) list.append(i === target ? rowOf(sid) : rowOf(id + '_' + i));
      if (l < total) {
        const more = new FakeEl('button');
        more.setAttribute('data-task-list-show-more', 'true');
        more.click = () => { l += 5; more.clicks = (more.clicks || 0) + 1; build(); };
        list.append(more);
      }
    };
    toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    toggle.click = () => {
      toggle.clicks = (toggle.clicks || 0) + 1;
      isOpen = !isOpen;
      if (isOpen) l = 5; // 折起再展开：列表重建，行数回到 5
      toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      build();
    };
    build();
    doc.roots.push(sec);
    return { sec, toggle, list, rows: () => list.querySelectorAll('[data-testid^="task-item-"]').length };
  };
  const assemble = (doc, logs) => new Function('document', 'CSS', 'sleep', 'logEntry',
    [FN_NAMES.map((n) => parts[n]).join('\n'), 'return { revealTaskRow, restoreSidebar };'].join('\n'))(
    doc, { escape: (x) => String(x) }, async () => {}, (e) => logs.push(e),
  );

  // 1) 原来就开着、我们点过 1 次“显示更多”（5 → 10 行）：恢复成 5 行
  {
    const doc = makeDoc();
    const logs = [];
    const P = mkProj(doc, { id: 'p-r', name: '演示项目', total: 25, target: 7 });
    // 这次展开动过的侧栏记在这一份清单里，恢复时按它收回
    const undo = [];
    const fns = assemble(doc, logs);
    const r = await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-r', indexed: true }, 'failure', undo);
    assert(r === true && P.rows() === 10, '目标排在第 8 个：点 1 次“显示更多”，显示 10 行（实际 ' + P.rows() + ' 行）');
    await fns.restoreSidebar(SID, undo);
    assert(P.rows() === 5 && P.toggle.getAttribute('aria-expanded') === 'true', '恢复后行数回到 5，项目还开着（实际 ' + P.rows() + ' 行）');
    assert(logs.length === 2 && logs[1].result === '侧栏: 恢复原样（把“演示项目”的会话行缩回 5 行）' && logs[1].kind === 'inpage-probe',
      '恢复也写一条记录（实际 ' + JSON.stringify(logs.map((x) => x.result)) + '）');
  }

  // 2) 用户之前自己点过 1 次“显示更多”（10 行），我们又点了 1 次（15 行）：恢复成 10 行
  {
    const doc = makeDoc();
    const logs = [];
    const P = mkProj(doc, { id: 'p-r', name: '演示项目', total: 25, target: 12, preClicks: 1 });
    // 这次展开动过的侧栏记在这一份清单里，恢复时按它收回
    const undo = [];
    const fns = assemble(doc, logs);
    await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-r', indexed: true }, 'failure', undo);
    assert(P.rows() === 15, '原来 10 行、我们再点 1 次后 15 行（实际 ' + P.rows() + ' 行）');
    await fns.restoreSidebar(SID, undo);
    assert(P.rows() === 10, '恢复后回到用户原来的 10 行（实际 ' + P.rows() + ' 行）');
  }

  // 3) 我们展开的项目（原来折着）：恢复时折回去
  {
    const doc = makeDoc();
    const logs = [];
    const Q = mkProj(doc, { id: 'p-q', name: '折着的项目', open: false, total: 25, target: 1 });
    // 这次展开动过的侧栏记在这一份清单里，恢复时按它收回
    const undo = [];
    const fns = assemble(doc, logs);
    const r = await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-q', indexed: true }, 'failure', undo);
    assert(r === true && Q.toggle.getAttribute('aria-expanded') === 'true', '展开后会话的行出来了');
    await fns.restoreSidebar(SID, undo);
    assert(Q.toggle.getAttribute('aria-expanded') === 'false' && Q.rows() === 0, '恢复后项目折回去了（实际 ' + Q.rows() + ' 行）');
    assert(logs.length === 2 && logs[1].result === '侧栏: 恢复原样（把“折着的项目”折回去了）',
      '记录写明折回去了（实际 ' + JSON.stringify(logs.map((x) => x.result)) + '）');
  }

  // 4) 我们展开过最外层“项目”大分区：恢复时把它折回去
  {
    const doc = makeDoc();
    const logs = [];
    const outer = new FakeEl('section');
    outer.setAttribute('data-testid', 'project-section');
    const outerToggle = new FakeEl('button');
    outerToggle.setAttribute('aria-expanded', 'false');
    outer.append(outerToggle);
    doc.roots.push(outer);
    outerToggle.click = () => {
      const nowOpen = outerToggle.getAttribute('aria-expanded') === 'true';
      if (nowOpen) outerToggle.setAttribute('aria-expanded', 'false');
      else {
        outerToggle.setAttribute('aria-expanded', 'true');
        mkProj(doc, { id: 'p-a', name: '甲项目', total: 25, target: 0 });
      }
    };
    // 这次展开动过的侧栏记在这一份清单里，恢复时按它收回
    const undo = [];
    const fns = assemble(doc, logs);
    const r = await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-a', indexed: true }, 'failure', undo);
    assert(r === true && outerToggle.getAttribute('aria-expanded') === 'true', '外层折着时先展开它');
    await fns.restoreSidebar(SID, undo);
    assert(outerToggle.getAttribute('aria-expanded') === 'false', '恢复后“项目”大分区折回去了');
    assert(logs[logs.length - 1].result === '侧栏: 恢复原样（把“项目”大分区折回去了）',
      '记录写明大分区折回去了（实际 ' + JSON.stringify(logs.map((x) => x.result)) + '）');
  }

  // 5) 用户在期间自己又点了一次“显示更多”：行数和我们放下时对不上，不碰它
  {
    const doc = makeDoc();
    const logs = [];
    const P = mkProj(doc, { id: 'p-r', name: '演示项目', total: 25, target: 7 });
    // 这次展开动过的侧栏记在这一份清单里，恢复时按它收回
    const undo = [];
    const fns = assemble(doc, logs);
    await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-r', indexed: true }, 'failure', undo);
    P.list.children[P.list.children.length - 1].click(); // 用户自己又点了一次“显示更多”
    await fns.restoreSidebar(SID, undo);
    assert(P.rows() === 15, '行数对不上（用户动过）：不碰（实际 ' + P.rows() + ' 行）');
  }

  // 6) 恢复过一次就不再恢复；没动过侧栏时不写记录
  {
    const doc = makeDoc();
    const logs = [];
    const P = mkProj(doc, { id: 'p-r', name: '演示项目', total: 25, target: 7 });
    // 这次展开动过的侧栏记在这一份清单里，恢复时按它收回
    const undo = [];
    const fns = assemble(doc, logs);
    await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-r', indexed: true }, 'failure', undo);
    await fns.restoreSidebar(SID, undo);
    await fns.restoreSidebar(SID, undo);
    assert(logs.length === 2, '第二次恢复没东西可收，也不写记录（实际 ' + logs.length + ' 条）');
  }

  // 8) 每一路用自己的清单：这一路收回时只收自己记下的改动，别的路记下的不受影响。
  //    以前所有路共用模块里的一份清单，自动切换那一轮结束时会把卡片上手动跳转留下的改动也收回去
  {
    const doc = makeDoc();
    const logs = [];
    const SID2 = 'sess_restore_other';
    mkProj(doc, { id: 'p-r', name: '演示项目', total: 25, target: 7 });
    const Q = mkProj(doc, { id: 'p-q', name: '另一个项目', sid: SID2, total: 25, target: 7 });
    const undo = [];
    const fns = assemble(doc, logs);
    const undoA = [];
    const undoB = [];
    await fns.revealTaskRow(SID, { sessionId: SID, projectId: 'p-r', indexed: true }, 'failure', undoA);
    await fns.revealTaskRow(SID2, { sessionId: SID2, projectId: 'p-q', indexed: true }, 'failure', undoB);
    assert(Q.rows() === 10 && undoA.length === 1 && undoB.length === 1, '两路各点过一次“显示更多”，各记各的（实际 ' + Q.rows() + ' 行，清单 ' + undoA.length + '、' + undoB.length + ' 条）');
    await fns.restoreSidebar(SID, undoA);
    assert(Q.rows() === 10 && undoA.length === 0 && undoB.length === 1, '这一路只收回自己清单里的改动，另一路的没动（实际另一个项目 ' + Q.rows() + ' 行）');
    await fns.restoreSidebar(SID2, undoB);
    assert(Q.rows() === 5 && undoB.length === 0, '另一路按自己的清单照样收得回去（实际 ' + Q.rows() + ' 行）');
  }

  // 7) 恢复原样接进了所有四条路：自动切换一轮、卡片上的“继续”、卡片上的“跳转任务”、
  //    救回卡死任务（2026-12-13 用户定的：卡片上手动跳转也折回）
  assert((src.match(/await restoreSidebar\(/g) || []).length === 4,
    '四条路都调恢复原样（实际 ' + (src.match(/await restoreSidebar\(/g) || []).length + ' 处）');
});

// 11. 切回原来打开的会话时，它属于哪个分区是现问宿主的（/ac-task-info）：行已经显示在页面里就不问
run('切回原来打开的会话：它的行不在页面里时，先向宿主问它属于哪个项目', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  for (const name of ['taskRowRendered', 'ownerInfoOf']) parts[name] = extractBinding(src, name, mask);
  if (Object.values(parts).some((p) => !p)) { assert(false, '截取 ownerInfoOf 失败'); return; }
  const calls = [];
  let reply = { ok: true, projectId: 'proj-1' };
  const doc = { querySelector: (sel) => (sel === '[data-testid="task-item-s-shown"]' ? {} : null) };
  const fns = new Function('document', 'rpc',
    [parts.taskRowRendered, parts.ownerInfoOf, 'return { taskRowRendered, ownerInfoOf };'].join('\n'))(
    doc,
    async (path) => { calls.push(path); return reply; },
  );
  let r = await fns.ownerInfoOf('s-shown');
  assert(r === null && calls.length === 0, '行已经显示在页面里：不问宿主');
  r = await fns.ownerInfoOf('s/hidden x');
  assert(calls.length === 1 && calls[0] === '/ac-task-info?sessionId=s%2Fhidden%20x', '行不在页面里：按会话 id 问宿主，id 原样编码（实际 ' + JSON.stringify(calls) + '）');
  assert(JSON.stringify(r) === JSON.stringify({ projectId: 'proj-1', indexed: true }), '宿主说属于 proj-1：拿它当归属（实际 ' + JSON.stringify(r) + '）');
  reply = { ok: true, projectId: '' };
  r = await fns.ownerInfoOf('s-hidden');
  assert(JSON.stringify(r) === JSON.stringify({ projectId: '', indexed: true }), '不属于任何项目：归到“任务”分区（实际 ' + JSON.stringify(r) + '）');
  for (const bad of [{ ok: false }, { ok: false, error: '索引库读不到' }, null]) {
    reply = bad;
    r = await fns.ownerInfoOf('s-hidden');
    assert(r === null, '宿主没查到、没响应：不知道是哪个分区，返回 null（实际 ' + JSON.stringify(r) + '）');
  }
  calls.length = 0;
  assert((await fns.ownerInfoOf('')) === null && calls.length === 0, '没有会话 id 时不问');
});

run('调试 tab：模拟失败按钮开关', async () => {
  const { sanitizeAutoContinueConfig } = await import('../src/host/auto-continue-config.mjs');
  assert(sanitizeAutoContinueConfig({ showSimFailButton: false }).showSimFailButton === false, '开关能保存为关');
  assert(sanitizeAutoContinueConfig({ showSimFailButton: true }).showSimFailButton === true, '开关能保存为开');
  assert(!('showSimFailButton' in sanitizeAutoContinueConfig({})), '没写过不补默认值（由注入层默认显示）');
  const injectSrc = readSrc('../src/inject/features/auto-continue.js');
  assert(/showSimFailButton: true/.test(injectSrc), '注入层默认显示模拟失败按钮');
  assert(/cfg\.showSimFailButton === false/.test(injectSrc), '按钮按配置显示');
  const ui = readSrc('../src/inject/features/settings-dialog.js');
  assert(/devSimFailToggle/.test(ui), '调试 tab 有显示模拟失败按钮的开关');
  // 行序：开发者工具 → 模拟失败开关 → 重载（重载在最后一行）
  const idxTools = ui.indexOf('devToolsRow(),');
  const idxSim = ui.indexOf('simFailToggleRow(),');
  const idxReload = ui.indexOf('L.devReload),');
  assert(idxTools > 0 && idxSim > idxTools && idxReload > idxSim, '调试 tab 里重载在最后一行');
});

run('自动继续：草稿整包摘走、发完放回（不再按静置时间跳过）', () => {
  const acSrcAll = readSrc('../src/inject/features/auto-continue.js');
  // 设置页那一行和默认值都去掉了：注入层不读它，宿主也不保存
  assert(!/draftPromptSec/.test(acSrcAll), '注入层不再有草稿静置秒数');
  assert(!/draftIdle|draftLimit|trackComposerEdits|composerChangedAt/.test(acSrcAll), '注入层不再记草稿静置时间');
  assert(/replaceDraft/.test(acSrcAll), 'sendInPage 支持暂存并还原草稿');
  assert(/async function takeOutDraft\(/.test(acSrcAll) && /async function putBackDraft\(/.test(acSrcAll) && /function parkDraft\(/.test(acSrcAll),
    '有摘走、放回、先存着（切会话时）三个函数');
  const host = readSrc('../src/host/auto-continue-config.mjs');
  assert(/'rhythm', 'draftPromptSec'/.test(host) && !/out\.draftPromptSec/.test(host), '宿主不保存草稿静置秒数，只在迁移旧配置时清掉它');
  const uiSettings = readSrc('../src/inject/features/settings-dialog.js');
  assert(!/acDraftPrompt|draftPromptSec/.test(uiSettings), '设置页不再有“草稿静置多久后也继续”那一行');
});

run('自动继续设置页：没有记录块、没有暂停开关', () => {
  const ui = readSrc('../src/inject/features/settings-dialog.js');
  assert(!/acLogTitle|acLogClear|acLogPathHeadless/.test(ui), '设置页不再有自动继续记录块');
  assert(!/acPaused/.test(ui), '设置页不再有暂停自动继续开关');
  assert(/acRetryFactor/.test(ui), '设置页有倍数输入');
  assert(/acRes\.hooksEnabled === false && acCfg\.enabled !== false/.test(ui) && /L\.acHooksOffHint/.test(ui), 'ZCode 的钩子总开关关着时设置页有提示');
  // 2026-12-16：总开关开着、自动继续也开着，但最近有会话跑完回合时钩子没跟着运行（登记变了要等
  // 会话进程重启才生效）：设置页提示重启 ZCode。两种开关有一个关着就不提示
  assert(/acRes\.hooksEnabled !== false && acRes\.hookStale === true && acCfg\.enabled !== false/.test(ui) && /L\.acHookStaleHint/.test(ui),
    '钩子没跟着回合结束运行时设置页有提示，而且排在“总开关关着”那条之后（两者不同时出现）');
});

run('auto-continue 配置迁移', async () => {
  const hostMod = await import('../src/host/auto-continue-config.mjs');
  const { migrateAutoContinueConfig, sanitizeAutoContinueConfig } = hostMod;

  // 迁移：老配置 → 起步等待和增长倍数两个数字，行为不变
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
  assert(!('rhythm' in r1.cfg), '迁移后不再存节奏档名');
  assert(r1.cfg.custom.startSec === 120 && r1.cfg.custom.factor === 1.3, '迁移保留原来的 120 秒 / 1.3 倍');
  assert(r1.cfg.maxConsecutive === 5, '老 8 次不照搬，用新默认 5');
  assert(r1.cfg.stuckAfterMin === 45, '无关键保留');
  for (const k of ['maxRetries','cooldownBaseSec','continueDelaySec','continueDelayFactor','failedAfterMin','permanentPatterns','transientPatterns']) {
    assert(!(k in r1.cfg), '旧键已删：' + k);
  }
  // 老配置从没写过等待参数（只有 cooldownBaseSec 这种死键）：旧行为来自代码默认
  // 120 秒 ×1.3，迁移必须原样保留，不能静默变成标准档的 ×1.5
  const bare = migrateAutoContinueConfig({ enabled: true, maxRetries: 8, cooldownBaseSec: 10, permanentPatterns: ['billing'] });
  assert(!('rhythm' in bare.cfg), '只有死键的老配置也迁移');
  assert(bare.cfg.custom.startSec === 120 && bare.cfg.custom.factor === 1.3, '没写过等待参数时按老默认 120 秒 ×1.3');
  // 显式写过等待参数时用写过的值
  const explicit = migrateAutoContinueConfig({ continueDelaySec: 90, continueDelayFactor: 2 });
  assert(explicit.cfg.custom.startSec === 90 && explicit.cfg.custom.factor === 2, '显式写过的等待参数原样保留');
  // 老上限很小（1-3）时取老值；老上限大于 3 用新默认
  assert(migrateAutoContinueConfig({ maxRetries: 2 }).cfg.maxConsecutive === 2, '老上限 2 时沿用 2');
  // 1.14.0 存过节奏档名的：按那一档的数字换算，升级后等待时间不变
  const safe = migrateAutoContinueConfig({ enabled: true, rhythm: 'safe', custom: { startSec: 60, factor: 2 }, maxConsecutive: 4 });
  assert(safe.changed === true && !('rhythm' in safe.cfg), '存过节奏档名的配置被迁移');
  assert(safe.cfg.custom.startSec === 300 && safe.cfg.custom.factor === 2 && safe.cfg.maxConsecutive === 4, 'safe 档换算成 300 秒 ×2，别的键不动');
  assert(migrateAutoContinueConfig({ rhythm: 'fast' }).cfg.custom.startSec === 30, 'fast 档换算成 30 秒');
  const own = migrateAutoContinueConfig({ rhythm: 'custom', custom: { startSec: 45, factor: 1.1 } });
  assert(own.cfg.custom.startSec === 45 && own.cfg.custom.factor === 1.1, '自定义档的两个数字是用户自己填的，原样保留');
  const stale = migrateAutoContinueConfig({ enabled: true, custom: { startSec: 20, factor: 1 }, draftPromptSec: 60 });
  assert(stale.changed === true && !('draftPromptSec' in stale.cfg) && stale.cfg.custom.startSec === 20, '只清掉没人读的键，自己填的数字不动');
  // 已经是新结构的配置不再迁移
  const fresh = { enabled: true, custom: { startSec: 60, factor: 2 }, maxConsecutive: 4 };
  const r2 = migrateAutoContinueConfig(fresh);
  assert(r2.changed === false && r2.cfg === fresh, '新结构不动');
  // 空/异常输入
  assert(migrateAutoContinueConfig(null).changed === false, 'null 不迁移');
  assert(migrateAutoContinueConfig({}).changed === false, '空对象不迁移');

  // 收窄：非法值回默认/被丢弃
  const s2 = sanitizeAutoContinueConfig({ rhythm: 'bogus', maxConsecutive: 999, custom: { startSec: -5, factor: 99 }, extraPermanentPatterns: ['a', 1, 'b'] });
  assert(!('rhythm' in s2), '节奏档名不再保存（请求里带了也不写）');
  assert(s2.maxConsecutive === 20, '次数上限收到 20');
  assert(s2.custom.startSec === 0 && s2.custom.factor === 10, '自定义数字收到边界');
  assert(JSON.stringify(s2.extraPermanentPatterns) === '["a","b"]', '追加关键词只留字符串');
  const s3 = sanitizeAutoContinueConfig({ rhythm: 'custom', continueDelaySec: 60 });
  assert(!('rhythm' in s3), 'custom 也不保存（预设已经去掉，设置页直接填两个数字）');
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

// 8b. 宿主拒绝继续 / 继续没跑回合的卡片（cardForRejected + 真实 showNextStuckCard、
// pruneStuckQueue）：失败原因 + 宿主给的原因和办法全文显示；这种卡片不跟失败条目走，
// 会话在卡片弹出之后跑完新回合才撤。只能在窗口里继续的会话（Start Plan）的卡片上，
// “继续”切到那个会话、在它的输入框里发

// 假的右下角卡片，行为照 ui.js 的 showCornerCard / closeCard：同一位置同时只放一张，位置被占就排队；
// 画出来过的卡片关闭时调一次它的 onClose；关闭后马上把排队的卡片弹出来
function mkCornerCards() {
  const mounted = [];
  const queue = [];
  const mount = (card) => { card.el = { card }; card.wasMounted = true; mounted.push(card); };
  const closeCard = (card) => {
    if (card.queued) {
      const i = queue.indexOf(card);
      if (i >= 0) queue.splice(i, 1);
      card.queued = false;
    } else {
      const i = mounted.indexOf(card);
      if (i >= 0) mounted.splice(i, 1);
      card.el = null;
    }
    for (let i = 0; i < queue.length;) {
      if (mounted.length) { i += 1; continue; }
      const next = queue.splice(i, 1)[0];
      next.queued = false;
      mount(next);
    }
    if (card.wasMounted && !card.closeNotified && typeof card.spec.onClose === 'function') {
      card.closeNotified = true;
      card.spec.onClose(card);
    }
  };
  const show = (spec) => {
    const card = { spec, el: null, queued: false, get isOpen() { return Boolean(this.el); }, close() { closeCard(this); }, setDesc(text) { card.spec.desc = text; } };
    if (mounted.length) { queue.push(card); card.queued = true; } else mount(card);
    return card;
  };
  return { show, mounted, queue };
}

run('失败卡片：条目没带会话标题，事后补上时正在显示的卡片重画一次，卡片不会因此消失', async () => {
  const parts = {};
  for (const name of ['cardForRejected', 'redrawStuckCard', 'showNextStuckCard', 'closeStuckCard', 'dequeueStuck', 'kindLabel', 'stuckDesc', 'splitOnPlaceholders']) {
    parts[name] = extractBinding(acSrc, name, acMask);
  }
  if (Object.values(parts).some((p) => !p)) { assert(false, '截取卡片相关函数失败'); return; }
  const L = {
    acCardFailedTitle: '自动继续失败', acCardMore: '（队列中还有 {n} 个）', acCardFailedDesc: '任务名：{title}\n失败原因：{msg}', acCardCapped: '已连续失败 {n} 次',
    acCardKindSubagent: '子代理无响应', acCardKindTurn: '主回合无响应', acCardKindTerminal: '后台任务无响应', acCardKindSep: '、', acCardPartSep: '；',
    acCardTerminalSilent: '{count} 个后台任务已 {mins} 分钟没有回报', acCardSubagentSilent: '{count} 个子代理已 {mins} 分钟没有回报', acCardTurnStalled: '主回合已 {mins} 分钟没有进展',
    acCardStuckDesc: '任务“{title}”：{parts}。', acCardJump: '跳转任务', acCardContinue: '继续', acCardDismiss: '知道了', acInPageSwitchFailed: '没切过去', acCardHeadlessFailed: '没发出去',
  };
  const cards = mkCornerCards();
  const timers = [];
  const acked = [];
  const fns = new Function('showCornerCard', 'rpc', 't', 'taskTitle', 'setTimeout', 'acked',
    ['const rejectedSessions = new Set();', 'const stuckQueue = [];', 'let stuckCard = null;', 'let stuckCardTask = null;', 'const failedShownAt = new Map();',
      'function logEntry() {}', 'async function getConfig() { return {}; }', 'function continueTextFor() { return "继续"; }',
      'async function continueInPageFromCard() { return ""; }', 'async function rescueStuck() { return { ok: true }; }',
      'function markAcked(sid, at) { acked.push(sid + ":" + at); }',
      ...Object.values(parts),
      'return { cardForRejected, showNextStuckCard, closeStuckCard, stuckQueue, get card() { return stuckCard; } };'].join('\n'))(
    cards.show,
    async (path) => (path === '/ac-stuck' ? { ok: true, failed: [{ sessionId: 'sess_a', title: '周报12天' }], tasks: [], completed: [] } : { ok: true }),
    () => L, (sid, title) => title || sid, (fn) => { timers.push(fn); }, acked,
  );
  // “点了发送、90 秒内没有回合”的那种卡片：条目里没带会话标题（宿主事后才查到）
  fns.cardForRejected('sess_a', { sessionId: 'sess_a', failedAt: 'F1', message: '模型繁忙', ageSec: 90 });
  fns.showNextStuckCard();
  assert(cards.mounted.length === 1, '卡片弹出来了');
  const firstCard = cards.mounted[0];
  // 等事后查标题的那次请求回来
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
  assert(fns.stuckQueue.length === 1, '查到标题之后条目还在队列里（实际 ' + fns.stuckQueue.length + ' 条）');
  assert(cards.mounted.length === 1 && fns.card && fns.card.isOpen, '查到标题、卡片重画之后还有一张卡片显示着（实际显示 ' + cards.mounted.length + ' 张）');
  assert(cards.mounted[0] && cards.mounted[0].spec.desc.includes('周报12天'), '重画的卡片说明里带着会话标题（实际 ' + JSON.stringify(cards.mounted[0] && cards.mounted[0].spec.desc) + '）');
  assert(cards.mounted[0] !== firstCard && fns.stuckQueue.length === 1, '重画：换了一张新卡，条目没有出队（实际队列 ' + fns.stuckQueue.length + ' 条）');
  // 用户点右上角的 ×：卡片关掉、条目移出队列，不再弹
  cards.mounted[0].close();
  assert(cards.mounted.length === 0 && fns.stuckQueue.length === 0, '点 × 关掉：条目移出队列');
  fns.showNextStuckCard();
  assert(cards.mounted.length === 0, '点 × 之后不会再弹同一张');
  // 带 title 的条目（宿主失败清单里来的）：不走事后查标题那一步，卡片照常显示
  fns.cardForRejected('sess_b', { sessionId: 'sess_b', failedAt: 'F2', message: '额度用完', ageSec: 90, title: '会话乙' }, '重试也不会好');
  fns.showNextStuckCard();
  assert(cards.mounted.length === 1 && cards.mounted[0].spec.desc.includes('会话乙') && cards.mounted[0].spec.desc.includes('重试也不会好'), '带标题的条目：卡片显示，原因和办法全文显示');
  // “知道了”：卡片关掉、条目移出队列；500 毫秒后那一步发现队列空了，什么都不弹
  const know = cards.mounted[0].spec.actions.find((a) => a.label === '知道了');
  know.onClick();
  assert(cards.mounted.length === 0 && fns.stuckQueue.length === 0, '点“知道了”：卡片关掉，条目移出队列');
  for (const fn of timers.splice(0)) fn();
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
  assert(cards.mounted.length === 0, '队列空了：不再弹');
  assert(acked.length === 0, '没发成、发了没跑起来的卡片：点“知道了”不记“这条报过了”（原因可能是一时的，重开之后还该再弹一次）');
  // 到上限的卡片：点“知道了”和右上角 × 都记下“这条报过了”。这种失败在会话跑完新回合之前一直留在
  // 宿主的清单里，不记的话每过一个重发窗口再弹一张一样的
  fns.stuckQueue.push({ sessionId: 'sess_cap', failedAt: 'FC', taskId: 'sess_cap:FC', failedMsg: '模型繁忙', capped: true, cappedCount: 5, ageSec: 90 });
  fns.showNextStuckCard();
  assert(cards.mounted.length === 1 && cards.mounted[0].spec.desc.includes('\n已连续失败 5 次') && !cards.mounted[0].spec.desc.includes('上限'), '到上限的卡片另起一行写明连续失败次数，不重复写上限（实际 ' + JSON.stringify(cards.mounted[0] && cards.mounted[0].spec.desc) + '）');
  cards.mounted[0].spec.actions.find((a) => a.label === '知道了').onClick();
  assert(acked.includes('sess_cap:FC') && cards.mounted.length === 0 && fns.stuckQueue.length === 0, '到上限的卡片点“知道了”：记下这条报过了，卡片关掉、条目出队');
  fns.stuckQueue.push({ sessionId: 'sess_perm', failedAt: 'FP', taskId: 'sess_perm:FP', failedMsg: '额度用完', permanent: true, ageSec: 90 });
  fns.showNextStuckCard();
  assert(cards.mounted.length === 1 && !cards.mounted[0].spec.actions.some((a) => a.label === '继续'), '永久性错误的卡片没有“继续”按钮');
  cards.mounted[0].close();
  assert(acked.includes('sess_perm:FP') && fns.stuckQueue.length === 0, '右上角 × 关掉的：同样记下这条报过了，条目出队');
  // 同一个会话又来一张（先“没能切过去”，后来“发了没跑起来”）：不排第二张，更新已经在排队的那一条
  fns.cardForRejected('sess_c', { sessionId: 'sess_c', failedAt: 'F3', message: '模型繁忙', ageSec: 90, title: '会话丙' });
  fns.cardForRejected('sess_c', { sessionId: 'sess_c', failedAt: 'F3b', message: '额度用完', ageSec: 100, title: '会话丙' }, '重试也不会好');
  const cs = fns.stuckQueue.filter((q) => q.sessionId === 'sess_c');
  assert(cs.length === 1 && cs[0].failedMsg.includes('额度用完') && cs[0].failedMsg.includes('重试也不会好'), '同一个会话只留一张卡片，内容换成最新的（实际 ' + cs.length + ' 张）');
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

// 8b-3. 往输入框里写字之前（fillComposer），先等输入框真能拿到焦点。
// 2026-12-12 在虚拟屏上的第二实例里实测：切到有的会话之后，会话面板已经换成新会话，输入框还是
// contenteditable="false"，过 1.7 到 2 秒才可编辑、才有焦点（也有不到半秒就换完的）。窗口内发送
// 只等 800 毫秒就去写，写不进任何地方，报“输入框写不进去”。拿不到焦点时不能接着写：全选删除和
// 插入文字作用在当前有焦点的那一处。时间由测试推进
run('往输入框里写字之前，先等输入框真能拿到焦点：只读的那一会儿不写，最多等 10 秒', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  for (const name of ['INPUT_SEL', 'COMPOSER_FOCUS_WAIT_MS', 'fillComposer']) parts[name] = extractBinding(src, name, mask);
  if (Object.values(parts).some((p) => !p)) { assert(false, '截取 fillComposer 失败'); return; }
  const SEL_INPUT = /'([^']+)'/.exec(parts.INPUT_SEL)[1];
  // aEditableAt / bEditableAt：页面上原来那个输入框（a）、后来换上的输入框（b）在进入函数之后
  // 第几毫秒才可编辑、才拿得到焦点（Infinity = 一直只读）；swapAt：第几毫秒 a 换成 b；
  // focusBroken：输入框可编辑但 focus() 不起作用
  const fill = async ({ aEditableAt = 0, bEditableAt = 0, swapAt = null, focusBroken = false } = {}) => {
    const start = 5000000;
    const clock = { now: start };
    const since = () => clock.now - start;
    const doc = { activeElement: null };
    const calls = [];
    const mkInput = (label, editableAt) => ({
      label,
      text: '',
      events: [],
      getAttribute: (n) => (n === 'contenteditable' ? (since() >= editableAt ? 'true' : 'false') : null),
      get textContent() { return this.text; },
      focus() { if (!focusBroken && since() >= editableAt) doc.activeElement = this; },
      dispatchEvent(e) { this.events.push(e.type); },
    });
    const inputA = mkInput('a', aEditableAt);
    const inputB = mkInput('b', bEditableAt);
    doc.querySelector = (sel) => (sel !== SEL_INPUT ? null : swapAt !== null && since() >= swapAt ? inputB : inputA);
    const sel = { ranges: [], removeAllRanges() { this.ranges = []; }, addRange(r) { this.ranges.push(r); } };
    doc.createRange = () => ({ selectNodeContents(el) { this.el = el; } });
    doc.execCommand = (cmd, _show, value) => {
      calls.push({ at: since(), cmd, on: sel.ranges[0] && sel.ranges[0].el ? sel.ranges[0].el.label : '' });
      if (cmd === 'insertText' && doc.activeElement) doc.activeElement.text = value;
      return true;
    };
    const fn = new Function('document', 'getSelection', 'sleep', 'InputEvent',
      [parts.INPUT_SEL, parts.COMPOSER_FOCUS_WAIT_MS, parts.fillComposer, 'return fillComposer;'].join('\n'))(
      doc,
      () => sel,
      async (ms) => { clock.now += ms; },
      class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    );
    const ok = await fn('继续');
    return { ok, elapsed: since(), calls, textA: inputA.text, textB: inputB.text };
  };
  // 输入框一上来就能写：不等，直接写
  let r = await fill();
  assert(r.ok === true && r.elapsed === 0 && r.textA === '继续', '输入框一上来就能写：不等，字写进去了（实际 ' + JSON.stringify(r) + '）');
  // 切过去之后输入框先只读 2 秒：这 2 秒里一个字都不动，等到能写了再写
  r = await fill({ aEditableAt: 2000 });
  assert(r.ok === true && r.elapsed === 2000 && r.textA === '继续', '输入框 2 秒后才可编辑：等到 2 秒时写进去（实际等了 ' + r.elapsed + ' 毫秒，结果 ' + JSON.stringify(r) + '）');
  assert(r.calls.length === 2 && r.calls.every((c) => c.at >= 2000 && c.on === 'a'), '只读的那一会儿没有做任何删除或插入，之后的全选、插入都落在这个输入框上（实际 ' + JSON.stringify(r.calls) + '）');
  // 一直只读（比如这个会话的模型在当前环境里用不了）：最多等 10 秒，报写不进去，不动任何地方
  r = await fill({ aEditableAt: Infinity });
  assert(r.ok === false && r.elapsed === 10000 && r.calls.length === 0, '一直拿不到焦点：等满 10 秒就报写不进去，期间没有删除或插入（实际 ' + JSON.stringify(r) + '）');
  // 可编辑但 focus() 不起作用：同样不写
  r = await fill({ focusBroken: true });
  assert(r.ok === false && r.calls.length === 0, '输入框拿不到焦点时不往别处写（实际 ' + JSON.stringify(r.calls) + '）');
  // 等的过程中输入框换了节点：认新的那个，字写进新节点
  r = await fill({ aEditableAt: Infinity, bEditableAt: 0, swapAt: 1500 });
  assert(r.ok === true && r.elapsed === 1500 && r.textB === '继续' && r.textA === '' && r.calls.every((c) => c.on === 'b'),
    '等的过程中输入框换了节点：换上的那个能写了就写它（实际 ' + JSON.stringify(r) + '）');
});

// 8b-4. 点发送之前（clickSend）每一轮先核对输入框里的字。
// 2026-12-12 在虚拟屏上的第二实例里实测：切到一个这次启动后还没打开过的会话，输入框能写之后
// 写进去的字，会在应用把输入框整个换成新的那一刻没了（切过去 3.4 到 4.3 秒，新输入框是空的）。
// 所以：字没了就再写，最多 3 次；字变成了别的内容就不点——点下去发出去的是别人的字。
// 时间由测试推进，fillComposer 换成替身（只记下第几毫秒写了什么）
run('点发送之前每一轮先核对输入框里的字：被清空了就再写，变成了别的内容就不点', async () => {
  const src = readSrc('../src/inject/features/auto-continue.js');
  const mask = makeMask(src);
  const parts = {};
  for (const name of ['INPUT_SEL', 'SEND_SEL', 'SEND_REFILL_MAX', 'SEND_REFILL_FOCUS_WAIT_MS', 'clickSend']) {
    parts[name] = extractBinding(src, name, mask);
  }
  if (Object.values(parts).some((p) => !p)) { assert(false, '截取 clickSend 失败'); return; }
  const SEL_INPUT = /'([^']+)'/.exec(parts.INPUT_SEL)[1];
  const SEL_SEND = /'([^']+)'/.exec(parts.SEND_SEL)[1];
  // wipeAt：应用在第几毫秒把输入框清空（可以有好几次）；otherAt：第几毫秒换成别的内容；
  // enableAt：发送按钮第几毫秒起可点（输入框空着时照例不可点）；refillOk：替身写不写得进去；
  // text：一上来输入框里的字
  const send = async ({ wipeAt = [], otherAt = null, enableAt = 0, refillOk = true, text = '继续' } = {}) => {
    const start = 5000000;
    const clock = { now: start };
    const since = () => clock.now - start;
    const input = { textContent: text };
    const sendBtn = {
      clicks: 0,
      get disabled() { return since() < enableAt || !input.textContent.trim(); },
      click() { this.clicks += 1; },
    };
    const applied = [];
    const apply = () => {
      for (const t of wipeAt) {
        if (since() >= t && !applied.includes('w' + t)) { applied.push('w' + t); input.textContent = ''; }
      }
      if (otherAt !== null && since() >= otherAt && !applied.includes('o')) {
        applied.push('o');
        input.textContent = '用户自己没发出去的草稿';
      }
    };
    const writes = [];
    const fn = new Function('document', 'sleep', 'fillComposer',
      [parts.INPUT_SEL, parts.SEND_SEL, parts.SEND_REFILL_MAX, parts.SEND_REFILL_FOCUS_WAIT_MS, parts.clickSend, 'return clickSend;'].join('\n'))(
      { querySelector: (sel) => { apply(); return sel === SEL_INPUT ? input : sel === SEL_SEND ? sendBtn : null; } },
      async (ms) => { clock.now += ms; apply(); },
      async (t, waitMs) => {
        writes.push({ at: since(), waitMs, text: t });
        if (!refillOk) return false;
        input.textContent = t;
        return true;
      },
    );
    const r = await fn('继续');
    return { ...r, elapsed: since(), clicks: sendBtn.clicks, writes, text: input.textContent };
  };
  // 字在、按钮可点：马上点
  let r = await send();
  assert(r.outcome === 'clicked' && r.elapsed === 0 && r.clicks === 1 && r.refills === 0, '字在、按钮可点：马上点（实际 ' + JSON.stringify(r) + '）');
  // 字在、按钮要过 3 秒才可点（会话的模型还没解析出来）：不重写，等到可点再点
  r = await send({ enableAt: 3000 });
  assert(r.outcome === 'clicked' && r.elapsed === 3200 && r.clicks === 1 && r.refills === 0 && r.writes.length === 0,
    '字在、按钮 3 秒后可点：不重写，等到可点再点（实际 ' + JSON.stringify(r) + '）');
  // 写进去的字在 1.5 秒被应用清空（输入框被整个换掉）：再写一次，按钮可点后点下去
  r = await send({ wipeAt: [1500], enableAt: 2000 });
  assert(r.outcome === 'clicked' && r.refills === 1 && r.clicks === 1 && r.text === '继续' && r.elapsed === 2000
    && r.writes.length === 1 && r.writes[0].text === '继续' && r.writes[0].waitMs === 2000,
    '字被清空：再写一次（等输入框能拿到焦点最多 2 秒），按钮可点后点下去（实际 ' + JSON.stringify(r) + '）');
  // 字被清空后换成了别的内容，按钮也可点：不点。点下去发出去的是别人的字
  r = await send({ otherAt: 0 });
  assert(r.outcome === 'draft' && r.clicks === 0 && r.writes.length === 0 && r.text === '用户自己没发出去的草稿',
    '输入框里的字是别的内容：不点发送，也不重写（实际 ' + JSON.stringify(r) + '）');
  r = await send({ wipeAt: [0], otherAt: 400, enableAt: 800 });
  assert(r.outcome === 'draft' && r.clicks === 0 && r.refills === 1, '重写之后字又变成了别的内容：同样不点（实际 ' + JSON.stringify(r) + '）');
  // 一次又一次被清空：最多再写 3 次，之后不再写，也不点（按钮要到第 7 秒才可点，等不到）
  r = await send({ wipeAt: [1500, 1700, 1900, 2100], enableAt: 7000 });
  assert(r.outcome === 'no-send' && r.refills === 3 && r.writes.length === 3 && r.clicks === 0 && r.elapsed === 6000,
    '反复被清空：最多再写 3 次，等满 6 秒报发送按钮不可点（实际 ' + JSON.stringify(r) + '）');
  // 按钮一直不可点（这个会话的模型在当前环境里用不了）：不重写，等满 6 秒
  r = await send({ enableAt: Infinity });
  assert(r.outcome === 'no-send' && r.elapsed === 6000 && r.clicks === 0 && r.writes.length === 0, '按钮一直不可点：等满 6 秒（实际 ' + JSON.stringify(r) + '）');
  // 清空之后一直写不进去（新输入框只读）：按尝试次数计，3 次之后不再试，不会一轮一轮等到 150 秒
  r = await send({ wipeAt: [1500], refillOk: false, enableAt: 7000 });
  assert(r.outcome === 'no-send' && r.refills === 0 && r.writes.length === 3 && r.writes.every((w) => w.waitMs === 2000)
    && r.elapsed === 6000, '写不进去也算一次尝试，最多 3 次（实际 ' + JSON.stringify(r) + '）');
  // 字的两头有空白：算同一句
  r = await send({ text: '  继续 \n' });
  assert(r.outcome === 'clicked' && r.clicks === 1, '字的两头有空白也算刚写的那句（实际 ' + JSON.stringify(r) + '）');
});


// 8c. 卡死看门狗（stuckTick，每 60 秒一轮）。2026-12-14 改的几处：自动继续关着时不向宿主要清单
//（宿主要为它读运行日志、查会话库）；归档、删除过的会话跳过，排在判永久性错误、到上限之前；
// 到上限的卡片同一次失败只排一张，用户点过“知道了”的不再弹；启动时没读到“点过知道了”的
// 清单就先不判失败会话。宿主的回答、继续那几步都换成替身，只看门狗自己的判断
run('卡死看门狗：关着时不查清单；归档、删除过的会话跳过；到上限的卡片同一次失败只排一张', async () => {
  const names = ['stuckTick', 'isCappedHandled', 'ackKey', 'noteSkipOnce', 'pruneSkipNoted'];
  const parts = {};
  for (const n of names) parts[n] = extractBinding(acSrc, n, acMask);
  if (Object.values(parts).some((p) => !p)) { assert(false, '截取卡死看门狗相关函数失败'); return; }
  const FIVE_MIN = 5 * 60 * 1000;
  const mk = (opt = {}) => {
    const env = { calls: [], logs: [], queue: [], cards: [], current: [], switched: [] };
    const res = opt.res || { ok: true, tasks: [], failed: [], completed: [], started: [] };
    const cfg = { enabled: opt.enabled !== false, stuckAfterMin: 10, maxConsecutive: 5, resendAfterMin: 5, continueText: '继续' };
    const state = opt.state || { sessions: {}, unlimited: [] };
    const failedShownAt = new Map();
    const f = new Function('getConfig', 'rpc', 'rejectedSessions', 'inPageAway', 'lastReset', 'DEFAULTS', 'stuckShown', 'stuckQueue', 'skipNoted',
      'resendAfterMs', 'failedShownAt', 'stoppedByUs', 'activeSessionId', 'document', 'isNoRetryFailure', 'isPermanentHandled',
      'notePermanentHandled', 'permanentShown', 'permanentNotedAt', 'fetchState', 'taskRowRendered', 'canReveal', 'isBusy', 'isPermanent',
      'isPermanentStatus', 'rhythmOf', 'delayFor', 'continueTextFor', 'continueInCurrentWindow', 'pendingCardFor', 'continueInPageBySwitch',
      'cardForRejected', 'showNextStuckCard', 'logEntry', 'pruneStuckQueue', 'stuckCardBox', 't',
      ['let ackedLoaded = ' + JSON.stringify(opt.ackPending !== true) + ';',
        'const ackedFailures = new Set(' + JSON.stringify(opt.acked || []) + ');',
        'async function loadAckedFailures() { ' + (opt.ackFail ? 'throw new Error("宿主没响应");' : 'ackedLoaded = true;') + ' }',
        'const cappedShown = new Set();', 'let stuckCard = stuckCardBox.v;',
        ...names.map((n) => parts[n]),
        '\nreturn { stuckTick, cappedShown };'].join('\n'))(
      async () => cfg,
      async (path, o) => {
        env.calls.push(path + (o && o.body && o.body.op ? ':' + o.body.op : ''));
        return path === '/ac-stuck' ? res : path === '/ac-state' ? state : { ok: true };
      },
      new Set(), new Set(), new Map(), { stuckAfterMin: 10, maxConsecutive: 5 }, new Set(), env.queue, new Set(),
      () => FIVE_MIN, failedShownAt, () => false, () => 'sess_me', { querySelector: () => null }, () => false, () => false,
      () => {}, new Set(), new Map(), async () => state, () => true, () => false, () => false, () => Boolean(opt.permanent),
      () => false, () => ({ startSec: 0 }), () => 0, () => '继续',
      async (f2, o) => { env.current.push(f2.sessionId); },
      () => null,
      async (f2, o) => { env.switched.push(f2.sessionId); return 'done'; },
      (sid, f2, reason) => { env.cards.push([sid, reason]); env.queue.push({ ...f2, sticky: true, taskId: 'rejected:' + sid }); },
      () => {}, (e) => env.logs.push(e), () => false, { v: null }, () => zhDict);
    return { f, env, failedShownAt };
  };
  const gone = { quietSec: 99999, ageSec: 99999 };
  // 1) 自动继续关着：不向宿主要清单
  let h = mk({ enabled: false });
  await h.f.stuckTick();
  assert(h.env.calls.length === 0, '关着：不向宿主要清单（实际请求了 ' + h.env.calls.join() + '）');
  // 2) 启动时没读到“点过知道了”的清单（宿主没响应）：这一轮先不判失败会话
  const cappedRes = { ok: true, tasks: [], failed: [{ sessionId: 'sess_bg', failedAt: 'FB', message: '普通失败', quietSec: 99999, title: '后台任务' }], completed: [], started: [] };
  const cappedState = { sessions: { sess_bg: { failures: 5, lastAt: 0 } }, unlimited: [] };
  h = mk({ ackPending: true, ackFail: true, res: cappedRes, state: cappedState });
  await h.f.stuckTick();
  assert(h.env.queue.length === 0, '没读到“点过知道了”的清单：先不判失败会话（实际排了 ' + h.env.queue.length + ' 条）');
  // 3) 归档、删除过的会话：不自动继续也不弹卡。这两个会话已经连续失败 5 次（到上限）、失败文案又是
  //    永久性错误：这两种卡片它也不该弹。悬空任务里归档、删除过的同样不进卡片队列
  h = mk({
    permanent: true,
    res: {
      ok: true,
      tasks: [
        { taskId: 't1', sessionId: 'sess_arch', kind: 'terminal', ageSec: 99999, silenceSec: 99999, archived: true },
        { taskId: 't2', sessionId: 'sess_del', kind: 'terminal', ageSec: 99999, silenceSec: 99999, deleted: true },
        { taskId: 't3', sessionId: 'sess_ok', kind: 'subagent', ageSec: 1200, silenceSec: 1200, title: '周报', projectId: 'p1', indexed: true },
      ],
      failed: [
        { sessionId: 'sess_arch', failedAt: 'FA', message: '额度用完', ...gone, archived: true },
        { sessionId: 'sess_del', failedAt: 'FD', message: '额度用完', ...gone, deleted: true },
      ],
      completed: [], started: [],
    },
    state: { sessions: { sess_arch: { failures: 5 }, sess_del: { failures: 5 } }, unlimited: [] },
  });
  await h.f.stuckTick();
  const notes = () => h.env.logs.filter((l) => /^skip: 会话已/.test(l.result)).map((l) => l.result);
  assert(h.env.queue.length === 1 && h.env.queue[0].sessionId === 'sess_ok', '归档、删除过的会话：不进卡片队列，它们的悬空任务也不进（实际队列 ' + h.env.queue.map((q) => q.sessionId).join() + '）');
  assert(h.env.queue[0].title === '周报' && h.env.queue[0].projectId === 'p1' && h.env.queue[0].indexed === true, '悬空任务的条目带上会话标题和归属（卡片上的“跳转任务”要用）');
  assert(notes().length === 2 && notes().some((x) => /已归档/.test(x)) && notes().some((x) => /已删除/.test(x)), '归档、删除各记一条跳过（实际 ' + JSON.stringify(notes()) + '）');
  assert(!h.env.logs.some((l) => /^card:/.test(l.result)), '归档、删除过的会话：到上限、永久性错误的卡片都不弹');
  await h.f.stuckTick();
  assert(notes().length === 2, '同一次失败的同一种跳过只记一条');
  // 4) 到上限：排一张卡片。过了重发窗口同一张失败再来，不排第二张；用户点过“知道了”的一开始就不排
  h = mk({ res: cappedRes, state: cappedState });
  await h.f.stuckTick();
  const capCards = () => h.env.logs.filter((l) => /到上限/.test(l.result)).length;
  assert(h.env.queue.length === 1 && h.env.queue[0].capped === true && h.env.queue[0].cappedCount === 5 && h.env.queue[0].title === '后台任务' && capCards() === 1, '连续失败到上限：排一张到上限的卡片（带上失败次数）');
  h.failedShownAt.clear(); // 模拟重发窗口已经过去
  await h.f.stuckTick();
  assert(h.env.queue.length === 1 && capCards() === 1 && h.f.cappedShown.has('capped:sess_bg:FB'), '同一次失败只排一张到上限的卡片（实际队列 ' + h.env.queue.length + ' 条）');
  h = mk({ res: cappedRes, state: cappedState, acked: ['sess_bg:FB'] });
  await h.f.stuckTick();
  h.failedShownAt.clear();
  await h.f.stuckTick();
  assert(h.env.queue.length === 0 && capCards() === 0, '用户点过“知道了”的：重载之后也不再弹');
});

// 8d. 卡片队列每轮复核（pruneStuckQueue）：任务已终结、失败条目已消失的条目丢掉；交给用户处理的
// 卡片不跟失败条目走，会话在卡片弹出之后跑完新回合才撤。正在显示的那张按条目本身认
//（stuckCardTask）：队列每轮按悬了多久重排，它不一定排在第一位
run('卡片队列复核：过期的条目丢掉；正在显示的那张按条目本身认，不按它是不是排在第一位', () => {
  const fn = extractBinding(acSrc, 'pruneStuckQueue', acMask);
  assert(!!fn, '截取 pruneStuckQueue');
  const mk = (queue, current) => {
    const card = { closed: 0, close() { this.closed += 1; } };
    return new Function('stuckQueue', 'stuckCardBox', 'stuckCardTaskBox',  'let stuckCard = stuckCardBox.v; let stuckCardTask = stuckCardTaskBox.v;\n' + fn + '\nreturn { pruneStuckQueue };')(queue, { v: card }, { v: current });
  };
  const T = 600;
  const now = Date.now();
  const done = (sessionId, at) => ({ sessionId, completedAt: new Date(at).toISOString() });
  // 1) 悬空任务都已终结：条目丢掉。它正是正在显示的那张（排在第二位）时返回真
  const queue = [{ sessionId: 'sess_a', taskId: 'sess_a:F1', failedMsg: '还在的失败', failedAt: 'F1' },
    { sessionId: 'sess_b', taskId: 'sess_b', taskIds: ['t1'], tasks: [], kinds: ['terminal'], ageSec: 100 }];
  let h = mk(queue, queue[1]);
  let removed = h.pruneStuckQueue({ tasks: [], failed: [{ sessionId: 'sess_a', failedAt: 'F1' }], completed: [] }, T);
  assert(removed === true && queue.length === 1 && queue[0].sessionId === 'sess_a', '任务都已终结：条目丢掉，它是正在显示的那张时返回真（实际 ' + removed + '，队列 ' + queue.map((q) => q.sessionId).join() + '）');
  // 2) 失败条目从宿主清单里消失了：卡片跟着撤；它不是正在显示的那张时返回假
  h = mk(queue, null);
  removed = h.pruneStuckQueue({ tasks: [], failed: [], completed: [] }, T);
  assert(removed === false && queue.length === 0, '失败条目没了：卡片撤掉（实际还剩 ' + queue.length + ' 条）');
  // 3) 悬空任务还在：条目留着，按最新的扫描结果更新
  const q3 = [{ sessionId: 'sess_b', taskId: 'sess_b', taskIds: ['t1', 't2'], tasks: [{ taskId: 't1' }, { taskId: 't2' }], kinds: ['terminal', 'subagent'], ageSec: 100 }];
  h = mk(q3, q3[0]);
  removed = h.pruneStuckQueue({ tasks: [{ taskId: 't1', sessionId: 'sess_b', kind: 'terminal', ageSec: 1500, silenceSec: 1500 }], failed: [], completed: [] }, T);
  assert(removed === false && q3.length === 1 && q3[0].tasks.length === 1 && q3[0].kinds.join() === 'terminal' && q3[0].ageSec === 1500,
    '任务还在：条目留着，按最新的扫描结果更新（实际 ' + JSON.stringify([q3.length, q3[0] && q3[0].kinds, q3[0] && q3[0].ageSec]) + '）');
  // 4) 交给用户处理的卡片：不跟失败条目走；会话在卡片弹出之后跑完新回合才撤
  const q4 = [{ sessionId: 'sess_c', taskId: 'rejected:sess_c', sticky: true, shownAt: now - 1000 }];
  h = mk(q4, q4[0]);
  h.pruneStuckQueue({ tasks: [], failed: [], completed: [] }, T);
  h.pruneStuckQueue({ tasks: [], failed: [], completed: [done('sess_c', now - 5000)] }, T);
  assert(q4.length === 1, '失败条目没了、卡片弹出之前跑完的回合：都不撤');
  removed = h.pruneStuckQueue({ tasks: [], failed: [], completed: [done('sess_c', now)] }, T);
  assert(removed === true && q4.length === 0, '卡片弹出之后会话跑完了新回合：撤掉，它是正在显示的那张时返回真');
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

// 11. ws-running.js 项目根归属：共用路径不点亮别人的项目行，多目录项目
// 的正常提示不丢（截取真实函数跑真实结构）
run('ws-running 项目根归属：共用根不串台，多目录项目照常提示', () => {
  const src = readSrc('../src/inject/features/ws-running.js');
  const mask = makeMask(src);
  const parts = ['projectRootOwnerMap', 'computeActiveProjectPaths'].map((n) => extractBinding(src, n, mask));
  if (!parts.every(Boolean)) { assert(false, '截取项目根归属函数失败'); return; }
  const fns = new Function([...parts, 'return { projectRootOwnerMap, computeActiveProjectPaths };'].join('\n'))();
  const R = (path, primary) => ({ path, primary });

  // 现状数据：galaxy 目录曾被同时登记成 zcode 项目的次根（复现这次误报的条件）
  const galaxy = '/home/njcm/workspaces/my/projects/galaxy-trading-platform';
  const zcodeDir = '/home/njcm/workspaces/my/projects/zcode';
  const dup = [
    { id: 'p-galaxy', name: 'galaxy-trading-platform', roots: [R(galaxy + '/', true)] },
    { id: 'p-zcode', name: 'zcode', roots: [R(galaxy + '/', false), R(zcodeDir + '/', true)] },
  ];
  const { ownerOf, rootsOf } = fns.projectRootOwnerMap(dup);
  assert(ownerOf.get(galaxy) === 'p-galaxy', '共用路径归它的主根项目，不归把它当次根的项目');
  assert(rootsOf.get('p-zcode').length === 1 && rootsOf.get('p-zcode')[0] === zcodeDir,
    '被别的项目当作主根的路径不进本项目的根清单');

  // 复现误报：zcode 目录有会话在跑
  const live = (id) => id === 'run';
  const active = fns.computeActiveProjectPaths(dup, new Map([[zcodeDir, ['run']]]), live);
  assert(active.size === 1 && active.has(zcodeDir),
    'zcode 有任务在跑时只点亮 zcode 自己的目录，不点亮共用的 galaxy 目录');

  // galaxy 自己有任务在跑时仍要亮
  const active2 = fns.computeActiveProjectPaths(dup, new Map([[galaxy, ['run']]]), live);
  assert(active2.size === 1 && active2.has(galaxy), 'galaxy 自己有任务在跑照常点亮');

  // 多目录项目（现状：平陆 5 个根、青岛/日照卡口 2 个根）任一目录有任务，
  // 项目全部根都点亮——原有提示不能丢
  const pl = [
    { id: 'p-pl', name: '平陆', roots: [
      R('/a/chuanzha-monitor/', true), R('/a/daft-detection/', false),
      R('/a/passage-sprv/', false), R('/a/smart-lock/', false), R('/a/zhenjiang/', false),
    ] },
  ];
  const a3 = fns.computeActiveProjectPaths(pl, new Map([['/a/daft-detection', ['run']]]), live);
  assert(a3.size === 5, '多目录项目任一次根有任务，项目全部 5 个根都点亮');
  assert(!fns.computeActiveProjectPaths(pl, new Map([['/a/daft-detection', ['done']]]), (id) => id === 'run').size,
    '多目录项目里没有存活会话时不点亮');

  const qr = [{ id: 'p-qr', name: '青岛/日照卡口', roots: [R('/q/qingdao/', true), R('/q/rizhao/', false)] }];
  const a4 = fns.computeActiveProjectPaths(qr, new Map([['/q/rizhao', ['run']]]), live);
  assert(a4.size === 2, '青岛/日照卡口：日照有任务时两个根都点亮');

  // 非项目工作区（draft 等）不在任何项目的根里，不该点亮项目行
  const a5 = fns.computeActiveProjectPaths(dup, new Map([['/home/njcm/.zcode/workspace/draft-x', ['run']]]), live);
  assert(a5.size === 0, '非项目工作区有任务不点亮任何项目行');

  // 同名项目：键按 id 区分，两个同名项目各自的根不互相覆盖
  const sameName = [
    { id: 'h1-zcode', name: 'zcode', roots: [R('/h1/zcode/', true)] },
    { id: 'h2-zcode', name: 'zcode', roots: [R('/h2/zcode/', true)] },
  ];
  const sn = fns.projectRootOwnerMap(sameName);
  assert(sn.rootsOf.get('h1-zcode')[0] === '/h1/zcode' && sn.rootsOf.get('h2-zcode')[0] === '/h2/zcode',
    '同名项目按 id 分开，各自的根清单不互相覆盖');
  assert(fns.computeActiveProjectPaths(sameName, new Map([['/h1/zcode', ['run']]]), live).size === 1,
    '同名项目之一有任务时只点亮它自己的根');

  // 没有 id 时退回名称键（旧数据/老版本结构），不能整组丢失
  const noId = [{ name: 'solo', roots: [R('/solo/', true)] }];
  assert(fns.projectRootOwnerMap(noId).ownerOf.get('/solo') === 'solo', '没有 id 时退回项目名作键');

  // 同一路径被两个项目都当主根（数据异常）：先出现的为准，后一个不接管
  const twoPrimary = [
    { id: 'a', name: 'A', roots: [R('/shared/', true)] },
    { id: 'b', name: 'B', roots: [R('/shared/', true)] },
  ];
  const tp = fns.projectRootOwnerMap(twoPrimary);
  assert(tp.ownerOf.get('/shared') === 'a' && tp.rootsOf.get('b').length === 0,
    '两个项目都把同一路径当主根时按先出现的归属，后者不接管');

  // isLive 漏传要报错，不能静默当成“全部活跃”点亮所有项目
  let threw = false;
  try { fns.computeActiveProjectPaths(dup, new Map([[zcodeDir, ['run']]])); } catch { threw = true; }
  assert(threw, 'isLive 漏传时报错，不静默点亮所有项目行');

  // 脏数据不抛错：项目/根为 null、roots 不是数组、项目没有 id 也没有名字
  const dirty = [
    null,
    { id: 'ok', name: 'ok', roots: [null, { path: '/ok/', primary: true }] },
    { id: 'bad', name: 'bad', roots: 'oops' },
    { roots: [{ path: '/anon/', primary: true }] },
  ];
  let dirtyOk = true;
  let dirtyOut = null;
  try { dirtyOut = fns.computeActiveProjectPaths(dirty, new Map([['/ok', ['run']], ['/anon', ['run']]]), live); }
  catch { dirtyOk = false; }
  assert(dirtyOk && dirtyOut && dirtyOut.size === 1 && dirtyOut.has('/ok'),
    '脏数据（null 项目/根、roots 非数组、无 id 无名）不抛错，正常项目照常判定');
});


// —— 草稿整包摘走、放回（2026-12-13）——
// 当前会话出错、输入框里有草稿时：发“继续”之前把草稿整包摘走（文字、图片文件、批注、网页元素），
// 发完原样放回；每一类都走应用自己的加入、移除口子。这里截取真实函数，配上假输入框、假 React
// 组件树（钩子里挂着附件仓库、批注清单、网页元素清单）、假附件仓库和真窗口事件（EventTarget）
const AC_DRAFT_CONSTS = ['COMMENT_ADD_EVENT', 'COMMENT_REMOVE_EVENT', 'WEB_ELEMENT_ADD_EVENT', 'WEB_ELEMENT_REMOVE_EVENT',
  'CONTEXT_ROW_SEL', 'ATTACHMENT_REMOVE_SEL', 'COMPOSER_CLEAR_WAIT_MS', 'READD_RETRY_MS', 'READD_WAIT_MS',
  'ROW_SEL', 'INPUT_SEL', 'STOP_SEL', 'TYPING_QUIET_MS'];
const AC_DRAFT_FNS = ['composerHooks', 'composerText', 'readComposerDraft', 'draftHasContent', 'draftUnsupported', 'scopeOf', 'takeOutDraft',
  'PARK_SETTLE_MS', 'PARK_WATCH_MS', 'PARK_VERIFY_MS', 'parkedDrafts', 'parkDraft', 'putBackDraft', 'waitComposerAccepted', 'logDraftBack',
  'unsupportedNoted', 'DRAFT_UNSUPPORTED_NOTE', 'unsupportedNotedKeys', 'noteUnsupported', 'noteUnsupportedOnce', 'interruptReason', 'canContinueInPageNow',
  'clearComposerText', 'countdownInCurrent', 'sendInPage', 'continueInCurrentWindow', 'attemptContinue'];
const acDraftParts = {};
for (const name of [...AC_DRAFT_CONSTS, ...AC_DRAFT_FNS]) acDraftParts[name] = extractBinding(acSrc, name, acMask);
assert(AC_DRAFT_CONSTS.concat(AC_DRAFT_FNS).every((n) => !!acDraftParts[n]),
  '截取草稿相关函数失败: ' + AC_DRAFT_CONSTS.concat(AC_DRAFT_FNS).filter((n) => !acDraftParts[n]).join(','));
const acDraftSrc = (extra) => [
  ...AC_DRAFT_CONSTS.map((n) => acDraftParts[n]),
  ...AC_DRAFT_FNS.filter((n) => !(extra.skip || []).includes(n)).map((n) => acDraftParts[n]),
  'let inPageLock = false;', 'let inflight = false;', 'const failedShownAt = new Map();', 'let parkedTimer = 0;', ...(extra.more || []),
  'return { ' + extra.ret.join(', ') + ' };'].join('\n');
// 倒计时卡上的“为什么打扰”等文案取自语言文件（t()）：沙盒里用中文那一套
const AC_T = () => zhDict;
const AC_DRAFT_ARGS = ['document', 'window', 'Date', 'sleep', 'setInterval', 'clearInterval', 'activeSessionId', 'fillComposer', 'logEntry', 'Node',
  'waitComposerSettled', 'clickSend', 'lastKeyAt', 'inDraftView', 't'];
// 第七个参数 pendingCardFor：源码里 2026-12-14 从 inPageCardFor 改的名，参数名要跟着改
const AC_ATTEMPT_ARGS = ['getConfig', 'fetchState', 'isBusy', 'delayFor', 'rhythmOf', 'TRUNCATION_LIMIT', 'pendingCardFor', 'cardForRejected',
  'showNextStuckCard', 'isTrailing', 'brokenTail', 'rejectedSessions', 'resendAfterMs', 'showSwitchCountdown', 'sessionNameOf', 'settleInPage', 'DEFAULTS', 'rpc', 'cachedAtBox'];

// 假 React 组件树：fiber.return 链 + memoizedState 钩子链（真实组件里这几个对象藏在数组、嵌套对象里）
const hookListOf = (states) => {
  let head = null;
  let prev = null;
  for (const s of states) {
    const h = { memoizedState: s, next: null };
    if (prev) prev.next = h; else head = h;
    prev = h;
  }
  return head;
};

// 一套“输入区 + 组件树 + 应用的事件监听”。应用那边的反应按读应用包得到的行为来模拟：
// 移除批注时把清单里的去掉、并调用“通知来源”；加入批注时事件可取消、接住就 preventDefault，按 id 去重；
// 图片文件走附件仓库的方法；每次状态变完组件“重新画一遍”，钩子里的对象换成新的（旧的里留着旧清单）
function mkDraftWorld(opt = {}) {
  const env = {
    calls: [], logs: [], active: opt.active ?? 'sess_a', stop: false, extraRow: false, rows: 3, rowsAfter: false, fillOk: true, inputGone: false,
    click: { outcome: 'clicked', refills: 0 }, clock: { now: 1_000_000 }, intervals: [], card: 'switch', trailing: true,
    editor: null, wipeAt: null, wipeText: '', clearAt: null, commentAddOff: false,
  };
  const calls = env.calls;
  const clock = env.clock;
  const fakeDate = { now: () => clock.now };
  const fakeSleep = async (ms) => {
    clock.now += ms;
    if (env.wipeAt !== null && clock.now >= env.wipeAt) { env.wipeAt = null; env.editor.text = env.wipeText; env.editor.sync(); }
    if (env.clearAt !== null && clock.now >= env.clearAt) { env.clearAt = null; env.editor.text = ''; env.editor.sync(); }
  };
  const fakeSetInterval = (fn, ms) => { env.intervals.push({ fn, ms, cleared: false }); return env.intervals.length; };
  const fakeClearInterval = (id) => { if (env.intervals[id - 1]) env.intervals[id - 1].cleared = true; };
  const holder = { att: null, cmt: null, web: null, sink: null };
  // 应用内部的附件仓库状态：所有附件仓库对象上的方法都作用在这份状态上（旧对象上的方法照样有效），
  // 对象上的 attachments 是它画出来那一刻的快照
  const attStore = { list: (opt.attachments || []).slice() };
  // 组件重新画一遍：三个清单对象换成新的（旧的留着旧清单）
  const rerender = () => {
    const attList = attStore.list;
    const cmtList = holder.cmt ? holder.cmt.contexts : (opt.comments || []).slice();
    const webList = holder.web ? holder.web.contexts : (opt.webElements || []).slice();
    holder.att = {
      scopeKey: 'ws|sess_a', attachments: attList, hasAttachments: attList.length > 0,
      removeAttachment(id) { calls.push(['removeAttachment', id]); attStore.list = attStore.list.filter((a) => a.id !== id); rerender(); },
      clearAttachments() { calls.push(['clearAttachments']); attStore.list = []; rerender(); },
      restoreDraftAttachments(list) {
        calls.push(['restoreDraftAttachments', list]);
        if (opt.restoreThrows) throw new Error('restore boom');
        attStore.list = list.map((x, i) => ({ ...x, id: 'new' + i + '-' + x.id }));
        rerender();
      },
      prepareForSend() { return null; },
    };
    holder.cmt = { contexts: cmtList, hasContexts: cmtList.length > 0, removeContext() {}, clearContexts() {}, getContexts() { return this.contexts; } };
    holder.web = { contexts: webList, hasContexts: webList.length > 0, removeContext() {}, clearContexts() {}, removeSentContexts() {} };
    if (!holder.sink) holder.sink = { current: { onContextRemoved() { calls.push(['notifySource']); }, requestFocus() {} } };
  };
  const WS = '/ws/a';
  const c1 = () => ({ id: 'c1', workspacePath: WS, workspaceIdentity: 'wsid', sourcePath: 'a.js', sourceTitle: 'a.js', selectedText: 'x', comment: '批注一', startLine: 1, endLine: 2 });
  const w1 = () => ({ id: 'w1', workspacePath: WS, pageUrl: 'https://x.test/', pageTitle: '页面', tagName: 'DIV', capturedAt: 1, text: '元素' });
  const a1 = () => ({ id: 'a1', filename: 'a.png', mimeType: 'image/png', sizeBytes: 3, file: { name: 'a.png' }, uploadStatus: 'ready' });
  env.defaults = { WS, c1, w1, a1 };
  const win = new EventTarget();
  const same = (rec, x) => x.id === rec.id && x.workspacePath === rec.workspacePath;
  win.addEventListener('zcode:code-comment-remove-from-chat', (e) => {
    calls.push(['evt:comment-remove', e.detail]);
    if (opt.commentRemoveOff) return; // 应用没在监听：清单不变
    const before = holder.cmt.contexts;
    const after = before.filter((x) => !same(e.detail, x));
    if (after.length !== before.length) {
      holder.cmt.contexts = after;
      const sink = holder.sink;
      rerender();
      sink.current.onContextRemoved(e.detail); // 应用：批注被移除时通知来源
    }
  });
  win.addEventListener('zcode:code-comment-add-to-chat', (e) => {
    calls.push(['evt:comment-add', e.detail]);
    if (env.commentAddOff) return; // 没在监听：不接、不 preventDefault
    e.preventDefault();
    const rec = { ...e.detail };
    const i = holder.cmt.contexts.findIndex((x) => x.id === rec.id);
    holder.cmt.contexts = i < 0 ? [...holder.cmt.contexts, rec] : holder.cmt.contexts.map((x, n) => (n === i ? rec : x));
    rerender();
  });
  win.addEventListener('zcode:web-element-context-remove-from-chat', (e) => {
    calls.push(['evt:web-remove', e.detail]);
    holder.web.contexts = holder.web.contexts.filter((x) => x.id !== e.detail.id);
    rerender();
  });
  win.addEventListener('zcode:web-element-context-add-to-chat', (e) => {
    calls.push(['evt:web-add', e.detail]);
    e.preventDefault();
    const rec = { ...e.detail };
    const i = holder.web.contexts.findIndex((x) => x.id === rec.id);
    holder.web.contexts = i < 0 ? [...holder.web.contexts, rec] : holder.web.contexts.map((x, n) => (n === i ? rec : x));
    rerender();
  });
  // 排在最前面、想骗过扫描的东西：类实例（编辑器那样的大对象）、React 元素、DOM 节点都不能被当成附件仓库、批注清单
  class FakeEditor {}
  class FakeNode {}
  const decoyEditor = new FakeEditor();
  Object.assign(decoyEditor, { attachments: [], prepareForSend() {}, removeAttachment() {}, contexts: [], getContexts() {}, removeSentContexts() {} });
  const decoyElement = { $$typeof: Symbol('react.element'), attachments: [], prepareForSend() {}, removeAttachment() {}, contexts: [], getContexts() {}, removeSentContexts() {} };
  const decoyNode = new FakeNode();
  Object.assign(decoyNode, { attachments: [], prepareForSend() {}, removeAttachment() {} });
  rerender();
  const states = [decoyEditor, decoyElement, decoyNode, { nested: [{ deep: { box: holder } }] }];
  const fiber = { memoizedState: hookListOf(states), return: null };
  // 假编辑器：应用挂在输入框节点上的接口（读文字、读写编辑器内容）
  const editor = { text: opt.text ?? '' };
  env.editor = editor;
  editor.sync = () => { editor.json = JSON.stringify({ root: { children: [{ text: editor.text }] } }); };
  editor.sync();
  const input = new FakeEl('div');
  input.setAttribute('data-testid', 'v4-composer-input');
  Object.defineProperty(input, 'textContent', { get: () => editor.text, configurable: true });
  Object.defineProperty(input, 'innerText', { get: () => editor.text, configurable: true });
  input.__zcodeLexicalInputE2E = {
    getText: () => editor.text,
    setText: (t) => {
      calls.push(['setText', t]);
      if (opt.setTextThrows) throw new Error('setText boom');
      editor.text = t;
      editor.sync();
    },
    getEditorState: () => ({ toJSON: () => JSON.parse(editor.json) }),
    setEditorStateJson: (json) => {
      calls.push(['setEditorStateJson', json]);
      if (opt.setStateThrows) throw new Error('state boom');
      editor.json = json;
      editor.text = JSON.parse(json).root.children[0].text;
    },
  };
  if (opt.noBridge) delete input.__zcodeLexicalInputE2E;
  if (!opt.noFiber) input.__reactFiber$abc123 = fiber;
  const attRemoveEl = new FakeEl('button');
  const rowEl = new FakeEl('div');
  const doc = {
    createElement: (tag) => new FakeEl(tag),
    querySelector(sel) {
      if (sel === '[data-testid="v4-composer-input"]') return env.inputGone ? null : input;
      if (sel === '[data-testid="v4-stop"]') return env.stop ? new FakeEl('button') : null;
      if (sel === '[data-composer-context-attachments-row="true"]') {
        return (env.extraRow || holder.cmt.contexts.length || holder.web.contexts.length) ? rowEl : null;
      }
      if (sel === '[data-composer-attachment-remove]') return holder.att.attachments.length ? attRemoveEl : null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-testid^="v4-row-"]') return Array.from({ length: env.rowsAfter ? env.rows + 1 : env.rows }, () => ({}));
      return [];
    },
  };
  const logEntry = (entry) => { env.logs.push(entry); };
  // 照真实应用的行为（2026-12-13 在测试实例里实测）：输入框里已经有字时，“脚本选区 + 删除”不起作用，
  // 写进去的字接在原来那段的后面，而且照样返回“写进去了”。所以有草稿文字时必须先用编辑器接口清掉
  const fillComposer = async (text) => {
    calls.push(['fill', text]);
    if (typeof opt.onFill === 'function') opt.onFill(env);
    if (!env.fillOk) return false;
    editor.text = editor.text ? editor.text + text : text;
    editor.sync();
    return true;
  };
  // 照真实的 clickSend：点之前核对输入框里的字，不是刚写的那句就不点
  const clickSend = async (text, sid) => {
    const cur = editor.text.trim();
    if (cur && cur !== text.trim()) return { outcome: 'draft', refills: 0 };
    env.clicksTextAtClick = cur; // 点发送那一刻输入框里的字
    calls.push(['click', text, sid]);
    if (typeof opt.onClick === 'function') opt.onClick(env);
    if (env.click.outcome === 'clicked' && !opt.accepted) env.clearAt = clock.now + 200; // 默认：应用接受发送、200 毫秒后清空输入框
    if (env.click.outcome === 'clicked' && opt.accepted === 'left') env.rowsAfter = true;
    if (opt.gateClick) return new Promise((res) => { env.releaseClick = () => res(env.click); }); // 点发送卡住不放（由测试放行）
    return env.click;
  };
  const waitComposerSettled = () => {
    calls.push(['settled']);
    if (!opt.gateSettled) return undefined;
    return new Promise((res) => { env.releaseSettled = res; });
  };
  return { env, calls, clock, Date: fakeDate, sleep: fakeSleep, setInterval: fakeSetInterval, clearInterval: fakeClearInterval,
    window: win, document: doc, input, holder, logEntry, fillComposer, clickSend, waitComposerSettled, FakeNode,
    setAttachments: (list) => { attStore.list = list; rerender(); },
    activeSessionId: () => env.active };
}

function mkDraftFns(opt = {}) {
  const w = mkDraftWorld(opt);
  const fns = new Function(...AC_DRAFT_ARGS,
    acDraftSrc({ skip: ['attemptContinue'], ret: ['composerHooks', 'composerText', 'readComposerDraft', 'draftHasContent', 'draftUnsupported',
      'takeOutDraft', 'putBackDraft', 'waitComposerAccepted', 'parkedDrafts', 'interruptReason', 'sendInPage'] }),
  )(w.document, w.window, w.Date, w.sleep, w.setInterval, w.clearInterval, w.activeSessionId, w.fillComposer, w.logEntry, w.FakeNode,
    w.waitComposerSettled, w.clickSend, opt.lastKeyAt ?? 0, () => Boolean(opt.draftView), AC_T);
  return { ...w, fns };
}

// 1. 读草稿、判有没有草稿、判有没有摘不走的内容
run('草稿：读输入框里的整包草稿（文字、编辑器内容、图片文件、批注、网页元素）', () => {
  let w = mkDraftFns({ text: '写到一半', attachments: [{ id: 'a1' }], comments: [{ id: 'c1', workspacePath: '/ws/a' }], webElements: [{ id: 'w1' }] });
  let d = w.fns.readComposerDraft();
  assert(d.text === '写到一半' && d.editorState.includes('写到一半') && d.found === true && d.hooks !== null, '有编辑器接口：文字和编辑器内容都读出来');
  assert(d.attachments.length === 1 && d.attachments[0].id === 'a1' && d.comments.length === 1 && d.comments[0].id === 'c1' && d.webElements.length === 1 && d.webElements[0].id === 'w1',
    '附件仓库、批注清单、网页元素清单里的东西都读到（类实例、React 元素、DOM 节点没被当成它们）');
  assert(w.fns.draftHasContent(d, '继续') === true, '有文字、图片文件、批注：算有草稿');
  assert(w.fns.draftUnsupported(d) === false, '几样都找得到、待发内容行是批注的：没有摘不走的内容');
  // 文字正是上次没发干净的那句“继续”：不算草稿
  w = mkDraftFns({ text: '继续' });
  d = w.fns.readComposerDraft();
  assert(w.fns.draftHasContent(d, '继续') === false && w.fns.draftHasContent(d, ' 继续 ') === false, '输入框里只有那句“继续”：不算草稿');
  // 只有图片、没有字：算有草稿
  w = mkDraftFns({ text: '' });
  w.setAttachments([{ id: 'a1' }]);
  d = w.fns.readComposerDraft();
  assert(d.text === '' && w.fns.draftHasContent(d, '继续') === true, '没有字、贴着图片：算有草稿');
  assert(w.fns.draftHasContent(null, '继续') === false, '没有草稿对象：不算有');
  // 没有输入框
  w = mkDraftFns({});
  w.env.inputGone = true;
  assert(w.fns.readComposerDraft() === null, '页面上没有输入框：返回 null');
  // 不是 React 画的输入框：只知道文字
  w = mkDraftFns({ text: '手打的', noFiber: true });
  d = w.fns.readComposerDraft();
  assert(d.hooks === null && d.found === false && d.text === '手打的' && d.editorState.includes('手打的'), '不是 React 画的输入框：组件里的对象不找，文字和编辑器内容照读');
  assert(w.fns.draftUnsupported(d) === false, '不是 React 画的、页面上也没有附件和待发内容行：按没有摘不走的内容处理');
  const docRead = w.document.querySelector;
  w.document.querySelector = (sel) => (sel === '[data-testid="v4-composer-input"]' ? docRead(sel) : (sel === '[data-composer-attachment-remove]' ? {} : null));
  assert(w.fns.draftUnsupported(w.fns.readComposerDraft()) === true, '不是 React 画的、页面上却贴着附件：摘不走，按有处理');
  // 编辑器接口读不了编辑器内容：按接口给的文字算
  w = mkDraftFns({ text: 'x' });
  w.input.__zcodeLexicalInputE2E.getEditorState = () => { throw new Error('boom'); };
  d = w.fns.readComposerDraft();
  assert(d.editorState === '' && d.text === 'x', '编辑器内容读不了：没有编辑器内容，文字按接口的文字算');
});

run('草稿：哪些情况算“有摘得走、放不回的内容”', () => {
  let w = mkDraftFns({ text: '草稿', comments: [{ id: 'c1', workspacePath: '/ws/a' }] });
  assert(w.fns.draftUnsupported(w.fns.readComposerDraft()) === false, '待发内容行是批注的：不算');
  // 组件里的对象没找全（应用升级后结构变了）
  w = mkDraftFns({ text: '草稿' });
  w.input.__reactFiber$abc123.memoizedState = hookListOf([{}]);
  const d = w.fns.readComposerDraft();
  assert(d.hooks !== null && d.found === false && w.fns.draftUnsupported(d) === true, '是 React 画的但三个对象没找全：说不清里面有什么，按有摘不走的内容处理');
  // 待发内容行在，批注和网页元素都是空的：剩下的是引用对话内容那类
  w = mkDraftFns({ text: '草稿' });
  w.env.extraRow = true;
  assert(w.fns.draftUnsupported(w.fns.readComposerDraft()) === true, '待发内容行在、批注和网页元素都是空的：剩下的是引用对话内容那类，按有处理');
  w = mkDraftFns({ text: '草稿', webElements: [{ id: 'w1' }] });
  assert(w.fns.draftUnsupported(w.fns.readComposerDraft()) === false, '待发内容行是网页元素的：不算');
});

run('草稿：找输入框组件里的对象（只认普通对象和数组）', () => {
  const w = mkDraftFns({ text: 'x', attachments: [{ id: 'a1' }] });
  const h = w.fns.composerHooks();
  assert(h.attachments === w.holder.att && h.comments === w.holder.cmt && h.webElements === w.holder.web && h.commentSink === w.holder.sink,
    '找到的四个对象就是组件里现在的那几个');
  assert(w.fns.composerText(w.input) === 'x', '输入框文字用编辑器接口读');
  assert(w.fns.composerText({}) === '', '没有编辑器接口、也没有文字：空串');
  assert(w.fns.composerText({ textContent: 'dom 字' }) === 'dom 字', '没有编辑器接口：按页面上的文字');
});

// 2. 摘走
run('草稿：摘走（图片文件走附件仓库，批注、网页元素走移除事件，摘走期间不通知批注来源）', async () => {
  let w = mkDraftFns({ text: '草稿' });
  w.setAttachments([w.env.defaults.a1(), { id: 'a2', filename: 'b.txt' }]);
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  w.holder.web.contexts = [w.env.defaults.w1()];
  let r = await w.fns.takeOutDraft(w.fns.readComposerDraft());
  const removes = w.calls.filter((c) => c[0] === 'evt:comment-remove').map((c) => c[1]);
  const webRemoves = w.calls.filter((c) => c[0] === 'evt:web-remove').map((c) => c[1]);
  assert(r.ok === true, '摘干净了：返回 ok');
  assert(w.holder.att.attachments.length === 0 && w.holder.cmt.contexts.length === 0 && w.holder.web.contexts.length === 0, '三张清单都空了');
  assert(removes.length === 1 && removes[0].id === 'c1' && removes[0].workspacePath === '/ws/a' && removes[0].workspaceIdentity === 'wsid'
    && Object.keys(removes[0]).join() === 'id,workspacePath,workspaceIdentity', '批注：交“移除批注”事件，只带工作区和 id');
  assert(webRemoves.length === 1 && webRemoves[0].id === 'w1', '网页元素：交“移除网页元素”事件');
  assert(w.calls.filter((c) => c[0] === 'removeAttachment').map((c) => c[1]).join() === 'a1,a2', '图片文件：逐个调附件仓库的移除');
  assert(!w.calls.some((c) => c[0] === 'notifySource'), '摘走期间：批注来源没有被通知（文件预览里的批注不会跟着消失）');
  // 摘完之后通知照常生效（没有被永久换掉）
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  w.window.dispatchEvent(new CustomEvent('zcode:code-comment-remove-from-chat', { detail: { id: 'c1', workspacePath: '/ws/a' } }));
  assert(w.calls.filter((c) => c[0] === 'notifySource').length === 1, '摘完之后：正常的移除仍然通知来源');
  // 只有文字：没有要摘的
  w = mkDraftFns({ text: '草稿' });
  r = await w.fns.takeOutDraft(w.fns.readComposerDraft());
  assert(r.ok === true && w.calls.length === 0, '只有文字的草稿：没有要摘的东西，不碰任何口子');
  w = mkDraftFns({ text: '草稿', noFiber: true });
  r = await w.fns.takeOutDraft(w.fns.readComposerDraft());
  assert(r.ok === true && w.calls.length === 0, '不是 React 画的输入框：只知道文字，没有要摘的');
  // 组件里找不到附件仓库：不敢动
  w = mkDraftFns({ text: '草稿' });
  w.input.__reactFiber$abc123 = { memoizedState: hookListOf([{ contexts: [], getContexts() {}, removeSentContexts() {} }]), return: null };
  r = await w.fns.takeOutDraft({ ...w.fns.readComposerDraft(), comments: [{ id: 'c1', workspacePath: '/ws/a' }] });
  assert(r.ok === false, '组件里找不到附件仓库：返回没摘成，不发');
});

run('草稿：摘走后没摘干净就不发', async () => {
  // 应用没在监听“移除批注”：批注一直在，等 2 秒后按没摘成处理
  const w = mkDraftFns({ text: '草稿', commentRemoveOff: true });
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  const t0 = w.clock.now;
  const r = await w.fns.takeOutDraft(w.fns.readComposerDraft());
  assert(r.ok === false && w.clock.now - t0 >= 2000 && w.clock.now - t0 < 2300, '批注没被去掉：等够 2 秒返回没摘成（实际等了 ' + (w.clock.now - t0) + ' 毫秒）');
  assert(w.holder.cmt.contexts.length === 1, '清单没变');
});

// 3. 放回
run('草稿：放回（文字连换行原样写回，图片文件、批注、网页元素各回各位）', async () => {
  const w = mkDraftFns({ text: '草稿原文' });
  w.setAttachments([w.env.defaults.a1()]);
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  w.holder.web.contexts = [w.env.defaults.w1()];
  const readTimeAtt = w.holder.att; // 读草稿时组件里的附件仓库对象（它里面的清单之后会变旧）
  const d = w.fns.readComposerDraft();
  d.want = '继续';
  assert((await w.fns.takeOutDraft(d)).ok === true, '摘走');
  w.input.__zcodeLexicalInputE2E.setText('继续');
  w.calls.length = 0;
  const rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'editor' && w.calls.some((c) => c[0] === 'setEditorStateJson' && c[1] === d.editorState), '文字：按编辑器内容原样写回（输入框里是“继续”时）');
  assert(w.holder.att.attachments.length === 1 && w.holder.cmt.contexts.length === 1 && w.holder.web.contexts.length === 1, '三张清单各回一条');
  assert(rep.attachments === '1/1' && rep.comments === '1/1' && rep.webElements === '1/1' && rep.missing.length === 0, '放回的结果：三样都是 1/1');
  const restore = w.calls.find((c) => c[0] === 'restoreDraftAttachments');
  assert(restore && restore[1].length === 1 && restore[1][0].id === 'a1', '图片文件：调附件仓库的“恢复草稿附件”，带的是原来的那条记录');
  const add = w.calls.filter((c) => c[0] === 'evt:comment-add');
  assert(add.length === 1 && add[0][1].id === 'c1' && add[0][1].comment === '批注一' && add[0][1].startLine === 1 && add[0][1].endLine === 2,
    '批注：把当时那条记录原样交给“加入批注”事件');
  assert(w.calls.filter((c) => c[0] === 'evt:web-add').length === 1, '网页元素：交给“加入网页元素”事件');
  // 读草稿时记下的那个附件仓库对象：摘走之后它里面还是旧的清单（图片文件那条还在）。放回时要是拿它去
  // 数“现在有几条”，会把草稿里的再放一遍（多放一份）；放回用的是组件里现在的对象
  assert(readTimeAtt !== w.holder.att && readTimeAtt.attachments.length === 1 && w.holder.att !== undefined,
    '读草稿时记下的附件仓库对象已经旧了（里面还是摘走之前的清单），放回没有用它');
  // 发送期间用户又贴了新附件：现在的清单里有的放前面，草稿里的接着放，同一条只放一次
  w.calls.length = 0;
  w.setAttachments([{ id: 'user-new', filename: 'new.txt' }]);
  await w.fns.putBackDraft(d);
  const restore2 = w.calls.filter((c) => c[0] === 'restoreDraftAttachments').pop();
  assert(restore2[1].map((x) => x.id).join() === 'user-new,a1', '发送期间用户新贴的附件：一起带上，不被清掉');
  w.calls.length = 0;
  w.setAttachments([{ ...d.attachments[0] }]);
  await w.fns.putBackDraft(d);
  const restore3 = w.calls.filter((c) => c[0] === 'restoreDraftAttachments').pop();
  assert(restore3[1].length === 1, '现在的清单里已经有草稿里的那条：不重复放');
});

run('草稿：放回文字的几种情况（输入框被清空、草稿还在、用户打了字）', async () => {
  const mk = () => {
    const w = mkDraftFns({ text: '草稿原文' });
    const d = w.fns.readComposerDraft();
    d.want = '继续';
    return { w, d };
  };
  let { w, d } = mk();
  w.input.__zcodeLexicalInputE2E.setText('');
  let rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'editor' && w.input.__zcodeLexicalInputE2E.getText() === '草稿原文', '输入框空了（发送被接受后应用清空）：草稿的文字写回');
  ({ w, d } = mk());
  rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'unchanged' && !w.calls.some((c) => c[0] === 'setEditorStateJson'), '草稿的字还原样在输入框里（没发成）：不重写');
  ({ w, d } = mk());
  w.input.__zcodeLexicalInputE2E.setText('用户新打的字');
  rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'user-typed' && w.input.__zcodeLexicalInputE2E.getText() === '用户新打的字', '发送期间用户又打了字：不拿草稿盖掉');
  rep = await w.fns.putBackDraft(null);
  assert(rep.text === 'none' && rep.attachments === '0/0', '没有草稿对象：什么都不放');
});

run('草稿：放回文字的几种退路', async () => {
  // 没有编辑器内容（接口读不了时）、但有纯文字：按纯文字写
  let w = mkDraftFns({ text: '纯文字草稿' });
  let d = w.fns.readComposerDraft();
  d.editorState = '';
  w.env.editor.text = '';
  let rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'text' && w.env.editor.text === '纯文字草稿', '没有编辑器内容：按纯文字用接口写回');
  // 写编辑器内容报错：退到纯文字
  w = mkDraftFns({ text: '纯文字草稿', setStateThrows: true });
  d = w.fns.readComposerDraft();
  w.env.editor.text = '';
  rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'text' && w.env.editor.text === '纯文字草稿', '写编辑器内容报错：退到按纯文字写回');
  // 接口写不了（没有 setText）：走往输入框写字的那条路
  w = mkDraftFns({ text: '纯文字草稿', setStateThrows: true });
  d = w.fns.readComposerDraft();
  delete w.input.__zcodeLexicalInputE2E.setText;
  w.env.editor.text = '';
  rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'text' && w.calls.some((c) => c[0] === 'fill' && c[1] === '纯文字草稿'), '接口没有写文字的方法：走往输入框写字的那条路');
  // 两条路都写不进去
  w = mkDraftFns({ text: '纯文字草稿', setStateThrows: true });
  d = w.fns.readComposerDraft();
  delete w.input.__zcodeLexicalInputE2E.setText;
  w.env.editor.text = '';
  w.env.fillOk = false;
  rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'failed', '两条路都写不进去：记成没写回');
  // 草稿里本来没有字
  w = mkDraftFns({ text: '' });
  d = w.fns.readComposerDraft();
  d.want = '继续';
  w.env.editor.text = '继续';
  rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'none' && w.env.editor.text === '', '草稿里没有字：文字记为 none；输入框里留下的那句没发出去的“继续”被清掉');
  w.env.editor.text = '用户打的';
  rep = await w.fns.putBackDraft(d);
  assert(rep.text === 'user-typed' && w.env.editor.text === '用户打的', '草稿里没有字、输入框里是别的字（用户打的）：不碰');
});

run('草稿：放回时应用没接住批注就重试，重试不成记下来', async () => {
  const putBackWith = (w, win, d) => new Function(...AC_DRAFT_ARGS,
    acDraftSrc({ skip: ['attemptContinue', 'sendInPage'], ret: ['putBackDraft'] }),
  )(w.document, win, w.Date, w.sleep, w.setInterval, w.clearInterval, w.activeSessionId, w.fillComposer, w.logEntry, w.FakeNode,
    w.waitComposerSettled, w.clickSend, 0, () => false, AC_T).putBackDraft(d);
  // 一直没接住：每 250 毫秒重交一次，5 秒后按“没放回”记
  let w = mkDraftFns({ text: '' });
  let win = new EventTarget();
  const tries2 = [];
  win.addEventListener('zcode:code-comment-add-to-chat', (e) => { tries2.push(w.clock.now); });
  const t0 = w.clock.now;
  let rep = await putBackWith(w, win, { ...w.fns.readComposerDraft(), comments: [w.env.defaults.c1()], want: '继续' });
  assert(tries2.length === 21 && tries2[1] - tries2[0] === 250 && tries2[20] - tries2[0] === 5000 && rep.comments === '0/1' && rep.missing.join() === '批注',
    '事件一直没人接：每 250 毫秒重交一次、交到第 5 秒为止，记为没放回（实际交了 ' + tries2.length + ' 次）');
  assert(w.clock.now - t0 === 5150, '一直没接住：5 秒后不再重试（之后核对清单等了 150 毫秒；实际 ' + (w.clock.now - t0) + ' 毫秒）');
  // 第三次接住：只交三次，记为放回
  w = mkDraftFns({ text: '' });
  win = new EventTarget();
  const tries3 = [];
  win.addEventListener('zcode:code-comment-add-to-chat', (e) => {
    tries3.push(w.clock.now);
    if (tries3.length >= 3) { e.preventDefault(); w.holder.cmt.contexts = [...w.holder.cmt.contexts, { ...e.detail }]; }
  });
  rep = await putBackWith(w, win, { ...w.fns.readComposerDraft(), comments: [w.env.defaults.c1()], want: '继续' });
  assert(tries3.length === 3 && rep.comments === '1/1' && rep.missing.length === 0, '第三次接住：不再重交，记为放回（实际交了 ' + tries3.length + ' 次）');
  // 附件仓库恢复时报错：不算放回，原因写进结果
  w = mkDraftFns({ text: '', restoreThrows: true });
  w.setAttachments([w.env.defaults.a1()]);
  const d4 = w.fns.readComposerDraft();
  const rep4 = await w.fns.putBackDraft(d4);
  assert(rep4.missing.includes('图片文件') && /restore boom/.test(rep4.note), '附件仓库恢复时报错：记为没放回，原因留在结果里');
  // 组件里找不到附件仓库
  w = mkDraftFns({ text: '' });
  w.input.__reactFiber$abc123 = { memoizedState: hookListOf([{ contexts: [], getContexts() {}, removeSentContexts() {} }]), return: null };
  const rep5 = await w.fns.putBackDraft({ ...w.fns.readComposerDraft(), attachments: [{ id: 'a1' }] });
  assert(rep5.missing.join() === '图片文件', '组件里找不到附件仓库：图片文件记为没放回');
  // 用户在发送期间又贴了新附件：把新的也带上
  w = mkDraftFns({ text: '' });
  w.setAttachments([{ id: 'user-new', filename: 'new.txt' }]);
  await w.fns.putBackDraft({ ...w.fns.readComposerDraft(), attachments: [w.env.defaults.a1()] });
  const restore6 = w.calls.filter((c) => c[0] === 'restoreDraftAttachments').pop();
  assert(restore6[1].map((x) => x.id).join() === 'user-new,a1', '发送期间用户新贴的附件：一起带上，不被清掉');
});

run('草稿：发送期间切到了别的会话——草稿先存着，回到那个会话再放回', async () => {
  const w = mkDraftFns({ text: '草稿原文' });
  w.setAttachments([w.env.defaults.a1()]);
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  const d = w.fns.readComposerDraft();
  d.want = '继续';
  d.sessionId = 'sess_a';
  assert((await w.fns.takeOutDraft(d)).ok === true, '摘走');
  w.input.__zcodeLexicalInputE2E.setText('');
  // 用户切到了别的会话：现在打开的是别的会话的输入框
  w.env.active = 'sess_b';
  const rep = await w.fns.putBackDraft(d);
  assert(rep.parked === true && !w.calls.some((c) => c[0] === 'setEditorStateJson' || c[0] === 'restoreDraftAttachments' || c[0] === 'evt:comment-add'),
    '开着的是别的会话：不往里写草稿，记为“先存着”');
  assert(w.fns.parkedDrafts.get('sess_a') === d && w.env.intervals.length === 1 && !w.env.intervals[0].cleared, '草稿存起来，开始盯着什么时候回到这个会话');
  assert(w.env.logs.length === 0, '还没放回：不记放回的记录');
  // 还在别的会话：多看几轮也不放
  for (let i = 0; i < 5; i += 1) { w.clock.now += 400; await w.env.intervals[0].fn(); }
  assert(w.fns.parkedDrafts.size === 1 && !w.calls.some((c) => c[0] === 'setEditorStateJson'), '一直在别的会话：草稿一直存着');
  // 回到原来的会话：要看到它连续 800 毫秒一直是当前会话才放
  w.env.active = 'sess_a';
  w.calls.length = 0;
  await w.env.intervals[0].fn();
  assert(w.fns.parkedDrafts.size === 1, '刚切回来：先不放（应用还要把输入框换成这个会话自己的草稿）');
  w.clock.now += 500;
  await w.env.intervals[0].fn();
  assert(w.fns.parkedDrafts.size === 1, '切回来 500 毫秒：还没放');
  // 中途又切走一下再回来：重新计时
  w.env.active = 'sess_b';
  await w.env.intervals[0].fn();
  w.env.active = 'sess_a';
  w.clock.now += 500;
  await w.env.intervals[0].fn();
  assert(w.fns.parkedDrafts.size === 1, '中途切走又切回：重新数 800 毫秒');
  w.clock.now += 500;
  await w.env.intervals[0].fn();
  assert(w.fns.parkedDrafts.size === 1, '重新计时后 500 毫秒：还没放');
  w.clock.now += 400;
  await w.env.intervals[0].fn();
  assert(w.fns.parkedDrafts.size === 0 && w.env.intervals[0].cleared, '连续 800 毫秒都是这个会话：放回，停止盯着');
  assert(w.input.__zcodeLexicalInputE2E.getText() === '草稿原文' && w.holder.att.attachments.length === 1 && w.holder.cmt.contexts.length === 1,
    '回到那个会话之后：文字、图片文件、批注都放回');
  assert(w.env.logs.length === 1 && /草稿放回：文字=原样 图片文件=1\/1 批注=1\/1 网页元素=0\/0$/.test(w.env.logs[0].result), '记一条放回的记录');
  // 没带会话号的草稿：不核对
  const w2 = mkDraftFns({ text: '无会话号' });
  const d2 = w2.fns.readComposerDraft();
  w2.env.editor.text = '';
  w2.env.active = 'sess_b';
  const rep2 = await w2.fns.putBackDraft(d2);
  assert(rep2.parked !== true && rep2.text === 'editor', '草稿没带会话号：不核对会话，照常放回');
});

run('草稿：切回会话后应用把刚放回的字盖掉了——再放一次', async () => {
  const parked = async (w, d) => {
    w.env.active = 'sess_b';
    await w.fns.putBackDraft(d);
    w.env.active = 'sess_a';
    await w.env.intervals[0].fn(); // 记下“从现在起是当前会话”
    w.clock.now += 800;
    await w.env.intervals[0].fn(); // 够 800 毫秒：放回
  };
  // 应用在放回之后 100 毫秒把输入框换成它自己记的草稿（这里模拟成空）；核对时发现字不在了就再放
  let w = mkDraftFns({ text: '草稿原文' });
  let d = w.fns.readComposerDraft();
  d.want = '继续';
  d.sessionId = 'sess_a';
  w.env.editor.text = '';
  let sets = 0;
  const orig = w.input.__zcodeLexicalInputE2E.setEditorStateJson;
  w.input.__zcodeLexicalInputE2E.setEditorStateJson = (json) => { sets += 1; orig(json); if (sets === 1) { w.env.wipeAt = w.clock.now + 100; w.env.wipeText = ''; } };
  await parked(w, d);
  assert(sets === 2 && w.input.__zcodeLexicalInputE2E.getText() === '草稿原文', '第一次放回后被应用盖掉：核对时再放一次（实际写了 ' + sets + ' 次）');
  // 应用没盖：不多放
  w = mkDraftFns({ text: '草稿原文' });
  d = w.fns.readComposerDraft();
  d.want = '继续';
  d.sessionId = 'sess_a';
  w.env.editor.text = '';
  let sets2 = 0;
  const orig2 = w.input.__zcodeLexicalInputE2E.setEditorStateJson;
  w.input.__zcodeLexicalInputE2E.setEditorStateJson = (json) => { sets2 += 1; orig2(json); };
  await parked(w, d);
  assert(sets2 === 1 && w.input.__zcodeLexicalInputE2E.getText() === '草稿原文', '没被盖掉：只放一次');
  // 核对期间用户打了字：停手
  w = mkDraftFns({ text: '草稿原文' });
  d = w.fns.readComposerDraft();
  d.want = '继续';
  d.sessionId = 'sess_a';
  w.env.editor.text = '';
  const orig3 = w.input.__zcodeLexicalInputE2E.setEditorStateJson;
  w.input.__zcodeLexicalInputE2E.setEditorStateJson = (json) => { orig3(json); w.env.wipeAt = w.clock.now + 100; w.env.wipeText = '用户随后打的字'; };
  await parked(w, d);
  assert(w.input.__zcodeLexicalInputE2E.getText() === '用户随后打的字', '核对时发现是用户打的字：不盖掉');
});

// 4. 等应用接住发送
run('发送：等应用接住（输入框清空＝提交进会话；等够了还没清，看会话里有没有新行）', async () => {
  // 300 毫秒后应用清空输入框
  let w = mkDraftFns({ text: '继续' });
  let t0 = w.clock.now;
  w.env.clearAt = w.clock.now + 300;
  const p = w.fns.waitComposerAccepted(3);
  assert((await p) === 'cleared' && w.clock.now - t0 === 300, '输入框清空了：cleared');
  // 一直不清、会话里多了一行
  w = mkDraftFns({ text: '继续' });
  w.env.rowsAfter = true;
  t0 = w.clock.now;
  assert((await w.fns.waitComposerAccepted(3)) === 'left' && w.clock.now - t0 === 8050, '8 秒还没清、会话里多了一行：left（实际 ' + (w.clock.now - t0) + ' 毫秒）');
  // 一直不清、会话里也没有新行
  w = mkDraftFns({ text: '继续' });
  t0 = w.clock.now;
  assert((await w.fns.waitComposerAccepted(3)) === 'kept' && w.clock.now - t0 === 8050, '8 秒还没清、会话里也没有新行：kept（这次点击没被接住；实际 ' + (w.clock.now - t0) + ' 毫秒）');
  // 一开始就是空的
  w = mkDraftFns({ text: '' });
  assert((await w.fns.waitComposerAccepted(3)) === 'cleared', '输入框本来就是空的：立刻 cleared');
});

// 5. 发送流程（sendInPage）：摘走 → 写“继续” → 点发送 → 等应用清空 → 放回
const orderOf = (calls) => calls.map((c) => c[0]).filter((k) => ['setText', 'evt:comment-remove', 'removeAttachment', 'fill', 'click', 'restoreDraftAttachments', 'evt:comment-add', 'setEditorStateJson', 'settled'].includes(k));
const draftBack = (w) => w.env.editor.text === '写到一半' && w.holder.att.attachments.length === 1 && w.holder.cmt.contexts.length === 1 && w.holder.cmt.contexts[0].id === 'c1';
const withDraft = (opt = {}) => {
  const w = mkDraftFns({ text: '写到一半', ...opt });
  w.setAttachments([w.env.defaults.a1()]);
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  return w;
};

run('发送：输入框里没有草稿——写字、点发送、等应用清空', async () => {
  const w = mkDraftFns({ text: '' });
  const r = await w.fns.sendInPage('sess_a', '继续');
  assert(r.ok === true, '发送成功');
  const o = orderOf(w.calls);
  assert(o.join() === 'settled,fill,click', '顺序：等输入框稳定 → 写字 → 点发送（实际 ' + o.join(',') + '）');
  assert(w.env.editor.text === '', '发送被接受：输入框被应用清空');
});

run('发送：输入框里有草稿——卡片上的“继续”不打扰，倒计时走完则摘走、发、放回', async () => {
  const w = withDraft();
  let r = await w.fns.sendInPage('sess_a', '继续');
  assert(r.ok === false && r.reason === 'draft' && w.calls.length === 1, '没让替换草稿（卡片上的“继续”）：不发，草稿一下没动（实际 ' + JSON.stringify(r) + '）');
  assert(draftBack(w), '草稿原样');
  // 倒计时走完：替换草稿
  w.calls.length = 0;
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === true, '替换草稿发送：成功');
  const o = orderOf(w.calls);
  assert(o.indexOf('evt:comment-remove') < o.indexOf('fill') && o.indexOf('removeAttachment') < o.indexOf('fill') && o.indexOf('fill') < o.indexOf('click')
    && o.indexOf('click') < o.indexOf('restoreDraftAttachments') && o.indexOf('click') < o.lastIndexOf('evt:comment-add'),
    '顺序：先摘走批注和图片文件 → 写“继续” → 点发送 → 放回图片文件和批注（实际 ' + o.join(',') + '）');
  assert(JSON.stringify(w.calls.find((c) => c[0] === 'click').slice(1)) === '["继续","sess_a"]', '点发送时输入框里是“继续”，带着会话号');
  assert(draftBack(w), '发完：草稿的文字、图片文件、批注放回');
  assert(w.holder.att.attachments[0].filename === 'a.png', '放回的图片文件是原来那张');
  assert(!w.calls.some((c) => c[0] === 'notifySource'), '摘走批注时没有通知来源');
  assert(w.env.logs.some((l) => /草稿放回：文字=原样 图片文件=1\/1 批注=1\/1 网页元素=0\/0$/.test(l.result)) && w.env.logs.some((l) => /发送后输入框=已清空/.test(l.result)),
    '记录：发送后输入框已清空；草稿放回的结果');
});

run('发送：草稿的文字先用编辑器接口清掉，再写“继续”——点发送时输入框里只有“继续”；没有接口、接口清不掉时不发', async () => {
  // 假输入框照真实应用：有字时直接写会接在后面（见 mkDraftWorld 的 fillComposer）。2026-12-13 在
  // 测试实例里实测就是这样：输入框里成了“草稿…继续”，点发送前核对文字没过，没有发出去
  const w = withDraft();
  const r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === true, '发送成功');
  const o = orderOf(w.calls);
  const cleared = w.calls.find((c) => c[0] === 'setText');
  assert(Boolean(cleared) && cleared[1] === '' && o.indexOf('setText') < o.indexOf('fill') && o.indexOf('fill') < o.indexOf('click'),
    '顺序：摘走 → 用编辑器接口清空文字 → 写“继续” → 点发送（实际 ' + o.join(',') + '）');
  assert(w.env.clicksTextAtClick === '继续', '点发送那一刻输入框里只有“继续”（实际 ' + JSON.stringify(w.env.clicksTextAtClick) + '）');
  assert(draftBack(w), '发完：草稿的文字、图片文件、批注放回');
  // 只有文字的草稿：同样先清空
  const w1 = mkDraftFns({ text: '写到一半' });
  await w1.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(orderOf(w1.calls).join() === 'settled,setText,fill,click,setEditorStateJson' && w1.env.editor.text === '写到一半',
    '只有文字的草稿：清空 → 写 → 点发送 → 原样写回（实际 ' + orderOf(w1.calls).join(',') + '）');
  // 输入框节点上没有编辑器接口：草稿的文字清不掉，不发、不动草稿
  const w2 = withDraft({ noBridge: true });
  const r2 = await w2.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r2.ok === false && r2.reason === 'draft-unsupported' && !w2.calls.some((c) => c[0] !== 'settled') && w2.env.editor.text === '写到一半',
    '没有编辑器接口：不发、不动草稿（实际 ' + JSON.stringify(r2) + '，等输入框稳定之外动了 ' + w2.calls.filter((c) => c[0] !== 'settled').length + ' 下）');
  assert(w2.fns.draftUnsupported(w2.fns.readComposerDraft()) === true, '没有编辑器接口：按“摘得走、放不回”处理，不弹倒计时卡');
  // 摘走批注的那一下用户改了输入框里的字：新写的字不在暂存的草稿里，不清、不发，摘走的放回
  const w4 = withDraft();
  w4.window.addEventListener('zcode:code-comment-remove-from-chat', () => { w4.env.editor.text = '写到一半，又加了字'; w4.env.editor.sync(); });
  const r4 = await w4.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r4.ok === false && r4.reason === 'draft' && !w4.calls.some((c) => c[0] === 'setText' || c[0] === 'fill' || c[0] === 'click'),
    '摘走期间用户改了字：不清、不写、不点发送（实际 ' + JSON.stringify(r4) + '）');
  assert(w4.env.editor.text === '写到一半，又加了字' && w4.holder.att.attachments.length === 1 && w4.holder.cmt.contexts.length === 1,
    '摘走期间用户改了字：用户新写的字留着，图片文件和批注放回');
  // 接口清空时报错：不写不发，摘走的放回
  const w3 = withDraft({ setTextThrows: true });
  const r3 = await w3.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r3.ok === false && r3.reason === 'fill-failed' && !w3.calls.some((c) => c[0] === 'fill' || c[0] === 'click') && draftBack(w3),
    '接口清不掉：不写不发，草稿放回（实际 ' + JSON.stringify(r3) + '）');
});

run('发送：每条没发成的退路都把草稿放回', async () => {
  // 草稿没能整包摘走（批注没被去掉）
  let w = withDraft({ commentRemoveOff: true });
  let r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'takeout-failed' && w.calls.filter((c) => c[0] === 'click').length === 0, '没摘干净：没有点发送');
  assert(draftBack(w), '没摘干净：图片文件放回、批注没少、文字还在');
  // 摘走之后“待发内容”那一行还在（还有摘不走的东西）
  w = withDraft();
  w.window.addEventListener('zcode:code-comment-remove-from-chat', () => { w.env.extraRow = true; });
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'draft-unsupported' && w.calls.filter((c) => c[0] === 'click').length === 0, '摘走后待发内容行还在：不发');
  assert(w.holder.att.attachments.length === 1 && w.holder.att.attachments[0].id.startsWith('new') && w.holder.cmt.contexts.length === 1, '待发内容行还在：图片文件、批注放回');
  // 输入框写不进去
  w = withDraft();
  w.env.fillOk = false;
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'fill-failed' && w.calls.filter((c) => c[0] === 'click').length === 0 && draftBack(w), '写不进输入框：不点发送，草稿放回');
  // 写字的这几秒里用户自己发起了回合
  w = withDraft({ onFill: (env) => { env.stop = true; } });
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'turn-running' && w.calls.filter((c) => c[0] === 'click').length === 0, '写字期间回合跑起来了：不点发送');
  assert(draftBack(w), '写字期间回合跑起来了：草稿放回');
  // 写字的这几秒里用户切到了别的会话
  w = withDraft({ onFill: (env) => { env.active = 'sess_b'; } });
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'not-active' && w.calls.filter((c) => c[0] === 'click').length === 0 && w.fns.parkedDrafts.get('sess_a'),
    '写字期间切走了：不点发送，草稿存着等回到这个会话');
  // 点发送时字不是刚写的那句
  w = withDraft();
  w.env.click = { outcome: 'draft', refills: 0 };
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'draft' && draftBack(w), '点发送前字变了：没点，草稿放回');
  // 发送按钮一直不可点
  w = withDraft();
  w.env.click = { outcome: 'no-send', refills: 3 };
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'send-failed' && draftBack(w), '发送按钮不可点：草稿放回');
  // 等点发送的这几轮里切到了别的会话
  w = withDraft();
  w = withDraft({ onClick: (env) => { env.active = 'sess_b'; } });
  w.env.click = { outcome: 'switched', refills: 0 };
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'not-active' && w.fns.parkedDrafts.get('sess_a'), '点发送时发现切走了：草稿存着');
  // 点了但应用没接住（8 秒没清空、会话里也没有新行）
  w = withDraft({ accepted: 'kept' });
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'send-failed' && w.calls.filter((c) => c[0] === 'click').length === 1 && draftBack(w), '点了发送但应用没接住：草稿放回');
  // 应用没清空输入框、但会话里多了一行（消息已经进了会话）：照样放回，发送算成功
  w = withDraft({ accepted: 'left' });
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === true && draftBack(w), '输入框没清但会话里多了行：算发出去了，草稿放回');
  // 点完发送后用户切到了别的会话：消息照常发出，草稿不进别的会话的输入框
  w = withDraft({ onClick: (env) => { env.active = 'sess_b'; } });
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === true && w.fns.parkedDrafts.get('sess_a') && w.env.editor.text === '', '点完发送后切走：消息照常发出，草稿存着，别的会话的输入框里没有它');
});

run('发送：不是当前会话、有回合在跑、草稿里认不得、另一次发送正在进行时不发', async () => {
  let w = mkDraftFns({ text: '', active: 'sess_b' });
  let r = await w.fns.sendInPage('sess_a', '继续');
  assert(r.ok === false && r.reason === 'not-active' && w.calls.length === 0, '开着的是别的会话：不发');
  w = mkDraftFns({ text: '' });
  w.env.stop = true;
  r = await w.fns.sendInPage('sess_a', '继续');
  assert(r.ok === false && r.reason === 'turn-running' && !w.calls.some((c) => c[0] === 'fill'), '有回合在跑：不写不发');
  // 草稿里有摘得走、放不回的内容：不动草稿
  w = mkDraftFns({ text: '草稿' });
  w.env.extraRow = true;
  r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'draft-unsupported' && w.calls.length === 1 && w.env.editor.text === '草稿', '草稿里有摘不走的内容：不发、不动草稿');
  // 另一次窗口内发送正在进行（第一次卡在点发送那一步，发送锁没放）
  w = mkDraftFns({ text: '', gateClick: true });
  const p1 = w.fns.sendInPage('sess_a', '继续');
  for (let i = 0; i < 30; i += 1) await Promise.resolve(); // p1 走到点发送，卡在那里（第一次发送还没完）
  const r2 = await w.fns.sendInPage('sess_a', '继续');
  w.env.releaseClick();
  const r1 = await p1;
  assert(r2.ok === false && r2.reason === 'busy' && r1.ok === true && w.calls.filter((c) => c[0] === 'click').length === 1, '另一次发送正在进行：第二次不发，只点了一次发送');
});

// 5b. 要不要弹倒计时卡的原因（interruptReason）：要继续的就是当前打开的会话时，只有正在打字、
// 有回合在跑、输入框里有草稿才算打扰，光“开着这个会话”不算。以前不看要继续的是哪个会话，
// 只要是当前会话就一律答“你正在看别的会话”：人正看着出错的会话、输入框空着，等完起步等待
// 还要再多弹一张 15 秒的卡，卡上还写着一句不对的原因
run('打断原因：要继续的就是当前打开的会话、人没在用时不算打扰；只有图片文件、待发内容没有字也算草稿', () => {
  let w = mkDraftFns({ text: '' });
  assert(w.fns.interruptReason({}, 'sess_a') === '', '当前会话、输入框空着、没在打字、没有回合：不用弹卡');
  assert(w.fns.interruptReason({}, 'sess_b') === zhDict.acWhyOtherSession, '要继续的是别的会话：写“你正在看别的会话”');
  assert(w.fns.interruptReason({}) === zhDict.acWhyOtherSession, '没说要继续哪个会话：会话正开着就算在用');
  // 草稿的三种样子：有字、只有图片文件、只有待发内容那一行
  w = mkDraftFns({ text: '写到一半' });
  assert(w.fns.interruptReason({}, 'sess_a') === zhDict.acWhyDraft, '有文字：草稿');
  w = mkDraftFns({ text: '' });
  w.setAttachments([w.env.defaults.a1()]);
  assert(w.fns.interruptReason({}, 'sess_a') === zhDict.acWhyDraft, '只有图片文件、没有字：也算草稿（以前不算，直接发了）');
  w = mkDraftFns({ text: '' });
  w.env.extraRow = true;
  assert(w.fns.interruptReason({}, 'sess_a') === zhDict.acWhyDraft, '待发内容那一行在：也算草稿');
  // 正在打字、有回合在跑
  w = mkDraftFns({ text: '', lastKeyAt: 999_000 });
  assert(w.fns.interruptReason({}, 'sess_a') === zhDict.acWhyTyping, '3 秒内按过键：正在打字');
  w = mkDraftFns({ text: '' });
  w.env.stop = true;
  assert(w.fns.interruptReason({}, 'sess_a') === zhDict.acWhyTurnRunning, '有回合在跑');
  // 停在新建会话视图：没有会话号，也算在用
  w = mkDraftFns({ text: '', draftView: true, active: '' });
  assert(w.fns.interruptReason({}, '') === zhDict.acWhyNewChat, '停在新建会话视图：写“你正在新建会话”');
  // 2026-12-16：上次没发干净、留在输入框里的那句“继续”正好就是要发的那句：不算草稿（和
  // draftHasContent 同一个规则）。以前只要输入框里有字就算有草稿，弹出倒计时卡，卡上写着“输入框里有草稿”
  w = mkDraftFns({ text: '继续' });
  assert(w.fns.interruptReason({}, 'sess_a', '继续') === '', '输入框里留着的正是要发的那句“继续”：不算草稿，不弹卡');
  assert(w.fns.interruptReason({}, 'sess_a', '接着写') === zhDict.acWhyDraft, '输入框里的字和要发的不是同一句：仍是草稿');
  assert(w.fns.interruptReason({}, 'sess_a') === zhDict.acWhyDraft, '没说要发什么：输入框里有字就算草稿（和以前一样）');
});

// 5c. 草稿原来没有字、只有图片文件和批注：摘走的那一下用户打了字。以前这道核对只对“原来有字”
// 的草稿做，没有字时照常往下写，“继续”两个字接在用户刚打的字后面
run('发送：只有图片文件、没有字的草稿，摘走期间用户打了字——不清、不写、不点发送，字留着', async () => {
  const w = mkDraftFns({ text: '' });
  w.setAttachments([w.env.defaults.a1()]);
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  w.window.addEventListener('zcode:code-comment-remove-from-chat', () => { w.env.editor.text = '刚打的'; w.env.editor.sync(); });
  const r = await w.fns.sendInPage('sess_a', '继续', { replaceDraft: true });
  assert(r.ok === false && r.reason === 'draft' && !w.calls.some((c) => c[0] === 'setText' || c[0] === 'fill' || c[0] === 'click'),
    '摘走期间用户打了字：不清、不写、不点发送（实际 ' + JSON.stringify(r) + '）');
  assert(w.env.editor.text === '刚打的', '用户刚打的字原样留着，后面没有接上“继续”（实际 ' + JSON.stringify(w.env.editor.text) + '）');
  assert(w.holder.att.attachments.length === 1 && w.holder.cmt.contexts.length === 1, '摘走的图片文件、批注放回');
});

// 5d. 放回草稿要分几步、中间要等应用接住：每等一次都先确认还开着这个会话。以前只在写文字之前
// 核对一次，切走之后接着把批注往别的会话的输入框里交
run('草稿：放回的中途切到了别的会话——停手，剩下的存着等回到这个会话再放', async () => {
  // 批注一直没人接（放回要隔 250 毫秒重交一次）：第一次交完等的那 250 毫秒里用户切到了别的会话
  const w = withDraft();
  w.env.commentAddOff = true; // 应用没在监听“加入批注”的事件：每次交都没人接
  const d = w.fns.readComposerDraft();
  d.want = '继续';
  d.sessionId = 'sess_a';
  assert((await w.fns.takeOutDraft(d)).ok === true, '先摘走');
  let switched = false;
  const fns = new Function(...AC_DRAFT_ARGS,
    acDraftSrc({ skip: ['attemptContinue', 'sendInPage'], ret: ['putBackDraft', 'parkedDrafts'] }),
  )(w.document, w.window, w.Date, async (ms) => { await w.sleep(ms); if (!switched) { switched = true; w.env.active = 'sess_b'; } },
    w.setInterval, w.clearInterval, w.activeSessionId, w.fillComposer, w.logEntry, w.FakeNode,
    w.waitComposerSettled, w.clickSend, 0, () => false, AC_T);
  const rep = await fns.putBackDraft(d);
  const adds = w.calls.filter((c) => c[0] === 'evt:comment-add').length;
  assert(rep.parked === true && rep.comments === '0/1' && adds === 1, '等应用接住批注时切走了：不再往别的会话里交（实际交了 ' + adds + ' 次，结果 ' + JSON.stringify(rep) + '）');
  assert(fns.parkedDrafts.get('sess_a') === d && w.env.intervals.length === 1, '剩下的存着，开始盯着什么时候回到这个会话');
  // 回到这个会话、批注这次接住了：连续 800 毫秒都是当前会话之后放回
  w.env.commentAddOff = false;
  w.env.active = 'sess_a';
  await w.env.intervals[0].fn();
  w.clock.now += 800;
  await w.env.intervals[0].fn();
  assert(fns.parkedDrafts.size === 0 && w.holder.cmt.contexts.length === 1 && w.input.__zcodeLexicalInputE2E.getText() === '写到一半',
    '回到这个会话：批注放回，文字还在（实际批注 ' + w.holder.cmt.contexts.length + ' 条，字 ' + JSON.stringify(w.input.__zcodeLexicalInputE2E.getText()) + '）');
  assert(w.env.logs.some((l) => /草稿放回：文字=草稿的字还原样在输入框里，没动 .*批注=1\/1/.test(l.result)), '记一条放回的记录（实际 ' + JSON.stringify(w.env.logs.map((x) => x.result)) + '）');
});

// 5e. 盯着“存起来的草稿”的定时器每 200 毫秒看一轮。放回要等应用接住、要复核，可能超过一轮的间隔：
// 上一轮还没放完时，这一轮不重复放
run('草稿：上一轮的放回还没放完——下一轮不重复放', async () => {
  const w = mkDraftFns({ text: '草稿原文' });
  const d = w.fns.readComposerDraft();
  d.want = '继续';
  d.sessionId = 'sess_a';
  w.env.editor.text = '';
  w.env.active = 'sess_b';
  await w.fns.putBackDraft(d); // 存起来，开始盯着
  w.env.active = 'sess_a';
  await w.env.intervals[0].fn(); // 记下“从现在起是当前会话”
  w.clock.now += 800;
  const parked = w.fns.parkedDrafts.get('sess_a');
  parked.puttingBack = true; // 上一轮的放回还没放完
  w.calls.length = 0;
  await w.env.intervals[0].fn();
  assert(w.calls.length === 0 && w.fns.parkedDrafts.get('sess_a') === parked && !w.env.intervals[0].cleared, '正在放回：这一轮不动它，定时器也不停');
  parked.puttingBack = false;
  await w.env.intervals[0].fn();
  w.clock.now += 800;
  await w.env.intervals[0].fn();
  assert(w.fns.parkedDrafts.size === 0 && w.env.intervals[0].cleared && w.input.__zcodeLexicalInputE2E.getText() === '草稿原文', '上一轮放完了：下一轮接着放，放完停止盯着');
});

// 6. 继续决策（attemptContinue）：当前会话有草稿就弹倒计时卡，发完放回；认不得的不发不弹
function mkAttempt(opt = {}) {
  const w = mkDraftWorld(opt);
  const calls = w.calls;
  const cfg = { enabled: true, maxConsecutive: 5, resendAfterMin: 10, switchCountdownSec: 15, continueText: '继续', custom: { startSec: 0, factor: 1 } };
  const state = { sessions: {}, unlimited: [] };
  const fns = new Function(...AC_DRAFT_ARGS, ...AC_ATTEMPT_ARGS,
    acDraftSrc({ more: ['let cachedAt = cachedAtBox.v;'], ret: ['attemptContinue', 'failedShownAt', 'readComposerDraft', 'draftHasContent', 'draftUnsupported', 'interruptReason', 'unsupportedNoted', 'sendInPage', 'takeOutDraft', 'putBackDraft'] }),
  )(w.document, w.window, w.Date, w.sleep, w.setInterval, w.clearInterval, w.activeSessionId, w.fillComposer, w.logEntry, w.FakeNode,
    w.waitComposerSettled, w.clickSend, 0, () => false, AC_T,
    async () => cfg, async () => state, () => false, () => 0, () => ({ startSec: 0 }), 3, () => null, () => {}, () => {},
    () => w.env.trailing, () => null, new Set(), (c) => (Number(c.resendAfterMin) || 10) * 60000,
    async (o) => { calls.push(['card', o]); if (typeof opt.onCard === 'function') opt.onCard(w.env); return w.env.card; }, (sid) => '会话 ' + sid,
    (r, o) => { calls.push(['settle', r, o.note]); return r.ok ? 'sent' : 'send-failed'; }, { maxConsecutive: 5 }, async (path, o) => {
      if (path === '/ac-log') { w.env.logs.push(o.body.entry); return { ok: true }; }
      return { ok: true };
    }, { v: 0 });
  return { ...w, fns };
}
const bannerEl = () => ({ isConnected: true, dataset: {} });
const cardsOf = (w) => w.calls.filter((c) => c[0] === 'card');

run('继续决策：当前会话出错、输入框里有草稿——弹倒计时卡，卡上写明发完把草稿放回，发完放回', async () => {
  const w = mkAttempt({ text: '写到一半' });
  w.setAttachments([w.env.defaults.a1()]);
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  const el = bannerEl();
  const r = await w.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el, bannerText: '模型繁忙' });
  const card = cardsOf(w)[0];
  assert(card && card[1].mode === 'send' && card[1].restoreDraft === true && card[1].reason === '输入框里有草稿' && card[1].seconds === 15 && card[1].name === '会话 sess_a',
    '弹了倒计时卡：就在当前会话里发、发完把草稿放回、原因写的是“输入框里有草稿”（实际 ' + JSON.stringify(card && card[1]) + '）');
  assert(r === 'sent' && el.dataset.zcodeproAc === '1', '倒计时走完：发送成功，横幅标成已处理（实际 ' + r + '）');
  const o = orderOf(w.calls);
  assert(o.indexOf('evt:comment-remove') < o.indexOf('fill') && o.indexOf('fill') < o.indexOf('click') && o.indexOf('click') < o.indexOf('restoreDraftAttachments'),
    '顺序：摘走 → 写“继续” → 点发送 → 放回（实际 ' + o.join(',') + '）');
  assert(draftBack(w), '发完：草稿的文字、图片文件、批注都放回');
  // 只有图片文件、没有字：也算草稿，卡上同样写明放回
  const w2 = mkAttempt({ text: '' });
  w2.setAttachments([w2.env.defaults.a1()]);
  const el2 = bannerEl();
  await w2.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el: el2, bannerText: '模型繁忙' });
  const card2 = cardsOf(w2)[0];
  assert(card2 && card2[1].restoreDraft === true && card2[1].reason === '输入框里有草稿', '只有图片没有字：一样弹卡、写明发完放回，原因写的是“输入框里有草稿”（实际 ' + JSON.stringify(card2 && card2[1]) + '）');
  assert(w2.holder.att.attachments.length === 1 && w2.holder.att.attachments[0].filename === 'a.png', '只有图片：发完放回');
  // 没有草稿、也没在打字：要继续的就是当前打开的会话，直接发，不弹 15 秒的卡。以前这里也弹卡，
  // 卡上还写着一句不对的原因“你正在看别的会话”
  const w3 = mkAttempt({ text: '' });
  const el3 = bannerEl();
  const r3 = await w3.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el: el3, bannerText: '模型繁忙' });
  assert(r3 === 'sent' && cardsOf(w3).length === 0 && el3.dataset.zcodeproAc === '1', '没有草稿：不弹卡，直接发（实际 ' + r3 + '，卡 ' + cardsOf(w3).length + ' 张）');
  assert(w3.calls.filter((c) => c[0] === 'click').length === 1 && !w3.calls.some((c) => c[0] === 'restoreDraftAttachments' || c[0] === 'setEditorStateJson'), '没有草稿：不摘不放，照常发');
});

run('继续决策：草稿里有摘得走、放不回的内容——不发、不弹卡、不动草稿，一张横幅只记一条', async () => {
  const w = mkAttempt({ text: '草稿' });
  w.env.extraRow = true; // 引用了对话内容：待发内容行在，批注和网页元素都是空的
  const el = bannerEl();
  const go = () => w.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el, bannerText: '模型繁忙' });
  const notes = () => w.env.logs.filter((l) => /摘得走、放不回/.test(l.result));
  let r = await go();
  assert(r === 'draft-unsupported' && cardsOf(w).length === 0 && !w.calls.some((c) => c[0] === 'fill' || c[0] === 'click'), '不弹卡、不写不发');
  assert(w.env.editor.text === '草稿' && !w.calls.some((c) => c[0] === 'removeAttachment' || c[0] === 'evt:comment-remove'), '草稿没动');
  assert(notes().length === 1 && /没有发送，也没有动草稿/.test(notes()[0].result), '记一条：没有发送，也没有动草稿');
  await go();
  await go();
  assert(notes().length === 1 && cardsOf(w).length === 0, '扫描每 2 秒一轮：同一张横幅只记一条，一直不弹卡');
  // 倒计时的这段时间里草稿里多了摘不走的内容（比如引用了一段对话）：到点了也不发
  const w2 = mkAttempt({ text: '草稿', onCard: (env) => { env.extraRow = true; } });
  const el2 = bannerEl();
  r = await w2.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el: el2, bannerText: '模型繁忙' });
  assert(r === 'draft-unsupported' && cardsOf(w2).length === 1 && !w2.calls.some((c) => c[0] === 'click'), '倒计时里草稿变了：弹了卡，但到点了不发');
  assert(w2.env.logs.filter((l) => /摘得走、放不回/.test(l.result)).length === 1, '倒计时里草稿变了：记一条');
});

run('继续决策：用户点了取消——按冷却窗口到时再来；草稿没摘成——没有发送，按冷却窗口到时再来', async () => {
  // 点了取消
  const w = mkAttempt({ text: '写到一半' });
  w.env.card = 'cancel';
  const el = bannerEl();
  const go = () => w.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el, bannerText: '模型繁忙' });
  let r = await go();
  assert(r === 'soft' && cardsOf(w).length === 1 && !w.calls.some((c) => c[0] === 'click'), '点取消：这次不发');
  assert(w.env.editor.text === '写到一半', '点取消：草稿没动');
  assert(w.env.logs.some((l) => /用户点了取消/.test(l.result)), '记一条：用户点了取消');
  r = await go();
  r = await go();
  assert(r === 'cooldown' && cardsOf(w).length === 1, '冷却窗口内（10 分钟）：不再弹卡');
  w.clock.now += 10 * 60000 + 1000;
  w.env.card = 'switch';
  r = await go();
  assert(r === 'sent' && cardsOf(w).length === 2, '冷却窗口过了：再弹卡，倒计时走完就发');
  // 草稿没能整包摘走
  const w2 = mkAttempt({ text: '写到一半', commentRemoveOff: true });
  w2.holder.cmt.contexts = [w2.env.defaults.c1()];
  const el2 = bannerEl();
  const go2 = () => w2.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el: el2, bannerText: '模型繁忙' });
  r = await go2();
  assert(r === 'soft' && !w2.calls.some((c) => c[0] === 'click') && !w2.calls.some((c) => c[0] === 'settle'), '草稿没摘成：没有发送，不算失败、不弹“没接上”的卡');
  assert(w2.env.editor.text === '写到一半' && w2.holder.cmt.contexts.length === 1, '草稿没摘成：文字和批注都还在');
  assert(w2.env.logs.some((l) => /没能整包摘走/.test(l.result)), '记一条：没能整包摘走，这次没有发送');
  r = await go2();
  assert(r === 'cooldown' && cardsOf(w2).length === 1, '草稿没摘成：冷却窗口内不再弹卡');
});

run('继续决策：用户在卡片上关闭了自动继续', async () => {
  const w = mkAttempt({ text: '写到一半' });
  w.env.card = 'off';
  const el = bannerEl();
  const r = await w.fns.attemptContinue({ sessionId: 'sess_a', kind: 'banner', failedAt: 'F1', text: '继续', el, bannerText: '模型繁忙' });
  assert(r === 'soft' && !w.calls.some((c) => c[0] === 'click'), '点关闭：这次不发');
  assert(w.env.logs.some((l) => /用户关闭了自动继续/.test(l.result)), '记一条：用户关闭了自动继续');
});

// 倒计时卡：标题和说明的各段文字取自语言文件，由代码拼成一句（2026-12-14 起跟随界面语言，
// 以前写死中文）。中文拼出来的句子和改之前一字不差。
// 同时测卡的收场：新卡顶掉旧卡、卡被界面重画带走时，等它的那一方立刻拿到“被顶掉”——
// 以前只是把旧卡从页面上删掉，等它的那一方永远等不到结果
run('倒计时卡：标题与说明按语言文件的各段拼成一句；被顶掉时按“被顶掉”收场', async () => {
  const fn = extractBinding(acSrc, 'showSwitchCountdown', acMask);
  const dis = extractBinding(acSrc, 'dismissCountdown', acMask);
  const setters = extractBinding(acSrc, 'countdownSettlers', acMask);
  assert(fn && dis && setters, '截取 showSwitchCountdown / dismissCountdown / countdownSettlers');
  // 假页面：按 id 记元素；假定时器由测试手动推进（ clearInterval 之后那个位置留空）
  const mkPage = () => {
    const byId = new Map();
    const timers = [];
    const mkEl = (tag) => ({
      tag, id: '', style: {}, children: [], isConnected: false, textContent: '', checked: false,
      append(...c) { for (const x of c) this.children.push(x); },
      appendChild(c) { this.children.push(c); c.isConnected = true; if (c.id) byId.set(c.id, c); return c; },
      remove() { this.isConnected = false; if (this.id) byId.delete(this.id); },
    });
    return {
      byId, timers,
      document: {
        body: mkEl('body'),
        getElementById: (id) => byId.get(id) || null,
        querySelector: () => null,
        createElement: mkEl,
        createTextNode: (text) => ({ text }),
      },
      window: { innerWidth: 1200, innerHeight: 800 },
      tick() { const cb = timers.find(Boolean); if (!cb) return false; cb(); return true; },
      card() { return byId.get('zcp-switch-countdown') || null; },
      texts() {
        const c = this.card();
        return { title: c.children[0].textContent, desc: c.children[1].textContent, buttons: c.children[2].children };
      },
    };
  };
  const load = (pg) => new Function('document', 'window', 'setInterval', 'clearInterval', 'getComputedStyle', 't', 'INPUT_SEL', 'COMPOSER_DOCK_SEL',
    setters + '\n' + dis + '\n' + fn + '\nreturn { showSwitchCountdown, dismissCountdown };')(
    pg.document, pg.window, (cb) => { pg.timers.push(cb); return pg.timers.length; }, (id) => { pg.timers[id - 1] = null; },
    () => ({ borderTopLeftRadius: '0px' }), AC_T, '[input]', '[dock]');

  // 1) send 模式、要放回草稿：标题和说明
  let pg = mkPage();
  let api = load(pg);
  let p = api.showSwitchCountdown({ name: '测试会话', seconds: 3, reason: '正在打字', mode: 'send', restoreDraft: true });
  let tx = pg.texts();
  assert(tx.title === '会话“测试会话”等待自动继续' && tx.title === zhDict.acCountdownTitle.replaceAll('{name}', '测试会话'), '标题：会话“某某”等待自动继续（实际 ' + tx.title + '）');
  assert(tx.desc === '正在打字，3 秒后发“继续”，发完把草稿放回', 'send 模式说明：为什么打扰 + 几秒后发 + 发完放回草稿（实际 ' + tx.desc + '）');
  assert(!/发完把草稿放回|秒后发/.test(fn), '这些句子不再写死在代码里，取自语言文件');
  pg.tick();
  assert(pg.texts().desc === '正在打字，2 秒后发“继续”，发完把草稿放回', '每过一秒数字减一');
  pg.tick();
  pg.tick();
  assert((await p) === 'switch' && !pg.card() && !pg.timers.some(Boolean), '倒计时走完：按“发”收场，卡片从页面上拿掉，定时器停掉');

  // 2) switch 模式：说明写明自动切过去，以及发完切回还是停在那；不勾“发完切回”时返回 switch-stay
  pg = mkPage();
  api = load(pg);
  p = api.showSwitchCountdown({ name: '测试会话', seconds: 5, reason: '你正在看别的会话', switchBack: true });
  tx = pg.texts();
  assert(tx.desc === '你正在看别的会话，5 秒后自动切过去发“继续”，发完切回', 'switch 模式说明（实际 ' + tx.desc + '）');
  const backCheck = tx.buttons[1].children[0];
  backCheck.checked = false;
  pg.tick();
  assert(pg.texts().desc === '你正在看别的会话，4 秒后自动切过去发“继续”，发完停在那', '去掉“发完切回”的勾：说明改成“发完停在那”');
  tx.buttons[0].onclick();
  assert((await p) === 'switch-stay' && !pg.card(), '点“切换继续”且没勾切回：按 switch-stay 收场');

  // 2b) 不点按钮、等倒计时自己走完：同样按勾选框算。以前倒计时走完不看勾选框，用户取消了勾选、
  //     没点按钮等着它走完，还是被切回了原来的会话
  pg = mkPage();
  api = load(pg);
  p = api.showSwitchCountdown({ name: '测试会话', seconds: 2, reason: '有回合在跑', switchBack: false });
  pg.texts().buttons[1].children[0].checked = true;
  pg.tick();
  pg.tick();
  assert((await p) === 'switch', '设置里关了“继续后切回”、用户在卡上勾上：倒计时走完按“发完切回”收场');
  pg = mkPage();
  api = load(pg);
  p = api.showSwitchCountdown({ name: '测试会话', seconds: 2, reason: '有回合在跑', switchBack: true });
  pg.texts().buttons[1].children[0].checked = false;
  pg.tick();
  pg.tick();
  assert((await p) === 'switch-stay', '设置里开着“继续后切回”、用户在卡上取消勾选：倒计时走完按“发完停在那”收场');
  pg = mkPage();
  api = load(pg);
  p = api.showSwitchCountdown({ name: 'x', seconds: 1, reason: '正在打字', mode: 'send' });
  pg.tick();
  assert((await p) === 'switch', 'send 模式没有勾选框：走完按“发”收场');

  // 3) 取消 / 关闭自动继续
  for (const [idx, want] of [[1, 'cancel'], [2, 'off']]) {
    pg = mkPage();
    api = load(pg);
    p = api.showSwitchCountdown({ name: 'x', seconds: 9, reason: '有回合在跑', mode: 'send' });
    assert(pg.texts().buttons.length === 3, 'send 模式三个按钮：继续、取消、关闭自动继续');
    pg.texts().buttons[idx].onclick();
    assert((await p) === want && !pg.card(), '按钮 ' + want + '：按 ' + want + ' 收场');
  }

  // 4) 新卡顶掉旧卡：旧卡立刻按“被顶掉”收场，页面上只剩新卡
  pg = mkPage();
  api = load(pg);
  const p1 = api.showSwitchCountdown({ name: '旧', seconds: 9, reason: '正在打字', mode: 'send' });
  const p2 = api.showSwitchCountdown({ name: '新', seconds: 9, reason: '正在打字', mode: 'send' });
  assert((await p1) === 'interrupted', '被顶掉的卡：按“被顶掉”收场');
  assert(pg.texts().title === '会话“新”等待自动继续', '页面上只剩新卡');
  // 5) 卡被界面重画时从页面上带走：下一秒发现后同样按“被顶掉”收场，定时器停掉
  //（等着它的那一方手里拿着“只许一路在发”的标记，收不到结果后面的自动继续会全部停住）
  pg.card().isConnected = false;
  pg.byId.delete('zcp-switch-countdown');
  pg.tick();
  assert((await p2) === 'interrupted' && !pg.timers.some(Boolean), '卡从页面上消失：按“被顶掉”收场，定时器停掉');
  // 6) 收场函数：没有卡时什么都不做；有卡时按“被顶掉”收场（卡片上点“继续”救回无响应任务前会先调它）
  api.dismissCountdown();
  pg = mkPage();
  api = load(pg);
  p = api.showSwitchCountdown({ name: 'x', seconds: 9, reason: '正在打字', mode: 'send' });
  api.dismissCountdown();
  assert((await p) === 'interrupted' && !pg.card(), '收场函数把正显示的卡按“被顶掉”收场');
});

// 等待期间用户切走了（sendInPage 返回 not-active）：没有发送，不弹卡，也不记成“会话不在窗口里”。
// 以前这里当场弹一张卡——用户只是切出去看了一眼别的会话，回来就多出一张卡要处理
run('等待期间用户切走了：不弹卡，只写一条记录', async () => {
  const settle = extractBinding(acSrc, 'settleInPage', acMask);
  assert(!!settle, '截取 settleInPage');
  const cards = [];
  const logs = [];
  const away = new Set();
  const f = new Function('rpc', 'logEntry', 'verifyContinue', 'rejectedSessions', 'inPageAway', 'dropPendingCard', 'cardForRejected', 'showNextStuckCard', 't',
    settle + '\nreturn settleInPage;')(
    async () => ({ ok: true }), (e) => logs.push(e), async () => 'unknown', new Set(), away, () => {},
    (...a) => cards.push(a), () => {}, AC_T);
  const args = { sessionId: 'sess_a', failedAt: 'F1', kind: 'banner', note: 'n', bannerText: '出错' };
  const r = await f({ ok: false, reason: 'not-active' }, args);
  assert(r === 'not-active' && cards.length === 0 && !away.has('sess_a') && logs.length === 1 && /用户切到了别的会话/.test(logs[0].result),
    '用户切走了：不弹卡、不记限制，写一条记录（实际 ' + JSON.stringify([r, cards.length, away.has('sess_a'), logs.length]) + '）');
  // 输入框写不进去、发送按钮不可点：照旧计数、写记录、弹卡（卡片上写原因）
  const r2 = await f({ ok: false, reason: 'fill-failed' }, args);
  assert(r2 === 'send-failed' && cards.length === 1 && cards[0][2] === zhDict.acInPageSendFailed, '写不进输入框：弹卡，卡上写“输入框写不进去”（实际 ' + JSON.stringify([r2, cards.length]) + '）');
});

// 看门狗那条路的跳过记录：同一次失败的同一种跳过只记一条（以前每过一个重发窗口再记一条，
// 用户点停的失败能在清单里留十几个小时，把别的记录都挤掉）
run('看门狗的跳过记录：同一次失败只记一条，失败从清单里消失后清掉', () => {
  const noted = extractBinding(acSrc, 'skipNoted', acMask);
  const once = extractBinding(acSrc, 'noteSkipOnce', acMask);
  const prune = extractBinding(acSrc, 'pruneSkipNoted', acMask);
  assert(noted && once && prune, '截取 skipNoted / noteSkipOnce / pruneSkipNoted');
  const logs = [];
  const f = new Function('logEntry', noted + '\n' + once + '\n' + prune + '\nreturn { noteSkipOnce, pruneSkipNoted, skipNoted };')((e) => logs.push(e));
  for (let i = 0; i < 5; i += 1) f.noteSkipOnce('sess_a:F1|stopped', 'sess_a', 'skip: 用户点停了');
  f.noteSkipOnce('sess_a:F1|started', 'sess_a', 'skip: 失败后会话已又在跑回合');
  assert(logs.length === 2 && f.skipNoted.size === 2, '同一种跳过记一条，不同种各一条（实际 ' + logs.length + ' 条）');
  f.pruneSkipNoted([{ sessionId: 'sess_a', failedAt: 'F1' }, { sessionId: 'sess_b', failedAt: 'F2' }]);
  assert(f.skipNoted.size === 2, '失败还在清单里：记录留着');
  f.pruneSkipNoted([{ sessionId: 'sess_b', failedAt: 'F2' }]);
  assert(f.skipNoted.size === 0, '失败从清单里消失：清掉');
  f.noteSkipOnce('sess_a:F1|stopped', 'sess_a', 'skip: 用户点停了');
  assert(logs.length === 3, '清掉之后再出现会重新记一条');
  const src = readSrc('../src/inject/features/auto-continue.js');
  // 四种跳过、三处调用：用户点停、失败后又在跑回合、已归档和已删除（后两种共用一处，键按原因拼）
  assert((src.match(/noteSkipOnce\(`\$\{key\}\|(?:stopped|started|\$\{gone\})`/g) || []).length === 3, '用户点停、失败后又在跑回合、已归档或已删除这几种跳过都只记一条（共 3 处调用）');
  assert(/const gone = f\.deleted === true \? 'deleted' : 'archived';/.test(src), '归档、删除按键里的原因分开记');
  const logs2 = [];
  const g = new Function('logEntry', noted + '\n' + once + '\nreturn { noteSkipOnce, skipNoted };')((e) => logs2.push(e));
  g.noteSkipOnce('sess_a:F1|archived', 'sess_a', 'skip: 会话已归档');
  g.noteSkipOnce('sess_a:F1|deleted', 'sess_a', 'skip: 会话已删除');
  assert(logs2.length === 2, '归档和删除是两种跳过，各记一条');
  assert(!/logEntry\(\{ sessionId: f\.sessionId, kind: 'failure', path: 'in-page', result: `skip: 用户点停了/.test(src), '不再每次都直接写记录');
});

// 自动切过去发“继续”（continueInPageBySwitch）：从倒计时卡弹出来起就拿着“只许一路在发”的标记，
// 发完或者卡片关掉才放开。以前倒计时这十几秒里不拿着，另一条路能同时再弹一张卡，
// 新卡一出旧卡被删掉、等着旧卡的那次调用永远等不到结果
run('自动切过去发“继续”：倒计时期间也拿着“只许一路在发”的标记', async () => {
  const wrap = extractBinding(acSrc, 'continueInPageBySwitch', acMask);
  const now = extractBinding(acSrc, 'continueInPageBySwitchNow', acMask);
  assert(wrap && now, '截取 continueInPageBySwitch / continueInPageBySwitchNow');
  const seen = [];
  const mk = (inner, busyAtStart = false) => {
    const box = { v: busyAtStart };
    const f = new Function('inflightBox', 'continueInPageBySwitchNow', 'let inflight = inflightBox.v;\n' + wrap
      + '\nreturn { go: continueInPageBySwitch, busy: () => inflight };')(box, inner);
    return { ...f, box };
  };
  let h = mk(async () => { seen.push(h.busy()); return 'done'; });
  assert((await h.go({}, {})) === 'done' && seen[0] === true && h.busy() === false, '执行期间标记是拿着的，发完放开（实际 ' + JSON.stringify(seen) + '）');
  let called = 0;
  h = mk(async () => { called += 1; return 'done'; }, true);
  assert((await h.go({}, {})) === 'busy' && called === 0 && h.busy() === true, '标记已被别人拿着：这一轮什么都不做，别人的标记不动');
  h = mk(async () => { throw new Error('切会话出错'); });
  let threw = false;
  try { await h.go({}, {}); } catch { threw = true; }
  assert(threw && h.busy() === false, '中途出异常：标记照样放开');
  assert(!/inflight = (true|false)/.test(now), '真正发“继续”的那一段不再自己拿放标记');
  assert(/if \(action === 'interrupted'\) \{[\s\S]{0,400}?return 'busy';/.test(now), '倒计时卡被顶掉：这一轮什么都不做，也不记处理时刻');
  assert(!/if \(inflight\) continue;\s*\n\s*if \(\(await continueInPageBySwitch/.test(acSrc), '调用处不再自己先判一次标记（由函数开头统一判）');
});

// 右下角无响应卡片的“继续”：切到那个会话，点停止把悬着的回合停掉，等它真的停下来，再在它的
// 输入框里发“继续”。以前点了停止就完事，等着 ZCode 的回合停止钩子去发“继续”——但那个钩子
// 只在回合正常结束时运行，点停止之后不会运行，卡片上的“继续”按下去实际什么都没接上
run('无响应卡片的“继续”：切过去、点停止、等回合停下后发“继续”', async () => {
  const rescue = extractBinding(acSrc, 'rescueStuck', acMask);
  const hold = extractBinding(acSrc, 'holdInflight', acMask);
  const ours = extractBinding(acSrc, 'ourStops', acMask);
  const isOurs = extractBinding(acSrc, 'stoppedByUs', acMask);
  assert(rescue && hold && ours && isOurs, '截取 rescueStuck / holdInflight / ourStops / stoppedByUs');
  const TASK = { sessionId: 'sess_stuck', taskIds: ['t1'] };
  const mk = (opt = {}) => {
    const env = { stop: opt.stop !== false, active: 'sess_other', switchOk: opt.switchOk !== false, clicks: 0, sends: [], logs: [], restores: 0, sleeps: 0, dismissed: 0 };
    const stopBtn = { click() { env.clicks += 1; if (opt.stopWorks !== false) env.stop = false; } };
    const document = { querySelector: (sel) => (sel === 'STOP' && env.stop ? stopBtn : null) };
    const f = new Function('document', 'sleep', 'getConfig', 'settleMsOf', 'switchAndWait', 'sendInPage', 'restoreSidebar', 'dismissCountdown', 'logEntry', 't', 'activeSessionId', 'STOP_SEL', 'inflightBox', 'lockBox',
      'readComposerDraft', 'draftHasContent', 'draftUnsupported',
      ['let inflight = inflightBox.v;', 'let rescueUntil = 0;', 'let inPageLock = lockBox.v;', ours, isOurs, hold, rescue,
        'return { rescueStuck, busy: () => inflight, pause: () => rescueUntil, ourStops, stoppedByUs, lock: () => inPageLock };'].join('\n'))(
      document,
      async (ms) => { env.sleeps += 1; if (opt.onSleep) opt.onSleep(env); },
      async () => ({}), () => 0,
      async (sid) => { env.inflightAtSwitch = f.busy(); if (env.switchOk) env.active = sid; return env.switchOk; },
      async (sid, text, o) => { env.inflightAtSend = f.busy(); env.sends.push([sid, text, o]); if (opt.sendThrows) throw new Error('写输入框出错'); return opt.send || { ok: true }; },
      async () => { env.restores += 1; },
      () => { env.dismissed += 1; },
      (e) => env.logs.push(e), AC_T, () => env.active, 'STOP', { v: Boolean(opt.busy) }, { v: Boolean(opt.locked) },
      // 草稿：没带就是输入框空着；带了就是有草稿（draftUnsupported 为真表示里面有摘不走的内容）
      () => { env.readDraftAt = f.busy(); return opt.draft || null; }, () => Boolean(opt.draft), () => Boolean(opt.draftUnsupported));
    return { f, env };
  };
  // 1) 切不过去：卡片上写明，没有点停止也没有发送
  let h = mk({ switchOk: false });
  let r = await h.f.rescueStuck(TASK, '继续');
  assert(!r.ok && r.reason === zhDict.acInPageSwitchFailed && h.env.clicks === 0 && h.env.sends.length === 0 && h.env.restores === 1, '切不过去：不点停止、不发送，侧栏照样折回');
  assert(h.f.busy() === false && h.f.pause() === 0, '切不过去：标记和暂停都放开');
  // 2) 切过去、没有回合在跑（没有停止按钮）：直接发
  h = mk({ stop: false });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(r.ok && h.env.clicks === 0 && h.env.sends.length === 1 && h.env.sends[0][0] === 'sess_stuck' && h.env.sends[0][1] === '继续', '没有回合在跑：直接在它的输入框里发');
  assert(h.env.logs.some((l) => /sent \(卡片按钮/.test(l.result)), '写一条“已发送”的记录');
  // 3) 有回合悬着：点停止，等停止按钮消失，再发。执行期间拿着“只许一路在发”的标记
  h = mk({});
  r = await h.f.rescueStuck(TASK, '继续');
  assert(r.ok && h.env.clicks === 1 && h.env.sends.length === 1 && h.env.inflightAtSwitch === true && h.env.inflightAtSend === true && h.f.busy() === false,
    '点了一次停止，停下后发“继续”；执行期间标记拿着，发完放开（实际 ' + JSON.stringify([h.env.clicks, h.env.sends.length, h.env.inflightAtSend]) + '）');
  assert(h.f.ourStops.size === 0, '发成功后不用再记“这次停止是我们点的”');
  // 4) 点了停止但回合 10 秒内没停：不发，卡片上写明，可以再点一次；停止还记在我们名下（回合晚点停下后会自动接着继续）
  h = mk({ stopWorks: false });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(!r.ok && r.reason === zhDict.acCardStopFailed && h.env.clicks === 1 && h.env.sends.length === 0 && h.f.ourStops.has('sess_stuck'), '停止没起作用：不发，写明原因（睡 ' + h.env.sleeps + ' 次）');
  assert(h.env.sleeps >= 50 && h.env.sleeps < 60, '最多等 10 秒（每 200 毫秒看一次）');
  assert(h.f.stoppedByUs('sess_stuck', new Date().toISOString()) === true, '刚点的停止算我们的');
  assert(h.f.stoppedByUs('sess_stuck', new Date(Date.now() - 3600 * 1000).toISOString()) === false
    && h.f.stoppedByUs('sess_stuck', new Date(Date.now() + 3600 * 1000).toISOString()) === false
    && h.f.stoppedByUs('sess_stuck', '不是时间') === false && h.f.stoppedByUs('sess_other', new Date().toISOString()) === false,
    '点停止之前很久的失败、太久之后的失败、别的会话、认不出的时间都不算');
  // 5) 等回合停下时用户切到了别的会话：不接着发
  h = mk({ stopWorks: false, onSleep: (env) => { if (env.sleeps === 6) env.active = 'sess_other'; } });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(!r.ok && r.reason === zhDict.acCardLeftSession && h.env.sends.length === 0 && h.f.ourStops.has('sess_stuck'), '等的时候用户切走了：不发，停止还记在我们名下');
  // 6) 那个会话的输入框里有没发出去的草稿：不替他发；停止不再算我们点的（失败横幅那条路不会再自己带着草稿去发）
  h = mk({ stopWorks: true, send: { ok: false, reason: 'draft' } });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(!r.ok && r.reason === zhDict.acInPageDraft && h.f.ourStops.size === 0 && h.env.sends.length === 1, '输入框里有草稿：卡片上叫用户先处理草稿');
  // 7) 停下之后这个会话里已经有新回合在跑：不用再发，卡片关掉
  h = mk({ send: { ok: false, reason: 'turn-running' } });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(r.ok === true && h.f.ourStops.size === 0, '已有回合在跑：按续上处理');
  // 8) 写不进输入框：卡片上写明
  h = mk({ send: { ok: false, reason: 'fill-failed' } });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(!r.ok && r.reason === zhDict.acInPageSendFailed, '写不进输入框：卡片上写“输入框写不进去”');
  // 9) 处理中途出异常：标记、暂停照样放开，侧栏照样折回
  h = mk({ sendThrows: true });
  let threw = false;
  try { await h.f.rescueStuck(TASK, '继续'); } catch { threw = true; }
  assert(threw && h.f.busy() === false && h.f.pause() === 0 && h.env.restores === 1, '出异常：标记放开、暂停清掉、侧栏折回');
  // 9b) 另一路还没结束（标记被别人拿着）：先把它弹的倒计时卡收掉，最多等 20 秒；还没完就不动手，
  //     别人的标记不动。不能自己把标记记成“原来是被拿着的、事后还回去”——那一层早放开了，还回去会把
  //     标记永远卡成拿着
  h = mk({ busy: true });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(!r.ok && r.reason === zhDict.acCardBusy && h.env.clicks === 0 && h.env.sends.length === 0 && h.env.dismissed === 1, '另一路没结束：不点停止、不发送，卡片上写明（实际 ' + JSON.stringify(r) + '）');
  assert(h.env.sleeps === 100 && h.f.busy() === true && h.f.pause() === 0 && h.env.restores === 0, '等满 20 秒；别人的标记不动，暂停清掉，没动过侧栏（睡 ' + h.env.sleeps + ' 次）');
  // 9c) 另一次窗口内发送还在进行：等它结束（最多 20 秒）再发
  h = mk({ stop: false, locked: true });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(r.ok && h.env.sends.length === 1 && h.env.sleeps === 101, '另一次窗口内发送还在进行：等满 20 秒再发（等 100 次，加上切会话后那一次，共睡 ' + h.env.sleeps + ' 次）');
  // 10) 正显示着倒计时卡：先把它收掉（用户点了这张卡的“继续”，以他为准）
  h = mk({ stop: false });
  await h.f.rescueStuck(TASK, '继续');
  assert(h.env.dismissed === 1, '动手前先把倒计时卡收掉');
  // 11) 那个会话的输入框里有草稿：和自动继续一样整包摘走、发“继续”、发完放回（带上“替换草稿”）
  h = mk({ stop: false, draft: { text: '写到一半', attachments: [{ id: 'a1' }], comments: [], webElements: [] } });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(r.ok && h.env.sends.length === 1 && h.env.sends[0][2] && h.env.sends[0][2].replaceDraft === true && h.env.readDraftAt === true,
    '有草稿：发的时候带上“替换草稿”，读草稿时已经拿着标记（实际 ' + JSON.stringify(h.env.sends[0] && h.env.sends[0][2]) + '）');
  // 草稿里有摘得走、放不回的内容：不点停止（点了这一回合就断了，而“继续”发不出去）
  h = mk({ draft: { text: '草稿' }, draftUnsupported: true });
  r = await h.f.rescueStuck(TASK, '继续');
  assert(!r.ok && r.reason === zhDict.acInPageDraft && h.env.clicks === 0 && h.env.sends.length === 0 && h.env.restores === 1 && h.f.busy() === false,
    '有摘不走的内容：不点停止、不发送，侧栏折回，标记放开');
  const src = readSrc('../src/inject/features/auto-continue.js');
  assert(/r = await rescueStuck\(task, continueTextFor\(cfg\.continueText\)\)/.test(src), '卡片上的“继续”带上继续提示词');
  assert(!/acCardHeadlessFailed|收尾交给 Stop hook/.test(src), '不再提“交给回合停止钩子接着跑”');
});
// 7. 卡死看门狗那条路、会话正开着（continueInCurrentWindow）：失败横幅没接着（横幅不是最后一行、
// 页面重载过）的失败靠它。没有草稿——空闲就发、不弹卡；有草稿——和失败横幅那条路一样弹倒计时卡
//（写明发完把草稿放回）、发完放回；有回合在跑、草稿里认不得——这一轮不发也不弹，下轮再看
function mkWatch(opt = {}) {
  const w = mkDraftWorld(opt);
  const calls = w.calls;
  const cfg = { enabled: true, maxConsecutive: 5, resendAfterMin: 10, switchCountdownSec: 15, continueText: '继续', custom: { startSec: 0, factor: 1 } };
  const fns = new Function(...AC_DRAFT_ARGS, ...AC_ATTEMPT_ARGS,
    acDraftSrc({ more: ['let cachedAt = cachedAtBox.v;'], ret: ['continueInCurrentWindow', 'failedShownAt', 'unsupportedNotedKeys', 'readComposerDraft', 'draftHasContent'] }),
  )(w.document, w.window, w.Date, w.sleep, w.setInterval, w.clearInterval, w.activeSessionId, w.fillComposer, w.logEntry, w.FakeNode,
    w.waitComposerSettled, w.clickSend, opt.lastKeyAt ?? 0, () => false, AC_T,
    async () => cfg, async () => ({ sessions: {}, unlimited: [] }), () => false, () => 0, () => ({ startSec: 0 }), 3, () => null, () => {}, () => {},
    () => w.env.trailing, () => null, new Set(), (c) => (Number(c.resendAfterMin) || 10) * 60000,
    async (o) => { calls.push(['card', o]); if (typeof opt.onCard === 'function') opt.onCard(w.env); return w.env.card; }, (sid) => '会话 ' + sid,
    (r, o) => { calls.push(['settle', r, o.note]); return r.ok ? 'sent' : 'send-failed'; }, { maxConsecutive: 5 }, async (path, o) => {
      if (path === '/ac-log') { w.env.logs.push(o.body.entry); return { ok: true }; }
      return { ok: true };
    }, { v: 0 });
  return { ...w, fns };
}

run('看门狗、会话正开着：输入框里没有草稿——空闲就发，不弹卡；正在打字、有回合在跑时这一轮不发', async () => {
  const F = { sessionId: 'sess_a', failedAt: 'F1', message: '模型繁忙', quietSec: 30 };
  const go = (w) => w.fns.continueInCurrentWindow(F, { text: '继续', failures: 0, cfg: {}, key: 'sess_a:F1', busyError: true });
  const w = mkWatch({ text: '' });
  let r = await go(w);
  assert(r === 'handled' && cardsOf(w).length === 0 && w.calls.filter((c) => c[0] === 'click').length === 1 && w.calls.some((c) => c[0] === 'settle'),
    '没有草稿：直接写、点发送、收尾，不弹卡（实际 ' + r + '，卡 ' + cardsOf(w).length + ' 张）');
  assert(!w.calls.some((c) => c[0] === 'restoreDraftAttachments' || c[0] === 'setEditorStateJson' || c[0] === 'evt:comment-remove'), '没有草稿：不摘不放');
  assert(w.fns.failedShownAt.get('sess_a:F1') > 0, '没有草稿：这次失败记下处理时刻');
  // 正在打字（3 秒内按过键）：不打扰，这一轮不发
  const w2 = mkWatch({ text: '', lastKeyAt: 999_999 });
  r = await go(w2);
  assert(r === 'later' && !w2.calls.some((c) => c[0] === 'fill' || c[0] === 'click') && cardsOf(w2).length === 0, '正在打字：不写不发不弹，下轮再看（实际 ' + r + '）');
  // 有回合在跑
  const w3 = mkWatch({ text: '' });
  w3.env.stop = true;
  r = await go(w3);
  assert(r === 'later' && !w3.calls.some((c) => c[0] === 'fill' || c[0] === 'click') && cardsOf(w3).length === 0, '有回合在跑：不发不弹，下轮再看（实际 ' + r + '）');
});

// 有草稿的世界（文字“写到一半”、一张图片、一条批注），世界由 mk 造（mkDraftFns 或 mkWatch）
const withDraftIn = (mk, opt = {}) => {
  const w = mk({ text: '写到一半', ...opt });
  w.setAttachments([w.env.defaults.a1()]);
  w.holder.cmt.contexts = [w.env.defaults.c1()];
  return w;
};

run('看门狗、会话正开着：输入框里有草稿——弹倒计时卡，卡上写明发完把草稿放回，发完放回', async () => {
  const F = { sessionId: 'sess_a', failedAt: 'F1', message: '模型繁忙', quietSec: 30 };
  const go = (w) => w.fns.continueInCurrentWindow(F, { text: '继续', failures: 0, cfg: { enabled: true, resendAfterMin: 10, switchCountdownSec: 15 }, key: 'sess_a:F1', busyError: true });
  const w = withDraftIn(mkWatch);
  const r = await go(w);
  const card = cardsOf(w)[0];
  assert(r === 'handled' && card && card[1].mode === 'send' && card[1].restoreDraft === true && card[1].reason === '输入框里有草稿',
    '有草稿：弹倒计时卡，就在当前会话里发、写明发完把草稿放回（实际 ' + r + '，卡 ' + JSON.stringify(card && card[1]) + '）');
  const o = orderOf(w.calls);
  assert(o.indexOf('evt:comment-remove') < o.indexOf('fill') && o.indexOf('fill') < o.indexOf('click') && o.indexOf('click') < o.indexOf('restoreDraftAttachments'),
    '有草稿：摘走 → 写“继续” → 点发送 → 放回（实际 ' + o.join(',') + '）');
  assert(draftBack(w) && w.calls.some((c) => c[0] === 'settle') && w.fns.failedShownAt.get('sess_a:F1') > 0, '有草稿：发完放回，收尾，记下处理时刻');
  // 点了取消：这次不发、不动草稿，按冷却窗口到时再来
  const w2 = withDraftIn(mkWatch);
  w2.env.card = 'cancel';
  const r2 = await go(w2);
  assert(r2 === 'handled' && cardsOf(w2).length === 1 && !w2.calls.some((c) => c[0] === 'fill' || c[0] === 'click' || c[0] === 'settle'), '点取消：不发、不收尾（实际 ' + r2 + '）');
  assert(w2.env.editor.text === '写到一半' && w2.env.logs.some((l) => /用户点了取消/.test(l.result)) && w2.fns.failedShownAt.get('sess_a:F1') > 0, '点取消：草稿没动，记一条，记下处理时刻（冷却窗口）');
  // 草稿没能整包摘走：没有发送，按冷却窗口下次再试
  const w3 = withDraftIn(mkWatch, { commentRemoveOff: true });
  const r3 = await go(w3);
  assert(r3 === 'handled' && !w3.calls.some((c) => c[0] === 'click' || c[0] === 'settle') && w3.env.logs.some((l) => /没能整包摘走/.test(l.result)) && w3.fns.failedShownAt.get('sess_a:F1') > 0,
    '草稿没摘成：没有发送，记一条，记下处理时刻（实际 ' + r3 + '）');
});

run('看门狗、会话正开着：草稿里有摘得走、放不回的内容——不发、不弹卡、不动草稿，一次失败只记一条', async () => {
  const F = { sessionId: 'sess_a', failedAt: 'F1', message: '模型繁忙', quietSec: 30 };
  const go = (w) => w.fns.continueInCurrentWindow(F, { text: '继续', failures: 0, cfg: {}, key: 'sess_a:F1', busyError: true });
  const w = mkWatch({ text: '草稿' });
  w.env.extraRow = true;
  let r = await go(w);
  const notes = () => w.env.logs.filter((l) => /摘得走、放不回/.test(l.result));
  assert(r === 'later' && cardsOf(w).length === 0 && !w.calls.some((c) => c[0] === 'fill' || c[0] === 'click') && w.env.editor.text === '草稿', '认不得的内容：不发、不弹卡、不动草稿（实际 ' + r + '）');
  assert(notes().length === 1 && w.fns.unsupportedNotedKeys.has('sess_a:F1') && !w.fns.failedShownAt.has('sess_a:F1'), '记一条，不进冷却窗口（下轮再看）');
  await go(w);
  await go(w);
  assert(notes().length === 1 && cardsOf(w).length === 0, '每 60 秒一轮：同一次失败只记一条，一直不弹卡');
  // 倒计时的这段时间里草稿里多了认不得的内容：到点了也不发
  const w2 = mkWatch({ text: '草稿', onCard: (env) => { env.extraRow = true; } });
  r = await go(w2);
  assert(r === 'handled' && cardsOf(w2).length === 1 && !w2.calls.some((c) => c[0] === 'click' || c[0] === 'settle') && w2.env.logs.filter((l) => /摘得走、放不回/.test(l.result)).length === 1,
    '倒计时里草稿变了：弹了卡，但到点了不发，记一条（实际 ' + r + '）');
});

// —— 2026-12-14 补：三条路的“先拿标记、再动手”和各自的结果 ——
// 失败卡片上的“继续”（continueInPageFromCard）：以前不拿“只许一路在发”的标记，2 秒一轮的横幅扫描、
// 正显示着的倒计时卡都能和它同时动手，两边一起往输入框里写；输入框里有一点草稿就不发
run('失败卡片上的“继续”：先拿“只许一路在发”的标记；草稿整包摘走、发、放回；发成功撤掉“不再自动重发”', async () => {
  const fn = extractBinding(acSrc, 'continueInPageFromCard', acMask);
  const hold = extractBinding(acSrc, 'holdInflight', acMask);
  assert(fn && hold, '截取 continueInPageFromCard / holdInflight');
  const TASK = { sessionId: 'sess_t', failedAt: 'F1' };
  const mk = (opt = {}) => {
    const env = { sends: [], logs: [], posts: [], sleeps: 0, dismissed: 0, restored: 0, active: 'sess_other' };
    const rejected = new Set(['sess_t']);
    const away = new Set(['sess_t']);
    const f = new Function('inflightBox', 'sleep', 'dismissCountdown', 'logEntry', 'switchAndWait', 'fetchState', 'rejectedSessions', 'inPageAway',
      'readComposerDraft', 'draftHasContent', 'draftUnsupported', 'sendInPage', 'rpc', 't', 'restoreSidebar',
      ['let inflight = inflightBox.v;', 'let rescueUntil = 0;', hold, fn,
        '\nreturn { continueInPageFromCard, busy: () => inflight, pause: () => rescueUntil };'].join('\n'))(
      { v: Boolean(opt.busy) },
      async () => { env.sleeps += 1; },
      () => { env.dismissed += 1; },
      (e) => env.logs.push(e),
      async (sid, task, kind, undo) => {
        env.switchArgs = [sid, kind, Array.isArray(undo)];
        if (opt.switchOk === false) return false;
        env.active = sid;
        return true;
      },
      async () => opt.state || { sessions: {} },
      rejected, away,
      () => { env.readAt = f.busy(); return opt.draft || null; }, () => Boolean(opt.draft), () => Boolean(opt.unsupported),
      async (sid, text, o) => { env.sendAt = f.busy(); env.sends.push([sid, text, o]); if (opt.sendThrows) throw new Error('写输入框出错'); return opt.send || { ok: true }; },
      async (path, o) => { env.posts.push([path, o && o.body]); return { ok: true }; },
      AC_T, async () => { env.restored += 1; });
    return { f, env, rejected, away, run: () => f.continueInPageFromCard(TASK, '继续') };
  };
  // 1) 输入框里有草稿：摘走、发“继续”、发完放回；发成功记下这次失败已发、撤掉“不再自动重发”
  let h = mk({ draft: { text: '写到一半', attachments: [{ id: 'a1' }], comments: [], webElements: [] } });
  let r = await h.run();
  assert(r === '' && h.env.sends.length === 1 && h.env.sends[0][2].replaceDraft === true, '有草稿：照样发，带上“替换草稿”（实际 ' + JSON.stringify([r, h.env.sends[0] && h.env.sends[0][2]]) + '）');
  assert(h.env.switchArgs[2] === true && h.env.readAt === true && h.env.sendAt === true && h.env.dismissed === 1, '切会话、读草稿、发送都在拿着标记的时候做；动手前先收掉正显示的倒计时卡');
  assert(h.env.posts.some((p) => p[0] === '/ac-state' && p[1].op === 'record-send' && p[1].failedAt === 'F1') && !h.rejected.has('sess_t') && !h.away.has('sess_t'),
    '发成功：记下这次失败已发，“不再自动重发”的限制撤掉');
  assert(h.f.busy() === false && h.f.pause() === 0, '发完：标记放开、暂停清掉');
  // 2) 没有草稿：不带“替换草稿”
  h = mk({});
  r = await h.run();
  assert(r === '' && h.env.sends[0][2].replaceDraft === false, '没有草稿：照常发');
  // 3) 草稿里有摘得走、放不回的内容：不替他发，卡片上叫用户先处理草稿
  h = mk({ draft: { text: '草稿' }, unsupported: true });
  r = await h.run();
  assert(r === zhDict.acInPageDraft && h.env.sends.length === 0 && h.rejected.has('sess_t'), '有摘不走的内容：不替他发，“不再自动重发”的限制留着');
  // 4) 另一路还没结束（标记被别人拿着）：等满 20 秒也不动手，别人的标记不动
  h = mk({ busy: true });
  r = await h.run();
  assert(r === zhDict.acCardBusy && h.env.sleeps === 100 && h.env.sends.length === 0 && h.env.switchArgs === undefined && h.f.busy() === true && h.f.pause() === 0,
    '另一路没结束：不切会话、不发送，卡片上写明（实际 ' + JSON.stringify([r, h.env.sleeps, h.f.busy()]) + '）');
  // 5) 切过去之后横幅那条路已经把这次失败续出去了：不再发第二遍，按成功处理
  h = mk({ state: { sessions: { sess_t: { sentFor: 'F1' } } } });
  r = await h.run();
  assert(r === '' && h.env.sends.length === 0 && !h.rejected.has('sess_t'), '这次失败已经发过：不再发第二遍，限制撤掉');
  // 6) 切不过去、发送前用户切走了、这个会话已经有回合在跑
  h = mk({ switchOk: false });
  r = await h.run();
  assert(r === zhDict.acInPageSwitchFailed && h.env.sends.length === 0 && h.f.busy() === false, '切不过去：卡片上写明，标记放开');
  h = mk({ send: { ok: false, reason: 'not-active' } });
  r = await h.run();
  assert(r === zhDict.acInPageSwitchFailed, '发送之前用户切走了：卡片上写“没切过去”');
  h = mk({ send: { ok: false, reason: 'turn-running' } });
  r = await h.run();
  assert(r === '' && h.env.posts.length === 0, '这个会话已经有回合在跑：不用再发，按成功处理');
  h = mk({ send: { ok: false, reason: 'draft' } });
  r = await h.run();
  assert(r === zhDict.acInPageDraft && h.rejected.has('sess_t'), '摘草稿时用户改了字：没替他发，卡片上叫用户先处理草稿');
  // 7) 中途出异常：标记、暂停照样放开
  h = mk({ sendThrows: true });
  let threw = false;
  try { await h.run(); } catch { threw = true; }
  assert(threw && h.f.busy() === false && h.f.pause() === 0, '出异常：标记放开、暂停清掉');
});

// 自动切过去发“继续”（continueInPageBySwitchNow）：发完切不切回原来打开的会话——没弹卡按设置，
// 弹了卡按用户当次在卡上勾没勾“发完切回”。以前勾选框只对“点按钮”那一下管用
run('自动切过去发“继续”：没弹卡按设置切回，弹了卡按用户当次勾没勾；点取消记下处理时刻', async () => {
  const now = extractBinding(acSrc, 'continueInPageBySwitchNow', acMask);
  assert(!!now, '截取 continueInPageBySwitchNow');
  const F = { sessionId: 'sess_target', failedAt: 'F1', message: '模型繁忙', quietSec: 600, title: '目标任务' };
  const KEY = 'sess_target:F1';
  const mk = (opt = {}) => {
    const env = { active: opt.active === undefined ? 'sess_prev' : opt.active, switches: [], sends: [], logs: [], posts: [] };
    const cfg = { inPageSwitchBack: opt.switchBack !== false, switchCountdownSec: 15 };
    const failedShownAt = new Map();
    const f = new Function('interruptReason', 'showSwitchCountdown', 'sessionNameOf', 'getConfig', 'rpc', 'cachedAtBox', 'logEntry', 'failedShownAt',
      'activeSessionId', 'currentDraftKey', 'switchAndWait', 'sendInPage', 'settleInPage', 'sleep', 'document', 'STOP_SEL', 'switchTo', 'restoreSidebar',
      ['let cachedAt = cachedAtBox.v;', now, '\nreturn continueInPageBySwitchNow;'].join('\n'))(
      () => opt.why || '',
      async (o) => { env.card = o; return opt.action || 'switch'; },
      () => '',
      async () => ({}),
      async (path, o) => { env.posts.push([path, o && o.body]); return { ok: true }; },
      { v: 0 },
      (e) => env.logs.push(e), failedShownAt,
      () => env.active, () => opt.draftKey || '',
      async (sid) => { env.switches.push(sid); if (opt.switchOk === false) return false; env.active = sid; return true; },
      async (sid, text, o) => { env.sends.push([sid, text, o]); return opt.send || { ok: true, reason: '' }; },
      async (r, o) => { env.settled = o; return opt.settled || 'sent'; },
      async () => {},
      { querySelector: () => null }, 'STOP',
      async (k) => { env.toDraft = k; env.active = ''; return true; },
      async (sid, undo) => { env.restored = sid; },
    );
    const go = () => f(F, { text: '继续', failures: 0, cfg, key: KEY, busy: false });
    return { go, env, failedShownAt };
  };
  // 1) 用户空闲、没弹卡：按设置切回原来的会话
  let h = mk({});
  let r = await h.go();
  assert(r === 'done' && h.env.sends.length === 1 && h.env.sends[0][2].replaceDraft === true && h.env.switches.join() === 'sess_target,sess_prev', '没弹卡、设置里要切回：发完切回（实际 ' + r + ' ' + h.env.switches.join() + '）');
  assert(h.failedShownAt.has(KEY) && h.env.restored === 'sess_target' && h.env.settled.counted === true, '这次失败记下处理时刻；侧栏收回原样；这次发送计一次');
  // 2) 没弹卡、设置里关了切回：发完停在那个会话
  h = mk({ switchBack: false });
  r = await h.go();
  assert(r === 'done' && h.env.switches.join() === 'sess_target' && h.env.active === 'sess_target', '没弹卡、设置里不切回：发完停在那个会话');
  // 3) 弹了卡：按用户当次勾没勾，勾选框的初值才是设置里的值
  h = mk({ why: '有回合在跑', switchBack: false, action: 'switch' });
  r = await h.go();
  assert(r === 'done' && h.env.switches.join() === 'sess_target,sess_prev' && h.env.card.switchBack === false, '设置里不切回、用户在卡上勾了：发完切回');
  h = mk({ why: '有回合在跑', action: 'switch-stay' });
  r = await h.go();
  assert(r === 'done' && h.env.switches.join() === 'sess_target' && h.env.card.switchBack === true, '设置里要切回、用户在卡上取消了勾：发完不切回');
  // 4) 点取消：这次不发，记下处理时刻（重发窗口内不再为它切换）
  h = mk({ why: '有回合在跑', action: 'cancel' });
  r = await h.go();
  assert(r === 'done' && h.env.sends.length === 0 && h.failedShownAt.has(KEY), '点取消：不发，记下处理时刻');
  // 5) 卡被顶掉：什么都没做，也不记处理时刻
  h = mk({ why: '有回合在跑', action: 'interrupted' });
  r = await h.go();
  assert(r === 'busy' && h.env.sends.length === 0 && !h.failedShownAt.has(KEY), '卡被顶掉：这一轮什么都没做');
  // 6) 切不过去：交给调用方弹卡片，记下处理时刻（不然每 60 秒白切一次）
  h = mk({ switchOk: false });
  r = await h.go();
  assert(r === 'card' && h.env.sends.length === 0 && h.failedShownAt.has(KEY), '切不过去：返回 card，记下处理时刻（实际 ' + r + '）');
  // 7) 原来停在新建会话视图：记下草稿视图的键，发完按它切回去
  h = mk({ active: '', draftKey: '/ws/x' });
  r = await h.go();
  assert(r === 'done' && h.env.switches.join() === 'sess_target' && h.env.toDraft === '/ws/x', '原来停在新建会话视图：发完按草稿视图的键切回去（实际 ' + JSON.stringify(h.env.toDraft) + '）');
});

// 截断续写（truncationTick）：处理时出异常、拿不到宿主的状态——这一行不标记、下一轮重新处理，
// 同一行只写一条记录。以前异常直接往上抛，被定时器那一层吞掉，记录里什么都看不到
run('截断续写：出异常、拿不到状态时不标记、只记一条；点取消后不标记，等冷却窗口', async () => {
  const fn = extractBinding(acSrc, 'truncationTick', acMask);
  assert(!!fn, '截取 truncationTick');
  const mk = (results, opt = {}) => {
    const env = { calls: 0, logs: [] };
    const targetBox = { v: { el: { isConnected: true, dataset: {} } } };
    const inflightBox = { v: Boolean(opt.busy) };
    const rescueBox = { v: opt.pauseUntil || 0 };
    const f = new Function('inflightBox', 'rescueUntilBox', 'targetBox', 'truncStale', 'document', 'STOP_SEL', 'brokenTail', 'activeSessionId', 'getConfig', 'truncationTextFor', 'attemptContinue', 'errText', 'logEntry',
      ['let inflight = inflightBox.v;', 'let rescueUntil = rescueUntilBox.v;', 'const target = targetBox.v;', 'const TRUNCATION_STALE_MAX = 3;', fn,
        '\nreturn { truncationTick, busy: () => inflight, el: target.el };'].join('\n'))(
      inflightBox, rescueBox, targetBox, new Map(), { querySelector: () => (opt.stop ? {} : null) }, '#stop', () => targetBox.v, () => 'sess_a', async () => ({ enabled: opt.enabled !== false }),
      () => '接着写',
      async (o) => {
        env.calls += 1;
        const r = results[Math.min(env.calls - 1, results.length - 1)];
        if (r instanceof Error) throw r;
        return r;
      },
      (e) => String((e && e.message) || e), (e) => env.logs.push(e));
    return { f, env };
  };
  // 出异常：不往上抛、不标记、只记一条；“只许一路在发”的标记放开
  let h = mk([new Error('读输入框出错')]);
  await h.f.truncationTick();
  assert(h.f.el.dataset.zcodeproAc === undefined && h.env.logs.length === 1 && /处理截断续写时出异常.*读输入框出错/.test(h.env.logs[0].result) && !h.f.busy(),
    '出异常：不标记，写一条带异常内容的记录，标记放开（实际 ' + JSON.stringify(h.env.logs.map((l) => l.result)) + '）');
  await h.f.truncationTick();
  assert(h.env.calls === 2 && h.env.logs.length === 1, '下一轮重新处理，同一行只记一条（实际记了 ' + h.env.logs.length + ' 条）');
  // 拿不到宿主的状态：同样不标记、只记一条
  h = mk(['state-unavailable']);
  await h.f.truncationTick();
  await h.f.truncationTick();
  assert(h.f.el.dataset.zcodeproAc === undefined && h.env.logs.length === 1 && /没拿到宿主的自动继续状态/.test(h.env.logs[0].result), '拿不到宿主的状态：不标记，只记一条');
  // 用户在倒计时卡上点了取消：不标记、不记异常，冷却窗口到时再来
  h = mk(['cooldown']);
  await h.f.truncationTick();
  assert(h.f.el.dataset.zcodeproAc === undefined && h.env.logs.length === 0 && !h.f.busy(), '点取消：不标记，下一轮按冷却窗口再说');
  // 2026-12-16 改：有回合在跑、等待期间那一行被重画，这两种不再把那一行标成跳过。以前标了之后，
  // 回合停下来、这一行确实被掐断，也不再续写
  h = mk(['turn-running']);
  await h.f.truncationTick();
  assert(h.f.el.dataset.zcodeproAc === undefined && h.env.logs.length === 0 && !h.f.busy(), '结果 turn-running：不标记、不记异常，标记放开');
  h = mk(['stale']);
  for (let i = 0; i < 3; i += 1) await h.f.truncationTick();
  assert(h.f.el.dataset.zcodeproAc === undefined && h.env.calls === 3, '结果 stale：不标记，下一轮重新判断（实际调用 ' + h.env.calls + ' 次）');
  for (let i = 0; i < 2; i += 1) await h.f.truncationTick();
  assert(h.env.calls === 3, '连续 3 次都被重画：这个会话的截断续写停掉，不再重试（实际调用 ' + h.env.calls + ' 次）');
  h = mk(['stale', 'stale', 'turn-running', 'stale', 'stale', 'stale']);
  for (let i = 0; i < 6; i += 1) await h.f.truncationTick();
  assert(h.env.calls === 6, '中间等到过“回合在跑”：连续次数从头算，之后被重画照样重试（实际调用 ' + h.env.calls + ' 次）');
  await h.f.truncationTick();
  assert(h.env.calls === 6, '从头算之后连续 3 次：同样停掉');
  // 这个会话已经有一张等着用户处理的卡片：那一行标掉，不再自动续写
  h = mk(['rejected']);
  await h.f.truncationTick();
  assert(h.f.el.dataset.zcodeproAc === 'skip' && h.env.logs.length === 0, '结果 rejected：标记为跳过');
  // 回合还在跑：收尾像被掐断也只是暂时的样子，不进继续决策（以前照样认成截断、占着标记等满起步等待）
  h = mk(['sent'], { stop: true });
  await h.f.truncationTick();
  assert(h.env.calls === 0 && !h.f.busy() && h.f.el.dataset.zcodeproAc === undefined, '回合还在跑：不处理、不标记');
  // 关着自动继续、另一路正拿着标记、处于暂停期：不进继续决策
  for (const opt of [{ enabled: false }, { busy: true }, { pauseUntil: Date.now() + 10000 }]) {
    h = mk(['sent'], opt);
    await h.f.truncationTick();
    assert(h.env.calls === 0, '关着、另一路在发、暂停期（' + JSON.stringify(opt) + '）：不进继续决策');
  }
});

// 设置页保存自动继续配置之后通知页面重新读配置：自动继续把配置缓存 30 秒，不通知的话刚在设置里
// 关掉的自动继续，接下来半分钟里还可能接着发“继续”
run('设置页：保存自动继续配置、改“显示模拟失败按钮”之后，通知页面重新读配置', () => {
  const src = readSrc('../src/inject/features/settings-dialog.js');
  const i = src.indexOf('const persistAc = async () => {');
  assert(i > 0, '找到保存自动继续配置的那段代码');
  const body = src.slice(i, src.indexOf('const saveAcSoon', i));
  const dispatch = body.indexOf("window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));");
  assert(dispatch > body.indexOf('if (!res.ok)'), '保存成功之后派发“配置变了”的事件（保存失败时不派发）（实际位置 ' + dispatch + '）');
  const j = src.indexOf("body: { config: { ...base, showSimFailButton: on } }");
  const seg = src.slice(j, j + 420);
  assert(j > 0 && /else window\.dispatchEvent\(new CustomEvent\('zcodepro:config-changed'\)\);/.test(seg), '“显示模拟失败按钮”保存成功后也派发');
  const ac = readSrc('../src/inject/features/auto-continue.js');
  assert(/window\.addEventListener\('zcodepro:config-changed', \(\) => \{ dropConfigCache\(\); \}\);/.test(ac), '自动继续收到事件后丢掉缓存的配置');
  // 在飞的旧请求回来不能把旧值写回缓存：录屏实测开关后按钮 13~26 秒才变，靠的就是这道代数保护
  assert(/let configGen = 0;/.test(ac) && /if \(gen !== configGen\) return merged;/.test(ac), '自动继续配置加了代数保护，在飞旧请求不写回缓存');
});

// 倒计时那项设置的说明：只要输入框里有草稿就先弹卡，不分是不是刚改过的
run('语言文件：倒计时设置项的说明里，草稿不再说成“刚改过的”；这一组 15 条和钩子提示在各语言里都有译文', async () => {
  assert(/输入框里有草稿/.test(zhDict.acSwitchCountdownHint) && !/刚改过草稿/.test(zhDict.acSwitchCountdownHint), '中文说明写的是“输入框里有草稿”');
  const en = (await import('../src/inject/locales/en.js')).default;
  assert(/have a draft in the input/.test(en.acSwitchCountdownHint) && !/just edited a draft/.test(en.acSwitchCountdownHint), 'en：说明写的是“输入框里有草稿”，不再是“刚改过的草稿”');
  // 2026-12-16：这一组 15 条以前在其余 8 种语言里是英文原文占位。现在每种语言都要有自己的译文
  //（以前这条测试反过来要求它们保持英文）
  const group = ['acInPageGroup', 'acSwitchBack', 'acSwitchBackHint', 'acSwitchCountdown', 'acSwitchCountdownHint', 'acRetryDelay', 'acRetryDelayHint',
    'acRetryFactor', 'acRetryFactorHint', 'acSwitchOff', 'acSwitchNow', 'acCancelThis', 'acMaxConsecutiveHint', 'acResendAfter', 'acResendAfterHint'];
  for (const code of ['es', 'hi', 'id', 'ja', 'ko', 'pt', 'ru', 'tr']) {
    const { default: d } = await import(`../src/inject/locales/${code}.js`);
    assert(!/刚改过草稿/.test(d.acSwitchCountdownHint) && !/just edited a draft/.test(d.acSwitchCountdownHint), code + '：说明里没有“刚改过的草稿”');
    const english = group.filter((k) => !d[k] || d[k] === en[k]);
    assert(english.length === 0, code + '：15 条都是本语言的译文（还是英文或为空: ' + english.join(',') + '）');
    assert(d.acHookStaleHint && d.acHookStaleHint !== en.acHookStaleHint, code + '：钩子没跟着运行的提示有译文');
  }
});

// —— 2026-12-16 ——
// 失败卡片上的“继续”点下去没反应：卡片是因为“没发成 / 发了没跑起来”弹的，宿主记的正好是
// “这次失败发过一次”（就是没成的那次），卡片弹出之后并没有新的发送。以前只看失败时间对不对得上，
// 这两种卡片上的“继续”点下去什么都不发生，卡片还照样关掉。现在要看卡片弹出之后有没有发过
run('失败卡片上的“继续”：卡片是自己那次没发成时弹的，点了要真的发；卡片弹出之后别的路已经发过了，才不重复发', async () => {
  const fn = extractBinding(acSrc, 'continueInPageFromCard', acMask);
  const hold = extractBinding(acSrc, 'holdInflight', acMask);
  assert(fn && hold, '截取 continueInPageFromCard / holdInflight');
  const mk = (task, state) => {
    const env = { sends: [], posts: [] };
    const f = new Function('inflightBox', 'sleep', 'dismissCountdown', 'logEntry', 'switchAndWait', 'fetchState', 'rejectedSessions', 'inPageAway',
      'readComposerDraft', 'draftHasContent', 'draftUnsupported', 'sendInPage', 'rpc', 't', 'restoreSidebar', 'task',
      ['let inflight = inflightBox.v;', 'let rescueUntil = 0;', hold, fn,
        '\nreturn { continueInPageFromCard, rejectedSessions, inPageAway };'].join('\n'))(
      { v: false }, async () => {}, () => {}, () => {}, async () => true, async () => state,
      new Set(['sess_t']), new Set(), () => null, () => false, () => false,
      async (sid, text) => { env.sends.push([sid, text]); return { ok: true }; },
      async (path, o) => { env.posts.push([path, o && o.body]); return { ok: true }; },
      AC_T, async () => {}, task);
    return { f, env, run: () => f.continueInPageFromCard(task, '继续') };
  };
  // 1) 卡片是“点了发送但没跑起来”之后弹的：宿主记的发送时间（900）早于卡片弹出时间（1000）
  let h = mk({ sessionId: 'sess_t', failedAt: 'F1', shownAt: 1000 }, { sessions: { sess_t: { sentFor: 'F1', lastAt: 900 } } });
  let r = await h.run();
  assert(r === '' && h.env.sends.length === 1 && h.env.posts.some((p) => p[1] && p[1].op === 'record-send' && p[1].failedAt === 'F1'),
    '卡片弹出之后没有新的发送：点了就发，并记下这次失败已发（实际发送 ' + h.env.sends.length + ' 次）');
  assert(!h.f.rejectedSessions.has('sess_t'), '发成功：“不再自动重发”的限制撤掉');
  // 2) 卡片弹出之后，横幅那条路已经为同一次失败发过了：不重复发
  h = mk({ sessionId: 'sess_t', failedAt: 'F1', shownAt: 1000 }, { sessions: { sess_t: { sentFor: 'F1', lastAt: 1500 } } });
  r = await h.run();
  assert(r === '' && h.env.sends.length === 0 && !h.f.rejectedSessions.has('sess_t'), '卡片弹出之后已经发过：不再发第二遍，按成功处理');
  // 3) 宿主记的是另一次失败：和这张卡片无关，照常发
  h = mk({ sessionId: 'sess_t', failedAt: 'F2', shownAt: 1000 }, { sessions: { sess_t: { sentFor: 'F1', lastAt: 1500 } } });
  r = await h.run();
  assert(r === '' && h.env.sends.length === 1, '记录的是别的失败：照常发');
  // 4) 卡片条目上没有弹出时间（到上限的那种卡片）：维持以前的做法，只看失败时间
  h = mk({ sessionId: 'sess_t', failedAt: 'F1' }, { sessions: { sess_t: { sentFor: 'F1', lastAt: 900 } } });
  r = await h.run();
  assert(r === '' && h.env.sends.length === 0, '没有弹出时间的卡片：和以前一样按“已发过”处理');
});

// 启动器退出时，宿主的存活文件（zcodepro.pid）要留到退出才删。dispose 是热替换交棒时也用的，
// 里面会让这一代不再管这个文件：先 dispose 再摘文件的话，文件就留在磁盘上，里面是一个已经退出的
// 进程号，空回复续写的钩子查到它会当作 zcode-pro 没在运行
run('启动器退出清理：先摘宿主的存活文件，再 dispose', () => {
  const src = readSrc('../src/host/main.mjs');
  const i = src.indexOf('const shutdownCleanup = () => {');
  assert(i > 0, '找到退出清理函数');
  const body = src.slice(i, src.indexOf("process.on('SIGINT'", i));
  const a = body.indexOf('helperMod.releaseHelperPidFiles?.()');
  const b = body.indexOf('helperMod.dispose?.()');
  assert(a > 0 && b > 0 && a < b, '退出清理里先摘存活文件、后 dispose（实际位置 ' + a + ' / ' + b + '）');
  // 勾选“发完切回”一变，卡片上的说明当场跟着变
  const ac = readSrc('../src/inject/features/auto-continue.js');
  assert(/if \(backCheck\) backCheck\.onchange = tickText;/.test(ac), '倒计时卡的“发完切回”勾选框：一变就重写说明文字');
  // 切换那条路两种没发成的情况（摘不走、放不回的草稿）也记一条
  assert(/reason === 'draft-unsupported' \|\| reason === 'takeout-failed'/.test(ac), '切换那条路：草稿摘不走、放不回的两种情况有记录');
  // 宿主：截断续写不带失败时间时，不清掉原来记的那次失败
  const host = readSrc('../src/host/helper.mjs');
  assert(/sentFor: typeof body\?\.failedAt === 'string' && body\.failedAt \? body\.failedAt\.slice\(0, 40\) : cur\.sentFor \|\| ''/.test(host),
    '宿主记发送：空的失败时间不覆盖原来的 sentFor');
});

await Promise.all(pendingRuns);
console.log(failed ? 'FAILED' : 'all ok');
process.exit(failed);
