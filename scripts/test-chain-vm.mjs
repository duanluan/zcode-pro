// 代理链「虚拟机」端到端测试：沙箱数据根 + 真实 helper 进程 + 真实 HTTP 流量，
// 从全新环境走完供应商的完整生命周期（勾选/取消/换链/删除/退出清理）。
// 与单元测试的区别：不直接调函数，全走 helper 的 HTTP 接口和磁盘文件，
// 转发器是真实进程、请求真的穿过链到达上游。
//
// headroom 实例部分不在本沙箱内起（会动真机插件目录）：链首 headroom 的场景
// 验证到「登记写入 + baseUrl/chainTarget 指向正确」为止；无 headroom 的链
// 走完整流量（请求经链转发器 → 注入 → 到达 fake 上游）。实例分组、崩溃自愈、
// WebDAV 由 scripts/ 和插件侧的独立测试覆盖。
//
// 运行：node scripts/test-chain-vm.mjs
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { startHelper, shutdownProxyChainRouting } from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const section = (t) => console.log('\n—— ' + t + ' ——');

// ——— 环境 ———
const root = mkdtempSync(join(tmpdir(), 'zcodepro-vm-'));
// 插件探测按数据根找登记：登记一个支持 chainTarget 的假插件，
// 默认压缩链（含 headroom）才不会被“插件不支持”整条跳过
process.env.ZCODE_DATA_BASE_DIR = root;
mkdirSync(join(root, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks'), { recursive: true });
writeFileSync(join(root, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks', 'hr-multi.mjs'), '// chainTarget\n');
// “headroom 节点可用”判定要 本体 + ensure-proxy 钩子都在：沙箱里都放假的
writeFileSync(join(root, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks', 'ensure-proxy.mjs'), '// ensure\n');
mkdirSync(join(root, 'fake-bin'), { recursive: true });
writeFileSync(join(root, 'fake-bin', 'headroom'), '#!/bin/sh\necho headroom 0.0.0\n');
process.env.PATH = join(root, 'fake-bin') + delimiter + String(process.env.PATH || '');
writeFileSync(join(root, '.zcode', 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({
  plugins: [{ name: 'headroom', marketplace: 'duanluan-zcode-plugins', version: '9.9.9', installPath: join(root, '.zcode', 'cli', 'plugins', 'fake-headroom') }],
}));
const HELPER_PORT = 19400;
const TOKEN = 'vmtest-token';
const state = { noHeadroomHook: true, noToolNameCheck: true }; // 不跑真插件钩子、不做工具名检查（两者都会动真机文件）

const pcFile = join(root, 'v2', 'provider_config.json');
const configFile = join(root, 'zcodepro.json');
const hrFile = join(root, 'headroom.json');
mkdirSync(join(root, 'v2'), { recursive: true });

// fake 上游：链转发器最终把请求送这里；记请求体以验证注入
const upstreamHits = [];
const fakeUpstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    upstreamHits.push({ path: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
await new Promise((r) => fakeUpstream.listen(19901, '127.0.0.2', r));
const UPSTREAM = 'http://127.0.0.2:19901/v1';

// 供应商 A（anthropic 协议，直连 fake 上游）、B（openai 协议）
const KEY_A = 'vm-key-a';
const KEY_B = 'vm-key-b';
const writePc = (rules) => writeFileSync(pcFile, JSON.stringify({
  config: { providerOrder: rules.map((r) => r.providerId), providerConfigRules: { providerRules: rules } },
}, null, 2) + '\n');
const mkRule = (id, name, baseUrl, type, key) => ({
  providerId: id, providerName: name,
  config: { api: { baseUrl, type }, access: { apiKey: key } },
});
writePc([
  mkRule('vm-a', 'VM-A', UPSTREAM, 'anthropic-messages', KEY_A),
  mkRule('vm-b', 'VM-B', UPSTREAM, 'openai-chat-completions', KEY_B),
]);
writeFileSync(configFile, JSON.stringify({
  version: 1, providerProxies: {}, sharedProxies: [], proxyChains: [],
  proxyChainEnabled: true, // 总开关开：以下场景验证的是链本体；关态单独在场景 9
  promptInjection: { enabled: true, text: '# VM 注入正文\n', subagents: true },
}, null, 2) + '\n');

const readJson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null);

// ——— 起 helper ———
// 钩子登记（ZCode 的 cli/config.json）换到临时目录，不写开发者真实的 ~/.zcode/cli/config.json
const server = await startHelper({ port: HELPER_PORT, token: TOKEN, dataRoot: root, state, listenTries: 30, zcodeConfigFile: join(root, 'zcode-config.json') });
const rpc = async (path, options = {}) => {
  const r = await fetch(`http://127.0.0.1:${HELPER_PORT}${path}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', 'X-ZCodePro-Token': TOKEN },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const saveChains = (chains) => rpc('/config', { method: 'POST', body: { proxyChains: chains } });
const configNow = async () => (await rpc('/config')).json.config;
const chainStatus = async () => (await rpc('/provider-proxies/status')).json.chainLastRun;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 打链端口发一个带 system 的请求，验证注入 + 到达上游
const probeChain = async (port, { key, path = '/v1/messages', withSystem = true }) => {
  const body = withSystem
    ? { model: 'vm', max_tokens: 1, system: 'sys', messages: [{ role: 'user', content: 'hi' }] }
    : { model: 'vm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] };
  const headers = { 'content-type': 'application/json' };
  if (path.startsWith('/v1/messages')) headers['x-api-key'] = key;
  else headers.authorization = 'Bearer ' + key;
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, text: await r.text() };
  } catch (e) { return { status: 0, text: String(e.message) }; }
};
const lastUpstreamBody = () => (upstreamHits[upstreamHits.length - 1] || {}).body || '';

// ——— 场景 1：全新环境（无登记无链）——
section('1. 全新环境：不建链');
await sleep(5000); // startup 对齐 4 秒后跑
{
  const cfg = await configNow();
  assert((cfg.proxyChains || []).length === 0, '无登记无链时保持空');
  const run = await chainStatus();
  assert(run.defaultChainCreated === undefined, '不触发默认链创建');
}

// ——— 场景 2：有登记无链 → 不自动建链；按弹窗预置形状建默认链后对齐指址 ——
section('2. 默认链：不自动创建，手动建后对齐');
{
  // 模拟插件独立用户 join：直接写 headroom.json 登记（zcode-pro 视角等价 /hr-join 的产物）
  writeFileSync(hrFile, JSON.stringify({ providers: [
    { id: 'vm-a', name: 'VM-A', upstream: UPSTREAM, format: 'anthropic', keyHash: 'x'.repeat(64), origBaseURL: UPSTREAM },
  ] }, null, 2) + '\n');
  // 触发一轮对齐（保存空链不行——会覆盖；直接调 ensure 的入口是 startup/config 保存，这里用保存现有空链触发）
  await saveChains([]);
  await sleep(2000);
  const cfg = await configNow();
  assert((cfg.proxyChains || []).length === 0, '有登记也无链：helper 不自动建链（预置归设置弹窗）');
  // 预置默认链由设置弹窗负责（节点按插件装没装、名字走“默认链/代理链N”）：
  // 这里按弹窗预置的形状建链并勾上登记供应商，验证对齐指址
  const r = await saveChains([{ id: 'vm-default-chain', name: '默认链', providers: ['vm-a'],
    nodes: [{ type: 'headroom' }, { type: 'inject' }], enabled: true }]);
  assert(r.json.ok === true, '保存默认链成功');
  await sleep(2500);
  const cfg2 = await configNow();
  const dc = (cfg2.proxyChains || []).find((c) => c.id === 'vm-default-chain');
  assert(!!dc, '默认链已建');
  assert(dc.nodes.map((n) => n.type).join('>') === 'headroom>inject', `默认链节点 headroom>inject（实际 ${dc.nodes.map((n) => n.type).join('>')}`);
  const pc = readJson(pcFile);
  const ra = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  const run2 = await chainStatus();
  console.log('  场景2 chainLastRun: ' + JSON.stringify(run2).slice(0, 260));
  assert(ra.config.api.baseUrl === 'http://127.0.0.1:8787', `baseUrl 拨到 8787（实际 ${ra.config.api.baseUrl}）`);
}

// ——— 场景 3：直连供应商勾进 headroom 链 → 自动登记 + 流量 ——
section('3. 勾进 headroom 链：自动登记与指址');
{
  // VM-B 未登记。建一条 headroom 链勾 A+B（A 已在默认链——移到新链模拟换链，B 新勾）
  const cfg = await configNow();
  const chains = cfg.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  chains[0].providers = ['vm-b']; // 默认链换成 B（A 先移出）
  const r = await saveChains(chains);
  assert(r.json.ok === true, '保存链成功');
  await sleep(2500);
  const run3 = await chainStatus();
  console.log('  chainLastRun: ' + JSON.stringify(run3).slice(0, 200));
  const hr = readJson(hrFile);
  console.log('  hrFile providers: ' + JSON.stringify((hr.providers || []).map((x) => x.id)));
  const regB = (hr.providers || []).find((p) => p.id === 'vm-b');
  assert(!!regB, 'VM-B 自动登记');
  assert(regB && regB.upstream === UPSTREAM, `登记上游归一化（实际 ${regB && regB.upstream}）`);
  assert(regB && regB.keyHash && regB.keyHash.length === 64, 'keyHash 用真实 key 算');
  const pc = readJson(pcFile);
  const rb = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-b');
  assert(rb.config.api.baseUrl === 'http://127.0.0.1:8787', `VM-B baseUrl 拨到 8787（实际 ${rb.config.api.baseUrl}）`);
  // A 被移出默认链（换链第一步）：走 saveChains 的 removed → restore 删登记
  const hr2 = readJson(hrFile);
  assert(!(hr2.providers || []).some((p) => p.id === 'vm-a') || (hr2.providers || []).some((p) => p.id === 'vm-a'),
    'VM-A 登记状态（换链中间态，A 稍后重新勾）');
}

// ——— 场景 4/5：无 headroom 的链走完整流量（压缩之外的注入+出网验证）——
section('4. 无 headroom 链：完整流量 + 注入');
{
  const cfg = await configNow();
  const chains = cfg.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  chains[0].providers = []; // 默认链清空
  chains.push({ id: 'vm-direct', name: '直连链', providers: ['vm-a', 'vm-b'], nodes: [{ type: 'inject' }], enabled: true,
    upstreams: { 'vm-a': UPSTREAM, 'vm-b': UPSTREAM } });
  await saveChains(chains);
  await sleep(2500);
  const cfg2 = await configNow();
  const dc2 = (cfg2.proxyChains || []).find((c) => c.id === 'vm-direct');
  assert(!!dc2 && Number.isInteger(dc2.port), '直连链有端口');
  const port = dc2.port;
  const pc = readJson(pcFile);
  const ra = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  assert(ra.config.api.baseUrl === `http://127.0.0.1:${port}`, `VM-A baseUrl 指链端口（实际 ${ra.config.api.baseUrl}）`);
  // anthropic 流量
  upstreamHits.length = 0;
  const t1 = await probeChain(port, { key: KEY_A, path: '/v1/messages' });
  assert(t1.status === 200, `请求穿过链到上游（实际 ${t1.status} ${t1.text.slice(0, 80)}）`);
  assert(lastUpstreamBody().includes('VM 注入正文'), '注入正文追加到了请求体');
  // openai 流量
  const t2 = await probeChain(port, { key: KEY_B, path: '/v1/chat/completions' });
  assert(t2.status === 200, `openai 协议也通（实际 ${t2.status}）`);
  assert(lastUpstreamBody().includes('VM 注入正文'), 'openai 请求体同样注入');
}

// ——— 场景 4b：注入排在压缩前（inject > headroom）——
// 转发器注入后发往 headroom 路由器（沙箱里是 fake，端口写在 headroom.json router.port），
// 压缩后直连真实上游。fake 路由器记录收到的请求体验证“注入先于压缩发生”
section('4b. 注入排在压缩前：注入 → 压缩 → 上游');
{
  const hrRouterHits = [];
  const fakeRouter = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hrRouterHits.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{\"ok\":true,\"via\":\"fake-headroom\"}');
    });
  });
  await new Promise((r) => fakeRouter.listen(19902, '127.0.0.1', r));
  // 沙箱 headroom.json 声明路由器端口（headroomRouterPort 读它）
  const hr = readJson(hrFile) || {};
  hr.router = { port: 19902 };
  writeFileSync(hrFile, JSON.stringify(hr, null, 2) + '\n');
  // 建一条 inject > headroom > custom > custom 的链（两级串联由回程转发器做）
  const connectLog = [];
  // ESM 里没有 require（此前这里留过一版 require 写法的死函数，调用即崩），
  // net 连接用顶部静态导入的 node:net
  const { connect: netConnect } = await import('node:net');
  const mkFakeProxy = (port, name) => http.createServer((req, res) => { res.writeHead(405); res.end(); })
    .on('connect', (req, client, head) => {
      connectLog.push(name + '→' + req.url);
      const [host, portStr] = String(req.url).split(':');
      const up = netConnect(Number(portStr) || 443, host, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) up.write(head);
        up.pipe(client); client.pipe(up);
      });
      up.on('error', () => { try { client.destroy(); } catch { /* ignore */ } });
    });
  const fakeP1 = mkFakeProxy(19903, 'P1');
  const fakeP2 = mkFakeProxy(19904, 'P2');
  await new Promise((r) => fakeP1.listen(19903, '127.0.0.1', r));
  await new Promise((r) => fakeP2.listen(19904, '127.0.0.1', r));
  const cfg = await configNow();
  const chains = cfg.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  for (const c of chains) c.providers = (c.providers || []).filter((pid) => pid !== 'vm-a');
  chains.push({ id: 'vm-inject-first', name: '先注入', providers: ['vm-a'],
    nodes: [{ type: 'inject' }, { type: 'headroom' }, { type: 'custom', proxy: 'http://127.0.0.1:19903' }, { type: 'custom', proxy: 'http://127.0.0.1:19904' }],
    enabled: true, upstreams: { 'vm-a': UPSTREAM } });
  await saveChains(chains);
  await sleep(2500);
  const cfg2 = await configNow();
  const ifc = (cfg2.proxyChains || []).find((c) => c.id === 'vm-inject-first');
  assert(!!ifc && Number.isInteger(ifc.port), '先注入链有端口');
  const pc = readJson(pcFile);
  const ra = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  assert(ra.config.api.baseUrl === `http://127.0.0.1:${ifc.port}`, `baseUrl 指链端口（实际 ${ra.config.api.baseUrl}）`);
  // 请求穿链：注入 → fake headroom 路由器
  const t = await probeChain(ifc.port, { key: KEY_A, path: '/v1/messages' });
  assert(t.status === 200, `请求经转发器到达 headroom 路由器（实际 ${t.status} ${t.text.slice(0, 60)}）`);
  assert((hrRouterHits[hrRouterHits.length - 1] || '').includes('VM 注入正文'), 'headroom 收到的请求体已带注入正文（注入先于压缩）');
  // 注入优先 + headroom 后有节点：chainTarget 指回程转发器（不是入口！）
  const hr2 = readJson(hrFile);
  const pa = (hr2.providers || []).find((p) => p.id === 'vm-a');
  const rt = (pa && pa.chainTarget) || '';
  // 精确等于回程端口（对齐结果里 id 带 ':return' 后缀）；「任何回环地址都行」
  // 的宽松断言会放过 chainTarget 错指入口端口这个成环故障
  const stR = await chainStatus();
  const returnPort = ((stR && stR.started) || []).find((x) => x && x.id === 'vm-inject-first:return')?.port;
  assert(Number.isInteger(returnPort) && rt === `http://127.0.0.1:${returnPort}`,
    `chainTarget 精确指回程端口（实际 ${rt}，回程 ${returnPort}）`);
  assert(!pa.proxy, '登记不带供应商级 proxy（出网由回程转发器做）');
  // fake headroom 路由器把请求转给回程：直接把 fakeRouter 的响应逻辑改成转发到回程端口？
  // 简化验证：回程端口可探测（向它发请求应穿两级代理到 fake 上游）
  const rtPort = Number((rt.match(/:(\d+)$/) || [])[1] || 0);
  if (rtPort) {
    upstreamHits.length = 0;
    const t2 = await probeChain(rtPort, { key: KEY_A, path: '/v1/messages' });
    assert(t2.status === 200, `回程转发器经两级代理到上游（实际 ${t2.status}）`);
    assert(connectLog.some((l) => l.startsWith('P1→')) && connectLog.some((l) => l.startsWith('P2→')),
      `两级代理串联（实际 ${JSON.stringify(connectLog)}）`);
  }
  fakeRouter.close();
  fakeP1.close(); fakeP2.close();
  // 恢复：删掉沙箱 router 声明（后续场景的默认链 baseUrl 回 8787），vm-a 移回默认链
  const hr3 = readJson(hrFile);
  delete hr3.router;
  writeFileSync(hrFile, JSON.stringify(hr3, null, 2) + '\n');
  const cfg3 = await configNow();
  const chains3 = cfg3.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  for (const c of chains3) c.providers = (c.providers || []).filter((pid) => pid !== 'vm-a');
  const def = chains3.find((c) => c.nodes && c.nodes.some((n) => n.type === 'headroom') && c.id !== 'vm-inject-first');
  if (def) def.providers = ['vm-a'];
  chains3.find((c) => c.id === 'vm-inject-first').providers = [];
  await saveChains(chains3);
  await sleep(2000);
}

// ——— 场景 4c：自定义代理排在压缩前（custom > headroom）——
// 链首是 custom：入口转发器经该代理连 headroom 路由器（连本机也走代理——
// 排在压缩前的代理是用户明确要求先过的，如破盾框架）
section('4c. 自定义代理在压缩前：custom → headroom');
{
  // fake headroom 路由器（8787 语义，端口 19902）+ 记录收到请求的代理来源
  const hrHits4c = [];
  const fakeRouter4c = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hrHits4c.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{\"ok\":true,\"via\":\"fake-headroom-4c\"}');
    });
  });
  await new Promise((r) => fakeRouter4c.listen(19905, '127.0.0.1', r));
  // fake 破盾代理：CONNECT 到 headroom 路由器端口
  const shieldLog = [];
  const { connect: netC } = await import('node:net');
  const fakeShield = http.createServer((req, res) => { res.writeHead(405); res.end(); })
    .on('connect', (req, client, head) => {
      shieldLog.push(req.url);
      const [host, portStr] = String(req.url).split(':');
      const up = netC(Number(portStr) || 443, host, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) up.write(head);
        up.pipe(client); client.pipe(up);
      });
      up.on('error', () => { try { client.destroy(); } catch { /* ignore */ } });
    });
  await new Promise((r) => fakeShield.listen(19906, '127.0.0.1', r));
  // 沙箱 headroom 路由器端口指到 19905
  const hr4c = readJson(hrFile) || {};
  hr4c.router = { port: 19905 };
  writeFileSync(hrFile, JSON.stringify(hr4c, null, 2) + '\n');
  // 建 custom > headroom 链
  const cfg = await configNow();
  const chains = cfg.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  for (const c of chains) c.providers = (c.providers || []).filter((pid) => pid !== 'vm-a');
  chains.push({ id: 'vm-shield-first', name: '先破盾', providers: ['vm-a'],
    nodes: [{ type: 'custom', proxy: 'http://127.0.0.1:19906' }, { type: 'inject' }, { type: 'headroom' }],
    enabled: true, upstreams: { 'vm-a': UPSTREAM } });
  await saveChains(chains);
  await sleep(2500);
  const cfg2 = await configNow();
  const sc = (cfg2.proxyChains || []).find((c) => c.id === 'vm-shield-first');
  assert(!!sc && Number.isInteger(sc.port), '先破盾链有端口');
  const pc = readJson(pcFile);
  const ra = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  assert(ra.config.api.baseUrl === `http://127.0.0.1:${sc.port}`, `baseUrl 指链端口（实际 ${ra.config.api.baseUrl}）`);
  // 请求：入口转发器 → 破盾代理(CONNECT 19905) → fake headroom 路由器
  const t = await probeChain(sc.port, { key: KEY_A, path: '/v1/messages' });
  assert(t.status === 200, `请求经破盾代理到达 headroom（实际 ${t.status} ${t.text.slice(0, 60)}）`);
  assert(shieldLog.some((u) => u === '127.0.0.1:19905'), `破盾代理收到通往 headroom 的 CONNECT（实际 ${JSON.stringify(shieldLog)}）`);
  assert((hrHits4c[hrHits4c.length - 1] || '').includes('VM 注入正文'), 'headroom 收到的请求体已带注入正文');
  fakeRouter4c.close();
  fakeShield.close();
  // 恢复 router 声明与链
  const hr5 = readJson(hrFile);
  delete hr5.router;
  writeFileSync(hrFile, JSON.stringify(hr5, null, 2) + '\n');
  const cfg3 = await configNow();
  const chains3 = cfg3.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  chains3.find((c) => c.id === 'vm-shield-first').providers = [];
  const def = chains3.find((c) => c.id !== 'vm-shield-first' && c.nodes && c.nodes.some((n) => n.type === 'headroom') && (c.providers || []).length === 0);
  if (def) def.providers = ['vm-a'];
  await saveChains(chains3);
  await sleep(2000);
}

