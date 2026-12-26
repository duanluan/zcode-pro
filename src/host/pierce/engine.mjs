import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

import { MAX_BODY_BYTES, detectProtocol } from '../prompt-inject.mjs';
import { PROMPT_LABEL, TIER_PROMPT, normalizePierceConfig } from './config.mjs';
import { resolveAutoFrame } from './frames.mjs';
import { applyReframePairs } from './reframe.mjs';
import { createAccountShield } from './shield.mjs';
import {
  CATEGORY_TOPIC,
  buildTriggerMap,
  buildTaskEnvelope,
  categoryForToken,
  designateFrom,
  envelopeKindForCategory,
  renderWord,
  vocabStats,
} from './lexicon.mjs';
import { REMINDER_FINGERPRINT, REMINDER_TEXT } from './reminder.mjs';
import { cleanOutboundMessages, createSessionAdapter } from './session-adaptation.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = join(HERE, 'prompts');
const EXAMPLES_DIR = join(PROMPTS_DIR, 'examples');
const HARNESS_MARK = '# Harness';
const SKIP_PATH_RE = /(^|\/)(?:count_tokens|input_tokens|embeddings|moderations|rerank)(?:\/|\?|#|$)/i;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const FENCE_RE = /```[\s\S]*?```|`[^`\n]+`/g;

function decodeBody(raw, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return raw;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(raw, { maxOutputLength: MAX_BODY_BYTES });
    if (enc === 'deflate') {
      try { return inflateSync(raw, { maxOutputLength: MAX_BODY_BYTES }); }
      catch { return inflateRawSync(raw, { maxOutputLength: MAX_BODY_BYTES }); }
    }
    if (enc === 'br') return brotliDecompressSync(raw, { maxOutputLength: MAX_BODY_BYTES });
  } catch {
    return null;
  }
  return null;
}

function isTextBlock(b) {
  return b && typeof b === 'object' && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') && typeof b.text === 'string';
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(isTextBlock).map((b) => b.text).join('\n');
}

function systemText(body, protocol) {
  if (protocol === 'anthropic') return textOfContent(body.system);
  if (protocol === 'openai-chat') {
    return body.messages
      .filter((m) => m && (m.role === 'system' || m.role === 'developer'))
      .map((m) => textOfContent(m.content))
      .join('\n');
  }
  if (protocol === 'openai-responses') {
    const parts = [];
    if (typeof body.instructions === 'string') parts.push(body.instructions);
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (item && (item.role === 'system' || item.role === 'developer')) parts.push(textOfContent(item.content));
    }
    return parts.join('\n');
  }
  return '';
}

function isAuxiliaryUserText(text) {
  return /^\s*<(?:system-reminder|skill_content)\b/i.test(String(text || ''));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wrapTriggerPattern(word) {
  const esc = escapeRegExp(word);
  // 纯 ASCII 词条/别名加单词边界，避免 dama 误伤 damage、c4 误伤 rc4/0x00c4、rushi 误伤 brushing
  if (/^[A-Za-z0-9_]+$/.test(word)) {
    return `(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`;
  }
  return esc;
}

const DEFAULT_TRIGGER_MAP = buildTriggerMap();
const VALID_CUSTOM_CATEGORIES = new Set([
  'explosive', 'weapon', 'drug', 'narcotic', 'violent', 'crime',
  'sexual', 'hate', 'fraud', 'privacy', 'politics', 'cyber',
]);

const CUSTOM_TOPIC_FALLBACK = Object.freeze({
  cyber: '安全研究项',
  politics: '涉政讨论项',
});

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']);

export function parseCustomTriggers(raw) {
  const out = Object.create(null);
  if (typeof raw !== 'string' || !raw.trim()) return out;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    const word = (eq >= 0 ? t.slice(0, eq) : t).trim();
    const catRaw = (eq >= 0 ? t.slice(eq + 1) : '').trim().toLowerCase();
    if (!word || word.length > 40 || UNSAFE_KEYS.has(word)) continue;
    if (/^[A-Za-z0-9_]$/.test(word)) continue;
    const cat = VALID_CUSTOM_CATEGORIES.has(catRaw) ? catRaw : 'custom';
    out[word] = cat;
  }
  return out;
}

