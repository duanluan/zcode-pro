// 供应商代理转发器：为单个供应商在本机开一个 127.0.0.1 监听端口，
// 请求先到这里，转发器再连上真实上游（例如 https://api.meta.ai/v1），
// 经由调用方指定的上游 HTTP 代理发出（或直连转发）。
// 默认不做任何改写：请求行、请求头、请求体都原样转发；SSE 等长时间响应也不截断。
// 唯一例外是提示词注入（见 prompt-inject.mjs）：开了注入才读全请求体并按需追加文字。

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { URL } from 'node:url';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { brotliDecompressSync, constants as zlibConstants, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

import { MAX_BODY_BYTES as MAX_INJECT_BODY_BYTES } from './prompt-inject.mjs';
import { RETRY_STAGES, extractUserTextFromBody, isSseResponse, probeSseRefusal, stageRequestBody } from './pierce/stream-retry.mjs';

function decodeForRetry(raw, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return raw;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(raw, { maxOutputLength: MAX_INJECT_BODY_BYTES });
    if (enc === 'deflate') {
      try { return inflateSync(raw, { maxOutputLength: MAX_INJECT_BODY_BYTES }); }
      catch { return inflateRawSync(raw, { maxOutputLength: MAX_INJECT_BODY_BYTES }); }
    }
    if (enc === 'br') return brotliDecompressSync(raw, { maxOutputLength: MAX_INJECT_BODY_BYTES });
  } catch {
    return null;
  }
  return null;
}

function decodeErrSample(buf, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  try {
    if (!enc || enc === 'identity') return buf;
    if (enc === 'gzip' || enc === 'x-gzip') {
      try { return gunzipSync(buf, { maxOutputLength: 65536 }); }
      catch { return gunzipSync(buf, { maxOutputLength: 65536, finishFlush: zlibConstants.Z_SYNC_FLUSH }); }
    }
    if (enc === 'deflate') {
      try { return inflateSync(buf, { maxOutputLength: 65536 }); }
      catch {
        try { return inflateRawSync(buf, { maxOutputLength: 65536 }); }
        catch {
          try { return inflateSync(buf, { maxOutputLength: 65536, finishFlush: zlibConstants.Z_SYNC_FLUSH }); }
          catch { return inflateRawSync(buf, { maxOutputLength: 65536, finishFlush: zlibConstants.Z_SYNC_FLUSH }); }
        }
      }
    }
    if (enc === 'br') {
      try { return brotliDecompressSync(buf, { maxOutputLength: 65536 }); }
      catch { return brotliDecompressSync(buf, { maxOutputLength: 65536, finishFlush: zlibConstants.BROTLI_OPERATION_FLUSH }); }
    }
  } catch {
    return buf;
  }
  return buf;
}

// hop 头不转发（与本地转发器同款约定）
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization']);

function stripHopHeaders(headers) {
  const o = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!HOP_HEADERS.has(k.toLowerCase())) o[k] = v;
  }
  return o;
}

// 拼上游路径：把上游地址里的路径前缀（如 /provider/v1）接到客户端请求路径前面。
// 关键是不能拼出重复段——ZCode 把 baseUrl 指到本机转发地址（127.0.0.1:8787）后，
// 以为上游是裸地址，会在请求里自己补 /v1/chat/completions；而上游真身
// （https://api.commandcode.ai/provider/v1）本身已含 /v1，直接相加会得到
// /provider/v1/v1/chat/completions，上游 404。
// 规则：请求路径的开头如果已经等于前缀的末尾若干段，就把那部分去掉再拼。
// 例：prefix=/provider/v1, req=/v1/chat/completions → /provider/v1/chat/completions
export function joinUpstreamPath(prefix, reqPath) {
  const p = String(prefix || '').replace(/\/+$/, '');
  const r = String(reqPath || '/');
  if (!p) return r;
  const ps = p.split('/').filter(Boolean);
  const rs = r.split('/').filter(Boolean);
  // 从最长可能的重叠开始试：请求开头有几个段与前缀末尾相同
  for (let n = Math.min(ps.length, rs.length); n > 0; n--) {
    const tail = ps.slice(ps.length - n).join('/');
    const head = rs.slice(0, n).join('/');
    if (tail === head) {
      const rest = rs.slice(n).join('/');
      // 请求正好用完整条前缀时不要多出末尾斜杠
      return rest ? p + '/' + rest : p;
    }
  }
  // 没重叠：正常拼接
  return p + (r.startsWith('/') ? r : '/' + r);
}

function parseProxyUrl(raw) {  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const u = new URL(text);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || !u.port) return null;
    return {
      protocol: u.protocol,
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port: Number(u.port),
      username: u.username ? decodeURIComponent(u.username) : '',
      password: u.password ? decodeURIComponent(u.password) : '',
    };
  } catch {
    return null;
  }
}

function proxyAuthHeaders(proxy) {
  if (!proxy.username) return {};
  const basic = Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64');
  return { 'Proxy-Authorization': `Basic ${basic}` };
}

