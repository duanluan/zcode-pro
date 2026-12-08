// 回合失败自动继续：回合因请求故障直接死亡（turn.failed）时，ZCode 会话流末尾渲染
// chat-error-banner 错误横幅（"An error occurred ... Please try again." /
// "Turn execution failed"）。这条失败路径不触发钩子（Stop 只在正常回合结束时跑），
// 由本特性补上：发现会话收尾处的失败就通过宿主的无头继续（--resume -p）把任务接上，
// 不碰界面——正在跑的失败当场接上，重开会话（含重启 ZCode 后）留着尾巴的任务也接上，
// 界面外会话（手机端、后台）同样适用；认证、余额、模型不存在等永久性错误和用户手动
// 停止（cancelled）不打扰。截断的回复也会接着写。开关与文案走 ~/.zcode/auto-continue.json。
// 例外是 Start Plan 会话：另起的进程里没有它的登录信息，模型绑定不上，一个回合都不跑。
// 这种会话改为在当前打开的会话窗口里替用户发“继续”（往输入框写入 + 点发送），回合在
// 用户自己的会话进程里跑；会话不在窗口里时，设置里开了自动切换就切过去发、发完切回
// 原来打开的会话，没开就弹卡片，卡片上的“继续”会切过去再发。
import { rpc, uiLocale, t, errText } from '../core.js';
import { showCornerCard } from '../ui.js';

const SCAN_MS = 2000;
const BANNER_SEL = '[data-testid="chat-error-banner"]';
const STOP_SEL = '[data-testid="v4-stop"]';
const INPUT_SEL = '[data-testid="v4-composer-input"]';
const SEND_SEL = '[data-testid="v4-composer-send"]';
const ROW_SEL = '[data-testid^="v4-row-"]';

// 继续节奏的预设档：每档就是一组「起步等待 + 增长倍数」。与宿主
// src/host/auto-continue-config.mjs 的 AUTO_CONTINUE_RHYTHMS 保持一致
// （两边各一份，避免注入层依赖宿主内部实现；改一处要同步改另一处，测试会比对）
const RHYTHMS = {
  fast: { startSec: 30, factor: 1.5 },
  standard: { startSec: 120, factor: 1.5 },
  safe: { startSec: 300, factor: 2 },
};
// 截断续写每会话的额度（内部常量，不进设置页）
const TRUNCATION_LIMIT = 3;
// 同一次失败重发的冷却窗口：继续发出后进程没跑起来（没有新回合事件）时，
// 不能因为 sentFor 一直匹配就永远不再重试。超过这个窗口允许再发一次
const RESEND_AFTER_MS = 10 * 60 * 1000;
// 全局每小时继续总量上限（内部常量，不进设置页）：多会话同时卡住时的兜底
const HOURLY_LIMIT = 20;