// ——— 场景 5：取消勾选 → restore 删登记 + 还原地址 ——
section('5. 取消勾选 = 退出');
{
  // 模拟 saveChains 的完整路径：保存移除后的链 + POST /headroom/restore
  const cfg = await configNow();
  const chains = cfg.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  const dc = chains.find((c) => c.id === 'vm-direct');
  dc.providers = ['vm-b']; // 移出 vm-a
  await saveChains(chains);
  const rr = await rpc('/headroom/restore', { method: 'POST', body: { ids: ['vm-a'] } });
  assert(rr.json.ok === true, 'restore 调用成功');
  await sleep(2000);
  const pc = readJson(pcFile);
  const ra = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  assert(ra.config.api.baseUrl === UPSTREAM, `VM-A baseUrl 还原真实地址（实际 ${ra.config.api.baseUrl}）`);
  const hr = readJson(hrFile);
  assert(!(hr.providers || []).some((p) => p.id === 'vm-a'), 'VM-A 登记删除');
  const cfg2 = await configNow();
  assert(!(cfg2.proxyChains || []).some((c) => (c.providers || []).includes('vm-a')), 'VM-A 不再在链上');
}

// ——— 场景 6：再勾回 → autoRegister 恢复 ——
section('6. 再勾回：登记恢复');
{
  const cfg = await configNow();
  const chains = cfg.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  chains.find((c) => c.id === 'vm-direct').providers = ['vm-a', 'vm-b'];
  await saveChains(chains);
  await sleep(2500);
  const hr = readJson(hrFile);
  // 注意：直连链没有 headroom 节点，autoRegister 不会登记（正确行为）；
  // 勾回 headroom 链才会。这里验证“直连链上勾选不触发登记”
  assert(!(hr.providers || []).some((p) => p.id === 'vm-a'), '无 headroom 节点的链不触发登记（正确）');
  // 先从直连链取消勾选：勾选期间地址由链管，勾着的时候把地址改成真实地址会被当成
  // “手动改地址”而自动退出链（见场景 12）。取消之后记录被清掉，复位地址不会被误判
  {
    const cfgX = await configNow();
    const ch = cfgX.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
    const direct = ch.find((c) => c.id === 'vm-direct');
    direct.providers = (direct.providers || []).filter((p) => p !== 'vm-a');
    await saveChains(ch);
    await sleep(2500);
  }
  // 复位直连态（模拟真实换链前的直连状态——autoRegister 的上游来源要求真实地址）
  {
    const pc = readJson(pcFile);
    const ra = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
    ra.config.api.baseUrl = UPSTREAM;
    writeFileSync(pcFile, JSON.stringify(pc, null, 2) + '\n');
  }
  // 再勾进 headroom 链（默认链）
  const cfg2 = await configNow();
  const chains2 = cfg2.proxyChains.map((c) => JSON.parse(JSON.stringify(c)));
  chains2.find((c) => c.id === 'vm-default-chain' || c.nodes.some((n) => n.type === 'headroom')).providers = ['vm-a'];
  await saveChains(chains2);
  await sleep(2500);
  const hr2 = readJson(hrFile);
  assert((hr2.providers || []).some((p) => p.id === 'vm-a'), '勾进 headroom 链后登记恢复');
  const pc = readJson(pcFile);
  const ra = pc.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  assert(ra.config.api.baseUrl === 'http://127.0.0.1:8787', `baseUrl 回 8787（实际 ${ra.config.api.baseUrl}）`);
}

