// “勾选是唯一开关”的回归：旧的逐家转发（providerProxies）并入代理链。
//   1. 迁移计划：旧条目按节点分组转成链里的勾选，真实地址记进链的 upstreams
//   2. 带运行态的迁移：旧转发器被停、供应商改到链入口、总开关自动打开；取消勾选后保持直连
//   3. 转发器巡检：转发器不在监听时自动重新对齐拉起
//  3b. 巡检顺带探走链的 headroom 实例：实例端口不在监听时让插件补起
//   4. 命令行还原：总开关关掉、链上供应商改回真实上游、chainTarget 清掉
// 数据根与端口都在沙箱里（/var/tmp、197xx 段），不碰真机的 ~/.zcode 与 1873x 段。
// 运行：node scripts/test-chain-only.mjs
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { ProviderProxyManager, isOpenCodeGoUrl, opencodeGoHeaders } from '../src/host/provider-proxy.mjs';
import http from 'node:http';

import {
  countForwardersDown, ensureProxyChains, headroomEndpointsDown, planProviderProxiesMigration,
  restoreChainMembersToReal, restoreProviders, restoreProvidersCli, runForwarderHealthCheck, writeHealthNotice,
} from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const section = (t) => console.log('\n—— ' + t + ' ——');
const hashOf = (k) => createHash('sha256').update(k).digest('hex');

// Linux 放 /var/tmp（不占内存），Windows 没有该路径、用系统临时目录
const TMP_BASE = process.platform === 'win32' ? tmpdir() : '/var/tmp';
const mkSandbox = (prefix) => {
  const root = mkdtempSync(join(TMP_BASE, `zcodepro-chainonly-${prefix}-`));
  mkdirSync(join(root, 'v2'), { recursive: true });
  // 插件探测按数据根找登记（<数据根>/.zcode/cli/plugins/installed_plugins.json）：
  // 数据根切进沙箱，fakePlugin 才真正生效，测试不依赖宿主机装没装 headroom
  process.env.ZCODE_DATA_BASE_DIR = root;
  return root;
};
// 让 helper 认为装了支持链转发的 headroom 插件（它按数据根找插件登记），
// 否则含 headroom 节点的链会被整条跳过。
// “headroom 节点可用”判定要 本体 + ensure-proxy 钩子都在：这里都放假的，
// 含 headroom 的链才按完整拓扑对齐，测试不依赖宿主机装没装 headroom
const fakePlugin = (root) => {
  const dir = join(root, '.zcode', 'cli', 'plugins', 'fake-headroom');
  mkdirSync(join(dir, 'hooks'), { recursive: true });
  writeFileSync(join(dir, 'hooks', 'hr-multi.mjs'), '// chainTarget\n');
  writeFileSync(join(dir, 'hooks', 'ensure-proxy.mjs'), '// ensure\n');
  const bin = join(root, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'headroom'), '#!/bin/sh\necho headroom 0.0.0\n');
  process.env.PATH = bin + delimiter + String(process.env.PATH || '');
  writeFileSync(join(root, '.zcode', 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: [{ name: 'headroom', marketplace: 'duanluan-zcode-plugins', version: '9.9.9', installPath: dir }],
  }));
};
const writePc = (root, rules) => writeFileSync(join(root, 'v2', 'provider_config.json'), JSON.stringify({
  config: { providerOrder: rules.map((r) => r.providerId), providerConfigRules: { providerRules: rules } },
}, null, 2) + '\n');
const rule = (id, baseUrl) => ({
  providerId: id, providerName: id.toUpperCase(),
  config: { api: { baseUrl, type: 'anthropic-messages' }, access: { apiKey: 'key-' + id } },
});
const urlOf = (root, id) => JSON.parse(readFileSync(join(root, 'v2', 'provider_config.json'), 'utf8'))
  .config.providerConfigRules.providerRules.find((r) => r.providerId === id).config.api.baseUrl;
const cfgOf = (root) => JSON.parse(readFileSync(join(root, 'zcodepro.json'), 'utf8'));
const writeCfg = (root, cfg) => writeFileSync(join(root, 'zcodepro.json'), JSON.stringify(cfg, null, 2) + '\n');
const hrOf = (root) => JSON.parse(readFileSync(join(root, 'headroom.json'), 'utf8'));

