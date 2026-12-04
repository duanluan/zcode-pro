// 代理链自己当入口（不经过 headroom）的回归：
//   1. 链首不是 headroom 时，供应商 baseUrl 要指到链转发器
//   2. 真实上游记进链的 upstreams（在改地址之前抓）
//   3. 转发器按 key 查到链里记的上游（不依赖 headroom.json）
//   4. 供应商移出链后 baseUrl 还原成记录的上游
// 零依赖，node scripts/test-chain-entry.mjs 直接跑。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { normalizeChain, chainEntryType } from '../src/host/proxy-chain.mjs';
import { ensureProxyChains } from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

const root = mkdtempSync(join(tmpdir(), 'zcodepro-chain-entry-'));
mkdirSync(join(root, 'v2'), { recursive: true });
const configFile = join(root, 'zcodepro.json');
const pcFile = join(root, 'v2', 'provider_config.json');

const KEY_A = 'sk-aaa-111';
const hashOf = (k) => createHash('sha256').update(k).digest('hex');

const writePc = (rules) => writeFileSync(pcFile, JSON.stringify({
  config: { providerOrder: rules.map((r) => r.providerId), providerConfigRules: { providerRules: rules } },
}, null, 2) + '\n');

const mkRule = (id, name, baseUrl) => ({
  providerId: id,
  providerName: name,
  config: { api: { baseUrl, type: 'anthropic-messages' }, access: { apiKey: KEY_A } },
});

// 两个供应商，baseUrl 都是真实上游
writePc([
  mkRule('p-a', 'A 供应商', 'https://a.example/v1'),
  mkRule('p-b', 'B 供应商', 'https://b.example/v1'),
]);

// 链首是 inject（不是 headroom）→ 链自己当入口
const CHAIN_PORT = 18851;
writeFileSync(configFile, JSON.stringify({
  version: 1,
  proxyChainEnabled: true, // 总开关开：本测试验证链入口规则，关态在 test-chain-vm 场景 9
  providerProxies: {},
  sharedProxies: [],
  proxyChains: [{
    id: 'chain-entry',
    name: 'entry',
    providers: ['p-a'],
    nodes: [{ type: 'inject' }],
    port: CHAIN_PORT,
    enabled: true,
  }],
  promptInjection: { enabled: false, text: '', subagents: false },
}, null, 2) + '\n');

// —— 归一化：upstreams 字段 ——
{
  const c = normalizeChain({
    id: 'x', providers: ['p1', 'p2'],
    upstreams: { p1: 'https://a.example/v1', p2: 'nope', p3: 'https://c.example/v1' },
  }, []);
  assert(c.upstreams.p1 === 'https://a.example/v1', '合法上游保留');
  assert(!('p2' in c.upstreams), '非法地址丢弃');
  // 不在 providers 里的也留着：供应商被移出链后要靠它还原 baseUrl
  assert(c.upstreams.p3 === 'https://c.example/v1', '不在 providers 里的上游也保留（还原用）');
}
// 链首判定
{
  const viaHr = normalizeChain({ id: 'a', nodes: [{ type: 'headroom' }, { type: 'inject' }] }, []);
  const viaFwd = normalizeChain({ id: 'b', nodes: [{ type: 'inject' }] }, []);
  assert(chainEntryType(viaHr) === 'headroom', '链首 headroom → 入口是 8787');
  assert(chainEntryType(viaFwd) === 'forwarder', '链首不是 headroom → 入口是链转发器');
}

// —— 跑对齐：应抓上游 + 改 baseUrl 到链端口 ——
const state = { noHeadroomHook: true };
const run = await ensureProxyChains({ dataRoot: root, configFile, state, reason: 'test' });
assert(run.errors.length === 0, `对齐无报错（${run.errors.join('；')}）`);
assert(run.upstreamsCaptured >= 1, `抓到了上游（实际 ${run.upstreamsCaptured}）`);

const cfgAfter = JSON.parse(readFileSync(configFile, 'utf8'));
const chainAfter = cfgAfter.proxyChains[0];
assert(chainAfter.upstreams?.['p-a'] === 'https://a.example/v1',
  `链里记下 p-a 的真实上游（实际 ${JSON.stringify(chainAfter.upstreams)}）`);

const pcAfter = JSON.parse(readFileSync(pcFile, 'utf8'));
const ruleA = pcAfter.config.providerConfigRules.providerRules.find((r) => r.providerId === 'p-a');
const ruleB = pcAfter.config.providerConfigRules.providerRules.find((r) => r.providerId === 'p-b');
assert(ruleA.config.api.baseUrl === `http://127.0.0.1:${run.started[0].port}`,
  `链上供应商的 baseUrl 指到链端口（实际 ${ruleA.config.api.baseUrl}）`);
assert(ruleB.config.api.baseUrl === 'https://b.example/v1',
  `不在链上的供应商地址不动（实际 ${ruleB.config.api.baseUrl}）`);

