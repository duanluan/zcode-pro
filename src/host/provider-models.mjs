// 获取供应商模型：按官方“添加模型 / 编辑模型配置”弹窗页面上当前的 API 地址、API Key、
// API 格式，向供应商查询模型列表（供应商模型列表），供弹窗里挑选模型 ID。
//
// 地址与请求头的规则和官方运行时发对话请求的规则保持一致。经过 headroom 这类按请求头
// 分辨协议的本地代理时，规则不一致就会被转错上游，所以两种格式的请求头不能混用：
// - Anthropic Messages：地址先保证以 /v1 结尾（官方运行时 Xha 的做法）再接 /models；
//   请求头带 x-api-key、anthropic-version，另带 Authorization: Bearer（官方运行时 Zha
//   的做法，与官方对话请求相同）。返回里有 has_more 时按 after_id 翻页，最多 5 页
// - OpenAI Chat Completions / OpenAI Responses：地址原样后接 /models，不翻页；
//   只带 Authorization: Bearer。不能多带 x-api-key 或 anthropic-version——headroom 见到
//   这两个头会把请求当成 Anthropic 协议，转给 Anthropic 官方地址，密钥跟着发过去
//
// 密钥只在本次请求里使用：不写日志、不落盘；回给页面的报错片段里出现密钥时先换成 ***
//
// 重定向由这里自己跟，不让 fetch 跟：fetch 跟跨源重定向时只会去掉 Authorization，
// x-api-key 与 anthropic-version 原样发往新的地址（实测 Node v24.11.1），密钥就跟着到了
// 别的域名。所以请求一律用 redirect: 'manual'：目标与第一页同源的照常跟（最多 3 跳），
// 跨源的停在那一跳，按 HTTP 错误报出来，报错里带上要跳去的地址
//
// 拼请求与解析返回是纯函数，scripts/test-provider-models.mjs 直接测；网络请求通过
// fetchImpl 参数替换，测试里不联网

export const MODEL_API_FORMATS = new Set(['anthropic-messages', 'openai-chat-completions', 'openai-responses']);
// 整次查询（含翻页）的总超时
export const PROVIDER_MODELS_TIMEOUT_MS = 15000;
// Anthropic 格式最多取几页；到顶后 has_more 仍为 true 时 truncated 置真，余下的模型不返回
export const PROVIDER_MODELS_MAX_PAGES = 5;
// 同源重定向最多跟几跳；到顶还在跳就停下报错（防两个地址互相跳的死循环）
export const PROVIDER_MODELS_MAX_REDIRECTS = 3;
// 单次返回的读取上限：模型列表很小，超过上限说明对方返回的不是列表
const MAX_BODY_BYTES = 8 * 1024 * 1024;
// 回给页面的报错正文片段长度（字符）
const ERROR_SNIPPET_CHARS = 200;
const ANTHROPIC_VERSION = '2023-06-01';

export function providerModelsError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// 拼第一页的查询地址与请求头。入参无效（地址不是 http(s) 地址、密钥为空、格式不认识）
// 时返回 null，调用方回 pm-invalid-request
export function buildModelsRequest(baseUrl, apiFormat, apiKey, { userAgent = 'zcode-pro' } = {}) {
  if (typeof baseUrl !== 'string' || typeof apiKey !== 'string') return null;
  const base = baseUrl.trim();
  const key = apiKey.trim();
  if (!base || !key || !MODEL_API_FORMATS.has(apiFormat)) return null;
  let url;
  try { url = new URL(base); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // Anthropic：路径先保证以 /v1 结尾（官方运行时 Xha 的做法，已是 /v1 结尾的不重复加）
  if (apiFormat === 'anthropic-messages') {
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.toLowerCase().endsWith('/v1') ? path : `${path}/v1`;
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  const headers = {
    accept: 'application/json',
    'user-agent': userAgent,
    authorization: `Bearer ${key}`,
  };
  if (apiFormat === 'anthropic-messages') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = ANTHROPIC_VERSION;
  }
  return { url: url.href, headers };
}

// Anthropic 翻页的下一页地址：在第一页地址上加 after_id
export function nextPageUrl(firstPageUrl, afterId) {
  const url = new URL(firstPageUrl);
  url.searchParams.set('after_id', afterId);
  return url.href;
}

// fetch 规范认的重定向状态码；304 之类不在这里面
function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

// 重定向的目标地址（Location 可以是相对地址，按当前地址解析）；没带或解析不了时返回 null
function redirectTarget(currentUrl, location) {
  if (typeof location !== 'string' || !location.trim()) return null;
  try { return new URL(location, currentUrl); } catch { return null; }
}

// 报错里带的跳转目标：只留协议、主机和路径，查询参数与片段不带（里面可能放着令牌）
function redirectShown(target) {
  if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) return '';
  return `→ ${target.origin}${target.pathname}`;
}