// ——— 1. 迁移计划 ———
section('1. 迁移计划');
{
  const root = mkSandbox('plan');
  fakePlugin(root);
  writePc(root, [
    rule('a', 'http://127.0.0.1:19761'), // 地址指着旧转发端口
    rule('b', 'https://b.example/v1'),
    rule('c', 'http://127.0.0.1:19763'),
    rule('d', 'https://d.example/v1'),
    rule('e', 'https://e.example/v1'),
    rule('g', 'http://127.0.0.1:19767'),
    rule('h', 'http://127.0.0.1:19768'),
    // f 已被删除：规则里没有
  ]);
  writeFileSync(join(root, 'headroom.json'), JSON.stringify({ providers: [
    { id: 'a', name: 'A', upstream: 'https://a.example/v1', format: 'anthropic', keyHash: 'ha', origBaseURL: 'https://a.example/v1' },
    { id: 'g', name: 'G', upstream: 'https://g.example/v1', format: 'anthropic', keyHash: 'hg' },
  ] }, null, 2) + '\n');
  const cfg = {
    proxyChainEnabled: false, sharedProxies: [],
    providerProxies: {
      a: { enabled: true, port: 19761, upstream: 'http://127.0.0.1:8787', nodes: [] },
      b: { enabled: true, port: 19762, upstream: 'https://b.example/v1/chat/completions', nodes: [] },
      c: { enabled: true, port: 19763, upstream: 'https://c.example/v1', nodes: [{ type: 'custom', proxy: 'http://127.0.0.1:7890' }] },
      d: { enabled: false, port: 19764, upstream: 'https://d.example/v1', nodes: [] },
      e: { enabled: true, port: 19765, upstream: 'https://e.example/v1', nodes: [] },
      f: { enabled: true, port: 19766, upstream: 'https://f.example/v1', nodes: [] },
      g: { enabled: true, port: 19767, upstream: null, nodes: [] },
      h: { enabled: true, port: 19768, upstream: null, nodes: [] },
    },
    proxyChains: [{ id: 'x', name: 'x', providers: ['e'], nodes: [{ type: 'inject' }], enabled: true }],
  };
  const plan = planProviderProxiesMigration({ dataRoot: root, config: cfg });
  const byProviders = (ids) => plan.groups.find((g) => JSON.stringify(g.providers) === JSON.stringify(ids));
  const gA = byProviders(['a']);
  assert(!!gA && JSON.stringify(gA.nodes) === JSON.stringify([{ type: 'headroom' }, { type: 'inject' }]), `上游是 headroom 路由 → 链首放 headroom（实际 ${JSON.stringify(gA && gA.nodes)}）`);
  assert(gA && gA.name === '压缩' && gA.upstreams.a === 'https://a.example/v1', `名字叫“压缩”，真实地址从登记里取（实际 ${JSON.stringify(gA && { name: gA.name, upstreams: gA.upstreams })}）`);
  const gB = byProviders(['b', 'g']);
  assert(!!gB && JSON.stringify(gB.nodes) === JSON.stringify([{ type: 'inject' }]), `上游是真实地址的并成一条只有注入的链（实际 ${JSON.stringify(gB && gB.nodes)}）`);
  assert(gB && gB.name === '提示词注入' && gB.upstreams.b === 'https://b.example/v1' && gB.upstreams.g === 'https://g.example/v1',
    `真实地址记进 upstreams 且不带端点尾巴（实际 ${JSON.stringify(gB && gB.upstreams)}）`);
  const gC = byProviders(['c']);
  assert(!!gC && JSON.stringify(gC.nodes) === JSON.stringify([{ type: 'custom', proxy: 'http://127.0.0.1:7890' }, { type: 'inject' }]) && gC.name === '自定义代理',
    `自定义代理节点保留在注入之前（实际 ${JSON.stringify(gC && gC.nodes)}）`);
  assert(JSON.stringify(plan.migratedIds.slice().sort()) === JSON.stringify(['a', 'b', 'c', 'e', 'f', 'g']),
    `处理掉的条目：在用的、已在链里的、供应商已删的（实际 ${JSON.stringify(plan.migratedIds)}）`);
  assert(JSON.stringify(plan.skipped) === JSON.stringify([{ id: 'h', reason: '没有可用的真实上游' }]), `找不到真实上游也不经过 headroom 的跳过（实际 ${JSON.stringify(plan.skipped)}）`);
  const restoredIds = plan.restored.map((r) => r.id).sort();
  assert(JSON.stringify(restoredIds) === JSON.stringify(['a', 'c', 'g']), `只有地址还指着旧转发端口的才需要改走（实际 ${JSON.stringify(restoredIds)}）`);
  assert(plan.restored.find((r) => r.id === 'a').url === 'https://a.example/v1', 'a 改走去真实地址');
  // 兼容端口：各家的旧转发端口留给所在的链（已在链里的 e 挂到它原来那条链上）
  assert(JSON.stringify(gA.legacyPorts) === JSON.stringify([19761]) && JSON.stringify(gB.legacyPorts) === JSON.stringify([19762, 19767]) && JSON.stringify(gC.legacyPorts) === JSON.stringify([19763]),
    `旧转发端口留作链的兼容端口（实际 ${JSON.stringify([gA && gA.legacyPorts, gB && gB.legacyPorts, gC && gC.legacyPorts])}）`);
  assert(JSON.stringify(plan.attach) === JSON.stringify([{ chainId: 'x', ports: [19765] }]), `已在链里的供应商，旧端口挂到那条链（实际 ${JSON.stringify(plan.attach)}）`);
  // 幂等：没有开着的旧条目时什么都不做
  const again = planProviderProxiesMigration({ dataRoot: root, config: { ...cfg, providerProxies: { d: cfg.providerProxies.d } } });
  assert(again.groups.length === 0 && again.migratedIds.length === 0, '关着的旧条目不动，计划为空');
  rmSync(root, { recursive: true, force: true });
}