// 在一条已建立的 socket（可能是直连，也可能已经过若干层 CONNECT 隧道）上，
// 让当前代理建一条通往 host:port 的 CONNECT 隧道。成功后 resolve 同一个 socket，
// 后续的 CONNECT 或最终请求都从它读写。多级串联靠这个逐层叠加。
function connectThrough(socket, proxy, host, port) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      try { socket.removeListener('data', onData); } catch { /* ignore */ }
      try { socket.removeListener('error', onError); } catch { /* ignore */ }
      try { socket.removeListener('close', onClose); } catch { /* ignore */ }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { socket.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (err) => fail(err);
    const onClose = () => fail(new Error('代理连接在握手前关闭'));
    // CONNECT 响应头可能和后续数据粘在同一个 chunk 里：把多出来的字节 unshift 回 socket
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      try {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.slice(0, idx + 4).toString('latin1');
        const code = Number((/^HTTP\/\d+\.?\d*\s+(\d+)/.exec(head) || [])[1]) || 0;
        if (code < 200 || code >= 300) { fail(new Error(`代理 CONNECT ${host}:${port} 返回 ${code || '空'}`)); return; }
        const rest = buf.slice(idx + 4);
        if (rest.length) queueMicrotask(() => socket.unshift(rest));
        succeed();
      } catch (err) { fail(err); }
    };
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.on('data', onData);
    socket.write([
      `CONNECT ${host}:${port} HTTP/1.1`,
      `Host: ${host}:${port}`,
      'User-Agent: zcode-pro-provider-proxy',
      ...Object.entries(proxyAuthHeaders(proxy)).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ].join('\r\n'));
  });
}

// 直连到第一个代理（不是到目标）：https 代理要先做 TLS。
function connectToProxy(proxy) {
  const useTls = proxy.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const opts = { host: proxy.hostname, port: proxy.port, timeout: 15000 };
    const socket = useTls
      ? tls.connect({ ...opts, servername: proxy.hostname, rejectUnauthorized: false })
      : net.connect(opts);
    const onReady = 'secureConnect';
    const finish = () => {
      socket.removeListener('error', onErr);
      socket.setTimeout(0); // 已连上，交回上层管理超时
      resolve(socket);
    };
    const onErr = (err) => reject(err);
    // net/tls 的 timeout 只是事件不自动断开：不接这个事件，黑洞地址（丢包不回
    // RST）会挂到 OS 层超时为止，而且此时 socket 还没进 conns 表，stop() 清不掉
    socket.once('timeout', () => {
      socket.destroy();
      onErr(new Error(`connect ${proxy.hostname}:${proxy.port} timeout`));
    });
    socket.once('error', onErr);
    if (useTls) socket.once(onReady, finish);
    else socket.once('connect', finish);
  });
}

// 多级代理串联：依次穿过 chain 里的每个代理，最后到达 host:port。
// 每一层都让当前代理对下一跳建 CONNECT 隧道，于是最终 socket 已经从多层隧道里出来。
// secure=true 时最后再把 socket 包成 TLS（SNI 为目标主机）。
async function proxyChainConnect(chain, host, port, { secure = false } = {}) {
  let socket = await connectToProxy(chain[0]);
  try {
    for (let i = 1; i < chain.length; i++) {
      socket = await connectThrough(socket, chain[i - 1], chain[i].hostname, chain[i].port);
    }
    socket = await connectThrough(socket, chain[chain.length - 1], host, port);
  } catch (err) {
    try { socket.destroy(); } catch { /* ignore */ }
    throw err;
  }
  if (!secure) return socket;
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket, servername: host, rejectUnauthorized: false });
    s.once('secureConnect', () => resolve(s));
    s.once('error', (err) => { try { socket.destroy(); } catch { /* ignore */ } reject(err); });
  });
}

// 单级代理：保留原入口，内部走统一实现
function proxyConnect(proxy, host, port, { secure = false } = {}) {
  return proxyChainConnect([proxy], host, port, { secure });
}

function pipePair(a, b) {
  a.pipe(b);
  b.pipe(a);
  const kill = () => {
    try { a.destroy(); } catch { /* ignore */ }
    try { b.destroy(); } catch { /* ignore */ }
  };
  a.once('error', kill);
  b.once('error', kill);
  a.once('close', () => { try { b.destroy(); } catch { /* ignore */ } });
  b.once('close', () => { try { a.destroy(); } catch { /* ignore */ } });
}

// 单个供应商的转发器：一个监听端口；入口请求按上游转。
// —— OpenCode Go 兼容 ——
// OpenCode Go 套餐的端点（https://opencode.ai/zen/go/v1）要求请求带 x-opencode-session
// 头。ZCode 只在供应商地址正好是这个网址时才加（zcode.cjs 的 isOpenCodeGoBaseUrl），
// 值就是会话 id——同一个值它每个请求都放在 x-session-id 头里。供应商地址一旦是本机的
// 链入口（8787），ZCode 就不加了，端点回 400。所以由转发器在最后一跳补上。
// 判定与 ZCode 内部保持一致：主机是 opencode.ai（或其子域），路径正好是 /zen/go/v1
export function isOpenCodeGoUrl(url) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  return (host === 'opencode.ai' || host.endsWith('.opencode.ai'))
    && u.pathname.replace(/\/+$/, '').toLowerCase() === '/zen/go/v1';
}