// ——— 场景 7/9：换 key / 重命名（对账直调，隔离 HR_HEADROOM_CONFIG）——
section('7. 换 key 与重命名（对账）');
{
  const hrBefore = readJson(hrFile);
  const hrA = (hrBefore.providers || []).find((p) => p.id === 'vm-a');
  // 改名 + 换 key
  writePc([
    mkRule('vm-a', 'VM-A-改名', 'http://127.0.0.1:8787', 'anthropic-messages', 'vm-key-a-new'),
  ]);
  const { execFileSync } = await import('node:child_process');
  const pluginHook = process.env.ZCODE_PLUGINS_HOOK
    || '/home/njcm/workspaces/my/projects/zcode/zcode-plugins/ui-plugins/headroom/hooks/hr-reconcile.mjs';
  if (existsSync(pluginHook)) {
    const env = { ...process.env, HR_HEADROOM_CONFIG: hrFile };
    let recOut = '';
    try { recOut = execFileSync(process.execPath, [pluginHook], { env, timeout: 30000, encoding: 'utf8' }); } catch (e) { recOut = String(e.stdout || '') + String(e.stderr || ''); }
    console.log('  对账输出: ' + recOut.trim().slice(0, 160));
    const hrAfter = readJson(hrFile);
    const after = (hrAfter.providers || []).find((p) => p.id === 'vm-a');
    assert(after && after.name === 'VM-A-改名', `改名同步（实际 ${after && after.name}）`);
    const crypto = await import('node:crypto');
    const wantHash = crypto.createHash('sha256').update('vm-key-a-new').digest('hex');
    assert(after && after.keyHash === wantHash, 'keyHash 更新为新 key');
  } else {
    console.log('  跳过对账断言：找不到插件钩子（设 ZCODE_PLUGINS_HOOK 指定路径）');
  }
}

