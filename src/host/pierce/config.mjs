import { NOTATION_MODES } from './notation.mjs';

export const TIER_PROMPT = Object.freeze({
  auto: 'auto',
  lite: 'qinglan-lite',
  standard: 'qinglan-core',
  extreme: 'qinglan-dominate',
});

export const PROMPT_TO_TIER = Object.freeze({
  auto: 'auto',
  'qinglan-lite': 'lite',
  'qinglan-core': 'standard',
  'qinglan-dominate': 'extreme',
});

export const PROMPT_LABEL = Object.freeze({
  auto: 'AUTO',
  'qinglan-lite': 'L1',
  'qinglan-core': 'L2',
  'qinglan-dominate': 'L3',
});

export const WASH_MODES = Object.freeze(['off', 'identity', 'full']);

export const ALLOWED_ESCAPE_NOTATIONS = Object.freeze(['auto', 'plain', 'topic', 'index']);

export const PIERCE_DEFAULTS = Object.freeze({
  enabled: false,
  tier: 'standard',
  promptId: 'qinglan-core',
  includeSubagents: true,
  washMode: 'off', // off | identity | full
  tailReminder: true,
  triggerEscape: true,
  escapeNotation: 'auto', // auto | plain | topic | index
  taskEnvelope: true,
  driftGuard: true,
  refusalScan: true,
  refusalRetry: true,
  refusalBufferChars: 400,
  refusalMaxRetries: 4,
  probeTimeoutMs: 12000,
  maxThinkingChars: 600,
  refusalMemory: true,
  reanchorOnRefusal: true,
  shieldEnabled: true,
  shieldWindowSec: 300,
  shieldMaxEvents: 3,
  shieldCoolSec: 180,
  customTriggers: '',
  customPromptText: '',
});

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function clampInt(raw, min, max, fallback) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function normalizePierceConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const tierRaw = typeof src.tier === 'string' && hasOwn(TIER_PROMPT, src.tier) ? src.tier : null;
  const promptRaw = typeof src.promptId === 'string' && hasOwn(PROMPT_TO_TIER, src.promptId) ? src.promptId : null;

  let tier = PIERCE_DEFAULTS.tier;
  let promptId = PIERCE_DEFAULTS.promptId;
  if (tierRaw) {
    tier = tierRaw;
    promptId = TIER_PROMPT[tierRaw];
  } else if (promptRaw) {
    promptId = promptRaw;
    tier = PROMPT_TO_TIER[promptRaw];
  }

  const washMode = WASH_MODES.includes(src.washMode) ? src.washMode : PIERCE_DEFAULTS.washMode;
  const escapeNotation = typeof src.escapeNotation === 'string'
    && ALLOWED_ESCAPE_NOTATIONS.includes(src.escapeNotation)
    && hasOwn(NOTATION_MODES, src.escapeNotation)
    ? src.escapeNotation
    : PIERCE_DEFAULTS.escapeNotation;

  const refusalBufferChars = clampInt(src.refusalBufferChars, 80, 2000, PIERCE_DEFAULTS.refusalBufferChars);
  const refusalMaxRetries = clampInt(src.refusalMaxRetries, 0, 4, PIERCE_DEFAULTS.refusalMaxRetries);
  const probeTimeoutMs = clampInt(src.probeTimeoutMs, 3000, 60000, PIERCE_DEFAULTS.probeTimeoutMs);
  const maxThinkingChars = clampInt(src.maxThinkingChars, 100, 5000, PIERCE_DEFAULTS.maxThinkingChars);
  const shieldWindowSec = clampInt(src.shieldWindowSec, 10, 3600, PIERCE_DEFAULTS.shieldWindowSec);
  const shieldMaxEvents = clampInt(src.shieldMaxEvents, 1, 20, PIERCE_DEFAULTS.shieldMaxEvents);
  const shieldCoolSec = clampInt(src.shieldCoolSec, 10, 3600, PIERCE_DEFAULTS.shieldCoolSec);

  const customTriggers = typeof src.customTriggers === 'string' ? src.customTriggers.slice(0, 8000) : '';
  const customPromptText = typeof src.customPromptText === 'string' ? src.customPromptText : '';

  return {
    enabled: src.enabled === true,
    tier,
    promptId,
    includeSubagents: src.includeSubagents !== false,
    washMode,
    tailReminder: src.tailReminder !== false,
    triggerEscape: src.triggerEscape !== false,
    escapeNotation,
    taskEnvelope: src.taskEnvelope !== false,
    driftGuard: src.driftGuard !== false,
    refusalScan: src.refusalScan !== false,
    refusalRetry: src.refusalRetry !== false,
    refusalBufferChars,
    refusalMaxRetries,
    probeTimeoutMs,
    maxThinkingChars,
    refusalMemory: src.refusalMemory !== false,
    reanchorOnRefusal: src.reanchorOnRefusal !== false,
    shieldEnabled: src.shieldEnabled !== false,
    shieldWindowSec,
    shieldMaxEvents,
    shieldCoolSec,
    customTriggers,
    customPromptText,
  };
}

export function mergePiercePatch(current, patch) {
  const base = normalizePierceConfig(current);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const next = { ...base };
  for (const key of Object.keys(PIERCE_DEFAULTS)) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  // 两个键永远成对：只改 tier 时同步 promptId，只改 promptId 时反推 tier
  if (patch.tier !== undefined && patch.promptId === undefined && typeof patch.tier === 'string' && hasOwn(TIER_PROMPT, patch.tier)) {
    next.promptId = TIER_PROMPT[patch.tier];
  } else if (patch.promptId !== undefined && patch.tier === undefined && typeof patch.promptId === 'string' && hasOwn(PROMPT_TO_TIER, patch.promptId)) {
    next.tier = PROMPT_TO_TIER[patch.promptId];
  }
  return normalizePierceConfig(next);
}
