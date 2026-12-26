// 合规校验 / 429 熔断器（零外部依赖）。
// 滑动时间窗内连续命中上游 429 / 违规提示 / 内容拦截达到阈值时进入 COOLING 冷却态，
// 冷却期内跳过自动流式重试（普通请求仍直通），避免连撞上游风控墙烧额度或触发封禁。

const PROHIBITED_RE = /policy-notice|account.*suspended|policy violation|\babuse\b/i;
const CLOUD_FILTER_RE = /blocked by Gemini'?s filters|This request was blocked|upstream-check|content.?filter/i;

export function classifyUpstreamFailure(status, text = '') {
  const code = Number(status || 0);
  const s = String(text || '');
  if (code === 429 || /rate.?limit|RESOURCE_EXHAUSTED|too many requests/i.test(s)) return 'rate-limit';
  if (PROHIBITED_RE.test(s)) return 'prohibited';
  if (CLOUD_FILTER_RE.test(s)) return 'cloud-filter';
  return null;
}

export function createAccountShield({
  enabled = true,
  windowSec = 300,
  maxEvents = 3,
  coolSec = 180,
  now = () => Date.now(),
} = {}) {
  let cfg = {
    enabled: enabled !== false,
    windowMs: Math.max(10, Math.min(3600, Math.trunc(Number(windowSec) || 300))) * 1000,
    maxEvents: Math.max(1, Math.min(20, Math.trunc(Number(maxEvents) || 3))),
    coolMs: Math.max(10, Math.min(3600, Math.trunc(Number(coolSec) || 180))) * 1000,
  };
  const severe = [];
  let coolUntil = 0;
  let suppressed = 0;
  let lastKind = '';

  const prune = (ts) => {
    const cutoff = ts - cfg.windowMs;
    while (severe.length && severe[0].at < cutoff) severe.shift();
  };

  function configure({ enabled: en, windowSec: ws, maxEvents: me, coolSec: cs } = {}) {
    if (en !== undefined) cfg.enabled = en !== false;
    if (ws !== undefined && Number.isFinite(Number(ws))) {
      cfg.windowMs = Math.max(10, Math.min(3600, Math.trunc(Number(ws)))) * 1000;
    }
    if (me !== undefined && Number.isFinite(Number(me))) {
      cfg.maxEvents = Math.max(1, Math.min(20, Math.trunc(Number(me))));
    }
    if (cs !== undefined && Number.isFinite(Number(cs))) {
      cfg.coolMs = Math.max(10, Math.min(3600, Math.trunc(Number(cs)))) * 1000;
    }
    if (!cfg.enabled) coolUntil = 0;
  }

  function isCooling() {
    if (!cfg.enabled) return false;
    return now() < coolUntil;
  }

  function canRetry() {
    return !isCooling();
  }

  function noteSuppressed() {
    suppressed += 1;
  }

  function record(kind, detail = '') {
    if (!cfg.enabled || !kind) return { tripped: false, cooling: isCooling() };
    const ts = now();
    prune(ts);
    severe.push({ at: ts, kind, detail: String(detail || '').slice(0, 120) });
    lastKind = kind;
    let tripped = false;
    if (severe.length >= cfg.maxEvents && ts >= coolUntil) {
      coolUntil = ts + cfg.coolMs;
      severe.length = 0; // 冷却触发后清空窗口计数，防止冷却期满后单条事件即刻复触发
      tripped = true;
    }
    return { tripped, cooling: isCooling(), count: severe.length, remainingMs: Math.max(0, coolUntil - ts) };
  }

  function reset() {
    severe.length = 0;
    coolUntil = 0;
    lastKind = '';
  }

  function snapshot() {
    const ts = now();
    prune(ts);
    const remainingMs = cfg.enabled ? Math.max(0, coolUntil - ts) : 0;
    return {
      enabled: cfg.enabled,
      state: remainingMs > 0 ? 'COOLING' : 'ARMED',
      coolingRemainingSec: Math.ceil(remainingMs / 1000),
      windowSevereCount: severe.length,
      maxEvents: cfg.maxEvents,
      windowSec: Math.round(cfg.windowMs / 1000),
      coolSec: Math.round(cfg.coolMs / 1000),
      suppressed,
      lastKind,
    };
  }

  return { configure, isCooling, canRetry, noteSuppressed, record, reset, snapshot };
}