// 不读正文的返回把连接放掉
function discardBody(res) {
  try {
    const p = res.body?.cancel?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* 对端已断开或流已被读走时取消会抛，忽略 */ }
}

function notList() {
  return providerModelsError('pm-not-list', '供应商返回的不是模型列表');
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

// 解析一页返回，产出 { models: [{ id, name? }], hasMore, lastId }。
// 两种协议的标准形状：Anthropic { data: [{ id, display_name }], has_more, last_id }、
// OpenAI { data: [{ id, name }] }。另认几种常见变体：数组项是字符串、列表放在 models
// 字段下、列表是以模型 ID 为键的对象映射。认不出的形状抛 pm-not-list
export function parseModelPage(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw notList();
  const raw = payload.data ?? payload.models;
  let items;
  if (Array.isArray(raw)) items = raw;
  else if (raw && typeof raw === 'object') {
    items = Object.entries(raw).map(([id, info]) => ({ id, name: info && typeof info === 'object' ? info.name : '' }));
  } else throw notList();
  const models = [];
  const seen = new Set();
  for (const item of items) {
    let id = '';
    let name = '';
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object') {
      id = firstString(item.id, item.model, item.model_name, item.name);
      name = firstString(item.display_name, item.name);
    }
    id = id.trim();
    // 重复的 ID 只留第一条；显示名称与 ID 相同或为空时不带名称
    if (!id || seen.has(id)) continue;
    seen.add(id);
    name = name.trim();
    models.push(name && name !== id ? { id, name } : { id });
  }
  // 列表非空却一个有效模型都解析不出来，说明形状不对
  if (items.length && !models.length) throw notList();
  return {
    models,
    hasMore: payload.has_more === true,
    lastId: typeof payload.last_id === 'string' && payload.last_id ? payload.last_id : (models.length ? models[models.length - 1].id : ''),
  };
}

// 读返回正文，最多读到 limitBytes：到上限就停止读取并关掉连接，后面的字节不要了
async function readTextLimited(res, limitBytes) {
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') return String(await res.text());
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    out += decoder.decode(value, { stream: true });
    if (bytes >= limitBytes) {
      try { await reader.cancel(); } catch { /* 对端已断开时取消会抛，忽略 */ }
      break;
    }
  }
  return out + decoder.decode();
}

// 把 Node fetch 的网络错误整理成一行可读文字：优先用错误码（ECONNREFUSED 这类），
// 带上出错的地址或域名
export function describeNetworkError(err) {
  const cause = err && err.cause;
  const code = (cause && typeof cause.code === 'string' && cause.code)
    || (err && typeof err.code === 'string' && err.code) || '';
  if (!code) return String((err && err.message) || err || '');
  let where = '';
  if (cause && typeof cause.address === 'string' && cause.address) {
    where = ` ${cause.address}${cause.port ? `:${cause.port}` : ''}`;
  } else if (cause && typeof cause.hostname === 'string' && cause.hostname) {
    where = ` ${cause.hostname}`;
  }
  return code + where;
}