// ——— 2. 带运行态的迁移 ———
section('2. 迁移：旧转发器停掉、供应商进链、总开关打开');
{
  const root = mkSandbox('live');
  fakePlugin(root);
  const REAL1 = 'https://one.example/v1';
  const REAL2 = 'https://two.example/v1';
  writePc(root, [rule('p1', 'http://127.0.0.1:19771'), rule('p2', 'http://127.0.0.1:19772')]);
  writeFileSync(join(root, 'headroom.json'), JSON.stringify({ providers: [
    { id: 'p1', name: 'P1', upstream: REAL1, format: 'anthropic', keyHash: hashOf('key-p1') },
    { id: 'p2', name: 'P2', upstream: REAL2, format: 'anthropic', keyHash: hashOf('key-p2') },
  ] }, null, 2) + '\n');
  const cf = join(root, 'zcodepro.json');
  writeCfg(root, {
    proxyChainEnabled: false, sharedProxies: [],
    providerProxies: {
      p1: { enabled: true, port: 19771, upstream: 'http://127.0.0.1:8787', nodes: [] },
      p2: { enabled: true, port: 19772, upstream: 'http://127.0.0.1:8787', nodes: [] },
    },
    proxyChains: [{ id: 'off', name: '停用的旧链', providers: [], nodes: [{ type: 'headroom' }, { type: 'inject' }], port: 19781, enabled: false }],
    promptInjection: { enabled: true, text: '# 注入\n', subagents: false },
  });
  const state = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager(), providerProxyOwnedPorts: [] };
  // 模拟升级前就在跑的旧转发器
  await state.providerProxyManager.ensure({ upstream: 'http://127.0.0.1:8787', port: 19771, proxyUrls: [] });
  const legacyFw = state.providerProxyManager.forwarders.get(19771);
  state.providerProxyOwnedPorts = [19771];

  const run = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'startup' });
  assert(run.errors.length === 0, `对齐无报错（${run.errors.join('；')}）`);
  assert(run.migrated === 2, `迁移了 2 个旧条目（实际 ${run.migrated}）`);
  const cfg1 = cfgOf(root);
  const chain = cfg1.proxyChains.find((c) => JSON.stringify(c.providers) === JSON.stringify(['p1', 'p2']));
  assert(!!chain && JSON.stringify(chain.nodes) === JSON.stringify([{ type: 'headroom' }, { type: 'inject' }]), `两家并成一条 headroom>注入 的链（实际 ${JSON.stringify(chain && chain.nodes)}）`);
  assert(chain && chain.upstreams.p1 === REAL1 && chain.upstreams.p2 === REAL2, '真实地址记进链的 upstreams');
  assert(cfg1.proxyChainEnabled === true, '总开关自动打开');
  assert(Object.keys(cfg1.providerProxies).length === 0, `旧条目全部删掉（实际 ${JSON.stringify(Object.keys(cfg1.providerProxies))}）`);
  assert(cfg1.proxyChains.some((c) => c.id === 'off' && c.enabled === false), '原有的停用链原样保留');
  assert(run.stopped.includes(19771), `旧的转发器被停掉（stopped=${JSON.stringify(run.stopped)}）`);
  // 旧转发器被停掉后，同一个端口上重新起的是“兼容转发器”（配置不同、不注入），不是原来那个
  assert(state.providerProxyManager.forwarders.get(19771) !== legacyFw, '旧转发器已被替换');
  assert(state.providerProxyOwnedPorts.length === 0, '旧转发器的端口记录清空');
  assert(run.started.some((s) => s.id === chain.id), `链转发器已起（${JSON.stringify(run.started)}）`);
  assert(chain.port && chain.port !== 19771 && chain.port !== 19772, `迁移出来的链自己的端口避开兼容端口（实际 ${chain.port}）`);
  assert(JSON.stringify(chain.legacyPorts) === JSON.stringify([19771, 19772]), `旧转发端口记为兼容端口（实际 ${JSON.stringify(chain.legacyPorts)}）`);
  assert(run.started.some((s) => s.id === chain.id + ':compat' && s.port === 19771) && run.started.some((s) => s.id === chain.id + ':compat' && s.port === 19772),
    `两个旧端口上各起了一个兼容转发器（${JSON.stringify(run.started)}）`);
  const shim = state.providerProxyManager.forwarders.get(19772);
  assert(!!shim && shim.upstream === 'http://127.0.0.1:8787' && shim.injector === null, `兼容转发器原样转到链入口 8787、不注入（实际 ${JSON.stringify(shim && { upstream: shim.upstream, injector: typeof shim.injector })}）`);
  assert(state.proxyChainOwnedPorts.includes(19771) && state.proxyChainOwnedPorts.includes(19772), '兼容端口归代理链管理');
  assert(urlOf(root, 'p1') === 'http://127.0.0.1:8787' && urlOf(root, 'p2') === 'http://127.0.0.1:8787', `供应商地址改到链入口 8787（实际 ${urlOf(root, 'p1')} / ${urlOf(root, 'p2')}）`);
  const hr = hrOf(root);
  assert(hr.providers.every((p) => typeof p.chainTarget === 'string' && p.chainTarget), 'headroom 登记写上 chainTarget');

  // 再对齐一轮：没有旧条目可迁，状态稳定
  const run2 = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'watch' });
  assert(run2.migrated === undefined && run2.errors.length === 0, '第二轮对齐无迁移、无报错');
  assert(urlOf(root, 'p1') === 'http://127.0.0.1:8787', '地址稳定');

  // 取消勾选 = 还原并保持直连（界面的做法：从链里移走 + 调还原）
  const cfg2 = cfgOf(root);
  cfg2.proxyChains.find((c) => c.id === chain.id).providers = ['p2'];
  writeCfg(root, cfg2);
  restoreProviders({ dataRoot: root, configFile: cf, ids: ['p1'] });
  assert(urlOf(root, 'p1') === REAL1, `取消勾选后还原为真实地址（实际 ${urlOf(root, 'p1')}）`);
  await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'watch' });
  assert(urlOf(root, 'p1') === REAL1, `再对齐地址仍是真实地址，没有被改回本机端口（实际 ${urlOf(root, 'p1')}）`);
  assert(urlOf(root, 'p2') === 'http://127.0.0.1:8787', '还在链上的不受影响');

  // 总开关关掉 = 一键还原：指向 8787 的也回到真实地址，配置保留
  const cfg3 = cfgOf(root);
  cfg3.proxyChainEnabled = false;
  writeCfg(root, cfg3);
  const off = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'config' });
  assert(off.masterOff === true && urlOf(root, 'p2') === REAL2, `总开关关闭：p2 还原为真实地址（实际 ${urlOf(root, 'p2')}，errors=${JSON.stringify(off.errors)}）`);
  assert(!state.providerProxyManager.status().some((f) => f.port === 19771 || f.port === 19772), '总开关关闭：兼容转发器一并停掉');
  assert(hrOf(root).providers.every((p) => !p.chainTarget), 'chainTarget 清掉');
  assert(cfgOf(root).proxyChains.some((c) => c.id === chain.id && c.providers.length === 1), '链配置保留');
  assert(off.restored >= 1, `对齐结果记下还原了几家（实际 ${off.restored}）`);

  await state.providerProxyManager.stopAll();
  rmSync(root, { recursive: true, force: true });
}

// ——— 3. 转发器巡检 ———
section('3. 转发器巡检');
{
  const root = mkSandbox('health');
  const PORT = 19791;
  writePc(root, [rule('p', 'http://127.0.0.1:' + PORT)]);
  const cf = join(root, 'zcodepro.json');
  writeCfg(root, {
    proxyChainEnabled: true, sharedProxies: [], providerProxies: {},
    proxyChains: [{ id: 'c', name: 'c', providers: ['p'], nodes: [{ type: 'inject' }], port: PORT, upstreams: { p: 'https://p.example/v1' }, enabled: true }],
    promptInjection: { enabled: true, text: '# 注入\n', subagents: false },
  });
  const state = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager() };
  await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'test' });
  assert(countForwardersDown(state) === 0, '刚对齐完转发器都在监听');
  // 模拟转发器异常停止：直接关掉它的监听（管理器里还留着这一项）
  state.providerProxyManager.forwarders.get(PORT).server.close();
  await new Promise((r) => setTimeout(r, 50));
  assert(countForwardersDown(state) === 1, '巡检能发现不在监听的转发器');
  state.proxyChainAligning = true;
  assert(await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf }) === 0, '对齐进行中时巡检不插手');
  state.proxyChainAligning = false;
  assert(await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf }) === 1, '巡检报出 1 个不在监听');
  assert(countForwardersDown(state) === 0, '巡检后转发器被重新拉起');
  assert(state.proxyChainAligning === false, '对齐结束标志复位');
  // 右下角提示：巡检发现转发器掉了要写一份提示，端口对得上；重新对齐后已恢复
  const hnFile = join(root, 'proxy-health-notice.json');
  const hn = JSON.parse(readFileSync(hnFile, 'utf8'));
  assert(hn.kind === 'health' && hn.items.length === 1 && hn.items[0].type === 'forwarder'
    && hn.items[0].ports.includes(PORT) && hn.items[0].stillDown === undefined, '转发器掉了：写了巡检提示，端口对得上，已恢复');
  // 同一个问题连续出现只提示一次；巡检恢复正常（清掉记录）后再出问题会重新提示
  const ns = {};
  const item = { type: 'headroom', ports: [19799, 19791] };
  assert(writeHealthNotice(root, ns, item) === true, '第一次发现问题：写提示');
  const firstAt = JSON.parse(readFileSync(hnFile, 'utf8')).at;
  assert(JSON.parse(readFileSync(hnFile, 'utf8')).items[0].ports.join(',') === '19791,19799', '提示里的端口去重并排序');
  assert(writeHealthNotice(root, ns, item) === false && JSON.parse(readFileSync(hnFile, 'utf8')).at === firstAt, '同一问题再出现：不重复写');
  ns.healthNoticeKey = null;
  await new Promise((r) => setTimeout(r, 5)); // 写入时间精确到毫秒，隔几毫秒让两次的 at 不同
  assert(writeHealthNotice(root, ns, item) === true && JSON.parse(readFileSync(hnFile, 'utf8')).at !== firstAt, '恢复后再出问题：重新提示');
  // 写文件失败时不能记“已提示”，否则下一轮被当成提示过、卡片永远出不来
  rmSync(hnFile);
  mkdirSync(hnFile); // 用目录占住文件名，写入必然失败
  const ns2 = {};
  assert(writeHealthNotice(root, ns2, item) === false, '提示文件写不进去：报没写成');
  assert(ns2.healthNoticeKey === undefined, '写失败不记“已提示”');
  rmSync(hnFile, { recursive: true });
  assert(writeHealthNotice(root, ns2, item) === true, '恢复可写后能补写提示');
  rmSync(hnFile);
  await state.providerProxyManager.stopAll();
  rmSync(root, { recursive: true, force: true });
}

