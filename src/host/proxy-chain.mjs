// 代理链：一条链是有序的节点序列，可关联多个供应商。
// 节点顺序即执行顺序——压缩在前就先进 headroom，注入在前就先改请求体。
// 这条规则是为了让「先压缩再注入」和「先注入再压缩」都成立：headroom 是透传代理，
// 压缩完才把请求发给下一跳，所以注入只有在 headroom 之后才能拿到压缩后的内容。
//
// 节点类型：
// - headroom：把请求交给本地压缩路由（8787），由它压缩后转发给链的下一跳
// - inject：把提示词注入的正文追加到请求的 system 末尾
// - custom：经自定义代理（或多级串联）出网
const NODE_TYPES = new Set(['headroom', 'inject', 'custom']);
const PROXY_URL_RE = /^https?:\/\/\S+:\d+$/;

// 归一化一条链：id/name/providers/nodes。非法节点丢弃，顺序保留。
export function normalizeChain(entry, sharedProxies) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const id = typeof entry.id === 'string' ? entry.id.trim().slice(0, 64) : '';
  if (!id) return null;
  const name = typeof entry.name === 'string' && entry.name.trim()
    ? entry.name.trim().slice(0, 60) : id;
  const providers = [];
  for (const p of Array.isArray(entry.providers) ? entry.providers : []) {
    if (typeof p !== 'string' || !p.trim()) continue;
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') continue;
    if (!providers.includes(p)) providers.push(p);
    if (providers.length >= 64) break;
  }
  const nodes = [];
  for (const n of Array.isArray(entry.nodes) ? entry.nodes : []) {
    if (nodes.length >= 8) break;
    if (!n || typeof n !== 'object' || !NODE_TYPES.has(n.type)) continue;
    if (n.type === 'custom') {
      const proxy = typeof n.proxy === 'string' ? n.proxy.trim().slice(0, 300) : '';
      const proxyId = typeof n.proxyId === 'string' ? n.proxyId.trim().slice(0, 64) : '';
      if (proxy && !PROXY_URL_RE.test(proxy)) continue; // 填错地址的节点丢弃
      if (!proxy && !proxyId) { nodes.push({ type: 'custom', proxy: '' }); continue; } // 空位保留等填写
      nodes.push(proxy ? { type: 'custom', proxy } : { type: 'custom', proxyId });
      continue;
    }
    // 同类型节点只留一个（headroom / inject 各至多一个），重复的丢弃
    if (nodes.some((x) => x.type === n.type)) continue;
    nodes.push({ type: n.type });
  }
  // 端口：链级（一条链一个转发器），不是每供应商一个
  const port = Number.isFinite(Number(entry.port)) && Number(entry.port) >= 1024 && Number(entry.port) <= 65535
    ? Math.round(Number(entry.port)) : null;
  const enabled = entry.enabled !== false;
  // 供应商 → 真实上游。链首不是 headroom 时 ZCode 直连链转发器，转发器只能按
  // API key 反查该发给谁；这个映射就是唯一来源（此时不依赖 headroom.json）。
  // 注意：这里不按 providers 裁剪——供应商被移出链时，还要靠这份记录把它的
  // baseUrl 还原成真实上游（见 chainUpstreamForProvider）。记录留着不占多少空间，
  // 丢了就没法还原了
  const upstreams = {};
  const rawUp = entry.upstreams && typeof entry.upstreams === 'object' && !Array.isArray(entry.upstreams)
    ? entry.upstreams : {};
  for (const [pid, u] of Object.entries(rawUp)) {
    if (pid === '__proto__' || pid === 'constructor' || pid === 'prototype') continue;
    if (typeof u !== 'string') continue;
    const t = u.trim().slice(0, 500);
    if (!/^https?:\/\/\S+$/i.test(t)) continue;
    upstreams[pid] = t;
    if (Object.keys(upstreams).length >= 64) break;
  }
  // 兼容端口：由“逐家转发”迁移出来的链，保留原来各家供应商的转发端口。
  // ZCode 里还在用旧地址的会话照常能连上——对齐时在这些端口上各起一个“原样转到
  // 链入口”的转发器（不注入，注入只在链转发器里做一次）。合法的端口整数，最多 16 个
  const legacyPorts = [];
  for (const lp of Array.isArray(entry.legacyPorts) ? entry.legacyPorts : []) {
    const n = Math.round(Number(lp));
    if (!Number.isFinite(n) || n < 1024 || n > 65535 || legacyPorts.includes(n)) continue;
    legacyPorts.push(n);
    if (legacyPorts.length >= 16) break;
  }
  return { id, name, providers, nodes, port, enabled, upstreams, ...(legacyPorts.length ? { legacyPorts } : {}) };
}

export function normalizeChains(saved, sharedProxies) {
  const list = Array.isArray(saved) ? saved : [];
  const out = [];
  const seen = new Set();
  for (const e of list) {
    const c = normalizeChain(e, sharedProxies);
    if (!c || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
    if (out.length >= 32) break;
  }
  return out;
}

// 某供应商属于哪条链：第一条声明了它的链生效（界面保证不重复关联）
export function chainForProvider(chains, providerId) {
  for (const c of Array.isArray(chains) ? chains : []) {
    if (c && Array.isArray(c.providers) && c.providers.includes(providerId)) return c;
  }
  return null;
}

// 链的第一跳是什么：headroom 在链首时，ZCode 的地址要指向 8787 路由；
// 否则指向链自己的转发器端口。
export function chainEntryType(chain) {
  const first = chain && Array.isArray(chain.nodes) ? chain.nodes[0] : null;
  return first && first.type === 'headroom' ? 'headroom' : 'forwarder';
}

// 链上所有自定义代理节点解析成地址列表（按顺序），引用共享代理的按 id 查表。
export function resolveCustomProxies(nodes, sharedProxies) {
  const out = [];
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!n || n.type !== 'custom') continue;
    let url = '';
    if (typeof n.proxy === 'string' && n.proxy) url = n.proxy;
    else if (typeof n.proxyId === 'string' && n.proxyId) {
      const hit = (Array.isArray(sharedProxies) ? sharedProxies : []).find((e) => e && e.id === n.proxyId);
      url = hit && typeof hit.url === 'string' ? hit.url : '';
    }
    if (url) out.push(url);
  }
  return out;
}

// 链上某个节点之前是否已经有 headroom：决定注入拿到的是压缩前还是压缩后的内容
export function headroomRunsBefore(chain, nodeType) {
  const nodes = chain && Array.isArray(chain.nodes) ? chain.nodes : [];
  for (const n of nodes) {
    if (n.type === nodeType) return false;
    if (n.type === 'headroom') return true;
  }
  return false;
}

// 链是否需要注入（链上有 inject 节点，且自定义注入正文非空或破甲中枢已启用）。
export function chainNeedsInject(chain, promptInjection, pierce) {
  if (!chain || !Array.isArray(chain.nodes)) return false;
  if (!chain.nodes.some((n) => n.type === 'inject')) return false;
  if (pierce && pierce.enabled === true) return true;
  return !!(promptInjection && typeof promptInjection.text === 'string' && promptInjection.text.trim());
}