// 报错正文片段：去掉 HTML 标签、合并空白、截到固定长度，密钥换成 ***
export function errorSnippet(text, apiKey) {
  let s = String(text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (key) s = s.split(key).join('***');
  return s.slice(0, ERROR_SNIPPET_CHARS);
}

// 查询供应商模型列表。成功返回 { models, truncated }；失败抛出的 Error 带 code
// （pm-invalid-request / pm-timeout / pm-network / pm-http / pm-not-list），
// pm-http 另带 status 与 detail，pm-network 另带 detail
export async function fetchProviderModels({
  baseUrl, apiFormat, apiKey, timeoutMs = PROVIDER_MODELS_TIMEOUT_MS, userAgent = 'zcode-pro', fetchImpl = globalThis.fetch,
}) {
  const first = buildModelsRequest(baseUrl, apiFormat, apiKey, { userAgent });
  if (!first) throw providerModelsError('pm-invalid-request', 'API 地址、API Key 或 API 格式无效');
  const key = apiKey.trim();
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  const requestPage = async (request) => {
    let res;
    // 重定向自己跟（原因见文件头）：目标与第一页同源就跟，跨源的停在那一跳
    const from = new URL(request.url).origin;
    let url = request.url;
    let hops = 0;
    try {
      for (;;) {
        res = await fetchImpl(url, { method: 'GET', headers: request.headers, signal: ctrl.signal, redirect: 'manual' });
        const target = isRedirect(res.status) ? redirectTarget(url, res.headers.get('location')) : null;
        if (!target || target.origin !== from || hops >= PROVIDER_MODELS_MAX_REDIRECTS) break;
        discardBody(res); // 这一跳的正文不读，放掉连接再请求下一跳
        hops += 1;
        url = target.href;
      }
    } catch (err) {
      if (timedOut) throw providerModelsError('pm-timeout', `供应商在 ${Math.round(timeoutMs / 1000)} 秒内没有响应`, { detail: Math.round(timeoutMs / 1000) });
      const detail = describeNetworkError(err);
      throw providerModelsError('pm-network', `连接供应商失败：${detail}`, { detail });
    }
    if (isRedirect(res.status)) {
      discardBody(res);
      const shown = redirectShown(redirectTarget(url, res.headers.get('location')));
      throw providerModelsError('pm-http', `供应商返回 HTTP ${res.status}`, {
        status: res.status,
        detail: shown ? errorSnippet(shown, key) : undefined,
      });
    }
    let text;
    try {
      // 出错的返回只取片段，正常返回才按列表的上限读
      text = await readTextLimited(res, res.ok ? MAX_BODY_BYTES : 64 * 1024);
    } catch (err) {
      if (timedOut) throw providerModelsError('pm-timeout', `供应商在 ${Math.round(timeoutMs / 1000)} 秒内没有响应`, { detail: Math.round(timeoutMs / 1000) });
      const detail = describeNetworkError(err);
      throw providerModelsError('pm-network', `读取供应商返回失败：${detail}`, { detail });
    }
    if (!res.ok) {
      throw providerModelsError('pm-http', `供应商返回 HTTP ${res.status}`, { status: res.status, detail: errorSnippet(text, key) });
    }
    let payload;
    try { payload = JSON.parse(text); } catch { throw notList(); }
    return parseModelPage(payload);
  };
  try {
    const models = [];
    const seen = new Set();
    let truncated = false;
    let request = first;
    for (let page = 1; ; page += 1) {
      const parsed = await requestPage(request);
      let added = 0;
      for (const m of parsed.models) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        models.push(m);
        added += 1;
      }
      if (apiFormat !== 'anthropic-messages' || !parsed.hasMore || !parsed.lastId) break;
      if (page >= PROVIDER_MODELS_MAX_PAGES) { truncated = true; break; }
      // 翻页没有带来新模型：供应商不认 after_id、返回的还是上一页，就此停住
      if (!added) break;
      request = { url: nextPageUrl(first.url, parsed.lastId), headers: first.headers };
    }
    return { models, truncated };
  } finally {
    clearTimeout(timer);
  }
}
