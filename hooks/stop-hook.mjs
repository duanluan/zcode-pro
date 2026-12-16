#!/usr/bin/env node
// ZCode 的回合停止钩子（Stop hook）：回合正常结束、模型这一步没有调用工具时 ZCode 会运行它。
// 这里只做一件事：回复是空的，就让 agent 在原会话接着跑（ZCode 自己渲染，和正常问答一样）。
//
// ZCode 调用这个钩子时的约定（Stop hook）：
//   stdin: 一行 JSON { hookEventName:"Stop", responseText, responsePreview, sessionId, turnId, ... }
//   stdout: {"continue":true,"additionalContext":"<继续文本>"} → agent 带着这句话继续；
//           没有输出 → 不继续。每轮最多连续继续 3 次（ZCode 自身限制）。
//
// 钩子只在正常结束时运行：回合失败、用户点停、输出长度触顶都不运行（2026-12-13 读 ZCode
// 安装包确认：钩子只有这一个调用处，本机 93 次用户点停之后一次都没有触发过）。所以这里
// 不判“截断”“已取消”“永久失败”——那几种情况走不到这里，拿回复正文去猜只会误判
//（改之前两天半里误判 30 次、错误地续写 1 次）。
//
// 开关与文案走 auto-continue.json，位置和 zcode-pro 宿主相同：ZCODE_DATA_BASE_DIR，没设时用
// 主目录，再拼 .zcode。宿主不在运行时（读不到它的进程号文件，或那个进程已经退出）什么都不做：
// 卸载 zcode-pro 之后 ZCode 配置里可能还留着这条登记。
import { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function dataRoot() {
  const base = (process.env.ZCODE_DATA_BASE_DIR || '').trim() || homedir();
  return join(base, '.zcode');
}

// 没填继续提示词时用哪一句：按 ZCode 的界面语言取，和设置页显示的默认值是同一份
//（src/inject/features/auto-continue.js 的 CONTINUE_TEXT_BY_LOCALE，改一处要同步改另一处）。
// 钩子是 ZCode 另起的进程，读不到页面里的语言，改看桌面设置（数据根下的 v2/setting.json）：
// 先看界面语言的两个字段（uiLocalePreference、uiLocale），再看旧字段（localePreference、locale），
// 都认不出再看系统语言；都不认识用英文
const CONTINUE_TEXT_BY_LOCALE = {
  'zh-CN': '继续',
  'en-US': 'continue',
  'ja-JP': '続けて',
  'ko-KR': '계속',
  'ru-RU': 'Продолжай',
};
function languageOf(value) {
  const s = String(value || '').trim().toLowerCase();
  return s.startsWith('zh') ? 'zh-CN'
    : s.startsWith('ja') ? 'ja-JP'
    : s.startsWith('ko') ? 'ko-KR'
    : s.startsWith('ru') ? 'ru-RU'
    : s.startsWith('en') ? 'en-US' : '';
}
function defaultContinueText() {
  let setting = null;
  try { setting = JSON.parse(readFileSync(join(dataRoot(), 'v2', 'setting.json'), 'utf8')); } catch { setting = null; }
  if (setting && typeof setting === 'object') {
    for (const key of ['uiLocalePreference', 'uiLocale', 'localePreference', 'locale']) {
      const hit = languageOf(setting[key]);
      if (hit) return CONTINUE_TEXT_BY_LOCALE[hit];
    }
  }
  const hit = languageOf(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG);
  return CONTINUE_TEXT_BY_LOCALE[hit || 'en-US'];
}

// 宿主启动时写下自己的进程号（zcodepro.pid）。进程还在不在
function helperAlive() {
  try {
    const pid = Number(readFileSync(join(dataRoot(), 'zcodepro.pid'), 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // 进程在，只是没权限给它发信号
  }
}

function readConfig() {
  try {
    return JSON.parse(readFileSync(join(dataRoot(), 'auto-continue.json'), 'utf8'));
  } catch {
    return {};
  }
}

// 诊断日志：每次收到什么、怎么判的。只写文件不写 stdout，避免污染发给 ZCode 的判定结果。
// 不记收到的整段输入（里面是模型的回复正文）：只记长度和回复结尾的 120 个字
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_FILE = join(dataRoot(), 'stop-hook.log');
function log(msg) {
  // 裁剪失败（比如文件被别的钩子进程占着）不耽误记这一条
  try { trimLogIfNeeded(); } catch { /* 下次再裁 */ }
  try {
    appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + msg + '\n');
  } catch {
    /* 日志写不进去不影响判定 */
  }
}

// 超过 1MB 就只留后半。从一条记录的开头截，不从记录中间截。
// 裁完先写到临时文件再改名顶替：几个会话同时结束时会同时跑几个钩子，直接往原文件上写，
// 另一个进程这会儿读到的可能是半份
function trimLogIfNeeded() {
  let size;
  try { size = statSync(LOG_FILE).size; } catch { return; }
  if (size <= LOG_MAX_BYTES) return;
  const lines = readFileSync(LOG_FILE, 'utf8').split('\n');
  let start = Math.floor(lines.length / 2);
  while (start < lines.length && !/\S+ === Stop hook 触发 ===$/.test(lines[start])) start += 1;
  const tmp = LOG_FILE + '.' + process.pid + '.tmp';
  writeFileSync(tmp, lines.slice(start).join('\n'));
  renameSync(tmp, LOG_FILE);
}

// 钩子的判定记录：每次续写（或者出异常）追加一行。宿主读记录时（/ac-log 接口，文件是
// auto-continue-log.json）按时间和其它记录合在一起，条目上带 source: 'hook'。
// 正常完成不记——它占绝大多数，记了会把记录刷满（记录只留最近 200 条）。
// 这个文件只有钩子往里追加，宿主只读不写。行数攒多了由钩子自己裁：超过 DECISION_TRIM_BYTES
// 就只留最后 DECISION_KEEP_LINES 行，同样先写临时文件再改名
const DECISION_FILE = join(dataRoot(), 'auto-continue-hook.log');
const DECISION_TRIM_BYTES = 64 * 1024;
const DECISION_KEEP_LINES = 200;
function noteDecision(result, sessionId) {
  try {
    appendFileSync(DECISION_FILE, JSON.stringify({ at: new Date().toISOString(), sessionId: sessionId || '', kind: 'hook', result }) + '\n');
    if (statSync(DECISION_FILE).size <= DECISION_TRIM_BYTES) return;
    const lines = readFileSync(DECISION_FILE, 'utf8').split('\n').filter((line) => line.trim());
    const tmp = DECISION_FILE + '.' + process.pid + '.tmp';
    writeFileSync(tmp, lines.slice(-DECISION_KEEP_LINES).join('\n') + '\n');
    renameSync(tmp, DECISION_FILE);
  } catch {
    /* 记不下来不影响判定 */
  }
}

function main() {
  let input = '';
  process.stdin.on('data', (c) => { input += c; });
  process.stdin.on('end', () => {
    let verdict = 'unknown';
    let sessionId = '';
    let alive = false;
    try {
      if (!helperAlive()) return; // 宿主没在运行：不判定，也不写任何文件
      // 自动继续关着时也一样什么都不写。以前每次回合结束都先往诊断日志里记“触发、收到的内容”，
      // 最后才看开关：关着功能的人日志照样一直在长，结论却永远是同一句。开关要先看，
      // 后面记的那行“收到什么”还带会话号——宿主靠它判断这条钩子有没有跟着每个会话的回合结束
      // 一起运行（设置页的提示，见 helper.mjs 的 stopHookStale）
      // 配置文件里写的不是对象（比如 null）时按空配置处理：以前这里直接取它的 enabled 会抛异常，
      // 每次回合结束都往判定记录里写一条“出异常”
      const cfg = readConfig() || {};
      if (typeof cfg !== 'object' || cfg.enabled === false) return;
      // 到这里才会在收尾时记“结论”（finally 里看 alive）：关着的时候连那一行也不记
      alive = true;
      log('=== Stop hook 触发 ===');
      const ev = JSON.parse(input);
      sessionId = typeof ev.sessionId === 'string' ? ev.sessionId : '';
      const text = String(ev.responseText || ev.responsePreview || '');
      log('stdin 长度=' + input.length + ' 回复长度=' + text.length + ' 回复结尾=' + JSON.stringify(text.slice(-120))
        + ' toolCallCount=' + String(ev.toolCallCount) + ' 会话=' + sessionId);
      if (text.trim()) { verdict = '正常完成，不继续'; return; }
      // 空回复：让它继续。没填提示词、或者填的全是空白，用当前界面语言的那一句
      const ctx = String(cfg.continueText || '').trim() || defaultContinueText();
      process.stdout.write(JSON.stringify({ continue: true, additionalContext: ctx }));
      verdict = '空回复，继续 输出=' + JSON.stringify(ctx);
      noteDecision('空回复，ZCode 的回合停止钩子发了“继续”', sessionId);
    } catch (e) {
      verdict = '异常不继续 ' + (e && e.message ? e.message : String(e));
      if (alive) noteDecision('ZCode 的回合停止钩子出异常，没有继续：' + String(e && e.message ? e.message : e).slice(0, 160), sessionId);
    } finally {
      if (alive) log('结论=' + verdict);
    }
  });
}

main();
