// ZCode 回合停止钩子（hooks/stop-hook.mjs）的测试：在假数据根里跑真实的钩子进程（喂 stdin、看 stdout）。
// 覆盖：
//   空回复才续写；正常完成、自动继续已关闭、宿主不在运行时不续写；
//   回复以表格结尾不算截断（2026-12-11 实测误判过一次）；输入不是 JSON 时不续写、退出码仍是 0；
//   诊断日志不存回复正文，超过 1MB 裁掉前半；判定记录另写一个文件，攒多了由钩子自己裁；
//   没填继续提示词时按 ZCode 的界面语言取那一句（和设置页显示的默认值是同一份表）。
//
// 隔离方式：子进程的环境变量 ZCODE_DATA_BASE_DIR 指向 /var/tmp 下的临时目录——钩子按
// “ZCODE_DATA_BASE_DIR，没设用主目录，再拼 .zcode”找文件，不会碰真实 ~/.zcode。
//
// 用法：node scripts/test-stop-hook.mjs
// 退出码 0 = 全过。

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'stop-hook.mjs');
const ROOT = '/var/tmp/zcp-stop-hook';
const DATA_ROOT = join(ROOT, 'home', '.zcode');

let failed = 0;
let passed = 0;
const assert = (cond, msg) => {
  if (cond) { passed++; console.log('ok: ' + msg); } else { failed++; console.error('FAIL: ' + msg); }
};

const env = () => ({ ...process.env, ZCODE_DATA_BASE_DIR: join(ROOT, 'home') });

