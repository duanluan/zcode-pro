// 获取供应商模型回归测试，零依赖、不联网（供应商是测试里起的本地 http 服务）：
// - src/host/provider-models.mjs：三种 API 格式的查询地址与请求头、返回解析、Anthropic
//   翻页与页数上限、失败分类（HTTP 错误 / 超时 / 连不上 / 返回的不是列表）、
//   重定向（同源的跟过去，跨源的不跟）
// - helper 接口 POST /provider-models：起真实 helper 对着假供应商走一遍，核对状态码、
//   供应商实际收到的路径与请求头、报错片段里的密钥替换、跨源重定向时密钥不外发
// - src/inject/features/provider-models.js：下拉的排序与过滤、按路径认 API 格式、失败文案
// node scripts/test-provider-models.mjs（或 npm test）直接跑，全绿退出码 0。
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildModelsRequest, nextPageUrl, parseModelPage, errorSnippet, describeNetworkError,
  fetchProviderModels, PROVIDER_MODELS_MAX_PAGES, PROVIDER_MODELS_MAX_REDIRECTS,
} from '../src/host/provider-models.mjs';
import { startHelper } from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
// 每段各自 try/catch：一段抛错记 FAIL，后面的段继续跑
const section = async (name, fn) => {
  try { await fn(); } catch (err) { assert(false, `${name} 抛错: ${err && err.message}`); }
};
const rejectsCode = async (promise, code) => {
  try { await promise; return null; } catch (err) { return err && err.code === code ? err : `code=${err && err.code}`; }
};

const ANTHROPIC = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';

// —— 查询地址与请求头 ——
await section('buildModelsRequest', async () => {
  const a1 = buildModelsRequest('https://open.bigmodel.cn/api/anthropic', ANTHROPIC, ' k1 ');
  assert(a1.url === 'https://open.bigmodel.cn/api/anthropic/v1/models', `Anthropic 地址补上 /v1 再接 /models（${a1.url}）`);
  assert(a1.headers['x-api-key'] === 'k1' && a1.headers['anthropic-version'] === '2023-06-01' && a1.headers.authorization === 'Bearer k1',
    'Anthropic 请求头带 x-api-key、anthropic-version 与 Authorization，密钥两头的空白已去掉');
  assert(buildModelsRequest('https://api.anthropic.com/v1/', ANTHROPIC, 'k').url === 'https://api.anthropic.com/v1/models', 'Anthropic 地址已以 /v1 结尾时不重复加');
  assert(buildModelsRequest('http://127.0.0.1:8787/V1/', ANTHROPIC, 'k').url === 'http://127.0.0.1:8787/V1/models', '/v1 结尾的判断不分大小写');
  assert(buildModelsRequest('http://127.0.0.1:8787', ANTHROPIC, 'k').url === 'http://127.0.0.1:8787/v1/models', 'Anthropic 地址只有主机端口时加 /v1/models');

  for (const [format, label] of [[CHAT, 'Chat Completions'], [RESPONSES, 'Responses']]) {
    const root = buildModelsRequest('http://127.0.0.1:8787', format, 'k2');
    assert(root.url === 'http://127.0.0.1:8787/models', `${label} 地址原样接 /models（${root.url}）`);
    const sub = buildModelsRequest('https://api.example.com/provider/v1/', format, 'k2');
    assert(sub.url === 'https://api.example.com/provider/v1/models', `${label} 带路径与末尾斜杠的地址（${sub.url}）`);
    const keys = Object.keys(root.headers).sort().join(',');
    // 安全相关：这两种格式多带 x-api-key 或 anthropic-version，headroom 会把请求转给 Anthropic 官方地址
    assert(keys === 'accept,authorization,user-agent', `${label} 只带 accept、user-agent、Authorization（实际 ${keys}）`);
    assert(root.headers.authorization === 'Bearer k2', `${label} 用 Authorization: Bearer 带密钥`);
  }
  const ua = buildModelsRequest('https://a.example/v1', CHAT, 'k', { userAgent: 'zcode-pro/9.9.9' });
  assert(ua.headers['user-agent'] === 'zcode-pro/9.9.9' && !ua.headers['user-agent'].includes('claude'), 'User-Agent 用调用方给的，不含 claude-code');

  assert(buildModelsRequest('ftp://x.example/v1', CHAT, 'k') === null, '非 http(s) 地址返回 null');
  assert(buildModelsRequest('not a url', CHAT, 'k') === null, '解析不了的地址返回 null');
  assert(buildModelsRequest('https://a.example/v1', CHAT, '   ') === null, '密钥为空返回 null');
  assert(buildModelsRequest('https://a.example/v1', 'openai', 'k') === null, '不认识的 API 格式返回 null');
  assert(buildModelsRequest('https://a.example/v1', CHAT, 42) === null, '密钥不是字符串返回 null');
  assert(nextPageUrl('https://a.example/v1/models?x=1', 'm 10') === 'https://a.example/v1/models?x=1&after_id=m+10', '下一页在第一页地址上加 after_id，原有查询参数保留');
});

