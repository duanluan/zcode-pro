// 代理链归一与判定的回归。零依赖，node scripts/test-chains.mjs 直接跑。
import { normalizeChain, normalizeChains, chainForProvider, resolveCustomProxies, headroomRunsBefore, chainNeedsInject } from '../src/host/proxy-chain.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

const SHARED = [{ id: 'sp1', name: 'clash', url: 'http://127.0.0.1:7897' }];

// —— 基本归一 ——
{
  const c = normalizeChain({
    id: 'c1', name: '国内直连', providers: ['p1', 'p2'],
    nodes: [{ type: 'headroom' }, { type: 'inject' }, { type: 'custom', proxy: 'http://127.0.0.1:7890' }],
  }, SHARED);
  assert(c && c.id === 'c1' && c.name === '国内直连', 'id 与名称保留');
  assert(c.providers.length === 2, '关联两个供应商');
  assert(c.nodes.map((n) => n.type).join(',') === 'headroom,inject,custom', '节点顺序原样保留');
}
// 没 id 的链丢弃
assert(normalizeChain({ name: 'x' }, SHARED) === null, '缺 id 的链丢弃');
// 非法节点类型丢弃
{
  const c = normalizeChain({ id: 'c', nodes: [{ type: 'bogus' }, { type: 'inject' }] }, SHARED);
  assert(c.nodes.length === 1 && c.nodes[0].type === 'inject', '非法节点类型丢弃');
}
// 同类型固定节点只留一个
{
  const c = normalizeChain({ id: 'c', nodes: [{ type: 'headroom' }, { type: 'headroom' }] }, SHARED);
  assert(c.nodes.length === 1, '重复的 headroom 只留一个');
}
// 空地址自定义节点保留（界面先插空位）
{
  const c = normalizeChain({ id: 'c', nodes: [{ type: 'custom', proxy: '' }] }, SHARED);
  assert(c.nodes.length === 1 && c.nodes[0].proxy === '', '空地址节点保留');
}
// 填错地址的丢弃
{
  const c = normalizeChain({ id: 'c', nodes: [{ type: 'custom', proxy: 'nope' }] }, SHARED);
  assert(c.nodes.length === 0, '非法地址节点丢弃');
}
// providers 去重、拒绝原型污染键
{
  const c = normalizeChain({ id: 'c', providers: ['a', 'a', '__proto__'] }, SHARED);
  assert(c.providers.length === 1 && c.providers[0] === 'a', 'providers 去重且跳过保留键');
}
// 链 id 重复时只留第一条
{
  const list = normalizeChains([{ id: 'x' }, { id: 'x' }], SHARED);
  assert(list.length === 1, '重复 id 的链只留一条');
}

// —— 查供应商属于哪条链 ——
{
  const chains = normalizeChains([
    { id: 'a', providers: ['p1'] },
    { id: 'b', providers: ['p2'] },
  ], SHARED);
  assert(chainForProvider(chains, 'p1').id === 'a', 'p1 属于链 a');
  assert(chainForProvider(chains, 'p9') === null, '未关联的供应商返回 null');
}

// —— 自定义代理解析 ——
{
  const nodes = [
    { type: 'headroom' },
    { type: 'custom', proxy: 'http://127.0.0.1:7890' },
    { type: 'custom', proxyId: 'sp1' },
    { type: 'custom', proxyId: 'missing' },
  ];
  const urls = resolveCustomProxies(nodes, SHARED);
  assert(urls.length === 2, '解析出 2 个地址（引用的不存在就跳过）');
  assert(urls[0] === 'http://127.0.0.1:7890' && urls[1] === 'http://127.0.0.1:7897', '顺序与地址正确');
}

// —— 顺序判定：注入在压缩前 / 后 ——
{
  const before = normalizeChain({ id: 'a', nodes: [{ type: 'inject' }, { type: 'headroom' }] }, SHARED);
  const after = normalizeChain({ id: 'b', nodes: [{ type: 'headroom' }, { type: 'inject' }] }, SHARED);
  assert(headroomRunsBefore(before, 'inject') === false, '注入在压缩前：headroom 不在它之前');
  assert(headroomRunsBefore(after, 'inject') === true, '注入在压缩后：headroom 在它之前');
  // 没有 headroom 的链
  const noHr = normalizeChain({ id: 'c', nodes: [{ type: 'inject' }] }, SHARED);
  assert(headroomRunsBefore(noHr, 'inject') === false, '无 headroom 时返回 false');
}

// —— 注入是否需要 ——
// 注入功能没有启停开关：有正文、链上有 inject 节点就注入（旧配置里的 enabled 不再读）
{
  const withInject = normalizeChain({ id: 'a', nodes: [{ type: 'inject' }] }, SHARED);
  const noInject = normalizeChain({ id: 'b', nodes: [{ type: 'headroom' }] }, SHARED);
  assert(chainNeedsInject(withInject, { text: 'x' }) === true, '链上有 inject 且有正文时生效');
  assert(chainNeedsInject(withInject, { enabled: false, text: 'x' }) === true, '旧配置里 enabled=false 不再起作用');
  assert(chainNeedsInject(withInject, { text: '   ' }) === false, '正文空白时不生效');
  assert(chainNeedsInject(withInject, {}) === false, '没有正文时不生效');
  assert(chainNeedsInject(noInject, { text: 'x' }) === false, '链上没有 inject 节点时不生效');
}

if (failed) { console.error('\n代理链测试有失败项'); process.exit(1); }
console.log('\n代理链测试全部通过');