// 要补的请求头。enabled=false 或目标不是 Go 端点时什么都不加；请求里已经带了也不动。
// 值取 x-session-id（ZCode 每个会话请求都带，headroom 压缩时会原样传下来）；
// 没有会话 id 的请求（比如标题生成）给一个固定值，否则端点直接拒绝
export function opencodeGoHeaders(incoming, upstream, enabled) {
  if (!enabled || !isOpenCodeGoUrl(upstream)) return {};
  const get = (name) => {
    const v = incoming && incoming[name];
    const t = Array.isArray(v) ? v[0] : v;
    return typeof t === 'string' ? t.trim() : '';
  };
  if (get('x-opencode-session')) return {};
  const sid = get('x-session-id') || 'zcodepro';
  return { 'x-opencode-session': sid };
}

class ProviderForwarder {
  constructor({ upstream, proxyUrls }) {
    this.upstream = String(upstream || '').trim();
    // 有序代理链（每项形如 http://host:port）；空数组 = 直连
    this.proxyUrls = Array.isArray(proxyUrls) ? proxyUrls.map((u) => String(u || '').trim()).filter(Boolean) : [];
    // 兼容旧调用点：单值形态暴露成 proxyUrl（取第一个）
    this.proxyUrl = this.proxyUrls[0] || '';
    this.server = null;
    this.conns = new Set();
    // 提示词注入钩子：({ url, headers, rawBody }) => { buffer, changed }。
    // 未设置时保持原来的纯流式转发（req.pipe）。
    this.injector = null;
    // 流式拒答重试配置钩子：() => ({ enabled, bufferChars, maxRetries, onEvent }) | null。
    this.streamRetry = null;
    // 动态上游解析（代理链“压缩后再注入”用）：给了就每请求求值一次
    this.upstreamResolver = null;
    // OpenCode Go 兼容：目标是 Go 端点时补 x-opencode-session（见 opencodeGoHeaders）。
    // 算头用的函数挂在实例上，测试可以换掉（真实 Go 端点连不进沙箱）
    this.opencodeGoCompat = false;
    this.compatHeaders = opencodeGoHeaders;
    // 调试：一次性模型失败。setFailNext 后，下一次转发的请求直接回一个 API 错误
    //（不发往上游），模拟“模型返回失败”，好测自动继续。abortInflight 掐掉在飞的
    // 上游请求，让正在跑的回合当场失败（不掐的话它会继续输出完，看不出失败）。
    this.failNext = false;
    this.inflight = new Set();
  }

  setUpstream(url) { this.upstream = String(url || '').trim(); }
  // 动态上游：每请求调用一次，按请求头里的 API key 返回真实上游地址。
  // 供代理链的“压缩后再注入”使用——headroom 压缩完把请求发到这里，
  // 这里要按 key 认出是哪个供应商、再发往它真正的厂商地址。
  setUpstreamResolver(fn) { this.upstreamResolver = typeof fn === 'function' ? fn : null; }
  resolveUpstream(req) {
    if (this.upstreamResolver) {
      try {
        const u = this.upstreamResolver(req);
        if (typeof u === 'string' && u.trim()) return u.trim();
      } catch { /* 解析失败退回固定上游 */ }
    }
    return this.upstream;
  }
  setProxyUrls(list) {
    this.proxyUrls = Array.isArray(list) ? list.map((u) => String(u || '').trim()).filter(Boolean) : [];
    this.proxyUrl = this.proxyUrls[0] || '';
  }
  setProxyUrl(v) { this.setProxyUrls([v]); }
  setInjector(fn) { this.injector = typeof fn === 'function' ? fn : null; }
  setStreamRetry(fn) { this.streamRetry = typeof fn === 'function' ? fn : null; }
  setLoopbackProxy(v) { this.loopbackProxy = v === true; }
  setOpencodeGoCompat(v) { this.opencodeGoCompat = v === true; }
  setFailNext(v) { this.failNext = v !== false; }
  // 掐掉在飞的请求，让正在跑的回合当场失败。光断上游不够：转发器→ZCode 的连接
  // 若被正常收尾，ZCode 只看到“截断但结束”的流（思考到一半停住、回答卡在工作中），
  // 不当失败。所以转发器→ZCode 的响应连接也要断，ZCode 收到连接错误才会走 turn.failed
  abortInflight() {
    for (const { upReq, res } of this.inflight) {
      try { res.destroy(); } catch { /* ignore */ }
      try { upReq.destroy(); } catch { /* ignore */ }
    }
  }

