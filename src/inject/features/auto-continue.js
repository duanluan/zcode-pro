// 回合失败自动继续：回合因请求故障直接死亡（turn.failed）时，ZCode 会话流末尾渲染
// chat-error-banner 错误横幅（"An error occurred ... Please try again." /
// "Turn execution failed"）。这条失败路径不触发钩子（Stop 只在正常回合结束时跑），
// 由本特性补上：发现会话收尾处的失败就自动把任务接上——在会话窗口的输入框里发“继续”
//（不在窗口里的切过去发、发完切回；正忙着先弹倒计时卡让用户决定），界面外会话
//（手机端、后台）切过去同样适用。回合正常结束、只是回复是空的，那种由 ZCode 的回合停止
// 钩子（hooks/stop-hook.mjs）让 agent 在原会话里接着跑；钩子只在回合正常结束时运行，
// 失败、用户点停、输出长度触顶这几种都走不到它，全由这里管，两边管的情况不重叠。
// 认证、余额、模型不存在等重试也不会好的错误和用户手动停止（cancelled）不打扰。
// 截断的回复也会接着写。开关与文案走 ~/.zcode/auto-continue.json。
// 回合在用户自己的会话进程里跑；会话不在窗口里时切过去发、发完切回原来打开的会话，
// 切不过去（侧栏里找不到它的行）就弹卡片，卡片上的“继续”会再试一次。
import { rpc, uiLocale, t, errText } from '../core.js';
import { showCornerCard } from '../ui.js';
import { inDraftView, currentDraftKey, switchTo } from './session-switch.js';

const SCAN_MS = 2000;
const BANNER_SEL = '[data-testid="chat-error-banner"]';
const STOP_SEL = '[data-testid="v4-stop"]';
const INPUT_SEL = '[data-testid="v4-composer-input"]';
// 输入区整体容器（含附件/注释/输入框等）。倒计时卡贴在它上面，不能贴在输入框本身上面：
// 输入框上方还有“N 条注释”、已附图片这些，贴输入框会把它们盖住
const COMPOSER_DOCK_SEL = '[data-v4-composer-dock="true"]';
const SEND_SEL = '[data-testid="v4-composer-send"]';
const ROW_SEL = '[data-testid^="v4-row-"]';

// 失败后重试的等待：第一次等 custom.startSec 秒，之后每次乘 custom.factor（1 到 10，默认 1.2）
// 截断续写每会话的额度（内部常量，不进设置页）
const TRUNCATION_LIMIT = 3;
// 同一次失败重发的冷却窗口：继续发出后进程没跑起来（没有新回合事件）时，
// 不能因为 sentFor 一直匹配就永远不再重试。超过这个窗口允许再发一次
// 同一次失败的重发窗口默认 5 分钟（可配：resendAfterMin）
const RESEND_AFTER_MIN_DEFAULT = 5;
// 没有全局总量上限：多会话同时卡住时每个会话各按自己的连续失败次数算，
// 繁忙类失败不计次数、可以一直继续。以前有一个“全局每小时 20 次”的上限，它不分会话、
// 到了之后把之后所有会话的继续都静默丢掉，已经去掉（全局时间戳 stamps 也一并去掉）

// 默认提示词按 ZCode 的界面语言取值（官方支持 zh-CN / en-US / ja-JP / ko-KR / ru-RU），
// 与设置页显示的默认值一致；界面文案同样跟随这五种语言。回合停止钩子（hooks/stop-hook.mjs）
// 里有一张同样的表：它读不到页面里的语言，按桌面设置判断，改这里要同步改那里
const CONTINUE_TEXT_BY_LOCALE = {
  'zh-CN': '继续',
  'en-US': 'continue',
  'ja-JP': '続けて',
  'ko-KR': '계속',
  'ru-RU': 'Продолжай',
};
export function defaultContinueText() {
  return CONTINUE_TEXT_BY_LOCALE[uiLocale()] || CONTINUE_TEXT_BY_LOCALE['en-US'];
}
const TRUNCATION_CONTINUE_TEXT_BY_LOCALE = {
  'zh-CN': '上一条回复疑似在输出中途被截断。请接着已生成的内容继续输出，从中断处往下写，不要重复任何已经生成的内容。',
  'en-US': 'The previous reply appears to have been cut off. Continue from where it stopped, without repeating anything already generated.',
  'ja-JP': '前回の回答は出力の途中で途切れた可能性があります。生成済みの内容の続きから、中断した箇所を書き進めてください。すでに出力した内容は繰り返さないでください。',
  'ko-KR': '이전 답변이 출력 도중에 잘린 것 같습니다. 이미 생성된 내용에 이어서 중단된 지점부터 계속 작성해 주세요. 이미 생성된 내용은 반복하지 마세요.',
  'ru-RU': 'Похоже, предыдущий ответ был обрезан на середине. Продолжите с того места, где он остановился, не повторяя уже сгенерированный текст.',
};
function defaultTruncationText() {
  return TRUNCATION_CONTINUE_TEXT_BY_LOCALE[uiLocale()] || TRUNCATION_CONTINUE_TEXT_BY_LOCALE['en-US'];
}

// 没有保存过提示词时才用当前语言的默认值；已保存的值（包括旧语言的内置默认）保持不变。
// 用户想换成当前语言的默认值，把设置页里的输入框清空即可：输入框留空时显示的就是当前语言的默认值
const truncationTextFor = (value) => {
  const text = String(value || '').trim();
  return text || defaultTruncationText();
};
const continueTextFor = (value) => {
  const text = String(value || '').trim();
  return text || defaultContinueText();
};

const DEFAULTS = {
  enabled: true,
  continueText: '',
  truncationContinueText: '',
  // 继续节奏：繁忙后第一次等多久（秒），之后每次乘倍数
  custom: { startSec: 30, factor: 1.2 },
  // 同一会话连续失败多少次后停止自动继续；该会话任何回合正常完成就归零
  maxConsecutive: 5,
  stuckAfterMin: 30,
  // 自动切过去发完之后要不要切回原来正在看的会话。
  // inPageAutoSwitch 是旧的“自动切换到失败会话中继续”开关，2026-12-13 并进总开关后不再
  // 读它（设置页那一行已删）；键和默认值留着，老配置文件还能原样解析
  inPageAutoSwitch: true,
  inPageSwitchBack: true,
  // 窗口内发送前等输入框稳定的最短时间（毫秒，见 waitComposerSettled）。机器慢、切会话后
  // 输入框换得比这个慢时，在配置文件里改大
  inPageSettleMs: 800,
  // 用户正用着界面时，切到后台会话发“继续”会打断他：先在输入框上方弹一张倒计时卡，
  // 这么多秒后才切（倒计时里可“立即切换 / 取消这次 / 关闭自动继续”）。空闲时直接切、不弹卡
  switchCountdownSec: 15,
  // 调试模式（devActive）下，输入框旁边是否显示“模拟失败”按钮。默认显示，可在
  // 设置 → 调试 里关掉
  showSimFailButton: true,
  // 点“取消”之后，同一次失败隔多久再处理（分钟）。也是“这次失败已处理”的冷却窗口
  resendAfterMin: 5,
  // 用户追加的永久性错误关键词；代码里的默认表始终生效，追加项叠加在上面
  extraPermanentPatterns: [],
  // 永久性错误关键词（正则，命中不自动继续），与插件引擎同一份配置可覆盖
  permanentPatterns: [
    '\\b40[123]\\b',
    'unauthorized', 'forbidden', 'authentication', 'invalid[_ -]?api[_ -]?key', 'api[_ -]?key',
    'credential', '鉴权', '认证失败', '凭证', '无效的密钥',
    'insufficient (balance|funds|quota)', '余额不足', '欠费',
    'billing', 'payment required', 'quota exceeded', '配额(不足|已用|用尽)', '免费额度',
    '使用上限', '每周.{0,4}上限', '每月.{0,4}上限', 'usage limit',
    'model not found', 'unknown model', 'no such model', 'no model available', 'current model is unavailable',
    '模型不存在', '无可用模型', '当前模型不可用',
    'access denied', 'permission denied',
    'context[_ -]length', 'prompt (is )?too long', '上下文(超|过|长度)', '输入过长', 'token limit',
    'exceeded the provider context window',
    // 免费层级停用（如 Ling 3.1 Flash tier has been retired）：403 但正文只有这句
    // 英文提示，不含状态码，重试必然再失败
    'tier has been retired', 'now a paid model',
    'param incorrect', 'invalid[_ -]?request', 'invalid[_ -]?parameter', '参数(错误|不正确|无效)',
    // 官方会把已知错误本地化后再显示；补上日/韩/俄的同类措辞，避免一直继续永久失败
    '認証(に失敗|エラー|が必要)', 'ログイン.*(期限|失効|必要)', 'サインイン.*(期限|失効|必要)',
    'クォータ.*(使い切|超過|不足|上限)', '残高.*不足',
    'モデル.*(見つかりません|利用できません|利用できなく|ありません|含まれていません)', 'コンテキスト.*(長|超過|上限)',
    '인증.*(실패|오류|필요)', '로그인.*(만료|필요)',
    '할당량.*(초과|부족|모두 사용|한도)', '잔액.*부족',
    '모델.*(찾을 수 없|사용할 수 없|없습니다|포함되어 있지 않)', '컨텍스트.*(길|초과|한도)',
    'аутентификац.*(ошиб|неудач|требуется)', 'сеанс.*(истёк|истек)', 'войд.*снова',
    'квот.*(израсходован|превышен|недостаточно)', 'баланс.*недостаточно',
    'модель.*(не найдена|недоступна|не входит)', 'нет доступной модели', 'контекст.*(длин|превыш)',
  ],
};

let cachedCfg = null;
let cachedAt = 0;
// 配置代数：每次丢缓存 +1。在飞的旧请求回来时若代数已变，就不把旧值写回缓存。
// 不加这道，新值保存后的通知刚清掉缓存，保存前发出的旧请求一回来就把旧值装回去，
// 再等满 30 秒才刷新（录屏实测开关后 13~26 秒才变）。写法与 core.js 里 /config 的 getConfig 一致。
let configGen = 0;
function dropConfigCache() {
  cachedCfg = null;
  cachedAt = 0;
  configGen += 1;
}

async function getConfig() {
  const now = Date.now();
  if (cachedCfg && now - cachedAt < 30000) return cachedCfg;
  const gen = configGen;
  const res = await rpc('/auto-continue');
  const raw = res.ok && res.config && typeof res.config === 'object' ? res.config : {};
  // 浅合并，但两个键要单独处理：
  // - custom 是对象，磁盘上缺一个字段时要能回落到默认的不丢另一个
  // - 关键词是「默认 + 追加」，磁盘上的旧 permanentPatterns（整份快照）不再生效，
  //   只有 extraPermanentPatterns 叠加在默认表上
  const { permanentPatterns: legacyPatterns, extraPermanentPatterns, custom, ...rest } = raw;
  const merged = {
    ...DEFAULTS,
    ...rest,
    custom: { ...DEFAULTS.custom, ...(custom && typeof custom === 'object' ? custom : {}) },
    extraPermanentPatterns: Array.isArray(extraPermanentPatterns)
      ? extraPermanentPatterns
      : [],
    // 永久性错误关键词：代码默认 + 用户追加（旧 permanentPatterns 只作为过渡期的追加项，
    // 它有内容说明用户曾自定义过；helper 迁移时已把它删掉，这里兜底读一次）
    permanentPatterns: [
      ...DEFAULTS.permanentPatterns,
      ...(Array.isArray(extraPermanentPatterns) ? extraPermanentPatterns : []),
      ...(Array.isArray(legacyPatterns) ? legacyPatterns.filter((p) => !DEFAULTS.permanentPatterns.includes(p)) : []),
    ],
  };
  // 代数在等待期间变了说明配置刚改过：这次结果是改之前读到的旧值，只返回不写缓存，
  // 下一次读取会重新去问宿主拿新值。与 core.js 里 /config 的做法对齐。
  if (gen !== configGen) return merged;
  cachedCfg = merged;
  cachedAt = now;
  return cachedCfg;
}

// 继续节奏的两个实际数字：起步等待取设置里的那个数，倍数固定
function rhythmOf(cfg) {
  const startSec = Number(cfg.custom?.startSec);
  const factor = Number(cfg.custom?.factor);
  return {
    startSec: Number.isFinite(startSec) ? Math.max(0, startSec) : DEFAULTS.custom.startSec,
    factor: Number.isFinite(factor) ? Math.min(10, Math.max(1, factor)) : DEFAULTS.custom.factor,
  };
}

// 重发窗口（毫秒）：设置里的分钟数，没配置用默认 5 分钟
function resendAfterMs(cfg) {
  const m = Number(cfg && cfg.resendAfterMin);
  return (Number.isFinite(m) && m > 0 ? m : RESEND_AFTER_MIN_DEFAULT) * 60 * 1000;
}

// 第 n 次连续失败要等多久：起步等待 × 倍数^(n-1)（倍数 1 = 不递增）
function delayFor(n, cfg) {
  const { startSec, factor } = rhythmOf(cfg);
  const times = Math.max(1, n);
  return Math.round(startSec * Math.pow(Math.max(1, factor), times - 1) * 1000);
}

function compile(patterns) {
  return (Array.isArray(patterns) ? patterns : [])
    .map((src) => { try { return new RegExp(src, 'i'); } catch { return null; } })
    .filter(Boolean);
}

function isPermanent(text, cfg) {
  return compile(cfg.permanentPatterns).some((re) => re.test(text));
}

// “请求被取消”的失败横幅 / 失败原因（如 “Model request was cancelled.”）。这句话是 ZCode 自己
// 写的：它中止自己发出去的模型请求时就报这个。中止有两种来头——用户点了停止、用户在回合
// 还在跑的时候又发了一条新消息，两种都不该再发“继续”。光看文案分不出是哪一种，也不说明
// 是不是用户操作的：是不是用户停的由宿主按“失败前 10 秒内有没有停止事件”判断（/ac-stuck
// 失败条目的 stopped）。这个函数只在拿不到宿主答案时（宿主没响应）当保守的兜底
function isCancelled(text) {
  return /\bcancel+ed?\b|已取消|已停止|手动停止|キャンセル|中止|취소|중지|отмен|остановлен/i.test(text);
}

// 供应商“繁忙”一类的瞬时失败：等一等就能接上。Start Plan 会话在窗口里继续时，
// 只有这类失败不计次数（判定在永久性错误之后做，命中永久性错误的早就跳过了）
const BUSY_RE = /繁忙|稍后重试|稍候|busy|try again later|rate[\s_-]?limit|too many requests|\b429\b|overload|high demand|混雑|混み合|혼잡|занят|перегружен|ocupado|sibuk|व्यस्त|meşgul/i;
function isBusy(...texts) {
  return BUSY_RE.test(texts.filter(Boolean).join(' '));
}

// 官方横幅带 data-error-code（如 providerBusiness.1005）；这些码是重试也不会好的。
// 429 不在这里：它是“太忙，等会儿再来”，和下面按状态码判的规则一致（7 天里 81 次 429，
// ZCode 自己判 54 次可重试）。真的不可重试的那些由宿主带过来的 retryable 认（isNoRetryFailure）
const PERMANENT_CODES = [
  'model_config_missing',
  'ZCODE_RUNTIME_MODEL_UNAVAILABLE',
  'ZCODE_BIGMODEL_TEAM_PLAN_MEMBER_REQUIRED',
];
function isPermanentCode(code) {
  const s = String(code || '').trim();
  if (PERMANENT_CODES.some((n) => s === n || s.endsWith('.' + n) || s.endsWith(':' + n))) return true;
  return /(?:^|[.\-_/:])(?:401|402|403|1005|1006|3001|3006)$/.test(s);
}

// 请求失败的 HTTP 状态码（宿主从 model.request.failed 的 context.statusCode 带过来）：
// 401/402/403 是认证、欠费、没权限，再重试也是同一个结果。看状态码不看正文，是因为
// 供应商的正文说法会变（“the organization is out of credit” 不含关键词表里的任何一种
// 措辞，2026-12-07 实测放过了 4 次必然失败的继续）。429 不在这里：它是“太忙，等会儿
// 再来”，按临时故障处理才有意义
const PERMANENT_STATUS = new Set([401, 402, 403]);
function isPermanentStatus(code) {
  const n = Number(code);
  return Number.isFinite(n) && PERMANENT_STATUS.has(n);
}

// ZCode 自己判了“这次请求不再重试”、而且原因属于再发也不会好的那几种失败。宿主从运行日志的
// model.request.failed 事件里带出 retryable 和 reason（/ac-stuck 的失败条目）。
// 原因只认这几种，和 ZCode 自己“停止重试”的规则一致：鉴权失败、没配置供应商、请求无效（含模型
// 不存在）、超出上下文、额度类的限流（可重试的限流 retryable 是 true，不会进来）。
// 不认的几种：取消（是不是用户停的另有判断）、未知（ZCode 自己对它接着重试）、服务端错误和
// 网络错误（隔一会儿再发是有机会成功的；7 天里有 3 次 502、1 次网络错误被判成不可重试）。
// 老版本宿主不带这两个字段：不带就不判
const NO_RETRY_REASONS = new Set(['auth_failed', 'provider_not_configured', 'invalid_request', 'context_exceeded', 'rate_limited']);
function isNoRetryFailure(f) {
  return Boolean(f) && f.retryable === false && NO_RETRY_REASONS.has(String(f.reason || ''));
}

// 会话流收尾处的失败横幅：横幅所在的行是最后一行（任务死在收尾上）才算数；
// 排在中间的历史横幅（用户已在后面说过话）不动
function trailingBanner() {
  const banners = [...document.querySelectorAll(`${BANNER_SEL}:not([data-zcodepro-ac])`)];
  if (!banners.length) return null;
  const rows = [...document.querySelectorAll('[data-testid^="v4-row-"]')];
  const lastRow = rows.length ? rows[rows.length - 1] : null;
  for (const b of banners) {
    const row = b.closest('[data-testid^="v4-row-"]');
    if (!row || !lastRow || row === lastRow) return b;
  }
  return null;
}

// 这张横幅是否还在会话收尾处（不看处理标记，trailingBanner 只找没处理过的）：
// 它所在的行仍是最后一行，或者它根本不在行里（画在输入框上方）
function isTrailing(el) {
  if (!el.isConnected) return false;
  const row = el.closest(ROW_SEL);
  if (!row) return true;
  const rows = document.querySelectorAll(ROW_SEL);
  return rows.length > 0 && rows[rows.length - 1] === row;
}

// 自动继续：等待靠节奏档、计数靠宿主状态文件；发送一律在会话窗口的输入框里发（见
// sendInPage），不在窗口里的切过去发、发完切回。
// 老版本在这里维护「页面内存里的 30 分钟窗口 + 往输入框写继续」，两个问题：
// 1) 窗口和指数退避相互压制（默认 2 分钟 × 1.3 时 30 分钟最多 6 次，上限填 8 碰不到）；
// 2) 窗口全局共用，一个会话反复失败会吃掉另一个会话的额度。
// 现在只问宿主一件事：这个会话连续失败几次。

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 往 Lexical 输入框写入文本：execCommand 走原生输入路径，Lexical 会把文本纳入
// 自己的模型。注意 Windows 的 Chromium 上 execCommand 返回 true 但提交是异步的
//（实测立即读长度为 0，约 300ms 后才出现）——判定必须轮询等待，同步读会误判
// “没写进去”而追加事件派发，造成双份文本。写入前先全选清空，保证内容恰好一份；
// 事件派发只作为 execCommand 确认无产出后的兜底。
// 写之前先等输入框真能拿到焦点，最多等这么久（毫秒）
const COMPOSER_FOCUS_WAIT_MS = 10000;
// focusWaitMs：这次最多等多久，默认 COMPOSER_FOCUS_WAIT_MS；写字之后发现字被应用清空、
// 再写一次时用得短一些（见 clickSend）
async function fillComposer(text, focusWaitMs = COMPOSER_FOCUS_WAIT_MS) {
  // 等输入框能拿到焦点再写。切到有的会话时它要先当一小会儿只读（2026-12-12 在虚拟屏上的
  // 第二实例里实测：会话面板已经换成新会话，输入框还是 contenteditable="false"，过 1.7 到 2 秒
  // 才可编辑、才有焦点；也有不到半秒就换完的，哪一种情况会慢没有查清）。这期间 focus() 不起
  // 作用，写进去的字不落在任何地方；全选删除和插入文字作用的是当前有焦点的那一处，可能是
  // 别的地方。所以拿不到焦点就不写，每 100 毫秒再试一次，输入框换了节点就认新的
  let input = null;
  let focusable = false;
  for (let i = 0; i < Math.max(0, focusWaitMs) / 100; i += 1) {
    input = document.querySelector(INPUT_SEL);
    if (input) {
      input.focus();
      if (document.activeElement === input && input.getAttribute('contenteditable') === 'true') {
        focusable = true;
        break;
      }
    }
    await sleep(100);
  }
  if (!focusable) return false;
  input.focus();
  // 全选清空（选区套在输入框上，Lexical 顺着删除事件走自己的模型）
  const range = document.createRange();
  range.selectNodeContents(input);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  try { document.execCommand('delete'); } catch { /* 下一步全选插入会整体替换 */ }
  for (let i = 0; i < 10 && (input.textContent || '').length > 0; i += 1) await sleep(50);
  try { document.execCommand('insertText', false, text); } catch { /* 走兜底 */ }
  // 等异步提交（Windows 上约 300ms）
  for (let i = 0; i < 12; i += 1) {
    const cur = input.textContent || '';
    if (cur.includes(text)) return true; // 恰好一份（清空后插入，不会更多）
    await sleep(50);
  }
  // 兜底：派发 beforeinput/input（Lexical 处理 beforeinput）
  input.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  for (let i = 0; i < 10; i += 1) {
    if ((input.textContent || '').includes(text)) return true;
    await sleep(50);
  }
  return false;
}

