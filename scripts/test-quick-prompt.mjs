// 快捷提示词测试：配置库读写校验、触发匹配（50% 不触发）、过滤排序、
// helper 端点。照 test-translate.mjs 的模式：mkdtemp 沙箱 + startHelper 起真服务。
// node scripts/test-quick-prompt.mjs 直接跑，全绿退出码 0，有失败退出码 1。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultQuickPromptFile, isValidQuickPromptTrigger,
  readQuickPromptConfig, validateQuickPromptConfig, writeQuickPromptConfig,
} from '../src/host/quick-prompt-lib.mjs';
import { matchQuickPromptToken, quickPromptTokenLength, filterQuickPrompts, quickPromptDecision, quickPromptLabel } from '../src/inject/features/quick-prompt.js';

let failed = 0;
const assert = (cond, msg) => {
  if (cond) console.log('ok:', msg);
  else { console.error('FAIL:', msg); failed = 1; }
};

// ———— 配置库 ————

const root = mkdtempSync(join(tmpdir(), 'zcodepro-quick-prompt-test-'));
const cfgFile = join(root, 'zcode-quick-prompts.json');

// 默认配置：触发符 %、空列表
{
  const cfg = readQuickPromptConfig(join(root, 'no-such-file.json'));
  assert(cfg.trigger === '%' && Array.isArray(cfg.prompts) && cfg.prompts.length === 0, '缺文件时读出默认配置');
}
// 触发符校验：单符号可用；空白/字母数字/客户端触发符拒收
{
  assert(isValidQuickPromptTrigger('%') && isValidQuickPromptTrigger("'") && isValidQuickPromptTrigger(';'), '常见符号可当触发符');
  assert(!isValidQuickPromptTrigger(' ') && !isValidQuickPromptTrigger('a') && !isValidQuickPromptTrigger('1'), '空白与字母数字不当触发符');
  for (const ch of '@#$¥￥/') assert(!isValidQuickPromptTrigger(ch), `客户端触发符 ${ch} 被拒`);
  assert(!isValidQuickPromptTrigger('%%') && !isValidQuickPromptTrigger(''), '多字符与空串被拒');
}
// 校验提交：合法配置成元组返回；非法 trigger / prompts 报错
{
  const [cfg, err] = validateQuickPromptConfig({
    trigger: ';',
    prompts: [{ id: 'a', name: '解释', content: '解释这段代码' }],
  });
  assert(!err && cfg.trigger === ';' && cfg.prompts.length === 1, '合法配置通过校验');
  const [c2, e2] = validateQuickPromptConfig({ trigger: 'a' });
  assert(c2 === null && /trigger/.test(e2), '非法触发符报错');
  const [c3, e3] = validateQuickPromptConfig({ prompts: [{ id: 'a' }] });
  assert(c3 === null && /content/.test(e3), '缺 content 报错');
  const [c4, e4] = validateQuickPromptConfig({ prompts: 'x' });
  assert(c4 === null && /数组/.test(e4), 'prompts 非数组报错');
}
// 写入与合并写：只覆盖提交的键；读回按默认归一（截断长字段）
{
  writeQuickPromptConfig(cfgFile, { trigger: ';', prompts: [{ id: 'a', name: 'n', content: 'c' }] });
  writeQuickPromptConfig(cfgFile, { prompts: [{ id: 'b', name: 'n2', content: 'c2' }] });
  const cfg = readQuickPromptConfig(cfgFile);
  assert(cfg.trigger === ';' && cfg.prompts.length === 1 && cfg.prompts[0].id === 'b', '合并写只覆盖提交的键');
  writeQuickPromptConfig(cfgFile, {
    trigger: '%',
    prompts: [{ id: 'x'.repeat(60), name: 'n'.repeat(200), content: 'c'.repeat(5000) }],
  });
  const c2 = readQuickPromptConfig(cfgFile);
  const p = c2.prompts[0];
  assert(p.id.length <= 40 && p.name.length <= 120 && p.content.length <= 4000, '超长字段读取时截断');
  assert(p.name === 'n'.repeat(120), '名称截到 120 字（沿用旧描述的上限）');
  // 非法触发符（手改文件改坏）回退默认
  writeQuickPromptConfig(cfgFile, { trigger: '@' });
  assert(readQuickPromptConfig(cfgFile).trigger === '%', '磁盘上的非法触发符回退 %');
}
// 名称留空就是留空，不回退 id（id 像随机名字，显示出去很怪）
{
  writeQuickPromptConfig(cfgFile, { prompts: [{ id: 'qabc123', name: '', content: '解释这段代码', description: '' }] });
  const cfg = readQuickPromptConfig(cfgFile);
  assert(cfg.prompts[0].name === '', '名称留空读取后仍为空（不回退 id）');
  // 旧版“描述”并入名称：名称留空、描述有值时按描述显示
  writeQuickPromptConfig(cfgFile, { prompts: [{ id: 'qold', name: '', content: '正文', description: '旧描述' }] });
  const old = readQuickPromptConfig(cfgFile);
  assert(old.prompts[0].name === '旧描述' && !('description' in old.prompts[0]), '旧描述并入名称且不再输出描述字段');
  assert(quickPromptLabel(cfg.prompts[0]) === '解释这段代码', '名称为空时显示名取正文开头');
  assert(quickPromptLabel({ name: '  解释  ', content: 'x' }) === '解释', '有名称时显示名用名称');
  const f = filterQuickPrompts(cfg.prompts, '解释');
  assert(f.length === 1, '名称为空时按正文开头也能过滤命中');
}
// 损坏文件不炸、当空配置处理
{
  writeFileSync(cfgFile, '{ broken json', 'utf-8');
  const cfg = readQuickPromptConfig(cfgFile);
  assert(cfg.trigger === '%' && cfg.prompts.length === 0, '损坏文件读出默认配置');
}
assert(typeof defaultQuickPromptFile() === 'string' && defaultQuickPromptFile().endsWith('zcode-quick-prompts.json'), '默认配置文件名');