// ——— 3b. 走链的 headroom 实例不在监听时让插件补起 ———
section('3b. headroom 实例巡检');
{
  const root = mkSandbox('health-hr');
  const PORT = 19792; // 链转发器的端口，顺便当作“在监听”的实例端口
  const DEAD = 19799; // 没人监听的端口，当作掉了的实例
  writePc(root, [rule('p', 'http://127.0.0.1:' + PORT)]);
  const cf = join(root, 'zcodepro.json');
  writeCfg(root, {
    proxyChainEnabled: true, sharedProxies: [], providerProxies: {},
    proxyChains: [{ id: 'c', name: 'c', providers: ['p'], nodes: [{ type: 'inject' }], port: PORT, upstreams: { p: 'https://p.example/v1' }, enabled: true }],
    promptInjection: { enabled: true, text: '# 注入\n', subagents: false },
  });
  const fwState = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager() };
  await ensureProxyChains({ dataRoot: root, configFile: cf, state: fwState, reason: 'test' });
  // 实例表：一个走链的实例掉了、一个在监听；另有一条不走链的分组也指着空端口——
  // 那是 headroom 插件自己的事，不在巡检范围
  const liveKey = `openai|chain:http://127.0.0.1:${PORT}`;
  const deadKey = `anthropic|chain:http://127.0.0.1:${PORT}`;
  const hrFile = join(root, 'headroom.json');
  const writeInstances = (instances) => writeFileSync(hrFile, JSON.stringify({ providers: [], instances }));
  writeInstances({ [deadKey]: DEAD, [liveKey]: PORT, 'anthropic|https://direct.example/v1': DEAD });
  const found = await headroomEndpointsDown(root);
  assert(found.length === 1 && found[0].key === deadKey && found[0].port === DEAD, '只报出走链且不在监听的那个实例（不看直连分组）');
  // 插件钩子用替身记录调用（noHeadroomHook 是隔离开关：不跑真正的插件）
  const calls = [];
  const recorder = async (...args) => { calls.push(args); return { ok: true }; };
  const failHook = async () => ({ ok: false, error: 'boom' });
  const state = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager() };
  assert(await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf, headroomHook: recorder }) === 0, '转发器都在监听时返回 0');
  assert(calls.length === 1 && calls[0][0][0] === 'ensure', '实例掉了：让 headroom 跑了一次 ensure');
  // 右下角提示只留给补起失败：补起成功属于常规恢复（启动初期实例常要十几秒才监听），不写提示打扰
  const hnFile = join(root, 'proxy-health-notice.json');
  const readHn = () => JSON.parse(readFileSync(hnFile, 'utf8'));
  assert(!existsSync(hnFile), '补起成功：不写巡检提示');
  // 插件补起失败：写提示，类型和端口对得上，并带上原因
  await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf, headroomHook: failHook });
  assert(readHn().items[0].type === 'headroom' && readHn().items[0].ports.join(',') === String(DEAD)
    && readHn().items[0].failed === true && readHn().items[0].error === 'boom', '补起失败：提示里写明端口与失败原因');
  assert(await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf }) === 0, '没传替身时巡检照常返回');
  // 实例补起来之后不再触发，巡检提示的记录也清掉（下次出问题重新提示）
  writeInstances({ [deadKey]: PORT, [liveKey]: PORT });
  await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf, headroomHook: recorder });
  assert(calls.length === 1, '实例都在监听：没有再触发');
  assert(state.healthNoticeKey === null, '都正常后清掉“上次提示过的问题”');
  // 路由器也归巡检：实例都在、只有路由器没了——勾了链的供应商入口就是它
  const DEAD2 = 19798;
  writeFileSync(hrFile, JSON.stringify({
    providers: [{ id: 'x', name: 'X' }], router: { port: DEAD2 }, instances: { [liveKey]: PORT },
  }));
  const found2 = await headroomEndpointsDown(root);
  assert(found2.some((x) => x.type === 'router' && x.port === DEAD2)
    && !found2.some((x) => x.type === 'headroom'), '实例都在、只有路由器没了：只报路由器');
  await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf, headroomHook: failHook });
  const hnRouter = readHn();
  assert(hnRouter.items.length === 1 && hnRouter.items[0].type === 'router' && hnRouter.items[0].ports[0] === DEAD2
    && hnRouter.items[0].failed === true, '补起失败：提示里写明是路由器不在监听');
  // 实例和路由器同时掉：一条提示里两条都写
  writeFileSync(hrFile, JSON.stringify({
    providers: [{ id: 'x' }], router: { port: DEAD2 }, instances: { [deadKey]: DEAD },
  }));
  await runForwarderHealthCheck(state, { dataRoot: root, configFile: cf, headroomHook: failHook });
  const hnBoth = readHn();
  assert(hnBoth.items.length === 2 && hnBoth.items.some((x) => x.type === 'router')
    && hnBoth.items.some((x) => x.type === 'headroom'), '两个都掉：一条提示里都写上');
  // 路由器活着时不报
  writeFileSync(hrFile, JSON.stringify({ providers: [{ id: 'x' }], router: { port: PORT }, instances: {} }));
  assert((await headroomEndpointsDown(root)).length === 0, '路由器活着：不再报');
  // 没有 headroom.json（没装插件）：按没有实例处理
  rmSync(hrFile);
  assert((await headroomEndpointsDown(root)).length === 0, '没有 headroom.json 时当作没有实例');
  await fwState.providerProxyManager.stopAll();
  rmSync(root, { recursive: true, force: true });
}
section('4. 命令行还原');
{
  const root = mkSandbox('cli');
  fakePlugin(root);
  writePc(root, [
    rule('m1', 'http://127.0.0.1:8787'),       // 链上，地址在 8787，登记里有真实地址
    rule('m2', 'http://127.0.0.1:19795'),      // 链上，地址在链端口
    rule('m3', 'http://127.0.0.1:8787'),       // 链上，但哪里都没有真实地址 → 还原不了
    rule('n1', 'http://127.0.0.1:8787'),       // 不在链上，只接入了 headroom → 不动
    rule('n2', 'http://127.0.0.1:18745'),      // 不在链上，地址指着旧转发端口（1873x 段）→ 一并还原
  ]);
  writeFileSync(join(root, 'headroom.json'), JSON.stringify({ providers: [
    { id: 'm1', name: 'M1', upstream: 'https://m1.example/v1', format: 'anthropic', keyHash: 'h1', chainTarget: 'http://127.0.0.1:19795' },
    { id: 'm2', name: 'M2', upstream: 'https://m2.example/v1', format: 'anthropic', keyHash: 'h2', chainTarget: 'http://127.0.0.1:19795' },
    { id: 'm3', name: 'M3', upstream: '', format: 'anthropic', keyHash: 'h3', chainTarget: 'http://127.0.0.1:19795' },
    { id: 'n1', name: 'N1', upstream: 'https://n1.example/v1', format: 'anthropic', keyHash: 'hn1' },
    { id: 'n2', name: 'N2', upstream: 'https://n2.example/v1', format: 'anthropic', keyHash: 'hn2', origBaseURL: 'https://n2.example/v1' },
  ] }, null, 2) + '\n');
  const cf = join(root, 'zcodepro.json');
  writeCfg(root, {
    proxyChainEnabled: true, sharedProxies: [], providerProxies: {},
    proxyChains: [{ id: 'c', name: 'c', providers: ['m1', 'm2', 'm3'], nodes: [{ type: 'headroom' }, { type: 'inject' }], port: 19795, upstreams: { m2: 'https://m2.example/v1' }, enabled: true }],
  });
  const code = await restoreProvidersCli({ dataRoot: root, configFile: cf, hook: false });
  assert(code === 1, '有还原不了的供应商时退出码 1');
  assert(urlOf(root, 'm1') === 'https://m1.example/v1', `m1 还原（实际 ${urlOf(root, 'm1')}）`);
  assert(urlOf(root, 'm2') === 'https://m2.example/v1', `m2 还原（实际 ${urlOf(root, 'm2')}）`);
  assert(urlOf(root, 'm3') === 'http://127.0.0.1:8787', `m3 找不到真实地址，地址不动（实际 ${urlOf(root, 'm3')}）`);
  assert(urlOf(root, 'n1') === 'http://127.0.0.1:8787', `只接入 headroom 的不动（实际 ${urlOf(root, 'n1')}）`);
  assert(urlOf(root, 'n2') === 'https://n2.example/v1', `指着旧转发端口的也还原（实际 ${urlOf(root, 'n2')}）`);
  assert(hrOf(root).providers.every((p) => !p.chainTarget), 'chainTarget 全部清掉');
  assert(cfgOf(root).proxyChainEnabled === false, '总开关关掉');
  assert(cfgOf(root).proxyChains.length === 1, '链配置保留');
  // 没有还原不了的情况：退出码 0
  writePc(root, [rule('m1', 'http://127.0.0.1:8787')]);
  writeFileSync(join(root, 'headroom.json'), JSON.stringify({ providers: [
    { id: 'm1', name: 'M1', upstream: 'https://m1.example/v1', format: 'anthropic', keyHash: 'h1' },
  ] }, null, 2) + '\n');
  writeCfg(root, { proxyChainEnabled: true, sharedProxies: [], providerProxies: {}, proxyChains: [{ id: 'c', name: 'c', providers: ['m1'], nodes: [{ type: 'headroom' }], enabled: true }] });
  assert(await restoreProvidersCli({ dataRoot: root, configFile: cf, hook: false }) === 0, '全部还原时退出码 0');
  // 只还原链上供应商（总开关关闭时用的那个函数）：不在链上的不碰
  writePc(root, [rule('m1', 'http://127.0.0.1:8787'), rule('n2', 'http://127.0.0.1:18745')]);
  const rr = restoreChainMembersToReal({ dataRoot: root, chains: [{ id: 'c', providers: ['m1'] }] });
  assert(rr.restored === 1 && rr.stuck.length === 0 && urlOf(root, 'n2') === 'http://127.0.0.1:18745', `总开关关闭只动链上供应商（实际 ${JSON.stringify(rr)}，n2=${urlOf(root, 'n2')}）`);
  rmSync(root, { recursive: true, force: true });
}