// —— 转发器真的按 key 把请求送到链里记的上游 ——
// 让端口指向一个本地假上游，验证请求确实被转发过去；
// 直接改链记录的上游为本地地址（模拟用户的真实上游就在本机）
{
  const http = await import('node:http');
  const target = http.createServer((req, res) => { res.writeHead(200); res.end('{"hit":true}'); });
  await new Promise((r) => target.listen(0, '127.0.0.2', r));
  const tp = target.address().port;

  const cfg2 = JSON.parse(readFileSync(configFile, 'utf8'));
  cfg2.proxyChains[0].upstreams['p-a'] = `http://127.0.0.2:${tp}`;
  // 还要让 resolver 能用 keyHash 查到：写一条 headroom 登记（提供 keyHash）
  writeFileSync(join(root, 'headroom.json'), JSON.stringify({
    providers: [{ id: 'p-a', name: 'A', format: 'anthropic', upstream: `http://127.0.0.2:${tp}`, keyHash: hashOf(KEY_A) }],
  }, null, 2) + '\n');
  writeFileSync(configFile, JSON.stringify(cfg2, null, 2) + '\n');

  const run2 = await ensureProxyChains({ dataRoot: root, configFile, state, reason: 'retest' });
  const port = run2.started.find((s) => s.id === 'chain-entry')?.port;
  assert(Number.isInteger(port), `转发器已起（实际 ${port}）`);

  const code = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': KEY_A, 'content-length': '2' },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end('{}');
  });
  assert(code === 200, `转发器按 key 查到链上游并转发成功（实际 ${code}）`);

  // —— 关键：完全没有 headroom.json 也要能查到上游（链自己当入口的核心场景）——
  {
    const { rmSync } = await import('node:fs');
    rmSync(join(root, 'headroom.json'), { force: true });
    // 重启转发器让 resolver 重新读配置
    const run3 = await ensureProxyChains({ dataRoot: root, configFile, state, reason: 'no-hr' });
    const port3 = run3.started.find((s) => s.id === 'chain-entry')?.port;
    assert(Number.isInteger(port3), `无 headroom.json 时转发器仍能起（实际 ${port3}）`);
    const code3 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: port3, path: '/v1/messages', method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': KEY_A, 'content-length': '2' },
      }, (r) => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
      req.on('error', reject);
      req.end('{}');
    });
    assert(code3 === 200, `不依赖 headroom.json 也能按 key 查到上游（实际 ${code3}）`);
  }

  // —— 供应商移出链：baseUrl 应还原成记录的上游 ——
  const cfg3 = JSON.parse(readFileSync(configFile, 'utf8'));
  cfg3.proxyChains[0].providers = [];   // 移出所有供应商
  writeFileSync(configFile, JSON.stringify(cfg3, null, 2) + '\n');
  // 先把 baseUrl 改回"指着链端口"，模拟我们之前写过
  const pc3 = JSON.parse(readFileSync(pcFile, 'utf8'));
  pc3.config.providerConfigRules.providerRules.find((r) => r.providerId === 'p-a').config.api.baseUrl = `http://127.0.0.1:${port}`;
  writeFileSync(pcFile, JSON.stringify(pc3, null, 2) + '\n');

  // 注意：providers 清空后 upstreams 归一化时会丢掉 p-a 的映射，
  // 所以还原要靠"改之前"的记录。这里验证的是不会把地址留在本机端口上
  await ensureProxyChains({ dataRoot: root, configFile, state, reason: 'remove' });
  const pc4 = JSON.parse(readFileSync(pcFile, 'utf8'));
  const ruleA4 = pc4.config.providerConfigRules.providerRules.find((r) => r.providerId === 'p-a');
  assert(!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(ruleA4.config.api.baseUrl),
    `供应商移出链后 baseUrl 不再指向本机端口（实际 ${ruleA4.config.api.baseUrl}）`);

  target.close();
}

// 清理
await import('../src/host/provider-proxy.mjs').then(async (m) => {
  const mgr = state.providerProxyManager;
  if (mgr && typeof mgr.stopAll === 'function') await mgr.stopAll();
});

