// 代理链改造的回归：节点归一、共享代理归一、旧配置迁移计划、headroom 端口判定。
// 零依赖，node scripts/test-proxy-chain.mjs 直接跑。
import { mergeProxyNodes, mergeSharedProxies, mergeProviderProxies, buildProxyChainMigration } from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

// —— 节点归一 ——
assert(JSON.stringify(mergeProxyNodes([{ type: 'custom', proxy: 'http://127.0.0.1:7890' }]))
  === '[{"type":"custom","proxy":"http://127.0.0.1:7890"}]', '合法手填节点保留');
assert(JSON.stringify(mergeProxyNodes([{ type: 'custom', proxyId: 'sp1' }]))
  === '[{"type":"custom","proxyId":"sp1"}]', '引用共享代理的节点保留');
assert(mergeProxyNodes([{ type: 'custom', proxy: 'not-a-url' }]).length === 0, '非法地址丢弃');
assert(mergeProxyNodes([{ type: 'other', proxy: 'http://127.0.0.1:1' }]).length === 0, '非 custom 类型丢弃');
assert(mergeProxyNodes([{ type: 'custom', proxy: 'http://127.0.0.1:1' }, { type: 'custom', proxyId: 'a' }]).length === 2, '多节点按顺序保留');
assert(mergeProxyNodes(null, 'http://127.0.0.1:7890').length === 1, '旧 proxy 字段退化成单节点');
assert(mergeProxyNodes(null, '').length === 0, '旧 proxy 为空时无节点');
assert(mergeProxyNodes(Array.from({ length: 20 }, () => ({ type: 'custom', proxy: 'http://h:1' }))).length === 16, '超过 16 项截断');
// 点“添加代理”时前端先插一个空节点等用户填，服务端必须保留它——
// 丢掉会被当成“有无效项”直接报错（曾导致“操作失败”）
assert(JSON.stringify(mergeProxyNodes([{ type: 'custom', proxy: '' }])) === '[{"type":"custom","proxy":""}]', '空地址节点保留（等用户填写）');
assert(mergeProxyNodes([{ type: 'custom', proxy: 'http://h:1' }, { type: 'custom', proxy: '' }]).length === 2, '空节点与有效节点共存');

// —— 共享代理归一 ——
{
  const out = mergeSharedProxies([
    { id: 'a', name: 'clash', url: 'http://127.0.0.1:7897' },
    { id: 'a', name: 'dup', url: 'http://127.0.0.1:7898' },
    { id: 'b', name: '', url: 'http://127.0.0.1:7899' },
    { id: 'c', name: 'bad', url: 'nope' },
  ]);
  assert(out.length === 2, '共享代理去重并丢弃非法地址（实际 ' + out.length + '）');
  assert(out[1].name === 'http://127.0.0.1:7899', '名称为空时用地址兜底');
}

// —— providerProxies 归一 ——
{
  const out = mergeProviderProxies({
    p1: { enabled: true, port: 18740, upstream: 'http://127.0.0.1:8787', nodes: [{ type: 'custom', proxy: 'http://127.0.0.1:7890' }], written: 'http://127.0.0.1:18740' },
    p2: { enabled: false, port: 18741, upstream: null, proxy: 'http://127.0.0.1:7891' },
    __proto__: { enabled: true },
  });
  assert(Object.keys(out).length === 2, '保留键被跳过（实际 ' + Object.keys(out).length + '）');
  assert(out.p1.nodes.length === 1 && out.p1.nodes[0].proxy === 'http://127.0.0.1:7890', 'nodes 原样保留');
  assert(out.p2.nodes.length === 1 && out.p2.nodes[0].proxy === 'http://127.0.0.1:7891', '旧 proxy 字段迁移成节点');
  assert(out.p2.upstream === null, 'upstream 为 null 时保留 null');
  // written 不进运行时配置：已发布版本一直是“地址与转发地址不符就改回去”，
  // 让它生效等于打开一个从没生效过的“用户手改就自动关代理”行为，
  // 还会把自己还原过的地址误判成手改。要不要启用由用户定，这里先保持原行为
  assert(out.p1.written === undefined, 'written 不进归一结果（实际 ' + JSON.stringify(out.p1.written) + '）');
}

// —— 迁移计划 ——
{
  const cfg = {
    providerProxies: {
      a: { enabled: true, port: 18732, upstream: 'http://127.0.0.1:8787', proxy: 'http://127.0.0.1:7897' },
      b: { enabled: true, port: 18733, upstream: 'http://127.0.0.1:8787', proxy: '' },
      c: { enabled: true, port: 18734, upstream: 'http://127.0.0.1:8787' },
    },
    migrations: {},
  };
  const plan = buildProxyChainMigration({ config: cfg, rebuildIds: ['a', 'c'] });
  assert(plan.rebuilt.length === 2, '白名单内重建 2 条（实际 ' + plan.rebuilt.length + '）');
  assert(plan.cleared.length === 1 && plan.cleared[0] === 'b', '白名单外清空 1 条');
  assert(plan.providerProxies.a.nodes.length === 1, '旧 proxy 转成节点');
  assert(plan.providerProxies.c.nodes.length === 0, '没有旧 proxy 时链为空');
  assert(!('b' in plan.providerProxies), '被清空的不进新表');
}

// —— 已迁移过就不再迁移 ——
{
  const plan = buildProxyChainMigration({ config: { providerProxies: { a: {} }, migrations: { proxyChainV2: true } } });
  assert(plan === null, '已打标记时返回 null');
}

// —— 空配置 ——
{
  const plan = buildProxyChainMigration({ config: { providerProxies: {}, migrations: {} } });
  assert(plan && plan.rebuilt.length === 0 && plan.cleared.length === 0, '空表时返回空计划（但会打标记）');
}

if (failed) {
  console.error('\n代理链测试有失败项');
  process.exit(1);
}
console.log('\n代理链测试全部通过');
