// 供应商“当前生效”的连接字段以 provider_config.json 的规则为准的回归。
// 涉及两处：标题生成/视觉代理的供应商列表（listTitleGenProviders）、
// 以及供它们共用的取字段函数（providerConnectionFields）。
// 背景：ZCode 的个人供应商配置仓库就是 provider_config.json，v2/config.json 的
// provider 表只是旧格式、被一次性导入。以前列表反过来了（config.json 优先），
// 两份不一致时会拿到旧地址或旧密钥。
// 零外部依赖：数据根指到临时目录（ZCODE_DATA_BASE_DIR），不碰真机的 ~/.zcode。
// 运行：node scripts/test-provider-precedence.mjs
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const section = (t) => console.log('\n—— ' + t + ' ——');

const root = mkdtempSync(join(tmpdir(), 'zcodepro-precedence-'));
// 数据根是 <环境变量>/.zcode（resolveDataRootDir 会再拼一层 .zcode）
const dataRoot = join(root, '.zcode');
mkdirSync(join(dataRoot, 'v2'), { recursive: true });
// resolveDataRootDir 每次调用都读这个环境变量：必须在导入 helper 之前设好
process.env.ZCODE_DATA_BASE_DIR = root;

// 两个供应商：规则与旧表都有且互不相同（p-both）；规则里缺地址和密钥（p-thin）
writeFileSync(join(dataRoot, 'v2', 'provider_config.json'), JSON.stringify({
  config: {
    providerOrder: ['p-both', 'p-thin'],
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'p-both', providerName: '规则里的名字',
          config: { api: { type: 'anthropic-messages', baseUrl: 'https://rule.example' }, access: { apiKey: 'rule-key' }, modelOrder: ['m-rule'] },
        },
        {
          providerId: 'p-thin', providerName: '只有名字的供应商',
          config: { api: { type: 'openai-chat-completions' }, access: {} },
        },
      ],
    },
  },
}, null, 2) + '\n');
writeFileSync(join(dataRoot, 'v2', 'config.json'), JSON.stringify({
  provider: {
    'p-both': { name: '旧表里的名字', kind: 'openai', source: 'custom', options: { baseURL: 'https://legacy.example/v1', apiKey: 'legacy-key' } },
    'p-thin': { name: '旧表补全', kind: 'openai-compatible', source: 'custom', options: { baseURL: 'https://thin.example/v1', apiKey: 'thin-key' } },
  },
}, null, 2) + '\n');

const { listTitleGenProviders, providerConnectionFields } = await import('../src/host/helper.mjs');

section('1. 取字段函数');
{
  const rule = { providerId: 'x', providerName: 'R', config: { api: { type: 'anthropic-messages', baseUrl: 'https://r.example' }, access: { apiKey: 'rk' } } };
  const legacy = { name: 'L', kind: 'openai', options: { baseURL: 'https://l.example/v1', apiKey: 'lk' } };
  const both = providerConnectionFields(rule, legacy);
  assert(both.name === 'R' && both.kind === 'anthropic-messages' && both.baseUrl === 'https://r.example' && both.apiKey === 'rk',
    `两处都有时全部取规则（实际 ${JSON.stringify(both)}）`);
  const onlyLegacy = providerConnectionFields(null, legacy);
  assert(onlyLegacy.name === 'L' && onlyLegacy.kind === 'openai' && onlyLegacy.baseUrl === 'https://l.example/v1' && onlyLegacy.apiKey === 'lk',
    '没有规则时回退旧表');
  const partial = providerConnectionFields({ providerName: 'R2', config: { api: { baseUrl: '   ' }, access: {} } }, legacy);
  assert(partial.name === 'R2' && partial.kind === 'openai' && partial.baseUrl === 'https://l.example/v1' && partial.apiKey === 'lk',
    `规则里某字段缺失时该字段回退旧表（实际 ${JSON.stringify(partial)}）`);
  const none = providerConnectionFields(undefined, undefined);
  assert(none.name === undefined && none.kind === undefined && none.baseUrl === undefined && none.apiKey === undefined,
    '两处都没有时各字段为空');
}

section('2. 标题生成/视觉代理的供应商列表');
{
  const list = listTitleGenProviders();
  const both = list.find((p) => p.id === 'p-both');
  assert(!!both, '规则与旧表都有的供应商在列表里');
  assert(both && both.baseUrl === 'https://rule.example', `地址取规则（实际 ${both && both.baseUrl}）`);
  assert(both && both.apiKey === 'rule-key', `密钥取规则（实际 ${both && (both.apiKey === 'rule-key' ? 'rule-key' : both.apiKey)}）`);
  assert(both && both.format === 'anthropic', `协议按规则的 api.type 判定（实际 ${both && both.format}）`);
  assert(both && both.name === '规则里的名字', `名称取规则（实际 ${both && both.name}）`);
  const thin = list.find((p) => p.id === 'p-thin');
  assert(thin && thin.baseUrl === 'https://thin.example/v1' && thin.apiKey === 'thin-key' && thin.format === 'openai',
    `规则缺地址/密钥时回退旧表（实际 ${thin && JSON.stringify({ baseUrl: thin.baseUrl, format: thin.format, hasKey: thin.apiKey === 'thin-key' })}）`);
}

rmSync(root, { recursive: true, force: true });
if (failed) { console.error('\n供应商字段优先级测试有失败项'); process.exit(1); }
console.log('\n供应商字段优先级测试全部通过');
process.exit(0);