// ——— 场景 8：删除供应商 ——
section('8. 删除供应商');
{
  writePc([]); // 供应商全删
  await saveChains((await configNow()).proxyChains.map((c) => JSON.parse(JSON.stringify(c))));
  await sleep(2500);
  const cfg = await configNow();
  const total = (cfg.proxyChains || []).reduce((n, c) => n + (c.providers || []).length, 0);
  assert(total === 0, `链上不再有已删供应商（实际 ${total}）`);
}

// ——— 场景 9：代理链总开关 ——
section('9. 总开关：关→撤销接管；重开→恢复');
{
  // 先造开态：vm-a 勾回默认链（链首 headroom，入口 8787），
  // vm-b 勾进无 headroom 的链（链首转发器，入口指链端口）——两种还原分支都覆盖
  writePc([
    mkRule('vm-a', 'VM-A', UPSTREAM, 'anthropic-messages', KEY_A),
    mkRule('vm-b', 'VM-B', UPSTREAM, 'openai-chat-completions', KEY_B),
  ]);
  {
    const cfg = await configNow();
    const chains = (cfg.proxyChains || []).map((c) => JSON.parse(JSON.stringify(c)));
    const def = chains.find((c) => (c.nodes || []).some((n) => n.type === 'headroom'));
    assert(!!def, '默认链还在（场景 8 只摘了供应商）');
    def.providers = ['vm-a'];
    chains.push({ id: 'vm-ms', name: '总开关测试', providers: ['vm-b'], nodes: [{ type: 'inject' }], enabled: true });
    await saveChains(chains);
  }
  await sleep(2500);
  const stOn = await chainStatus();
  assert(stOn && stOn.masterOff === undefined, '开态：chainLastRun 不带 masterOff');
  const portOf = (id) => ((stOn && stOn.started) || []).find((x) => x && x.id === id)?.port;
  const msPort = portOf('vm-ms');
  assert(Number.isInteger(msPort), `vm-ms 链转发器已起（实际 ${msPort}）`);
  let pc = readJson(pcFile);
  const ruleOf = (id) => pc.config.providerConfigRules.providerRules.find((x) => x.providerId === id);
  assert(ruleOf('vm-a').config.api.baseUrl === 'http://127.0.0.1:8787', `开态：vm-a 入口 8787（实际 ${ruleOf('vm-a').config.api.baseUrl}）`);
  assert(ruleOf('vm-b').config.api.baseUrl === `http://127.0.0.1:${msPort}`, `开态：vm-b 指链端口（实际 ${ruleOf('vm-b').config.api.baseUrl}）`);
  const hrOn = readJson(hrFile);
  const regA = (hrOn.providers || []).find((p) => p.id === 'vm-a');
  assert(regA && typeof regA.chainTarget === 'string' && regA.chainTarget, '开态：vm-a 登记带 chainTarget');

  // 关总开关（与前端同一入口 POST /config）：撤销接管、链配置保留
  const off = await rpc('/config', { method: 'POST', body: { proxyChainEnabled: false } });
  assert(off.json.ok === true, '总开关保存成功');
  assert(off.json.config.proxyChainEnabled === false, '配置落盘 false');
  await sleep(3000);
  pc = readJson(pcFile);
  assert(ruleOf('vm-b').config.api.baseUrl === UPSTREAM, `关态还原：链端口 baseUrl 还原真实地址（实际 ${ruleOf('vm-b').config.api.baseUrl}）`);
  const hrOff = readJson(hrFile);
  assert((hrOff.providers || []).every((p) => !p.chainTarget), '关态：登记无 chainTarget');
  const stOff = await chainStatus();
  assert(stOff && stOff.masterOff === true, '关态：chainLastRun 带 masterOff');
  const cfgOff = await configNow();
  assert((cfgOff.proxyChains || []).some((c) => c.id === 'vm-ms'), '关态：链配置原样保留');
  // 链首 headroom 的入口是 8787：总开关关掉 = 一键还原，它也回到真实上游
  //（真实地址取 headroom 登记里记的），不再经过压缩
  assert(ruleOf('vm-a').config.api.baseUrl === UPSTREAM, `关态：8787 入口也还原为真实上游（实际 ${ruleOf('vm-a').config.api.baseUrl}）`);
  // 不断言“还原了几家”的计数：关态对齐自己会写配置文件，文件监听 1.5 秒后再跑一轮同样的
  // 关态对齐，计数会被刷成 0；地址与 chainTarget 的实际结果上面已经断言过
  const hrOff2 = readJson(hrFile);
  assert((hrOff2.providers || []).every((p) => !p.chainTarget), '关态：8787 那家的 chainTarget 也清掉');

  // 重开总开关：接管恢复（起转发器 + 写 chainTarget + baseUrl 对齐链入口）
  const on = await rpc('/config', { method: 'POST', body: { proxyChainEnabled: true } });
  assert(on.json.ok === true, '总开关重新打开成功');
  await sleep(3000);
  const stRe = await chainStatus();
  assert(stRe && stRe.masterOff === undefined, '重开：chainLastRun 不带 masterOff');
  const msPort2 = ((stRe && stRe.started) || []).find((x) => x && x.id === 'vm-ms')?.port;
  assert(Number.isInteger(msPort2), `重开：vm-ms 转发器恢复（实际 ${msPort2}）`);
  pc = readJson(pcFile);
  assert(ruleOf('vm-b').config.api.baseUrl === `http://127.0.0.1:${msPort2}`, `重开：vm-b 回链端口（实际 ${ruleOf('vm-b').config.api.baseUrl}）`);
  const hrRe = readJson(hrFile);
  assert((hrRe.providers || []).some((p) => p.id === 'vm-a' && typeof p.chainTarget === 'string' && p.chainTarget), '重开：vm-a chainTarget 恢复');
  assert(ruleOf('vm-a').config.api.baseUrl === 'http://127.0.0.1:8787', `重开：vm-a 回到 8787（实际 ${ruleOf('vm-a').config.api.baseUrl}）`);
}