// ——— 3c. 没装 / 装了旧版 headroom 插件时的报错分流 ———
// 含 headroom 节点的链：插件缺失提示“去装”、插件过旧提示“去更新”，两种都不建转发器、
// 不动供应商地址（红线：更新后不能把模型搞断）
section('3c. headroom 插件缺失/过旧的报错');
{
  const root = mkSandbox('gate');
  const PORT = 19793;
  writePc(root, [rule('p', 'http://127.0.0.1:' + PORT)]);
  const cf = join(root, 'zcodepro.json');
  writeCfg(root, {
    proxyChainEnabled: true, sharedProxies: [], providerProxies: {},
    proxyChains: [{ id: 'c', name: 'c', providers: ['p'], nodes: [{ type: 'headroom' }, { type: 'inject' }], port: PORT, upstreams: { p: 'https://p.example/v1' }, enabled: true }],
    promptInjection: { enabled: true, text: '# 注入\n', subagents: false },
  });
  // 插件探测按数据根找登记（<数据根>/.zcode/cli/plugins/installed_plugins.json），
  // 换 ZCODE_DATA_BASE_DIR 就能模拟装/没装/旧版
  const savedEnv = process.env.ZCODE_DATA_BASE_DIR;
  const s1 = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager() };
  const s2 = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager() };
  try {
    // 没装插件：数据根里没有插件登记
    process.env.ZCODE_DATA_BASE_DIR = join(root, 'no-plugin');
    let run = await ensureProxyChains({ dataRoot: root, configFile: cf, state: s1, reason: 'test' });
    assert(run.errors.some((e) => e.includes('未安装 headroom 插件')), '没装插件：提示去安装（' + run.errors.join('；') + '）');
    assert(!s1.providerProxyManager.status().some((f) => f.port === PORT && f.listening), '没装插件：链转发器不建');
    assert(urlOf(root, 'p') === 'http://127.0.0.1:' + PORT, '没装插件：供应商地址不动');

    // 装了但旧：登记指向一个不支持 chainTarget 的 hr-multi.mjs
    const oldData = join(root, 'old-plugin');
    const oldDir = join(oldData, '.zcode', 'cli', 'plugins', 'cache', 'x', 'headroom', '1.0.0');
    mkdirSync(join(oldDir, 'hooks'), { recursive: true });
    writeFileSync(join(oldDir, 'hooks', 'hr-multi.mjs'), 'console.log("old version")\n');
    writeFileSync(join(oldData, '.zcode', 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({
      plugins: [{ name: 'headroom', marketplace: 'duanluan-zcode-plugins', version: '1.0.0', installPath: oldDir }],
    }));
    process.env.ZCODE_DATA_BASE_DIR = oldData;
    run = await ensureProxyChains({ dataRoot: root, configFile: cf, state: s2, reason: 'test' });
    assert(run.errors.some((e) => e.includes('版本过旧')), '装了但旧：提示去更新（' + run.errors.join('；') + '）');
    assert(urlOf(root, 'p') === 'http://127.0.0.1:' + PORT, '装了但旧：供应商地址同样不动');
  } finally {
    if (savedEnv === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
    else process.env.ZCODE_DATA_BASE_DIR = savedEnv;
  }
  await s1.providerProxyManager.stopAll();
  await s2.providerProxyManager.stopAll();
  rmSync(root, { recursive: true, force: true });
}

// ——— 5. 手动改地址 = 自动退出链 ———
section('5. 手动改地址 = 自动退出链');
{
  const root = mkSandbox('manual');
  fakePlugin(root);
  const REAL_Q = 'https://q.example/v1';
  const REAL_W = 'https://w.example/v1';
  writePc(root, [rule('q', REAL_Q), rule('w', REAL_W)]);
  writeFileSync(join(root, 'headroom.json'), JSON.stringify({ providers: [
    { id: 'q', name: 'Q', upstream: REAL_Q, format: 'anthropic', keyHash: hashOf('key-q') },
    { id: 'w', name: 'W', upstream: REAL_W, format: 'anthropic', keyHash: hashOf('key-w') },
  ] }, null, 2) + '\n');
  const cf = join(root, 'zcodepro.json');
  writeCfg(root, {
    proxyChainEnabled: true, sharedProxies: [], providerProxies: {},
    proxyChains: [{ id: 'c', name: '压缩', providers: ['q', 'w'], nodes: [{ type: 'headroom' }, { type: 'inject' }], port: 19801, enabled: true }],
    promptInjection: { enabled: true, text: '# 注入\n', subagents: false },
  });
  const state = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager() };
  const setAddr = (id, url) => {
    const pc = JSON.parse(readFileSync(join(root, 'v2', 'provider_config.json'), 'utf8'));
    pc.config.providerConfigRules.providerRules.find((r) => r.providerId === id).config.api.baseUrl = url;
    writeFileSync(join(root, 'v2', 'provider_config.json'), JSON.stringify(pc, null, 2) + '\n');
  };
  const members = () => cfgOf(root).proxyChains[0].providers;

  // 第一次对齐：接管（地址是真实地址，不是链入口），不能被当成手动改过
  const r1 = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'startup' });
  assert(r1.errors.length === 0 && !r1.autoUnchecked, `首次对齐只是接管，没有误判（${JSON.stringify(r1.autoUnchecked)}，errors=${JSON.stringify(r1.errors)}）`);
  assert(urlOf(root, 'q') === 'http://127.0.0.1:8787' && urlOf(root, 'w') === 'http://127.0.0.1:8787', '两家都被接到链入口 8787');
  assert(state.chainAddressWritten && state.chainAddressWritten.q === 'http://127.0.0.1:8787', '记下“地址是链写的”');

  // 用户在 ZCode 里把 q 的地址改成别的真实网址：对齐后 q 退出链，地址保持用户改的
  setAddr('q', 'https://new.example/v1');
  const r2 = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'watch' });
  assert(JSON.stringify(members()) === JSON.stringify(['w']), `q 自动退出链（实际 ${JSON.stringify(members())}）`);
  assert(urlOf(root, 'q') === 'https://new.example/v1', `用户改的地址被保持（实际 ${urlOf(root, 'q')}）`);
  assert(r2.autoUnchecked && r2.autoUnchecked.some((a) => a.id === 'q' && a.url === 'https://new.example/v1'), `对齐结果里报告了自动退出（实际 ${JSON.stringify(r2.autoUnchecked)}）`);
  assert(!hrOf(root).providers.find((p) => p.id === 'q').chainTarget, '退出链的供应商 chainTarget 被清掉');
  assert(cfgOf(root).proxyChains[0].upstreams.q === 'https://new.example/v1', `改后的真实地址记进链，下次勾上就用它（实际 ${JSON.stringify(cfgOf(root).proxyChains[0].upstreams)}）`);
  assert(urlOf(root, 'w') === 'http://127.0.0.1:8787', '同链另一家不受影响');
  const n1 = JSON.parse(readFileSync(join(root, 'proxy-chain-notice.json'), 'utf8'));
  assert(n1.kind === 'auto-unchecked' && n1.items.length === 1 && n1.items[0].id === 'q' && n1.items[0].name === 'Q' && n1.items[0].chain === '压缩' && n1.items[0].url === 'https://new.example/v1',
    `写了右下角提示用的文件（实际 ${JSON.stringify(n1)}）`);

  // 重新勾上：按首次接管处理（地址又回到链入口）。此时供应商地址是改后的真实地址，
  // 链里的记录跟着改成它（见场景 6），之后这家供应商的“真实地址”就是改后的这个
  const Q_REAL = 'https://new.example/v1';
  const c3 = cfgOf(root); c3.proxyChains[0].providers = ['q', 'w']; writeCfg(root, c3);
  const r3 = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'config' });
  assert(urlOf(root, 'q') === 'http://127.0.0.1:8787' && !r3.autoUnchecked, `重新勾上后重新接管（实际 ${urlOf(root, 'q')}）`);
  assert(cfgOf(root).proxyChains[0].upstreams.q === Q_REAL, `链里记的真实地址是改后的（实际 ${JSON.stringify(cfgOf(root).proxyChains[0].upstreams)}）`);

  // 别的设备同步来不同的地址：一视同仁退出链。改后的地址指着 zcode-pro 自己的转发端口
  //（另一台机器的链端口），这里没人听，退出链后被还原成真实地址（登记里记的）
  setAddr('q', 'http://127.0.0.1:18800');
  const r4 = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'sync' });
  assert(JSON.stringify(members()) === JSON.stringify(['w']), `同步来不同的地址同样退出链（实际 ${JSON.stringify(members())}）`);
  assert(urlOf(root, 'q') === Q_REAL, `指向转发端口的地址被还原成真实地址（实际 ${urlOf(root, 'q')}）`);
  const n4 = JSON.parse(readFileSync(join(root, 'proxy-chain-notice.json'), 'utf8'));
  assert(n4.kind === 'auto-unchecked' && n4.items[0].id === 'q' && n4.items[0].url === Q_REAL, `提示文件里的地址是还原后的最终值（实际 ${JSON.stringify(n4)}）`);
  // 重新勾上后只差一个末尾斜杠：不算变化
  const c4b = cfgOf(root); c4b.proxyChains[0].providers = ['q', 'w']; writeCfg(root, c4b);
  await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'config' });
  setAddr('q', 'http://127.0.0.1:8787/');
  const r4c = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'watch' });
  assert(JSON.stringify(members()) === JSON.stringify(['q', 'w']) && !r4c.autoUnchecked, `末尾斜杠不算地址变化（实际 members=${JSON.stringify(members())}）`);
  assert(urlOf(root, 'q') === 'http://127.0.0.1:8787', `地址规整回链入口（实际 ${urlOf(root, 'q')}）`);

  // 进程重启后（记录是空的）：地址是真实地址也只是接管。
  // 这一步把 q 的地址改回 REAL_Q，链里的记录又跟着学成 REAL_Q
  setAddr('q', REAL_Q);
  const fresh = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: state.providerProxyManager };
  const r5 = await ensureProxyChains({ dataRoot: root, configFile: cf, state: fresh, reason: 'startup' });
  assert(urlOf(root, 'q') === 'http://127.0.0.1:8787' && JSON.stringify(members()) === JSON.stringify(['q', 'w']) && !r5.autoUnchecked, `重启后按首次接管处理（实际 ${urlOf(root, 'q')}）`);

  // 关总开关再打开：地址被还原过，不是用户改的
  const c6 = cfgOf(root); c6.proxyChainEnabled = false; writeCfg(root, c6);
  await ensureProxyChains({ dataRoot: root, configFile: cf, state: fresh, reason: 'config' });
  assert(urlOf(root, 'q') === REAL_Q, '总开关关闭后地址还原');
  const c7 = cfgOf(root); c7.proxyChainEnabled = true; writeCfg(root, c7);
  const r7 = await ensureProxyChains({ dataRoot: root, configFile: cf, state: fresh, reason: 'config' });
  assert(urlOf(root, 'q') === 'http://127.0.0.1:8787' && JSON.stringify(members()) === JSON.stringify(['q', 'w']) && !r7.autoUnchecked, `重新打开总开关后重新接管、不退出（实际 ${urlOf(root, 'q')}，members=${JSON.stringify(members())}）`);

  // 界面取消勾选（从链里移走 + 还原地址）后再勾回：不会被误判
  const c8 = cfgOf(root); c8.proxyChains[0].providers = ['w']; writeCfg(root, c8);
  await ensureProxyChains({ dataRoot: root, configFile: cf, state: fresh, reason: 'config' });
  restoreProviders({ dataRoot: root, configFile: cf, ids: ['q'] });
  assert(urlOf(root, 'q') === REAL_Q, '界面取消勾选后地址还原');
  const c9 = cfgOf(root); c9.proxyChains[0].providers = ['q', 'w']; writeCfg(root, c9);
  const r9 = await ensureProxyChains({ dataRoot: root, configFile: cf, state: fresh, reason: 'config' });
  assert(urlOf(root, 'q') === 'http://127.0.0.1:8787' && !r9.autoUnchecked, `取消勾选后再勾回，重新接管（实际 ${urlOf(root, 'q')}）`);

  // 链入口自己变了（链端口换了）：地址还是上次链写的值，重新接管到新入口
  const root2 = mkSandbox('manual2');
  writePc(root2, [rule('z', 'https://z.example/v1')]);
  const cf2 = join(root2, 'zcodepro.json');
  writeCfg(root2, { proxyChainEnabled: true, sharedProxies: [], providerProxies: {},
    proxyChains: [{ id: 'i', name: '注入', providers: ['z'], nodes: [{ type: 'inject' }], port: 19802, upstreams: { z: 'https://z.example/v1' }, enabled: true }],
    promptInjection: { enabled: true, text: '# 注入\n', subagents: false } });
  const st2 = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: state.providerProxyManager };
  const a1 = await ensureProxyChains({ dataRoot: root2, configFile: cf2, state: st2, reason: 'test' });
  assert(a1.errors.length === 0 && urlOf(root2, 'z') === 'http://127.0.0.1:19802', `链首不是 headroom：地址接到链端口（实际 ${urlOf(root2, 'z')}）`);
  const c2b = cfgOf(root2); c2b.proxyChains[0].port = 19803; writeCfg(root2, c2b);
  const a2 = await ensureProxyChains({ dataRoot: root2, configFile: cf2, state: st2, reason: 'config' });
  assert(urlOf(root2, 'z') === 'http://127.0.0.1:19803' && !a2.autoUnchecked && cfgOf(root2).proxyChains[0].providers.length === 1, `链端口变了：重新接管到新入口，不退出（实际 ${urlOf(root2, 'z')}）`);
  const pc2 = JSON.parse(readFileSync(join(root2, 'v2', 'provider_config.json'), 'utf8'));
  pc2.config.providerConfigRules.providerRules[0].config.api.baseUrl = 'https://zedited.example/v1';
  writeFileSync(join(root2, 'v2', 'provider_config.json'), JSON.stringify(pc2, null, 2) + '\n');
  const a3 = await ensureProxyChains({ dataRoot: root2, configFile: cf2, state: st2, reason: 'watch' });
  assert(urlOf(root2, 'z') === 'https://zedited.example/v1' && cfgOf(root2).proxyChains[0].providers.length === 0, `链首不是 headroom 的链同样适用（实际 ${urlOf(root2, 'z')}）`);

  await state.providerProxyManager.stopAll();
  rmSync(root, { recursive: true, force: true });
  rmSync(root2, { recursive: true, force: true });
}

