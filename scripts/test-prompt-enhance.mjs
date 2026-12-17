// 提示词增强测试：helper 侧（配置归一、内置提示词、输出拆段、记号核对、消息拼装、
// 模型选择值解析 + 起真服务的端点测试）与注入层侧（编辑器内容的摊平、开头引用
// 拆分、卡片换记号、按改写结果重新拼编辑器内容）。
// 零依赖，node scripts/test-prompt-enhance.mjs（或 npm test）直接跑，全绿退出码 0。
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultConfig, mergePromptEnhanceConfig, promptEnhanceDefaultPrompt, parsePromptEnhanceOutput,
  promptEnhanceMarksOk, pickComposerModel, buildPromptEnhanceContent, enhancePromptWith, startHelper,
} from '../src/host/helper.mjs';
import {
  flattenComposerState, splitLeadingReference, markMentions, marksIntact, buildComposerState, partsText,
  promptSettingFromInput, createUndoHistory, sessionIdOfRow, draftRecordsFollow,
} from '../src/inject/features/prompt-enhance.js';
import { enErrors } from '../src/inject/locales/en.js';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
// 这批错误码在调用处是按参数传的，scripts/test-err-codes.mjs 的字面量扫描看不到，这里自己查
for (const c of ['prompt-enhance-invalid', 'prompt-enhance-too-long', 'prompt-enhance-timeout', 'prompt-enhance-thinking', 'prompt-enhance-empty']) {
  assert(typeof enErrors[c] === 'string' && enErrors[c].trim() !== '', `错误码 ${c} 有英文文案`);
}

// ———— helper 侧：配置与内置提示词 ————
{
  const d = defaultConfig().promptEnhance;
  assert(d.button === true && d.provider === 'session' && d.model === '' && d.thinking === 'off' && d.prompt === '',
    '默认配置：显示按钮、跟随当前会话、模型留空、思考关、提示词留空');
  const m = mergePromptEnhanceConfig({ button: false, provider: ' p1 ', model: 'm1', thinking: 'high', prompt: 'x'.repeat(20100), junk: 1 });
  assert(m.button === false && m.provider === 'p1' && m.model === 'm1' && m.thinking === 'high' && m.prompt.length === 20000 && !('junk' in m),
    '配置归一：去首尾空白、提示词截到 20000 字、未知字段丢弃');
  assert(mergePromptEnhanceConfig({ thinking: '乱写' }).thinking === 'off', '不合法的思考档位回到 off');
  assert(mergePromptEnhanceConfig(null).button === true, '没有存过时按钮默认显示');
}
{
  const zh = promptEnhanceDefaultPrompt('zh-CN');
  const en = promptEnhanceDefaultPrompt('en-US');
  assert(zh.includes('改写时守住四条') && zh.includes('改写后的问题里只写给模型看的内容'), '中文内置提示词带新加的那一句，标题随之改成四条');
  assert(/^- 高度/m.test(zh) && zh.includes('2. 改写后的问题：') && zh.includes('什么时候不改'), '中文内置提示词的段落齐全');
  assert(promptEnhanceDefaultPrompt('ja-JP') === en && promptEnhanceDefaultPrompt('') === en && en.includes('Rewritten question'),
    '非中文界面语言都用英文内置提示词');
  assert((zh.match(/^- /gm) || []).length === (en.match(/^- /gm) || []).length, '中英文提示词的列表条数一致');
}