// 发送按钮的可用状态由界面在文本写入后异步渲染（写完立刻查会读到旧的禁用状态），
// 轮询等它启用再点；每轮重新查按钮（元素可能被重建）；慢机器上按钮渲染可达数秒，等足 6 秒
//
// expectedText：输入框里应该有的文字（继续提示词）。每一轮点之前都先核对它：
// 1. 切到一个这次启动后还没打开过的会话时，应用会在打开过程中把输入框整个换成一个新的
//    （2026-12-12 在虚拟屏上的第二实例里实测：切过去 1.6 到 2 秒输入框能写了，写过字之后
//    3.4 到 4.3 秒输入框节点和它的上级全部换成了新的，新输入框是空的，之前写的字不在了；
//    换完再写，字留得住，发送按钮 50 毫秒后就可点。哪一些会话会换没有查清）。
//    字没了就再写一次，最多 SEND_REFILL_MAX 次
// 2. 输入框里的字变成了别的内容（不是刚写的那句）就不点：点下去发出去的是别人的字
// 3. 传了 sessionId 时，等的这几轮里用户切到了别的会话：不写也不点，发出去会发到别的会话里
// 返回 { outcome, refills }：outcome 是 'clicked'（点了）/ 'draft'（字不是刚写的那句，没有点）/
// 'no-send'（按钮一直不可点）/ 'switched'（等的期间切到了别的会话，没有点），refills 是字被清空后
// 又写了几次
const SEND_REFILL_MAX = 3;
// 再写时等输入框能拿到焦点最多等这么久（毫秒）：换上来的新输入框在实测里一出现就能写，
// 等不了太久也不该让用户停在别的会话里干等
const SEND_REFILL_FOCUS_WAIT_MS = 2000;
async function clickSend(expectedText = '', sessionId = '') {
  const want = String(expectedText).trim();
  let refills = 0;
  let attempts = 0;
  for (let i = 0; i < 15; i += 1) {
    // sessionId 传入时：等的这几轮里用户切了会话，输入框是别的会话的了，不写也不点
    if (sessionId && activeSessionId() !== sessionId) return { outcome: 'switched', refills };
    const send = document.querySelector(SEND_SEL);
    const input = document.querySelector(INPUT_SEL);
    const cur = input ? (input.textContent || '').trim() : '';
    if (cur && cur !== want) return { outcome: 'draft', refills };
    if (send && !send.disabled && cur === want) {
      send.click();
      return { outcome: 'clicked', refills };
    }
    // 写不进去也算一次尝试（按尝试次数计），否则输入框一直只读时会一轮一轮等到 150 秒
    if (!cur && attempts < SEND_REFILL_MAX) {
      attempts += 1;
      if (await fillComposer(want, SEND_REFILL_FOCUS_WAIT_MS)) refills += 1;
    }
    await sleep(400);
  }
  return { outcome: 'no-send', refills };
}

// 写一条自动继续记录（成功发送与跳过都会写）：记录是排查“为什么它没动”的唯一依据，
// 宿主持久化，刷新页面不丢
function logEntry(entry) {
  void rpc('/ac-log', {
    method: 'POST',
    body: { entry: { at: new Date().toISOString(), ...entry } },
  }).catch(() => { /* 记录失败不影响继续本身 */ });
}

