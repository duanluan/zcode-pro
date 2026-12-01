// 多级代理串联的回归：用两个假 HTTP 代理（支持 CONNECT）串起来，
// 验证请求确实依次穿过 代理1 → 代理2 → 目标，且 CONNECT 的跳转顺序正确。
// 零依赖，node scripts/test-proxy-chain-e2e.mjs 直接跑。
import http from 'node:http';
import net from 'node:net';
import { ProviderProxyManager } from '../src/host/provider-proxy.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

// 假代理：收到 CONNECT 就把 socket 连到目标，并把 CONNECT 行记下来
function fakeProxy(name, log) {
  const srv = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  srv.on('connect', (req, clientSocket, head) => {
    log.push(`${name} CONNECT ${req.url}`);
    const [host, port] = String(req.url).split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
    clientSocket.on('error', () => { try { upstream.destroy(); } catch { /* ignore */ } });
  });
  return srv;
}

const log = [];
const target = http.createServer((req, res) => {
  log.push(`TARGET ${req.method} ${req.url}`);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true,"via":"target"}');
});
// 目标绑到 127.0.0.2：仍是本机回环段但字符串不等于 127.0.0.1，
// 能绕过 openUpstream 的 loopback 直连判断，从而真正验证代理串联
await new Promise((r) => target.listen(0, '127.0.0.2', r));
const targetPort = target.address().port;

const p1 = fakeProxy('P1', log);
const p2 = fakeProxy('P2', log);
await new Promise((r) => p1.listen(0, '127.0.0.1', r));
await new Promise((r) => p2.listen(0, '127.0.0.1', r));
const p1Port = p1.address().port;
const p2Port = p2.address().port;

const mgr = new ProviderProxyManager();
const FWD_PORT = 18811;
// 两级串联：P1 → P2 → target
await mgr.ensure({
  upstream: `http://127.0.0.2:${targetPort}`,
  port: FWD_PORT,
  proxyUrls: [`http://127.0.0.1:${p1Port}`, `http://127.0.0.1:${p2Port}`],
});

const body = Buffer.from('{"x":1}');
const code = await new Promise((resolve, reject) => {
  const req = http.request({
    host: '127.0.0.1', port: FWD_PORT, path: '/v1/messages', method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
  }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
  req.end(body);
});

assert(code === 200, '请求穿过两级代理到达目标（实际 ' + code + '）');
// 期望顺序：P1 建到 P2 的隧道，P2 建到目标的隧道
assert(log.includes(`P1 CONNECT 127.0.0.1:${p2Port}`), 'P1 收到通往 P2 的 CONNECT');
assert(log.includes(`P2 CONNECT 127.0.0.2:${targetPort}`), 'P2 收到通往目标的 CONNECT');
assert(log.some((l) => l.startsWith('TARGET POST /v1/messages')), '目标收到原始请求');
const p1Idx = log.findIndex((l) => l.startsWith('P1 CONNECT'));
const p2Idx = log.findIndex((l) => l.startsWith('P2 CONNECT'));
assert(p1Idx >= 0 && p2Idx > p1Idx, '隧道建立顺序为先 P1 后 P2');

// 单级代理仍然工作
log.length = 0;
const mgr2 = new ProviderProxyManager();
const FWD2 = 18812;
await mgr2.ensure({
  upstream: `http://127.0.0.2:${targetPort}`,
  port: FWD2,
  proxyUrls: [`http://127.0.0.1:${p1Port}`],
});
const code2 = await new Promise((resolve, reject) => {
  const req = http.request({
    host: '127.0.0.1', port: FWD2, path: '/v1/messages', method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
  }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
  req.end(body);
});
assert(code2 === 200, '单级代理仍正常工作');
assert(log.includes(`P1 CONNECT 127.0.0.2:${targetPort}`), '单级时 P1 直接建到目标');

// 空链 = 直连
log.length = 0;
const mgr3 = new ProviderProxyManager();
const FWD3 = 18813;
await mgr3.ensure({ upstream: `http://127.0.0.2:${targetPort}`, port: FWD3, proxyUrls: [] });
const code3 = await new Promise((resolve, reject) => {
  const req = http.request({
    host: '127.0.0.1', port: FWD3, path: '/v1/messages', method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
  }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
  req.end(body);
});
assert(code3 === 200, '空链直连正常');
assert(!log.some((l) => l.startsWith('P1 CONNECT')), '空链时不经过任何代理');

await mgr.stopAll(); await mgr2.stopAll(); await mgr3.stopAll();
p1.close(); p2.close(); target.close();

if (failed) { console.error('\n多级代理测试有失败项'); process.exit(1); }
console.log('\n多级代理测试全部通过');