// —— 注入"能生效的供应商数"统计 ——
{
  const { countInjectableProviders } = await import('../src/host/helper.mjs');
  const enabled = new Set(['p1', 'p2', 'p3', 'p4']);
  const live = new Set([19001]);
  const hr = new Set(['p1', 'p2']);

  // 链上有 inject、转发器在跑、不经过 headroom → 全算
  assert(countInjectableProviders({
    config: { proxyChainEnabled: true, proxyChains: [{ enabled: true, port: 19001, nodes: [{ type: 'inject' }], providers: ['p1', 'p2', 'p3'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: hr,
  }) === 3, '不经过 headroom 的链：三个都算生效');

  // 链上经过 headroom：没在 headroom 注册的排除
  assert(countInjectableProviders({
    config: { proxyChainEnabled: true, proxyChains: [{ enabled: true, port: 19001, nodes: [{ type: 'headroom' }, { type: 'inject' }], providers: ['p1', 'p2', 'p3'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: hr,
  }) === 2, '经过 headroom 的链：只算已注册的两个');

  // 转发器没在跑 → 都不算
  assert(countInjectableProviders({
    config: { proxyChains: [{ enabled: true, port: 19099, nodes: [{ type: 'inject' }], providers: ['p1'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: hr,
  }) === 0, '转发器没监听时不算生效');

  // 链上没有 inject 节点 → 不算
  assert(countInjectableProviders({
    config: { proxyChains: [{ enabled: true, port: 19001, nodes: [{ type: 'custom', proxy: 'http://127.0.0.1:7890' }], providers: ['p1'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: hr,
  }) === 0, '链上没有注入节点时不算生效');

  // 不在 enabledIds 里（已停用/已删除）→ 不计入
  assert(countInjectableProviders({
    config: { proxyChainEnabled: true, proxyChains: [{ enabled: true, port: 19001, nodes: [{ type: 'inject' }], providers: ['gone'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: new Set(),
  }) === 0, '已停用的供应商不计入');

  // 旧的逐家转发（providerProxies）已并入代理链：没勾在链上就不算注入生效
  assert(countInjectableProviders({
    config: { proxyChainEnabled: true, providerProxies: { p4: { enabled: true } }, proxyChains: [] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: hr,
  }) === 0, '旧的逐家转发配置不再单独计入');

  // 链被关掉 → 不算
  assert(countInjectableProviders({
    config: { proxyChainEnabled: true, proxyChains: [{ enabled: false, port: 19001, nodes: [{ type: 'inject' }], providers: ['p1'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: hr,
  }) === 0, '停用的链不计入');

  // 受保护的供应商：即使被勾进链里也不走链转发器（拿不到 chainTarget），注入不生效
  assert(countInjectableProviders({
    config: { proxyChainEnabled: true, proxyChains: [{ enabled: true, port: 19001, nodes: [{ type: 'inject' }], providers: ['p1', 'p4'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: hr, protectedIds: new Set(['p4']),
  }) === 1, '受保护的供应商不算注入生效（只算 p1）');

  // 受保护的 + 经过 headroom：两个条件都命中，仍排除
  assert(countInjectableProviders({
    config: { proxyChainEnabled: true, proxyChains: [{ enabled: true, port: 19001, nodes: [{ type: 'headroom' }, { type: 'inject' }], providers: ['p1', 'p4'] }] },
    enabledIds: enabled, livePorts: live, headroomProviderIds: new Set(['p1', 'p4']), protectedIds: new Set(['p4']),
  }) === 1, '受保护的即便是 headroom 已注册也不算');
}



// —— 版本偏斜：插件不支持 chainTarget 时跳过含 headroom 的链 ——
// 探测读的是 <数据根>/cli/plugins/installed_plugins.json 登记的安装路径。
// 子进程里把 ZCODE_DATA_BASE_DIR 指到假插件（hr-multi 不含 chainTarget），
// 模拟旧插件：链应整条跳过（无转发器、无 chainTarget、baseUrl 不动、有报错）
{
  const { spawnSync } = await import('node:child_process');
  const root5 = mkdtempSync(join(tmpdir(), 'zcodepro-oldplugin-'));
  mkdirSync(join(root5, 'v2'), { recursive: true });
  mkdirSync(join(root5, '.zcode', 'cli', 'plugins'), { recursive: true });
  const fakePlugin = join(root5, '.zcode', 'cli', 'plugins', 'fake-headroom');
  mkdirSync(join(fakePlugin, 'hooks'), { recursive: true });
  writeFileSync(join(fakePlugin, 'hooks', 'hr-multi.mjs'), 'export const fake = 1;\n'); // 不含 chainTarget
  // “headroom 节点可用”判定要 本体 + ensure-proxy 钩子都在：都放假的，
  // 这个场景才是“可用但插件太旧”（否则会被当成“没装 headroom”而跳过节点，测不到版本偏斜）
  writeFileSync(join(fakePlugin, 'hooks', 'ensure-proxy.mjs'), '// ensure\n');
  const fakeBin5 = join(root5, 'fake-bin');
  mkdirSync(fakeBin5, { recursive: true });
  writeFileSync(join(fakeBin5, 'headroom'), '#!/bin/sh\necho headroom 0.0.0\n');
  writeFileSync(join(root5, '.zcode', 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: [{ name: 'headroom', marketplace: 'duanluan-zcode-plugins', version: '1.0.0', installPath: fakePlugin }],
  }));
  writeFileSync(join(root5, 'v2', 'provider_config.json'), JSON.stringify({
    config: { providerOrder: ['p'], providerConfigRules: { providerRules: [{
      providerId: 'p', providerName: 'P',
      config: { api: { baseUrl: 'https://vendor.example/v1', type: 'openai-chat-completions' }, access: { apiKey: 'sk-old' } },
    }] } },
  }, null, 2) + '\n');
  writeFileSync(join(root5, 'zcodepro.json'), JSON.stringify({
    proxyChainEnabled: true,
    proxyChains: [{ id: 'c1', name: 'n', providers: ['p'], nodes: [{ type: 'headroom' }, { type: 'inject' }], port: 18863, enabled: true }],
  }, null, 2) + '\n');
  const runner = join(root5, 'run-probe.mjs');
  writeFileSync(runner, [
    "import { ensureProxyChains } from '" + new URL('../src/host/helper.mjs', import.meta.url).href + "';",
    "const r = await ensureProxyChains({ dataRoot: process.argv[2], configFile: process.argv[3], state: { noHeadroomHook: true }, reason: 'test' });",
    "console.log('RESULT:' + JSON.stringify({ errors: r.errors, started: r.started }));",
    "process.exit(0);",
  ].join('\n') + '\n');
  const child = spawnSync(process.execPath, [runner, root5, join(root5, 'zcodepro.json')], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, ZCODE_DATA_BASE_DIR: root5, PATH: fakeBin5 + delimiter + String(process.env.PATH || '') },
  });
  let out = null;
  try {
    const line = (child.stdout || '').split('\n').find((l) => l.startsWith('RESULT:'));
    out = line ? JSON.parse(line.slice(7)) : null;
  } catch { /* 解析失败走断言 */ }
  if (!out) console.log('  子进程输出: ' + String(child.stdout || '').slice(0, 200) + String(child.stderr || '').slice(0, 200));
    assert(out && out.errors.some((e) => e.includes('插件版本过旧')), `旧插件：报错提示更新插件（实际 ${out && JSON.stringify(out.errors)}）`);
  assert(out && out.started.length === 0, '旧插件：链转发器没起');
  let hrOld = { providers: [] };
  try { hrOld = JSON.parse(readFileSync(join(root5, 'headroom.json'), 'utf8')); } catch { /* 没写过就是没登记 */ }
  assert(!(hrOld.providers || []).some((p2) => p2.chainTarget), '旧插件：没写 chainTarget');
  const pcOld = JSON.parse(readFileSync(join(root5, 'v2', 'provider_config.json'), 'utf8'));
  const baseUrlOld = pcOld.config.providerConfigRules.providerRules.find((x) => x.providerId === 'p').config.api.baseUrl;
  assert(baseUrlOld === 'https://vendor.example/v1', `旧插件：baseUrl 保持真实地址（实际 ${baseUrlOld}）`);
  rmSync(root5, { recursive: true, force: true });
}

// —— 端口相撞：链记录的端口 = 供应商代理端口 ——
// 真机上出现过：两条停用的链各记着一个端口，数值正好是两家供应商代理的转发端口。
// 总开关关闭分支和退出清理都按“地址指向链端口 + 链里记着这家供应商的上游”还原，
// 结果把供应商代理的转发地址改成真实上游——这两家绕过转发器，既不压缩也不注入。
// 规则：地址能被“已启用的供应商代理条目（同端口）”解释、且这家供应商不是该链成员
// 时不还原；是成员的照旧还原（退出后地址不能指着死端口）。
// 沙箱数据根在系统临时目录，端口用 1973x 段，不碰真机的 ~/.zcode 与 1873x 段
{
  const root8 = mkdtempSync(join(tmpdir(), 'zcodepro-collide-'));
  mkdirSync(join(root8, 'v2'), { recursive: true });
  const cf8 = join(root8, 'zcodepro.json');
  const pcFile8 = join(root8, 'v2', 'provider_config.json');
  const PP_PORT = 19731;
  const PP2_PORT = 19732;
  const PP_UP = 'https://pp.example/v1';
  const PP2_UP = 'https://pp2.example/v1';
  const OTHER_UP = 'https://other.example/v1';
  const mkRule8 = (id, baseUrl) => ({
    providerId: id, providerName: id.toUpperCase(),
    config: { api: { baseUrl, type: 'openai-chat-completions' }, access: { apiKey: 'k-' + id } },
  });
  const writePc8 = (ppUrl, pp2Url, otherUrl) => writeFileSync(pcFile8, JSON.stringify({
    config: { providerOrder: ['pp', 'pp2', 'other'], providerConfigRules: { providerRules: [
      mkRule8('pp', ppUrl), mkRule8('pp2', pp2Url), mkRule8('other', otherUrl),
    ] } },
  }, null, 2) + '\n');
  const urlOf8 = (id) => JSON.parse(readFileSync(pcFile8, 'utf8')).config.providerConfigRules.providerRules
    .find((x) => x.providerId === id).config.api.baseUrl;
  writeFileSync(cf8, JSON.stringify({
    proxyChainEnabled: false,
    sharedProxies: [],
    providerProxies: {
      // pp：有供应商代理，不是任何链的成员；written 是上次对齐写入的转发地址
      pp: { enabled: true, port: PP_PORT, upstream: PP_UP, nodes: [], written: `http://127.0.0.1:${PP_PORT}` },
      // pp2：有供应商代理，同时是停用链 c2 的成员（端口与链端口同号）
      pp2: { enabled: true, port: PP2_PORT, upstream: PP2_UP, nodes: [] },
    },
    promptInjection: { enabled: false, text: '', subagents: false },
    proxyChains: [
      // other 的记录带端点尾巴：供应商接入链时的地址原样（真机上 OpenCode1 记的
      // 就是 …/inference/openai/v1/chat/completions）
      { id: 'c1', name: 'c1', enabled: false, port: PP_PORT, providers: [], nodes: [{ type: 'inject' }],
        upstreams: { pp: PP_UP, other: OTHER_UP.replace(/\/v1$/, '') + '/v1/chat/completions' } },
      { id: 'c2', name: 'c2', enabled: false, port: PP2_PORT, providers: ['pp2'], nodes: [{ type: 'inject' }],
        upstreams: { pp2: PP2_UP } },
    ],
  }, null, 2) + '\n');
  const state8 = { noHeadroomHook: true };
  const { shutdownProxyChainRouting: shutdown8, ensureProviderProxies: ensurePP8 } = await import('../src/host/helper.mjs');

  // 退出清理：供应商代理地址（非链成员）不还原；链成员、没有供应商代理的照旧还原
  writePc8(`http://127.0.0.1:${PP_PORT}`, `http://127.0.0.1:${PP2_PORT}`, `http://127.0.0.1:${PP_PORT}`);
  const sd8 = shutdown8({ dataRoot: root8, configFile: cf8 });
  assert(urlOf8('pp') === `http://127.0.0.1:${PP_PORT}`, `退出清理：非链成员的供应商代理地址不动（实际 ${urlOf8('pp')}）`);
  assert(urlOf8('pp2') === PP2_UP, `退出清理：链成员即使有同号供应商代理也还原（实际 ${urlOf8('pp2')}）`);
  assert(urlOf8('other') === OTHER_UP, `退出清理：没有供应商代理的照旧还原，且不带端点尾巴（实际 ${urlOf8('other')}，chainTargets=${sd8.chainTargets} baseUrls=${sd8.baseUrls}）`);

  // 还原端点同理：ZCode 自己会在地址后拼 /chat/completions，带着尾巴直接写回去
  // 会变成两层路径，上游回 404
  {
    const { restoreProviders } = await import('../src/host/helper.mjs');
    writePc8(`http://127.0.0.1:${PP_PORT}`, PP2_UP, `http://127.0.0.1:${PP_PORT}`);
    restoreProviders({ dataRoot: root8, configFile: cf8, ids: ['other'] });
    assert(urlOf8('other') === OTHER_UP, `还原端点写回的地址不带端点尾巴（实际 ${urlOf8('other')}）`);
  }

  // —— 新模型：逐家转发并入代理链，勾选是唯一开关 ——
  // 迁移之前先跑一次对齐：开着的旧条目被转成链里的勾选（pp 不在任何链里 → 新建一条
  // 只有注入节点的链，真实地址记进链的 upstreams；pp2 已在停用的链 c2 里 → 只去掉旧条目），
  // 有供应商被转进链就把总开关打开。旧转发器端口由对齐停掉（这里没有在跑的，无可停）
  // （此刻 pp 的地址还指着旧转发端口，是上面还原端点那一步留下的状态）
  const rMig = await ensureProxyChains({ dataRoot: root8, configFile: cf8, state: state8, reason: 'startup' });
  assert(rMig.migrated === 2, `对齐入口完成迁移：2 个旧条目（实际 ${JSON.stringify(rMig.migrated)}，errors=${JSON.stringify(rMig.errors)}）`);
  const cfgAfter = JSON.parse(readFileSync(cf8, 'utf8'));
  assert(!('pp' in cfgAfter.providerProxies) && !('pp2' in cfgAfter.providerProxies), `旧条目已从 providerProxies 删掉（实际 ${JSON.stringify(Object.keys(cfgAfter.providerProxies || {}))}）`);
  const mig = (cfgAfter.proxyChains || []).find((c) => (c.providers || []).includes('pp'));
  assert(!!mig, 'pp 被转进一条链');
  assert(mig && JSON.stringify(mig.nodes) === JSON.stringify([{ type: 'inject' }]), `新建的链只有注入节点（实际 ${JSON.stringify(mig && mig.nodes)}）`);
  assert(mig && mig.upstreams && mig.upstreams.pp === PP_UP, `真实地址记进链的 upstreams（实际 ${JSON.stringify(mig && mig.upstreams)}）`);
  assert(cfgAfter.proxyChainEnabled === true, '有供应商被转进链时总开关自动打开');
  assert(urlOf8('pp').startsWith('http://127.0.0.1:'), `链上供应商地址指到链端口（实际 ${urlOf8('pp')}）`);
  assert(urlOf8('pp2') === PP2_UP, `已在停用链里的供应商保持直连（实际 ${urlOf8('pp2')}）`);

  // 取消勾选 = 还原并保持直连：这是新模型的核心。还原之后再跑对齐（相当于文件监听
  // 触发的那一轮），地址不能再被改回本机端口
  cfgAfter.proxyChains.find((c) => c.id === mig.id).providers = [];
  writeFileSync(cf8, JSON.stringify(cfgAfter, null, 2) + '\n');
  const { restoreProviders: restore8 } = await import('../src/host/helper.mjs');
  restore8({ dataRoot: root8, configFile: cf8, ids: ['pp'] });
  assert(urlOf8('pp') === PP_UP, `取消勾选后地址还原（实际 ${urlOf8('pp')}）`);
  await ensureProxyChains({ dataRoot: root8, configFile: cf8, state: state8, reason: 'watch' });
  assert(urlOf8('pp') === PP_UP, `取消勾选后再对齐，地址保持直连（实际 ${urlOf8('pp')}）`);

  // 重新勾上 → 走链；总开关关掉 = 一键还原：地址回到真实上游（不再经过本机），配置保留
  const cfgRe = JSON.parse(readFileSync(cf8, 'utf8'));
  cfgRe.proxyChains.find((c) => c.id === mig.id).providers = ['pp', 'other'];
  writeFileSync(cf8, JSON.stringify(cfgRe, null, 2) + '\n');
  await ensureProxyChains({ dataRoot: root8, configFile: cf8, state: state8, reason: 'config' });
  assert(urlOf8('pp').startsWith('http://127.0.0.1:'), `重新勾上后走链（实际 ${urlOf8('pp')}）`);
  assert(urlOf8('other').startsWith('http://127.0.0.1:'), `新勾的供应商走链（实际 ${urlOf8('other')}）`);
  const cfgOff = JSON.parse(readFileSync(cf8, 'utf8'));
  cfgOff.proxyChainEnabled = false;
  writeFileSync(cf8, JSON.stringify(cfgOff, null, 2) + '\n');
  const rOff = await ensureProxyChains({ dataRoot: root8, configFile: cf8, state: state8, reason: 'config' });
  assert(rOff.masterOff === true, '总开关关闭分支生效');
  assert(urlOf8('pp') === PP_UP && urlOf8('other') === OTHER_UP, `总开关关闭：勾选的供应商全部还原为真实上游（实际 ${urlOf8('pp')} / ${urlOf8('other')}，errors=${JSON.stringify(rOff.errors)}）`);
  const cfgKept = JSON.parse(readFileSync(cf8, 'utf8'));
  assert((cfgKept.proxyChains || []).some((c) => c.id === mig.id && (c.providers || []).length === 2), '总开关关闭后链配置保留');
  try { if (state8.providerProxyManager) await state8.providerProxyManager.stopAll(); } catch { /* ignore */ }
  rmSync(root8, { recursive: true, force: true });
}

// —— 退出清理：转发器死了不能让 headroom 指着死端口 ——
{
  const { shutdownProxyChainRouting } = await import('../src/host/helper.mjs');
  const root2 = mkdtempSync(join(tmpdir(), 'zcodepro-shutdown-'));
  mkdirSync(join(root2, 'v2'), { recursive: true });
  writeFileSync(join(root2, 'headroom.json'), JSON.stringify({
    providers: [
      { id: 'p1', name: 'A', upstream: 'https://a/v1', keyHash: 'x', chainTarget: 'http://127.0.0.1:18732' },
      { id: 'p2', name: 'B', upstream: 'https://b/v1', keyHash: 'y', chainTarget: 'http://127.0.0.1:18731' },
    ],
  }));
  writeFileSync(join(root2, 'v2', 'provider_config.json'), JSON.stringify({
    config: { providerConfigRules: { providerRules: [
      { providerId: 'p1', providerName: 'A', config: { api: { baseUrl: 'http://127.0.0.1:18732', type: 'anthropic-messages' } } },
      { providerId: 'p2', providerName: 'B', config: { api: { baseUrl: 'https://real.example/v1', type: 'anthropic-messages' } } },
    ] } },
  }));
  writeFileSync(join(root2, 'zcodepro.json'), JSON.stringify({
    proxyChains: [{ id: 'c1', port: 18732, upstreams: { p1: 'https://real-a.example/v1' } }],
  }));
  const r = shutdownProxyChainRouting({ dataRoot: root2, configFile: join(root2, 'zcodepro.json') });
  assert(r.chainTargets === 2, `退出清理清掉全部 chainTarget（实际 ${r.chainTargets}）`);
  assert(r.baseUrls === 1, `只还原指向链端口的 baseUrl（实际 ${r.baseUrls}）`);
  const hr2 = JSON.parse(readFileSync(join(root2, 'headroom.json'), 'utf8'));
  assert(hr2.providers.every((p) => !p.chainTarget), 'headroom 登记里不再有 chainTarget');
  const pc2 = JSON.parse(readFileSync(join(root2, 'v2', 'provider_config.json'), 'utf8'));
  const ra = pc2.config.providerConfigRules.providerRules.find((x) => x.providerId === 'p1');
  const rb = pc2.config.providerConfigRules.providerRules.find((x) => x.providerId === 'p2');
  assert(ra.config.api.baseUrl === 'https://real-a.example/v1', `指链端口的还原成记录的上游（实际 ${ra.config.api.baseUrl}）`);
  assert(rb.config.api.baseUrl === 'https://real.example/v1', `本来就直连的不动（实际 ${rb.config.api.baseUrl}）`);
}



// —— 自动登记：直连供应商勾进有 headroom 的链，登记自动补上 ——
{
  const root3 = mkdtempSync(join(tmpdir(), 'zcodepro-autoreg-'));
  mkdirSync(join(root3, 'v2'), { recursive: true });
  const cf3 = join(root3, 'zcodepro.json');
  // 供应商 P 当前直连（baseUrl 是真实地址，带端点尾巴要归一化）
  writeFileSync(join(root3, 'v2', 'provider_config.json'), JSON.stringify({
    config: { providerOrder: ['p'], providerConfigRules: { providerRules: [{
      providerId: 'p', providerName: 'P',
      config: { api: { baseUrl: 'https://vendor.example/v1/chat/completions', type: 'openai-chat-completions' },
        access: { apiKey: 'sk-auto-1' } },
    }] } },
  }, null, 2) + '\n');
  writeFileSync(cf3, JSON.stringify({
    proxyChainEnabled: true,
    proxyChains: [{ id: 'c1', name: 'n', providers: ['p'], nodes: [{ type: 'headroom' }, { type: 'inject' }], port: 18861, enabled: true }],
    promptInjection: { enabled: false, text: '', subagents: false },
    sharedProxies: [], providerProxies: {},
  }, null, 2) + '\n');
  // 插件探测按数据根找登记：登记一个支持 chainTarget 的假插件，含 headroom 的链才不被跳过。
  // “headroom 节点可用”判定要 本体 + ensure-proxy 钩子都在：沙箱里都放假的
  const savedEnv3 = process.env.ZCODE_DATA_BASE_DIR;
  process.env.ZCODE_DATA_BASE_DIR = root3;
  mkdirSync(join(root3, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks'), { recursive: true });
  writeFileSync(join(root3, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks', 'hr-multi.mjs'), '// chainTarget\n');
  writeFileSync(join(root3, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks', 'ensure-proxy.mjs'), '// ensure\n');
  const fakeBin3 = join(root3, 'fake-bin');
  mkdirSync(fakeBin3, { recursive: true });
  writeFileSync(join(fakeBin3, 'headroom'), '#!/bin/sh\necho headroom 0.0.0\n');
  const savedPath3 = process.env.PATH;
  process.env.PATH = fakeBin3 + delimiter + String(savedPath3 || '');
  writeFileSync(join(root3, '.zcode', 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: [{ name: 'headroom', marketplace: 'duanluan-zcode-plugins', version: '9.9.9', installPath: join(root3, '.zcode', 'cli', 'plugins', 'fake-headroom') }],
  }));
  const state3 = { noHeadroomHook: true };
  const run3 = await ensureProxyChains({ dataRoot: root3, configFile: cf3, state: state3, reason: 'test' });
  if (savedEnv3 === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
  else process.env.ZCODE_DATA_BASE_DIR = savedEnv3;
  process.env.PATH = savedPath3;
  assert(run3.errors.length === 0, `自动登记链对齐无报错（${run3.errors.join('；')}）`);
  assert(run3.autoRegistered === 1, `自动登记 1 条（实际 ${run3.autoRegistered}）`);
  const hr3 = JSON.parse(readFileSync(join(root3, 'headroom.json'), 'utf8'));
  const rec = hr3.providers.find((x) => x.id === 'p');
  assert(!!rec, '登记条目已写入');
  assert(rec.upstream === 'https://vendor.example/v1', `上游剥掉端点尾巴（实际 ${rec.upstream}）`);
  assert(rec.format === 'openai', '格式按 api.type 推断');
  assert(rec.keyHash === createHash('sha256').update('sk-auto-1').digest('hex'), 'keyHash 用真实 key 算');
  // baseUrl 被纠正到 8787（链首 headroom 的完整规则）
  const pc3 = JSON.parse(readFileSync(join(root3, 'v2', 'provider_config.json'), 'utf8'));
  const base3 = pc3.config.providerConfigRules.providerRules[0].config.api.baseUrl;
  assert(base3 === 'http://127.0.0.1:8787', `链首 headroom 时 baseUrl 写成 8787（实际 ${base3}）`);
}

// —— 供应商删除：从链移出 ——
{
  const root4 = mkdtempSync(join(tmpdir(), 'zcodepro-prune-'));
  mkdirSync(join(root4, 'v2'), { recursive: true });
  const cf4 = join(root4, 'zcodepro.json');
  // 链勾着 p（存在）和 ghost（已删）
  writeFileSync(join(root4, 'v2', 'provider_config.json'), JSON.stringify({
    config: { providerOrder: ['p'], providerConfigRules: { providerRules: [{
      providerId: 'p', providerName: 'P',
      config: { api: { baseUrl: 'https://a.example/v1', type: 'openai-chat-completions' }, access: { apiKey: 'k' } },
    }] } },
  }, null, 2) + '\n');
  writeFileSync(cf4, JSON.stringify({
    proxyChainEnabled: true,
    proxyChains: [{ id: 'c1', name: 'n', providers: ['p', 'ghost'], nodes: [{ type: 'inject' }], port: 18862, enabled: true }],
    promptInjection: { enabled: false, text: '', subagents: false },
    sharedProxies: [], providerProxies: {},
  }, null, 2) + '\n');
  const state4 = { noHeadroomHook: true };
  const run4 = await ensureProxyChains({ dataRoot: root4, configFile: cf4, state: state4, reason: 'test' });
  assert(run4.prunedFromChains === 1, `已删供应商从链移出（实际 ${run4.prunedFromChains}）`);
  const cfg4 = JSON.parse(readFileSync(cf4, 'utf8'));
  assert(JSON.stringify(cfg4.proxyChains[0].providers) === '["p"]', '链上只剩存在的供应商');
}

// —— 还原：直连恢复（Q1 基准：已是真实地址不动，本机端口取 upstreams/origBaseURL）——
{
  const root5 = mkdtempSync(join(tmpdir(), 'zcodepro-restore-'));
  mkdirSync(join(root5, 'v2'), { recursive: true });
  const cf5 = join(root5, 'zcodepro.json');
  const KEY5 = 'sk-restore-1';
  writeFileSync(join(root5, 'v2', 'provider_config.json'), JSON.stringify({
    config: { providerOrder: ['p'], providerConfigRules: { providerRules: [{
      providerId: 'p', providerName: 'P',
      config: { api: { baseUrl: 'http://127.0.0.1:18863', type: 'openai-chat-completions' }, access: { apiKey: KEY5 } },
    }] } },
  }, null, 2) + '\n');
  writeFileSync(join(root5, 'headroom.json'), JSON.stringify({
    providers: [{ id: 'p', name: 'P', upstream: 'https://r.example/v1', format: 'openai',
      keyHash: createHash('sha256').update(KEY5).digest('hex'), origBaseURL: 'https://r.example/v1' }],
  }, null, 2) + '\n');
  writeFileSync(cf5, JSON.stringify({
    proxyChains: [{ id: 'c1', name: 'n', providers: ['p'], nodes: [{ type: 'inject' }],
      port: 18863, upstreams: { p: 'https://chain-rec.example/v1' }, enabled: true }],
    promptInjection: { enabled: false, text: '', subagents: false },
    sharedProxies: [], providerProxies: {},
  }, null, 2) + '\n');
  const { restoreProviders } = await import('../src/host/helper.mjs');
  const r5 = restoreProviders({ dataRoot: root5, configFile: cf5, ids: ['p'] });
  assert(r5.error === undefined, `还原无错误（${r5.error}）`);
  const pc5 = JSON.parse(readFileSync(join(root5, 'v2', 'provider_config.json'), 'utf8'));
  const base5 = pc5.config.providerConfigRules.providerRules[0].config.api.baseUrl;
  assert(base5 === 'https://chain-rec.example/v1', `本机端口还原成链记录的上游（实际 ${base5}）`);
  const hr5 = JSON.parse(readFileSync(join(root5, 'headroom.json'), 'utf8'));
  assert(!hr5.providers.some((x) => x.id === 'p'), '登记条目已删');
  const cfg5 = JSON.parse(readFileSync(cf5, 'utf8'));
  assert(!cfg5.proxyChains[0].providers.includes('p'), '已从链移出');
}



// —— 默认链不自动建：有登记但没有任何链 → helper 保持无链（预置归设置弹窗）——
{
  const root6 = mkdtempSync(join(tmpdir(), 'zcodepro-defchain-'));
  mkdirSync(join(root6, 'v2'), { recursive: true });
  const cf6 = join(root6, 'zcodepro.json');
  writeFileSync(join(root6, 'v2', 'provider_config.json'), JSON.stringify({
    config: { providerOrder: ['p1', 'p2'], providerConfigRules: { providerRules: [
      { providerId: 'p1', providerName: 'P1', config: { api: { baseUrl: 'http://127.0.0.1:8787', type: 'anthropic-messages' }, access: { apiKey: 'k1' } } },
      { providerId: 'p2', providerName: 'P2', config: { api: { baseUrl: 'http://127.0.0.1:8787', type: 'anthropic-messages' }, access: { apiKey: 'k2' } } },
    ] } },
  }, null, 2) + '\n');
  writeFileSync(join(root6, 'headroom.json'), JSON.stringify({
    providers: [
      { id: 'p1', name: 'P1', upstream: 'https://a.example/v1', format: 'anthropic', keyHash: 'h1' },
      { id: 'p2', name: 'P2', upstream: 'https://b.example/v1', format: 'anthropic', keyHash: 'h2' },
    ],
  }, null, 2) + '\n');
  writeFileSync(cf6, JSON.stringify({
    proxyChainEnabled: true,
    proxyChains: [], sharedProxies: [], providerProxies: {},
    promptInjection: { enabled: false, text: '', subagents: false },
  }, null, 2) + '\n');
  // 插件探测按数据根找登记：登记支持 chainTarget 的假插件（含 ensure-proxy 与假本体，
  // “可用”判定两半都在），含 headroom 的链才不被跳过
  const savedEnv6 = process.env.ZCODE_DATA_BASE_DIR;
  process.env.ZCODE_DATA_BASE_DIR = root6;
  mkdirSync(join(root6, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks'), { recursive: true });
  writeFileSync(join(root6, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks', 'hr-multi.mjs'), '// chainTarget\n');
  writeFileSync(join(root6, '.zcode', 'cli', 'plugins', 'fake-headroom', 'hooks', 'ensure-proxy.mjs'), '// ensure\n');
  const fakeBin6 = join(root6, 'fake-bin');
  mkdirSync(fakeBin6, { recursive: true });
  writeFileSync(join(fakeBin6, 'headroom'), '#!/bin/sh\necho headroom 0.0.0\n');
  const savedPath6 = process.env.PATH;
  process.env.PATH = fakeBin6 + delimiter + String(savedPath6 || '');
  writeFileSync(join(root6, '.zcode', 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: [{ name: 'headroom', marketplace: 'duanluan-zcode-plugins', version: '9.9.9', installPath: join(root6, '.zcode', 'cli', 'plugins', 'fake-headroom') }],
  }));
  const state6 = { noHeadroomHook: true };
  const run6 = await ensureProxyChains({ dataRoot: root6, configFile: cf6, state: state6, reason: 'test' });
  if (savedEnv6 === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
  else process.env.ZCODE_DATA_BASE_DIR = savedEnv6;
  process.env.PATH = savedPath6;
  const cfg6 = JSON.parse(readFileSync(cf6, 'utf8'));
  assert(run6.defaultChainCreated === undefined && cfg6.proxyChains.length === 0,
    '无链+有登记：helper 不自动建链（预置默认链归设置弹窗）');
  // 没有链就不接管：供应商地址保持不动（指向 8787 的是 /hr-join 的存量配置，与链无关）
  const pc6 = JSON.parse(readFileSync(join(root6, 'v2', 'provider_config.json'), 'utf8'));
  const b1 = pc6.config.providerConfigRules.providerRules.find((r) => r.providerId === 'p1').config.api.baseUrl;
  assert(b1 === 'http://127.0.0.1:8787', `没有链时供应商地址不动（实际 ${b1}）`);

  // 已有链 → 不再建（回归守护：helper 永不自动建链）
  cfg6.proxyChains = [{ id: 'preset', name: '默认链', providers: ['p1'], nodes: [{ type: 'headroom' }, { type: 'inject' }], enabled: true }];
  writeFileSync(cf6, JSON.stringify(cfg6, null, 2) + '\n');
  const run6b = await ensureProxyChains({ dataRoot: root6, configFile: cf6, state: state6, reason: 'again' });
  const cfg6b = JSON.parse(readFileSync(cf6, 'utf8'));
  assert(run6b.defaultChainCreated === undefined && cfg6b.proxyChains.length === 1, '已有链时不建新链');

  // 无登记 → 不建
  {
    const root7 = mkdtempSync(join(tmpdir(), 'zcodepro-nochain-'));
    mkdirSync(join(root7, 'v2'), { recursive: true });
    const cf7 = join(root7, 'zcodepro.json');
    writeFileSync(join(root7, 'v2', 'provider_config.json'), JSON.stringify({
      config: { providerOrder: ['p'], providerConfigRules: { providerRules: [
        { providerId: 'p', providerName: 'P', config: { api: { baseUrl: 'https://x.example/v1', type: 'anthropic-messages' }, access: { apiKey: 'k' } } },
      ] } },
    }, null, 2) + '\n');
    writeFileSync(cf7, JSON.stringify({ proxyChains: [], sharedProxies: [], providerProxies: {}, promptInjection: { enabled: false, text: '', subagents: false } }, null, 2) + '\n');
    const run7 = await ensureProxyChains({ dataRoot: root7, configFile: cf7, state: { noHeadroomHook: true }, reason: 'test' });
    const cfg7 = JSON.parse(readFileSync(cf7, 'utf8'));
    assert(run7.defaultChainCreated === undefined && cfg7.proxyChains.length === 0, '无登记时不建链');
  }
}

if (failed) { console.error('\n链入口测试有失败项'); process.exit(1); }
console.log('\n链入口测试全部通过');
process.exit(0); // 链转发器句柄会挂住事件循环，显式退出