// ———— 触发匹配（照客户端：前面必须是开头或空白）————

{
  assert(matchQuickPromptToken('%', '%'), '行首敲触发符就弹');
  assert(matchQuickPromptToken('帮我 %', '%'), '空格后弹');
  assert(matchQuickPromptToken('\n%', '%'), '换行后弹');
  assert(!matchQuickPromptToken('50%', '%'), '50% 这类单位写法不弹');
  assert(!matchQuickPromptToken('a%', '%'), '紧挨字母不弹');
  assert(!matchQuickPromptToken('中%', '%'), '紧挨中文不弹');
  const m = matchQuickPromptToken('%解', '%');
  assert(m && m.query === '解', '筛选词解析正确');
  const m2 = matchQuickPromptToken('前 %foo bar', '%');
  assert(m2 === null, '筛选词含空格后不匹配');
  // 筛选词到客户端触发符为止（它们会唤起客户端弹窗）
  const m3 = matchQuickPromptToken('%解@', '%');
  assert(m3 === null, '筛选词撞上 @ 后不再匹配');
  // 换触发符照样工作
  assert(matchQuickPromptToken(';', ';') && !matchQuickPromptToken('50;', ';'), '自定义触发符同样规则');
}
{
  assert(quickPromptTokenLength('') === 1 && quickPromptTokenLength('解') === 2, '替换区间长度 = 触发符 + 筛选词');
}

// ———— Esc 同词判定 ————

{
  const sig = '%\u0000解';
  const d1 = quickPromptDecision(true, sig, sig);
  assert(!d1.open && d1.dismissedSig === sig, 'Esc 后同词不重开且记忆保留');
  const d2 = quickPromptDecision(true, sig, '%\u0000写');
  assert(d2.open && d2.dismissedSig === '', '换词重开且记忆失效');
  const d3 = quickPromptDecision(false, '', sig);
  assert(!d3.open && d3.dismissedSig === '', '触发词删掉后记忆失效');
  const d4 = quickPromptDecision(true, sig, '');
  assert(d4.open, '没有 Esc 记忆时正常打开');
}

