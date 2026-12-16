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

// 现在的默认等待：起步 30 秒、每次 ×1.2。设置页的初始值、宿主收窄和合并配置时缺了这一项，都按它补
export const DEFAULT_START_SEC = 30;
export const DEFAULT_FACTOR = 1.2;

// 1.14.0 的“继续节奏”预设档：每档就是一组「起步等待 + 增长倍数」。预设已经去掉，设置页直接
// 填这两个数；老配置里还存着档位名时，按那一档的数字换算（见 migrateAutoContinueConfig）
const LEGACY_RHYTHMS = {
  fast: { startSec: 30, factor: 1.5 },
  standard: { startSec: 120, factor: 1.5 },
  safe: { startSec: 300, factor: 2 },
};

// 已知键按类型收窄：文件缺失/键非法 → 跳过该项，由消费方回默认
// 整数键的收窄：只认数字和非空白的数字字符串，别的（null、空串、布尔值、对象）算“没配置”，
// 返回 undefined，调用方跳过这个键——保存时于是回落到磁盘上的旧值，读的时候由注入层取默认值。
// 以前这些值先被 Number() 变成 0、再被收窄到下限：设置页输入框清空后存进来的空值，会让
// “重试等待”这类设置悄悄变成最小值（实测 resendAfterMin: '' 存成了 1 分钟）。
// 非数字的字符串（'abc'）仍按默认值收窄，和以前一样
const optionalInt = (v, min, max, dflt) => {
  if (typeof v !== 'number' && !(typeof v === 'string' && v.trim() !== '')) return undefined;
  return clampInt(v, min, max, dflt);
};

export function sanitizeAutoContinueConfig(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw.continueText === 'string') out.continueText = raw.continueText.slice(0, 2000);
  if (typeof raw.truncationContinueText === 'string') out.truncationContinueText = raw.truncationContinueText.slice(0, 2000);
  // 等待的两个数字：起步等待（秒）和增长倍数。节奏档（rhythm）不再保存
  if (raw.custom && typeof raw.custom === 'object') {
    const f = typeof raw.custom.factor === 'number' ? raw.custom.factor : Number(raw.custom.factor);
    out.custom = {
      startSec: clampInt(raw.custom.startSec, 0, 3600, DEFAULT_START_SEC),
      factor: Number.isFinite(f) ? Math.min(10, Math.max(1, Math.round(f * 100) / 100)) : DEFAULT_FACTOR,
    };
  }
  const maxConsecutive = optionalInt(raw.maxConsecutive, 1, 20, 5);
  if (maxConsecutive !== undefined) out.maxConsecutive = maxConsecutive;
  const stuckAfterMin = optionalInt(raw.stuckAfterMin, 5, 720, 30);
  if (stuckAfterMin !== undefined) out.stuckAfterMin = stuckAfterMin;
  // 切到后台会话前的倒计时秒数（1 到 300，默认 15）
  const switchCountdownSec = optionalInt(raw.switchCountdownSec, 1, 300, 15);
  if (switchCountdownSec !== undefined) out.switchCountdownSec = switchCountdownSec;
  // 调试用：输入框旁边那个「模拟失败」按钮要不要显示。只在开发模式（devActive）下生效，
  // 普通用户看不到调试 tab，也就关不掉/开不了它
  if (typeof raw.showSimFailButton === 'boolean') out.showSimFailButton = raw.showSimFailButton;
  // 点“取消”之后同一次失败隔多久再处理（分钟，默认 5）
  const resendAfterMin = optionalInt(raw.resendAfterMin, 1, 1440, 5);
  if (resendAfterMin !== undefined) out.resendAfterMin = resendAfterMin;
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

// 旧配置一次性迁移，返回 { cfg, changed }：changed 表示要不要落盘（改前留 .bak）
// 迁移的旧键有三种：
// - maxRetries / continueDelaySec / continueDelayFactor / failedAfterMin（更早的版本）：
//   等待参数合成两个数字，行为保持不变
// - rhythm（1.14.0 的节奏档）：选了预设的，按那一档的数字换算成两个数字，升级后等待时间不变；
//   选了自定义的，两个数字原样保留
// - 已无人读取的键（cooldownBaseSec、transientPatterns、draftPromptSec、paused）与整份关键词快照
//  （旧 permanentPatterns）：删掉
//
// 关键一点：老配置常常根本没写过 continueDelaySec / continueDelayFactor，旧的实际等待
// 来自当时的代码默认值（120 秒 ×1.3）。这种情况下也一律落成 120 / 1.3，否则会静默变成
// 新的默认值，退避节奏和以前不一样（ADR 0006 承诺行为不变）
export function migrateAutoContinueConfig(saved) {
  if (!saved || typeof saved !== 'object') return { cfg: saved, changed: false };
  // 更早版本留下的键。paused（暂停功能已删，改由“启用”开关控制）也在这一类：
  // 只有它的老配置，等待参数同样从没写过
  const oldKeys = ['maxRetries', 'continueDelaySec', 'continueDelayFactor', 'failedAfterMin', 'cooldownBaseSec', 'transientPatterns', 'permanentPatterns', 'paused'];
  // draftPromptSec：设置页“草稿静置多久后也继续”那一行已经删掉，没有地方读它
  const legacyKeys = [...oldKeys, 'rhythm', 'draftPromptSec'];
  const hasLegacy = legacyKeys.some((k) => k in saved);
  if (!hasLegacy) return { cfg: saved, changed: false };
  const cfg = { ...saved };
  const preset = LEGACY_RHYTHMS[cfg.rhythm];
  const ownNumbers = Boolean(cfg.custom && typeof cfg.custom === 'object' && ('startSec' in cfg.custom || 'factor' in cfg.custom));
  const hasOldKeys = oldKeys.some((k) => k in cfg);
  if (preset) {
    // 选了预设档：那一档的数字就是它当时的等待时间
    cfg.custom = { ...preset };
  } else if (hasOldKeys && !(cfg.rhythm === 'custom' && ownNumbers)) {
    // 老参数映射成两个数字；没写过就取当时的代码默认（120 秒 ×1.3）。
    // 已经是自定义档、数字也在的（更早的那次迁移写下的）：不动
    const startSec = Number(cfg.continueDelaySec);
    const factor = Number(cfg.continueDelayFactor);
    cfg.custom = {
      startSec: Number.isFinite(startSec) && 'continueDelaySec' in cfg
        ? Math.min(3600, Math.max(0, Math.round(startSec)))
        : LEGACY_DEFAULT_START_SEC,
      factor: Number.isFinite(factor) && 'continueDelayFactor' in cfg
        ? Math.min(10, Math.max(1, Math.round(factor * 100) / 100))
        : LEGACY_DEFAULT_FACTOR,
    };
  }
  if (cfg.maxConsecutive === undefined && Number.isFinite(Number(cfg.maxRetries))) {
    // 老上限是「30 分钟窗口内次数」，新语义是「同一会话连续失败次数」，含义不同，
    // 不照搬数值：只在老值明显小于新默认时取老值，其余用新默认 5
    const old = Number(cfg.maxRetries);
    cfg.maxConsecutive = old >= 1 && old <= 3 ? Math.round(old) : 5;
  }
  for (const k of legacyKeys) delete cfg[k];
  return { cfg, changed: true };
}