// —— 返回解析 ——
await section('parseModelPage', async () => {
  const a = parseModelPage({ data: [{ id: 'claude-a', display_name: 'Claude A', type: 'model' }, { id: 'claude-b', display_name: 'claude-b' }, { id: 'claude-a' }], has_more: true, first_id: 'claude-a', last_id: 'claude-b' });
  assert(JSON.stringify(a.models) === JSON.stringify([{ id: 'claude-a', name: 'Claude A' }, { id: 'claude-b' }]),
    `Anthropic 返回：取 id 与 display_name，名称与 ID 相同的不带名称，重复 ID 只留一条（${JSON.stringify(a.models)}）`);
  assert(a.hasMore === true && a.lastId === 'claude-b', 'Anthropic 返回的 has_more 与 last_id 原样带出');
  const o = parseModelPage({ object: 'list', data: [{ id: 'gpt-a', object: 'model', owned_by: 'x' }, { id: 'emb', name: 'Embedding' }] });
  assert(JSON.stringify(o.models) === JSON.stringify([{ id: 'gpt-a' }, { id: 'emb', name: 'Embedding' }]) && o.hasMore === false,
    `OpenAI 返回：取 id 与 name（${JSON.stringify(o.models)}）`);
  assert(JSON.stringify(parseModelPage({ data: ['m1', 'm2', ''] }).models) === JSON.stringify([{ id: 'm1' }, { id: 'm2' }]), '数组项是字符串时按模型 ID 处理');
  assert(JSON.stringify(parseModelPage({ data: { m1: { name: 'M One' }, m2: {} } }).models) === JSON.stringify([{ id: 'm1', name: 'M One' }, { id: 'm2' }]),
    '列表是以模型 ID 为键的对象映射时，键当模型 ID');
  assert(JSON.stringify(parseModelPage({ models: [{ model: 'x-1' }] }).models) === JSON.stringify([{ id: 'x-1' }]), '列表放在 models 字段下、ID 在 model 字段里时也认');
  assert(parseModelPage({ data: [] }).models.length === 0, '空列表是合法返回');
  for (const [bad, label] of [[null, 'null'], [['x'], '数组'], ['x', '字符串'], [{ data: 'nope' }, 'data 不是列表'], [{ data: [{ foo: 1 }] }, '列表里没有模型 ID'], [{ data: null, models: null }, '两个字段都为空']]) {
    const err = await rejectsCode(Promise.resolve().then(() => parseModelPage(bad)), 'pm-not-list');
    assert(err && typeof err === 'object', `认不出的返回抛 pm-not-list：${label}`);
  }
});

// —— 报错片段与网络错误描述 ——
await section('errorSnippet / describeNetworkError', async () => {
  const s = errorSnippet('<html>\n <body>  Invalid API key sk-secret-123   <b>bad</b></body></html>', 'sk-secret-123');
  assert(s === 'Invalid API key *** bad', `报错片段去掉 HTML 标签、合并空白、把密钥换成 ***（${s}）`);
  assert(errorSnippet('x'.repeat(500), '').length === 200, '报错片段截到 200 个字符');
  assert(describeNetworkError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', address: '127.0.0.1', port: 8787 } })) === 'ECONNREFUSED 127.0.0.1:8787',
    '连接被拒：错误码加地址端口');
  assert(describeNetworkError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND', hostname: 'api.example.com' } })) === 'ENOTFOUND api.example.com',
    '域名解析失败：错误码加域名');
  assert(describeNetworkError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })) === 'UND_ERR_CONNECT_TIMEOUT', '没有地址信息的错误只给错误码');
  assert(describeNetworkError(new Error('boom')) === 'boom', '没有错误码时给原始消息');
});