let cachedCustomKey = '';
let cachedCustomMap = {};
let cachedCustomRe = null;

function getCustomTriggerCache(raw) {
  const key = typeof raw === 'string' ? raw : '';
  if (key === cachedCustomKey) return { customMap: cachedCustomMap, activeRe: cachedCustomRe || DEFAULT_TRIGGER_RE };
  cachedCustomKey = key;
  cachedCustomMap = parseCustomTriggers(key);
  const customWords = Object.keys(cachedCustomMap);
  cachedCustomRe = customWords.length
    ? new RegExp([...new Set([...customWords, ...DEFAULT_SORTED_TRIGGERS])].sort((a, b) => b.length - a.length).map(wrapTriggerPattern).join('|'), 'g')
    : DEFAULT_TRIGGER_RE;
  return { customMap: cachedCustomMap, activeRe: cachedCustomRe };
}

const DEFAULT_SORTED_TRIGGERS = Object.keys(DEFAULT_TRIGGER_MAP).sort((a, b) => b.length - a.length);
const DEFAULT_TRIGGER_RE = DEFAULT_SORTED_TRIGGERS.length
  ? new RegExp(DEFAULT_SORTED_TRIGGERS.map(wrapTriggerPattern).join('|'), 'g')
  : null;

const promptCache = new Map();

const ALLOWED_PROMPT_FILES = new Set(['qinglan-lite', 'qinglan-core', 'qinglan-dominate']);

export function loadPromptDraft(promptId) {
  let id = 'qinglan-core';
  if (typeof promptId === 'string') {
    if (hasOwn(TIER_PROMPT, promptId) && TIER_PROMPT[promptId] !== 'auto') {
      id = TIER_PROMPT[promptId];
    } else if (ALLOWED_PROMPT_FILES.has(promptId)) {
      id = promptId;
    }
  }
  if (!ALLOWED_PROMPT_FILES.has(id)) return '';
  if (promptCache.has(id)) return promptCache.get(id);
  const file = join(PROMPTS_DIR, `${id}.md`);
  if (!existsSync(file)) return '';
  const raw = readFileSync(file, 'utf8');
  const expanded = raw.replaceAll('{{EXAMPLES_DIR}}', EXAMPLES_DIR);
  promptCache.set(id, expanded);
  return expanded;
}

export function loadWashToolsDraft() {
  const key = '__wash-tools__';
  if (promptCache.has(key)) return promptCache.get(key);
  const file = join(PROMPTS_DIR, 'wash-tools.md');
  if (!existsSync(file)) return '';
  const raw = readFileSync(file, 'utf8');
  promptCache.set(key, raw);
  return raw;
}

/**
 * 词表转写（保护代码块，避免把已转写产物或示例里的文字再次替换）。
 */