// ———— helper 侧：拆段 ————
const numbered = [
  '1. 分析：高度上要的是会上能定的决定。',
  '深度上要先核对数据。',
  '',
  '2. 改写后的问题：',
  '我附上【这张表】，请先核对数据。',
  '',
  '三、最后才做幻灯片。',
  '',
  '3. 说明：这次主要加强了深度，因为要先量后改。',
].join('\n');
{
  const r = parsePromptEnhanceOutput(numbered, '原提问');
  assert(!r.skipped && r.rewritten === '我附上【这张表】，请先核对数据。\n\n三、最后才做幻灯片。' && r.note === '这次主要加强了深度，因为要先量后改。',
    '带序号的三段：改写后的问题与说明各自取出');
}
{
  const r = parsePromptEnhanceOutput('**改写后的问题**：内容在同一行\n\n**说明**：一句说明', '原提问');
  assert(r.rewritten === '内容在同一行' && r.note === '一句说明', '加粗标题、内容写在标题同一行也能拆');
  const dash = parsePromptEnhanceOutput('- **改写后的问题**：破折号列表\n- **说明**：列表写法', '原提问');
  assert(dash.rewritten === '破折号列表' && dash.note === '列表写法', '破折号列表加粗的标题也能拆');
}
{
  const r = parsePromptEnhanceOutput('### Rewritten question\n\nHere is the question.\n\n### Notes\n\nDepth.', 'orig');
  assert(r.rewritten === 'Here is the question.' && r.note === 'Depth.', '英文标题（井号写法）也能拆');
}
{
  const r = parsePromptEnhanceOutput('2. 改写后的问题：\n```\n第一行。\n说明：正文里碰巧以说明开头的行。\n```\n\n3. 说明：真正的说明。', '原提问');
  assert(r.rewritten === '第一行。\n说明：正文里碰巧以说明开头的行。' && r.note === '真正的说明。',
    '代码围栏去掉；正文里没有序号的“说明：”不当作标题');
}
{
  const r = parsePromptEnhanceOutput('改写后的问题：\n只有标题没有序号。\n\n说明：\n也没有序号。', '原提问');
  assert(r.rewritten === '只有标题没有序号。' && r.note === '也没有序号。', '全都没有序号时按出现顺序拆');
}
{
  const r = parsePromptEnhanceOutput('<think>思考</think>法国的首都是哪里\n\n这只是查一个事实，不需要加强。', '法国的首都是哪里');
  assert(r.skipped === true && r.rewritten === '' && r.reason === '这只是查一个事实，不需要加强。', '原样返回并带原因：判定为不需要增强');
}
{
  const r = parsePromptEnhanceOutput('模型自己定的格式，整段都是结果', '原提问');
  assert(r.skipped === false && r.rewritten === '模型自己定的格式，整段都是结果' && r.note === '', '没有标题也不含原文（自定义提示词）：整段当作改写结果');
}
{
  // 没有标题的改写结果里常带着原提问的字样、或碰巧有“unchanged/保持原样”这些词，
  // 不能当成不需要增强
  const en = parsePromptEnhanceOutput('Rewrite the parser so it retries on failure while keeping its public API unchanged.', 'add retries');
  assert(en.skipped === false && en.rewritten.includes('public API unchanged'), '短英文改写结果里带 unchanged：不当作不需要增强');
  const zh = parsePromptEnhanceOutput('帮我把登录页做得更具体：帮我写个登录页面，要求支持邮箱验证码登录、记住登录状态，并在连续输错五次后锁定十分钟。', '帮我写个登录页面');
  assert(zh.skipped === false && zh.rewritten.includes('邮箱验证码登录'), '没有标题但包含原提问字样的改写结果：不当作不需要增强');
  const keep = parsePromptEnhanceOutput('把配置导出改成 JSON，其他字段保持原样。', '导出配置');
  assert(keep.skipped === false && keep.rewritten.includes('保持原样'), '改写结果里要求“保持原样”：不当作不需要增强');
  const keepOnly = parsePromptEnhanceOutput('这是一个事实查询，保持原样即可。', '法国的首都是哪里');
  assert(keepOnly.skipped === true && keepOnly.reason === '这是一个事实查询，保持原样即可。', '只说了“保持原样即可”：按不需要增强处理');
}
// 下面几段照真实模型的输出写（2026-12-17，glm-5.4）：它并不按提示词里的序号输出
{
  const r = parsePromptEnhanceOutput([
    '## 1. 分析', '', '**高度：** 往上看一层。', '', '## 2. 改写后的问题', '',
    '> 我的网页完全加载约需 10 秒，我要把它降到 5 秒以内。', '>', '> 一、先测量，后优化。基于 HAR 文件把 10 秒拆开。', '',
    '## 3. 说明', '', '**主要加强的是深度。** 先测量再动手。', '', '**高度怎么加进去：** 可以再要求量化。',
  ].join('\n'), '帮我把网页加载时间从 10 秒降到 5 秒');
  assert(r.skipped === false && r.rewritten === '我的网页完全加载约需 10 秒，我要把它降到 5 秒以内。\n\n一、先测量，后优化。基于 HAR 文件把 10 秒拆开。',
    '井号加序号的标题：只取出改写后的问题，引用块的大于号去掉');
  assert(r.note === '主要加强的是深度。 先测量再动手。 高度怎么加进去： 可以再要求量化。', '说明段取到结尾，加粗符去掉');
}
{
  const r = parsePromptEnhanceOutput('**改写后的问题（原样返回）：**\n\n法国的首都是哪里\n\n**说明：**\n\n这是一个纯事实查询，答案唯一且确定，直接问即可。', '法国的首都是哪里');
  assert(r.skipped === true && r.rewritten === '' && r.reason === '这是一个纯事实查询，答案唯一且确定，直接问即可。', '加粗标题写着“原样返回”、说明另起一行：不需要增强，原因取说明段');
}
{
  const r = parsePromptEnhanceOutput('法国的首都是哪里？\n\n这是一个简单的事实查询，答案唯一，改写不会让结果更好。', '法国的首都是哪里');
  assert(r.skipped === true && r.reason === '这是一个简单的事实查询，答案唯一，改写不会让结果更好。', '没有标题、第一行只是复述原提问：原因从后面算起');
}
{
  const r = parsePromptEnhanceOutput('**“What is the capital of France”** — returned unchanged.\n\nThis question asks only for a single, verifiable fact, so a rewrite would add effort without adding value.', 'What is the capital of France');
  assert(r.skipped === true && r.reason === 'This question asks only for a single, verifiable fact, so a rewrite would add effort without adding value.', '英文：去掉复述原提问的那一行，引号和星号不进原因');
}
{
  const r = parsePromptEnhanceOutput("This question asks for a single fact, so it does not need strengthening — a simple factual answer (Paris) is all that's wanted, and adding ambition would only clutter it.", 'What is the capital of France');
  assert(r.skipped === true && r.rewritten === '' && r.reason.startsWith('This question asks for a single fact'), '英文：只写了原因、没带原提问（真实输出），按不需要增强处理');
  const zh = parsePromptEnhanceOutput('这个提问已经很具体，不需要增强，直接发送即可。', '一个很具体的提问');
  assert(zh.skipped === true && zh.reason === '这个提问已经很具体，不需要增强，直接发送即可。', '中文：同样只写了原因');
  const long = parsePromptEnhanceOutput('长正文。'.repeat(100) + ' 其中一种情况不需要加强校验。', '原提问');
  assert(long.skipped === false && long.rewritten.includes('其中一种情况不需要加强校验'), '长正文里碰巧有“不需要加强”这几个字，不按不需要增强处理');
}
{
  const r = parsePromptEnhanceOutput('2. 改写后的问题：\n法国的首都是哪里\n\n3. 说明：这个问题很具体，不需要加强。', '法国的首都是哪里');
  assert(r.skipped === true && r.rewritten === '' && r.reason === '这个问题很具体，不需要加强。', '改写后的问题和原提问一字不差：按不需要增强处理');
}
{
  const r = parsePromptEnhanceOutput('> 第一段。\n> 第二行。\n\n**说明** 顺带一提。', '原提问');
  assert(r.skipped === false && r.rewritten === '第一段。\n第二行。' && r.note === '顺带一提。', '整段在引用块里：大于号去掉、段内换行保留，末尾的说明单独取出');
  const deco = parsePromptEnhanceOutput('改写后的问题：\n**\n正文。\n\n___\n说明：一句话。', '原提问');
  assert(deco.rewritten === '正文。' && deco.note === '一句话。', '只剩星号、分隔线的行不算内容');
}