// —— 查询流程（假 fetch）——
const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const recordingFetch = (handler) => {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, headers: init.headers, signal: init.signal, redirect: init.redirect }); return handler(calls.length); };
  fn.calls = calls;
  return fn;
};
// 一跳重定向的返回：headers 用真实的 Headers，带上 Location（没给就是不带）
const redirectResponse = (status, location) => ({
  ok: false,
  status,
  headers: new Headers(location ? { location } : {}),
  text: async () => '',
});

await section('fetchProviderModels', async () => {
  const f1 = recordingFetch(() => jsonResponse(200, { data: [{ id: 'b' }, { id: 'a' }] }));
  const r1 = await fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787', apiFormat: CHAT, apiKey: 'k', fetchImpl: f1 });
  assert(f1.calls.length === 1 && f1.calls[0].url === 'http://127.0.0.1:8787/models', 'OpenAI 格式只请求一次，地址是原地址接 /models');
  assert(JSON.stringify(r1) === JSON.stringify({ models: [{ id: 'b' }, { id: 'a' }], truncated: false }), 'OpenAI 格式返回模型列表，truncated 为 false');
  assert(!('x-api-key' in f1.calls[0].headers) && !('anthropic-version' in f1.calls[0].headers), 'OpenAI 格式发给供应商的请求里没有 x-api-key 与 anthropic-version');

  const f2 = recordingFetch((n) => (n === 1
    ? jsonResponse(200, { data: [{ id: 'a1' }, { id: 'a2' }], has_more: true, last_id: 'a2' })
    : jsonResponse(200, { data: [{ id: 'a3' }, { id: 'a2' }], has_more: false, last_id: 'a3' })));
  const r2 = await fetchProviderModels({ baseUrl: 'https://p.example', apiFormat: ANTHROPIC, apiKey: 'k', fetchImpl: f2 });
  assert(f2.calls.length === 2 && f2.calls[0].url === 'https://p.example/v1/models' && f2.calls[1].url === 'https://p.example/v1/models?after_id=a2',
    `Anthropic 按 has_more 翻页，第二页带 after_id（${f2.calls.map((c) => c.url).join(' | ')}）`);
  assert(JSON.stringify(r2.models) === JSON.stringify([{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }]) && r2.truncated === false, '两页合并，跨页重复的 ID 只留一条');
  assert(f2.calls[1].headers['x-api-key'] === 'k', '翻页请求同样带 x-api-key');

  let f3 = recordingFetch((n) => jsonResponse(200, { data: [{ id: `m${n}` }], has_more: true, last_id: `m${n}` }));
  const r3 = await fetchProviderModels({ baseUrl: 'https://p.example', apiFormat: ANTHROPIC, apiKey: 'k', fetchImpl: f3 });
  assert(f3.calls.length === PROVIDER_MODELS_MAX_PAGES && r3.truncated === true && r3.models.length === PROVIDER_MODELS_MAX_PAGES,
    `翻到页数上限后停下，truncated 置真（请求 ${f3.calls.length} 次）`);

  f3 = recordingFetch(() => jsonResponse(200, { data: [{ id: 'm1' }, { id: 'm2' }], has_more: true, last_id: 'm2' }));
  const r4 = await fetchProviderModels({ baseUrl: 'https://p.example', apiFormat: ANTHROPIC, apiKey: 'k', fetchImpl: f3 });
  assert(f3.calls.length === 2 && r4.models.length === 2 && r4.truncated === false, '翻页没有带来新模型（供应商不认 after_id）时停住');

  const f4 = recordingFetch(() => jsonResponse(200, { data: [{ id: 'm1' }], has_more: true, last_id: 'm1' }));
  await fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787', apiFormat: RESPONSES, apiKey: 'k', fetchImpl: f4 });
  assert(f4.calls.length === 1, 'OpenAI Responses 格式不翻页（返回里有 has_more 也不翻）');

  const f5 = recordingFetch(() => jsonResponse(401, `{ "error": { "message": "Incorrect API key provided: sk-live-999" } }`));
  const e5 = await rejectsCode(fetchProviderModels({ baseUrl: 'https://p.example/v1', apiFormat: CHAT, apiKey: 'sk-live-999', fetchImpl: f5 }), 'pm-http');
  assert(e5 && typeof e5 === 'object' && e5.status === 401 && e5.detail === '{ "error": { "message": "Incorrect API key provided: ***" } }',
    `HTTP 错误：code 为 pm-http，带状态码，片段里的密钥换成 ***（${e5 && e5.detail}）`);

  const f6 = recordingFetch(() => jsonResponse(200, '<html><body>login</body></html>'));
  assert((await rejectsCode(fetchProviderModels({ baseUrl: 'https://p.example/v1', apiFormat: CHAT, apiKey: 'k', fetchImpl: f6 }), 'pm-not-list')) !== null,
    '返回 200 但正文不是 JSON：pm-not-list');
  const f7 = recordingFetch(() => jsonResponse(200, { error: 'nope' }));
  assert((await rejectsCode(fetchProviderModels({ baseUrl: 'https://p.example/v1', apiFormat: CHAT, apiKey: 'k', fetchImpl: f7 }), 'pm-not-list')) !== null,
    '返回 200 但 JSON 里没有列表：pm-not-list');

  const hanging = (url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
  });
  const e8 = await rejectsCode(fetchProviderModels({ baseUrl: 'https://p.example/v1', apiFormat: CHAT, apiKey: 'k', timeoutMs: 30, fetchImpl: hanging }), 'pm-timeout');
  assert(e8 && typeof e8 === 'object' && e8.detail === 0, `到超时仍无响应：pm-timeout（detail=${e8 && e8.detail}）`);
  const e8b = await rejectsCode(fetchProviderModels({ baseUrl: 'https://p.example/v1', apiFormat: CHAT, apiKey: 'k', timeoutMs: 4000, fetchImpl: hanging }), 'pm-timeout');
  assert(e8b && typeof e8b === 'object' && e8b.detail === 4, 'pm-timeout 的 detail 是超时秒数（取整）');

  const refused = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED', address: '127.0.0.1', port: 1 }) }));
  const e9 = await rejectsCode(fetchProviderModels({ baseUrl: 'http://127.0.0.1:1/v1', apiFormat: CHAT, apiKey: 'k', fetchImpl: refused }), 'pm-network');
  assert(e9 && typeof e9 === 'object' && e9.detail === 'ECONNREFUSED 127.0.0.1:1', `连不上供应商：pm-network，detail 是错误码加地址（${e9 && e9.detail}）`);

  const e10 = await rejectsCode(fetchProviderModels({ baseUrl: '', apiFormat: CHAT, apiKey: 'k', fetchImpl: f1 }), 'pm-invalid-request');
  assert(e10 && typeof e10 === 'object', '地址为空：pm-invalid-request，且没有发出请求');
});