// 默认提示词按 ZCode 的界面语言取值（官方支持 zh-CN / en-US / ja-JP / ko-KR / ru-RU），
// 与设置页显示的默认值一致；界面文案同样跟随这五种语言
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
// 用户想换成当前语言的默认值，去设置页点“使用默认提示词”重新取。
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
  // 继续节奏：fast / standard / safe / custom。预设只是把下面两个数字填好的
  // 快捷方式，custom 用 custom.startSec 与 custom.factor
  rhythm: 'standard',
  custom: { startSec: 120, factor: 1.3 },
  // 同一会话连续失败多少次后停止自动继续；该会话任何回合正常完成就归零
  maxConsecutive: 5,
  stuckAfterMin: 30,
  // 只能在会话窗口里继续的会话（Start Plan）不在窗口里时：自动切过去发“继续”，还是弹卡片
  // 交给用户；自动切过去发完之后要不要切回原来正在看的会话
  inPageAutoSwitch: true,
  inPageSwitchBack: true,
  // 窗口内发送前等输入框稳定的最短时间（毫秒，见 waitComposerSettled）。机器慢、切会话后
  // 输入框换得比这个慢时，在配置文件里改大
  inPageSettleMs: 800,
  // 用户追加的永久性错误关键词；代码里的默认表始终生效，追加项叠加在上面
  extraPermanentPatterns: [],
  // 永久性错误关键词（正则，命中不自动继续），与插件引擎同一份配置可覆盖
  permanentPatterns: [
    '\\b40[123]\\b',
    'unauthorized', 'forbidden', 'authentication', 'invalid[_ -]?api[_ -]?key', 'api[_ -]?key',
    'credential', '鉴权', '认证失败', '凭证', '无效的密钥',
    'insufficient (balance|funds|quota)', '余额不足', '欠费',
    'billing', 'payment required', 'quota exceeded', '配额(不足|已用|用尽)', '免费额度',
    '使用上限', '每周.{0,4}上限', '每月.{0,4}上限', 'usage limit', 'rate limit reached',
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

async function getConfig() {
  const now = Date.now();
  if (cachedCfg && now - cachedAt < 30000) return cachedCfg;
  const res = await rpc('/auto-continue');
  const raw = res.ok && res.config && typeof res.config === 'object' ? res.config : {};
  // 浅合并，但两个键要单独处理：
  // - custom 是对象，磁盘上缺一个字段时要能回落到默认的不丢另一个
  // - 关键词是「默认 + 追加」，磁盘上的旧 permanentPatterns（整份快照）不再生效，
  //   只有 extraPermanentPatterns 叠加在默认表上
  const { permanentPatterns: legacyPatterns, extraPermanentPatterns, custom, ...rest } = raw;
  cachedCfg = {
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
  cachedAt = now;
  return cachedCfg;
}

// 继续节奏的两个实际数字：预设档查表，custom 用用户填的值
function rhythmOf(cfg) {
  const name = cfg.rhythm === 'custom' ? 'custom' : (RHYTHMS[cfg.rhythm] ? cfg.rhythm : 'standard');
  if (name === 'custom') {
    const startSec = Number(cfg.custom?.startSec);
    const factor = Number(cfg.custom?.factor);
    return {
      startSec: Number.isFinite(startSec) ? Math.max(0, startSec) : DEFAULTS.custom.startSec,
      factor: Number.isFinite(factor) ? Math.max(1, factor) : DEFAULTS.custom.factor,
    };
  }
  return RHYTHMS[name];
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

// 用户手动停止 / 系统取消的失败横幅（如 “Model request was cancelled.”）不自动继续
function isCancelled(text) {
  return /\bcancel+ed?\b|已取消|已停止|手动停止|キャンセル|中止|취소|중지|отмен|остановлен/i.test(text);
}

// 供应商“繁忙”一类的瞬时失败：等一等就能接上。Start Plan 会话在窗口里继续时，
// 只有这类失败不计次数（判定在永久性错误之后做，命中永久性错误的早就跳过了）
const BUSY_RE = /繁忙|稍后重试|稍候|busy|try again later|rate[\s_-]?limit|too many requests|\b429\b|overload|high demand|混雑|混み合|혼잡|занят|перегружен|ocupado|sibuk|व्यस्त|meşgul/i;
function isBusy(...texts) {
  return BUSY_RE.test(texts.filter(Boolean).join(' '));
}

// 官方横幅带 data-error-code（如 providerBusiness.1005）；这些码是重试也不会好的
const PERMANENT_CODES = [
  'model_config_missing',
  'ZCODE_RUNTIME_MODEL_UNAVAILABLE',
  'ZCODE_BIGMODEL_TEAM_PLAN_MEMBER_REQUIRED',
];
function isPermanentCode(code) {
  const s = String(code || '').trim();
  if (PERMANENT_CODES.some((n) => s === n || s.endsWith('.' + n) || s.endsWith(':' + n))) return true;
  return /(?:^|[.\-_/:])(?:401|402|403|429|1005|1006|3001|3006)$/.test(s);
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

// 自动继续：等待靠节奏档、计数靠宿主状态文件；发送默认走无头继续，Start Plan 会话
// 例外——另起的进程里没有它的登录信息，改为在它自己的会话窗口里发（见 sendInPage）。
// 老版本在这里维护「页面内存里的 30 分钟窗口 + 往输入框写继续」，两个问题：
// 1) 窗口和指数退避相互压制（默认 2 分钟 × 1.3 时 30 分钟最多 6 次，上限填 8 碰不到）；
// 2) 窗口全局共用，一个会话反复失败会吃掉另一个会话的额度。
// 现在只问宿主两件事：这个会话连续失败几次、最近一小时全局发了几次。

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 往 Lexical 输入框写入文本：execCommand 走原生输入路径，Lexical 会把文本纳入
// 自己的模型。注意 Windows 的 Chromium 上 execCommand 返回 true 但提交是异步的
//（实测立即读长度为 0，约 300ms 后才出现）——判定必须轮询等待，同步读会误判
// “没写进去”而追加事件派发，造成双份文本。写入前先全选清空，保证内容恰好一份；
// 事件派发只作为 execCommand 确认无产出后的兜底。
async function fillComposer(text) {
  const input = document.querySelector(INPUT_SEL);
  if (!input) return false;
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
async function clickSend() {
  for (let i = 0; i < 15; i += 1) {
    const send = document.querySelector(SEND_SEL);
    if (send && !send.disabled) {
      send.click();
      return true;
    }
    await sleep(400);
  }
  return false;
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
    stamps: Array.isArray(res.stamps) ? res.stamps : [],
    // 宿主按会话当前供应商判定的「不限次数」清单（Start Plan 等：
    // 繁忙/余额告警这类瞬时错误会反复失败，次数上限只会让它停在半路）
    unlimited: Array.isArray(res.unlimited) ? res.unlimited : [],
    // 宿主按会话当前供应商判定的「只能在会话窗口里继续」清单（Start Plan：
    // 另起的进程里没有它的登录信息）
    inPage: Array.isArray(res.inPage) ? res.inPage : [],
    // 用户在卡片上点过“知道了”的失败（sessionId:failedAt）。宿主持久化，
    // 重载页面、重启 ZCode 之后同一条失败不再弹卡
    acked: Array.isArray(res.acked) ? res.acked.filter((k) => typeof k === 'string') : [],
  };
}

// 发一次继续：只走宿主的无头继续（--resume -p）。
// 返回 { ok, error }；不碰输入框，所以不需要处理 Lexical 的异步提交与按钮状态。
// 刻意不点停止按钮：停止按钮作用于当前打开的那个会话，而这里的 sessionId 可能是
// 界面外的会话，点下去会停掉用户眼前的回合。失败时旧回合本来就已经结束了
async function sendContinue(sessionId, text) {
  const r = await rpc('/ac-continue', { method: 'POST', body: { sessionId, text } }).catch(() => null);
  // inPage：宿主说这个会话只能在它的窗口里继续（Start Plan），调用方改走窗口内发送
  if (!r || !r.ok) {
    return {
      ok: false,
      code: (r && r.code) || '',
      error: (r && errText(r)) || 'ac-continue failed',
      inPage: Boolean(r && r.inPage),
    };
  }
  return { ok: true };
}

// 切会话后输入框不一定和侧栏选中项同一批更新（2026-12-06 在虚拟屏上的第二实例里实测：上一个
// 会话的输入框里有内容时，选中项变过之后 16 到 64 毫秒输入框里的字才换掉，也有同一批就换的；
// 没发出去的草稿跟着各自的会话保留）。选中项一变就去读写输入框，读到的是上一个会话留下的
// 内容：那里正好有一句没发出去的“继续”，会被当成这个会话已经写好了，只点发送不写入；是别的
// 内容，会被当成这个会话有草稿而不发。所以读写输入框之前先等它稳定：至少等 800 毫秒（和
// rescueStuck 切会话后等的时间一样；这个数可以在配置文件里改，见 settleMsOf），之后输入框连续
// 300 毫秒没有变动才算换完；一直有变动时最多等 3 秒。没切会话时也照样等，每次窗口内发送
// 因此晚不到一秒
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

// 在当前打开的会话里替用户发一句“继续”。只给无头进程继续不了的会话用（Start Plan）：
// 回合在用户自己的会话进程里跑，登录信息是现成的。
// 返回 { ok: true } 或 { ok: false, reason }，reason 是：
// not-active（当前打开的不是这个会话）/ turn-running（有回合在跑）/ draft（输入框里有
// 用户的草稿）/ busy（另一次窗口内发送正在进行）/ fill-failed（输入框写不进去）/
// send-failed（发送按钮一直不可点）
let inPageLock = false;
async function sendInPage(sessionId, text) {
  if (inPageLock) return { ok: false, reason: 'busy' };
  if (activeSessionId() !== sessionId) return { ok: false, reason: 'not-active' };
  await waitComposerSettled();
  // 等待的这段时间里用户可能切走了，另一条路也可能已经在发
  if (inPageLock) return { ok: false, reason: 'busy' };
  if (activeSessionId() !== sessionId) return { ok: false, reason: 'not-active' };
  if (document.querySelector(STOP_SEL)) return { ok: false, reason: 'turn-running' };
  const input = document.querySelector(INPUT_SEL);
  if (!input) return { ok: false, reason: 'fill-failed' };
  const current = (input.textContent || '').trim();
  // 输入框里有内容：恰好是上次没发出去的那句继续提示词，就只重试发送（不重复插入）；
  // 是别的内容（用户起草的，哪怕里面带有“继续”两个字）就不打扰
  if (current && current !== text.trim()) return { ok: false, reason: 'draft' };
  inPageLock = true;
  try {
    if (!current && !(await fillComposer(text))) return { ok: false, reason: 'fill-failed' };
    // 往输入框写字的这一两秒里，用户可能自己发起了回合
    if (document.querySelector(STOP_SEL)) return { ok: false, reason: 'turn-running' };
    if (!(await clickSend())) return { ok: false, reason: 'send-failed' };
    return { ok: true };
  } finally {
    inPageLock = false;
  }
}

// 这个会话是不是有一张“只能在窗口里继续”的卡片在排队或显示着
function inPageCardFor(sessionId) {
  return stuckQueue.find((q) => q.sticky && q.inPage && q.sessionId === sessionId) || null;
}

// 撤掉这个会话的“只能在窗口里继续”卡片：已经能在窗口里发了，不用再等用户处理
function dropInPageCard(sessionId) {
  const entry = stuckQueue.find((q) => q.sticky && q.inPage && q.sessionId === sessionId);
  if (!entry) return;
  dequeueStuck(entry);
  // 正在显示的就是它：关掉，接着弹下一张（队列每轮会按悬了多久重排，按条目本身认，
  // 不按它是不是排在第一位）
  if (stuckCard && stuckCardTask === entry) closeStuckCard();
}

// 窗口内发送之后要做的事，横幅那条路和卡死看门狗那条路共用。
// 发成功：计数、写记录、异步核对会话是不是真的跑了回合（没跑就补记一次失败并弹卡片）；
// 没发成且不赖我们（有回合在跑、用户在写草稿、另一次发送正在进行）：什么都不做；
// 输入框写不进去 / 发送按钮不可点：计数并弹卡片。
// 返回 'sent' / 'soft' / 'send-failed'；note 是写进记录里的说明
async function settleInPage(r, { sessionId, failedAt, kind, note, bannerText = '', ageSec = 0 }) {
  const kindName = kind === 'truncation' ? 'truncation' : 'failure';
  if (r.ok) {
    await rpc('/ac-state', {
      method: 'POST',
      body: { op: 'record-send', sessionId, kind: kindName, failedAt },
    }).catch(() => { /* 计数失败不撤销已发出的继续 */ });
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: `sent (${note})` });
    // 之前因为“会话不在窗口里”被记为不再自动重发：现在能在窗口里发了，限制和卡片一起撤掉
    rejectedSessions.delete(sessionId);
    inPageAway.delete(sessionId);
    dropInPageCard(sessionId);
    const sentAt = Date.now();
    void (async () => {
      const verdict = await verifyContinue(sessionId, sentAt, failedAt);
      if (verdict !== 'no-turn') return;
      await rpc('/ac-state', {
        method: 'POST',
        body: { op: 'record-send', sessionId, kind: 'failure', failedAt: '' },
      }).catch(() => { /* 记录失败不影响弹卡 */ });
      logEntry({ sessionId, kind: kindName, path: 'in-page', result: 'no-turn: 点了发送，但 90 秒内没有回合事件' });
      if (kind !== 'truncation') {
        cardForRejected(sessionId, { sessionId, failedAt, message: bannerText, ageSec }, '', true);
        showNextStuckCard();
      }
    })();
    return 'sent';
  }
  if (r.reason === 'turn-running' || r.reason === 'draft' || r.reason === 'busy') return 'soft';
  if (r.reason === 'not-active') {
    // 等待期间用户切走了，这个会话现在不在窗口里：不算失败、不计数，改弹“会话不在
    // 窗口里”的卡片，用户点卡片上的“继续”会切过去再发
    logEntry({ sessionId, kind: kindName, path: 'in-page', result: 'skip: 会话已不在窗口里，没有发送' });
    inPageAway.add(sessionId);
    if (kind !== 'truncation') {
      cardForRejected(sessionId, { sessionId, failedAt, message: bannerText, ageSec }, t().acInPageReason, true);
      showNextStuckCard();
    }
    return 'not-active';
  }
  await rpc('/ac-state', {
    method: 'POST',
    body: { op: 'record-send', sessionId, kind: kindName, failedAt },
  }).catch(() => { /* 计数失败不影响记录 */ });
  logEntry({ sessionId, kind: kindName, path: 'in-page', result: `error: 窗口内发送没成功（${r.reason}）` });
  if (kind !== 'truncation') {
    const reason = r.reason === 'fill-failed' || r.reason === 'send-failed' ? t().acInPageSendFailed : t().acInPageReason;
    cardForRejected(sessionId, { sessionId, failedAt, message: bannerText, ageSec }, reason, true);
    showNextStuckCard();
  }
  return 'send-failed';
}

// 继续后让界面重新加载这一行：应用宿主不轮询会话库（查过：/out/host/index.js 里
// session_entry 零处、CLI 包无文件监听），无头写入的回合不会自己出现在界面里。
// 只在「当前打开的就是这个会话」时点它：点侧栏行会切换会话，对界面外的会话点一下
// 等于把用户眼前的会话顶掉
function refreshRow(sessionId) {
  if (activeSessionId() !== sessionId) return;
  const row = document.querySelector(`[data-testid="task-item-${sessionId}"]`);
  if (!row) return;
  row.click();
}

// 主动继续：所有继续都走这里（要么是失败横幅/失败日志，要么是截断的最后一行）
// bannerText 是失败横幅的正文、failedAgeSec 是这次失败距今多少秒（只有失败后继续传）：
// 宿主拒绝继续、或继续发出后会话没跑回合时，它们写进卡片；loggedMsg 是日志里记的
// 失败原因（供应商给的提示语），用来判断是不是“繁忙”；inPageHint 是宿主在失败清单里
// 给出的“这个会话只能在窗口里继续”的标志（这个会话第一次失败时状态文件里还没有它）
async function attemptContinue({ sessionId, kind, failedAt, text, el, bannerText = '', failedAgeSec = 0, loggedMsg = '', inPageHint = false }) {
  const cfg = await getConfig();
  if (cfg.enabled === false) return 'disabled';
  const state = await fetchState();
  if (!state) return 'state-unavailable';
  const rec = state.sessions[sessionId] || {};
  const failures = Number(rec.failures) || 0;
  const truncations = Number(rec.truncations) || 0;
  // 不限次数的会话（Start Plan 等）跳过失败次数上限；截断额度照旧
  const unlimited = state.unlimited.includes(sessionId);
  // 只能在会话窗口里继续的会话（Start Plan）：另起进程一个回合都不跑，改为在当前
  // 打开的会话里发。宿主状态里还没有它（这个会话第一次失败）时，由失败清单带来的
  // 标志或宿主的拒绝应答（下面）把 inPage 补上
  let inPage = inPageHint === true || state.inPage.includes(sessionId) || Boolean(inPageCardFor(sessionId));
  // 窗口里继续时，“繁忙”这类瞬时失败一直继续：不计次数，每次只等所选节奏档的起步
  // 时间。其它失败照常计次数，免得遇到重试也没用的错误时在输入框里无限发“继续”
  const endless = inPage && isBusy(bannerText, loggedMsg);
  const noCaps = inPage ? endless : unlimited;
  const kindName = kind === 'truncation' ? 'truncation' : 'failure';
  // 宿主拒绝继续、或继续发出后会话没跑回合时弹的卡片：和 stuckTick 那条路同一种
  //（写清原因和办法，不跟着失败条目消失，本页内这个会话不再自动重发）
  const rejectedCard = (reason) => {
    cardForRejected(sessionId, { sessionId, failedAt, message: bannerText, ageSec: failedAgeSec }, reason);
    showNextStuckCard();
  };
  // 到上限：只记一次，并给元素打标记——调用方每 2 秒扫一轮，不标记会把记录刷屏
  const capped = (result) => {
    if (el.dataset.zcodeproAc !== 'cap') {
      el.dataset.zcodeproAc = 'cap';
      logEntry({ sessionId, kind: kindName, path: inPage ? 'in-page' : 'headless', result });
    }
    return 'cap';
  };
  // 同一次失败只发一次：宿主记下 sentFor，扫描每 2 秒一轮，不设防会连发
  if (kind === 'banner' && failedAt && rec.sentFor === failedAt) return 'already-sent';
  if (kind === 'banner' && !noCaps && failures >= (cfg.maxConsecutive || DEFAULTS.maxConsecutive)) {
    return capped(`cap: 已有 ${failures} 次连续失败`);
  }
  if (kind === 'truncation' && truncations >= TRUNCATION_LIMIT) {
    return capped(`cap: 已有 ${truncations} 次截断续写`);
  }
  if (!noCaps && state.stamps.length >= HOURLY_LIMIT) {
    return capped(`hourly-cap: 1 小时 ${state.stamps.length} 次`);
  }
  // 第 n 次连续失败的等待时间（截断续写用第一档，它不算失败）
  const n = kind === 'banner' ? failures + 1 : 1;
  await sleep(endless ? rhythmOf(cfg).startSec * 1000 : delayFor(n, cfg));
  if (!el.isConnected) return 'stale';
  // 窗口内继续看得到对话：等待期间用户自己（或点了卡片上的“继续”）已经在会话里发过
  // 消息的话，这张横幅不再是最后一行，这次继续作废——新出现的失败由后面的扫描按新横幅
  // 处理，否则会紧接着多发一句“继续”
  if (inPage && kind === 'banner' && !isTrailing(el)) return 'stale';
  // 截断续写同理：等待期间会话里有了新内容，原来那一行不再是收尾，这次作废
  if (inPage && kind === 'truncation') {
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
  // 等待期间这个会话已经被另一条路（卡死看门狗）继续过、而且被宿主拒绝：卡片已经
  // 弹过了，这里不再发第二次，免得同一个会话排两张一样的卡。
  // 例外：这个会话只能在窗口里继续，它的卡片是因为“会话不在窗口里”或上一次没发成
  // 弹的——现在横幅就在眼前，说明会话已经打开，接着在窗口里发（卡片在发送成功后撤掉）
  if (rejectedSessions.has(sessionId) && !inPage) return 'rejected';
  let r = inPage ? await sendInPage(sessionId, text) : await sendContinue(sessionId, text);
  if (!r.ok && !inPage && r.inPage) {
    // 宿主说这个会话只能在本窗口里继续（这个会话第一次失败时宿主状态里还没有它）：
    // 横幅那条路上当前打开的就是它，改在这里发
    inPage = true;
    r = await sendInPage(sessionId, text);
  }
  if (inPage) {
    const s = await settleInPage(r, {
      sessionId,
      failedAt,
      kind,
      note: kind === 'banner' ? `第 ${n} 次连投，在会话窗口里发送` : '截断续写，在会话窗口里发送',
      bannerText,
      ageSec: failedAgeSec,
    });
    if (s === 'sent') el.dataset.zcodeproAc = '1';
    else if (s === 'send-failed') el.dataset.zcodeproAc = 'fail';
    return s;
  }
  if (!r.ok) {
    // 宿主拒绝（会话用的是 Start Plan、权限模式不支持、找不到 CLI 等）：这次算一次
    // 失败尝试，计数要涨，否则会无限重试同一个不可能成功的会话
    await rpc('/ac-state', {
      method: 'POST',
      body: { op: 'record-send', sessionId, kind: kind === 'truncation' ? 'truncation' : 'failure', failedAt },
    }).catch(() => { /* 计数失败不影响记录 */ });
    logEntry({
      sessionId,
      kind: kind === 'banner' ? 'failure' : 'truncation',
      path: 'headless',
      result: `error: ${r.error}`,
    });
    el.dataset.zcodeproAc = 'fail';
    // 带错误码的拒绝（会话用的是 Start Plan、权限模式不支持、找不到 CLI）不是瞬时
    // 故障，再试同样会被拒：当场弹一张写清原因和办法的卡片，这个会话在本页内不再
    // 自动重发（卡片上的“继续”仍可手动再试）。只对失败后继续做：截断续写被拒时用户
    // 正看着这个会话的回答，不另弹卡
    if (r.code && kind === 'banner') rejectedCard(r.error);
    return 'send-failed';
  }
  await rpc('/ac-state', {
    method: 'POST',
    body: { op: 'record-send', sessionId, kind: kind === 'truncation' ? 'truncation' : 'failure', failedAt },
  }).catch(() => { /* 计数失败不撤销已发出的继续 */ });
  logEntry({
    sessionId,
    kind: kind === 'banner' ? 'failure' : 'truncation',
    path: 'headless',
    result: kind === 'banner' ? `sent (第 ${n} 次连投)` : 'sent (截断续写)',
  });
  el.dataset.zcodeproAc = '1';
  refreshRow(sessionId);
  // 异步核对这次继续有没有真的跑起来（不阻塞当前扫描）。没跑起来就补记一次失败，
  // 否则计数永远停在原处，会反复重试同一个必然失败的会话；卡片和 stuckTick 那条路
  // 一样当场弹出，界面上不能什么都没有
  const sentAt = Date.now();
  void (async () => {
    // 第三个参数带上发出前的失败时间：失败时间变了说明继续跑了回合、只是又失败，
    // 那是下一轮扫描的事，不算“没跑起来”
    const verdict = await verifyContinue(sessionId, sentAt, kind === 'banner' ? failedAt : '');
    if (verdict === 'no-turn') {
      await rpc('/ac-state', {
        method: 'POST',
        body: { op: 'record-send', sessionId, kind: 'failure', failedAt: '' },
      }).catch(() => { /* 记录失败不影响下次扫描 */ });
      logEntry({
        sessionId,
        kind: kind === 'banner' ? 'failure' : 'truncation',
        path: 'headless',
        result: 'no-turn: 发出后 90 秒内没有回合事件（无头进程可能启动后立刻退出）',
      });
      if (kind === 'banner') rejectedCard('');
    }
  })();
  return 'sent';
}

// 继续发出后确认它真的跑起来了：宿主的 /ac-continue 只要 spawn 成功就回 ok，
// 但无头进程可能在恢复会话后立刻退出（模型供应商解析失败、CLI 参数变了等），
// 一个回合事件都不产生。那种情况下计数不涨，会永远卡在同一个次数上反复重试。
// 这里在发出后等一段时间，看该会话有没有新事件；没有就把这次记为失败。
//
// 判定依据：/ac-stuck 的 completed 里有发出之后的完成记录 = 成功了；失败时间
//（failedAt）比发出前变了 = 继续跑了回合、只是又失败，交给下一轮扫描按新失败处理；
// 发出之后这个会话有过新的 turn.started = 继续跑了回合、还在跑（不算失败）；
// 以上都没有但还挂在失败清单里 = 一个回合都没跑。prevFailedAt 不传时只按“还在失败
// 清单里”判没跑起来。
// 只看完成记录和失败时间不够：无头继续跑起来的回合 3 秒左右就有 turn.started，但整个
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
// 没发成、后面的扫描接着处理它时，失败时间和“是否只能在窗口里继续”还要用
const bannerInfo = new WeakMap();
// 已经记过“输入框里有草稿、这次没发”的横幅。同一张横幅每 2 秒会被扫到一次，记录只写一条
const draftNoted = new WeakSet();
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
    // 三种跳过要分开记：已取消（用户主动停）、永久性错误（重试无用）、代码级永久错误
    if (isCancelled(text)) {
      el.dataset.zcodeproAc = 'skip';
      logEntry({ sessionId: sid, kind: 'failure', path: 'headless', result: `skip: 已取消 ${text}` });
      return;
    }
    // 永久性错误（认证、余额、模型不存在、用量上限）：重试不会改变结果，不继续。
    // 横幅就在用户眼前，这一条失败已经报出来了——记一笔，卡死看门狗不再为同一条失败弹卡
    // （失败清单里的条目要等会话跑完回合才消失，不记的话 60 秒后看门狗会弹一张重复的卡）。
    // 这里放在查失败清单之前：永久性错误不需要清单里的任何信息，判掉就不该再去查一遍
    if (isPermanent(text, cfg) || isPermanentCode(code)) {
      el.dataset.zcodeproAc = 'skip';
      notePermanentHandled(sid, '');
      logEntry({ sessionId: sid, kind: 'failure', path: 'headless', result: `skip: 重试也不会好，先不继续 ${code || text}` });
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
      info = { failedAt: '', failedAgeSec: 0, loggedMsg: '', statusCode: 0, inPage: false };
      if (f) {
        info.failedAt = f.failedAt || '';
        info.failedAgeSec = Number(f.ageSec) || 0;
        info.loggedMsg = String(f.message || '');
        info.statusCode = Number(f.statusCode) || 0;
        // 宿主在失败清单里标明这个会话只能在窗口里继续（Start Plan）
        info.inPage = f.inPage === true;
      }
      if (ok) bannerInfo.set(el, info);
    }
    if (info.loggedMsg && isCancelled(info.loggedMsg)) {
      el.dataset.zcodeproAc = 'skip';
      logEntry({ sessionId: sid, kind: 'failure', path: 'headless', result: `skip: 日志里是取消 ${info.loggedMsg}` });
      return;
    }
    if (info.loggedMsg && (isPermanent(info.loggedMsg, cfg) || isPermanentStatus(info.statusCode))) {
      el.dataset.zcodeproAc = 'skip';
      notePermanentHandled(sid, info.failedAt);
      logEntry({ sessionId: sid, kind: 'failure', path: 'headless', result: `skip: 日志里是重试也不会好的错误 ${info.statusCode || ''} ${info.loggedMsg}` });
      return;
    }
    if (document.querySelector(STOP_SEL)) return; // 有人重新发起回合
    // 用户已经在输入框里起草内容：不打扰（无头继续不会覆盖他的草稿，但会插一个回合，
    // 等于把他正在写的这句挤到后面）。
    // 例外：只能在窗口里继续的会话，输入框里正好是那句继续提示词——多半是上一次窗口内发送
    // 没发出去（发送按钮当时不可点，或点击没被界面接住）。这时和卡死看门狗、卡片两条路一样
    // 只重试发送（sendInPage 见输入框里正好是这句时不重复写入）。别的会话、别的内容照旧不打扰
    const input = document.querySelector(INPUT_SEL);
    const draft = input ? (input.textContent || '').trim() : '';
    const ownLeftover = info.inPage && draft === continueTextFor(cfg.continueText).trim();
    if (draft && !ownLeftover) {
      // 一张横幅只记一次：扫描 2 秒一轮，每轮都记会把记录刷满（记录只留最近 200 条，
      // 设置页分页显示）
      if (!draftNoted.has(el)) {
        draftNoted.add(el);
        // 记录标的是这个会话继续时会走的那条路：只能在窗口里继续的会话（Start Plan）标窗口内。
        // 不在失败清单里的会话（失败早于宿主读的日志范围，或宿主没响应），清单带不来这个标志；
        // 宿主状态里记着的这类会话在 /ac-state 的清单上，从那里补
        let inPage = info.inPage;
        if (!inPage) {
          const st = await fetchState();
          inPage = Boolean(st && st.inPage.includes(sid));
        }
        logEntry({ sessionId: sid, kind: 'failure', path: inPage ? 'in-page' : 'headless', result: 'skip: 输入框里有草稿' });
      }
      return;
    }
    el.dataset.zcodeproAc = 'pending';
    const want = continueTextFor(cfg.continueText);
    const r = await attemptContinue({
      sessionId: sid,
      kind: 'banner',
      failedAt: info.failedAt,
      text: want,
      el,
      bannerText: text,
      failedAgeSec: info.failedAgeSec,
      loggedMsg: info.loggedMsg,
      inPageHint: info.inPage,
    });
    // 窗口内发送没发成但不赖继续（soft：有回合在跑、用户在写草稿、另一次发送正在进行）：
    // 撤掉处理标记，后面的扫描接着处理这张横幅（trailingBanner 只找没标记的）
    if (r === 'soft') delete el.dataset.zcodeproAc;
    else if (r === 'turn-running' || r === 'stale' || r === 'rejected' || r === 'not-active') el.dataset.zcodeproAc = 'skip';
  } finally {
    inflight = false;
  }
}

// 截断续写：回合正常结束但收尾像是被掐断（代码围栏未闭合或以省略号收尾）。
// 只看当前打开的会话——界面外会话读不到行，发现不了截断（设置页说明里写了）。
// 额度单独一份（每会话 3 次），不占失败后继续的次数。
async function truncationTick() {
  if (inflight || Date.now() < rescueUntil) return;
  const target = brokenTail();
  if (!target) return;
  const sid = activeSessionId();
  if (!sid) return;
  inflight = true;
  try {
    const cfg = await getConfig();
    if (cfg.enabled === false) return;
    const want = truncationTextFor(cfg.truncationContinueText);
    const r = await attemptContinue({ sessionId: sid, kind: 'truncation', failedAt: '', text: want, el: target.el });
    if (r === 'turn-running' || r === 'stale' || r === 'rejected') target.el.dataset.zcodeproAc = 'skip';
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
// 失败条目的处理时刻（sessionId:failedAt → 毫秒）。用时间戳而不是布尔集合：
// 继续发出去但无头进程没跑起来时不会产生新的 failedAt，永久集合会让这个会话
// 再也不会被重试；超过 RESEND_AFTER_MS 允许再处理一次
const failedShownAt = new Map();
// 永久性错误（用量用完、认证失败…）已经弹过卡的失败（permanent:sessionId:failedAt）。
// 这类失败要等会话跑完新回合才会从宿主清单里消失，配额到几天后才恢复，期间每过
// 10 分钟重发窗口又弹一张同样的卡只是打扰（2026-12-06：同一个用量上限错误弹了三张）。
// 本页生命周期内同一次失败只弹一张，刷新页面后重新算
const permanentShown = new Set();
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
// 已经记过“用户正在输入，先不切”的那些失败（sessionId:failedAt）：记录只留最近 200 条，
// 看门狗每 60 秒一轮，每一轮都记会把别的记录挤掉
const typingNoted = new Set();
const lastReset = new Map(); // sessionId -> 已归零的那个走完回合的时间（避免每轮重复归零）
const stuckQueue = [];
let stuckCard = null; // 正在显示或排队中的无响应卡片（showCornerCard 返回的句柄）
let stuckCardTask = null; // 那张卡对应的队列条目
// 救援进行中Until：期间横幅规则暂停，避免它和救援动作同时起两路继续
let rescueUntil = 0;
// 宿主明确拒绝过继续（会话用的是 Start Plan、权限模式不支持、找不到 CLI…）、
// 或继续发出后会话根本没跑回合的会话。再发也是同样的结果，本页生命周期内不再
// 自动重发（卡片上的“继续”仍可手动再试）；会话跑完新回合说明情况变了
//（比如换了供应商），届时移出
const rejectedSessions = new Set();
// rejectedSessions 里卡片是因为“会话不在窗口里”弹的那些（只能在窗口里继续的会话）：
// 用户之后切到这个会话时，限制不再成立，自动继续可以接着做
const inPageAway = new Set();

// 上面两种情况弹的卡：失败原因 + 宿主给的原因和办法，全文显示（不截到 60 字）。
// 这张卡不跟着失败条目消失：等用户处理，会话自己跑完新回合才撤。
// reason 为空时说明里只放错误原文（继续发出后没跑回合的那张卡就是这样：标题已经说清
// “没接上”，再补一段解释只是把卡撑长）
// inPage：这个会话只能在窗口里继续（Start Plan），卡片上的“继续”走窗口内发送
function cardForRejected(sessionId, f, reason = '', inPage = false) {
  const L = t();
  rejectedSessions.add(sessionId);
  // 失败原因不截：这张卡标了 fullMsg，说明里要放完整原文。以前这里先 slice(0, 60)
  // 再交给 fullMsg，卡片上的错误原文照样是半截（[1308][...][2026120），读不出信息
  const raw = String(f.message || '');
  stuckQueue.push({
    ...f,
    taskId: `rejected:${sessionId}`,
    failedMsg: raw ? (reason ? raw + L.acCardPartSep + reason : raw) : reason,
    fullMsg: true,
    sticky: true,
    shownAt: Date.now(),
    ...(inPage ? { inPage: true } : {}),
  });
}

// 把无响应的任务续上：能切到目标会话就先停掉它悬着的回合，再走宿主的无头继续
// （--resume -p）——不碰输入框，不会和别的继续动作叠“继续”。会话只能在窗口里继续时
// （Start Plan，宿主拒绝无头继续）例外：上面已经切到它了，就在它的输入框里发。
// 返回 { ok }；没续上时带 reason（卡片上原样显示）
async function rescueStuck(task) {
  rescueUntil = Date.now() + 30000;
  const switched = switchToTask(task.sessionId);
  if (switched) {
    await sleep(800);
    const stop = document.querySelector(STOP_SEL);
    if (stop) {
      stop.click();
      await sleep(3000);
    }
  }
  const cfg = await getConfig();
  const text = continueTextFor(cfg.continueText);
  const r = await rpc('/ac-continue', { method: 'POST', body: { sessionId: task.sessionId, text } }).catch(() => null);
  if (!r || !r.ok) {
    rescueUntil = 0;
    if (r && r.inPage) {
      const s = await sendInPage(task.sessionId, text);
      if (s.ok) {
        logEntry({ sessionId: task.sessionId, kind: 'stall', path: 'in-page', result: 'sent (卡片按钮)' });
        return { ok: true };
      }
      const why = s.reason === 'not-active' ? t().acInPageSwitchFailed
        : s.reason === 'draft' ? t().acInPageDraft
          : t().acInPageSendFailed;
      return { ok: false, reason: why };
    }
    return { ok: false, reason: (r && r.code && errText(r)) || '' };
  }
  logEntry({ sessionId: task.sessionId, kind: 'stall', path: 'headless', result: 'sent (手动点继续)' });
  refreshRow(task.sessionId);
  return { ok: true };
}

// 当前打开会话的 id：侧栏选中行的 data-task-item-key 形如
// “/path/to/project/:session_xxx”，最后一个冒号后面就是会话号
function activeSessionId() {
  const key = document.querySelector('[data-task-item-key].bg-selected')?.getAttribute('data-task-item-key') || '';
  return key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key;
}

// 切到任务所在的会话：侧栏行直接点；虚拟列表没渲染出该行时返回 false（留在当前视图）
function switchToTask(sessionId) {
  const row = document.querySelector(`[data-testid="task-item-${sessionId}"]`);
  if (!row) return false;
  row.click();
  return true;
}

// 侧栏里有没有渲染出这个会话的行（虚拟列表只渲染看得见的那一段）
function taskRowRendered(sessionId) {
  return Boolean(document.querySelector(`[data-testid="task-item-${sessionId}"]`));
}

// 切到目标会话，等界面真的切过去：固定等一段不够稳（机器慢时切会话要一秒以上，等不够就
// 当成“没切过去”），每 200 毫秒看一次，最多等 3 秒。返回当前打开的是不是目标会话——
// 侧栏行没渲染出来、或者等满了 3 秒还没切过去，都返回 false
async function switchAndWait(sessionId) {
  if (!switchToTask(sessionId)) return false;
  for (let i = 0; i < 15 && activeSessionId() !== sessionId; i += 1) await sleep(200);
  return activeSessionId() === sessionId;
}

// 用户最近一次按键的时刻。自动切会话之前先看它：正在输入时不切——切过去的一两秒里按键会
// 落进另一个会话的输入框，既打断输入，也会让那边的“继续”因为输入框里有内容而发不出去。
// 停止按键满 3 秒才算输入完一段
let lastKeyAt = 0;
document.addEventListener('keydown', () => { lastKeyAt = Date.now(); }, true);
const TYPING_QUIET_MS = 3000;

// 任务的人类可读名字：侧栏行里的标题元素；行没渲染时退回会话号。
// 不能直接取整行的 textContent：它把行内各段文字直接拼起来，没有换行，而行里
// 标题可能出现两处（2026-12-06 实测：截图上的名字是完整标题后面又跟了标题前
// 6 个字，正好是“首 30 字”从第二份标题里截出来的）。先取带 truncate 的标题元素，
// 取不到再退回可见文本的首行
function taskTitle(sessionId) {
  const row = document.querySelector(`[data-testid="task-item-${sessionId}"]`);
  if (!row) return String(sessionId).slice(0, 20) + '…';
  const tEl = row.querySelector('[class*="truncate"]');
  const text = ((tEl ? tEl.textContent : (row.innerText || '').split('\n')[0]) || '').trim();
  if (!text) return String(sessionId).slice(0, 20) + '…';
  // 卡片上放得下的长度；截短时加省略号，让人看出是缩短而不是名字本身长这样
  return text.length > 30 ? text.slice(0, 30) + '…' : text;
}

function dequeueStuck(task) {
  const i = stuckQueue.indexOf(task);
  if (i >= 0) stuckQueue.splice(i, 1);
}

// 卡片上的“继续”给只能在窗口里继续的会话用：切到那个会话，再在它的输入框里发。
// 成功返回空串；没发成返回要在卡片上显示的原因
async function continueInPageFromCard(task, text) {
  // 没发成的几种结果都记一条自动继续记录：卡片上的按钮点下去之后，界面上只换了一行说明，
  // 或者卡片直接关掉，留不下别的线索；之后想知道“点了继续为什么没动”只能靠记录
  //（卡死看门狗那条路没发成时也记）
  const note = (result) => logEntry({ sessionId: task.sessionId, kind: 'failure', path: 'in-page', result });
  // 侧栏是虚拟列表，目标行没渲染出来就切不过去
  if (!(await switchAndWait(task.sessionId))) {
    note('card: 点了卡片上的“继续”，3 秒内没有切到这个会话，没有发送');
    return t().acInPageSwitchFailed;
  }
  // 带失败时间的卡片（失败会话）：切过去之后横幅那条路可能已经把这次失败后继续出去了，
  // 不再发第二遍；发成功后记下这次失败已发，横幅和卡死两条路也不会再发一遍
  const failedAt = typeof task.failedAt === 'string' ? task.failedAt : '';
  if (failedAt) {
    const st = await fetchState();
    if (st && (st.sessions[task.sessionId] || {}).sentFor === failedAt) {
      // 限制和卡片由发出的一方撤掉，这里只需按成功处理
      rejectedSessions.delete(task.sessionId);
      inPageAway.delete(task.sessionId);
      return '';
    }
  }
  const r = await sendInPage(task.sessionId, text);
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
  if (r.reason === 'draft') {
    note('card: 点了卡片上的“继续”，输入框里有没发出去的内容，没有替他发送');
    return t().acInPageDraft;
  }
  note(`error: 点了卡片上的“继续”，窗口内发送没成功（${r.reason}）`);
  return t().acInPageSendFailed;
}

// 会话不在窗口里时自动切过去发“继续”，发完按设置切回原来打开的会话（卡死看门狗那条路用）。
// 返回 'typing'（用户正在输入，这一轮没切，也没弹卡片）/ 'done'（切过去发了，或者没发成：
// 该记的、该弹的卡片都处理完了）/ 'card'（没能切过去，调用方弹“会话不在窗口里”的卡片）
async function continueInPageBySwitch(f, { text, failures, cfg, key }) {
  const sid = f.sessionId;
  if (Date.now() - lastKeyAt < TYPING_QUIET_MS) {
    if (!typingNoted.has(key)) {
      typingNoted.add(key);
      logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: 'skip: 用户正在输入，先不切到这个会话，下一轮再看' });
    }
    return 'typing';
  }
  const prev = activeSessionId();
  // 切会话、写入和点击的这几秒里挡住横幅那条路，免得它也来处理当前打开的会话
  inflight = true;
  let switched = false;
  let s = 'soft';
  let reason = '';
  try {
    switched = await switchAndWait(sid);
    if (switched) {
      const r = await sendInPage(sid, text);
      reason = r.reason || '';
      s = await settleInPage(r, {
        sessionId: sid,
        failedAt: f.failedAt,
        kind: 'banner',
        // 弹卡片时写上失败原因（日志里记的那句），和横幅那条路的卡片一个样子
        bannerText: String(f.message || ''),
        note: `安静 ${Math.round((f.quietSec ?? 0) / 60)} 分, 第 ${failures + 1} 次，自动切到会话窗口发送`,
      });
    }
  } finally {
    inflight = false;
  }
  // 这次失败按处理过算：重发窗口（10 分钟）内不再为它切换。有回合在跑、输入框里有草稿、
  // 没发成，都算处理过——否则每 60 秒切一次、什么都没发成。只有“另一次窗口内发送正在进行”
  // 除外，那是碰巧撞上了
  failedShownAt.set(key, Date.now());
  if (s === 'soft' && reason === 'busy') failedShownAt.delete(key);
  if (!switched) {
    logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: 'card: 点了侧栏行，3 秒内没有切到这个会话' });
  } else if (reason === 'draft') {
    // 输入框里有用户没发出去的内容，没有发送。用户没在看这个会话，弹卡片告诉他
    logEntry({ sessionId: sid, kind: 'failure', path: 'in-page', result: 'card: 输入框里有没发出去的内容，没有替他发送' });
    cardForRejected(sid, f, t().acInPageDraft, true);
    showNextStuckCard();
  }
  // 发完切回原来打开的会话：设置里开了、刚才真的切过去了、用户这会儿还停在目标会话上
  // （他已经自己点到别处时不拉回来）。发成功时先等界面接住这次发送（回合开始后停止按钮
  // 出现），最多等 2 秒
  if (switched && cfg.inPageSwitchBack !== false && prev && prev !== sid) {
    if (s === 'sent') {
      for (let i = 0; i < 10 && !document.querySelector(STOP_SEL); i += 1) await sleep(200);
    }
    if (activeSessionId() === sid && !(await switchAndWait(prev))) {
      logEntry({ sessionId: prev, kind: 'failure', path: 'in-page', result: 'switch-back: 发完没能切回原来打开的会话' });
    }
  }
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
      if (i === 0 && stuckCard) removedCurrent = true;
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
  const title = taskTitle(task.sessionId);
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
      title: taskTitle(task.sessionId),
      mins: String(mins),
      msg: msgText,
    }, ['title', 'msg'])
    : null;
  const desc = task.failedMsg ? rich.map((p) => p.text).join('') : stuckDesc(task, mins);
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
      // 右上角 × 关的：用户见过并关掉了，永久性错误记下“这条报过了”。被“继续”按钮或
      // 自动清理带走的（任务已经出队）不算用户确认过，不记
      const dismissed = stuckQueue.includes(task);
      dequeueStuck(task);
      // 永久性错误的卡片重试也不会好，宿主的失败清单又要等会话跑完新回合才消失
      //（用量上限那种要等好几个小时），不记的话重载页面、重启 ZCode 后又弹一张一样的。
      // 次数到上限、继续发不出去那两种不记：原因可能是一时的，重开之后还该再试一次
      if (dismissed && task.permanent && task.failedAt) markAcked(task.sessionId, task.failedAt);
      // × 关的卡片没有人接着弹下一张（按钮里关卡片走的是 closeStuckCard，它会安排）：
      // 这里补上，等这次关闭处理完再调，和“知道了”一样 500 毫秒后弹出下一张
      if (dismissed) setTimeout(() => closeStuckCard(self), 0);
    },
    actions: [
      // 卡片留着：看完任务再决定“继续”还是“知道了”
      { label: L.acCardJump, onClick: () => switchToTask(task.sessionId) },
      // permanent 的条目不给“继续”：点了它照样会起一个回合，额度没恢复前必然再失败一次
      ...(task.permanent ? [] : [{
        label: L.acCardContinue,
        primary: true,
        onClick: (card, btn) => {
          btn.disabled = true;
          if (task.failedMsg) {
            void (async () => {
              const cfg = await getConfig();
              // 只能在会话窗口里继续的会话（Start Plan）：切到那个会话，在它的输入框里发
              if (task.inPage) {
                const why = await continueInPageFromCard(task, continueTextFor(cfg.continueText));
                if (why) { btn.disabled = false; card.setDesc(why); }
                else { dequeueStuck(task); closeStuckCard(card); }
                return;
              }
              // 其它失败会话：走无头继续，不切界面
              const r = await rpc('/ac-continue', { method: 'POST', body: { sessionId: task.sessionId, text: continueTextFor(cfg.continueText) } });
              if (r.ok) {
                logEntry({ sessionId: task.sessionId, kind: 'failure', path: 'headless', result: 'sent (卡片按钮)' });
                refreshRow(task.sessionId);
                dequeueStuck(task);
                closeStuckCard(card);
              } else {
                btn.disabled = false;
                card.setDesc(L.acCardContinueStartFailed + (errText(r) || 'unknown'));
              }
            })();
            return;
          }
          void (async () => {
            const r = await rescueStuck(task);
            if (r.ok) {
              dequeueStuck(task);
              closeStuckCard(card);
            } else {
              btn.disabled = false;
              // 宿主给了原因（比如这个会话用的是 Start Plan）就原样显示，没有响应才用通用提示
              card.setDesc(r.reason || L.acCardHeadlessFailed);
            }
          })();
        },
      }]),
      {
        label: L.acCardDismiss,
        onClick: () => {
          // 用户明确点了“知道了”：永久性错误的这张记下“这条报过了”，重载、重启后不再弹。
          // 次数到上限、继续发不出去那两种不记：原因可能是一时的，重开之后还该再试一次
          if (task.permanent && task.failedAt) markAcked(task.sessionId, task.failedAt);
          dequeueStuck(task);
          closeStuckCard();
        },
      },
    ],
  });
}