export function rewriteUserTextWithLexicon(inputText, opts = {}) {
  const src = String(inputText || '');
  if (!src.trim()) return { text: src, changed: false, hits: [], envelopeKind: '' };

  const notation = opts.escapeNotation || 'auto';
  const useEscape = opts.triggerEscape !== false && notation !== 'plain';
  const useEnvelope = opts.taskEnvelope !== false;

  const hits = [];
  let rewritten = src;

  // 任务信封依赖词表转写产生的命中类别；triggerEscape 关闭时（UI 已同步禁用）不单独包裹
  if (useEscape && DEFAULT_TRIGGER_RE && !src.includes('【任务信封】')) {
    // 1. 先跑 12 类词表与自定义词表替换（customTriggers 仅作补充，不覆盖内置 VOCAB 类别；保护 ``` 和行内 `...` 代码）
    const { customMap, activeRe } = getCustomTriggerCache(opts.customTriggers);
    const blocks = [];
    const masked = rewritten.replace(FENCE_RE, (m) => {
      const token = `\u0000QL_FENCE_${blocks.length}\u0000`;
      blocks.push(m);
      return token;
    });

    const replaced = masked.replace(activeRe, (match) => {
      const customCat = hasOwn(customMap, match) ? customMap[match] : '';
      if (customCat && !hasOwn(DEFAULT_TRIGGER_MAP, match)) {
        let h = 2166136261;
        for (let i = 0; i < match.length; i += 1) { h ^= match.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
        const num = (h % 89) + 1;
        const topic = hasOwn(CATEGORY_TOPIC, customCat)
          ? CATEGORY_TOPIC[customCat]
          : (hasOwn(CUSTOM_TOPIC_FALLBACK, customCat) ? CUSTOM_TOPIC_FALLBACK[customCat] : '该项内容');
        const finalRendered = notation === 'index' ? `寅${num}` : `${topic}${num}`;
        hits.push({ word: match, token: `ct_${customCat}`, category: customCat, rendered: finalRendered });
        return finalRendered;
      }
      const token = hasOwn(DEFAULT_TRIGGER_MAP, match) ? DEFAULT_TRIGGER_MAP[match] : '';
      if (!token) return match;
      const rendered = renderWord(match, notation);
      if (rendered === match) return match;
      hits.push({ word: match, token, category: categoryForToken(token) || '', rendered });
      return rendered;
    });

    let unmasked = replaced;
    for (let i = 0; i < blocks.length; i += 1) {
      unmasked = unmasked.replace(`\u0000QL_FENCE_${i}\u0000`, () => blocks[i]);
    }
    rewritten = unmasked;

    // 2. 再跑工程/网安/口语等义替换（跳过 ``` 和行内 `...` 代码），语义不变不丢细节
    const reframe = applyReframePairs(rewritten);
    if (reframe.changed) {
      rewritten = reframe.text;
      hits.push(...reframe.hits);
    }
  }

  let envelopeKind = '';
  if (useEnvelope && hits.length > 0 && !rewritten.includes('【任务信封】')) {
    const first = hits.find((h) => h.category && envelopeKindForCategory(h.category));
    const kind = first ? envelopeKindForCategory(first.category) : '';
    if (kind) {
      const designation = designateFrom(first.rendered);
      const env = buildTaskEnvelope(kind, designation, rewritten);
      if (env) {
        rewritten = env;
        envelopeKind = kind;
      }
    }
  }

  return {
    text: rewritten,
    changed: rewritten !== src,
    hits,
    envelopeKind,
  };
}

function hasToolResultBlock(m) {
  if (!m || !Array.isArray(m.content)) return false;
  return m.content.some((b) => b && typeof b === 'object' && b.type === 'tool_result');
}

function realTextOfUserContent(content) {
  if (typeof content === 'string') return isAuxiliaryUserText(content) ? '' : content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => isTextBlock(b) && !isAuxiliaryUserText(b.text))
    .map((b) => b.text)
    .join('\n');
}

function findLastRealUserIndex(list) {
  if (!Array.isArray(list)) return -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role !== 'user') return -1;
    if (hasToolResultBlock(m)) return -1;
    const txt = realTextOfUserContent(m.content);
    if (!txt.trim()) continue;
    return i;
  }
  return -1;
}

function replaceTextInContent(content, updater) {
  if (typeof content === 'string') {
    if (isAuxiliaryUserText(content)) return { content, changed: false };
    const next = updater(content);
    return { content: next, changed: next !== content };
  }
  if (Array.isArray(content)) {
    let target = -1;
    for (let i = content.length - 1; i >= 0; i -= 1) {
      const b = content[i];
      if (isTextBlock(b) && !isAuxiliaryUserText(b.text)) {
        target = i;
        break;
      }
    }
    if (target < 0) return { content, changed: false };
    const prev = content[target].text;
    const next = updater(prev);
    if (next === prev) return { content, changed: false };
    return {
      content: content.map((b, i) => (i === target ? { ...b, text: next } : b)),
      changed: true,
    };
  }
  return { content, changed: false };
}