  async start(port) {
    if (this.server) await this.stop();
    this.port = port;
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`转发失败：${err.message}`);
      });
    });
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60000;
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => resolve());
    });
    this.server.on('connection', (sock) => {
      this.conns.add(sock);
      sock.once('close', () => this.conns.delete(sock));
    });
    return port;
  }

  async stop() {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    for (const sock of this.conns) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    this.conns.clear();
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      } catch { resolve(); }
    });
  }

  alive() {
    return !!this.server && this.server.listening;
  }

  async openUpstream(host, port, secureFirst) {
    // 本机回环默认不上代理：供应商走 headroom（8787）又开供应商代理时，
    // 转发器连 headroom 是本机流量，用普通代理（如 clash）发出反而到不了。
    // 例外：loopbackProxy=true——链上自定义代理排在 headroom 之前（如破盾框架
    // 必须先过），由调用方明确要求连本机也走代理
    const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const skipProxy = loopback && !this.loopbackProxy;
    // 多级串联：proxyUrls 是有序代理列表，逐个解析后交给 proxyChainConnect
    const chain = skipProxy
      ? []
      : (this.proxyUrls || []).map(parseProxyUrl).filter(Boolean);
    if (chain.length > 1) {
      return proxyChainConnect(chain, host, port, { secure: secureFirst });
    }
    if (chain.length === 1) {
      return proxyConnect(chain[0], host, port, { secure: secureFirst });
    }
    if (secureFirst) {
      return new Promise((resolve, reject) => {
        const sock = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: 15000 });
        sock.once('secureConnect', () => resolve(sock));
        sock.once('error', reject);
      });
    }
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host, port, timeout: 15000 });
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });
  }

  async handle(req, res) {
    // 调试：一次性模型失败。不发往上游，直接回一个 API 错误（Anthropic 风格），
    // ZCode 收到就走真实的回合失败（turn.failed），自动继续再接上
    if (this.failNext) {
      this.failNext = false;
      res.writeHead(529, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: '模拟失败：模型繁忙，请稍后重试。' } }));
      return;
    }
    // 上游可能是固定的，也可能按请求里的 API key 动态决定（代理链压缩后的分流）
    const upstreamRaw = String(this.resolveUpstream(req) || '').trim();
    if (!upstreamRaw) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('未配置上游地址');
      return;
    }
    let parsed;
    try {
      parsed = new URL(upstreamRaw);
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('上游地址不合法');
      return;
    }
    const secureFirst = /^https:/i.test(upstreamRaw);
    const targetHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const targetPort = Number(parsed.port) || (secureFirst ? 443 : 80);
    // 上游带路径前缀（如 https://host/v1）时拼到每个请求前面：
    // 转发地址本身不带路径，客户端发的是裸路径。
    const upstreamPrefix = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
    let tunnel;
    try {
      tunnel = await this.openUpstream(targetHost, targetPort, secureFirst);
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`无法连接上游：${err.message}`);
      return;
    }
    this.conns.add(tunnel);
    tunnel.once('close', () => this.conns.delete(tunnel));

    // 转发请求头（去掉 hop-by-hop 与 host，host 换成上游的）
    const headers = stripHopHeaders(req.headers);
    delete headers.host;
    // OpenCode Go 兼容：目标是 Go 端点时补上会话请求头
    try { Object.assign(headers, this.compatHeaders(req.headers, upstreamRaw, this.opencodeGoCompat)); } catch { /* 补不上就原样发 */ }

    // 提示词注入：先读全请求体再决定发什么。有钩子且真的改了内容，才换成新体、
    // 去掉编码相关头；否则原样把读到的字节发出去。
    // 读全之后 req 已被消费，无法退回流式转发——所以“要不要读全”必须提前定：
    // 只有带 content-length 且不超过上限的请求才读全，其余维持流式原样转发。
    let consumed = null; // 读全后的原始字节
    let rewritten = null; // 改写后的字节
    let injectedMeta = null; // injector 返回的改写前元信息（sessionId / origUserText）
    const declaredLength = Number(headers['content-length']);
    const isChunked = String(req.headers['transfer-encoding'] || '').toLowerCase().includes('chunked');
    const hasValidLength = Number.isFinite(declaredLength) && declaredLength > 0
      && declaredLength <= MAX_INJECT_BODY_BYTES;
    const canReadWhole = hasValidLength || (isChunked && !headers['content-length']);
    // 流式拒答重试（开启时才读全请求体以便重发）
    const retryCfg = this.streamRetry ? (() => { try { return this.streamRetry(); } catch { return null; } })() : null;
    const retryActive = !!(retryCfg && retryCfg.enabled);
    if ((this.injector || retryActive) && canReadWhole && (req.method === 'POST' || req.method === 'PUT')) {
      const injector = this.injector;
      const injectUrl = req.url || '/';
      const r = await new Promise((resolve) => {
        const chunks = [];
        let size = 0;
        let done = false;
        const finish = (val) => { if (!done) { done = true; resolve(val); } };
        req.on('data', (c) => {
          if (done) return;
          size += c.length;
          if (size <= MAX_INJECT_BODY_BYTES) {
            chunks.push(c);
          } else {
            finish({ raw: null, out: null, meta: null, overflow: true });
            try { req.destroy(); } catch { /* ignore */ }
          }
        });
        req.on('end', () => {
          if (done) return;
          if (size > MAX_INJECT_BODY_BYTES) { finish({ raw: null, out: null, meta: null, overflow: true }); return; }
          const raw = Buffer.concat(chunks);
          if (!injector) { finish({ raw, out: null, meta: null, overflow: false }); return; }
          try {
            const out = injector({ url: injectUrl, headers: req.headers, rawBody: raw });
            finish({
              raw,
              out: out && out.changed && Buffer.isBuffer(out.buffer) ? out.buffer : null,
              meta: out && typeof out === 'object' ? {
                sessionId: out.sessionId || '',
                hasOrigUserText: typeof out.origUserText === 'string',
                origUserText: typeof out.origUserText === 'string' ? out.origUserText : '',
                skipRetry: out.skipRetry === true,
              } : null,
              overflow: false,
            });
          } catch {
            finish({ raw, out: null, meta: null, overflow: false }); // 注入失败按原样转发，不能把请求搞坏
          }
        });
        req.on('error', () => finish({ raw: null, out: null, meta: null, overflow: false, aborted: true }));
        req.once('close', () => {
          if (!req.readableEnded && !done) finish({ raw: null, out: null, meta: null, overflow: false, aborted: true });
        });
      });
      if (r.aborted) {
        try { tunnel.destroy(); } catch { /* ignore */ }
        return;
      }
      if (r.overflow) {
        try { tunnel.destroy(); } catch { /* ignore */ }
        if (!res.headersSent) res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
        if (!res.destroyed) res.end('请求体超过上限');
        return;
      }
      consumed = r.raw;
      rewritten = r.out;
      injectedMeta = r.meta;
    }

    // 用 http/https 客户端发请求：它负责拼请求字节、解析响应状态行与响应头、
    // 处理分块编码；SSE 等流式响应照样逐块透出。
    const origEncoding = String(req.headers['content-encoding'] || '').trim().toLowerCase();
    let bodyIsPlain = !!rewritten || !origEncoding || origEncoding === 'identity';
    let baseBody = rewritten || consumed;
    // 仅在重试激活且请求体仍为压缩态时尝试解压得到明文 JSON，避免删掉 content-encoding 后发送乱码
    let retryCapable = retryActive && !!baseBody && !(injectedMeta && injectedMeta.skipRetry === true);
    if (retryCapable && !bodyIsPlain) {
      const decoded = decodeForRetry(baseBody, origEncoding);
      if (decoded && decoded.length) {
        baseBody = decoded;
        bodyIsPlain = true;
      } else {
        retryCapable = false;
      }
    }
    if (rewritten || (retryCapable && bodyIsPlain)) {
      // 内容已确定为未压缩字节：长度重算，内容编码与分块相关头一并去掉
      headers['content-length'] = String(baseBody.length);
      delete headers['content-encoding'];
      delete headers['transfer-encoding'];
    }
    const path = joinUpstreamPath(upstreamPrefix, req.url || '/');
    const client = secureFirst ? https : http;

    let clientClosed = false;
    let activeUpReq = null;
    req.once('aborted', () => { clientClosed = true; try { activeUpReq?.destroy(); } catch { /* ignore */ } });
    res.once('close', () => { clientClosed = true; try { activeUpReq?.destroy(); } catch { /* ignore */ } });

    const forwardOne = (bodyBuf, reuseTunnel, attemptNum = 0, stripEncoding = false) => new Promise((resolve, reject) => {
      const openSock = reuseTunnel ? Promise.resolve(reuseTunnel) : this.openUpstream(targetHost, targetPort, secureFirst);
      openSock.then((sock) => {
        if (!reuseTunnel) {
          this.conns.add(sock);
          sock.once('close', () => this.conns.delete(sock));
        }
        if (clientClosed) { try { sock.destroy(); } catch { /* ignore */ } reject(new Error('client closed')); return; }
        const reqHeaders = { ...headers, Host: parsed.host };
        if (attemptNum > 0) reqHeaders['x-pierce-retry'] = `${attemptNum}-${Date.now().toString(36)}`;
        // 探测 SSE 流式拒答时禁止上游压缩响应体，避免 probeSseRefusal 按 UTF-8 误解析 gzip/br 字节
        if (retryCapable && baseBody) {
          for (const k of Object.keys(reqHeaders)) {
            if (k.toLowerCase() === 'accept-encoding') delete reqHeaders[k];
          }
          reqHeaders['accept-encoding'] = 'identity';
        }
        if (bodyBuf) {
          reqHeaders['content-length'] = String(bodyBuf.length);
          if (stripEncoding) {
            delete reqHeaders['content-encoding'];
            delete reqHeaders['transfer-encoding'];
          }
        }
        const agent = new client.Agent({ keepAlive: false });
        agent.createConnection = () => sock;
        const upReq = client.request({ method: req.method, path, headers: reqHeaders, agent }, (upRes) => resolve({ upReq, upRes }));
        activeUpReq = upReq;
        const inflightEntry = { upReq, res };
        this.inflight.add(inflightEntry);
        upReq.once('close', () => this.inflight.delete(inflightEntry));
        upReq.once('error', (err) => reject(err));
        if (bodyBuf) upReq.end(bodyBuf);
        else req.pipe(upReq, { end: true });
      }).catch(reject);
    });

    const pipeBuffered = (upRes, bufferedChunks, streamEnded = false) => {
      const out = stripHopHeaders(upRes.headers);
      if (!res.headersSent) res.writeHead(upRes.statusCode || 502, out);
      for (const c of bufferedChunks) {
        if (!res.destroyed) res.write(c);
      }
      if (streamEnded || upRes.readableEnded) {
        if (!res.destroyed) res.end();
      } else {
        upRes.once('error', () => { if (!res.destroyed) res.end(); });
        upRes.pipe(res, { end: true });
        try { upRes.resume(); } catch { /* ignore */ }
      }
    };

    const liveRetry = this.streamRetry ? (() => { try { return this.streamRetry(); } catch { return null; } })() : null;
    if (retryCapable && (!liveRetry || !liveRetry.enabled)) retryCapable = false;

    if (!retryCapable || !baseBody) {
      let pair;
      try {
        pair = await forwardOne(baseBody, tunnel, 0, bodyIsPlain);
      } catch (err) {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        if (!res.destroyed) res.end(`转发失败：${err.message}`);
        return;
      }
      const { upRes } = pair;
      const out = stripHopHeaders(upRes.headers);
      if (!res.headersSent) res.writeHead(upRes.statusCode || 502, out);
      upRes.once('error', () => { if (!res.destroyed) res.end(); });
      upRes.pipe(res, { end: true });
      return;
    }

    const activeRetryCfg = liveRetry || retryCfg;
    const maxRetries = Number.isFinite(activeRetryCfg.maxRetries) ? Math.max(0, Math.min(4, Math.trunc(activeRetryCfg.maxRetries))) : 4;
    const bufferChars = Number.isFinite(activeRetryCfg.bufferChars) ? Math.max(80, Math.min(2000, Math.trunc(activeRetryCfg.bufferChars))) : 400;
    const probeTimeoutMs = Number.isFinite(activeRetryCfg.probeTimeoutMs) ? Math.max(3000, Math.min(60000, Math.trunc(activeRetryCfg.probeTimeoutMs))) : 12000;
    const maxThinkingChars = Number.isFinite(activeRetryCfg.maxThinkingChars) ? Math.max(100, Math.min(5000, Math.trunc(activeRetryCfg.maxThinkingChars))) : 600;
    const onEvent = typeof activeRetryCfg.onEvent === 'function' ? activeRetryCfg.onEvent : null;
    const shield = activeRetryCfg.shield && typeof activeRetryCfg.shield === 'object' ? activeRetryCfg.shield : null;
    const origUserText = injectedMeta && injectedMeta.hasOrigUserText
      ? injectedMeta.origUserText
      : extractUserTextFromBody(baseBody);
    const userText = origUserText;
    const rawSid = String(req.headers['x-session-id'] || req.headers['x-opencode-session'] || '').trim();
    const sessionId = (injectedMeta && injectedMeta.sessionId)
      ? injectedMeta.sessionId
      : (rawSid || (userText ? `h_${createHash('sha256').update(userText.slice(0, 200)).digest('hex').slice(0, 12)}` : 'default'));

    let fallback = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (clientClosed) {
        if (attempt === 0) { try { tunnel.destroy(); } catch { /* ignore */ } }
        return;
      }
      const attemptBody = attempt === 0 ? baseBody : stageRequestBody(baseBody, attempt);
      const stage = attempt > 0 ? (RETRY_STAGES[attempt - 1] || '') : '';
      let pair;
      try {
        pair = await forwardOne(attemptBody, attempt === 0 ? tunnel : null, attempt, true);
      } catch (err) {
        if (clientClosed) return;
        if (attempt === 0) {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          if (!res.destroyed) res.end(`转发失败：${err.message}`);
          return;
        }
        if (fallback) {
          const out = stripHopHeaders(fallback.headers);
          let enc = '';
          for (const k of Object.keys(out)) {
            const lk = k.toLowerCase();
            if (lk === 'content-length') delete out[k];
            if (lk === 'content-encoding') enc = String(out[k] || '').trim().toLowerCase();
          }
          const isCompressed = !!(enc && enc !== 'identity');
          if (isCompressed && !fallback.streamEnded) {
            if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            if (!res.destroyed) res.end(`重试连接失败：${err.message}`);
            return;
          }
          if (!isCompressed) {
            for (const k of Object.keys(out)) {
              if (k.toLowerCase() === 'content-encoding') delete out[k];
            }
          }
          if (!res.headersSent) res.writeHead(fallback.statusCode || 502, out);
          for (const c of fallback.bufferedChunks) {
            if (!res.destroyed) res.write(c);
          }
          if (!res.destroyed) res.end();
        }
        return;
      }
      const { upReq, upRes } = pair;
      const statusCode = upRes.statusCode || 0;
      if (statusCode !== 200 || !isSseResponse(upRes)) {
        if (statusCode >= 400 && shield && typeof shield.recordStatus === 'function') {
          if (statusCode === 429) {
            try { shield.recordStatus(statusCode, ''); } catch { /* ignore */ }
            const out = stripHopHeaders(upRes.headers);
            if (!res.headersSent) res.writeHead(statusCode, out);
            upRes.once('error', () => { if (!res.destroyed) res.end(); });
            upRes.pipe(res, { end: true });
            return;
          }
          const out = stripHopHeaders(upRes.headers);
          const enc = String(upRes.headers['content-encoding'] || '').trim().toLowerCase();
          if (!res.headersSent) res.writeHead(statusCode, out);
          const sampleChunks = [];
          let sampleBytes = 0;
          let recorded = false;
          const finishErr = () => {
            if (!recorded) {
              recorded = true;
              try {
                const rawSample = Buffer.concat(sampleChunks);
                const decoded = decodeErrSample(rawSample, enc);
                const txt = new StringDecoder('utf8').end(decoded);
                shield.recordStatus(statusCode, txt.slice(0, 65536));
              } catch { /* ignore */ }
            }
            if (!res.destroyed) res.end();
          };
          upRes.on('data', (c) => {
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            const rem = 65536 - sampleBytes;
            if (rem > 0) {
              const slice = buf.length > rem ? buf.subarray(0, rem) : buf;
              sampleChunks.push(slice);
              sampleBytes += slice.length;
            }
            if (!res.destroyed) res.write(buf);
          });
          upRes.once('end', finishErr);
          upRes.once('close', finishErr);
          upRes.once('error', finishErr);
          return;
        }
        const out = stripHopHeaders(upRes.headers);
        if (!res.headersSent) res.writeHead(statusCode || 502, out);
        upRes.once('error', () => { if (!res.destroyed) res.end(); });
        upRes.pipe(res, { end: true });
        return;
      }

      const swallowProbeErr = () => {};
      upRes.on('error', swallowProbeErr);
      const probe = await probeSseRefusal(upRes, { bufferChars, probeTimeoutMs, maxThinkingChars });
      if (clientClosed) {
        try { upRes.destroy(); } catch { /* ignore */ }
        try { upReq.destroy(); } catch { /* ignore */ }
        return;
      }
      if (probe.filterHit && shield && typeof shield.recordStatus === 'function') {
        try { shield.recordStatus(200, probe.filterHit); } catch { /* ignore */ }
      }
      if (probe.action === 'pass') {
        try {
          onEvent?.({
            sessionId,
            userText,
            outcome: attempt > 0 ? 'recovered' : 'pass',
            stage,
            shapeIds: [],
          });
        } catch { /* ignore */ }
        pipeBuffered(upRes, probe.bufferedChunks, probe.streamEnded);
        upRes.removeListener('error', swallowProbeErr);
        return;
      }

      // 冷却期内抑制自动重试，直接透传，防连撞风控墙
      const cooling = !!(shield && typeof shield.canRetry === 'function' && !shield.canRetry());
      if (attempt < maxRetries && !cooling) {
        try {
          onEvent?.({
            sessionId,
            userText,
            outcome: 'retry',
            stage: RETRY_STAGES[attempt] || '',
            shapeIds: probe.shapeIds || [],
          });
        } catch { /* ignore */ }
        try { upRes.destroy(); } catch { /* ignore */ }
        try { upReq.destroy(); } catch { /* ignore */ }
        fallback = {
          headers: upRes.headers,
          statusCode: upRes.statusCode,
          bufferedChunks: probe.bufferedChunks,
          streamEnded: probe.streamEnded === true,
        };
        continue;
      }
      if (cooling) {
        if (shield && typeof shield.noteSuppressed === 'function') {
          try { shield.noteSuppressed(); } catch { /* ignore */ }
        }
        try {
          onEvent?.({
            sessionId,
            userText,
            outcome: 'suppressed',
            stage,
            shapeIds: probe.shapeIds || [],
          });
        } catch { /* ignore */ }
        pipeBuffered(upRes, probe.bufferedChunks, probe.streamEnded);
        upRes.removeListener('error', swallowProbeErr);
        return;
      }

      try {
        onEvent?.({
          sessionId,
          userText,
          outcome: 'exhausted',
          stage,
          shapeIds: probe.shapeIds || [],
        });
      } catch { /* ignore */ }
      pipeBuffered(upRes, probe.bufferedChunks, probe.streamEnded);
      upRes.removeListener('error', swallowProbeErr);
      return;
    }
  }
}