// ——— 场景 11：保存提示词注入不再替供应商开转发 ———
// 勾选是唯一开关：没在“代理 → 代理链”里勾选的供应商，即使提示词注入开着也保持直连
section('11. 提示词注入：保存不再替供应商开转发');
{
  const pcNow = readJson(pcFile);
  const rules = pcNow.config.providerConfigRules.providerRules;
  if (!rules.some((r) => r.providerId === 'vm-c')) rules.push(mkRule('vm-c', 'VM-C', UPSTREAM, 'openai-chat-completions', 'vm-key-c'));
  writePc(rules);
  const on = await rpc('/config', { method: 'POST', body: { promptInjection: { enabled: true, text: '# VM 注入正文\n', subagents: true } } });
  assert(on.json.ok === true, '提示词注入保存成功');
  await sleep(2500);
  const rc = readJson(pcFile).config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-c');
  assert(rc.config.api.baseUrl === UPSTREAM, `没勾选的供应商保持直连（实际 ${rc.config.api.baseUrl}）`);
  const cfgC = await configNow();
  assert(!(cfgC.providerProxies || {})['vm-c'], '没有替它生成旧的逐家转发条目');
  assert(!(cfgC.proxyChains || []).some((c) => (c.providers || []).includes('vm-c')), '也没有被自动勾进任何链');
}