// 跑一次钩子。pid 传 null 表示不写进程号文件；extraFiles 的键可以是带子目录的相对路径；
// lang 指定系统语言（没填继续提示词时，默认那一句按语言选）
function run({ stdin, config = { enabled: true }, pid = process.pid, extraFiles = {}, lang } = {}) {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(DATA_ROOT, { recursive: true });
  if (config !== null) writeFileSync(join(DATA_ROOT, 'auto-continue.json'), JSON.stringify(config));
  if (pid !== null) writeFileSync(join(DATA_ROOT, 'zcodepro.pid'), String(pid) + '\n');
  for (const [name, content] of Object.entries(extraFiles)) {
    const file = join(DATA_ROOT, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const e = env();
  if (lang !== undefined) { e.LANG = lang; e.LC_ALL = lang; e.LC_MESSAGES = lang; }
  const r = spawnSync(process.execPath, [HOOK], { input: stdin, env: e, encoding: 'utf8', timeout: 20000 });
  return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status };
}

const stopInput = (fields = {}) => JSON.stringify({ hookEventName: 'Stop', sessionId: 'sess_hooktest-1', turnId: 'turn-1', responseText: '', responsePreview: '', toolCallCount: 0, ...fields });
const readLog = () => (existsSync(join(DATA_ROOT, 'stop-hook.log')) ? readFileSync(join(DATA_ROOT, 'stop-hook.log'), 'utf8') : '');
const readDecisions = () => (existsSync(join(DATA_ROOT, 'auto-continue-hook.log'))
  ? readFileSync(join(DATA_ROOT, 'auto-continue-hook.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

// 1. 空回复：续写（系统语言指定成中文，默认那一句才是“继续”，不看跑测试的机器是什么语言）
let r = run({ stdin: stopInput(), lang: 'zh_CN.UTF-8' });
assert(r.status === 0, '空回复：钩子正常退出（退出码 ' + r.status + '）');
assert(JSON.parse(r.stdout || 'null') && JSON.parse(r.stdout).continue === true && JSON.parse(r.stdout).additionalContext === '继续',
  '空回复：输出 continue=true 和默认的继续文本（实际 ' + JSON.stringify(r.stdout) + '）');
let d = readDecisions();
assert(d.length === 1 && d[0].kind === 'hook' && d[0].sessionId === 'sess_hooktest-1', '空回复：判定记录追加一行，带会话号');
assert(readLog().includes('结论=空回复，继续'), '诊断日志写明“空回复，继续”');
// 2026-12-16：记“收到什么”的那一行带会话号——宿主靠它判断这条钩子有没有跟着每个会话的回合结束运行
assert(/ stdin 长度=.* 会话=sess_hooktest-1$/m.test(readLog()), '诊断日志里“收到什么”的那一行带会话号');

// 2. 只给了预览、正文为空：同样算空回复
r = run({ stdin: stopInput({ responsePreview: '  \n' }) });
assert(JSON.parse(r.stdout || 'null')?.continue === true, '正文和预览都是空白：算空回复，续写');

// 3. 正常完成：不续写、不记判定
r = run({ stdin: stopInput({ responseText: '已经改好了，一共三处。' }) });
assert(r.stdout === '' && r.status === 0, '正常完成：没有输出');
assert(readDecisions().length === 0, '正常完成：不写判定记录');
assert(readLog().includes('结论=正常完成，不继续'), '诊断日志写明“正常完成，不继续”');

// 4. 回复以表格结尾、代码围栏没闭合、以省略号结尾：都不算截断（钩子不再判截断）
const table = '| 文件 | 行数 |\n| --- | --- |\n| a.js | 12 |\n| b.js | 30 |';
for (const [name, text] of [['表格结尾', table], ['代码围栏没闭合', '下面是代码：\n```js\nconsole.log(1)'], ['省略号结尾', '第一段。'.repeat(80) + '...']]) {
  r = run({ stdin: stopInput({ responseText: text }) });
  assert(r.stdout === '' && readDecisions().length === 0, '回复“' + name + '”：不续写');
}

// 5. 回复正文里有“已取消”“401”这类词：不影响判定（关键词判定已经删掉）
r = run({ stdin: stopInput({ responseText: '请求返回了 401 unauthorized，说明凭据失效。' }) });
assert(r.stdout === '', '回复正文里有 401 unauthorized：正常完成，不续写');

// 6. 自动继续已关闭：不续写。2026-12-16 起也不写任何文件：以前每次回合结束都先记“触发、收到的内容”
// 再看开关，关着功能的人诊断日志也一直在长
r = run({ stdin: stopInput(), config: { enabled: false } });
assert(r.stdout === '' && r.status === 0, '自动继续已关闭：不续写');
assert(readLog() === '' && readDecisions().length === 0 && readdirSync(DATA_ROOT).join(',') === 'auto-continue.json,zcodepro.pid',
  '自动继续已关闭：不写诊断日志、不写判定记录（目录里只有配置和进程号文件，实际 ' + readdirSync(DATA_ROOT).join(',') + '）');

// 6b. 配置文件里写的不是对象（null）：按空配置处理，不因为取不到开关而记“出异常”
r = run({ stdin: stopInput({ responseText: '已经改好了。' }), config: null, extraFiles: { 'auto-continue.json': 'null' } });
assert(r.stdout === '' && readDecisions().length === 0 && readLog().includes('结论=正常完成，不继续'),
  '配置是 null：照常判定，不记“出异常”（实际记录 ' + JSON.stringify(readDecisions()) + '）');

// 7. 自己填的继续文本
r = run({ stdin: stopInput(), config: { enabled: true, continueText: '接着写' } });
assert(JSON.parse(r.stdout || 'null')?.additionalContext === '接着写', '配置里的继续文本被用上');

// 8. 宿主不在运行：不判定，也不写任何文件
r = run({ stdin: stopInput(), pid: null });
assert(r.stdout === '' && readdirSync(DATA_ROOT).join(',') === 'auto-continue.json',
  '没有进程号文件：不续写，也不写日志和判定记录（目录里只有配置文件，实际 ' + readdirSync(DATA_ROOT).join(',') + '）');
{
  // 已经退出的进程号
  const child = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert(typeof child.pid === 'number' && child.pid !== process.pid, '拿到一个已经退出的进程号');
  r = run({ stdin: stopInput(), pid: child.pid });
  assert(r.stdout === '' && readdirSync(DATA_ROOT).sort().join(',') === 'auto-continue.json,zcodepro.pid',
    '进程号文件里的进程已经退出：不续写，也不写日志和判定记录（实际 ' + readdirSync(DATA_ROOT).join(',') + '）');
}

// 9. 输入不是 JSON：不续写，退出码 0，记一条异常
r = run({ stdin: 'not json' });
assert(r.stdout === '' && r.status === 0, '输入不是 JSON：没有输出，退出码 0（实际 ' + r.status + '）');
d = readDecisions();
assert(d.length === 1 && /出异常/.test(d[0].result), '输入不是 JSON：判定记录写一条异常');

// 10. 诊断日志不存回复正文：只留结尾 120 个字
{
  const marker = '正文开头的标记ZZ';
  r = run({ stdin: stopInput({ responseText: marker + '中间内容。'.repeat(200) + '结尾在这里' }) });
  const log = readLog();
  assert(!log.includes(marker), '诊断日志里没有回复正文的开头部分');
  assert(log.includes('结尾在这里') && log.includes('回复长度='), '诊断日志里有回复长度和结尾');
}

// 11. 诊断日志超过 1MB：裁掉前半，从一条记录的开头截
{
  // 照真实的样子造：每次触发四行，第一行是“=== Stop hook 触发 ===”
  const ts = (i) => '2026-01-01T00:00:' + String(i % 60).padStart(2, '0') + '.000Z';
  const pad = Array.from({ length: 3000 }, (_, i) => [
    ts(i) + ' === Stop hook 触发 ===',
    ts(i) + ' stdin 长度=400 回复长度=300 回复结尾=' + '"x'.repeat(60) + '" toolCallCount=0',
    ts(i) + ' toolCallCount=0 ' + 'y'.repeat(120),
    ts(i) + ' 结论=正常完成不继续',
  ].join('\n')).join('\n') + '\n'; // 约 0.8MB，再翻一倍超过 1MB
  r = run({ stdin: stopInput(), extraFiles: { 'stop-hook.log': pad + pad } });
  const size = statSync(join(DATA_ROOT, 'stop-hook.log')).size;
  const lines = readLog().split('\n').filter(Boolean);
  assert(size < 1024 * 1024, '诊断日志超过 1MB 后被裁到 1MB 以内（实际 ' + size + ' 字节）');
  assert(size > 400 * 1024, '裁掉的是前半，后半还在（实际 ' + size + ' 字节）');
  assert(lines[0].endsWith('=== Stop hook 触发 ==='), '裁完之后第一行是一条记录的开头（实际 ' + lines[0].slice(0, 40) + '）');
  assert(readLog().includes('结论=空回复，继续'), '裁剪不丢本次的记录');
}

// 12. ZCODE_DATA_BASE_DIR 没设时用主目录：把 HOME 指到假目录验证（不碰真实 ~/.zcode）
{
  rmSync(ROOT, { recursive: true, force: true });
  const home = join(ROOT, 'home2');
  mkdirSync(join(home, '.zcode'), { recursive: true });
  writeFileSync(join(home, '.zcode', 'auto-continue.json'), JSON.stringify({ enabled: true, continueText: '走主目录' }));
  writeFileSync(join(home, '.zcode', 'zcodepro.pid'), String(process.pid) + '\n');
  const e = { ...process.env };
  delete e.ZCODE_DATA_BASE_DIR;
  e.HOME = home;
  r = spawnSync(process.execPath, [HOOK], { input: stopInput(), env: e, encoding: 'utf8', timeout: 20000 });
  assert(JSON.parse(r.stdout || 'null')?.additionalContext === '走主目录', '没设 ZCODE_DATA_BASE_DIR：按主目录找配置');
}

// 13. 没填继续提示词时用哪一句：按 ZCode 的界面语言取（桌面设置 v2/setting.json 里选的语言，
// 没选过看系统语言），不是写死的中文。以前非中文界面也发中文的“继续”
{
  const ctxOf = (o) => JSON.parse(run({ stdin: stopInput(), ...o }).stdout || 'null')?.additionalContext;
  assert(ctxOf({ lang: 'zh_CN.UTF-8' }) === '继续', '系统语言是中文、没有桌面设置：用中文的“继续”');
  assert(ctxOf({ lang: 'en_US.UTF-8' }) === 'continue', '系统语言是英文：用英文的 continue（实际 ' + ctxOf({ lang: 'en_US.UTF-8' }) + '）');
  assert(ctxOf({ lang: 'ja_JP.UTF-8' }) === '続けて' && ctxOf({ lang: 'ko_KR.UTF-8' }) === '계속' && ctxOf({ lang: 'ru_RU.UTF-8' }) === 'Продолжай',
    '日、韩、俄各有自己的一句');
  assert(ctxOf({ lang: 'C' }) === 'continue', '系统语言认不出：用英文');
  assert(ctxOf({ lang: 'en_US.UTF-8', extraFiles: { 'v2/setting.json': JSON.stringify({ uiLocalePreference: 'system', uiLocale: 'zh-CN' }) } }) === '继续',
    '桌面设置里界面语言是中文：跟着桌面设置，不看系统语言');
  assert(ctxOf({ lang: 'en_US.UTF-8', extraFiles: { 'v2/setting.json': JSON.stringify({ uiLocalePreference: 'ja-JP', uiLocale: 'en-US' }) } }) === '続けて',
    '用户自己选了界面语言：以选的为准');
  assert(ctxOf({ lang: 'en_US.UTF-8', extraFiles: { 'v2/setting.json': JSON.stringify({ localePreference: 'system', locale: 'ru-RU' }) } }) === 'Продолжай',
    '旧版本的设置字段（locale）也认');
  assert(ctxOf({ lang: 'zh_CN.UTF-8', extraFiles: { 'v2/setting.json': 'not json' } }) === '继续', '桌面设置读不了：按系统语言');
}

// 14. 自己填的继续提示词：首尾的空白不算；全是空白当没填
r = run({ stdin: stopInput(), config: { enabled: true, continueText: '  接着写\n' }, lang: 'en_US.UTF-8' });
assert(JSON.parse(r.stdout || 'null')?.additionalContext === '接着写', '自己填的提示词去掉首尾空白再用');
r = run({ stdin: stopInput(), config: { enabled: true, continueText: '   \n ' }, lang: 'en_US.UTF-8' });
assert(JSON.parse(r.stdout || 'null')?.additionalContext === 'continue', '提示词全是空白：当没填，用当前语言的那一句');

// 15. 钩子里的默认提示词和设置页显示的默认值是同一份表（注入层 src/inject/features/auto-continue.js）
{
  const hookSrc = readFileSync(HOOK, 'utf8');
  const acSrc = readFileSync(join(dirname(HOOK), '..', 'src', 'inject', 'features', 'auto-continue.js'), 'utf8');
  const tableOf = (src) => {
    const body = /const CONTINUE_TEXT_BY_LOCALE = \{([\s\S]*?)\n\};/.exec(src);
    return Object.fromEntries([...(body ? body[1] : '').matchAll(/'([a-zA-Z-]+)':\s*'([^']+)'/g)].map((m) => [m[1], m[2]]));
  };
  const a = tableOf(hookSrc);
  const b = tableOf(acSrc);
  assert(Object.keys(a).length === 5 && JSON.stringify(a) === JSON.stringify(b),
    '两张表一致（钩子：' + JSON.stringify(a) + '，设置页：' + JSON.stringify(b) + '）');
}

// 16. 判定记录攒多了由钩子自己裁：超过 64KB 只留最后 200 行；先写临时文件再改名，裁完不留临时文件。
// 这个文件只有钩子写，宿主只读不写（以前宿主读的时候顺手裁，两个进程同时往一个文件上写）
{
  const old = Array.from({ length: 300 }, (_, i) => JSON.stringify({
    at: '2026-01-01T00:00:' + String(i % 60).padStart(2, '0') + '.000Z', sessionId: 's' + i, kind: 'hook', result: '旧记录 ' + i + ' ' + 'x'.repeat(200),
  })).join('\n') + '\n';
  r = run({ stdin: stopInput(), extraFiles: { 'auto-continue-hook.log': old } });
  let lines = readDecisions();
  assert(lines.length === 200 && lines[lines.length - 1].result.includes('空回复'),
    '超过 64KB 之后只留最后 200 行，本次的判定在最后一条（实际 ' + lines.length + ' 行）');
  assert(lines[0].sessionId === 's101', '裁掉的是前面的（实际第一条是 ' + lines[0].sessionId + '）');
  assert(!readdirSync(DATA_ROOT).some((f) => f.includes('.tmp')), '裁完不留临时文件（实际 ' + readdirSync(DATA_ROOT).join(',') + '）');
  // 没超过上限：只追加，不裁
  const small = old.split('\n').slice(0, 3).join('\n') + '\n';
  run({ stdin: stopInput(), extraFiles: { 'auto-continue-hook.log': small } });
  lines = readDecisions();
  assert(lines.length === 4 && lines[0].sessionId === 's0', '没超过上限：原来 3 行都在，只追加 1 行（实际 ' + lines.length + ' 行）');
}

rmSync(ROOT, { recursive: true, force: true });

console.log('');
console.log(`通过 ${passed}，失败 ${failed}`);
process.exit(failed ? 1 : 0);