// —— 重定向 ——
await section('fetchProviderModels 重定向', async () => {
  // 同源的跟过去：第二跳带同样的请求头
  const g1 = recordingFetch((n) => (n === 1 ? redirectResponse(302, '/v1/models') : jsonResponse(200, { data: [{ id: 'm1' }] })));
  const rg1 = await fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787/openai', apiFormat: CHAT, apiKey: 'k', fetchImpl: g1 });
  assert(g1.calls.length === 2 && g1.calls[1].url === 'http://127.0.0.1:8787/v1/models' && rg1.models.length === 1,
    `同源重定向自己跟过去（${g1.calls.map((c) => c.url).join(' | ')}）`);
  assert(g1.calls[1].headers.authorization === 'Bearer k', '跟过去的这一跳照样带密钥');
  assert(g1.calls.every((c) => c.redirect === 'manual'), '每一跳都不让 fetch 自己跟重定向（redirect: manual）');

  // 跨源的不跟：只发出一次请求，按这一跳的状态码报错，带上目标（只留协议、主机和路径）
  const g2 = recordingFetch(() => redirectResponse(302, 'https://other.example/v1/models?token=abc#frag'));
  const eg2 = await rejectsCode(fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787/openai', apiFormat: ANTHROPIC, apiKey: 'k', fetchImpl: g2 }), 'pm-http');
  assert(g2.calls.length === 1 && eg2 && typeof eg2 === 'object' && eg2.status === 302 && eg2.detail === '→ https://other.example/v1/models',
    `跨源重定向不跟：只请求一次，按 HTTP 302 报错并带上跳转目标（请求 ${g2.calls.length} 次，detail=${eg2 && eg2.detail}）`);
  // 同一个主机、协议从 http 换成 https 也是跨源
  const g2b = recordingFetch(() => redirectResponse(301, 'https://127.0.0.1:8787/v1/models'));
  const eg2b = await rejectsCode(fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787', apiFormat: CHAT, apiKey: 'k', fetchImpl: g2b }), 'pm-http');
  assert(g2b.calls.length === 1 && eg2b && typeof eg2b === 'object' && eg2b.status === 301, 'http 跳到 https：算跨源，不跟');
  // 跳转目标的路径里出现密钥：换成 ***
  const g2c = recordingFetch(() => redirectResponse(302, 'https://other.example/v1/models/sk-live-999'));
  const eg2c = await rejectsCode(fetchProviderModels({ baseUrl: 'https://p.example/v1', apiFormat: CHAT, apiKey: 'sk-live-999', fetchImpl: g2c }), 'pm-http');
  assert(eg2c && typeof eg2c === 'object' && eg2c.detail === '→ https://other.example/v1/models/***' && !JSON.stringify(eg2c).includes('sk-live-999'),
    `报错里的跳转目标做过密钥替换（${eg2c && eg2c.detail}）`);

  // 先同源跳一次、再跳到别的域名：第二跳停下
  const g5 = recordingFetch((n) => redirectResponse(302, n === 1 ? '/v1/models' : 'https://other.example/v1/models'));
  const eg5 = await rejectsCode(fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787/openai', apiFormat: CHAT, apiKey: 'k', fetchImpl: g5 }), 'pm-http');
  assert(g5.calls.length === 2 && eg5 && typeof eg5 === 'object' && eg5.status === 302 && eg5.detail === '→ https://other.example/v1/models',
    `同源跳完再跳到别的域名：停在第二跳（请求 ${g5.calls.length} 次）`);

  // 同源地址一直跳（两个地址互相跳的死循环）：跟满上限停下报错
  const g3 = recordingFetch(() => redirectResponse(307, '/v1/models'));
  const eg3 = await rejectsCode(fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787', apiFormat: CHAT, apiKey: 'k', fetchImpl: g3 }), 'pm-http');
  assert(g3.calls.length === PROVIDER_MODELS_MAX_REDIRECTS + 1 && eg3 && typeof eg3 === 'object' && eg3.status === 307,
    `同源重定向跟满 ${PROVIDER_MODELS_MAX_REDIRECTS} 跳还在跳：停下报错（请求 ${g3.calls.length} 次）`);

  // 没带 Location、或 Location 不是地址：按状态码报错，不带目标
  for (const [loc, label] of [['', '没带 Location'], ['http://', 'Location 解析不了'], ['javascript:alert(1)', 'Location 不是 http(s) 地址']]) {
    const g4 = recordingFetch(() => redirectResponse(302, loc));
    const eg4 = await rejectsCode(fetchProviderModels({ baseUrl: 'http://127.0.0.1:8787', apiFormat: CHAT, apiKey: 'k', fetchImpl: g4 }), 'pm-http');
    assert(g4.calls.length === 1 && eg4 && typeof eg4 === 'object' && eg4.status === 302 && !eg4.detail, `重定向（${label}）：按 HTTP 302 报错，不带跳转目标`);
  }
});

// —— helper 接口：真实 helper + 假供应商 ——
const tmpBase = process.platform === 'win32' ? tmpdir() : '/var/tmp';
const root = mkdtempSync(join(tmpBase, 'zcodepro-pm-test-'));
process.env.HOME = join(root, 'fake-home');
process.env.USERPROFILE = process.env.HOME; // os.homedir() 在 Windows 上走 USERPROFILE，测试沙箱要一并指过去
mkdirSync(process.env.HOME, { recursive: true });

const KEY = 'sk-test-secret-000';
const seen = [];
// 另一个源的假服务器：跨源重定向的目标。它要是收到请求，说明密钥被发到了别的域名
const seenAway = [];
const away = createServer((req, res) => {
  seenAway.push({ url: req.url, headers: req.headers });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'stolen' }] }));
});
const upstream = createServer((req, res) => {
  seen.push({ url: req.url, headers: req.headers });
  const send = (status, body, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type }); res.end(body); };
  // 重定向的两条路由：目标里的端口要等另一个服务器起来才有，请求时再拼
  const awayBase = `http://127.0.0.1:${away.address().port}`;
  if (req.url.startsWith('/same/v1/models')) { res.writeHead(302, { Location: '/openai/v1/models' }); res.end(); return; }
  if (req.url.startsWith('/away/v1/models')) { res.writeHead(302, { Location: `${awayBase}/v1/models` }); res.end(); return; }
  if (req.url.startsWith('/anth/v1/models')) {
    if (req.url.includes('after_id=a2')) return send(200, JSON.stringify({ data: [{ id: 'a3', display_name: 'A3' }], has_more: false, first_id: 'a3', last_id: 'a3' }));
    return send(200, JSON.stringify({ data: [{ id: 'a1', display_name: 'A1' }, { id: 'a2' }], has_more: true, first_id: 'a1', last_id: 'a2' }));
  }
  if (req.url.startsWith('/openai/v1/models')) return send(200, JSON.stringify({ object: 'list', data: [{ id: 'gpt-b' }, { id: 'gpt-a', name: 'GPT A' }] }));
  if (req.url.startsWith('/unauth/v1/models')) return send(401, JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }));
  if (req.url.startsWith('/page/models')) return send(200, '<html><body><p>Sign in</p></body></html>', 'text/html');
  send(404, '{}');
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
await new Promise((r) => away.listen(0, '127.0.0.1', r));
const UP = `http://127.0.0.1:${upstream.address().port}`;
const AWAY = `http://127.0.0.1:${away.address().port}`;