// ———— 过滤（前缀 > 子串 > 英文子序列，稳定排序）————

{
  const prompts = [
    { id: '1', name: '写测试' },
    { id: '2', name: '解释代码' },
    { id: '3', name: 'test review' },
    { id: '4', name: 'TR 打包' },
    { id: '5', name: 'retest this' },
  ];
  assert(filterQuickPrompts(prompts, '').length === 5, '空筛选词回全列表');
  const f1 = filterQuickPrompts(prompts, '解');
  assert(f1.length === 1 && f1[0].id === '2', '中文子串过滤');
  const f2 = filterQuickPrompts(prompts, 'test');
  assert(f2[0].id === '3', '前缀命中排最前');
  assert(f2.some((p) => p.id === '5'), '子序列命中也返回');
  const f2b = filterQuickPrompts(prompts, 'tr');
  assert(f2b.some((p) => p.id === '4'), '大小写不敏感（tr 命中 TR 打包）');
  const f3 = filterQuickPrompts(prompts, 'xw');
  assert(f3.length === 0, '无命中返回空');
}

// ———— 弹窗样式：fixed 定位不能丢（placePanel 按视口坐标摆位，丢了就画到 body 末尾）————

{
  const uiSrc = readFileSync(new URL('../src/inject/ui.js', import.meta.url), 'utf-8');
  const block = /\.zcodepro-qp-panel\s*\{[^}]*\}/.exec(uiSrc);
  assert(block && /position:\s*fixed/.test(block[0]), '弹窗样式带 position:fixed');
  assert(block && /z-index/.test(block[0]), '弹窗样式带 z-index');
}

// ———— helper 端点（起真服务打）————

const { startHelper } = await import('../src/host/helper.mjs');
const fakeHome = mkdtempSync(join(tmpdir(), 'zcodepro-quick-prompt-home-'));
const port = 47951;
const token = 'test-token';
const H = { 'Content-Type': 'application/json', 'X-ZCodePro-Token': token };
startHelper({
  port, token, dataRoot: join(fakeHome, '.zcode'), state: {},
  agentsFile: join(root, 'AG.md'), visionFile: join(root, 'v.json'),
  translateFile: join(root, 't.json'), quickPromptFile: cfgFile,
  listenTries: 5, zcodeConfigFile: join(root, 'zcode-config.json'),
});
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 50; i += 1) {
  try { await fetch(base + '/health', { headers: H }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
}
{
  const res = await fetch(base + '/quick-prompt', { headers: H });
  const doc = await res.json();
  assert(res.status === 200 && doc.ok && doc.config && 'trigger' in doc.config, 'GET /quick-prompt 返回配置');
}
{
  const res = await fetch(base + '/quick-prompt', {
    method: 'POST', headers: H,
    body: JSON.stringify({ config: { trigger: ';', prompts: [{ id: 'a', name: '解释', content: '解释这段代码' }] } }),
  });
  const doc = await res.json();
  assert(res.status === 200 && doc.ok && doc.config.trigger === ';' && doc.config.prompts.length === 1, 'POST /quick-prompt 写入并回读');
}
{
  const res = await fetch(base + '/quick-prompt', {
    method: 'POST', headers: H, body: JSON.stringify({ config: { trigger: 'x' } }),
  });
  const doc = await res.json();
  assert(res.status === 400 && doc.code === 'quick-prompt-invalid', '非法配置 400');
  const cur = readQuickPromptConfig(cfgFile);
  assert(cur.trigger === ';', '非法提交不落盘');
}

rmSync(root, { recursive: true, force: true });
rmSync(fakeHome, { recursive: true, force: true });
if (failed) { console.error('quick-prompt tests FAILED'); process.exit(1); }
console.log('all ok');
process.exit(0);