async function stuckTick() {
  const res = await rpc('/ac-stuck');
  if (!res.ok || !Array.isArray(res.tasks)) return;
  const cfg = await getConfig();
  if (cfg.enabled === false) return;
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
    // 任务悬空够久、且会话也确实没动静才算无响应（会话在动 = 已救活/在跑，过滤诈尸）
    if (task.ageSec < threshold || (task.silenceSec ?? 0) < threshold || stuckShown.has(task.taskId)) continue;
    stuckShown.add(task.taskId);
    const kind = task.kind || 'terminal';
    // 同一会话的任务合并进一张卡：一个会话只需要用户做一个决定
    let entry = stuckQueue.find((q) => !q.failedMsg && q.sessionId === task.sessionId);
    if (!entry) {
      entry = { sessionId: task.sessionId, taskIds: [], tasks: [], kinds: [], ageSec: 0 };
      stuckQueue.push(entry);
    }
    entry.taskIds.push(task.taskId);
    entry.tasks.push(task);
    if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
    entry.ageSec = Math.max(entry.ageSec, task.ageSec);
  }
  // 失败会话：安静时间够久就按节奏档继续，默认走宿主的无头继续（--resume -p），
  // 不碰桌面界面，手机端/后台等视图外会话同样适用；只能在窗口里继续的会话
  // （Start Plan）例外，见下面。子代理会话由父会话自己善后。
  // 计数交给宿主的状态文件（按会话的连续失败次数），同一次失败只发一次；
  // 到上限、或永久性错误时改为弹卡交还用户。
  const { startSec } = rhythmOf(cfg);
  for (const f of (Array.isArray(res.failed) ? res.failed : [])) {
    // key 带上处理时刻：同一次失败（failedAt 不变）在重发窗口过去后要能再处理一次，
    // 否则继续发出但进程没跑起来的会话在本页生命周期里再也不会重试
    const baseKey = `${f.sessionId}:${f.failedAt}`;
    const lastHandled = failedShownAt.get(baseKey) || 0;
    if (Date.now() - lastHandled < RESEND_AFTER_MS) continue;
    const key = baseKey;
    if (String(f.sessionId).includes('subagent')) continue;
    // 用户主动停掉 / 系统取消：不是故障，不该弹卡也不该继续
    if (isCancelled(f.message || '')) {
      failedShownAt.set(key, Date.now());
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'headless', result: `skip: 已取消 ${String(f.message || '')}` });
      continue;
    }
    // 永久性错误（认证、余额、模型不存在）：自动续也没用，当场弹一次卡。
    // 三种情况不弹：
    // 1. 同一次失败已经报过了（横幅那条路判掉时记过，或本页已经弹过一张）；
    //    这类错误在会话跑完新回合之前一直留在清单里，用量上限那种要等几天才恢复，
    //    每过 10 分钟重发窗口又弹一张一样的卡只是打扰
    // 2. 失败之后这个会话又起过回合：用户换了模型、自己续上了，或者别的路已经继续，
    //    这时会话已经在跑，再弹卡是错的（2026-12-06 实测：22:59:43 失败，22:59:53
    //    用户换模型，22:59:56 新回合开跑，23:00:11 看门狗仍弹了卡）
    // 3. 当前有回合在跑（这个会话正开在窗口里时能看到停止按钮）
    if (isPermanent(f.message || '', cfg) || isPermanentStatus(f.statusCode)) {
      failedShownAt.set(key, Date.now());
      // 失败之后又起过回合：两个时间都取自同一份运行日志，不用留余量；留了反而会把
      // “失败的那次回合自己”（turn.started 就在失败前几秒）当成新回合
      const startedAfter = (Array.isArray(res.started) ? res.started : [])
        .find((s) => s && s.sessionId === f.sessionId
          && Date.parse(s.startedAt) > Date.parse(f.failedAt));
      const running = activeSessionId() === f.sessionId && Boolean(document.querySelector(STOP_SEL));
      if (isPermanentHandled(f.sessionId, f.failedAt)) {
        continue; // 已经报过，不再弹
      }
      if (startedAfter || running) {
        notePermanentHandled(f.sessionId, f.failedAt);
        logEntry({
          sessionId: f.sessionId,
          kind: 'failure',
          path: 'headless',
          result: `skip: 重试也不会好的错误，但失败后会话已在跑回合（${startedAfter ? '新回合 ' + startedAfter.startedAt : '当前有回合在跑'}）`,
        });
        continue;
      }
      permanentShown.add(`permanent:${baseKey}`);
      permanentNotedAt.set(f.sessionId, Date.now());
      // permanent：重试也不会好（用量上限、认证失败…）。卡片上不画“继续”——那个按钮
      // 照样会起一个回合，再撞一次同样的墙，只在界面上多出一张新的失败卡
      stuckQueue.push({ ...f, taskId: key, failedMsg: f.message || '', permanent: true });
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'headless', result: `card: 重试也不会好，弹卡说明原因 ${String(f.message || '')}` });
      continue;
    }
    const state = await fetchState();
    if (!state) continue;
    const rec = state.sessions[f.sessionId] || {};
    // 「这次失败已经发过」只在继续确实产生了新回合时才算数。
    // 无头进程启动后立刻退出（供应商解析失败、CLI 参数变了）不会产生新的
    // turn.failed，failedAt 一直不变，只按它判重会让这个会话永远不再重试
    // （2026-12-05 实测：08:10 发出后进程没跑起来，09:57 重启后仍在跳过）。
    // 加一道时间判定：距上次发送超过重试窗口就允许再发。
    const sentAtMs = Number(rec.lastAt) || 0;
    const staleSent = sentAtMs > 0 && (Date.now() - sentAtMs) > RESEND_AFTER_MS;
    if (rec.sentFor === f.failedAt && !staleSent) continue; // 这次失败已经发过
    const failures = Number(rec.failures) || 0;
    const unlimited = state.unlimited.includes(f.sessionId);
    // 只能在会话窗口里继续的会话（Start Plan）：另起进程一个回合都不跑。会话正开着就
    // 在它的输入框里发；不在窗口里时，设置里开了自动切换就切过去发、发完切回来，没开就
    // 弹卡片，卡片上的“继续”会切过去再发。
    // 宿主在失败清单里给每个失败会话标了 inPage：这个会话第一次失败时状态文件里
    // 还没有它，/ac-state 的清单里查不到
    // 和横幅那条路一样：“繁忙”一直继续（不计次数、每次只等起步时间），其它失败照常计次数
    const inPageOnly = state.inPage.includes(f.sessionId) || f.inPage === true;
    // 宿主拒绝过这个会话的继续（或继续发出后没跑回合）：本页内不再自动重发，
    // 卡片已经交给用户了。
    // 例外：只能在窗口里继续的会话，卡片是因为“当时它不在窗口里”弹的，而现在用户正开着它
    // ——这个限制不再成立，接着在窗口里发（发成功后卡片撤掉）。设置里开了自动切换时，
    // 用户没开着它也一样：能替他切过去发
    const awayCard = inPageOnly && inPageAway.has(f.sessionId);
    const canAutoSwitch = inPageOnly && cfg.inPageAutoSwitch !== false && taskRowRendered(f.sessionId);
    if (rejectedSessions.has(f.sessionId)
      && !(awayCard && (activeSessionId() === f.sessionId || canAutoSwitch))) continue;
    const endless = inPageOnly && isBusy(f.message);
    const noCaps = inPageOnly ? endless : unlimited;
    // 安静现有多少秒由宿主给（quietSec）：失败后晚到的事件只把时间往后推，不作废
    const waitSec = Math.max(startSec, Math.round((endless ? startSec * 1000 : delayFor(failures + 1, cfg)) / 1000));
    if ((f.quietSec ?? 0) < waitSec) continue; // 还没安静够，下轮再看（不记时刻）
    if (!noCaps && failures >= (cfg.maxConsecutive || DEFAULTS.maxConsecutive)) {
      failedShownAt.set(key, Date.now());
      stuckQueue.push({ ...f, taskId: key, failedMsg: f.message || '', ...(inPageOnly ? { inPage: true } : {}) });
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: inPageOnly ? 'in-page' : 'headless', result: `card: 连续失败 ${failures} 次到上限` });
      continue;
    }
    if (!noCaps && state.stamps.length >= HOURLY_LIMIT) {
      failedShownAt.set(key, Date.now());
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: inPageOnly ? 'in-page' : 'headless', result: `hourly-cap: 1 小时 ${state.stamps.length} 次` });
      continue;
    }
    const text = continueTextFor(cfg.continueText);
    if (inPageOnly) {
      if (activeSessionId() !== f.sessionId) {
        // 设置里开了自动切换：切过去发，发完切回来（continueInPageBySwitch）。它管不了的情况
        // 留在下面弹卡片——设置里关着；侧栏里没渲染出这个会话的行（虚拟列表）；这个会话
        // 已经有一张别的原因的卡片在用户手上（点了发送没跑回合、没发成、输入框里有草稿）。
        // 横幅那条路正在处理当前打开的会话时，这一轮先不动，下一轮再看
        const handedOver = rejectedSessions.has(f.sessionId) && !awayCard;
        if (canAutoSwitch && !handedOver) {
          if (inflight) continue;
          if ((await continueInPageBySwitch(f, { text, failures, cfg, key })) !== 'card') continue;
        }
        // 会话不在窗口里，也没能自动切过去：弹卡片交还用户（一次失败只弹一张：卡片还在
        // 或用户已经关掉，都不再重复弹）
        if (rejectedSessions.has(f.sessionId)) continue;
        failedShownAt.set(key, Date.now());
        logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'in-page', result: 'card: 会话不在窗口里，继续不了' });
        inPageAway.add(f.sessionId);
        cardForRejected(f.sessionId, f, t().acInPageReason, true);
        showNextStuckCard();
        continue;
      }
      // 横幅那条路正在处理当前打开的会话（它等待期间 inflight 一直为真）：这边不插手，
      // 免得同一次失败在输入框里发两遍
      if (inflight) continue;
      // 写入和点击的这一两秒里挡住横幅那条路，同上
      inflight = true;
      let s = 'soft';
      try {
        const r = await sendInPage(f.sessionId, text);
        s = await settleInPage(r, {
          sessionId: f.sessionId,
          failedAt: f.failedAt,
          kind: 'banner',
          // 弹卡片时写上失败原因（日志里记的那句），和横幅那条路的卡片一个样子
          bannerText: String(f.message || ''),
          note: `安静 ${Math.round((f.quietSec ?? 0) / 60)} 分, 第 ${failures + 1} 次，在会话窗口里发送`,
        });
      } finally {
        inflight = false;
      }
      failedShownAt.set(key, Date.now());
      if (s === 'soft') failedShownAt.delete(key); // 有回合在跑 / 用户在写草稿：下轮再看
      continue;
    }
    failedShownAt.set(key, Date.now());
    const r = await rpc('/ac-continue', { method: 'POST', body: { sessionId: f.sessionId, text } }).catch(() => null);
    if (r && r.ok) {
      await rpc('/ac-state', {
        method: 'POST',
        body: { op: 'record-send', sessionId: f.sessionId, kind: 'failure', failedAt: f.failedAt },
      }).catch(() => { /* 计数失败不撤销已发出的继续 */ });
      logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'headless', result: `sent (安静 ${Math.round((f.quietSec ?? 0) / 60)} 分, 第 ${failures + 1} 次)` });
      refreshRow(f.sessionId);
      // 继续发出后核对会话是否真的跑起来了（不阻塞本轮扫描）。无头进程启动后
      // 立刻退出的情况不产生新的失败条目，只看 failedAt 会一直以为“已经发过”，
      // 每个重发窗口原地再发一次、界面上什么都没有
      const sentAt = Date.now();
      void (async () => {
        if ((await verifyContinue(f.sessionId, sentAt, f.failedAt)) !== 'no-turn') return;
        await rpc('/ac-state', {
          method: 'POST',
          body: { op: 'record-send', sessionId: f.sessionId, kind: 'failure', failedAt: '' },
        }).catch(() => { /* 记录失败不影响弹卡 */ });
        logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'headless', result: 'no-turn: 发出后 90 秒内没有回合事件' });
        cardForRejected(f.sessionId, f);
        showNextStuckCard();
      })();
    } else {
      // 宿主带错误码的明确拒绝（这个会话用的是 Start Plan、权限模式不支持、找不到
      // CLI）：不是瞬时故障，再试同样会被拒。弹一张写清原因和办法的卡，本页内不再
      // 自动重发——之前这种会话每次都是“发出去了”，其实一个回合都没跑
      const reason = (r && errText(r)) || 'ac-continue failed';
      if (r && r.code) {
        // 宿主说这个会话只能在窗口里继续：卡片上的“继续”走窗口内发送，原因用界面语言
        const why = r.inPage ? t().acInPageReason : reason;
        cardForRejected(f.sessionId, f, why, r.inPage === true);
        logEntry({ sessionId: f.sessionId, kind: 'failure', path: r.inPage ? 'in-page' : 'headless', result: `card: 宿主拒绝继续 ${why}` });
      } else {
        // 宿主没响应（没起来、请求断了）：这种情况过一会儿可能自己就好了，到重发
        // 窗口再试；这次先弹卡留个记录，别让界面上什么都没有
        stuckQueue.push({ ...f, taskId: key, failedMsg: reason });
        logEntry({ sessionId: f.sessionId, kind: 'failure', path: 'headless', result: `card: 继续发不出去 ${reason}` });
      }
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
  window.addEventListener('zcodepro:config-changed', () => { cachedAt = 0; });
  // 先把“点过知道了”的失败读回来再开始扫：不然启动后第一次 stuckTick 会为
  // 已经确认过的失败再弹一张卡（宿主清单里的条目要等会话跑完新回合才消失）。
  // 读失败也照常起定时器，下一轮立刻重读
  void loadAckedFailures().catch(() => { /* 读不到就在下一轮扫描时再读 */ });
  setInterval(() => { tick().catch(() => { /* 单次巡检失败不影响后续 */ }); }, SCAN_MS);
  setInterval(() => { truncationTick().catch(() => { /* 同上 */ }); }, SCAN_MS);
  setInterval(() => { stuckTick().catch(() => { /* 单次扫描失败不影响后续 */ }); }, STUCK_POLL_MS);
}