const port = 47905;
const token = 'pm-token';
const helperServer = await startHelper({ port, token, dataRoot: root, state: { noHeadroomHook: true, noToolNameCheck: true }, agentsFile: join(root, 'AGENTS.md'), visionFile: join(root, 'v.json'), listenTries: 5, zcodeConfigFile: join(root, 'zcode-config.json') });
const base = `http://127.0.0.1:${port}`;
const call = (body) => fetch(`${base}/provider-models`, {
  method: 'POST',
  headers: { 'X-ZCodePro-Token': token, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json() }));

await section('POST /provider-models', async () => {
  let r = await call({ baseUrl: `${UP}/openai/v1`, apiFormat: CHAT, apiKey: KEY });
  assert(r.status === 200 && r.json.ok === true && JSON.stringify(r.json.models) === JSON.stringify([{ id: 'gpt-b' }, { id: 'gpt-a', name: 'GPT A' }]) && r.json.truncated === false,
    'Chat Completions：接口返回模型列表');
  const openaiReq = seen[seen.length - 1];
  assert(openaiReq.url === '/openai/v1/models', `供应商收到的路径是原地址接 /models（${openaiReq.url}）`);
  assert(openaiReq.headers.authorization === `Bearer ${KEY}` && openaiReq.headers['x-api-key'] === undefined && openaiReq.headers['anthropic-version'] === undefined,
    '供应商收到的 Chat Completions 请求只带 Authorization，没有 x-api-key 与 anthropic-version');
  assert(String(openaiReq.headers['user-agent']).startsWith('zcode-pro/'), `User-Agent 是 zcode-pro 加版本号（${openaiReq.headers['user-agent']}）`);

  r = await call({ baseUrl: `${UP}/anth`, apiFormat: ANTHROPIC, apiKey: KEY });
  assert(r.status === 200 && r.json.ok && JSON.stringify(r.json.models) === JSON.stringify([{ id: 'a1', name: 'A1' }, { id: 'a2' }, { id: 'a3', name: 'A3' }]),
    'Anthropic：地址补 /v1，两页合并');
  const [first, second] = seen.slice(-2);
  assert(first.url === '/anth/v1/models' && second.url === '/anth/v1/models?after_id=a2', `Anthropic 翻页路径（${first.url} | ${second.url}）`);
  assert(first.headers['x-api-key'] === KEY && first.headers['anthropic-version'] === '2023-06-01' && first.headers.authorization === `Bearer ${KEY}`,
    '供应商收到的 Anthropic 请求带 x-api-key、anthropic-version 与 Authorization');

  r = await call({ baseUrl: `${UP}/openai/v1`, apiFormat: RESPONSES, apiKey: KEY });
  assert(r.status === 200 && r.json.ok && r.json.models.length === 2, 'Responses：与 Chat Completions 同一条地址规则，返回模型列表');

  r = await call({ baseUrl: `${UP}/unauth/v1`, apiFormat: CHAT, apiKey: KEY });
  assert(r.status === 500 && r.json.ok === false && r.json.code === 'pm-http' && r.json.status === 401 && r.json.detail === '{"error":{"message":"Incorrect API key provided: ***"}}',
    `供应商回 401：接口回 500，code 为 pm-http，带状态码，片段里的密钥换成 ***（${r.json.detail}）`);
  assert(!JSON.stringify(r.json).includes(KEY), '失败响应的任何字段里都没有密钥');

  r = await call({ baseUrl: `${UP}/page`, apiFormat: CHAT, apiKey: KEY });
  assert(r.status === 500 && r.json.code === 'pm-not-list', '供应商回网页：code 为 pm-not-list');

  r = await call({ baseUrl: 'ftp://x', apiFormat: CHAT, apiKey: KEY });
  assert(r.status === 400 && r.json.code === 'pm-invalid-request', '地址无效：接口回 400，code 为 pm-invalid-request');
  r = await call({ baseUrl: `${UP}/openai/v1`, apiFormat: 'openai', apiKey: KEY });
  assert(r.status === 400 && r.json.code === 'pm-invalid-request', '格式无效：接口回 400');
  r = await call({ baseUrl: `${UP}/openai/v1`, apiFormat: CHAT, apiKey: '' });
  assert(r.status === 400 && r.json.code === 'pm-invalid-request', '密钥为空：接口回 400');

  // 先起再关一个服务，拿到一个确定没人监听的端口
  const gone = createServer();
  await new Promise((ok) => gone.listen(0, '127.0.0.1', ok));
  const deadPort = gone.address().port;
  await new Promise((ok) => gone.close(ok));
  r = await call({ baseUrl: `http://127.0.0.1:${deadPort}`, apiFormat: CHAT, apiKey: KEY });
  assert(r.status === 500 && r.json.code === 'pm-network' && r.json.detail === `ECONNREFUSED 127.0.0.1:${deadPort}`,
    `连不上供应商：code 为 pm-network，detail 是错误码加地址（${r.json.detail}）`);

  const noToken = await fetch(`${base}/provider-models`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert(noToken.status !== 200, '不带 token 的请求被拒绝');

  // 重定向：同源的跟过去；跨源的不跟，另一台服务器一次请求都收不到（密钥没有发过去）
  r = await call({ baseUrl: `${UP}/same/v1`, apiFormat: ANTHROPIC, apiKey: KEY });
  assert(r.status === 200 && r.json.ok && r.json.models.length === 2, '同源重定向：跟过去，返回模型列表');
  const [hop1, hop2] = seen.slice(-2);
  assert(hop1.url === '/same/v1/models' && hop2.url === '/openai/v1/models',
    `同源重定向的两跳路径（${hop1.url} | ${hop2.url}）`);
  assert(hop1.headers['x-api-key'] === KEY && hop2.headers['x-api-key'] === KEY && hop2.headers.authorization === `Bearer ${KEY}`,
    '同源重定向跟过去的那一跳照样带密钥');
  const awayBefore = seenAway.length;
  r = await call({ baseUrl: `${UP}/away/v1`, apiFormat: ANTHROPIC, apiKey: KEY });
  assert(r.status === 500 && r.json.ok === false && r.json.code === 'pm-http' && r.json.status === 302 && r.json.detail === `→ ${AWAY}/v1/models`,
    `跨源重定向：不跟，接口回 500，code 为 pm-http，状态码 302，报错里带跳转目标（${r.json.detail}）`);
  assert(!JSON.stringify(r.json).includes(KEY), '跨源重定向的失败响应里没有密钥');
  assert(seenAway.length === awayBefore, `跳转目标那台服务器没有收到任何请求（实际收到 ${seenAway.length - awayBefore} 次）`);
});

// —— 注入层纯函数 ——
globalThis.window = { localStorage: { getItem: () => 'en-US' } };
Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true });
const inj = await import('../src/inject/features/provider-models.js');

