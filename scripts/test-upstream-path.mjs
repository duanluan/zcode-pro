// 上游路径拼接的回归。核心场景：ZCode 把 baseUrl 指向本机转发地址后会自己补
// /v1/xxx，而上游真身地址本身已带 /v1，直接相加就成了 /v1/v1/... 上游 404。
// （2026-11-26 起自动重命名一直失败就是这个原因，日志里每天几十条）
// 零依赖，node scripts/test-upstream-path.mjs 直接跑。
import { joinUpstreamPath } from '../src/host/provider-proxy.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

const eq = (got, want, label) => assert(got === want, `${label}（实际 ${got}，期望 ${want}）`);

// —— 核心 bug 场景 ——
eq(joinUpstreamPath('/provider/v1', '/v1/chat/completions'), '/provider/v1/chat/completions',
  '上游 /provider/v1 + 请求 /v1/chat/completions 不重复');
eq(joinUpstreamPath('/provider/v1', '/chat/completions'), '/provider/v1/chat/completions',
  '请求不带 /v1 时正常拼接');

// —— 上游无前缀（最常见）——
eq(joinUpstreamPath('', '/v1/messages'), '/v1/messages', '无前缀时原样返回');
eq(joinUpstreamPath('', '/'), '/', '无前缀、根路径原样');

// —— 上游带多段前缀，请求只重复最后一段 ——
eq(joinUpstreamPath('/api/anthropic', '/anthropic/v1/messages'), '/api/anthropic/v1/messages',
  '重复最后一段 anthropic 时去掉');
eq(joinUpstreamPath('/api/anthropic', '/v1/messages'), '/api/anthropic/v1/messages',
  '不重复时正常拼接');

// —— 完全不重叠 ——
eq(joinUpstreamPath('/v1', '/v2/foo'), '/v1/v2/foo', '不重叠时正常拼接');
eq(joinUpstreamPath('/openai/deployments/x', '/chat/completions'), '/openai/deployments/x/chat/completions',
  '深度前缀不重叠时正常拼接');

// —— 尾部斜杠处理 ——
eq(joinUpstreamPath('/v1/', '/v1/messages'), '/v1/messages', '前缀尾部斜杠不产生双斜杠');
eq(joinUpstreamPath('/v1', 'v1/messages'), '/v1/messages', '请求不带前导斜杠也能拼');

// —— 边界：整段等于前缀 ——
eq(joinUpstreamPath('/v1', '/v1'), '/v1', '请求恰好等于前缀时不重复');

if (failed) { console.error('\n上游路径拼接测试有失败项'); process.exit(1); }
console.log('\n上游路径拼接测试全部通过');