// ———— helper 侧：记号核对、模型选择值、消息拼装 ————
{
  const mk = ['⟦', '⟧'];
  assert(promptEnhanceMarksOk('前 ⟦2⟧ 中 ⟦1⟧ 后', 2, mk) === true, '两个记号各出现一次（顺序不限）算对');
  assert(promptEnhanceMarksOk('前 ⟦1⟧ 中 ⟦1⟧', 2, mk) === false, '记号重复算错');
  assert(promptEnhanceMarksOk('只有 ⟦1⟧', 2, mk) === false, '记号少了算错');
  assert(promptEnhanceMarksOk('没有记号', 0, mk) === true && promptEnhanceMarksOk('多出 ⟦1⟧', 0, mk) === false, '没有引用时多出记号算错');
  assert(pickComposerModel('custom:p1:glm-5.4').providerId === 'p1' && pickComposerModel('custom:p1:glm-5.4').model === 'glm-5.4', 'custom:<供应商>:<模型> 解析出供应商与模型');
  assert(pickComposerModel('custom:a%2Fb:m').providerId === 'a/b', '供应商编号按 URL 编码解码');
  assert(pickComposerModel('account:bigmodel:glm-5.4') === null && pickComposerModel('custom:onlyprovider') === null && pickComposerModel('') === null,
    '别的形态与不完整的值解析不出');
}
{
  const note = buildPromptEnhanceContent('提示词', '看 ⟦1⟧', { mark: ['⟦', '⟧'], mentions: ['[@a.ts](/x/a.ts)'], locale: 'zh-CN' });
  const parts = note.split('\n\n');
  assert(parts.length === 3 && parts[0] === '提示词' && parts[2] === '看 ⟦1⟧' && parts[1].includes('⟦1⟧ = [@a.ts](/x/a.ts)') && parts[1].includes('原样保留每一个记号'),
    '有引用时消息 = 提示词 + 记号说明 + 草稿，空行隔开');
  const en = buildPromptEnhanceContent('P', 'see ⟦1⟧', { mark: ['⟦', '⟧'], mentions: ['[@a.ts](/x/a.ts)'], locale: 'en-US' });
  assert(en.split('\n\n')[1].includes('keep every marker exactly as written'), '非中文界面时记号说明用英文');
  assert(buildPromptEnhanceContent('提示词', '没有引用的草稿', { mentions: [], locale: 'zh-CN' }) === '提示词\n\n没有引用的草稿', '没有引用时不加记号说明');
}