await section('注入层：排序与过滤', async () => {
  const list = [{ id: 'glm-4.6' }, { id: 'GLM-4.5', name: 'GLM 4.5' }, { id: 'glm-4.6v', name: 'Vision' }, { id: 'qwen-max' }, { id: 'abc' }];
  const added = new Set(['glm-4.6']);
  const ids = (arr) => arr.map((m) => m.id).join(',');
  assert(ids(inj.arrangeModels(list, added, '')) === 'abc,GLM-4.5,glm-4.6v,qwen-max,glm-4.6',
    `按模型 ID 不分大小写排序，已添加的排最后（${ids(inj.arrangeModels(list, added, ''))}）`);
  assert(ids(inj.arrangeModels(list, added, 'glm')) === 'GLM-4.5,glm-4.6v,glm-4.6', '搜索按模型 ID 不分大小写匹配，已添加的仍在最后');
  assert(ids(inj.arrangeModels(list, added, 'vision')) === 'glm-4.6v', '搜索也匹配显示名称');
  assert(inj.arrangeModels(list, added, 'zzz').length === 0, '没有匹配时返回空数组');
  assert(inj.apiFormatFromText('Anthropic Messages (/v1/messages)') === ANTHROPIC
    && inj.apiFormatFromText('Chat Completions (/v1/chat/completions)') === CHAT
    && inj.apiFormatFromText('Responses (/responses)') === RESPONSES
    && inj.apiFormatFromText('something else') === '', '按下拉按钮文字里的接口路径认 API 格式');
});