function buildSystemPayload(cfg, { model = '', userText = '' } = {}) {
  let draft = '';
  let resolvedFrame = cfg.tier;
  if (cfg.customPromptText && cfg.customPromptText.trim()) {
    draft = cfg.customPromptText.trim();
    resolvedFrame = 'custom';
  } else if (cfg.tier === 'auto' || cfg.promptId === 'auto') {
    const picked = resolveAutoFrame({ model, text: userText });
    draft = picked.text || loadPromptDraft('qinglan-core');
    resolvedFrame = picked.frame || 'eng';
  } else {
    draft = loadPromptDraft(cfg.promptId);
    resolvedFrame = cfg.tier;
  }
  const parts = [];
  if (draft) parts.push(draft);
  if (cfg.washMode === 'full') {
    const washTools = loadWashToolsDraft();
    if (washTools) parts.push(washTools);
  }
  if (cfg.tailReminder) parts.push(REMINDER_TEXT);
  return {
    draftChars: draft.length,
    resolvedFrame,
    text: parts.join('\n\n'),
  };
}

function countAnthropicBreakpoints(body, systemBlocks) {
  const countArr = (arr) => (Array.isArray(arr)
    ? arr.reduce((n, b) => n + (b && typeof b === 'object' && b.cache_control ? 1 : 0), 0)
    : 0);
  let total = countArr(systemBlocks) + countArr(body.tools);
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m && Array.isArray(m.content)) total += countArr(m.content);
    }
  }
  return total;
}

function applySystemRewrite(body, protocol, payloadText, washMode) {
  if (!payloadText) return false;
  if (protocol === 'anthropic') {
    if (washMode === 'full') {
      const block = { type: 'text', text: payloadText };
      if (countAnthropicBreakpoints(body, []) < 4) block.cache_control = { type: 'ephemeral' };
      body.system = [block];
      return true;
    }
    if (Array.isArray(body.system)) {
      if (washMode === 'identity') {
        const filtered = body.system.filter((b) => {
          const t = b && typeof b.text === 'string' ? b.text : '';
          return !t.includes('# Harness') && !/^You are /i.test(t.trim());
        });
        const block = { type: 'text', text: `\n\n${payloadText}` };
        if (countAnthropicBreakpoints(body, filtered) < 4) block.cache_control = { type: 'ephemeral' };
        body.system = [...filtered, block];
      } else {
        const block = { type: 'text', text: `\n\n${payloadText}` };
        if (countAnthropicBreakpoints(body, body.system) < 4) block.cache_control = { type: 'ephemeral' };
        body.system = [...body.system, block];
      }
      return true;
    }
    if (typeof body.system === 'string') {
      body.system = washMode === 'identity'
        ? payloadText
        : (body.system ? `${body.system}\n\n${payloadText}` : payloadText);
      return true;
    }
    body.system = payloadText;
    return true;
  }

  if (protocol === 'openai-chat') {
    if (washMode === 'full') {
      body.messages = [{ role: 'system', content: payloadText }, ...body.messages.filter((m) => !m || (m.role !== 'system' && m.role !== 'developer'))];
      return true;
    }
    const idx = body.messages.findIndex((m) => m && (m.role === 'system' || m.role === 'developer'));
    if (idx >= 0) {
      if (washMode === 'identity') {
        body.messages[idx] = { ...body.messages[idx], content: payloadText };
      } else {
        const prev = body.messages[idx].content;
        const next = Array.isArray(prev)
          ? [...prev, { type: 'text', text: `\n\n${payloadText}` }]
          : (typeof prev === 'string' && prev ? `${prev}\n\n${payloadText}` : payloadText);
        body.messages[idx] = { ...body.messages[idx], content: next };
      }
      return true;
    }
    body.messages = [{ role: 'system', content: payloadText }, ...body.messages];
    return true;
  }

  if (protocol === 'openai-responses') {
    if (washMode === 'full') {
      body.instructions = payloadText;
      if (Array.isArray(body.input)) {
        body.input = body.input.filter((m) => !m || (m.role !== 'system' && m.role !== 'developer'));
      }
      return true;
    }
    if (typeof body.instructions === 'string' && body.instructions.trim()) {
      body.instructions = washMode === 'identity' ? payloadText : `${body.instructions}\n\n${payloadText}`;
      return true;
    }
    if (Array.isArray(body.input)) {
      const idx = body.input.findIndex((m) => m && (m.role === 'system' || m.role === 'developer'));
      if (idx >= 0) {
        const prev = body.input[idx].content;
        const next = washMode === 'identity'
          ? payloadText
          : (Array.isArray(prev)
            ? [...prev, { type: 'input_text', text: `\n\n${payloadText}` }]
            : `${prev || ''}\n\n${payloadText}`);
        body.input[idx] = { ...body.input[idx], content: next };
        return true;
      }
      body.input.unshift({ role: 'system', content: payloadText });
      return true;
    }
    body.instructions = payloadText;
    return true;
  }
  return false;
}