// ——— 6. 链跟着学新地址 ———
section('6. 链跟着学新地址');
{
  const root = mkSandbox('learn');
  fakePlugin(root);
  writePc(root, [{ ...rule('q', 'https://new.example/v1'), config: { api: { baseUrl: 'https://new.example/v1', type: 'anthropic-messages' }, access: { apiKey: 'key-q' } } }]);
  // 登记：上游和格式都是老的；链里记的也是老地址
  writeFileSync(join(root, 'headroom.json'), JSON.stringify({ providers: [
    { id: 'q', name: 'Q', upstream: 'https://old.example/v1', format: 'openai', keyHash: hashOf('key-q'), origBaseURL: 'https://old.example/v1' },
  ] }, null, 2) + '\n');
  const cf = join(root, 'zcodepro.json');
  writeCfg(root, {
    proxyChainEnabled: true, sharedProxies: [], providerProxies: {},
    proxyChains: [{ id: 'c', name: '压缩', providers: ['q'], nodes: [{ type: 'headroom' }, { type: 'inject' }], port: 19821, upstreams: { q: 'https://old.example/v1' }, enabled: true }],
    promptInjection: { enabled: true, text: '# 注入\n', subagents: false },
  });
  const state = { noHeadroomHook: true, noToolNameCheck: true, providerProxyManager: new ProviderProxyManager() };
  const run = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'startup' });
  assert(run.errors.length === 0, `对齐无报错（${run.errors.join('；')}）`);
  // 供应商当前是真实地址：链里的记录以它为准
  assert(cfgOf(root).proxyChains[0].upstreams.q === 'https://new.example/v1', `接管时链里的记录改成供应商当前的真实地址（实际 ${JSON.stringify(cfgOf(root).proxyChains[0].upstreams)}）`);
  // 登记跟着链走：上游改成新地址，格式按供应商现在的协议
  const rec = hrOf(root).providers.find((p) => p.id === 'q');
  assert(rec.upstream === 'https://new.example/v1', `登记的上游跟着改（实际 ${rec.upstream}）`);
  assert(rec.format === 'anthropic', `登记的格式按供应商协议改（实际 ${rec.format}）`);
  assert(rec.origBaseURL === 'https://new.example/v1', '接入时的原地址也记成新地址');
  assert(run.registrationsUpdated === 1, `对齐结果报告登记更新了几条（实际 ${run.registrationsUpdated}）`);
  assert(urlOf(root, 'q') === 'http://127.0.0.1:8787', `供应商地址接到链入口（实际 ${urlOf(root, 'q')}）`);
  // 再对齐一轮：没有新的变化
  const run2 = await ensureProxyChains({ dataRoot: root, configFile: cf, state, reason: 'watch' });
  assert(run2.registrationsUpdated === 0 && !run2.autoUnchecked, '稳定之后不再改动登记');
  await state.providerProxyManager.stopAll();
  rmSync(root, { recursive: true, force: true });
}