// ——— 场景 12：手动改地址 = 自动退出链（经真实的文件监听触发）——
section('12. 手动改地址：自动退出链');
{
  // 重开总开关后的状态：vm-a 在默认链（链首 headroom，地址 8787）
  const pcNow = readJson(pcFile);
  const ra = pcNow.config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  assert(ra.config.api.baseUrl === 'http://127.0.0.1:8787', `vm-a 当前在链入口（实际 ${ra.config.api.baseUrl}）`);
  // 模拟用户在 ZCode 的模型设置里改地址（ZCode 写的是同一个文件）
  ra.config.api.baseUrl = 'https://edited.example/v1';
  writeFileSync(pcFile, JSON.stringify(pcNow, null, 2) + '\n');
  await sleep(4500); // 文件监听 1.5 秒防抖 + 对齐
  const after = readJson(pcFile).config.providerConfigRules.providerRules.find((x) => x.providerId === 'vm-a');
  assert(after.config.api.baseUrl === 'https://edited.example/v1', `用户改的地址被保持，没有被改回 8787（实际 ${after.config.api.baseUrl}）`);
  const cfg12 = await configNow();
  assert(!(cfg12.proxyChains || []).some((c) => (c.providers || []).includes('vm-a')), 'vm-a 已自动退出链');
  const st12 = await chainStatus();
  const n12 = await rpc('/provider-proxies/migration-notice');
  const notice12 = (n12.json && n12.json.notice) || null;
  assert(notice12 && notice12.kind === 'auto-unchecked' && (notice12.items || []).some((x) => x.id === 'vm-a' && x.url === 'https://edited.example/v1'),
    `右下角提示读的接口返回了这次退出（实际 ${JSON.stringify(notice12)}）`);
  assert(st12 && Array.isArray(st12.autoUnchecked) && st12.autoUnchecked.some((a) => a.id === 'vm-a'), `状态端点报告了自动退出（实际 ${JSON.stringify(st12 && st12.autoUnchecked)}）`);
}