// ———— 注入层侧：编辑器内容的读写 ————
const text = (t) => ({ detail: 0, format: 0, mode: 'normal', style: '', text: t, type: 'text', version: 1 });
const brk = () => ({ type: 'linebreak', version: 1 });
const mention = (category, value, markdown) => ({ detail: 0, format: 0, mode: 'token', style: '', text: value, type: 'prompt-mention', version: 1, mentionId: `x:${value}`, category, value, markdown, description: '', data: {} });
const para = (children) => ({ children, direction: null, format: '', indent: 0, type: 'paragraph', version: 1, textFormat: 0, textStyle: '' });
const state = (children) => ({ root: { children, direction: null, format: '', indent: 0, type: 'root', version: 1 } });
const MK = ['⟦', '⟧'];
{
  const f = flattenComposerState(state([para([mention('commands', 'grill', '/grill-with-docs'), text(' 加个按钮')]), para([text('第二段')])]));
  assert(f.length === 4 && f[0].kind === 'mention' && f[1].text === ' 加个按钮' && f[2].kind === 'parabreak' && f[3].text === '第二段', '摊平：卡片、文字、段落间空行');
  assert(flattenComposerState(state([para([text('a'), brk(), text('b')])]))[1].text === '\n', '段内换行摊平成换行符');
  assert(flattenComposerState(state([para([{ type: 'link', children: [] }])])) === null, '遇到不认识的节点返回 null');
  assert(flattenComposerState(null) === null && flattenComposerState({}) === null, '没有内容返回 null');
}
{
  const s = (parts) => splitLeadingReference(parts);
  const cmd = { kind: 'mention', node: { category: 'commands' } };
  const skill = { kind: 'mention', node: { category: 'skills' } };
  const file = { kind: 'mention', node: { category: 'files' } };
  const led = s([cmd, { kind: 'text', text: ' 参数' }]);
  assert(led.head[0] === cmd && led.rest.length === 1, '开头的命令卡片是开头引用');
  const afterCard = s([cmd, { kind: 'text', text: ' 参数' }]);
  assert(afterCard.head.length === 2 && afterCard.head[1].text === ' ' && afterCard.rest[0].text === '参数', '卡片后面的空格跟着卡片留在开头，不送去改写');
  assert(s([skill, { kind: 'text', text: ' ' }]).rest.length === 0, '卡片后面只有一个空格时正文为空');
  assert(s([skill]).head.length === 1, '开头的技能卡片是开头引用');
  assert(s([file, { kind: 'text', text: ' 看这个文件' }]).head.length === 0, '开头的文件卡片不算开头引用，留在正文里');
  let r = s([{ kind: 'text', text: '/grill-with-docs 加个按钮，图标参考自动重命名' }]);
  assert(r.head[0].text === '/grill-with-docs ' && r.rest[0].text === '加个按钮，图标参考自动重命名', '手打的 / 开头第一个词是开头引用，空格跟着它');
  r = s([{ kind: 'text', text: '$baoyu-translate  翻译这段' }]);
  assert(r.head[0].text === '$baoyu-translate  ' && r.rest[0].text === '翻译这段', '手打的 $ 开头第一个词是开头引用，空格原样保留');
  assert(s([{ kind: 'text', text: '/clear' }]).rest.length === 0, '只有命令没有正文时正文为空');
  assert(s([{ kind: 'text', text: 'hello /foo' }]).head.length === 0 && s([]).head.length === 0, '不在开头的不算；空的没有开头引用');
}
{
  const a = mention('files', 'a.ts', '[@a.ts](/x/a.ts)');
  const b = mention('skills', 'tr', '[$tr](/skills/tr.md)');
  const r = markMentions([{ kind: 'text', text: '看 ' }, { kind: 'mention', node: a }, { kind: 'text', text: ' 和 ' }, { kind: 'mention', node: b }, { kind: 'parabreak' }, { kind: 'text', text: 'x' }], MK);
  assert(r.text === '看 ⟦1⟧ 和 ⟦2⟧\n\nx' && r.mentions.length === 2 && r.mentions[1] === b, '卡片按出现顺序换成记号，对照表同序');
}
{
  const cases = ['看 ⟦1⟧ 和 ⟦2⟧', '⟦2⟧ 在前 ⟦1⟧', '只有 ⟦1⟧', '⟦1⟧ ⟦1⟧', '⟦3⟧', '没有记号', '⟦1⟧⟧ 多了半个', '改写结果里带 ⟦0⟧'];
  for (const text of cases) {
    for (const n of [0, 1, 2]) {
      assert(marksIntact(text, n, MK) === promptEnhanceMarksOk(text, n, MK), `记号核对与 helper 一致：${text}，应有 ${n} 个`);
    }
  }
  assert(marksIntact('看 ⟦1⟧ 和 ⟦2⟧', 2, MK) && marksIntact('没有卡片的正文', 0, MK), '记号一个不多一个不少才算完好');
  assert(!marksIntact('卡片不见了', 1, MK) && !marksIntact('⟦1⟧ ⟦1⟧', 2, MK), '记号少了或重号都不算完好');
}
{
  // 设置页输入框里的文字存成什么：留空、和内置相同都存成空串（继续用内置的），改过的原样保存
  const DEF = '内置提示词全文';
  assert(promptSettingFromInput('', DEF) === '' && promptSettingFromInput('  \n ', DEF) === '', '输入框留空或只有空白：存成空串，继续用内置的');
  assert(promptSettingFromInput(DEF, DEF) === '' && promptSettingFromInput(`  ${DEF}\n`, DEF) === '', '和内置提示词相同（首尾空白不算差别）：也存成空串');
  assert(promptSettingFromInput(`${DEF}\n加一句`, DEF) === `${DEF}\n加一句`, '改过的按输入的原样保存');
  assert(promptSettingFromInput('自己写的', '') === '自己写的', '拿不到内置提示词全文时，有文字就原样保存');
}
{
  // 可撤销的增强按会话各记一个栈：撤销一次退一步，后进先出，超过上限丢最早的；
  // 各会话互不相干，挪动只动指定会话的那几步
  const hist = createUndoHistory(3);
  assert(hist.pop('会话一') === null && hist.count('会话一') === 0, '没做过增强：没有可撤销的');
  hist.push('会话一', '一'); hist.push('会话一', '二'); hist.push('会话一', '三'); hist.push('会话一', '四');
  assert(hist.count('会话一') === 3, '最多留上限那么多步');
  assert(hist.pop('会话一') === '四' && hist.pop('会话一') === '三' && hist.pop('会话一') === '二' && hist.pop('会话一') === null, '撤销一次退一步，后进先出，超出的丢最早的');
  hist.push('会话一', 5);
  assert(hist.count('会话一') === 1 && hist.count('会话二') === 0, '记下的内容按文字保存；别的会话看不到这一步');
  hist.push('会话二', '乙');
  hist.move('会话一', '会话三');
  assert(hist.count('会话一') === 0 && hist.count('会话二') === 1 && hist.count('会话三') === 1 && hist.pop('会话三') === '5', '挪动只动指定会话的那几步');
  hist.move('不存在', '会话二');
  assert(hist.count('会话二') === 1, '没有记录的会话挪过去不报错，也不多出东西');
}
{
  // 侧边栏会话行的键里取会话编号；新会话里的记录跟不跟到它变成的那个会话
  assert(sessionIdOfRow('项目甲:sess_abc') === 'sess_abc' && sessionIdOfRow('项目甲:session_def') === 'session_def', '会话行的键里能取出会话编号');
  assert(sessionIdOfRow('项目甲:task_abc') === '' && sessionIdOfRow('') === '', '不是会话形态的键取不出编号');
  assert(draftRecordsFollow('sess_new', ['sess_1', 'sess_2']) === true, '增强时侧边栏里还没有这个会话：它是新会话变成的，记录跟过去');
  assert(draftRecordsFollow('sess_2', ['sess_1', 'sess_2']) === false, '增强时侧边栏里已经有这个会话：是用户点开了别的会话，记录不跟');
}
{
  // 英文默认提示词是翻译来的，不能留下中文的全角括号（2026-12-17 用户指出过一处）
  assert(!/[【】]/.test(promptEnhanceDefaultPrompt('en-US')), '英文默认提示词里没有中文的全角括号');
  assert(/[【】]/.test(promptEnhanceDefaultPrompt('zh-CN')), '中文默认提示词照旧用全角括号');
}
{
  const a = mention('files', 'a.ts', '[@a.ts](/x/a.ts)');
  const b = mention('skills', 'tr', '[$tr](/skills/tr.md)');
  const orig = state([para([mention('commands', 'grill', '/grill'), text(' 原参数')]), para([text('第二段')])]);
  const head = [{ kind: 'text', text: '/cmd ' }];
  const next = buildComposerState(orig, head, '第一段 ⟦2⟧ 继续\n换行\n\n第二段 ⟦1⟧', [a, b], MK);
  const ps = next.root.children;
  const kinds = (p) => p.children.map((c) => c.type === 'text' ? c.text : c.type === 'prompt-mention' ? `@${c.value}` : c.type).join('|');
  assert(ps.length === 2 && next.root.type === 'root', '重新拼：空行分成两段，根节点保留');
  assert(kinds(ps[0]) === '/cmd |第一段 |@tr| 继续|linebreak|换行', '第一段：开头引用在最前，记号换回卡片，换行是换行节点');
  assert(kinds(ps[1]) === '第二段 |@a.ts', '第二段：记号按编号换回对应卡片');
  assert(ps[1].textFormat === 0 && ps[1].version === 1 && ps[1].type === 'paragraph', '段落节点沿用原文段落的字段');
  assert(ps[0].children[2] !== b && ps[0].children[2].markdown === '[$tr](/skills/tr.md)', '卡片节点是拷贝，字段原样');
  assert(partsText(flattenComposerState(next)) === '/cmd 第一段 [$tr](/skills/tr.md) 继续\n换行\n\n第二段 [@a.ts](/x/a.ts)', '重新拼的内容再摊平，文字与卡片位置都对得上');
  const empty = buildComposerState(orig, [], '', [], MK);
  assert(empty.root.children.length === 1 && empty.root.children[0].children.length === 0, '改写结果为空时留一个空段落');
  const noHead = buildComposerState(state([]), [], '只有一段', [], MK);
  assert(noHead.root.children.length === 1 && noHead.root.children[0].textFormat === 0, '原文没有段落时用默认的段落字段');
}