// 回合正常结束但收尾内容坏了（原插件 Stop 钩子角色的 DOM 版）：最后一行是长回复且
// 代码围栏未闭合或以省略号收尾，多半是输出中途被掐断。只看可见会话最后一行，
// 阈值沿用插件引擎（长度 300、围栏奇偶）；空回复不在 DOM 判（伪空行太多，误报高）。
// 注意：只读得到当前打开的会话，界面外会话的截断发现不了（设置页说明里写了）。
function brokenTail() {
  const rows = [...document.querySelectorAll(ROW_SEL)];
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  if (!last.className.includes('assistant') || last.dataset.zcodeproAc) return null;
  const text = (last.innerText || '').trim();
  if (text.length < 300) return null;
  const fences = (text.match(/```/g) || []).length;
  if (fences % 2 === 1) return { el: last, kind: 'truncation' };
  if (/(\.\.\.|…)\s*$/.test(text)) return { el: last, kind: 'truncation' };
  return null;
}

let inflight = false;

// 当前状态快照（宿主持久化，按会话）：位置在 auto-continue-state.json
async function fetchState() {
  const res = await rpc('/ac-state').catch(() => null);
  if (!res || !res.ok) return null;
  return {
    sessions: res.sessions && typeof res.sessions === 'object' ? res.sessions : {},
    // 宿主按会话当前供应商判定的「不限次数」清单（Start Plan 等：
    // 繁忙/余额告警这类瞬时错误会反复失败，次数上限只会让它停在半路）
    unlimited: Array.isArray(res.unlimited) ? res.unlimited : [],
    // 用户在卡片上点过“知道了”的失败（sessionId:failedAt）。宿主持久化，
    // 重载页面、重启 ZCode 之后同一条失败不再弹卡
    acked: Array.isArray(res.acked) ? res.acked.filter((k) => typeof k === 'string') : [],

  };
}



// 切会话后输入框不一定和侧栏选中项同一批更新（2026-12-06 在虚拟屏上的第二实例里实测：上一个
// 会话的输入框里有内容时，选中项变过之后 16 到 64 毫秒输入框里的字才换掉，也有同一批就换的；
// 没发出去的草稿跟着各自的会话保留）。选中项一变就去读写输入框，读到的是上一个会话留下的
// 内容：那里正好有一句没发出去的“继续”，会被当成这个会话已经写好了，只点发送不写入；是别的
// 内容，会被当成这个会话有草稿而不发。所以读写输入框之前先等它稳定：至少等 800 毫秒（这个数
// 可以在配置文件里改，见 settleMsOf；卡片上点“继续”救回无响应任务时切会话后等的是同一个数），
// 之后输入框连续 300 毫秒没有变动才算换完；一直有变动时最多等 3 秒。没切会话时也照样等，每次
// 窗口内发送因此晚不到一秒
//
// 等输入框稳定的最短时间：配置里的 inPageSettleMs（毫秒），默认 800。设置页写配置时宿主已经
// 收窄过；手改配置文件时宿主原样返回（只有设置页写盘才收窄），所以这里再收一次：不是数字
// 用默认值，负数按 0，最大 30 秒
const SETTLE_MS_MAX = 30000;
function settleMsOf(cfg) {
  const raw = cfg ? cfg.inPageSettleMs : undefined;
  // 只认数字和数字字符串。没有这个键、配置没读到（cfg 是 null）、写了 null 或空白，都用默认值：
  // 不能直接 Number(raw)，Number(null)、Number('') 都是 0，会把“没配置”变成不等
  const ok = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '');
  const n = ok ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.min(SETTLE_MS_MAX, Math.max(0, Math.round(n))) : DEFAULTS.inPageSettleMs;
}
async function waitComposerSettled() {
  const input = document.querySelector(INPUT_SEL);
  if (!input) return;
  const minMs = settleMsOf(await getConfig().catch(() => null));
  const t0 = Date.now();
  let lastChange = t0;
  const observer = new MutationObserver(() => { lastChange = Date.now(); });
  observer.observe(input, { subtree: true, childList: true, characterData: true });
  try {
    // 最长等待平时是 3 秒；最短等待调到 3 秒附近或更长时放到“最短等待 + 300 毫秒”，
    // 否则永远等不到“等够了、而且安静了”
    while (Date.now() - t0 < Math.max(3000, minMs + 300)) {
      await sleep(50);
      const now = Date.now();
      if (now - t0 >= minMs && now - lastChange >= 300) return;
    }
  } finally {
    observer.disconnect();
  }
}

// —— 草稿的整包暂存与放回 ——
// 草稿不只是输入框里的文字：还有贴进去的图片和文件、在文件上写的批注、在浏览器里选中的
// 网页元素。发“继续”的时候，应用在点发送那一刻把附件清单和批注清单各抄一份带走、发完清掉
//（输入框组件的发送函数），所以只把文字写回去不够：图片、文件、批注会跟着“继续”一起发出去
//（2026-12-13 读应用包的发送函数确认；文字按纯文本写回还会丢换行和 @ 引用）。
// 这里在发之前把它们整包摘走，发完再原样放回。每一类都走应用自己的加入、移除口子（附件仓库
// 的方法、输入框监听的窗口事件），不直接改应用的内部数据。
const COMMENT_ADD_EVENT = 'zcode:code-comment-add-to-chat';
const COMMENT_REMOVE_EVENT = 'zcode:code-comment-remove-from-chat';
const WEB_ELEMENT_ADD_EVENT = 'zcode:web-element-context-add-to-chat';
const WEB_ELEMENT_REMOVE_EVENT = 'zcode:web-element-context-remove-from-chat';
// 输入区里“待发内容”那一行（批注、引用、网页元素的卡片都在这一行）和附件卡片上的移除按钮
const CONTEXT_ROW_SEL = '[data-composer-context-attachments-row="true"]';
const ATTACHMENT_REMOVE_SEL = '[data-composer-attachment-remove]';
// 发送被接受之后应用才清空输入区，最多等这么久（毫秒）
const COMPOSER_CLEAR_WAIT_MS = 8000;
// 放回批注、网页元素时应用没接住（输入区那一会儿没在监听“加入”事件）：隔这么久再交一次（毫秒），
// 最多重试这么久（毫秒）
const READD_RETRY_MS = 250;
const READD_WAIT_MS = 5000;

// 找输入框组件里放待发内容的几个对象：attachments（附件仓库）、comments（批注清单）、
// webElements（网页元素清单）、commentSink（批注被移除时“通知来源”的函数所在的 ref）。
// 找不到的留 null。应用没有把这些对象挂在 window 上，从输入框的 DOM 节点顺着 React 组件树
// 往上找：它们是输入框组件自己的状态，形状稳定（带着哪个数组、哪几个方法）。只认普通对象
// 和数组，类实例不进去（编辑器对象很大）；找到附件仓库所在的那个组件就停
function composerHooks() {
  const out = { attachments: null, comments: null, webElements: null, commentSink: null };
  const input = document.querySelector(INPUT_SEL);
  const fiberKey = input ? Object.keys(input).find((k) => k.startsWith('__reactFiber$')) : '';
  let fiber = fiberKey ? input[fiberKey] : null;
  for (let up = 0; fiber && up < 40 && !out.attachments; up += 1, fiber = fiber.return) {
    let hook = fiber.memoizedState;
    for (let h = 0; hook && h < 600; h += 1, hook = hook.next) {
      const stack = [hook.memoizedState];
      const seen = new Set();
      for (let guard = 0; stack.length && guard < 400; guard += 1) {
        const o = stack.pop();
        if (!o || typeof o !== 'object' || seen.has(o)) continue;
        seen.add(o);
        if (Array.isArray(o)) {
          for (const v of o) if (v && typeof v === 'object') stack.push(v);
          continue;
        }
        if (o.$$typeof || (typeof Node !== 'undefined' && o instanceof Node)) continue;
        const proto = Object.getPrototypeOf(o);
        if (proto !== Object.prototype && proto !== null) continue;
        if (!out.attachments && Array.isArray(o.attachments) && typeof o.prepareForSend === 'function' && typeof o.removeAttachment === 'function') out.attachments = o;
        else if (!out.comments && Array.isArray(o.contexts) && typeof o.getContexts === 'function') out.comments = o;
        else if (!out.webElements && Array.isArray(o.contexts) && typeof o.removeSentContexts === 'function') out.webElements = o;
        else if (!out.commentSink) {
          const c = o.current;
          if (c && typeof c === 'object' && typeof c.onContextRemoved === 'function' && typeof c.requestFocus === 'function') out.commentSink = o;
        }
        for (const v of Object.values(o)) if (v && typeof v === 'object') stack.push(v);
      }
    }
  }
  return out;
}

// 输入框里的文字：用应用挂在输入框节点上的编辑器接口读，和它自己判断“有没有内容”用的是
// 同一份文字。接口不在时按页面上的文字算
function composerText(input) {
  const bridge = input && input.__zcodeLexicalInputE2E;
  if (bridge && typeof bridge.getText === 'function') {
    try { return String(bridge.getText() || ''); } catch { /* 读不了就按页面上的文字算 */ }
  }
  return String((input && (input.innerText || input.textContent)) || '');
}

// 读出当前输入框里的整包草稿。没有输入框返回 null。
// hooks 为 null：这个输入框不是 React 画出来的（单元测试里的假输入框），这时只知道文字；
// found 为假：是 React 画的，但里面那几个对象没找全（应用升级后内部结构变了），这时说不清
// 输入框里有没有图片、批注，不敢动。
// 文字存两份：editorState 是编辑器的完整内容（换行、@ 引用都原样），text 是纯文字，接口不在时用。
// bridge：输入框节点上有没有应用自带的编辑器接口的 setText（发“继续”之前清掉草稿的文字、
// 没有完整编辑器内容时按纯文字写回，都靠它）
function readComposerDraft() {
  const input = document.querySelector(INPUT_SEL);
  if (!input) return null;
  const d = { text: '', editorState: '', attachments: [], comments: [], webElements: [], hooks: null, found: false, want: '', bridge: false };
  const bridge = input.__zcodeLexicalInputE2E;
  d.bridge = Boolean(bridge && typeof bridge.setText === 'function');
  if (bridge && typeof bridge.getText === 'function' && typeof bridge.getEditorState === 'function') {
    try {
      d.text = String(bridge.getText() || '');
      d.editorState = JSON.stringify(bridge.getEditorState().toJSON());
    } catch { d.editorState = ''; }
  }
  if (!d.editorState) d.text = composerText(input);
  if (Object.keys(input).some((k) => k.startsWith('__reactFiber$'))) {
    const h = composerHooks();
    d.hooks = h;
    d.found = Boolean(h.attachments && h.comments && h.webElements);
    if (h.attachments) d.attachments = [...h.attachments.attachments];
    if (h.comments) d.comments = [...h.comments.contexts];
    if (h.webElements) d.webElements = [...h.webElements.contexts];
  }
  return d;
}

// 草稿里有没有东西：文字（上次没发干净的那句“继续”不算）、图片文件、批注、网页元素，有一样就算
function draftHasContent(d, want) {
  if (!d) return false;
  const text = d.text.trim();
  return Boolean(text && text !== String(want).trim()) || d.attachments.length > 0 || d.comments.length > 0 || d.webElements.length > 0;
}

// 草稿里有没有“摘得走、放不回”的内容。四种情况按有处理：
// 1. 输入框是 React 画的，但组件里那几个对象没找全：说不清里面有什么；
// 2. 不是 React 画的（见 readComposerDraft），页面上却贴着附件或有待发内容那一行：摘不走；
// 3. “待发内容”那一行还在，而批注和网页元素都是空的：剩下的是引用了对话内容、演示文稿里
//    选的元素这类（应用没有给它们“加回去”的口子，2026-12-13 读应用包确认）；
// 4. 草稿里有文字，而输入框节点上没有应用自带的编辑器接口：发“继续”之前要把草稿的字清掉，
//    这只能靠它（见 clearComposerText）
function draftUnsupported(d) {
  if (!d) return false;
  const pending = Boolean(document.querySelector(CONTEXT_ROW_SEL)) || Boolean(document.querySelector(ATTACHMENT_REMOVE_SEL));
  if (!d.hooks) return pending;
  if (!d.found) return true;
  if (d.text.trim() && !d.bridge) return true;
  return Boolean(document.querySelector(CONTEXT_ROW_SEL)) && d.comments.length === 0 && d.webElements.length === 0;
}

// 把输入框里的字清掉（用应用自带的编辑器接口）。返回清没清掉。
// 摘走草稿只摘走了图片文件、批注、网页元素，草稿的文字还留在输入框里，写“继续”之前要先清掉。
// 不能指望 fillComposer 的“全选清空”：它用的是脚本选区加删除，对应用的编辑器不起作用，
// 写进去的字接在草稿后面（2026-12-13 在测试实例里实测：输入框里成了“草稿…继续”）
async function clearComposerText() {
  const input = document.querySelector(INPUT_SEL);
  const api = input && input.__zcodeLexicalInputE2E;
  if (!api || typeof api.setText !== 'function') return false;
  try { api.setText(''); } catch { return false; }
  for (let i = 0; i < 20 && composerText(input).trim(); i += 1) await sleep(50);
  return !composerText(input).trim();
}

// 移除事件只认工作区和 id
const scopeOf = (rec) => ({ id: rec.id, workspacePath: rec.workspacePath, ...(rec.workspaceIdentity ? { workspaceIdentity: rec.workspaceIdentity } : {}) });

// 把草稿里的图片文件、批注、网页元素摘走（文字还留在输入框里，写“继续”之前由 clearComposerText 清掉）。
// 摘走后重新读一遍核对，没摘干净就不发。返回 { ok } 或 { ok: false }
async function takeOutDraft(d) {
  // 只有文字的草稿（包括没找到组件内部对象、只知道文字的情况）：没有要摘的东西
  if (!d.hooks || (d.attachments.length === 0 && d.comments.length === 0 && d.webElements.length === 0)) return { ok: true };
  // 现取组件里的对象，不用刚才读草稿时记下的那份：应用重新画过一遍之后它们就是旧的
  const h = composerHooks();
  if (!h.attachments) return { ok: false };
  // 批注：走输入框监听的“移除批注”事件。输入框收到后把这一条从清单里去掉，并且通知批注的
  // 来源（文件预览里这条批注会跟着消失、别的窗口同步）。这次摘走只是暂时的，发完就放回，
  // 所以“通知来源”这一步先按住：输入框把通知函数放在一个 ref 里、每次移除时现读，这里在派
  // 事件期间把它换成空函数，派完换回
  const sink = h.commentSink && h.commentSink.current;
  const notify = sink ? sink.onContextRemoved : null;
  if (typeof notify === 'function') sink.onContextRemoved = () => {};
  try {
    for (const c of d.comments) window.dispatchEvent(new CustomEvent(COMMENT_REMOVE_EVENT, { detail: scopeOf(c) }));
  } finally {
    if (typeof notify === 'function') sink.onContextRemoved = notify;
  }
  for (const w of d.webElements) window.dispatchEvent(new CustomEvent(WEB_ELEMENT_REMOVE_EVENT, { detail: scopeOf(w) }));
  for (const a of d.attachments) h.attachments.removeAttachment(a.id);
  // 状态更新到界面不是同步的，等清单真的空了再往下走
  const deadline = Date.now() + 2000;
  for (;;) {
    const now = readComposerDraft();
    if (now && now.attachments.length === 0 && now.comments.length === 0 && now.webElements.length === 0) return { ok: true };
    if (Date.now() > deadline) return { ok: false };
    await sleep(50);
  }
}
// 发送期间用户切到了别的会话：草稿先存在这里（会话号 → 草稿），等用户回到那个会话再放回。
// 不能放进当时打开的输入框：那是别的会话的草稿位。放回之前要看到那个会话连续一小段时间一直是
// 当前会话：切回来之后应用要先把输入框换成这个会话自己记的草稿（异步，一两帧），换完再放，
// 不然会被它盖掉（放回之后再核对一次，被盖掉了就再放）
const parkedDrafts = new Map();
const PARK_SETTLE_MS = 800;
const PARK_WATCH_MS = 200;
const PARK_VERIFY_MS = 300;
let parkedTimer = 0;
function parkDraft(d) {
  parkedDrafts.set(d.sessionId, d);
  if (parkedTimer) return;
  const since = new Map(); // 会话号 → 从什么时候起一直是当前会话
  parkedTimer = setInterval(async () => {
    const now = Date.now();
    for (const [sid, draft] of parkedDrafts) {
      // puttingBack：上一轮还没放完（放回要等应用接住、要复核，可能超过一轮的间隔），这一轮不重复放
      if (activeSessionId() !== sid || inPageLock || draft.puttingBack) { since.delete(sid); continue; }
      if (!since.has(sid)) since.set(sid, now);
      if (now - since.get(sid) < PARK_SETTLE_MS) continue;
      parkedDrafts.delete(sid);
      since.delete(sid);
      draft.puttingBack = true;
      try {
        logDraftBack(sid, draft, await putBackDraft(draft, { verify: true }));
      } catch { /* 放不回也不卡住 */ } finally { draft.puttingBack = false; }
    }
    if (!parkedDrafts.size) {
      clearInterval(parkedTimer);
      parkedTimer = 0;
    }
  }, PARK_WATCH_MS);
}

// 把草稿原样放回输入框。返回放回的情况（写进记录里，排查“草稿怎么少了”时用）：
// text 是 editor（连换行、@ 引用一起原样写回）/ text（按纯文字写回）/ unchanged（草稿的字还原样在
// 输入框里，没动）/ user-typed（发送期间用户又打了字，没有拿原来的草稿盖掉）/ none（草稿里本来
// 没有字）/ failed（没写回）；三个数字是“放回了几条 / 原来几条”，missing 是应用没接住的；
// parked 为真：用户切到了别的会话，草稿先存着，回到这个会话时再放回
// verify：放回之后过一会儿再读一次，字被应用盖掉了就再放（切回会话的那条路用）
async function putBackDraft(d, { verify = false } = {}) {
  const rep = { text: 'none', attachments: '0/0', comments: '0/0', webElements: '0/0', missing: [] };
  if (!d) return rep;
  // 放回要分几步、中间要等应用接住，等的这几秒里用户可能切到了别的会话：输入框一换，再写进去的
  // 就是别的会话的输入框。所以每等一次都先确认还开着这个会话，切走了就停手，剩下的等用户回到
  // 这个会话再放（已经放回去的那几样再放一遍不会多出来：应用按 id 认，文字也会先核对）。
  // 返回真表示已经切走了（草稿已经存进 parkedDrafts）
  const left = () => {
    if (!d.sessionId || activeSessionId() === d.sessionId) return false;
    parkDraft(d);
    rep.parked = true;
    return true;
  };
  if (left()) return rep;
  const want = String(d.want || '').trim();
  const mine = d.text.trim();
  // 清空输入框：按编辑器内容写回一个空编辑器，没有这个接口就按纯文字写空
  const clearEditor = (el, api, draft) => {
    try {
      if (draft.editorState && api && typeof api.setEditorStateJson === 'function') api.setEditorStateJson(draft.editorState);
      else if (api && typeof api.setText === 'function') api.setText('');
    } catch { /* 清不掉就算了 */ }
  };
  const restoreText = async () => {
    const el = document.querySelector(INPUT_SEL);
    const api = el ? el.__zcodeLexicalInputE2E : null;
    const nowText = el ? composerText(el).trim() : '';
    // 草稿的字还原样在输入框里（摘走之后没发成，也没写过别的字）：不用动
    if (mine && nowText === mine) return 'unchanged';
    // 发送期间输入框里的字被用户改过了（既不是空的、也不是刚写的那句）：那是用户新打的字，
    // 不拿原来的草稿盖掉
    if (nowText && want && nowText !== want) return 'user-typed';
    if (!mine) {
      // 草稿里本来没有字。没发出去的话输入框里还留着刚写的那句“继续”：清掉，回到草稿原来的样子
      if (nowText && want && nowText === want) clearEditor(el, api, d);
      return 'none';
    }
    if (d.editorState && api && typeof api.setEditorStateJson === 'function') {
      try { api.setEditorStateJson(d.editorState); return 'editor'; } catch { /* 写不进编辑器内容：退到按纯文字写 */ }
    }
    let ok = false;
    if (api && typeof api.setText === 'function') { try { api.setText(d.text); ok = true; } catch { ok = false; } }
    if (!ok) ok = await fillComposer(d.text).catch(() => false);
    return ok ? 'text' : 'failed';
  };
  rep.text = await restoreText();
  if (left()) return rep;
  // 现取组件里的对象，不能用读草稿时记下的那份：它里面的附件清单还是摘走之前的（2026-12-13 在
  // 测试实例里实测，拿旧的那份去放回，附件会多放一份）
  const h = composerHooks();
  const count = (back, total) => `${Math.min(back, total)}/${total}`;
  // 图片文件：应用自己的“恢复草稿附件”，按原来的文件对象（或本地路径）重新加入。它会先清空
  // 当前这一份清单再加；这期间用户要是又贴了新附件，把新的也一起带上，免得被清掉
  if (d.attachments.length) {
    let back = 0;
    if (h.attachments) {
      try {
        // 现在清单里的（发送期间用户新贴的）放前面，草稿里的接着放；已经在清单里的那条不重复放
        const cur = h.attachments.attachments;
        const have = new Set(cur.map((x) => x.id));
        h.attachments.restoreDraftAttachments([...cur, ...d.attachments.filter((x) => !have.has(x.id))]);
        back = d.attachments.length;
      } catch (err) {
        back = 0;
        rep.note = `图片文件放回时报错：${String((err && err.message) || err).slice(0, 120)}`;
      }
    } else {
      rep.missing.push('图片文件');
    }
    rep.attachments = count(back, d.attachments.length);
  }
  // 批注、网页元素：把当时的那条记录原样再交给输入框（和来源第一次加进来走的是同一个事件）。
  // 事件返回“没人接”时（输入区那一会儿没在监听）隔一小会儿再交，交到了才从待放回清单里去掉，
  // 最多交到第 5 秒：同一条不会放重（应用按 id 认，已经在清单里的只是替换）
  const reAdd = async (list, eventName, label, key) => {
    let pending = [...list];
    const deadline = Date.now() + READD_WAIT_MS;
    for (;;) {
      if (left()) break; // 等的这几秒里用户切走了：剩下的等回来再放
      pending = pending.filter((rec) => window.dispatchEvent(new CustomEvent(eventName, { detail: { ...rec }, cancelable: true })));
      if (!pending.length || Date.now() + READD_RETRY_MS > deadline) break;
      await sleep(READD_RETRY_MS);
    }
    const back = list.length - pending.length;
    if (list.length && back < list.length) rep.missing.push(label);
    rep[key] = count(back, list.length);
  };
  await reAdd(d.comments, COMMENT_ADD_EVENT, '批注', 'comments');
  if (left()) return rep;
  await reAdd(d.webElements, WEB_ELEMENT_ADD_EVENT, '网页元素', 'webElements');
  if (left()) return rep;
  // 放回的结果按“清单里现在有几条”核对，不信调用没报错：状态更新到界面要一点时间，等一下再数
  if (d.attachments.length || d.comments.length || d.webElements.length) {
    await sleep(150);
    if (left()) return rep;
    const now = readComposerDraft();
    if (now) {
      rep.attachments = count(now.attachments.length, d.attachments.length);
      rep.comments = count(now.comments.length, d.comments.length);
      rep.webElements = count(now.webElements.length, d.webElements.length);
      if ((now.attachments.length < d.attachments.length || rep.note) && !rep.missing.includes('图片文件')) rep.missing.push('图片文件');
    }
  }
  // 切回会话之后应用会异步把输入框换成它自己记的草稿，可能把刚放回的字盖掉：过一会儿再读一次，
  // 字不在了就再放（最多再放两次）。期间用户打了字就停手
  if (verify && mine && (rep.text === 'editor' || rep.text === 'text')) {
    for (let i = 0; i < 2; i += 1) {
      await sleep(PARK_VERIFY_MS);
      if (left()) return rep;
      const again = await restoreText();
      if (again === 'unchanged') break;
      rep.text = again;
      if (again !== 'editor' && again !== 'text') break;
    }
  }
  return rep;
}

// 等应用接住这次发送。应用在发送被接受之后才清空输入区（它的发送函数：发送请求返回后才清
// 输入框、附件和批注），所以输入框空了＝消息提交进会话了；放回草稿必须等它清完，放早了会被
// 它清掉。返回 'cleared'（输入框清空了）/ 'left'（等够了还没清，但会话里多了一行，消息已经
// 进了会话）/ 'kept'（没清、会话里也没有新行：这次点击没被接住，比如发送被拦下）
async function waitComposerAccepted(rowsBefore) {
  const t0 = Date.now();
  for (;;) {
    const input = document.querySelector(INPUT_SEL);
    if (input && !composerText(input).trim()) return 'cleared';
    if (Date.now() - t0 > COMPOSER_CLEAR_WAIT_MS) {
      return document.querySelectorAll(ROW_SEL).length > rowsBefore ? 'left' : 'kept';
    }
    await sleep(50);
  }
}

// 在当前打开的会话里替用户发一句“继续”。所有会话都走这里（2026-12-13 起只有这一种
// 发法）：回合在用户自己的会话进程里跑，登录信息是现成的。
// 返回 { ok: true } 或 { ok: false, reason }，reason 是：
// not-active（当前打开的不是这个会话）/ turn-running（有回合在跑）/ draft（输入框里有
// 用户的草稿）/ draft-unsupported（草稿里有摘得走、放不回的内容，没有动它）/
// takeout-failed（草稿没能整包摘走，没有发送）/ busy（另一次窗口内发送正在进行）/
// fill-failed（输入框写不进去，或草稿的文字清不掉）/ send-failed（发送按钮一直不可点，或点了之后应用没接住）。
// 摘走草稿之后用户切到了别的会话：不往别的会话里发，草稿等用户回到这个会话时再放回
let inPageLock = false;
async function sendInPage(sessionId, text, { replaceDraft = false } = {}) {
  if (inPageLock) return { ok: false, reason: 'busy' };
  if (activeSessionId() !== sessionId) return { ok: false, reason: 'not-active' };
  await waitComposerSettled();
  // 等待的这段时间里用户可能切走了，另一条路也可能已经在发
  if (inPageLock) return { ok: false, reason: 'busy' };
  if (activeSessionId() !== sessionId) return { ok: false, reason: 'not-active' };
  if (document.querySelector(STOP_SEL)) return { ok: false, reason: 'turn-running' };
  if (!document.querySelector(INPUT_SEL)) return { ok: false, reason: 'fill-failed' };
  const want = String(text).trim();
  const draft = readComposerDraft();
  if (!draft) return { ok: false, reason: 'fill-failed' };
  draft.want = want;
  draft.sessionId = sessionId; // 放回时要核对是不是还开着这个会话
  const current = draft.text.trim();
  const hasDraft = draftHasContent(draft, want);
  // 输入框里有用户的草稿：默认不打扰（卡片上的“继续”）。replaceDraft 为真时（倒计时走完、
  // 用户点了继续，或者切到别的会话去发）整包摘走草稿 → 发“继续” → 把草稿原样放回输入框，
  // 不丢用户写的东西
  if (hasDraft && !replaceDraft) return { ok: false, reason: 'draft' };
  if (hasDraft && draftUnsupported(draft)) return { ok: false, reason: 'draft-unsupported' };
  inPageLock = true;
  let took = false;
  // 摘走之后没发成的，每条退路都要把草稿放回：发之前、发送当中出了错，草稿都不能少。
  // 摘走这个动作一开始（哪怕只摘走了一部分、最后报没摘成）就算数：已经摘走的那几样必须放回
  const giveBack = async () => {
    if (!took) return;
    try {
      const rep = await putBackDraft(draft);
      logDraftBack(sessionId, draft, rep);
    } catch { /* 放不回也不卡住流程 */ }
  };
  try {
    try {
      if (hasDraft) {
        const out = await takeOutDraft(draft);
        took = true;
        if (!out.ok) {
          await giveBack();
          return { ok: false, reason: 'takeout-failed' };
        }
        // 摘走之后“待发内容”那一行还在：里面还有摘不走的东西，不发
        if (document.querySelector(CONTEXT_ROW_SEL)) {
          await giveBack();
          return { ok: false, reason: 'draft-unsupported' };
        }
      }
      // 输入框里的字不是刚要发的那句才写：写之前把原来的字整体换掉（草稿里的文字暂存在 draft 里，
      // 发完原样放回）；正好是上次没发出去的那句继续提示词时只重试发送，不重复插入
      if (current !== want) {
        // 摘走图片文件、批注的这一两秒里用户改了输入框里的字（原来没有字的也可能刚打了字）：
        // 新写的字不在暂存的草稿里，不能清掉。不发了，摘走的放回，字留着
        const nowInput = document.querySelector(INPUT_SEL);
        if (nowInput && composerText(nowInput) !== draft.text) {
          await giveBack();
          return { ok: false, reason: 'draft' };
        }
        // 草稿的文字还在输入框里：先用编辑器接口清掉，再按空输入框的写法写（见 clearComposerText）。
        // 清不掉就不发
        if (current && !(await clearComposerText())) {
          await giveBack();
          return { ok: false, reason: 'fill-failed' };
        }
        if (!(await fillComposer(text))) {
          await giveBack();
          return { ok: false, reason: 'fill-failed' };
        }
      }
      // 往输入框写字的这一两秒里，用户可能自己发起了回合
      if (document.querySelector(STOP_SEL)) {
        await giveBack();
        return { ok: false, reason: 'turn-running' };
      }
      // 也可能切到了别的会话：输入框已经是别的会话的了，不往里发
      if (activeSessionId() !== sessionId) {
        await giveBack();
        return { ok: false, reason: 'not-active' };
      }
      const rowsBefore = document.querySelectorAll(ROW_SEL).length;
      const sent = await clickSend(text, sessionId);
      const notOurs = sent.outcome === 'draft' ? '（点之前输入框里的字不是刚写的那句，没有点）' : '';
      if (sent.outcome === 'draft') {
        await giveBack();
        return { ok: false, reason: 'draft' };
      }
      if (sent.outcome === 'switched') {
        await giveBack();
        return { ok: false, reason: 'not-active' };
      }
      if (sent.outcome !== 'clicked') {
        await giveBack();
        return { ok: false, reason: 'send-failed' };
      }
      const accepted = await waitComposerAccepted(rowsBefore);
      // 诊断“发了没跑”：应用在发送被接受之后才清空输入框，输入框空了＝消息提交进会话了。
      // 回合起没起由 verifyContinue（90 秒看有没有 turn 事件）核对，这里只分“发没发出去”
      logEntry({ sessionId, kind: 'inpage-probe', path: 'in-page',
        result: `点击发送=${sent.outcome === 'clicked'}${notOurs} 点前输入框被清空后重写=${sent.refills} 次 `
          + `发送后输入框=${accepted === 'cleared' ? '已清空（已提交进会话）' : accepted === 'left' ? '还留着那句，但会话里多了一行（已提交进会话）' : '还留着那句（没发出去）'}` });
      if (accepted === 'kept') {
        await giveBack();
        return { ok: false, reason: 'send-failed' };
      }
      // 发送已经进了会话，把用户原来的草稿原样放回输入框。放不回也不影响已经发出的“继续”
      if (took) {
        try {
          logDraftBack(sessionId, draft, await putBackDraft(draft));
        } catch { /* 放不回就算了，不打断流程 */ }
      }
      return { ok: true };
    } catch (err) {
      await giveBack();
      throw err;
    }
  } finally {
    inPageLock = false;
  }
}

// 草稿放回的结果写一条记录
function logDraftBack(sessionId, d, rep) {
  const textName = {
    editor: '原样', text: '按纯文字', unchanged: '草稿的字还原样在输入框里，没动', 'user-typed': '发送期间用户又打了字，没有盖掉',
    none: '草稿里没有字', failed: '没写回',
  }[rep.text] || rep.text;
  if (rep.parked) {
    logEntry({ sessionId, kind: 'inpage-probe', path: 'in-page', result: '草稿放回：发送期间用户切到了别的会话，草稿先存着，回到这个会话时再放回' });
    return;
  }
  logEntry({ sessionId, kind: 'inpage-probe', path: 'in-page',
    result: `草稿放回：文字=${textName} 图片文件=${rep.attachments} 批注=${rep.comments} 网页元素=${rep.webElements}`
      + (rep.missing.length ? ` 没放回：${rep.missing.join('、')}` : '')
      + (rep.note ? `（${rep.note}）` : '') });
}

// 现在能不能直接在会话窗口里发：用户正开着这个会话、输入框空着（或里面正好是这句
// 继续提示词）、没有贴图片文件和待发内容、没有回合在跑、最近 3 秒没打字。窗口内发送的
// 回合跑在用户自己的会话进程里，回答会实时显示在界面上。条件不满足就不直接动手——交给
// 倒计时卡那一步
function canContinueInPageNow(sessionId, text) {
  if (activeSessionId() !== sessionId) return false;
  if (document.querySelector(STOP_SEL)) return false;
  if (Date.now() - lastKeyAt < TYPING_QUIET_MS) return false;
  const input = document.querySelector(INPUT_SEL);
  if (!input) return false;
  const current = composerText(input).trim();
  if (current && current !== text.trim()) return false;
  // 输入框里没有字、但贴着图片文件或有批注：一样算有草稿，不能直接发
  return !document.querySelector(ATTACHMENT_REMOVE_SEL) && !document.querySelector(CONTEXT_ROW_SEL);
}

// —— 切到后台会话前的倒计时提示 ——
// 用户正用着界面（在打字、输入框有草稿、有回合在跑、正看着某个会话）时，硬切到后台会话发
// “继续”会打断他。先在输入框上方弹一张倒计时卡：默认这么多秒后才切，倒计时里可“立即切换 /
// 取消这次 / 暂停自动继续”。用户空闲时不弹卡、直接切。
// 用户此刻是不是正用着界面：在打字、输入框里有草稿、有回合在跑、或正开着别的会话。
// 返回要打扰的理由（空串＝可以直接动手）。自动切换会把用户从正在看的会话上拽走，
// 必须让他先看到倒计时卡、能取消；只有当前没有会话（新建任务草稿、刚启动还没恢复
// 会话）才算空闲——那时候没有可以打断的东西。
// 草稿不再分刚改过的和静置很久的（2026-12-13）：只要输入框里有东西就算在用，文字、图片文件、
// 批注、网页元素有一样就算。以前静置够久按“人走开了”处理、不弹卡直接切；现在切过去之后那个
// 会话自己的草稿也是整包摘走、发完放回，用户回来看到的一样，这个区分没有用了
// sessionId：这次要继续的是哪个会话。它就是当前打开的会话时（横幅那条路、看门狗对当前会话），
// 没有“切走”这个动作：打字、草稿、回合在跑照样要弹卡，光“开着这个会话”不算打扰——
// 以前不看目标是谁，只要是当前会话就一律答“你正在看别的会话”，人正看着出错的会话、输入框
// 空着、也没在打字，等完起步等待还要再多弹一张 15 秒的卡，卡上还写着一句不对的原因
// “正开着会话”依赖 activeSessionId() 能读到当前会话：它必须认 data-session-id，
// 只认侧栏 bg-selected 行的话，侧栏折叠/该会话归档时读到空串，这里会误判成空闲，
// 结果就是直接静默切走、用户看不到任何倒计时卡
// 返回的是要写进倒计时卡的文案（跟随界面语言），空串＝可以直接动手
function interruptReason(cfg, sessionId = '', want = '') {
  const L = t();
  if (Date.now() - lastKeyAt < TYPING_QUIET_MS) return L.acWhyTyping;
  if (document.querySelector(STOP_SEL)) return L.acWhyTurnRunning;
  // 上次没发干净、留在输入框里的那句“继续”不算草稿（和 draftHasContent 同一个规则，want 是这次
  // 要发的那句）：以前只要输入框里有字就算有草稿，要发的就是这句“继续”，却因为它正好留在输入框里
  // 弹出倒计时卡，卡上还写着“输入框里有草稿”
  const input = document.querySelector(INPUT_SEL);
  const typed = input ? (input.textContent || '').trim() : '';
  if (typed && typed !== String(want).trim()) return L.acWhyDraft;
  // 只有图片文件、批注、网页元素、没有文字：一样是草稿
  if (document.querySelector(ATTACHMENT_REMOVE_SEL) || document.querySelector(CONTEXT_ROW_SEL)) return L.acWhyDraft;
  if (sessionId && activeSessionId() === sessionId) return '';
  if (activeSessionId()) return L.acWhyOtherSession;
  // 新建任务草稿视图：没有会话行可选中，activeSessionId() 是空串，但用户确实手上有
  // 这个视图（可能已经写了草稿）。切走会把它顶掉，一样要先弹卡让他能取消
  if (inDraftView()) return L.acWhyNewChat;
  return '';
}

// 正在显示的倒计时卡的收场函数（按卡片元素记）。新的一张要弹出来时，先把还在的那张收场：
// 它的等待以“被顶掉”结束，调用方按这一轮没处理过处理。以前只是把旧卡片从页面上删掉，
// 等着它的那个调用永远等不到结果
const countdownSettlers = new WeakMap();

// 在输入框上方弹一张倒计时卡，等用户决定或倒计时走完。mode 两种：
// 'switch'（默认）——要切到别的会话去发，卡上有“发完切回”的勾选；
// 'send'——就在当前会话里发（不用切会话），少一个勾选。
// 返回 'switch'（立即发 / 倒计时走完；switch 模式勾掉“发完切回”时返回 'switch-stay'）/
// 'cancel'（取消这次）/ 'off'（关闭自动继续）/ 'interrupted'（这张卡被新弹出的卡顶掉了，
// 什么都没做）。
// 同时只有一张卡；连着几件事要做就排队（这张关了下一张才弹）。
// restoreDraft（send 模式）：输入框里有草稿，发完会原样放回——卡片上写明，用户不用因为怕丢草稿而取消
// 卡上的文字跟随界面语言（文案在各语言的 acCountdown*、acWhy*）
function showSwitchCountdown({ name, seconds, reason, mode = 'switch', switchBack = true, restoreDraft = false }) {
  return new Promise((resolve) => {
    dismissCountdown(); // 还在的那张先收场（以“被顶掉”结束）
    const card = document.createElement('div');
    card.id = 'zcp-switch-countdown';
    // 配色跟右下角卡片（ui.js 的 showCornerCard）同一套 CSS 变量，跟随日间/夜间自动适配。
    // 不能写死深色：浅色主题下会变成一块黑方块
    card.style.cssText = [
      'position:fixed', 'z-index:99999', 'max-width:340px',
      'background:var(--color-popover, #fff)', 'color:var(--color-foreground, #1f2329)',
      'border:1px solid var(--color-border, #d4d4d8)',
      'border-radius:12px', 'padding:12px 14px', 'font-size:13px',
      'box-shadow:0 0 0 1px var(--color-border, rgba(0,0,0,.1)), 0 20px 40px -12px rgba(0,0,0,.25)',
      'line-height:1.5',
    ].join(';');
    // 定位：贴在输入框那个圆角盒子（视觉上的输入区）的上方。不能用 data-v4-composer-dock：
    // 它的顶边比圆角盒子高一截（上面还有“待处理 N 个文件变更”那一行），卡片会浮得太远。
    // 也不能直接贴输入框本身：输入框上方还有“N 条注释”和已附的图片，贴上去会盖住。
    // 做法是从输入框往上找到第一个有圆角的容器，把卡片底边对齐它的顶边；
    // 上面放不下时，改为对齐整个输入区（dock）的下方
    const place = () => {
      const input = document.querySelector(INPUT_SEL);
      let anchor = null;
      for (let cur = input, i = 0; cur && i < 12; i++, cur = cur.parentElement) {
        if (parseFloat(getComputedStyle(cur).borderTopLeftRadius) > 4) { anchor = cur; break; }
      }
      const dock = document.querySelector(COMPOSER_DOCK_SEL);
      const box = anchor || input;
      if (!box) {
        card.style.top = '';
        card.style.left = '';
        card.style.right = '16px';
        card.style.bottom = '16px';
        return;
      }
      const r = box.getBoundingClientRect();
      const h = card.offsetHeight;
      // 间距小一点，贴着输入框上边缘（原来 12px 看着仍偏空）
      const top = r.top - 6 - h;
      card.style.right = '';
      card.style.left = Math.max(12, Math.min(r.left, window.innerWidth - card.offsetWidth - 12)) + 'px';
      if (top >= 6) {
        card.style.top = top + 'px';
        card.style.bottom = '';
      } else {
        // 上方空间不够（窗口很矮）：放到输入区下方，贴着它的底边
        const d = dock || box;
        const dr = d.getBoundingClientRect();
        card.style.top = '';
        card.style.bottom = Math.max(12, window.innerHeight - dr.bottom + 12) + 'px';
      }
    };
    const L = t();
    const title = document.createElement('div');
    title.style.fontWeight = '600';
    title.textContent = L.acCountdownTitle.replaceAll('{name}', name);
    const desc = document.createElement('div');
    desc.style.cssText = 'margin:6px 0 10px;color:var(--color-foreground-subtle, #71717a)';
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
    const mkBtn = (label, primary) => {
      const b = document.createElement('button');
      b.textContent = label;
      // 与右下角卡片按钮同一套变量与圆角/内边距
      b.style.cssText = primary
        ? 'cursor:pointer;border:none;border-radius:8px;padding:4px 10px;font-size:11px;'
          + 'background:var(--color-primary, #4a7cf7);color:var(--color-primary-foreground, #fff)'
        : 'cursor:pointer;border-radius:8px;padding:4px 10px;font-size:11px;'
          + 'background:transparent;border:1px solid var(--color-border, #666);color:inherit';
      btnRow.appendChild(b);
      return b;
    };
    // 主按钮：切过去发（send 模式就是直接发）。“发完切回”做成主按钮旁的勾选——原来那颗
    // “切换继续不切回”按钮并了进来（四个按钮一行放不下，2026-12-13 用户定的）
    const bSwitch = mkBtn(mode === 'send' ? t().acCardContinue : t().acSwitchNow, true);
    let backCheck = null;
    if (mode !== 'send') {
      const wrap = document.createElement('label');
      wrap.style.cssText = 'display:flex;align-items:center;gap:4px;cursor:pointer;font-size:11px;'
        + 'color:var(--color-foreground-subtle, #71717a);padding:0 2px';
      backCheck = document.createElement('input');
      backCheck.type = 'checkbox';
      backCheck.checked = switchBack !== false;
      backCheck.style.cssText = 'cursor:pointer;margin:0';
      wrap.append(backCheck, document.createTextNode(t().acSwitchBackCheck));
      btnRow.appendChild(wrap);
    }
    const bCancel = mkBtn(t().acCancelThis, false);
    const bPause = mkBtn(t().acSwitchOff, false);
    card.append(title, desc, btnRow);
    document.body.appendChild(card);
    place();
    let left = Math.max(1, Math.round(seconds));
    // 说明文字：为什么打扰（reason）＋ 倒计时 ＋ 发完之后怎么样。各段文字都在语言文件里，
    // 这里只负责拼。reason 空串时不带前面那一段
    const tickText = () => {
      const head = reason ? reason + L.acCountdownSep : '';
      desc.textContent = mode === 'send'
        ? head + L.acCountdownSend.replaceAll('{sec}', String(left)) + (restoreDraft ? L.acCountdownSendDraft : '')
        : head + L.acCountdownSwitch.replaceAll('{sec}', String(left))
          + (backCheck && backCheck.checked ? L.acCountdownBack : L.acCountdownStay);
      place();
    };
    // 勾选一变，卡片上的说明文字（发完切回 / 发完停在那个会话）当场跟着变。以前只在倒计时
    // 每秒跳的时候重写说明，取消勾选之后要等最多一秒才变
    if (backCheck) backCheck.onchange = tickText;
    const done = (action) => {
      clearInterval(timer);
      countdownSettlers.delete(card);
      card.remove();
      resolve(action);
    };
    // 记下收场函数：下一张卡弹出来时先把这张收场（见函数开头）
    countdownSettlers.set(card, done);
    tickText();
    // 这一轮的结果：切过去发之后切不切回，按用户这会儿勾没勾“发完切回”。点按钮和倒计时走完
    // 都按它算——以前倒计时走完不看勾选框，用户取消了勾选、没点按钮等着它自己走完，还是被切回去了
    const outcome = () => (mode !== 'send' && backCheck && !backCheck.checked ? 'switch-stay' : 'switch');
    const timer = setInterval(() => {
      // 卡片被界面整体重画时从页面上带走了：按“被顶掉”收场。不然等它的那一方永远等不到结果，
      // 而它手里正拿着“只许一路在发”的标记（inflight），后面的自动继续全部停住
      if (!card.isConnected) { done('interrupted'); return; }
      left -= 1;
      if (left <= 0) { done(outcome()); return; }
      tickText();
    }, 1000);
    bSwitch.onclick = () => done(outcome());
    bCancel.onclick = () => done('cancel');
    bPause.onclick = () => done('off');
  });
}



// 这个会话是不是有一张等着用户处理的卡片在排队或显示着（继续没发成、发了没跑起来、没能切过去
// 这几种，见 cardForRejected）。永久性错误和到上限的那两种卡片不走这里
function pendingCardFor(sessionId) {
  return stuckQueue.find((q) => q.sticky && q.sessionId === sessionId) || null;
}

// 撤掉这个会话等着用户处理的那张卡片：自动继续已经替他发出去了，不用再让他处理
function dropPendingCard(sessionId) {
  const entry = pendingCardFor(sessionId);
  if (!entry) return;
  dequeueStuck(entry);
  // 正在显示的就是它：关掉，接着弹下一张（队列每轮会按悬了多久重排，按条目本身认，
  // 不按它是不是排在第一位）
  if (stuckCard && stuckCardTask === entry) closeStuckCard();
}

// 窗口内发送之后要做的事，横幅那条路和卡死看门狗那条路共用。
// 发成功：写记录（counted 为真时同时记一次失败）、异步核对会话是不是真的跑了回合
// （没跑就把记的那次失败撤回并弹卡片）；没发成且不赖我们（有回合在跑、用户在写草稿、
// 另一次发送正在进行）：什么都不做；输入框写不进去 / 发送按钮不可点：计数并弹卡片。
// counted 为假是繁忙类失败：继续已经发出去了，不算失败，不记次数（没跑起来时也没有
// 计数可撤回）；发没发成照样记 lastAt 和 sentFor，重发窗口靠它们
// 返回 'sent' / 'soft' / 'send-failed'；note 是写进记录里的说明
async function settleInPage(r, { sessionId, failedAt, kind, note, bannerText = '', ageSec = 0, counted = true }) {
  const kindName = kind === 'truncation' ? 'truncation' : 'failure';
  if (r.ok) {
    await rpc('/ac-state', {
      method: 'POST',
      body: { op: 'record-send', sessionId, kind: kindName, failedAt, noCount: !counted },
    }).catch(() => { /* 计数失败不撤销已发出的继续 */ });
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: `sent (${note})` });
    // 之前因为“没能切过去”“上一次没发成”交给用户处理的那张卡片：现在自动继续替他发出去了，卡片撤掉
    rejectedSessions.delete(sessionId);
    inPageAway.delete(sessionId);
    dropPendingCard(sessionId);
    const sentAt = Date.now();
    void (async () => {
      const verdict = await verifyContinue(sessionId, sentAt, failedAt);
      if (verdict !== 'no-turn') return;
      // 点了发送但一个回合都没跑起来：这次不算“失败了一次”，把刚才 record-send 加的
      // 计数撤回。上限只数真正跑起来的失败——否则自动继续自己发不出去也会把次数攒满，
      // 会话被永久锁死（实测 5 次全是同一秒发出即失败，之后只剩弹卡，切换和倒计时
      // 根本没机会出现，因为上限判断在它们之前就 continue 了）
      if (counted) {
        await rpc('/ac-state', {
          method: 'POST',
          body: { op: 'unrecord', sessionId },
        }).catch(() => { /* 撤回失败不影响弹卡 */ });
      }
      logEntry({ sessionId, kind: kindName, path: 'in-page', result: 'no-turn: 点了发送，但 90 秒内没有回合事件（这次不计入上限）' });
      if (kind !== 'truncation') {
        cardForRejected(sessionId, { sessionId, failedAt, message: bannerText, ageSec }, '');
        showNextStuckCard();
      }
    })();
    return 'sent';
  }
  // 没发成且不赖继续（有回合在跑、输入框里有草稿、另一次发送正在进行、草稿没能整包摘走）：
  // 什么都不做，不计失败
  if (r.reason === 'turn-running' || r.reason === 'draft' || r.reason === 'busy' || r.reason === 'takeout-failed' || r.reason === 'draft-unsupported') return 'soft';
  if (r.reason === 'not-active') {
    // 等待期间用户切走了，这个会话现在不在窗口里：没有发送，不算失败、不计数，也不弹卡。
    // 用户切回这个会话时横幅那条路接着处理；一直不回来，由卡死看门狗按“不在窗口里的会话”
    // 处理（自动切过去发，或者切不过去时弹卡）。以前这里当场弹一张“会话不在窗口里”的卡，
    // 用户只是切出去看了一眼别的会话，回来就多出一张卡要处理
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: 'skip: 等待期间用户切到了别的会话，没有发送（切回来后接着处理）' });
    return 'not-active';
  }
  await rpc('/ac-state', {
    method: 'POST',
    body: { op: 'record-send', sessionId, kind: kindName, failedAt },
  }).catch(() => { /* 计数失败不影响记录 */ });
  logEntry({ sessionId, kind: kindName, path: 'in-page', result: `error: 窗口内发送没成功（${r.reason}）` });
  if (kind !== 'truncation') {
    cardForRejected(sessionId, { sessionId, failedAt, message: bannerText, ageSec }, t().acInPageSendFailed);
    showNextStuckCard();
  }
  return 'send-failed';
}

// 会话正开着时在输入框上方弹倒计时卡，等用户决定或倒计时走完（横幅那条路和卡死看门狗那条路
// 共用）。卡上写明为什么打扰（why）；restoreDraft 为真时写明“发完把草稿放回”。
// 返回 'send'（倒计时走完、或用户点了“继续”：接着发）/ 'cancel'（用户点了取消：已经按冷却窗口
// 记下，到时再来）/ 'off'（用户关了自动继续：已经写回设置）/ 'interrupted'（这张卡被新弹出的
// 卡顶掉了，或者被界面重画时从页面上带走了：什么都没做，这一轮没处理过）。
// key 是这次失败在 failedShownAt 里的键（会话号:失败时间）
async function countdownInCurrent({ sessionId, why, cfg, restoreDraft, key, kindName }) {
  const action = await showSwitchCountdown({
    name: sessionNameOf(sessionId) || sessionId.slice(0, 12),
    seconds: Number(cfg.switchCountdownSec) > 0 ? Number(cfg.switchCountdownSec) : 15,
    reason: why,
    mode: 'send',
    restoreDraft,
  });
  if (action === 'interrupted') {
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: 'skip: 倒计时卡还没走完就被顶掉或从页面上消失了，这次没有发送' });
    return 'interrupted';
  }
  if (action === 'cancel') {
    failedShownAt.set(key, Date.now());
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: `skip: 用户点了取消（${why}），按冷却窗口下次再处理` });
    return 'cancel';
  }
  if (action === 'off') {
    const cur = await getConfig();
    await rpc('/auto-continue', { method: 'POST', body: { config: { ...cur, enabled: false } } })
      .catch(() => { /* 写不进也当场停手 */ });
    cachedAt = 0; // 配置变了，别再用缓存里的旧值
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: 'skip: 用户关闭了自动继续' });
    return 'off';
  }
  return 'send';
}

// 主动继续：所有继续都走这里（要么是失败横幅/失败日志，要么是截断的最后一行）
// bannerText 是失败横幅的正文、failedAgeSec 是这次失败距今多少秒（只有失败后继续传）：
// 宿主拒绝继续、或继续发出后会话没跑回合时，它们写进卡片；loggedMsg 是日志里记的
// 失败原因（供应商给的提示语），用来判断是不是“繁忙”
async function attemptContinue({ sessionId, kind, failedAt, text, el, bannerText = '', failedAgeSec = 0, loggedMsg = '' }) {
  const cfg = await getConfig();
  if (cfg.enabled === false) return 'disabled';
  const state = await fetchState();
  if (!state) return 'state-unavailable';
  const rec = state.sessions[sessionId] || {};
  const failures = Number(rec.failures) || 0;
  const truncations = Number(rec.truncations) || 0;
  // 不限次数的会话（Start Plan 等）跳过失败次数上限；截断额度照旧
  const unlimited = state.unlimited.includes(sessionId);
  // “繁忙”这类瞬时失败（任何会话）：一直继续——不计次数、不受次数上限约束，每次只等所选节奏档
  // 的起步时间。继续已经发出去了，不算失败。其它失败照常计次数，免得遇到重试也没用的错误时无限发“继续”
  const busyError = kind === 'banner' && isBusy(bannerText, loggedMsg);
  const noCaps = busyError || unlimited;
  const kindName = kind === 'truncation' ? 'truncation' : 'failure';
  // 到上限：只记一次，并给元素打标记——调用方每 2 秒扫一轮，不标记会把记录刷屏
  const capped = (result) => {
    if (el.dataset.zcodeproAc !== 'cap') {
      el.dataset.zcodeproAc = 'cap';
      logEntry({ sessionId, kind: kindName, path: 'in-page', result });
    }
    return 'cap';
  };
  // 冷却窗口内不再处理：用户在倒计时卡上点过“取消”，或者刚才没发成、已经记下的（和卡死看门狗
  // 那条路同一个窗口，设置里的 resendAfterMin）。没有这一道的话，取消之后这张横幅每 2 秒被扫到
  // 一次，等完起步等待倒计时卡又弹出来。失败和截断都看：截断续写点了取消，那一行还在收尾，
  // 2 秒后照样会被扫到，以前不看截断的冷却。
  // 先判冷却再等：以前是等完起步等待才判，取消之后的整个冷却窗口里，这张横幅每一轮都先拿着
  // “只许一路在发”的标记等上 30 秒再放弃，别的会话的自动继续多半时间被它挡着
  const cooldownKey = `${sessionId}:${failedAt || ''}`;
  const inCooldown = () => Date.now() - (failedShownAt.get(cooldownKey) || 0) < resendAfterMs(cfg);
  if (inCooldown()) return 'cooldown';
  // 同一次失败只发一次：宿主记下 sentFor，扫描每 2 秒一轮，不设防会连发。
  // 距上次发送超过重发窗口时允许再发：发出后回合没跑起来不会产生新的失败时间，只按失败时间
  // 判重的话这个会话在本页里就再也不会重试（卡死看门狗那条路一直是这个规则）
  const sentForThis = rec.sentFor === failedAt && !(Date.now() - (Number(rec.lastAt) || 0) > resendAfterMs(cfg));
  if (kind === 'banner' && failedAt && sentForThis) return 'already-sent';
  if (kind === 'banner' && !noCaps && failures >= (cfg.maxConsecutive || DEFAULTS.maxConsecutive)) {
    return capped(`cap: 已有 ${failures} 次连续失败`);
  }
  if (kind === 'truncation' && truncations >= TRUNCATION_LIMIT) {
    return capped(`cap: 已有 ${truncations} 次截断续写`);
  }
  // 第 n 次连续失败的等待时间（截断续写用第一档，它不算失败）
  const n = kind === 'banner' ? failures + 1 : 1;
  await sleep(busyError ? rhythmOf(cfg).startSec * 1000 : delayFor(n, cfg));
  if (!el.isConnected) return 'stale';
  // 窗口内继续看得到对话：等待期间用户自己（或点了卡片上的“继续”）已经在会话里发过
  // 消息的话，这张横幅不再是最后一行，这次继续作废——新出现的失败由后面的扫描按新横幅
  // 处理，否则会紧接着多发一句“继续”
  if (kind === 'banner' && !isTrailing(el)) return 'stale';
  // 截断续写同理：等待期间会话里有了新内容，原来那一行不再是收尾，这次作废
  if (kind === 'truncation') {
    const tail = brokenTail();
    if (!tail || tail.el !== el) return 'stale';
  }
  if (document.querySelector(STOP_SEL)) return 'turn-running';
  // 等待期间卡死看门狗那条路（每 60 秒一轮）可能已经把这次失败后继续出去了：再问一次
  // 宿主，免得同一次失败发两遍（窗口内发送会在对话里多出一条“继续”，不能重复）
  if (kind === 'banner' && failedAt) {
    const now = await fetchState();
    if (now && (now.sessions[sessionId] || {}).sentFor === failedAt) return 'already-sent';
  }
  // 等待期间这个会话已经被另一条路（卡死看门狗）继续过、而且没发成或发了没跑起来：卡片已经
  // 交给用户了，这里不再发第二次，免得同一个会话排两张一样的卡。
  // 例外：卡片是因为“没能切到这个会话”弹的（inPageAway，用户当时开着别的会话）——横幅就在眼前，
  // 说明用户已经打开了这个会话，接着在窗口里发，发成功卡片就撤掉。以前按供应商是不是 Start Plan
  // 放行，和卡片是哪一种没关系：没发成、没跑起来的卡片还在用户手上，自动继续却照发不误
  if (rejectedSessions.has(sessionId) && !inPageAway.has(sessionId)) return 'rejected';
  // 等的这段时间里另一条路为同一张横幅弹过卡、用户点了取消：按取消处理
  if (inCooldown()) return 'cooldown';
  // 正忙着（刚打字、有回合在跑、输入框里有刚改过的草稿）：先弹倒计时卡，不打扰用户。和切换
  // 那条路同一套（2026-12-13 用户定的：不搞“跳过这轮、下轮再看”）：不取消就照常发；点“取消”
  // 按设置里“点过取消后隔多久再处理”的冷却窗口，到时再来。会话已经不在窗口里（用户切走了）
  // 不弹这张卡：发送会返回“不在窗口里”，由它那条路弹对应的卡
  // 草稿（文字、图片文件、批注、网页元素有一样就算）：在当前会话里发“继续”会把它们一起带上。
  // 只要输入框里有草稿就先弹卡，不管它静置了多久；不取消就照常发——草稿整包摘走、发完原样放回
  //（2026-12-13 用户定的：当前会话出错又有草稿时，和别的会话出错一样弹卡，自己继续后把草稿
  // 恢复）。草稿里有摘得走、放不回的内容（引用了对话内容等）时不发、也不弹卡：不动草稿，
  // 下一轮再看
  const draft = activeSessionId() === sessionId ? readComposerDraft() : null;
  const hasDraft = draftHasContent(draft, text);
  if (hasDraft && draftUnsupported(draft)) {
    noteUnsupported(el, sessionId, kindName);
    return 'draft-unsupported';
  }
  // 要继续的就是当前打开的会话时，只有正在打字、输入框里有草稿、有回合在跑才弹卡（见 interruptReason）
  let why = activeSessionId() === sessionId ? interruptReason(cfg, sessionId, text) : '';
  if (hasDraft && !why) why = t().acWhyDraft;
  if (why) {
    const go = await countdownInCurrent({ sessionId, why, cfg, restoreDraft: hasDraft, key: `${sessionId}:${failedAt || ''}`, kindName });
    if (go !== 'send') return 'soft';
  }
  // 等倒计时的这十几秒里，用户可能自己把草稿发出去了：横幅不再是最后一行，这次继续作废
  //（新出现的失败由后面的扫描按新横幅处理，否则会紧接着多发一句“继续”）
  if (why && kind === 'banner' && !isTrailing(el)) return 'stale';
  const r = await sendInPage(sessionId, text, { replaceDraft: hasDraft });
  if (!r.ok && r.reason === 'draft-unsupported') {
    // 倒计时的这段时间里草稿里多了摘得走、放不回的内容（比如引用了一段对话）：没有发送
    noteUnsupported(el, sessionId, kindName);
    return 'draft-unsupported';
  }
  if (!r.ok && r.reason === 'takeout-failed') {
    // 草稿没能整包摘走，没有发送：不算失败、不弹卡，按冷却窗口下次再试
    failedShownAt.set(`${sessionId}:${failedAt || ''}`, Date.now());
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: 'skip: 输入框里的图片、批注没能整包摘走，这次没有发送，按冷却窗口下次再处理' });
    return 'soft';
  }
  const s = await settleInPage(r, {
    sessionId,
    failedAt,
    kind,
    note: kind !== 'banner' ? '截断续写，在会话窗口里发送'
      : busyError ? '繁忙不计次数，在会话窗口里发送'
        : `第 ${n} 次连投，在会话窗口里发送`,
    bannerText,
    ageSec: failedAgeSec,
    counted: !busyError,
  });
  if (s === 'sent') el.dataset.zcodeproAc = '1';
  else if (s === 'send-failed') el.dataset.zcodeproAc = 'fail';
  return s;
}

// 继续发出后确认它真的跑起来了：点发送只保证消息进了会话，回合不一定跑起来（模型
// 供应商解析失败、发送没被界面接住等），一个回合事件都不产生。那种情况下计数不涨，
// 会永远卡在同一个次数上反复重试。
// 这里在发出后等一段时间，看该会话有没有新事件；没有就把这次记为失败。
//
// 判定依据：/ac-stuck 的 completed 里有发出之后的完成记录 = 成功了；失败时间
//（failedAt）比发出前变了 = 继续跑了回合、只是又失败，交给下一轮扫描按新失败处理；
// 发出之后这个会话有过新的 turn.started = 继续跑了回合、还在跑（不算失败）；
// 以上都没有但还挂在失败清单里 = 一个回合都没跑。prevFailedAt 不传时只按“还在失败
// 清单里”判没跑起来。
// 只看完成记录和失败时间不够：继续跑起来的回合 3 秒左右就有 turn.started，但整个
// 回合常常跑好几分钟（实测 7 分多钟），90 秒时既没完成也没再失败，会被误判成没跑起来
const VERIFY_WAIT_MS = 90 * 1000;
async function verifyContinue(sessionId, sentAt, prevFailedAt) {
  await sleep(VERIFY_WAIT_MS);
  const res = await rpc('/ac-stuck').catch(() => null);
  if (!res || !res.ok) return 'unknown';
  const done = Array.isArray(res.completed)
    ? res.completed.find((c) => c.sessionId === sessionId)
    : null;
  if (done && Date.parse(done.completedAt) > sentAt) return 'completed';
  const failed = Array.isArray(res.failed)
    ? res.failed.find((f) => f.sessionId === sessionId)
    : null;
  if (failed && prevFailedAt && failed.failedAt !== prevFailedAt) return 'refailed';
  // 日志时间和本地时间可能有几百毫秒的出入，往前留 5 秒余量
  const started = Array.isArray(res.started)
    ? res.started.find((s) => s.sessionId === sessionId)
    : null;
  if (started && Date.parse(started.startedAt) > sentAt - 5000) return 'started';
  if (!failed) return 'unknown';
  return 'no-turn';
}

// 会话流收尾处的失败横幅（当前打开的会话）：横幅所在的行是最后一行才算数；
// 排在中间的历史横幅（用户已在后面说过话）不动
// 每张横幅对应的失败信息（宿主失败清单里那一条）。一张横幅只查一次：窗口内发送
// 没发成、后面的扫描接着处理它时，失败时间和日志里的失败原因还要用
const bannerInfo = new WeakMap();
// 已经记过“输入框里有草稿、这次没发”的横幅。同一张横幅每 2 秒会被扫到一次，记录只写一条

async function tick() {
  if (inflight || Date.now() < rescueUntil) return;
  const banner = trailingBanner();
  if (!banner) return;
  const el = banner;
  if (el.dataset.zcodeproAc) return;
  const sid = activeSessionId();
  if (!sid) return;
  inflight = true;
  try {
    const cfg = await getConfig();
    if (cfg.enabled === false) return;
    const text = (banner.innerText || '');
    const code = banner.getAttribute('data-error-code') || '';
    // 这张横幅是不是“请求被取消”。是哪一种取消（用户点停 / 用户新发消息把上一回合顶掉）
    // 要看宿主按停止事件给的答案，答案在下面的失败清单里，这里先记下文案
    const cancelledText = isCancelled(text);
    // 永久性错误（认证、余额、模型不存在、用量上限）：重试不会改变结果，不继续。
    // 横幅就在用户眼前，这一条失败已经报出来了——记一笔，卡死看门狗不再为同一条失败弹卡
    // （失败清单里的条目要等会话跑完回合才消失，不记的话 60 秒后看门狗会弹一张重复的卡）。
    // 这里放在查失败清单之前：永久性错误不需要清单里的任何信息，判掉就不该再去查一遍
    if (isPermanent(text, cfg) || isPermanentCode(code)) {
      el.dataset.zcodeproAc = 'skip';
      notePermanentHandled(sid, '');
      logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: `skip: 重试也不会好，先不继续 ${code || text}` });
      return;
    }
    // 横幅正文常是通用文案，供应商的真实报错（计费、鉴权）收在“展开详情”
    // 弹窗里，正文里搜不到关键词：拿该会话在日志里记录的失败原因再判一次，
    // 命中永久性错误就不继续（实测：Meta 供应商 Billing verification failed
    // 的横幅只显示通用错误，不补这一道会再撞一次同样的墙）。失败日志先于
    // 横幅落盘，一张横幅查一次就够——巡检 2 秒一轮，不设防会反复整扫日志；
    // 查询失败不缓存（这次照常继续，下轮再查）
    let info = bannerInfo.get(el);
    if (!info) {
      const res = await rpc('/ac-stuck').catch(() => null);
      const ok = Boolean(res && res.ok);
      const f = ok && Array.isArray(res.failed) ? res.failed.find((x) => x.sessionId === sid) : null;
      // stopped：宿主按“失败前 10 秒内有没有停止事件”判的，true 是有人点过停止（多半是用户，
      // 也可能是自动继续自己在无响应卡片上点的，见 stoppedByUs）；
      // 清单里查不到这条失败时是 null（拿不到答案）
      info = { failedAt: '', failedAgeSec: 0, loggedMsg: '', statusCode: 0, title: '', stopped: null, noRetry: false, reason: '' };
      if (f) {
        info.failedAt = f.failedAt || '';
        info.failedAgeSec = Number(f.ageSec) || 0;
        info.loggedMsg = String(f.message || '');
        info.statusCode = Number(f.statusCode) || 0;
        // ZCode 自己判了“这次请求不再重试”，而且原因属于再发也不会好的那几种（见 isNoRetryFailure）。
        // 老版本宿主不带这两个字段：不带就不算
        info.noRetry = isNoRetryFailure(f);
        info.reason = String(f.reason || '');
        // 会话标题（会话库里读出来的）：卡片上显示名字，比 sess_xxx 好认
        info.title = String(f.title || '');
        info.stopped = f.stopped === true;
      }
      // 宿主有响应、但清单里还没有这条失败（失败日志刚落盘，或者失败还不到半秒、宿主按
      // 整秒算年龄算成 0 不列）：取消类的横幅这时不下结论、也不缓存，下一轮再问一次。
      // 其它横幅照旧缓存——一张横幅只查一次清单
      if (ok && !(cancelledText && !f)) bannerInfo.set(el, info);
      if (cancelledText && ok && !f) {
        // 最多问 5 轮：始终查不到（这条失败早就不在清单读的日志范围里）就按下面的规则处理
        const asks = Number(el.dataset.zcodeproAcAsk) || 0;
        if (asks < 5) {
          el.dataset.zcodeproAcAsk = String(asks + 1);
          return;
        }
      }
    }
    // 取消类的横幅或日志原因：只有宿主明确回答“不是有人点停的”（stopped 为 false）才继续。
    // 宿主没响应、清单里查不到这条失败时拿不到答案，按用户停的处理——宁可不继续，也不在
    // 用户刚停掉的会话里再发一句“继续”。用户新发消息把上一回合顶掉的那种取消 stopped 是
    // false，会往下走，由下面的“有回合在跑”拦住。
    // 例外：停止是自动继续自己点的（用户在无响应卡片上点了“继续”，见 stoppedByUs）——那正是
    // 要它接着跑，不算用户停的
    if (cancelledText || (info.loggedMsg && isCancelled(info.loggedMsg))) {
      if (info.stopped !== false && !stoppedByUs(sid, info.failedAt)) {
        el.dataset.zcodeproAc = 'skip';
        logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: `skip: 已取消 ${cancelledText ? text : info.loggedMsg}` });
        return;
      }
    }
    if (info.noRetry || (info.loggedMsg && (isPermanent(info.loggedMsg, cfg) || isPermanentStatus(info.statusCode)))) {
      el.dataset.zcodeproAc = 'skip';
      notePermanentHandled(sid, info.failedAt);
      logEntry({
        sessionId: sid,
        kind: 'failure',
        path: 'in-page',
        result: info.noRetry
          ? `skip: ZCode 已判定这次失败不再重试（${info.reason}） ${info.statusCode || ''} ${info.loggedMsg}`
          : `skip: 日志里是重试也不会好的错误 ${info.statusCode || ''} ${info.loggedMsg}`,
      });
      return;
    }
    if (document.querySelector(STOP_SEL)) return; // 有人重新发起回合
    // 输入框里有草稿不在这里拦（2026-12-13 改）：交给继续决策，它在当前会话里弹倒计时卡，
    // 不取消就发“继续”、发完把草稿原样放回。输入框里正好是上次没发干净的那句“继续”不算草稿
    el.dataset.zcodeproAc = 'pending';
    const want = continueTextFor(cfg.continueText);
    let r;
    let err = '';
    try {
      r = await attemptContinue({
        sessionId: sid,
        kind: 'banner',
        failedAt: info.failedAt,
        text: want,
        el,
        bannerText: text,
        failedAgeSec: info.failedAgeSec,
        loggedMsg: info.loggedMsg,
      });
    } catch (e) {
      // 处理过程里出了异常（读输入框、写输入框的时候界面变了等）：按“没处理成”走。
      // 以前异常直接往上抛，横幅上的“处理中”标记没人撤，这张横幅之后再也不会被处理，
      // 记录里也什么都看不到
      r = 'error';
      err = errText(e);
    }
    settleBanner(el, sid, r, err);
  } finally {
    inflight = false;
  }
}

// 横幅那条路处理完一张横幅之后，在横幅上记下处理结果（后面的扫描按它决定还看不看这张横幅）：
// '1' 已发出、'fail' 没发成（已经弹卡）、'cap' 到上限（只报一次）——这三种在 attemptContinue
// 里已经记了，这里不动；其余处理过的（这张横幅不用再看）记成 'skip'。
// 没处理成的几种撤掉“处理中”标记，下一轮重新处理：有回合在跑、用户点了取消、还在冷却窗口里、
// 草稿里有摘得走放不回的内容、倒计时卡被顶掉（以上都是 soft）；等待期间用户切走了（not-active）；
// 没拿到宿主的状态（state-unavailable）；处理过程里出了异常（error）。
// 后两种每张横幅写一条记录：标记撤掉之后扫描每 2 秒会再来一次，不设防会把记录刷满
function settleBanner(el, sessionId, r, err) {
  if (r === 'sent' || r === 'send-failed' || r === 'cap') return;
  if (r === 'soft' || r === 'cooldown' || r === 'draft-unsupported' || r === 'not-active') {
    delete el.dataset.zcodeproAc;
    return;
  }
  if (r === 'error' || r === 'state-unavailable') {
    delete el.dataset.zcodeproAc;
    if (!el.dataset.zcodeproAcErr) {
      el.dataset.zcodeproAcErr = '1';
      logEntry({
        sessionId,
        kind: 'failure',
        path: 'in-page',
        result: r === 'error' ? `error: 处理这张失败横幅时出异常，这次没有处理（${err}），下一轮重新处理` : 'error: 没拿到宿主的自动继续状态，这次没有处理，下一轮重新处理',
      });
    }
    return;
  }
  el.dataset.zcodeproAc = 'skip';
}

// 截断续写：回合正常结束但收尾像是被掐断（代码围栏未闭合或以省略号收尾）。
// 只看当前打开的会话——界面外会话读不到行，发现不了截断（设置页说明里写了）。
// 额度单独一份（每会话 3 次），不占失败后继续的次数。
// 截断续写因为“等待期间那一行被重画”没处理成的连续次数（按会话）。这种情况不标记那一行，
// 下一轮重新判断；但每次重试都要占着“只许一路在发”的标记等满起步等待，一行被反复重画时
// 不能没完没了地重试（横幅那条路会被它挡着）：连续 3 次就停掉这个会话的截断续写，
// 等它跑过一个新回合、或者等到别的结果时再解禁
const truncStale = new Map();
const TRUNCATION_STALE_MAX = 3;
async function truncationTick() {
  if (inflight || Date.now() < rescueUntil) return;
  // 回合还在跑时最后一行没写完：代码围栏没闭合、结尾是省略号都只是暂时的样子。以前这时照样
  // 认成截断，等完起步等待才发现回合在跑，白白占着标记，还把这一行标成处理过。等它停下来、
  // 这一行的收尾还像被掐断，下一轮再处理
  if (document.querySelector(STOP_SEL)) return;
  const target = brokenTail();
  if (!target) return;
  const sid = activeSessionId();
  if (!sid) return;
  if ((truncStale.get(sid) || 0) >= TRUNCATION_STALE_MAX) return;
  inflight = true;
  try {
    const cfg = await getConfig();
    if (cfg.enabled === false) return;
    const want = truncationTextFor(cfg.truncationContinueText);
    let r;
    let err = '';
    try {
      r = await attemptContinue({ sessionId: sid, kind: 'truncation', failedAt: '', text: want, el: target.el });
    } catch (e) {
      // 处理过程里出了异常：按“没处理成”走，下一轮重新处理（和失败横幅那条路一样）。
      // 以前异常直接往上抛，被定时器那一层吞掉，记录里什么都看不到
      r = 'error';
      err = errText(e);
    }
    // 这个会话已经有一张等着用户处理的卡片（没发成、发了没跑起来）：不再自动续写，那一行标掉
    if (r === 'rejected') {
      target.el.dataset.zcodeproAc = 'skip';
      truncStale.delete(sid);
      return;
    }
    // 等待期间那一行被界面重画了、或者不再是最后一行：不标记，下一轮按当时的样子重新判断。
    // 以前和下面几种一样标成 skip：被重画的往往是同一个内容换了个元素，这一行确实被掐断，
    // 却再也不续写。连续几次都这样时停掉（见 truncStale）
    if (r === 'stale') {
      truncStale.set(sid, (truncStale.get(sid) || 0) + 1);
      return;
    }
    // 等待期间回合才开始跑（用户自己发了消息）：同样不标记，回合停下来后下一轮接着看
    truncStale.delete(sid);
    // 出异常、拿不到宿主的状态：这一行不标记，下一轮重新处理。扫描每 2 秒一轮，
    // 同一行只记一条，不然宿主一直不响应时记录会被刷满
    if ((r === 'error' || r === 'state-unavailable') && !target.el.dataset.zcodeproTrErr) {
      target.el.dataset.zcodeproTrErr = '1';
      logEntry({
        sessionId: sid,
        kind: 'truncation',
        path: 'in-page',
        result: r === 'error'
          ? `error: 处理截断续写时出异常，这次没有处理（${err}），下一轮重新处理`
          : 'error: 没拿到宿主的自动继续状态，这次没有处理，下一轮重新处理',
      });
    }
  } finally {
    inflight = false;
  }
}

// —— 卡死看门狗 ——
// 回合卡死（工具执行器悬死）没有任何失败横幅，上面的横幅路径覆盖不到。这类卡死在
// ZCode 运行日志里的形态：background_task.tracking.started 之后永远等不到
// background_task.tracking.terminal（实测案例：TaskOutput 等一个早已死掉的后台
// 构建任务，悬了 1 小时）。定期向宿主要悬空任务清单，超阈值入队提示，一张卡
// 处理完再弹下一张。只提示不动自动手：长时间后台构建（如打包）与卡死同形态。
const STUCK_POLL_MS = 60 * 1000;
const stuckShown = new Set();
// “草稿里有摘得走、放不回的内容”一张横幅只记一条记录（WeakSet 按横幅元素记）：扫描每 2 秒
// 一轮，每轮都记会把记录刷满（记录只留最近 200 条）
const unsupportedNoted = new WeakSet();
// 这句话两条路（失败横幅、卡死看门狗）写的是同一句
const DRAFT_UNSUPPORTED_NOTE = 'skip: 输入框里有摘得走、放不回的内容（引用了对话内容等），没有发送，也没有动草稿';
// 卡死看门狗那条路没有横幅元素可记，按失败记（会话号:失败时间）：同一次失败只写一条记录
const unsupportedNotedKeys = new Set();
function noteUnsupported(el, sessionId, kindName) {
  if (unsupportedNoted.has(el)) return;
  unsupportedNoted.add(el);
  logEntry({ sessionId, kind: kindName, path: 'in-page', result: DRAFT_UNSUPPORTED_NOTE });
}
// 卡死看门狗那条路：同一次失败（key 是会话号:失败时间）只记一条
function noteUnsupportedOnce(key, sessionId) {
  if (unsupportedNotedKeys.has(key)) return;
  unsupportedNotedKeys.add(key);
  logEntry({ sessionId, kind: 'failure', path: 'in-page', result: DRAFT_UNSUPPORTED_NOTE });
}

// 卡死看门狗那条路：会话正开着（当前窗口）时怎么继续。
// 输入框里没有草稿：空闲就发，正在打字、有回合在跑就不打扰；
// 输入框里有草稿：和失败横幅那条路一样，先弹倒计时卡（写明发完把草稿放回），不取消就整包摘走
// 草稿、发“继续”、发完放回；草稿里有摘得走、放不回的内容时不动它。
// 返回 'later'（这一轮没发也没弹卡，下轮再看：正在打字、有回合在跑、另一次窗口内发送正在进行、
// 草稿里有放不回的内容、倒计时卡被顶掉）或 'handled'（这一轮处理过了：发出去了、用户点了取消、
// 关了自动继续、草稿没能摘走）。繁忙类失败不计次数（busy），其它失败按第 failures + 1 次计。
// key 是这次失败在 failedShownAt 里的键（会话号:失败时间）
async function continueInCurrentWindow(f, { text, failures, cfg, key, busyError }) {
  if (inflight) return 'later';
  if (rejectedSessions.has(f.sessionId)) return 'later';
  const draft = readComposerDraft();
  const hasDraft = draftHasContent(draft, text);
  if (hasDraft) {
    if (draftUnsupported(draft)) {
      noteUnsupportedOnce(key, f.sessionId);
      return 'later';
    }
  } else if (!canContinueInPageNow(f.sessionId, text)) return 'later';
  inflight = true;
  try {
    if (hasDraft) {
      const why = interruptReason(cfg) || t().acWhyDraft;
      const go = await countdownInCurrent({ sessionId: f.sessionId, why, cfg, restoreDraft: true, key, kindName: 'failure' });
      if (go === 'interrupted') return 'later';
      if (go !== 'send') return 'handled';
    }
    const r = await sendInPage(f.sessionId, text, { replaceDraft: hasDraft });
    if (hasDraft && !r.ok && (r.reason === 'draft-unsupported' || r.reason === 'takeout-failed')) {
      // 倒计时这段时间里草稿里多了摘得走、放不回的内容，或者草稿没能整包摘走：没有发送，不算
      // 失败、不弹卡。前一种下轮再看；后一种按冷却窗口下次再试
      if (r.reason === 'takeout-failed') {
        failedShownAt.set(key, Date.now());
        logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'in-page', result: 'skip: 输入框里的图片、批注没能整包摘走，这次没有发送，按冷却窗口下次再处理' });
      } else noteUnsupportedOnce(key, f.sessionId);
      return 'handled';
    }
    const s = await settleInPage(r, {
      sessionId: f.sessionId,
      failedAt: f.failedAt,
      kind: 'banner',
      bannerText: String(f.message || ''),
      note: `安静 ${Math.round((f.quietSec ?? 0) / 60)} 分, `
        + (busyError ? '繁忙不计次数' : `第 ${failures + 1} 次`) + '，在会话窗口里发送',
      counted: !busyError,
    });
    failedShownAt.set(key, Date.now());
    if (s === 'soft') failedShownAt.delete(key); // 有回合在跑 / 用户在写草稿：下轮再看
  } finally {
    inflight = false;
  }
  return 'handled';
}
// 失败条目的处理时刻（sessionId:failedAt → 毫秒）。用时间戳而不是布尔集合：
// 继续发出去但回合没跑起来时不会产生新的 failedAt，永久集合会让这个会话
// 再也不会被重试；超过重发窗口（resendAfterMin）允许再处理一次
const failedShownAt = new Map();
// 永久性错误（用量用完、认证失败…）已经弹过卡的失败（permanent:sessionId:failedAt）。
// 这类失败要等会话跑完新回合才会从宿主清单里消失，配额到几天后才恢复，期间每过一个
// 重发窗口（默认 5 分钟）又弹一张同样的卡只是打扰（2026-12-06：同一个用量上限错误弹了三张）。
// 本页生命周期内同一次失败只弹一张，刷新页面后重新算
const permanentShown = new Set();
// 连续失败到上限、已经弹过卡的失败（capped:sessionId:failedAt）。和永久性错误同理：这条失败在会话
// 跑完新回合之前一直留在清单里，不记的话每过一个重发窗口（默认 5 分钟）再排一张一样的卡，
// 离开电脑一小时能堆出十几张。用户点过“知道了”的也不再弹（记进 ackedFailures，重启 ZCode 之后也认）
const cappedShown = new Set();
function isCappedHandled(sessionId, failedAt) {
  if (!failedAt) return false;
  return cappedShown.has(`capped:${sessionId}:${failedAt}`) || ackedFailures.has(ackKey(sessionId, failedAt));
}
// 这条失败已经报给用户了（横幅正开着，或已经弹过卡）：会话号 → 记下的时刻。
// 横幅那条路判掉永久性错误时也记一笔——横幅就在用户眼前，这一条已经报出来了；
// 失败清单里的条目要等会话跑完回合才消失，不记的话看门狗会为同一条失败再弹一张卡。
// 失败时间不认识（失败早于宿主读的日志范围）时只按会话号记，看门狗那边按
// “失败时间不晚于记下的时刻”认作同一条
const permanentNotedAt = new Map();
// 用户在卡片上点过“知道了”（或右上角 ×）的失败，键是 sessionId:failedAt。
// 从宿主状态文件读回来：宿主的失败清单要等会话跑完新回合才消失，用量上限那种
// 要等好几个小时，重载页面、重启 ZCode 后每次都给同一条失败弹一张一样的卡只是打扰
const ackedFailures = new Set();
let ackedLoaded = false;
async function loadAckedFailures() {
  const st = await fetchState().catch(() => null);
  if (!st) return; // 宿主没响应：不标已加载，下一轮再读
  ackedFailures.clear();
  for (const k of st.acked) ackedFailures.add(k);
  ackedLoaded = true;
}
function ackKey(sessionId, failedAt) {
  return sessionId && failedAt ? `${sessionId}:${failedAt}` : '';
}
function markAcked(sessionId, failedAt) {
  const key = ackKey(sessionId, failedAt);
  if (!key) return;
  // 先记在内存里（本页立刻生效），再写宿主：写失败只影响下次启动会不会再弹
  ackedFailures.add(key);
  void rpc('/ac-state', { method: 'POST', body: { op: 'ack', sessionId, failedAt } }).catch(() => {});
}
function notePermanentHandled(sessionId, failedAt) {
  if (failedAt) permanentShown.add(`permanent:${sessionId}:${failedAt}`);
  permanentNotedAt.set(sessionId, Date.now());
}
// 这条失败是不是已经报过：失败时间对得上的，或横幅当时报的正是这条（失败时间
// 不晚于横幅报出来的时刻；横幅显示的是这个会话的最近一条失败）
function isPermanentHandled(sessionId, failedAt) {
  if (failedAt && permanentShown.has(`permanent:${sessionId}:${failedAt}`)) return true;
  if (failedAt && ackedFailures.has(ackKey(sessionId, failedAt))) return true;
  const noted = permanentNotedAt.get(sessionId);
  const failedMs = Date.parse(failedAt);
  return Boolean(noted && Number.isFinite(failedMs) && failedMs <= noted + 5000);
}
// 卡死看门狗那条路已经记过“这次失败跳过、不处理”的（会话号:失败时间|哪一种跳过）。失败清单里的
// 一条要等会话跑完新回合才消失，用户点停的那种能留十几个小时：每过一个重发窗口又走到同一个
// 分支，以前每轮都再记一条，把别的记录挤掉（记录只留最近 200 条）。同一次失败的同一种跳过
// 只记一条；清单里已经没有的失败，每轮顺手清掉
const skipNoted = new Set();
function noteSkipOnce(key, sessionId, result) {
  if (skipNoted.has(key)) return;
  skipNoted.add(key);
  logEntry({ sessionId, kind: 'failure', path: 'in-page', result });
}
function pruneSkipNoted(failedList) {
  const alive = new Set(failedList.map((f) => `${f.sessionId}:${f.failedAt}`));
  for (const k of skipNoted) {
    if (!alive.has(k.slice(0, k.lastIndexOf('|')))) skipNoted.delete(k);
  }
}
const lastReset = new Map(); // sessionId -> 已归零的那个走完回合的时间（避免每轮重复归零）
const stuckQueue = [];
let stuckCard = null; // 正在显示或排队中的无响应卡片（showCornerCard 返回的句柄）
let stuckCardTask = null; // 那张卡对应的队列条目
// 救援进行中Until：期间横幅规则暂停，避免它和救援动作同时起两路继续
let rescueUntil = 0;
// 继续没发成（输入框写不进去、发送按钮不可点）、发了没跑起来、没能切到这个会话：这几种情况
// 卡片已经交给用户了，本页生命周期内不再为这个会话自动重发（卡片上的“继续”仍可手动再试）；
// 会话跑完新回合说明情况变了（比如换了供应商），届时移出
const rejectedSessions = new Set();
// rejectedSessions 里卡片是因为“没能切到这个会话”弹的那些（当时用户开着别的会话）：
// 用户之后切到这个会话时，这个限制不再成立，自动继续可以接着做
const inPageAway = new Set();

// 没发成、发了没跑起来、没能切到这个会话这几种情况弹的卡：失败原因 + 原因和办法，全文显示
//（不截到 60 字）。这张卡不跟着失败条目消失：等用户处理，会话自己跑完新回合才撤。卡上的“继续”
// 会切到那个会话，在它的输入框里发。
// reason 为空时说明里只放错误原文（继续发出后没跑回合的那张卡就是这样：标题已经说清
// “没接上”，再补一段解释只是把卡撑长）。
// 一个会话同时只留一张：这个会话已经有一张在排队或显示着，只更新那一张的内容，不再排一张一样的
function cardForRejected(sessionId, f, reason = '') {
  const L = t();
  rejectedSessions.add(sessionId);
  // 会话标题：调用方没带就现查（/ac-stuck 的失败条目带 title）。侧栏虚拟列表里界面外的
  // 会话行没渲染，卡片上不然只剩 sess_xxx，用户没法判断是哪个会话
  if (!f.title) {
    void (async () => {
      try {
        const res = await rpc('/ac-stuck').catch(() => null);
        const hit = res && res.ok && Array.isArray(res.failed) ? res.failed.find((x) => x.sessionId === sessionId) : null;
        const got = hit && hit.title ? String(hit.title) : '';
        if (!got) return;
        const entry = stuckQueue.find((q) => q.taskId === `rejected:${sessionId}`);
        if (!entry) return;
        entry.title = got;
        redrawStuckCard(entry);
      } catch { /* 查不到就保持原样 */ }
    })();
  }
  // 失败原因不截：这张卡标了 fullMsg，说明里要放完整原文。以前这里先 slice(0, 60)
  // 再交给 fullMsg，卡片上的错误原文照样是半截（[1308][...][2026120），读不出信息
  const raw = String(f.message || '');
  const taskId = `rejected:${sessionId}`;
  const entry = {
    ...f,
    taskId,
    failedMsg: raw ? (reason ? raw + L.acCardPartSep + reason : raw) : reason,
    fullMsg: true,
    sticky: true,
    shownAt: Date.now(),
  };
  const existing = stuckQueue.find((q) => q.taskId === taskId);
  if (!existing) {
    stuckQueue.push(entry);
    return;
  }
  Object.assign(existing, entry);
  redrawStuckCard(existing);
}

// 正在显示的这张卡内容变了（补上了会话标题、换了说明）：重画一次。这次关卡片不是用户关的：
// 关卡片会调到卡片的 onClose，那里把“条目还在队列里”当成用户关的、把条目移出队列，卡片就再也
// 弹不出来（2026-12-13 界面测试实测：“点了发送、90 秒内没有回合”的卡片一闪就没了）。先做上记号
function redrawStuckCard(entry) {
  if (stuckCardTask !== entry || !stuckCard) return;
  entry.redrawing = true;
  try { closeStuckCard(); } finally { entry.redrawing = false; }
  showNextStuckCard();
}

// 自动继续自己点过停止的会话：会话号 → 点停止的时刻（毫秒）。只记在内存里，页面重载就没了
//（没了就按“用户点的停止”处理，宁可不继续）
const ourStops = new Map();
// 这次失败是不是自动继续自己点停那个回合造成的：失败时间在点停止之后不久。往前留 2 秒余量；
// 往后最多认 1 分钟，再往后的停止不认，可能是用户自己点的
function stoppedByUs(sessionId, failedAt) {
  const at = ourStops.get(sessionId);
  const failedMs = Date.parse(failedAt);
  if (at === undefined || !Number.isFinite(failedMs)) return false;
  return failedMs >= at - 2000 && failedMs <= at + 60000;
}

// 卡片上的“继续”动手之前先拿到“只许一路在发”的标记（inflight）：正显示着的倒计时卡先收掉
//（那一轮按没处理过结束，下一轮扫描再重新判断），另一路自动继续还没结束就等它，最多等 20 秒。
// 等的这段时间横幅和截断那两条路先别起头（它们按 rescueUntil 判断）。
// 返回假表示等满了另一路还没结束：什么都不做，暂停标志还原（标记本来就在别人手上，不动它）
async function holdInflight() {
  rescueUntil = Date.now() + 60000;
  dismissCountdown();
  for (let i = 0; i < 100 && inflight; i += 1) await sleep(200);
  if (inflight) {
    rescueUntil = 0;
    return false;
  }
  inflight = true;
  return true;
}

// 把无响应的任务续上（右下角无响应卡片上的“继续”）：切到那个会话，点停止把悬着的回合
// 停掉，等它真的停下来，再在它的输入框里发“继续”。
// 以前是点了停止就完事，等着 ZCode 的回合停止钩子接着发“继续”。但那个钩子只在回合正常
// 结束、而且这一步没有调用工具时才运行，点停止之后的失败不走它（2026-12-13 读 ZCode 安装包
// 确认，钩子只有这一个调用处；本机 93 次点停之后一次都没有触发过）。所以这里自己把“继续”
// 发出去，发没发成都写一条记录。
// 那个会话的输入框里有没发出去的草稿时，和自动继续一样：草稿整包摘走、发“继续”、发完原样放回
//（文字、图片文件、批注、网页元素）。草稿里有摘得走、放不回的内容（引用了对话内容这类）时不发，
// 卡片上叫用户先处理草稿。以前只要有一点草稿就不发。
// 返回 { ok: true }：继续已经发出去了，或者这个会话已经有回合在跑（不用再发）；
// 没续上时带 reason（卡片上原样显示）
async function rescueStuck(task, text) {
  const sid = task.sessionId;
  const note = (result) => logEntry({ sessionId: sid, kind: 'stall', path: 'in-page', result });
  // 另一路正在处理（输入框上方弹着倒计时卡，或者正往输入框里写）：用户点了这张卡的“继续”，
  // 以他这次点的为准（见 holdInflight）。还没完就不动手，卡片上写明，按钮恢复可点
  if (!(await holdInflight())) {
    note('card: 点了卡片上的“继续”，另一路自动继续还没结束，这次没有点停止也没有发送');
    return { ok: false, reason: t().acCardBusy };
  }
  // 下面切会话、点停止、发送的这段时间里拿着“只许一路在发”的标记：横幅那条路和卡死看门狗的
  // 两条路都不会同时动手。
  // 这一轮为了切到这个会话动过的侧栏改动记在这里，结束时由这一轮自己收回（见 restoreSidebar）
  const undo = [];
  try {
    // 行还没显示出来的（项目折着、排在“显示更多”后面）先让它显示出来；连它属于哪个分区都
    // 查不到、或者显示出来之后还是切不过去，才算切不过去
    if (!(await switchAndWait(sid, task, 'inpage-probe', undo))) {
      note('card: 点了卡片上的“继续”，3 秒内没有切到这个会话，没有点停止也没有发送');
      return { ok: false, reason: t().acInPageSwitchFailed };
    }
    // 切会话后界面要一点时间才换过来，和窗口内发送前等输入框稳定是同一个设置（inPageSettleMs）
    await sleep(settleMsOf(await getConfig().catch(() => null)));
    // 输入框里有摘得走、放不回的内容：先停手，不点停止（点了停止这一回合就断了，而“继续”发不出去）
    const draft = readComposerDraft();
    const hasDraft = draftHasContent(draft, text);
    if (hasDraft && draftUnsupported(draft)) {
      note('card: 点了卡片上的“继续”，输入框里有摘得走、放不回的内容，没有点停止也没有发送');
      return { ok: false, reason: t().acInPageDraft };
    }
    if (activeSessionId() === sid && document.querySelector(STOP_SEL)) {
      ourStops.set(sid, Date.now());
      document.querySelector(STOP_SEL).click();
      // 等回合真的停下来（停止按钮消失），最多等 10 秒。等的时候用户切到了别的会话就看不出
      // 这个会话的回合停没停：不接着发
      let ended = false;
      let leftSession = false;
      for (let i = 0; i < 50; i += 1) {
        await sleep(200);
        if (activeSessionId() !== sid) { leftSession = true; break; }
        if (!document.querySelector(STOP_SEL)) { ended = true; break; }
      }
      if (leftSession) {
        note('card: 点了停止，等回合停下时用户切到了别的会话，没有发送');
        return { ok: false, reason: t().acCardLeftSession };
      }
      if (!ended) {
        note('card: 点了停止，10 秒内回合没有停下来，没有发送');
        return { ok: false, reason: t().acCardStopFailed };
      }
    }
    // 另一次窗口内发送还没结束：先等它（最多 20 秒），免得两路同时往输入框里写
    for (let i = 0; i < 100 && inPageLock; i += 1) await sleep(200);
    const r = await sendInPage(sid, text, { replaceDraft: hasDraft });
    if (r.ok) {
      ourStops.delete(sid);
      logEntry({ sessionId: sid, kind: 'stall', path: 'in-page', result: 'sent (卡片按钮：点了停止，等回合停下后在会话窗口里发送)' });
      return { ok: true };
    }
    if (r.reason === 'turn-running') {
      // 停止点下去之后这个会话里已经有新回合在跑（用户自己发了消息，或者另一路继续了）：不用再发
      ourStops.delete(sid);
      note('skip: 点了卡片上的“继续”，这个会话已经有回合在跑，没有再发');
      return { ok: true };
    }
    if (r.reason === 'draft' || r.reason === 'draft-unsupported' || r.reason === 'takeout-failed') {
      // 草稿没能整包摘走，或者摘的那一两秒里用户又改了输入框里的字：没有替他发送。卡片上叫用户
      // 先处理草稿；那次停止不再算我们点的，失败横幅那条路不会再自己带着草稿去发，
      // 免得和卡片上说的不一样
      ourStops.delete(sid);
      note('card: 点了卡片上的“继续”，输入框里有没发出去的内容，没有替他发送');
      return { ok: false, reason: t().acInPageDraft };
    }
    if (r.reason === 'not-active') {
      note('card: 点了停止，发送之前用户切到了别的会话，没有发送');
      return { ok: false, reason: t().acCardLeftSession };
    }
    note(`error: 点了卡片上的“继续”，窗口内发送没成功（${r.reason}）`);
    return { ok: false, reason: t().acInPageSendFailed };
  } finally {
    inflight = false;
    // 继续已经在这里发过了，横幅那条路不用再停
    rescueUntil = 0;
    // 切过去用到的侧栏事后折回原样（2026-12-13 用户定的）
    await restoreSidebar(sid, undo);
  }
}

// 当前打开会话的 id：优先读会话面板自身的 data-session-id（官方属性，跟着对话视图走）。
// 只认侧栏的 bg-selected 行不行：项目分组折叠、或这个会话被归档时，那一行会从 DOM 卸载，
// 空串会让“你在看别的会话”判断失效，自动切换直接静默发生、看不到倒计时卡。
// 反过来，新建会话视图（面板 data-session-id="draft"）要明确当成“没有打开会话”，
// 不能回退去看侧栏选中行——新会话视图里侧栏没有行可选中，残留的还是上一个会话的行，
// 那会让我们以为用户正在看别的会话，弹出一张指向旧会话的倒计时卡
// 拿不到再回退侧栏选中行，行键形如 “/path/to/project/:session_xxx”
function activeSessionId() {
  const pane = document.querySelector('[data-session-id]');
  const pid = pane ? pane.getAttribute('data-session-id') : '';
  if (pid === 'draft') return '';
  if (pid && /^(?:sess|session)_/.test(pid)) return pid;
  const key = document.querySelector('[data-task-item-key].bg-selected')?.getAttribute('data-task-item-key') || '';
  return key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key;
}

// 切到任务所在的会话：侧栏行直接点；行不在页面里时返回 false（留在当前视图）。
// 行还没显示出来的（项目折着、排在“显示更多”后面）先走 revealTaskRow
function switchToTask(sessionId) {
  const row = document.querySelector(`[data-testid="task-item-${sessionId}"]`);
  if (!row) return false;
  row.click();
  return true;
}

// 侧栏里有没有显示出这个会话的行。没有不等于切不过去：项目折着、或者它排在项目的前 5 个
// 之外时行不在页面里，知道它属于哪个分区就能让它显示出来（revealTaskRow）
function taskRowRendered(sessionId) {
  return Boolean(document.querySelector(`[data-testid="task-item-${sessionId}"]`));
}

// 这个会话在侧栏里归哪个分区：它所属项目的分区，或者不属于任何项目的“任务”分区。
// 归属由宿主从任务索引库带过来（失败清单里的 projectId、indexed）。宿主没带（索引库读不到、
// 库里没有这个会话）时返回 null：不知道是哪个分区，就不去展开任何东西
function ownerSectionOf(f) {
  if (!f) return null;
  if (f.projectId) return document.querySelector(`section[data-project-id="${CSS.escape(String(f.projectId))}"]`);
  if (f.indexed === true) return document.querySelector('section[data-testid="conversation-section"]');
  return null;
}

// 一个会话属于哪个分区，拿来给 ownerSectionOf 用。自动继续切到别的会话发“继续”、发完要切回
// 原来打开的那个时用：失败清单里只有失败的会话带归属，原来那个要现问宿主（宿主查 ZCode 的
// 会话索引库）。行已经显示在页面里时不用问；宿主没响应、索引库里没有这个会话时返回 null，
// 调用方就不展开任何东西、照原样试一次
async function ownerInfoOf(sessionId) {
  if (!sessionId || taskRowRendered(sessionId)) return null;
  const r = await rpc(`/ac-task-info?sessionId=${encodeURIComponent(sessionId)}`);
  return r && r.ok ? { projectId: String(r.projectId || ''), indexed: true } : null;
}

// 这个会话能不能被显示到侧栏里再切过去：它属于哪个分区已经知道，或者最外层“项目”
// 大分区折着（展开它就找得到它所在的项目分区）
function canReveal(f) {
  if (!f) return false;
  if (ownerSectionOf(f)) return true;
  return Boolean(f.projectId) && Boolean(document.querySelector('section[data-testid="project-section"]'));
}

// “显示更多”最多点几次：每点一次多显示 5 个会话，20 次是 100 个
const SHOW_MORE_MAX_CLICKS = 20;

// 分区自己的标题按钮：项目分区有固定的 data-testid；“任务”分区和最外层“项目”大分区是分区里
// 唯一不属于会话行的带展开状态的按钮。找它要限定“按钮属于这个分区自己”——最外层“项目”
// 大分区展开时，它下面第一个项目的按钮也会被宽泛的查找命中（真实页面的 DOM 对照过：项目
// 分区嵌在“项目”大分区里）
function headerToggleOf(sec) {
  return [...sec.querySelectorAll('button[aria-expanded]')]
    .find((b) => b.closest('section') === sec && !b.closest('[data-task-item-key]')) || null;
}
const toggleOf = (s) => s.querySelector('[data-testid="virtual-project-toggle"]') || headerToggleOf(s);

// 这个分区会话列表的“显示更多”按钮。置顶会话的列表也有个带同名属性的按钮，但它点下去是
// “收起/展开置顶”，不是多显示会话，要跳过
function showMoreBtnOf(sec) {
  return [...sec.querySelectorAll('[data-task-list-show-more]')]
    .find((b) => !b.closest('[data-testid="project-pinned-tasks"]')) || null;
}

// 这个分区现在显示出多少行会话（侧栏里看得见的行数，含置顶的）
function rowsShownOf(sec) {
  return sec.querySelectorAll('[data-testid^="task-item-"]').length;
}

// 按记录里的键找回分区节点：项目的键就是项目号，“任务”和“项目”大分区用它们的 data-testid
function sectionByKey(key) {
  return key === 'project-section' || key === 'conversation-section'
    ? document.querySelector(`section[data-testid="${key}"]`)
    : document.querySelector(`section[data-project-id="${CSS.escape(String(key))}"]`);
}

// —— 侧栏改动记录与恢复 ——
// revealTaskRow 为了把会话行显示出来会动侧栏（展开分区、点“显示更多”）。每一次切换（一轮自动
// 切换、卡片上点一次“跳转任务”或“继续”）自己记一份清单（undo，一个数组，调用方建好传进来），
// 结束时交给 restoreSidebar 收回原样：
//   · 我们展开的分区（包括最外层“项目”大分区）折回去；
//   · 点过“显示更多”、原来就开着的分区：折起再展开把显示的行数回到 5 行，再按原来显示的行数
//     补点几次“显示更多”。折起再展开是回到 5 行的唯一办法——多显示的行数记在任务列表组件
//     自己的状态里（应用包里是 useState，2026-12-13 对照确认），没有别的复原途径。补点之后
//     用户之前自己点出来的行数也回得来
// 恢复时分区的样子和我们放下时对不上（用户在期间自己展开、折叠、点过“显示更多”）就跳过
// 这个分区，免得把用户的操作折没了。卡片上手动点的“跳转任务”“继续”、救回卡死任务也
// 一并折回（2026-12-13 用户定的）。
// 清单按次分开：以前整个模块共用一份，后台的自动切换和用户手点的“跳转任务”撞在一起时，
// 一边的 restoreSidebar 会把另一边刚记下的改动一起收走，另一边到时候就没得收了
// 记一处侧栏改动：同一个分区只记一条，后记的字段不覆盖先记的（分区是我们先展开的时，
// 随后点“显示更多”不能把“原来折着”改成“原来开着”）
function noteReveal(undo, key, patch) {
  let e = undo.find((x) => x.key === key);
  if (!e) {
    e = { key, ourClicks: 0, ...patch };
    undo.push(e);
  } else {
    for (const [k, v] of Object.entries(patch)) if (e[k] === undefined) e[k] = v;
  }
  return e;
}

async function restoreSidebar(sessionId, undo) {
  const mine = undo.splice(0, undo.length);
  if (!mine.length) return;
  const steps = [];
  for (const e of [...mine].reverse()) {
    const sec = sectionByKey(e.key);
    if (!sec) continue;
    const toggle = e.key === 'project-section' ? headerToggleOf(sec) : toggleOf(sec);
    if (!toggle) continue;
    const openNow = toggle.getAttribute('aria-expanded') !== 'false';
    const name = e.key === 'project-section' ? '“项目”大分区'
      : e.key === 'conversation-section' ? '“任务”分区'
        : `“${sec.getAttribute('data-project-name') || e.key}”`;
    if (!e.wasOpen) {
      // 我们展开的：折回去（里面的会话行跟着列表一起从页面里消失）。点完等它真的
      // 折上再记记录——界面是异步重画的，不等的话记录写完了侧栏还是展开的样子
      if (openNow) {
        toggle.click();
        for (let i = 0; i < 20 && rowsShownOf(sec) > 0; i += 1) await sleep(100);
        steps.push(`把${name}折回去了`);
      }
      continue;
    }
    // 原来就开着、我们点过“显示更多”：折起再展开把行数回到 5，再补点到原来的行数
    const rowsNow = rowsShownOf(sec);
    if (!openNow || e.ourClicks === 0 || rowsNow <= e.rowsBefore || rowsNow !== e.rowsAfter) continue;
    toggle.click();
    for (let i = 0; i < 20 && rowsShownOf(sec) > 0; i += 1) await sleep(100);
    toggle.click();
    for (let i = 0; i < 20 && rowsShownOf(sec) === 0; i += 1) await sleep(100);
    let back = rowsShownOf(sec);
    while (back < e.rowsBefore) {
      const more = showMoreBtnOf(sec);
      if (!more) break;
      more.click();
      for (let i = 0; i < 5 && rowsShownOf(sec) === back; i += 1) await sleep(100);
      const grown = rowsShownOf(sec);
      if (grown === back) break;
      back = grown;
    }
    steps.push(`把${name}的会话行缩回 ${e.rowsBefore} 行`);
  }
  if (steps.length) {
    logEntry({ sessionId, kind: 'inpage-probe', path: 'in-page', result: `侧栏: 恢复原样（${steps.join('、')}）` });
  }
}

// 让侧栏里显示出这个会话的行，好点它。行不在页面里的情况（看过应用包里任务列表的实现，
// 也对照过真实页面）：最外层“项目”大分区折着（里面的项目分区都不在页面里）、项目折着
//（一个行都不显示）、会话排在项目的前 5 个之外（点“显示更多”才多显示 5 个）。列表不按
// 可视区域裁行，行在页面里就能点，不用滚动侧栏。所以只做这几件事，而且只动这个会话
// 所属的那一条线：最外层“项目”大分区 → 它的项目分区 → 它自己的“显示更多”，别的项目
// 不碰。动过的侧栏记进这一次的清单（undo），这一次结束后由 restoreSidebar 收回原样。
// kind：侧栏有变动时写的那条记录算哪一类。切回原来打开的会话、手动跳转也走这里，
// 那些不是失败，记成 inpage-probe
async function revealTaskRow(sessionId, f, kind = 'failure', undo = []) {
  if (taskRowRendered(sessionId)) return true;
  const steps = [];
  let sec = ownerSectionOf(f);
  // 最外层“项目”大分区整个折着时，里面的项目分区都不不在页面里：先展开它——只放项目
  // 标题行出来，不会展开任何项目里的会话
  if (!sec && f && f.projectId) {
    const outer = document.querySelector('section[data-testid="project-section"]');
    const outerToggle = outer && headerToggleOf(outer);
    if (outerToggle && outerToggle.getAttribute('aria-expanded') === 'false') {
      noteReveal(undo, 'project-section', { wasOpen: false });
      outerToggle.click();
      steps.push('展开了“项目”大分区');
      for (let i = 0; i < 20 && !(sec = ownerSectionOf(f)); i += 1) await sleep(100);
    }
  }
  if (!sec) return false;
  const key = f.projectId ? String(f.projectId) : 'conversation-section';
  const toggle = toggleOf(sec);
  if (toggle && toggle.getAttribute('aria-expanded') === 'false') {
    noteReveal(undo, key, { wasOpen: false });
    toggle.click();
    steps.push(f.projectId ? '展开了它所在的项目' : '展开了“任务”分区');
    for (let i = 0; i < 20 && !taskRowRendered(sessionId); i += 1) await sleep(100);
    // 展开后界面重画过，分区节点重新找
    sec = ownerSectionOf(f);
    if (!sec) return taskRowRendered(sessionId);
  }
  let clicks = 0;
  while (!taskRowRendered(sessionId) && clicks < SHOW_MORE_MAX_CLICKS) {
    const more = showMoreBtnOf(sec);
    if (!more) break; // 这个分区的会话都显示出来了，还是没有它
    const entry = noteReveal(undo, key, { wasOpen: true, rowsBefore: rowsShownOf(sec) });
    more.click();
    entry.ourClicks += 1;
    clicks += 1;
    for (let i = 0; i < 5 && !taskRowRendered(sessionId); i += 1) await sleep(100);
  }
  if (clicks) steps.push(`点了 ${clicks} 次“显示更多”`);
  const entry = undo.find((x) => x.key === key);
  if (entry) entry.rowsAfter = rowsShownOf(sec);
  const ok = taskRowRendered(sessionId);
  // 侧栏的样子变了（多展开一个分区、多显示几个会话），记一条，之后想知道侧栏为什么变了有据可查
  if (steps.length) {
    logEntry({ sessionId, kind, path: 'in-page', result: `侧栏: ${steps.join('、')}${ok ? '' : '，还是没有这个会话的行'}` });
  }
  return ok;
}

// 切到目标会话，等界面真的切过去：固定等一段不够稳（机器慢时切会话要一秒以上，等不够就
// 当成“没切过去”），每 200 毫秒看一次，最多等 3 秒。返回当前打开的是不是目标会话——
// 不知道它属于哪个分区、让它显示出来之后还是没有它的行、或者等满了 3 秒还没切过去，
// 都返回 false。owner 带归属（失败清单里的那一条）就用它；不带（卡片条目没查过、或本来
// 就没有）现问宿主；kind 传给 revealTaskRow：侧栏有变动时写的那条记录算哪一类；
// undo 是这一次切换的侧栏改动清单（见“侧栏改动记录与恢复”）
async function switchAndWait(sessionId, owner, kind, undo = []) {
  const info = owner && (owner.projectId || owner.indexed === true) ? owner : await ownerInfoOf(sessionId);
  if (!(await revealTaskRow(sessionId, info, kind, undo))) return false;
  if (!switchToTask(sessionId)) return false;
  for (let i = 0; i < 15 && activeSessionId() !== sessionId; i += 1) await sleep(200);
  return activeSessionId() === sessionId;
}

// 侧栏里这个会话的显示名（倒计时卡的标题“会话“某某”等待自动继续”用）。
// 侧栏行里是“标题 + 相对时间”两个同级节点（实测“创作较长的小说”+“35分”），
// 取 row.textContent 会把时间粘在名字后面，卡片上就变成“创作较长的小说刚刚”。
// 这里先取行的标题节点：行内第一个 flex-1 的容器只装标题，时间在同级 span 里。
// 拿不到节点就退回整行文本，并去掉结尾的时间片段
const REL_TIME_RE = /\d+\s*(?:刚刚|秒前|分钟前|分|小时|天|周|月|年|s ago|sec ago|min ago|h ago|d ago|días?|Std\.?|分前|시간 전)$/;
function sessionNameOf(sessionId) {
  const row = document.querySelector(`[data-testid="task-item-${sessionId}"]`);
  if (!row) return '';
  const titleEl = row.querySelector('.min-w-0.flex-1, .flex-1');
  const el = titleEl || row;
  let text = (el.textContent || '').trim();
  if (!titleEl) text = text.replace(REL_TIME_RE, '').trim();
  return text.slice(0, 40);
}

// 用户最近一次按键的时刻。自动切会话之前先看它：正在输入时不切——切过去的一两秒里按键会
// 落进另一个会话的输入框，既打断输入，也会让那边的“继续”因为输入框里有内容而发不出去。
// 停止按键满 3 秒才算输入完一段


// —— 调试：模拟会话失败 ——
// 开发调试模式（devActive）下在输入框旁放一个按钮，点一下往会话收尾处插一条假的
// 失败横幅（可重试的瞬时失败），模拟“回合异常失败”，用来当场看到自动继续的检测
// 和横幅显示出来的过程。只在调试模式可见，普通用户不受影响。横幅故意不带 data-zcodepro-ac，
// 让下一轮 tick 当成新失败处理；文本避开“已取消”和永久性错误关键词，好走继续分支。
let simFailDev = null; // devActive 只问一次（配置不常变）

async function isDevActive() {
  if (simFailDev !== null) return simFailDev;
  const res = await rpc('/config').catch(() => null);
  simFailDev = Boolean(res && res.ok && res.config && (res.config.devActive === true || res.config.devMode === true));
  return simFailDev;
}

function simulateFailure() {
  // 真正模拟“模型返回失败”：让转发器掐掉在飞的请求（正在跑的回合当场失败）、
  // 下一次请求回一个 API 错误。ZCode 收到错误就走真实的回合失败（turn.failed），
  // 自动继续接上——不是用户停止 + 假横幅那种伪造。
  rpc('/ac-simfail', { method: 'POST', body: {} }).catch(() => { /* 调试失败不影响 */ });
}

async function ensureSimFailButton() {
  if (!(await isDevActive())) return;
  // 调试 tab 里的开关关掉时不显示（只影响这个调试按钮，不影响自动继续本身）
  const cfg = await getConfig().catch(() => null);
  if (cfg && cfg.showSimFailButton === false) {
    const cur = document.querySelector('[data-testid="zcp-simfail"]');
    if (cur) cur.remove();
    return;
  }
  if (document.querySelector('[data-testid="zcp-simfail"]')) return;
  const send = document.querySelector(SEND_SEL);
  if (!send || !send.parentElement) return;
  const btn = document.createElement('button');
  btn.setAttribute('data-testid', 'zcp-simfail');
  btn.type = 'button';
  btn.textContent = String(t().acSimFail ?? '模拟失败');
  btn.className = 'inline-flex items-center rounded-md border border-dashed border-border px-2 py-1 text-ui-sm text-foreground-subtle hover:bg-hover';
  btn.addEventListener('click', simulateFailure);
  send.parentElement.insertBefore(btn, send);
}

let lastKeyAt = 0;
document.addEventListener('keydown', () => { lastKeyAt = Date.now(); }, true);
const TYPING_QUIET_MS = 3000;

// 任务的人类可读名字：侧栏行里的标题元素；行没渲染时退回会话号。
// 不能直接取整行的 textContent：它把行内各段文字直接拼起来，没有换行，而行里
// 标题可能出现两处（2026-12-06 实测：截图上的名字是完整标题后面又跟了标题前
// 6 个字，正好是“首 30 字”从第二份标题里截出来的）。先取带 truncate 的标题元素，
// 取不到再退回可见文本的首行
// preferTitle：调用方从宿主拿到的会话标题（会话库里的 title）。侧栏是虚拟列表，界面外的
// 会话行没渲染，DOM 里找不到；此时用会话库的标题，比 sess_xxx 好认
function taskTitle(sessionId, preferTitle) {
  if (preferTitle) return String(preferTitle).length > 40 ? String(preferTitle).slice(0, 40) + '…' : String(preferTitle);
  const row = document.querySelector(`[data-testid="task-item-${sessionId}"]`);
  if (!row) return String(sessionId);
  const tEl = row.querySelector('[class*="truncate"]');
  const text = ((tEl ? tEl.textContent : (row.innerText || '').split('\n')[0]) || '').trim();
  if (!text) return String(sessionId);
  // 卡片上放得下的长度；截短时加省略号，让人看出是缩短而不是名字本身长这样
  return text.length > 30 ? text.slice(0, 30) + '…' : text;
}

function dequeueStuck(task) {
  const i = stuckQueue.indexOf(task);
  if (i >= 0) stuckQueue.splice(i, 1);
}

// 失败卡片（没发成、发了没跑起来、没能切过去、到上限）上的“继续”：切到那个会话，再在它的
// 输入框里发。输入框里有草稿时和自动继续一样：整包摘走、发“继续”、发完原样放回；草稿里有
// 摘得走、放不回的内容时不替他发。以前只要有一点草稿就不发。
// 成功返回空串；没发成返回要在卡片上显示的原因
async function continueInPageFromCard(task, text) {
  // 没发成的几种结果都记一条自动继续记录：卡片上的按钮点下去之后，界面上只换了一行说明，
  // 或者卡片直接关掉，留不下别的线索；之后想知道“点了继续为什么没动”只能靠记录
  //（卡死看门狗那条路没发成时也记）
  const note = (result) => logEntry({ sessionId: task.sessionId, kind: 'failure', path: 'in-page', result });
  // 和无响应卡片一样先拿到“只许一路在发”的标记（见 holdInflight）。以前这里不拿：2 秒一轮的
  // 横幅扫描、正显示着的倒计时卡都能和它同时动手，两边一起往输入框里写
  if (!(await holdInflight())) {
    note('card: 点了卡片上的“继续”，另一路自动继续还没结束，这次没有发送');
    return t().acCardBusy;
  }
  // 这一轮为了切到这个会话动过的侧栏改动记在这里，结束时由这一轮自己收回（见 restoreSidebar）
  const undo = [];
  try {
  // 行还没显示出来的（项目折着、排在“显示更多”后面）先让它显示出来；连它属于哪个分区都
  // 查不到、或者显示出来之后还是切不过去，才算切不过去
  if (!(await switchAndWait(task.sessionId, task, 'inpage-probe', undo))) {
    note('card: 点了卡片上的“继续”，3 秒内没有切到这个会话，没有发送');
    return t().acInPageSwitchFailed;
  }
  // 带失败时间的卡片：切过去之后横幅那条路可能已经把这次失败后继续出去了，不再发第二遍；
  // 发成功后记下这次失败已发，横幅和卡死两条路也不会再发一遍。
  // “已经发过”要看卡片弹出之后有没有发过：没发成、发了没跑起来的卡片，宿主记的正好就是
  // “这次失败发过一次”（那次就是没成的那次），卡片弹出之后并没有新的发送。以前只看失败时间
  // 对不对得上，这两种卡片上的“继续”点下去什么都不发生，卡片还照样关掉
  const failedAt = typeof task.failedAt === 'string' ? task.failedAt : '';
  if (failedAt) {
    const st = await fetchState();
    const rec = (st && st.sessions[task.sessionId]) || null;
    // 卡片上记了弹出时间的（没发成、发了没跑起来、没能切过去的那几种）：弹出之后发过才算。
    // 没记弹出时间的条目（到上限的那种卡片）和以前一样，只看失败时间
    const shownAt = Number(task.shownAt) || 0;
    if (rec && rec.sentFor === failedAt && (!shownAt || Number(rec.lastAt) > shownAt)) {
      // 限制和卡片由发出的一方撤掉，这里只需按成功处理
      rejectedSessions.delete(task.sessionId);
      inPageAway.delete(task.sessionId);
      return '';
    }
  }
  // 输入框里有摘得走、放不回的内容（引用了对话内容这类）：不替他发，也不动草稿
  const draft = readComposerDraft();
  const hasDraft = draftHasContent(draft, text);
  if (hasDraft && draftUnsupported(draft)) {
    note('card: 点了卡片上的“继续”，输入框里有摘得走、放不回的内容，没有替他发送');
    return t().acInPageDraft;
  }
  const r = await sendInPage(task.sessionId, text, { replaceDraft: hasDraft });
  if (r.ok) {
    if (failedAt) {
      await rpc('/ac-state', {
        method: 'POST',
        body: { op: 'record-send', sessionId: task.sessionId, kind: 'failure', failedAt },
      }).catch(() => { /* 计数失败不撤销已发出的继续 */ });
    }
    // 能在窗口里发了，“不再自动重发”的限制撤掉（卡片由调用方撤）
    rejectedSessions.delete(task.sessionId);
    inPageAway.delete(task.sessionId);
    logEntry({ sessionId: task.sessionId, kind: 'failure', path: 'in-page', result: 'sent (卡片按钮)' });
    return '';
  }
  if (r.reason === 'turn-running') {
    note('skip: 点了卡片上的“继续”，这个会话已经有回合在跑，没有再发');
    return ''; // 这个会话已经有回合在跑，不用再发
  }
  if (r.reason === 'not-active') {
    note('card: 点了卡片上的“继续”，发送之前切到了别的会话，没有发送');
    return t().acInPageSwitchFailed;
  }
  // 草稿没能整包摘走，或者摘的那一两秒里用户又改了输入框里的字：没有替他发送
  if (r.reason === 'draft' || r.reason === 'draft-unsupported' || r.reason === 'takeout-failed') {
    note('card: 点了卡片上的“继续”，输入框里有没发出去的内容，没有替他发送');
    return t().acInPageDraft;
  }
  note(`error: 点了卡片上的“继续”，窗口内发送没成功（${r.reason}）`);
  return t().acInPageSendFailed;
  } finally {
    inflight = false;
    rescueUntil = 0;
    // 跳过去用到的侧栏（展开分区、点“显示更多”）事后折回原样（2026-12-13 用户定的）
    await restoreSidebar(task.sessionId, undo);
  }
}

// 会话不在窗口里时自动切过去发“继续”，发完按设置切回原来打开的会话（卡死看门狗那条路用）。
// 返回 'busy'（另一次窗口内发送正在进行：这一轮什么都没做）/ 'typing'（用户在倒计时卡上关了
// 自动继续：这一轮没切）/ 'done'（切过去发了，或者用户点了取消，或者没发成：该记的、该弹的
// 卡片都处理完了）/ 'card'（没能切过去，调用方弹卡片）
// 从倒计时卡弹出来起就拿着“只许一路在发”的标记（inflight），发完或者卡片关掉才放开。以前
// 倒计时这十几秒里不拿着：横幅那条路和卡死看门狗的另一条路都能同时再弹一张卡，新卡一出，
// 旧卡被删掉、等着旧卡的那次调用永远等不到结果
async function continueInPageBySwitch(f, opts) {
  if (inflight) return 'busy';
  inflight = true;
  try {
    return await continueInPageBySwitchNow(f, opts);
  } finally {
    inflight = false;
  }
}

// 把正在显示的倒计时卡按“被顶掉”收场：卡片从页面上拿掉，等它的那一方立刻拿到结果
function dismissCountdown() {
  const old = document.getElementById('zcp-switch-countdown');
  if (!old) return;
  const settleOld = countdownSettlers.get(old);
  countdownSettlers.delete(old);
  old.remove();
  if (settleOld) settleOld('interrupted');
}

async function continueInPageBySwitchNow(f, { text, failures, cfg, key, busy = false }) {
  const sid = f.sessionId;
  // 发完切不切回原来打开的会话：没弹卡（用户空闲）按设置；弹了卡按用户当次在卡上勾没勾
  //“发完切回”。以前勾选框只对“点按钮”那一下管用：设置里关了“继续后切回”时，用户在卡上
  // 勾上也不切回；设置开着时取消勾选、等倒计时自己走完，照样被切回去
  let switchBack = cfg.inPageSwitchBack !== false;
  // 暂停由调用方（stuckTick）先拦下，走到这里说明没暂停
  // 用户正用着界面（打字 / 有草稿 / 有回合在跑）：切过去会打断他，先弹倒计时卡等他决定
  const why = interruptReason(cfg, sid);
  if (why) {
    const action = await showSwitchCountdown({
      // 名字优先用宿主给的会话库标题（f.title，和右下角卡片同一个来源），侧栏行里是
      // “标题 + 相对时间”粘在一起的一串，拿它当名字会多出“刚刚”“35分”这样的尾巴
      name: String(f.title || '').trim() || sessionNameOf(sid) || sid.slice(0, 12),
      seconds: Number(cfg.switchCountdownSec) > 0 ? Number(cfg.switchCountdownSec) : 15,
      reason: why,
      switchBack: cfg.inPageSwitchBack !== false,
    });
    if (action === 'interrupted') {
      // 这张卡被新弹出的卡顶掉了，或者被界面重画时带走了：什么都没做，也不记处理时刻
      return 'busy';
    }
    if (action === 'off') {
      // 卡上的“关闭自动继续”：直接关掉总开关（和设置页的启用是同一个），下次失败不再自动发
      const cur = await getConfig();
      await rpc('/auto-continue', { method: 'POST', body: { config: { ...cur, enabled: false } } })
        .catch(() => { /* 写不进也当场不切，本次到此为止 */ });
      cachedAt = 0; // 配置变了，别再用缓存里的旧值
      logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: 'skip: 用户关闭了自动继续' });
      return 'typing';
    }
    if (action === 'cancel') {
      // 这次失败按处理过算：重发窗口内不再为它切换。以前这里不记处理时刻，60 秒后下一轮扫描
      // 倒计时卡又弹出来
      failedShownAt.set(key, Date.now());
      logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: 'skip: 用户取消了这次切换' });
      return 'done';
    }
    // 'switch'：发完切回（用户留着勾，或者自己勾上了）；'switch-stay'：发完停在那个会话里，不拉回原来的。
    // 两种都是接着往下切
    switchBack = action === 'switch';
  }
  const prev = activeSessionId();
  // 切走时停在新建任务草稿视图的：没有会话 id 可记，单独记下来，发完照样切回去
  // 切走时停在新建任务草稿视图的：没有会话 id 可记，单独记下草稿视图的键
  // （带上工作区路径），切回来时按它定位回同一个项目的新建会话
  const prevDraftKey = !prev ? currentDraftKey() : '';
  const wasDraft = Boolean(prevDraftKey);
  let switched = false;
  let s = 'soft';
  let reason = '';
  const undo = []; // 这一轮动过的侧栏改动（展开分区、点“显示更多”）
  {
    // 这一轮动过的侧栏自己记、自己收（卡片上手动跳转留下的改动不归这轮管）
    switched = await switchAndWait(sid, f, undefined, undo);
    if (switched) {
      // 这个会话自己的草稿（切过来之后输入框里是它的）：整包摘走 → 发“继续” → 原样放回，不丢
      // 用户在这个会话里写的东西。它发完就切回去了，用户看不到也不受影响，所以不用再弹卡
      const r = await sendInPage(sid, text, { replaceDraft: true });
      reason = r.reason || '';
      s = await settleInPage(r, {
        sessionId: sid,
        failedAt: f.failedAt,
        kind: 'banner',
        // 弹卡片时写上失败原因（日志里记的那句），和横幅那条路的卡片一个样子
        bannerText: String(f.message || ''),
        note: `安静 ${Math.round((f.quietSec ?? 0) / 60)} 分, `
          + (busy ? '繁忙不计次数' : `第 ${failures + 1} 次`) + '，自动切到会话窗口发送',
        counted: !busy,
      });
    }
  }
  // 这次失败按处理过算：重发窗口（默认 5 分钟）内不再为它切换。有回合在跑、输入框里有草稿、
  // 没发成，都算处理过——否则每 60 秒切一次、什么都没发成。只有“另一次窗口内发送正在进行”
  // 除外，那是碰巧撞上了
  failedShownAt.set(key, Date.now());
  if (s === 'soft' && reason === 'busy') failedShownAt.delete(key);
  if (!switched) {
    logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: 'card: 点了侧栏行，3 秒内没有切到这个会话' });
  } else if (reason === 'draft') {
    // 摘走那个会话的草稿时，用户正好改了输入框里的字（或者点发送之前字不是刚写的那句）：
    // 这次不发，摘走的已经放回。不弹卡——用户不在看这个会话，弹在右下角的卡也看不到
    logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: 'skip: 输入框里有刚改过的草稿，这次不发' });
  } else if (reason === 'draft-unsupported' || reason === 'takeout-failed') {
    // 这两种没发成的情况只有横幅那条路（当前打开的会话）会记，切换这条路一条记录都没有：
    // 之后想知道“为什么没发”只能靠猜。和横幅那条路一样各记一条
    logEntry({
      sessionId: sid,
      kind: 'failure',
      path: 'in-page',
      result: reason === 'draft-unsupported'
        ? 'skip: 输入框里有摘得走、放不回的内容（引用了对话内容等），没有发送，草稿没动'
        : 'skip: 输入框里的图片、批注没能整包摘走，这次没有发送，按冷却窗口下次再处理',
    });
  }
  // 发完切回原来打开的会话：要切回（见上）、刚才真的切过去了、用户这会儿还停在目标会话上
  // （他已经自己点到别处时不拉回来）。发成功时先等界面接住这次发送（回合开始后停止按钮
  // 出现），最多等 2 秒
  if (switched && switchBack && (prev || wasDraft) && prev !== sid) {
    if (s === 'sent') {
      for (let i = 0; i < 10 && !document.querySelector(STOP_SEL); i += 1) await sleep(200);
    }
    if (activeSessionId() === sid) {
      // 原来停在新建任务草稿视图的：按草稿视图的键（带工作区路径）切回去，走
      // session-switch 里同一套项目定位逻辑。不能直接点页面上第一个“新建任务”按钮：
      // 那是侧栏里第一个项目，可能是别的项目（实测点成了“日报周报”的草稿）
      // 原来那个会话的行排在“显示更多”后面、或者它所在的项目折着时，先只展开它所属的那一个分区
      //（和切过去时同一个办法）；它属于哪个分区现问宿主
      const backOk = wasDraft ? await switchTo(prevDraftKey) : await switchAndWait(prev, null, 'inpage-probe', undo);
      if (!backOk) {
        logEntry({ sessionId: wasDraft ? '(新建会话)' : prev, kind: 'failure', path: 'in-page', result: 'switch-back: 发完没能切回原来的视图' });
      }
    }
  }
  // 发完（或没发成）把这轮为它动过的侧栏收回原样：展开的折回去、多显示的行数缩回去
  await restoreSidebar(sid, undo);
  return switched ? 'done' : 'card';
}

// 队列条目按会话合并；任务数据变了就更新，全部任务都已终结（或会话恢复活跃）
// 的条目直接丢弃。返回是否丢掉了正在显示的那一条。
function pruneStuckQueue(scan, threshold) {
  const alive = new Map(); // sessionId -> 仍满足阈值的任务
  for (const t of (Array.isArray(scan?.tasks) ? scan.tasks : [])) {
    if (t.ageSec < threshold || (t.silenceSec ?? 0) < threshold) continue;
    const arr = alive.get(t.sessionId) || [];
    arr.push(t);
    alive.set(t.sessionId, arr);
  }
  const failedAlive = new Set((Array.isArray(scan?.failed) ? scan.failed : []).map((f) => `${f.sessionId}:${f.failedAt}`));
  const completed = Array.isArray(scan?.completed) ? scan.completed : [];
  let removedCurrent = false;
  for (let i = stuckQueue.length - 1; i >= 0; i -= 1) {
    const q = stuckQueue[i];
    let keep = false;
    if (q.sticky) {
      // 宿主拒绝继续 / 继续没跑起来的卡片：不跟失败条目走。会话在卡片弹出之后
      // 跑完过新回合（用户手动续上了、换了供应商）才撤
      const done = completed.find((c) => c && c.sessionId === q.sessionId);
      keep = !(done && Date.parse(done.completedAt) > (q.shownAt || 0));
    } else if (q.failedMsg) {
      keep = failedAlive.has(`${q.sessionId}:${q.failedAt}`);
    } else {
      const remain = (alive.get(q.sessionId) || []).filter((t) => q.taskIds.includes(t.taskId));
      if (remain.length) {
        q.tasks = remain;
        q.kinds = [...new Set(remain.map((t) => t.kind || 'terminal'))];
        q.ageSec = Math.max(...remain.map((t) => t.ageSec));
        keep = true;
      }
    }
    if (!keep) {
      // 正在显示的是不是这一条，按条目本身认（stuckCardTask）。队列每轮扫描会按悬了多久重排，
      // 它不一定排在第一位；按“排在第一位”认，会把刚排到第一位的过期条目当成当前卡片，
      // 真正过期的当前卡片反而关不掉
      if (stuckCard && stuckCardTask === q) removedCurrent = true;
      stuckQueue.splice(i, 1);
    }
  }
  return removedCurrent;
}

// 关掉当前这张卡，稍后弹下一张。expect 是调用方拿到的那张卡的句柄：按钮的处理要等宿主
// 回话，这段时间里用户可能已经用 × 关掉它、下一张也弹出来了。当前显示的不是它时什么都
// 不做，免得把新弹出的那张关掉
function closeStuckCard(expect) {
  if (expect && stuckCard && stuckCard !== expect) return;
  if (stuckCard) { stuckCard.close(); stuckCard = null; }
  if (!stuckQueue.length) return;
  // 队列是扫描快照：弹下一张前重新拉一次，任务已经结束的卡不再弹出来
  setTimeout(() => {
    void (async () => {
      try {
        const res = await rpc('/ac-stuck');
        const cfg = await getConfig();
        if (res.ok) pruneStuckQueue(res, (cfg.stuckAfterMin || DEFAULTS.stuckAfterMin) * 60);
      } catch { /* 复核失败就按现有队列继续弹 */ }
      showNextStuckCard();
    })();
  }, 500);
}

function kindLabel(kind) {
  const L = t();
  if (kind === 'subagent') return L.acCardKindSubagent;
  if (kind === 'turn') return L.acCardKindTurn;
  return L.acCardKindTerminal;
}

function stuckDesc(task, mins) {
  const L = t();
  // 标题优先用宿主从会话库读出来的那个（task.title）：界面外的会话侧栏没渲染，页面上读不到名字
  const title = taskTitle(task.sessionId, task.title);
  const count = task.tasks ? task.tasks.length : 1;
  const parts = [];
  if (task.kinds.includes('terminal')) {
    parts.push(L.acCardTerminalSilent.replaceAll('{count}', String(count)).replaceAll('{mins}', String(mins)));
  }
  if (task.kinds.includes('subagent')) {
    parts.push(L.acCardSubagentSilent.replaceAll('{count}', String(count)).replaceAll('{mins}', String(mins)));
  }
  if (task.kinds.includes('turn')) {
    parts.push(L.acCardTurnStalled.replaceAll('{mins}', String(mins)));
  }
  return L.acCardStuckDesc.replaceAll('{title}', title).replaceAll('{parts}', parts.join(L.acCardPartSep));
}

// 按模板里的 {占位符} 切段：boldKeys 里的占位符对应的那段标 bold。
// 模板本身来自语言文件，段序跟着模板走，不做额外的文字拼接
function splitOnPlaceholders(template, values, boldKeys) {
  const out = [];
  const re = /\{([A-Za-z0-9_]+)\}/g;
  let last = 0;
  let m;
  while ((m = re.exec(template)) !== null) {
    const before = template.slice(last, m.index);
    if (before) out.push({ text: before, bold: false });
    const key = m[1];
    out.push({ text: String(values[key] ?? ''), bold: boldKeys.includes(key) });
    last = m.index + m[0].length;
  }
  const tail = template.slice(last);
  if (tail) out.push({ text: tail, bold: false });
  return out.filter((p) => p.text !== '');
}

function showNextStuckCard() {
  // 卡片可能被界面整体重建时从 DOM 移走而句柄还在（实测会卡死队列）：句柄失效就当作没卡
  if (stuckCard) {
    if (stuckCard.isOpen || stuckCard.queued) return;
    stuckCard = null;
  }
  if (!stuckQueue.length) return;
  const task = stuckQueue[0];
  stuckCardTask = task;
  const L = t();
  const mins = Math.round(task.ageSec / 60);
  const kinds = task.kinds && task.kinds.length ? task.kinds : ['terminal'];
  const more = stuckQueue.length > 1;
  const title = (task.failedMsg
    ? L.acCardFailedTitle
    : kinds.map((k) => kindLabel(k)).join(L.acCardKindSep))
    + (more ? L.acCardMore.replaceAll('{n}', String(stuckQueue.length - 1)) : '');
  // 失败卡把任务名和错误原文加粗：卡上一段话里最该先看到的就是这两样。
  // 错误原文不截断——那串 [1308][...] 截在半路既看不出是什么错、也没有省略号，用户读不出信息。
  // 卡片宽度固定，长串由 overflow-wrap:anywhere 折行，下面按钮跟着往下推
  const msgText = String(task.failedMsg);
  const rich = task.failedMsg
    ? splitOnPlaceholders(L.acCardFailedDesc, {
      title: taskTitle(task.sessionId, task.title),
      mins: String(mins),
      msg: msgText,
    }, ['title', 'msg'])
    : null;
  // 到上限的卡片补一句说明（“继续”会顺带清零恢复自动继续）：不写的话用户不知道自动
  // 继续已经停了、“继续”和平时有什么不一样（2026-12-13 用户指出“重新开始”看不懂）。
  // 次数由看门狗入队时记下（cappedCount），说明单独占一行：和上面模型报的英文原文
  // 挤在一起时分不清哪句是失败原因、哪句是自动继续的说明
  const cappedText = task.capped
    ? L.acCardCapped.replaceAll('{n}', String(task.cappedCount ?? ''))
    : '';
  if (cappedText && rich) rich.push({ text: '\n' + cappedText });
  const desc = task.failedMsg
    ? rich.map((p) => p.text).join('')
    : stuckDesc(task, mins) + (cappedText ? '\n' + cappedText : '');
  // 右下角被别的卡片占着时由 showCornerCard 排队，前面的关掉后自动弹出。
  // 说明文字按调用时的任务状态生成，和显示中的卡片一样不随后续扫描更新
  stuckCard = showCornerCard({
    key: 'stuck',
    // 右上角画 ×：和“知道了”一样把条目移出队列，稍后弹下一张（见下面的 onClose）
    closable: true,
    kind: 'plain', // 标题前不画图标
    title,
    desc,
    // 失败卡把任务名和错误原文加粗；其余卡片只有纯文本说明
    ...(rich ? { descRich: rich } : {}),
    // 右上角的 × 和“知道了”一样要出队：只是关掉卡片的话，下一轮扫描会把同一条
    // 失败重新入队再弹一次。失败卡还记下“这条报过了”：宿主的失败清单要等会话跑完
    // 新回合才消失，不记的话重载页面、重启 ZCode 后又会弹一张一样的
    onClose: (self) => {
        // 右上角 × 关的：用户见过并关掉了，永久性错误和到上限的卡片记下“这条报过了”。
        // 被“继续”按钮或自动清理带走的（任务已经出队）、换了内容后重画卡片时关掉的（redrawing），
        // 都不算用户确认过，不记、也不出队
        const dismissed = !task.redrawing && stuckQueue.includes(task);
        if (dismissed) dequeueStuck(task);
      // 永久性错误和到上限这两种卡片，放着也不会自己好（额度没恢复；连续几次都没续上），
      // 宿主的失败清单又要等会话跑完新回合才消失（用量上限那种要等好几个小时），不记的话
      // 重载页面、重启 ZCode 后又弹一张一样的。没发成、发了没跑起来那两种不记：
      // 原因可能是一时的，重开之后还该再弹一次
      if (dismissed && (task.permanent || task.capped) && task.failedAt) markAcked(task.sessionId, task.failedAt);
      // × 关的卡片没有人接着弹下一张（按钮里关卡片走的是 closeStuckCard，它会安排）：
      // 这里补上，等这次关闭处理完再调，和“知道了”一样 500 毫秒后弹出下一张
      if (dismissed) setTimeout(() => closeStuckCard(self), 0);
    },
    actions: [
      // 卡片留着：看完任务再决定“继续”还是“知道了”。会话的行不在侧栏里时（项目折着、
      // 排在“显示更多”后面）先只展开它所属的那一个分区把它显示出来，再点它的行
      {
        label: L.acCardJump,
        onClick: (card) => {
          void (async () => {
            // 这一次跳转动过的侧栏改动记在自己的清单里，跳完就收回（和别的切换互不相干）
            const undo = [];
            const ok = await switchAndWait(task.sessionId, task, 'inpage-probe', undo);
            // 跳过去用到的侧栏事后折回原样（2026-12-13 用户定的）
            await restoreSidebar(task.sessionId, undo);
            if (!ok) card.setDesc(t().acInPageSwitchFailed);
          })();
        },
      },
      // permanent 的条目不给“继续”：点了它照样会起一个回合，额度没恢复前必然再失败一次
      ...(task.permanent ? [] : [{
        label: L.acCardContinue,
        primary: true,
        onClick: (card, btn) => {
          btn.disabled = true;
          if (task.failedMsg) {
            void (async () => {
              const cfg = await getConfig();
              // 所有失败会话都一样：切到那个会话，在它的输入框里发“继续”。现在只有这一种
              // 继续方式（旧的无头进程发送已移除；早先这里对普通失败只是记一笔就关卡片，
              // 实际什么都没发，2026-12-13 对齐成切换继续）
              const why = await continueInPageFromCard(task, continueTextFor(cfg.continueText));
              if (why) { btn.disabled = false; card.setDesc(why); return; }
              // 到过上限的：“继续”发出去了，顺带把失败次数清零、恢复自动继续（原来单独一颗
              // “重新开始”按钮做这事，用户不知道是干什么用的，2026-12-13 并了进来）。
              // 发出去之后才清零：以前先清零再发，没发成（切不过去、输入框写不进去）的话次数已经
              // 清了、自动继续已经放开，卡上却还写着“到上限”。清零之后再记一次这次发送（不加
              // 次数）：宿主靠它认得“这次失败已经发过”，不记的话清零后的下一轮扫描会把同一次
              // 失败当成新的再发一遍
              if (task.capped) {
                await rpc('/ac-state', { method: 'POST', body: { op: 'reset', sessionId: task.sessionId } })
                  .catch(() => { /* 清零失败也照样算这次点过了 */ });
                await rpc('/ac-state', { method: 'POST', body: { op: 'record-send', sessionId: task.sessionId, kind: 'failure', failedAt: task.failedAt || '', noCount: true } })
                  .catch(() => { /* 记不上也不影响 */ });
                failedShownAt.delete(`${task.sessionId}:${task.failedAt || ''}`);
                logEntry({ sessionId: task.sessionId, kind: 'failure', path: 'in-page', result: '用户点了“继续”（到过上限）：继续已发出，失败次数清零，恢复自动继续' });
              }
              dequeueStuck(task); closeStuckCard(card);
            })();
            return;
          }
          void (async () => {
            let r;
            try {
              const cfg = await getConfig();
              r = await rescueStuck(task, continueTextFor(cfg.continueText));
            } catch (e) {
              logEntry({ sessionId: task.sessionId, kind: 'stall', path: 'in-page', result: `error: 点了卡片上的“继续”，处理时出异常，没有发送（${errText(e)}）` });
              r = { ok: false, reason: t().acInPageSendFailed };
            }
            if (r.ok) {
              dequeueStuck(task);
              closeStuckCard(card);
            } else {
              btn.disabled = false;
              // 没续上的原因原样显示在卡片上（切不过去、点了停止回合没停、输入框里有草稿…）
              card.setDesc(r.reason);
            }
          })();
        },
      }]),

      {
        label: L.acCardDismiss,
        onClick: () => {
          // 用户明确点了“知道了”：永久性错误和到上限的这张记下“这条报过了”，重载、重启后不再弹。
          // 没发成、发了没跑起来那两种不记：原因可能是一时的，重开之后还该再弹一次
          if ((task.permanent || task.capped) && task.failedAt) markAcked(task.sessionId, task.failedAt);
          dequeueStuck(task);
          closeStuckCard();
        },
      },
    ],
  });
}

async function stuckTick() {
  // 先看开关：关着就不用向宿主要扫描结果（宿主那边要读运行日志、查会话库）
  const cfg = await getConfig();
  if (cfg.enabled === false) return;
  const res = await rpc('/ac-stuck');
  if (!res.ok || !Array.isArray(res.tasks)) return;
  // 启动时没读到“点过知道了”的清单（宿主刚起来、请求失败）：这轮先不判失败会话，
  // 下一轮再读。不补这道的话，第一次扫描会给已经确认过的失败再弹一张卡
  if (!ackedLoaded) {
    await loadAckedFailures().catch(() => {});
    if (!ackedLoaded) return;
  }
  // 回合正常完成的会话：连续失败次数归零（会话好了就翻篇）；
  // 之前被宿主拒绝过继续的也解除（会话能跑完回合说明情况变了）
  if (Array.isArray(res.completed)) {
    for (const c of res.completed) {
      if (!c || typeof c.sessionId !== 'string') continue;
      rejectedSessions.delete(c.sessionId);
      inPageAway.delete(c.sessionId);
      if (lastReset.get(c.sessionId) === c.completedAt) continue;
      lastReset.set(c.sessionId, c.completedAt);
      void rpc('/ac-state', { method: 'POST', body: { op: 'reset', sessionId: c.sessionId } }).catch(() => {});
    }
  }
  const threshold = (cfg.stuckAfterMin || DEFAULTS.stuckAfterMin) * 60;
  for (const task of res.tasks) {
    // 归档、删除过的会话不在侧栏里，提醒了也没法处理：不弹卡
    if (task.archived === true || task.deleted === true) continue;
    // 任务悬空够久、且会话也确实没动静才算无响应（会话在动 = 已救活/在跑，过滤诈尸）
    if (task.ageSec < threshold || (task.silenceSec ?? 0) < threshold || stuckShown.has(task.taskId)) continue;
    stuckShown.add(task.taskId);
    const kind = task.kind || 'terminal';
    // 同一会话的任务合并进一张卡：一个会话只需要用户做一个决定
    let entry = stuckQueue.find((q) => !q.failedMsg && q.sessionId === task.sessionId);
    if (!entry) {
      // 带上宿主查到的会话标题和归属：卡片上的“跳转任务”“继续”要用。界面外的会话侧栏没渲染，
      // 页面上读不到名字，也查不到它属于哪个分区；以前入队时没带，卡片上只剩 sess_xxx 一串
      entry = { sessionId: task.sessionId, taskIds: [], tasks: [], kinds: [], ageSec: 0, title: task.title, projectId: task.projectId, indexed: task.indexed };
      stuckQueue.push(entry);
    }
    entry.taskIds.push(task.taskId);
    entry.tasks.push(task);
    if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
    entry.ageSec = Math.max(entry.ageSec, task.ageSec);
  }
  // 失败会话：安静时间够久就按节奏档继续——不在窗口里的切过去发、发完切回（手机端、
  // 后台等视图外会话同样适用），正忙着先弹倒计时卡让用户决定。子代理会话由父会话自己善后。
  // 计数交给宿主的状态文件（按会话的连续失败次数），同一次失败只发一次；
  // 到上限、或永久性错误时改为弹卡交还用户。
  const { startSec } = rhythmOf(cfg);
  const failedList = Array.isArray(res.failed) ? res.failed : [];
  pruneSkipNoted(failedList);
  for (const f of failedList) {
    // key 带上处理时刻：同一次失败（failedAt 不变）在重发窗口过去后要能再处理一次，
    // 否则继续发出但进程没跑起来的会话在本页生命周期里再也不会重试
    const baseKey = `${f.sessionId}:${f.failedAt}`;
    const lastHandled = failedShownAt.get(baseKey) || 0;
    if (Date.now() - lastHandled < resendAfterMs(cfg)) continue;
    const key = baseKey;
    if (String(f.sessionId).includes('subagent')) continue;
    // 归档、删除过的会话：侧栏里没有行，切不过去，也不在用户日常要处理的会话里。不自动继续也不
    // 弹卡（卡片是让人“去处理一下”的）。放在判永久性错误、判到上限之前：这两种卡片它也不该弹。
    // 以前只在“会话不在窗口里”那一步才判归档，删除过的会话根本没判
    if (f.archived === true || f.deleted === true) {
      failedShownAt.set(key, Date.now());
      const gone = f.deleted === true ? 'deleted' : 'archived';
      noteSkipOnce(`${key}|${gone}`, f.sessionId, gone === 'deleted'
        ? 'skip: 会话已删除，不自动继续也不弹卡'
        : 'skip: 会话已归档，不自动继续也不弹卡');
      continue;
    }
    // 用户自己点停的（宿主看到失败前 10 秒内有停止事件）：不是故障，不该弹卡也不该继续。
    // 按宿主的 stopped 标志判断，不看失败文案——用户新发消息把上一回合顶掉时，文案也是
    // Model request was cancelled.，那种由下面“失败后会话又起过回合”拦住；两种都不是的
    // 取消（ZCode 自己中止了请求、之后没有新回合）才是该继续的
    if (f.stopped === true && !stoppedByUs(f.sessionId, f.failedAt)) {
      failedShownAt.set(key, Date.now());
      noteSkipOnce(`${key}|stopped`, f.sessionId, `skip: 用户点停了 ${String(f.message || '')}`);
      continue;
    }
    // 这次失败之后这个会话又起过回合（用户换了模型自己续上、上一次自动继续已经跑起来、
    // 或者别的路继续了）：会话本身在跑，就不该再切换/弹窗打扰。以前只有永久错误那条
    // 判了这一步，普通失败照旧会弹——实测会话明明在运行还在弹倒计时卡。
    // 时间都取自同一份运行日志，不用留余量
    const startedAfter = (Array.isArray(res.started) ? res.started : [])
      .find((x) => x && x.sessionId === f.sessionId && Date.parse(x.startedAt) > Date.parse(f.failedAt));
    if (startedAfter) {
      failedShownAt.set(key, Date.now());
      noteSkipOnce(`${key}|started`, f.sessionId, `skip: 失败后会话已又在跑回合（${startedAfter.startedAt}），不继续也不弹卡`);
      continue;
    }
    // 永久性错误（认证、余额、模型不存在）：自动续也没用，当场弹一次卡。
    // 三种情况不弹：
    // 1. 同一次失败已经报过了（横幅那条路判掉时记过，或本页已经弹过一张）；
    //    这类错误在会话跑完新回合之前一直留在清单里，用量上限那种要等几天才恢复，
    //    每过一个重发窗口（默认 5 分钟）又弹一张一样的卡只是打扰
    // 2. 失败之后这个会话又起过回合：用户换了模型、自己续上了，或者别的路已经继续，
    //    这时会话已经在跑，再弹卡是错的（2026-12-06 实测：22:59:43 失败，22:59:53
    //    用户换模型，22:59:56 新回合开跑，23:00:11 看门狗仍弹了卡）
    // 3. 当前有回合在跑（这个会话正开在窗口里时能看到停止按钮）
    // 另外认 ZCode 自己的判定：它判了这次请求不再重试、原因又是再发也不会好的那几种
    //（isNoRetryFailure），和永久性错误同样处理
    const noRetry = isNoRetryFailure(f);
    if (isPermanent(f.message || '', cfg) || isPermanentStatus(f.statusCode) || noRetry) {
      failedShownAt.set(key, Date.now());
      // 失败之后又起过回合：两个时间都取自同一份运行日志，不用留余量；留了反而会把
      // “失败的那次回合自己”（turn.started 就在失败前几秒）当成新回合
      const running = activeSessionId() === f.sessionId && Boolean(document.querySelector(STOP_SEL));
      if (isPermanentHandled(f.sessionId, f.failedAt)) {
        continue; // 已经报过，不再弹
      }
      if (running) {
        notePermanentHandled(f.sessionId, f.failedAt);
        logEntry({
          sessionId: f.sessionId,
          kind: 'failure',
          path: 'in-page',
          result: 'skip: 重试也不会好的错误，但当前有回合在跑',
        });
        continue;
      }
      permanentShown.add(`permanent:${baseKey}`);
      permanentNotedAt.set(f.sessionId, Date.now());
      // permanent：重试也不会好（用量上限、认证失败…）。卡片上不画“继续”——那个按钮
      // 照样会起一个回合，再撞一次同样的墙，只在界面上多出一张新的失败卡
      stuckQueue.push({ ...f, taskId: key, failedMsg: f.message || '', permanent: true });
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'in-page', result: `card: 重试也不会好，弹卡说明原因 ${noRetry ? `ZCode 已判定不再重试（${f.reason}） ` : ''}${String(f.message || '')}` });
      continue;
    }
    const state = await fetchState();
    if (!state) continue;
    const rec = state.sessions[f.sessionId] || {};
    // 「这次失败已经发过」只在继续确实产生了新回合时才算数。
    // 发出后回合没跑起来（供应商解析失败、CLI 参数变了）不会产生新的
    // turn.failed，failedAt 一直不变，只按它判重会让这个会话永远不再重试
    // （2026-12-05 实测：08:10 发出后进程没跑起来，09:57 重启后仍在跳过）。
    // 加一道时间判定：距上次发送超过重试窗口就允许再发。
    const sentAtMs = Number(rec.lastAt) || 0;
    const staleSent = sentAtMs > 0 && (Date.now() - sentAtMs) > resendAfterMs(cfg);
    if (rec.sentFor === f.failedAt && !staleSent) continue; // 这次失败已经发过
    const failures = Number(rec.failures) || 0;
    const unlimited = state.unlimited.includes(f.sessionId);
    // 和横幅那条路一样：“繁忙”一直继续（不计次数、每次只等起步时间），其它失败照常计次数
    // 卡片已经交给用户了（没发成、发了没跑起来，见 rejectedSessions）：本页内不再自动重发。
    // 例外：卡片是因为“当时没能切到这个会话”弹的，而现在用户正开着它、或者能替他切过去
    // ——这个限制不再成立，接着做（发成功后卡片撤掉）。所有会话一样，不分供应商
    const awayCard = inPageAway.has(f.sessionId);
    // 自动继续开着就自动切（设置里的“自动切换到失败会话中继续”开关 2026-12-13 并进总开关）。
    // 侧栏里还没有这个会话的行不算切不过去：知道让它显示出来的办法（它属于哪个分区、
    // 或者最外层“项目”大分区能展开）就切得过去（revealTaskRow）
    const canAutoSwitch = taskRowRendered(f.sessionId) || canReveal(f);
    if (rejectedSessions.has(f.sessionId)
      && !(awayCard && (activeSessionId() === f.sessionId || canAutoSwitch))) continue;
    // “繁忙”这类瞬时失败（任何会话）：一直继续——不计次数、不受次数上限约束，每次只等
    // 起步时间。继续已经发出去了，不算失败
    const busyError = isBusy(f.message);
    const noCaps = busyError || unlimited;
    // 安静现有多少秒由宿主给（quietSec）：失败后晚到的事件只把时间往后推，不作废
    const waitSec = Math.max(startSec, Math.round((busyError ? startSec * 1000 : delayFor(failures + 1, cfg)) / 1000));
    if ((f.quietSec ?? 0) < waitSec) continue; // 还没安静够，下轮再看（不记时刻）
    const maxConsecutive = cfg.maxConsecutive || DEFAULTS.maxConsecutive;
    if (!noCaps && failures >= maxConsecutive) {
      failedShownAt.set(key, Date.now());
      // 同一次失败只弹一张卡；用户点过“知道了”的不再弹（见 isCappedHandled）。这条失败在会话
      // 跑完新回合之前一直留在清单里，每过一个重发窗口再排一张的话能堆出十几张一样的
      if (isCappedHandled(f.sessionId, f.failedAt)) continue;
      cappedShown.add(`capped:${baseKey}`);
      // capped 标记：卡片据此多一句说明，“继续”点了之后顺带把次数清零、恢复自动继续；
      // 连续失败次数带过去，卡片上写明具体次数（不再只说“到上限”）
      stuckQueue.push({ ...f, taskId: key, failedMsg: f.message || '', capped: true, cappedCount: failures });
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'in-page', result: `card: 连续失败 ${failures} 次到上限` });
      continue;
    }
    const text = continueTextFor(cfg.continueText);
    // 所有会话都自动继续（用户选 A）：你正开着的就在窗口里发（实时蹦字）；不在窗口的切过去
    // 发、继续后切回（continueInPageBySwitch，带倒计时可取消/关闭）。直接发在会话里，能实时显示
    if (activeSessionId() === f.sessionId) {
      // 当前窗口：没有草稿就空闲时直接发；有草稿先弹倒计时卡、发完放回（见 continueInCurrentWindow）
      await continueInCurrentWindow(f, { text, failures, cfg, key, busyError });
      continue;
    }
    // 后台（不在窗口）：切过去发，发完切回。侧栏里找不到它所属的分区
    //（让它显示出来之后还是没有它的行）、或这个会话已经有一张卡片在用户手上：弹卡片交还用户
    {
      // 同一个会话已经有一张失败卡在等用户决定：不再另弹倒计时，等卡片处理完（卡片上的“继续”
      // 会走窗口内发送）。两种提示同时出现只会让用户不知道听谁的
      if (pendingCardFor(f.sessionId)) continue;
      const handedOver = rejectedSessions.has(f.sessionId) && !awayCard;
      if (canAutoSwitch && !handedOver) {
        if ((await continueInPageBySwitch(f, { text, failures, cfg, key, busy: busyError })) !== 'card') continue;
      }
      if (rejectedSessions.has(f.sessionId)) continue;
      failedShownAt.set(key, Date.now());
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'in-page', result: 'card: 没能自动切到这个会话发“继续”，弹卡交给用户' });
      inPageAway.add(f.sessionId);
      cardForRejected(f.sessionId, f, t().acInPageAutoSwitchFailed);
      showNextStuckCard();
      continue;
    }
  }
  stuckQueue.sort((a, b) => b.ageSec - a.ageSec); // 悬得最久的先处理
  // 每轮复核：任务已终结（比如刚被手动停掉）或会话恢复活跃的条目丢掉；
  // 正在显示的那张卡如果已过期，先关掉再弹下一张
  const removedCurrent = pruneStuckQueue(res, threshold);
  if (removedCurrent && stuckCard) {
    stuckCard.close();
    stuckCard = null;
  }
  showNextStuckCard();
}

export function startAutoContinue() {
  if (typeof document === 'undefined') return;
  window.addEventListener('zcodepro:config-changed', () => { dropConfigCache(); });
  // 先把“点过知道了”的失败读回来再开始扫：不然启动后第一次 stuckTick 会为
  // 已经确认过的失败再弹一张卡（宿主清单里的条目要等会话跑完新回合才消失）。
  // 读失败也照常起定时器，下一轮立刻重读
  void loadAckedFailures().catch(() => { /* 读不到就在下一轮扫描时再读 */ });
  setInterval(() => { tick().catch(() => { /* 单次巡检失败不影响后续 */ }); }, SCAN_MS);
  setInterval(() => { truncationTick().catch(() => { /* 同上 */ }); }, SCAN_MS);
  setInterval(() => { stuckTick().catch(() => { /* 单次扫描失败不影响后续 */ }); }, STUCK_POLL_MS);
  // 调试按钮保活：composer 是 React 管的，按钮被重绘冲掉了就再插一次（只在调试模式）
  setInterval(() => { ensureSimFailButton().catch(() => { /* 调试按钮失败不影响后续 */ }); }, SCAN_MS);
}