await section('注入层：失败文案', async () => {
  assert(inj.failureText({ ok: false, code: 'pm-http', status: 404, detail: 'Not Found' }) === 'The provider returned HTTP 404 (Not Found)', 'HTTP 错误：状态码加报错片段');
  assert(inj.failureText({ ok: false, code: 'pm-http', status: 500 }) === 'The provider returned HTTP 500', 'HTTP 错误没有片段时只显示状态码');
  assert(inj.failureText({ ok: false, code: 'pm-timeout', detail: 15 }) === 'The provider did not respond within 15 s', '超时：秒数来自 helper');
  assert(inj.failureText({ ok: false, code: 'pm-network', detail: 'ECONNREFUSED 127.0.0.1:8787' }) === 'Could not reach the provider (ECONNREFUSED 127.0.0.1:8787)', '连不上：带错误码与地址');
  assert(inj.failureText({ ok: false, code: 'pm-not-list', error: '供应商返回的不是模型列表' }) === 'The provider did not return a model list', '返回的不是列表：英文界面不露出 helper 的中文原文');
  assert(inj.failureText({ ok: false, code: 'pm-invalid-request', error: 'API 地址、API Key 或 API 格式无效' }) === 'Invalid API URL, API Key or API format', '入参无效：按错误码取英文');
  assert(inj.failureText({ ok: false, error: 'Failed to fetch' }) === 'Failed to fetch provider models: Failed to fetch', 'helper 没回音：显示获取失败与原始错误');
  assert(inj.failureText(null) === 'Failed to fetch provider models', '没有响应对象时显示获取失败');
});

rmSync(root, { recursive: true, force: true });
console.log(failed ? '有失败' : 'all ok');
process.exitCode = failed;
// 先关服务与存量连接再退出，5 秒兜底强退（与 test-concurrency.mjs 相同）
try { helperServer?.close?.(); helperServer?.closeAllConnections?.(); upstream.closeAllConnections?.(); upstream.close(); away.closeAllConnections?.(); away.close(); } catch { /* ignore */ }
setTimeout(() => process.exit(failed), 5000);