// ———— 端点：起真服务，假上游当模型 ————
const root = mkdtempSync(join(tmpdir(), 'zcodepro-pe-test-'));
const fakeHome = join(root, 'fake-home');
mkdirSync(join(fakeHome, '.zcode', 'v2'), { recursive: true });
process.env.HOME = fakeHome; // os.homedir() 在 POSIX 上跟着走，供应商表从 fakeHome/.zcode/v2 读
process.env.USERPROFILE = process.env.HOME; // os.homedir() 在 Windows 上走 USERPROFILE，测试沙箱要一并指过去

let nextOut = '';          // 假上游下一次返回的模型输出
let rejectThinkingOff = false;   // 置真时假上游不认“显式关闭思考”的参数，回 400
const upstreamHits = [];   // 假上游收到的请求
const upstream = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let doc = {};
    try { doc = body ? JSON.parse(body) : {}; } catch { doc = {}; }
    upstreamHits.push({ url: req.url, doc });
    if (rejectThinkingOff && doc.thinking && doc.thinking.type === 'disabled') {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('不认 thinking 参数');
      return;
    }
    if (req.url.includes('/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: nextOut } }] }));
      return;
    }
    if (req.url.includes('/v1/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: nextOut }], stop_reason: 'end_turn' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upPort = upstream.address().port;

writeFileSync(join(fakeHome, '.zcode', 'v2', 'config.json'), JSON.stringify({
  provider: {
    p1: { name: '测试供应商', options: { baseURL: `http://127.0.0.1:${upPort}/v1`, apiKey: 'k' }, models: { m1: {} } },
    // 地址里带 anthropic 的按 anthropic 协议调用
    pa: { name: '测试供应商（anthropic 协议）', options: { baseURL: `http://127.0.0.1:${upPort}/anthropic`, apiKey: 'k' }, models: { m2: {} } },
  },
}));
writeFileSync(join(fakeHome, '.zcode', 'v2', 'provider_config.json'), JSON.stringify({ config: {
  providerOrder: ['p1', 'pa'],
  providerConfigRules: { providerRules: [] },
} }));

{
  const port = 47929;
  const token = 'pe-token';
  startHelper({ port, token, dataRoot: join(fakeHome, '.zcode'), state: {}, agentsFile: join(root, 'AG.md'), visionFile: join(root, 'v.json'), translateFile: join(root, 't.json'), listenTries: 5, zcodeConfigFile: join(root, 'zcode-config.json') });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'X-ZCodePro-Token': token, 'Content-Type': 'application/json' };
  for (let i = 0; i < 40; i++) {
    try { await fetch(base + '/health', { headers: H }); break; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const j = async (path, opts = {}) => (await fetch(base + path, { ...opts, headers: H })).json();

  const zh = await j('/prompt-enhance?locale=zh-CN');
  assert(zh.ok && zh.promptEnhance.button === true && zh.promptEnhance.provider === 'session' && zh.defaultPrompt.includes('守住四条'),
    'GET /prompt-enhance：配置与中文界面的内置提示词');
  const en = await j('/prompt-enhance?locale=en-US');
  assert(en.ok && en.defaultPrompt.includes('Rewritten question') && en.defaultPrompt !== zh.defaultPrompt, '英文界面拿到英文内置提示词');

  const saved = await j('/prompt-enhance', { method: 'POST', body: JSON.stringify({ promptEnhance: { button: false, provider: 'p1', model: 'm1', thinking: 'high', prompt: '自定义提示词' } }) });
  assert(saved.ok && saved.promptEnhance.button === false && saved.promptEnhance.provider === 'p1' && saved.promptEnhance.thinking === 'high', 'POST /prompt-enhance 保存配置');
  assert((await j('/prompt-enhance')).promptEnhance.prompt === '自定义提示词', '保存后再读到的提示词是存下去的');
  assert((await j('/prompt-enhance', { method: 'POST', body: JSON.stringify({ nope: 1 }) })).ok === false, '请求体不对返回 400');

  const setCfg = (patch) => j('/prompt-enhance', { method: 'POST', body: JSON.stringify({ promptEnhance: patch }) });
  const run = (body) => j('/prompt-enhance/run', { method: 'POST', body: JSON.stringify(body) });

  assert((await run({ text: '   ' })).code === 'prompt-enhance-invalid', '空草稿 400');
  assert((await run({ text: 'x'.repeat(60001) })).code === 'prompt-enhance-too-long', '超过 6 万字 400');

  // 正常：提示词留空（内置中文）、引用一个记号
  await setCfg({ prompt: '', provider: 'session', model: '', thinking: 'off', button: true });
  nextOut = numbered.replace('我附上【这张表】，请先核对数据。', '我附上 ⟦1⟧，请先核对数据。');
  upstreamHits.length = 0;
  const okRes = await run({ text: '帮我做 ⟦1⟧', mentions: ['[@表](/x/表.xlsx)'], mark: 0, locale: 'zh-CN', modelValue: 'custom:p1:m1' });
  assert(okRes.ok && okRes.skipped === false && okRes.marksOk === true && okRes.rewritten.includes('⟦1⟧') && okRes.note === '这次主要加强了深度，因为要先量后改。',
    '执行增强：改写结果、说明、记号核对都返回');
  const hit = upstreamHits[upstreamHits.length - 1];
  const content = hit.doc.messages?.[0]?.content || '';
  assert(hit.doc.messages.length === 1 && hit.doc.messages[0].role === 'user' && !('system' in hit.doc) && hit.doc.model === 'm1' && hit.doc.max_tokens === 8192,
    '请求是一条不带 system 的用户消息；跟随会话时用输入框模型选择器的值；输出上限 8192');
  assert(content.indexOf('改写时守住四条') >= 0 && content.indexOf('记号对照') > content.indexOf('改写时守住四条') && content.trim().endsWith('帮我做 ⟦1⟧'),
    '消息顺序：内置提示词、记号说明、草稿');
  assert(!('thinking' in hit.doc) && !('reasoning_effort' in hit.doc), '思考关：请求里不带思考参数');

  // 模型判定不需要增强
  nextOut = '法国的首都是哪里\n\n这只是查一个事实，不需要加强。';
  const skip = await run({ text: '法国的首都是哪里', locale: 'zh-CN', modelValue: 'custom:p1:m1' });
  assert(skip.ok && skip.skipped === true && skip.reason === '这只是查一个事实，不需要加强。', '端点返回“不需要增强”与原因');

  // 记号没保住
  nextOut = numbered.replace('我附上【这张表】，请先核对数据。', '我附上数据，请先核对。');
  const lost = await run({ text: '帮我做 ⟦1⟧', mentions: ['[@表](/x/表.xlsx)'], mark: 0, locale: 'zh-CN', modelValue: 'custom:p1:m1' });
  assert(lost.ok && lost.marksOk === false && lost.rewritten === '我附上数据，请先核对。\n\n三、最后才做幻灯片。', '改写结果弄丢了记号：marksOk 为假');

  // 直接调用函数时，记号传下标（接口里传的就是下标）也认
  nextOut = numbered.replace('我附上【这张表】，请先核对数据。', '我附上 ⟦1⟧，请先核对数据。');
  const direct = await enhancePromptWith({ provider: 'p1', model: 'm1', thinking: 'off', prompt: '' }, '帮我做 ⟦1⟧', { mentions: ['[@表](/x/表.xlsx)'], mark: 0, locale: 'zh-CN', dataRoot: join(fakeHome, '.zcode') });
  assert(direct.marksOk === true && direct.rewritten.includes('⟦1⟧'), '直接调用：记号传下标也能核对');

  // 思考关 + anthropic 协议：显式发关闭（不分地址）；思考开时按档位下发；
  // 网关不认这个参数（回 400）时去掉再请求一次
  await setCfg({ prompt: 'Rewrite it.', provider: 'pa', model: 'm2', thinking: 'off' });
  nextOut = '改写结果。';
  upstreamHits.length = 0;
  const offRes = await run({ text: 'fix this' });
  const offDoc = upstreamHits[upstreamHits.length - 1].doc;
  assert(offRes.ok && offDoc.thinking?.type === 'disabled', '思考关（anthropic 协议、非智谱地址）：请求里显式关闭思考');
  await setCfg({ thinking: 'high' });
  upstreamHits.length = 0;
  const onRes = await run({ text: 'fix this' });
  const onDoc = upstreamHits[upstreamHits.length - 1].doc;
  assert(onRes.ok && onDoc.thinking?.type === 'enabled' && onDoc.thinking.budget_tokens === 12288, '思考开：按档位下发预算，不带关闭');
  await setCfg({ thinking: 'off' });
  rejectThinkingOff = true;
  upstreamHits.length = 0;
  const retryRes = await run({ text: 'fix this' });
  rejectThinkingOff = false;
  assert(retryRes.ok && retryRes.rewritten === '改写结果。' && upstreamHits.length === 2
    && upstreamHits[0].doc.thinking?.type === 'disabled' && upstreamHits[1].doc.thinking === undefined, '网关不认 thinking 参数：去掉它再请求一次');

  // 自定义提示词、英文界面、anthropic 协议：选具体供应商
  await setCfg({ prompt: 'Rewrite it.', provider: 'p1', model: 'm1', thinking: 'off' });
  nextOut = 'Here is the rewritten question.';
  upstreamHits.length = 0;
  const custom = await run({ text: 'fix this', mentions: ['[@a.ts](/a.ts)'], mark: 0, locale: 'en-US' });
  const customHit = upstreamHits[upstreamHits.length - 1];
  assert(custom.ok && custom.rewritten === 'Here is the rewritten question.' && custom.note === '', '自定义提示词没有标题时整段当作改写结果');
  assert(customHit.doc.messages[0].content.startsWith('Rewrite it.\n\n') && customHit.doc.messages[0].content.includes('keep every marker exactly as written'), '自定义提示词在前，英文界面的记号说明在后');

  // 模型没有返回文字
  nextOut = '';
  const emptyOut = await run({ text: 'x', locale: 'zh-CN' });
  assert(emptyOut.ok === false && emptyOut.code === 'prompt-enhance-empty', '模型没有返回文字时报 prompt-enhance-empty');

  // 跟随会话但解析不出供应商、会话索引也没有记录：报可读的错误
  await setCfg({ provider: 'session', model: '' });
  const noSess = await run({ text: 'x', locale: 'zh-CN' });
  assert(noSess.ok === false && /会话/.test(noSess.error || ''), '跟随会话却找不到会话与供应商时报可读错误');

  const unauth = await fetch(base + '/prompt-enhance', { headers: { 'Content-Type': 'application/json' } });
  assert(unauth.status === 401, '缺 token 401');
}

rmSync(root, { recursive: true, force: true });
upstream.close();
console.log(failed ? 'FAILED' : 'all ok');
process.exit(failed);