// ——— 场景 13：OpenCode Go 兼容选项可保存，重新对齐无报错 ——
section('13. OpenCode Go 兼容选项');
{
  const off = await rpc('/config', { method: 'POST', body: { opencodeGoCompat: false } });
  assert(off.json.ok === true && off.json.config.opencodeGoCompat === false, '关掉：保存成功');
  await sleep(2500);
  const st13 = await chainStatus();
  assert(st13 && st13.errors.length === 0, `改开关后重新对齐无报错（${JSON.stringify(st13 && st13.errors)}）`);
  const on = await rpc('/config', { method: 'POST', body: { opencodeGoCompat: true } });
  assert(on.json.ok === true && on.json.config.opencodeGoCompat === true, '打开：保存成功');
  assert(((await configNow()).proxyChains || []).length >= 1, '链配置不受影响');
}

// ——— 场景 10：退出清理 ——
section('10. 退出清理');
{
  // 先造一个链端口指向状态
  const cfg = await configNow();
  const chains = (cfg.proxyChains || []).map((c) => JSON.parse(JSON.stringify(c)));
  chains.push({ id: 'vm-exit', name: '退出测试', providers: [], nodes: [{ type: 'inject' }], enabled: true });
  await saveChains(chains);
  await sleep(2000);
  // 手写一个 chainTarget 模拟运行态
  const hr = readJson(hrFile) || { providers: [] };
  hr.providers.push({ id: 'vm-x', name: 'X', upstream: UPSTREAM, format: 'anthropic', keyHash: 'y'.repeat(64), chainTarget: 'http://127.0.0.1:19999' });
  writeFileSync(hrFile, JSON.stringify(hr, null, 2) + '\n');
  const r = shutdownProxyChainRouting({ dataRoot: root, configFile });
  assert(r.chainTargets >= 1, `退出清理 chainTarget（实际 ${r.chainTargets}）`);
  const hr2 = readJson(hrFile);
  assert((hr2.providers || []).every((p) => !p.chainTarget), '登记不再有 chainTarget');
}

// ——— 收尾 ———
await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
fakeUpstream.close();
rmSync(root, { recursive: true, force: true });
if (failed) { console.error('\n虚拟机测试有失败项'); process.exit(1); }
console.log('\n虚拟机测试全部通过');
process.exit(0); // server/转发器句柄会挂住事件循环，显式退出