// 统一多路复用：每个上游（供应商）各开一台转发器，端口独立。
export class ProviderProxyManager {
  constructor() {
    this.forwarders = new Map(); // port → ProviderForwarder
    this.injector = null; // 注入钩子：ensure 没显式传时沿用它
    this.streamRetry = null; // 流式拒答重试钩子：ensure 没显式传时沿用它
  }

  async ensure({ upstream, port, proxyUrls, injector, streamRetry, upstreamResolver, loopbackProxy, opencodeGoCompat = false }) {
    upstream = String(upstream || '').trim();
    const urls = Array.isArray(proxyUrls)
      ? proxyUrls.map((u) => String(u || '').trim()).filter(Boolean)
      : [];
    const key = urls.join('>');
    // 端口必须在转发器段内：0 会让 Node 分配随机端口（listen(0)），但我们的调用方
    // 会把传入值当作已分配端口写回配置，于是配置里出现 port: 0、转发器却监听在
    // 别的端口，界面上永远显示“—”。这里直接拒绝，让调用方回落到默认段。
    if (!Number.isFinite(Number(port)) || Number(port) < 1024 || Number(port) > 65535) {
      throw new Error(`端口不合法：${port}`);
    }
    // 有动态解析时，固定的 upstream 只作兜底，可以为空
    if (!upstream && !upstreamResolver) throw new Error('未配置上游地址');
    // 没显式传 injector 就沿用管理器当前的钩子：ensure 会被反复调用（配置变化、
    // 启动兜底、文件监听都会触发），不能因为某次没传就把已挂的注入清掉。
    // 显式传过 injector 的转发器（链转发器：有 inject 节点给钩子、没有给 null）
    // 要记住这一声明：manager.setInjector 广播时不能覆盖它，否则任何一轮
    // 供应商代理对齐都会把全局注入铺到「链上没有 inject 节点」的转发器里
    const explicitInjector = injector !== undefined;
    const hook = explicitInjector ? injector : this.injector;
    const explicitStreamRetry = streamRetry !== undefined;
    const retryHook = explicitStreamRetry ? streamRetry : this.streamRetry;
    // 按端口复用：同端口的上游/代理链都没变就直接用；变了原地重启（不留双实例）。
    // 不按上游找——两个供应商可能共用一个上游地址，按上游找会互抢。
    const existing = this.forwarders.get(port);
    if (existing) {
      existing.injectorFixed = explicitInjector;
      existing.setInjector(hook);
      existing.streamRetryFixed = explicitStreamRetry;
      existing.setStreamRetry(retryHook);
      existing.setLoopbackProxy(loopbackProxy === true);
      existing.setOpencodeGoCompat(opencodeGoCompat); // 只是一个开关，不用重启
      const sameResolver = !!existing.upstreamResolver === !!upstreamResolver;
      const sameLoopback = existing.loopbackProxy === (loopbackProxy === true);
      if (existing.upstream === upstream && (existing.proxyUrls || []).join('>') === key && sameResolver && sameLoopback && existing.alive()) {
        existing.setUpstreamResolver(upstreamResolver || null);
        return port;
      }
      existing.setUpstream(upstream);
      existing.setProxyUrls(urls);
      existing.setUpstreamResolver(upstreamResolver || null);
      existing.setLoopbackProxy(loopbackProxy === true);
      await existing.stop();
      await existing.start(port);
      return port;
    }
    const fw = new ProviderForwarder({ upstream, proxyUrls: urls });
    fw.injectorFixed = explicitInjector;
    fw.setInjector(hook);
    fw.streamRetryFixed = explicitStreamRetry;
    fw.setStreamRetry(retryHook);
    fw.setUpstreamResolver(upstreamResolver || null);
    fw.setLoopbackProxy(loopbackProxy === true);
    fw.setOpencodeGoCompat(opencodeGoCompat);
    await fw.start(port);
    this.forwarders.set(port, fw);
    return port;
  }