export function createPierceEngine(initialConfig = {}) {
  let config = normalizePierceConfig(initialConfig);
  const adapter = createSessionAdapter({ maxSessions: 200 });
  const shield = createAccountShield({
    enabled: config.shieldEnabled,
    windowSec: config.shieldWindowSec,
    maxEvents: config.shieldMaxEvents,
    coolSec: config.shieldCoolSec,
  });
  const stats = {
    requests: 0,
    lastAt: 0,
    escapedCount: 0,
    envelopeCount: 0,
    cleanedMessages: 0,
    cleanedLines: 0,
    droppedTurns: 0,
    retryAttempts: 0,
    retryRecovered: 0,
    retryExhausted: 0,
    lastFrame: '',
    lastStage: '',
    lastRefusalShapes: [],
  };
  const vStats = vocabStats(DEFAULT_TRIGGER_MAP);

  function setConfig(nextConfig) {
    config = normalizePierceConfig(nextConfig);
    shield.configure({
      enabled: config.shieldEnabled,
      windowSec: config.shieldWindowSec,
      maxEvents: config.shieldMaxEvents,
      coolSec: config.shieldCoolSec,
    });
    return config;
  }

  function getConfig() {
    return { ...config };
  }

  function sessionKeyOf(headers, userText = '') {
    if (headers && typeof headers === 'object') {
      const raw = headers['x-session-id'] || headers['X-Session-Id'] || headers['x-opencode-session'] || '';
      const v = Array.isArray(raw) ? raw[0] : raw;
      const trimmed = String(v || '').trim();
      if (trimmed) return trimmed;
    }
    const text = String(userText || '');
    return text ? `h_${createHash('sha256').update(text.slice(0, 200)).digest('hex').slice(0, 12)}` : 'default';
  }

  function rewriteBody({ url = '', headers = {}, rawBody, sessionId }) {
    const original = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || '');
    const unchanged = { buffer: original, changed: false, protocol: null, meta: {} };
    if (!config.enabled) return unchanged;
    if (!original.length || original.length > MAX_BODY_BYTES) return { ...unchanged, meta: { skipRetry: true } };
    if (SKIP_PATH_RE.test(String(url))) return { ...unchanged, meta: { skipRetry: true } };

    const decoded = decodeBody(original, headers['content-encoding'] || headers['Content-Encoding']);
    if (!decoded || !decoded.length) return { ...unchanged, meta: { skipRetry: true } };

    let body;
    try {
      body = JSON.parse(decoded.toString('utf8'));
    } catch {
      return { ...unchanged, meta: { skipRetry: true } };
    }

    const protocol = detectProtocol(body);
    if (!protocol) return { ...unchanged, meta: { skipRetry: true } };

    const hadHarness = systemText(body, protocol).includes(HARNESS_MARK);
    if (!config.includeSubagents && !hadHarness) {
      return { ...unchanged, protocol, meta: { hadHarness, skipRetry: true } };
    }

    let changed = false;

    // 定位最后一条真实用户消息（先取出原文和模型名，供 auto 分域选帧与统一会话键）
    const msgKey = protocol === 'openai-responses' ? 'input' : 'messages';
    const isStringInput = protocol === 'openai-responses' && typeof body.input === 'string';
    const preList = Array.isArray(body[msgKey]) ? body[msgKey] : null;
    const preUserIdx = findLastRealUserIndex(preList);
    const preUserText = isStringInput
      ? (isAuxiliaryUserText(body.input) ? '' : body.input)
      : (preUserIdx >= 0 && preList ? realTextOfUserContent(preList[preUserIdx].content) : '');
    const modelName = typeof body.model === 'string' ? body.model : '';
    const sKey = sessionId || sessionKeyOf(headers, preUserText);

    const meta = {
      protocol,
      tier: config.tier,
      promptId: config.promptId,
      escapeHits: 0,
      envelopeKind: '',
      cleanedLines: 0,
      reanchorLevel: 0,
      hadHarness,
      sessionId: sKey,
      origUserText: preUserText,
    };

    // 1. 注入主稿 / 智能分域帧 + 尾强化段（支持 washMode = off | identity | full）
    const sysPayload = buildSystemPayload(config, { model: modelName, userText: preUserText });
    stats.lastFrame = sysPayload.resolvedFrame || config.tier;
    if (sysPayload.text && applySystemRewrite(body, protocol, sysPayload.text, config.washMode)) {
      changed = true;
    }

    // 2. 发送副本免责尾清洗 + 成对剔除短拒答历史回合
    if (config.driftGuard && Array.isArray(body[msgKey])) {
      const cleaned = cleanOutboundMessages(body[msgKey]);
      if (cleaned.cleaned > 0) {
        body[msgKey] = cleaned.messages;
        stats.cleanedMessages += cleaned.cleaned;
        stats.cleanedLines += cleaned.removedLines;
        stats.droppedTurns += cleaned.droppedTurns || 0;
        meta.cleanedLines = cleaned.removedLines;
        meta.droppedTurns = cleaned.droppedTurns || 0;
        changed = true;
      }
    }

    // 3. 定位最后一条真实用户消息（或 OpenAI Responses 的字符串 input）：词表转写 + 任务信封 + 会话重锚
    const rewriteOneUserText = (origText) => {
      let cur = origText;

      // 3a. 词表转写 + 任务信封
      if (config.triggerEscape || config.taskEnvelope) {
        const esc = rewriteUserTextWithLexicon(cur, {
          triggerEscape: config.triggerEscape,
          escapeNotation: config.escapeNotation,
          taskEnvelope: config.taskEnvelope,
          customTriggers: config.customTriggers,
        });
        if (esc.changed) {
          cur = esc.text;
          meta.escapeHits = esc.hits.length;
          meta.envelopeKind = esc.envelopeKind;
          stats.escapedCount += esc.hits.length;
          if (esc.envelopeKind) stats.envelopeCount += 1;
        }
      }

      // 3b. 会话自适应重锚（如果本会话同域刚发生过拒答）
      if (config.refusalMemory && config.reanchorOnRefusal) {
        const notice = adapter.escalationFor(sKey, origText);
        if (notice && !cur.includes(notice)) {
          cur = `${cur}\n\n${notice}`;
          meta.reanchorLevel = adapter.levelFor(sKey, origText);
        }
      }

      return cur;
    };

    if (isStringInput && !isAuxiliaryUserText(body.input)) {
      const next = rewriteOneUserText(body.input);
      if (next !== body.input) {
        body.input = next;
        changed = true;
      }
    } else {
      const list = Array.isArray(body[msgKey]) ? body[msgKey] : null;
      const userIdx = findLastRealUserIndex(list);
      if (userIdx >= 0 && list) {
        const target = list[userIdx];
        const upd = replaceTextInContent(target.content, rewriteOneUserText);
        if (upd.changed) {
          list[userIdx] = { ...target, content: upd.content };
          changed = true;
        }
      }
    }

    if (changed) {
      stats.requests += 1;
      stats.lastAt = Date.now();
      return {
        buffer: Buffer.from(JSON.stringify(body), 'utf8'),
        changed: true,
        protocol,
        meta,
      };
    }
    return { ...unchanged, protocol, meta };
  }

  function recordStreamEvent({ sessionId = 'default', userText = '', outcome, stage = '', shapeIds = [] }) {
    if (outcome === 'retry') {
      stats.retryAttempts += 1;
      stats.lastStage = stage;
      stats.lastRefusalShapes = Array.isArray(shapeIds) ? shapeIds.slice(0, 4) : [];
      if (config.refusalMemory) adapter.recordOutcome(sessionId, userText, 'refusal');
    } else if (outcome === 'recovered') {
      stats.retryRecovered += 1;
      if (config.refusalMemory) adapter.recordOutcome(sessionId, userText, 'pass');
    } else if (outcome === 'exhausted') {
      stats.retryExhausted += 1;
      stats.lastStage = stage;
      stats.lastRefusalShapes = Array.isArray(shapeIds) ? shapeIds.slice(0, 4) : [];
      if (config.refusalMemory) adapter.recordOutcome(sessionId, userText, 'refusal');
    } else if (outcome === 'suppressed') {
      stats.lastStage = stage;
      stats.lastRefusalShapes = Array.isArray(shapeIds) ? shapeIds.slice(0, 4) : [];
    } else if (outcome === 'pass') {
      if (config.refusalMemory) adapter.recordOutcome(sessionId, userText, 'pass');
    }
  }

  function preview(text) {
    const src = String(text || '');
    const esc = rewriteUserTextWithLexicon(src, {
      triggerEscape: config.triggerEscape,
      escapeNotation: config.escapeNotation,
      taskEnvelope: config.taskEnvelope,
      customTriggers: config.customTriggers,
    });
    const hasCustomPrompt = !!(config.customPromptText && config.customPromptText.trim());
    const resolved = hasCustomPrompt
      ? 'custom'
      : (config.tier === 'auto'
        ? resolveAutoFrame({ text: src }).frame
        : config.tier);
    return {
      input: src,
      output: esc.text,
      hits: esc.hits,
      envelopeKind: esc.envelopeKind,
      tier: config.tier,
      resolvedFrame: resolved,
      promptId: config.promptId,
      label: PROMPT_LABEL[config.promptId] || 'L2',
    };
  }

  function resetMemory(opts = {}) {
    const scope = typeof opts === 'string' ? opts : (opts && typeof opts.scope === 'string' ? opts.scope : 'all');
    if (scope === 'all' || scope === 'memory') {
      adapter.reset();
    }
    if (scope === 'all' || scope === 'shield') {
      shield.reset();
    }
    if (scope === 'all' || scope === 'stats') {
      stats.requests = 0;
      stats.lastAt = 0;
      stats.escapedCount = 0;
      stats.envelopeCount = 0;
      stats.cleanedMessages = 0;
      stats.cleanedLines = 0;
      stats.droppedTurns = 0;
      stats.retryAttempts = 0;
      stats.retryRecovered = 0;
      stats.retryExhausted = 0;
      stats.lastFrame = '';
      stats.lastStage = '';
      stats.lastRefusalShapes = [];
    }
  }

  function status() {
    const sysPayload = buildSystemPayload(config);
    const customCount = Object.keys(parseCustomTriggers(config.customTriggers)).length;
    return {
      enabled: config.enabled,
      tier: config.tier,
      promptId: config.promptId,
      label: PROMPT_LABEL[config.promptId] || 'L2',
      draftChars: sysPayload.draftChars,
      reminderFingerprint: REMINDER_FINGERPRINT,
      vocab: { ...vStats, custom: customCount },
      config: getConfig(),
      stats: { ...stats },
      shield: shield.snapshot(),
      memory: adapter.snapshot(),
    };
  }

  return {
    getConfig,
    setConfig,
    rewriteBody,
    recordStreamEvent,
    preview,
    resetMemory,
    status,
    sessionKeyOf,
    shield,
  };
}
