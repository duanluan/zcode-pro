// 自动继续的配置收窄与旧键迁移：从 helper.mjs 里抽出来的纯函数，方便单测。
// helper.mjs 是宿主入口（被 main 拉起），单测直接 import 会连带起服务，所以这一块
// 单独成文件；helper.mjs 只做 import 与调用，行为保持一致。

export const clampInt = (v, min, max, dflt) => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
};

// 老代码的默认等待（120 秒、每次 ×1.3）：老配置没写过等待参数时，实际行为就是它
const LEGACY_DEFAULT_START_SEC = 120;
const LEGACY_DEFAULT_FACTOR = 1.3;

// 继续节奏的预设档：每档就是一组「起步等待 + 增长倍数」；custom 用用户填的两个数。
// 注入层 auto-continue.js 里有同一份（不跨层依赖），改这里要同步改那里
export const AUTO_CONTINUE_RHYTHMS = {
  fast: { startSec: 30, factor: 1.5 },
  standard: { startSec: 120, factor: 1.5 },
  safe: { startSec: 300, factor: 2 },
};

// 已知键按类型收窄：文件缺失/键非法 → 跳过该项，由消费方回默认
export function sanitizeAutoContinueConfig(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw.continueText === 'string') out.continueText = raw.continueText.slice(0, 2000);
  if (typeof raw.truncationContinueText === 'string') out.truncationContinueText = raw.truncationContinueText.slice(0, 2000);
  // 继续节奏：三档预设或 custom；custom 的两个数单独存，切走再切回不丢
  if (typeof raw.rhythm === 'string' && ['fast', 'standard', 'safe', 'custom'].includes(raw.rhythm)) {
    out.rhythm = raw.rhythm;
  }
  if (raw.custom && typeof raw.custom === 'object') {
    const f = typeof raw.custom.factor === 'number' ? raw.custom.factor : Number(raw.custom.factor);
    out.custom = {
      startSec: clampInt(raw.custom.startSec, 0, 3600, 120),
      factor: Number.isFinite(f) ? Math.min(10, Math.max(1, Math.round(f * 100) / 100)) : 1.3,
    };
  }
  if (raw.maxConsecutive !== undefined) out.maxConsecutive = clampInt(raw.maxConsecutive, 1, 20, 5);
  if (raw.stuckAfterMin !== undefined) out.stuckAfterMin = clampInt(raw.stuckAfterMin, 5, 720, 30);
  // 只能在会话窗口里继续的会话（Start Plan）不在窗口里时：自动切过去发，还是弹卡片交给用户；
  // 自动切过去发完之后要不要切回原来正在看的会话。只收布尔值，没存过的键由注入层取默认值
  if (typeof raw.inPageAutoSwitch === 'boolean') out.inPageAutoSwitch = raw.inPageAutoSwitch;
  if (typeof raw.inPageSwitchBack === 'boolean') out.inPageSwitchBack = raw.inPageSwitchBack;
  // 窗口内发送前等输入框稳定的最短时间（毫秒，默认 800）：只能在窗口里继续的会话切过去之后，
  // 读写输入框之前至少等这么久。机器慢时在配置文件里改大；0 到 30 秒之间。
  // 只认数字和数字字符串：null、空白不当成 0（那是“没配置”，按默认值）
  const settleRaw = raw.inPageSettleMs;
  if (typeof settleRaw === 'number' || (typeof settleRaw === 'string' && settleRaw.trim() !== '')) {
    out.inPageSettleMs = clampInt(settleRaw, 0, 30000, 800);
  }
  // 关键词只追加，不整份覆盖：代码里的默认表跟着版本走，用户加的留在磁盘
  if (Array.isArray(raw.extraPermanentPatterns)) {
    out.extraPermanentPatterns = raw.extraPermanentPatterns.filter((x) => typeof x === 'string').slice(0, 200);
  }
  return out;
}

// 旧配置一次性迁移：老版本的 maxRetries / continueDelaySec / continueDelayFactor /
// failedAfterMin 合成「自定义」节奏档，行为保持不变；已无人读取的键（cooldownBaseSec、
// transientPatterns）与整份关键词快照（旧 permanentPatterns）删掉。
// 返回 { cfg, changed }：changed 表示要不要落盘（改前留 .bak）
//
// 关键一点：老配置常常根本没写过 continueDelaySec / continueDelayFactor，旧的实际等待
// 来自当时的代码默认值（120 秒 ×1.3）。这种情况下也一律落成「自定义 120 / 1.3」，
// 否则会静默变成标准档的 ×1.5，退避节奏和以前不一样（ADR 0006 承诺行为不变）
export function migrateAutoContinueConfig(saved) {
  if (!saved || typeof saved !== 'object') return { cfg: saved, changed: false };
  const legacyKeys = ['maxRetries', 'continueDelaySec', 'continueDelayFactor', 'failedAfterMin', 'cooldownBaseSec', 'transientPatterns', 'permanentPatterns'];
  const hasLegacy = legacyKeys.some((k) => k in saved);
  if (!hasLegacy) return { cfg: saved, changed: false };
  const cfg = { ...saved };
  // 老参数映射成自定义档；没写过就取当时的代码默认（120 秒 ×1.3）
  const startSec = Number(cfg.continueDelaySec);
  const factor = Number(cfg.continueDelayFactor);
  cfg.rhythm = 'custom';
  cfg.custom = {
    startSec: Number.isFinite(startSec) && 'continueDelaySec' in cfg
      ? Math.min(3600, Math.max(0, Math.round(startSec)))
      : LEGACY_DEFAULT_START_SEC,
    factor: Number.isFinite(factor) && 'continueDelayFactor' in cfg
      ? Math.min(10, Math.max(1, Math.round(factor * 100) / 100))
      : LEGACY_DEFAULT_FACTOR,
  };
  if (cfg.maxConsecutive === undefined && Number.isFinite(Number(cfg.maxRetries))) {
    // 老上限是「30 分钟窗口内次数」，新语义是「同一会话连续失败次数」，含义不同，
    // 不照搬数值：只在老值明显小于新默认时取老值，其余用新默认 5
    const old = Number(cfg.maxRetries);
    cfg.maxConsecutive = old >= 1 && old <= 3 ? Math.round(old) : 5;
  }
  for (const k of legacyKeys) delete cfg[k];
  return { cfg, changed: true };
}