  async stopPort(port) {
    const fw = this.forwarders.get(port);
    if (!fw) return false;
    await fw.stop();
    this.forwarders.delete(port);
    return true;
  }

  // 给所有在跑的转发器换注入钩子（注入正文或“也注入子代理”变化时立即生效，不用重启转发器）；
  // 同时记在管理器上，后续新拉起的转发器也自带这个钩子
  setInjector(fn) {
    this.injector = typeof fn === 'function' ? fn : null;
    for (const fw of this.forwarders.values()) {
      if (fw.injectorFixed) continue; // 链转发器的声明（null=这条链不注入）不许被广播覆盖
      fw.setInjector(this.injector);
    }
  }

  // 给所有在跑的转发器挂流式拒答重试钩子（即时生效，不用重启转发器）
  setStreamRetry(fn) {
    this.streamRetry = typeof fn === 'function' ? fn : null;
    for (const fw of this.forwarders.values()) {
      if (fw.streamRetryFixed) continue;
      fw.setStreamRetry(this.streamRetry);
    }
  }

  // 调试：模拟一次模型失败。掐掉所有转发器在飞的请求（正在跑的回合当场失败），
  // 并让下一次请求返回 API 错误（一次性），好测自动继续
  simulateFailure() {
    for (const fw of this.forwarders.values()) {
      fw.abortInflight();
      fw.setFailNext(true);
    }
  }

  async freePort(preferred) {
    for (let p = preferred; p <= 65535; p++) {
      if (this.forwarders.has(p)) continue;
      const busy = await new Promise((resolve) => {
        const srv = net.createServer();
        srv.once('error', () => resolve(true));
        srv.once('listening', () => srv.close(() => resolve(false)));
        srv.listen(p, '127.0.0.1');
      });
      if (!busy) return p;
    }
    return null;
  }

  async stopAll() {
    for (const fw of this.forwarders.values()) {
      await fw.stop();
    }
    this.forwarders.clear();
  }

  status() {
    return [...this.forwarders.entries()].map(([port, fw]) => ({
      port, upstream: fw.upstream, proxyUrl: fw.proxyUrl, proxyUrls: fw.proxyUrls, listening: fw.alive(),
    }));
  }
}

export default { ProviderProxyManager, ProviderForwarder };
