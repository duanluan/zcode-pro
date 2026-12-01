// 回归：供应商地址与转发器只有一个对齐入口（ensureProxyChains；ensureProviderProxies
// 是它保留下来的旧名字）。以前“逐家转发”和“代理链”各有一套对齐、共用同一个转发器
// 管理器，各自收尾时“不在本轮的端口集合里就停”，启动时（3 秒、4 秒两轮）必然互杀，
// 表现是链的转发器刚起来就被停掉、界面“转发端口”显示 —。
// 现在验证：多条链反复对齐（两个入口名交替）互不停对方的转发器；
// 关掉一条链只停它自己的端口。
// 零依赖，node scripts/test-ensure-isolation.mjs 直接跑。
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProviderProxyManager } from '../src/host/provider-proxy.mjs';
import { ensureProviderProxies, ensureProxyChains } from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

const root = mkdtempSync(join(tmpdir(), 'zcodepro-ensure-'));
const configFile = join(root, 'zcodepro.json');
const state = { noHeadroomHook: true, noToolNameCheck: true };

// 两条启用中的链：只有 inject 节点（不依赖 headroom 的安装状态），端口固定到测试段
const PORT_A = 18841;
const PORT_B = 18842;
writeFileSync(configFile, JSON.stringify({
  version: 1,
  proxyChainEnabled: true, // 总开关开：本测试验证链转发器本体，关态在 test-chain-vm 场景 9
  providerProxies: {},
  sharedProxies: [],
  proxyChains: [
    { id: 'chain-a', name: 'a', providers: ['p1'], nodes: [{ type: 'inject' }], port: PORT_A, enabled: true },
    { id: 'chain-b', name: 'b', providers: ['p2'], nodes: [{ type: 'inject' }], port: PORT_B, enabled: true },
  ],
  promptInjection: { enabled: true, text: '# Global System Prompt\n', subagents: false },
}, null, 2));

// 共用同一个管理器实例（与真实运行一致：单例挂在 state 上）
const mgr = new ProviderProxyManager();
state.providerProxyManager = mgr;

// 1) 起链
const first = await ensureProxyChains({ dataRoot: root, configFile, state, reason: 'test' });
assert(first.errors.length === 0, '对齐代理链无报错（' + first.errors.join('；') + '）');
assert(mgr.status().some((f) => f.port === PORT_A) && mgr.status().some((f) => f.port === PORT_B), '两条链的转发器都起来了');

// 2) 旧入口名再跑一轮：什么都不该停
const second = await ensureProviderProxies({ dataRoot: root, configFile, state, reason: 'test' });
assert(second.errors.length === 0, '旧入口名对齐无报错（' + second.errors.join('；') + '）');
assert(mgr.status().some((f) => f.port === PORT_A && f.listening) && mgr.status().some((f) => f.port === PORT_B && f.listening), '旧入口名对齐后两个转发器仍在监听（没被误停）');
assert(!second.stopped.includes(PORT_A) && !second.stopped.includes(PORT_B), '没有把链端口记进 stopped');

// 3) 反复交替跑，两个端口要一直活着（模拟保存配置 + 文件监听 + 启动对齐叠加）
for (let i = 0; i < 3; i++) {
  await ensureProxyChains({ dataRoot: root, configFile, state, reason: 'loop' });
  await ensureProviderProxies({ dataRoot: root, configFile, state, reason: 'loop' });
}
assert(mgr.status().some((f) => f.port === PORT_A && f.listening) && mgr.status().some((f) => f.port === PORT_B && f.listening), '多轮交替后两个转发器仍在监听');

// 4) 关掉其中一条链：只停它自己的端口，另一条不受影响
const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
cfg.proxyChains[0].enabled = false;
writeFileSync(configFile, JSON.stringify(cfg, null, 2));
const offRun = await ensureProxyChains({ dataRoot: root, configFile, state, reason: 'test' });
assert(offRun.stopped.includes(PORT_A), '关掉链后它自己停掉端口');
assert(!mgr.status().some((f) => f.port === PORT_A), '被关掉的端口不再监听');
assert(mgr.status().some((f) => f.port === PORT_B && f.listening), '另一条链的转发器不受影响');

await mgr.stopAll();
if (failed) { console.error('\n转发器隔离测试有失败项'); process.exit(1); }
console.log('\n转发器隔离测试全部通过');
process.exit(0); // 转发器句柄会挂住事件循环，显式退出