// ——— 7. OpenCode Go 兼容 ———
section('7. OpenCode Go 兼容');
{
  assert(isOpenCodeGoUrl('https://opencode.ai/zen/go/v1') && isOpenCodeGoUrl('https://opencode.ai/zen/go/v1/') && isOpenCodeGoUrl('https://api.opencode.ai/zen/go/v1'),
    '认得 OpenCode Go 端点（含末尾斜杠、子域）');
  assert(!isOpenCodeGoUrl('https://opencode.ai/inference/openai/v1') && !isOpenCodeGoUrl('https://opencode.ai/zen/v1')
    && !isOpenCodeGoUrl('http://127.0.0.1:8787') && !isOpenCodeGoUrl('https://evil.example/opencode.ai/zen/go/v1') && !isOpenCodeGoUrl(''),
    '别的端点、本机地址、路径里带 opencode.ai 的假地址都不算');
  assert(JSON.stringify(opencodeGoHeaders({ 'x-session-id': 'sess_1' }, 'https://opencode.ai/zen/go/v1', true)) === JSON.stringify({ 'x-opencode-session': 'sess_1' }),
    '目标是 Go 端点：把 x-session-id 复制到 x-opencode-session');
  assert(JSON.stringify(opencodeGoHeaders({ 'x-session-id': 'sess_1' }, 'https://opencode.ai/zen/go/v1', false)) === '{}', '选项关着：不补');
  assert(JSON.stringify(opencodeGoHeaders({ 'x-session-id': 'sess_1' }, 'https://api.commandcode.ai/provider/v1', true)) === '{}', '目标不是 Go 端点：不补');
  assert(JSON.stringify(opencodeGoHeaders({ 'x-session-id': 'sess_1', 'x-opencode-session': 'kept' }, 'https://opencode.ai/zen/go/v1', true)) === '{}', '请求里已经带了：不动');
  assert(JSON.stringify(opencodeGoHeaders({}, 'https://opencode.ai/zen/go/v1', true)) === JSON.stringify({ 'x-opencode-session': 'zcodepro' }), '没有会话 id 的请求给固定值');
  assert(JSON.stringify(opencodeGoHeaders({ 'x-session-id': ['a', 'b'] }, 'https://opencode.ai/zen/go/v1', true)) === JSON.stringify({ 'x-opencode-session': 'a' }), '头是数组时取第一个');

  // 转发器：开关下发生效。真实 Go 端点连不进沙箱，把算头的函数换成一个同样按开关行事的替身
  const root = mkSandbox('go');
  const RECV = 19812;
  const FW = 19811;
  const received = [];
  const recv = http.createServer((req, res) => {
    received.push({ url: req.url, session: req.headers['x-opencode-session'] || '', sid: req.headers['x-session-id'] || '' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((r) => recv.listen(RECV, '127.0.0.2', r));
  const mgr = new ProviderProxyManager();
  const send = () => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: FW, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'x-session-id': 'sess_fw' } }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end('{}');
  });
  await mgr.ensure({ upstream: `http://127.0.0.2:${RECV}`, port: FW, proxyUrls: [], injector: null, opencodeGoCompat: true });
  const fw = mgr.forwarders.get(FW);
  assert(fw.opencodeGoCompat === true, '开关下发给转发器');
  fw.compatHeaders = (inc, up, en) => (en ? { 'x-opencode-session': inc['x-session-id'] } : {});
  await send();
  assert(received[0].session === 'sess_fw', `开着：补上了会话请求头（实际 ${JSON.stringify(received[0])}）`);
  // 同一个转发器上把开关关掉：不重启，标志跟着变
  await mgr.ensure({ upstream: `http://127.0.0.2:${RECV}`, port: FW, proxyUrls: [], injector: null, opencodeGoCompat: false });
  assert(mgr.forwarders.get(FW) === fw && fw.opencodeGoCompat === false, '关掉开关不用重启转发器');
  await send();
  assert(received[1].session === '', `关着：不补（实际 ${JSON.stringify(received[1])}）`);
  await mgr.stopAll();
  recv.close();
  rmSync(root, { recursive: true, force: true });
}

if (failed) { console.error('\n勾选唯一开关的测试有失败项'); process.exit(1); }
console.log('\n勾选唯一开关的测试全部通过');
process.exit(0);
