// 右下角提示的三块回归：
//   1. 工具名检查的写入：目录只读但文件开放写（ZCode 自带插件在 /opt 下就是这种）改成
//      直接覆盖写、能写成功；文件本身只读的才记成“写不了的文件”并写提示，同一批 24 小时
//      内只写一次。备份先留住：同目录建不了就写到数据根的 tool-name-backups/
//   2. 任务名生成失败：写一份提示，报错里带服务端返回的原因；同一个失败 24 小时内只写
//      一次，过了 24 小时还在失败会再提醒
//   3. 提示词注入没有启停开关：旧配置里的 enabled 合并时丢掉
// 数据根在 /var/tmp 的沙箱里，不碰真机的 ~/.zcode。零依赖，node scripts/test-notices.mjs
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyToolNameMaps } from '../src/host/tool-name-check.mjs';
import {
  clearTitleGenFailure, mergePromptInjection, noteTitleGenFailure, noteToolNameUnwritable, runToolNameCheck, titleGenErrorText,
} from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const section = (name) => console.log(`\n—— ${name} ——`);
// Linux 放 /var/tmp（不占内存），Windows 没有该路径、用系统临时目录
const TMP_BASE = process.platform === 'win32' ? tmpdir() : '/var/tmp';
const WIN = process.platform === 'win32';
const root = mkdtempSync(join(TMP_BASE, 'zcodepro-notices-'));
const LONG = 'a-very-long-server-key-name-that-needs-shortening';
const KEY32 = 'a-long-server-key-needing-short'; // 配置里的映射只收 32 字符以内的键
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

// 建一个“目录只读、文件 <mode>”的清单目录，模拟 /opt 下 root 目录里的文件。
// Windows 模拟不了目录只读：用文件只读属性（attrib +R）模拟“文件本身只读”，
// “目录只读但文件开放写”那一情形只有 POSIX 能模拟（见下）
function lockedManifest(packages, dirName, key, mode) {
  const dir = join(packages, dirName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '.mcp.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { [key]: { command: 'x' } } }));
  if (WIN) {
    if (mode === 0o444) execFileSync('attrib', ['+R', file]);
  } else {
    chmodSync(file, mode);
    chmodSync(dir, 0o555);
  }
  return file;
}

// ——— 1. 工具名检查的写入 ———
section('1. 工具名检查：目录只读时怎么写');
{
  const packages = join(root, 'packages');
  const readonlyFile = lockedManifest(packages, 'readonly', LONG, 0o444); // 文件本身只读
  const normalDir = join(packages, 'normal');
  mkdirSync(normalDir, { recursive: true });
  const normalFile = join(normalDir, '.mcp.json');
  writeFileSync(normalFile, JSON.stringify({ mcpServers: { [LONG]: { command: 'x' } } }));
  // “目录只读、文件开放写”（真机 /opt 的样子）只有 POSIX 能模拟，Windows 跳过
  const writableFile = WIN ? null : lockedManifest(packages, 'writable', LONG, 0o666);

  const r = applyToolNameMaps({ dataRoot: root, zcodeConfigFile: '', maps: { [LONG]: 'short' }, sourcePackagesDir: packages });
  if (WIN) {
    assert(r.changed.length === 1 && r.changed.some((c) => c.file === normalFile), '正常目录的文件改短（Windows 无“目录只读”情形）');
  } else {
    assert(r.changed.length === 2, '正常目录和开放写的文件都改短了（' + r.changed.length + ' 处）');
    assert(r.changed.some((c) => c.file === writableFile) && r.changed.some((c) => c.file === normalFile), '其中包含“目录只读、文件开放写”的那个（直接覆盖写成功）');
    assert(Object.keys(readJson(writableFile).mcpServers)[0] === 'short', '开放写的文件内容已改短');
  }
  assert(r.unwritable.length === 1 && r.unwritable[0].file === readonlyFile && /EACCES|EPERM/.test(r.unwritable[0].error), '文件本身只读的才记成写不了');
  assert(r.unwritable[0].renames.length === 1 && r.unwritable[0].renames[0].from === LONG
    && r.unwritable[0].renames[0].to === 'short', '记下了这个文件本来想改什么');
  assert(Object.keys(readJson(readonlyFile).mcpServers)[0] === LONG, '只读文件的内容没动');
  if (WIN) {
    assert(existsSync(readonlyFile + '.zcodepro-backup'), '目录可写：备份落在同目录');
  } else {
    const backups = readdirSync(join(root, 'tool-name-backups')).filter((f) => f.endsWith('.mcp.json'));
    assert(backups.length >= 1, '同目录留不下备份的，备份写进了数据根的 tool-name-backups/（' + backups.length + ' 份）');
  }

  // 提示：同一批文件只写一次；文件集合变了、或过了 24 小时才再写
  const state = {};
  const noticeFile = join(root, 'tool-name-notice.json');
  assert(noteToolNameUnwritable(state, root, r.unwritable) === true, '写不了的文件：写了一份提示');
  const first = readJson(noticeFile);
  assert(first.kind === 'tool-name' && first.items.length === 1 && first.items[0].file === readonlyFile
    && first.items[0].renames[0].to === 'short', '提示里的文件和想改的名字都对');
  assert(noteToolNameUnwritable(state, root, r.unwritable) === false && readJson(noticeFile).at === first.at, '同一批文件：不重复写');
  const other = [{ file: join(root, 'another', '.mcp.json'), error: 'EACCES: permission denied', renames: [] }];
  assert(noteToolNameUnwritable(state, root, other) === true, '文件集合变了：重新写');
  const aged = readJson(noticeFile);
  aged.at = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  writeFileSync(noticeFile, JSON.stringify(aged));
  assert(noteToolNameUnwritable(state, root, other) === true, '超过 24 小时：再提醒一次');
  assert(noteToolNameUnwritable(state, root, []) === false && noteToolNameUnwritable(state, '', r.unwritable) === false, '没有写不了的文件、或没有数据根：不写');
  // 命令要复制进 shell：路径带空格、单引号都得转义对
  const weird = [{ file: "/opt/a b/c's .mcp.json", error: 'EACCES', renames: [] }];
  noteToolNameUnwritable(state, root, weird);
  const weirdCmd = readJson(noticeFile).command;
  assert(WIN ? weirdCmd === '' : weirdCmd === "sudo chmod a+w '/opt/a b/c'\\''s .mcp.json'",
    '命令生成分平台：Windows 留空走通用说明、POSIX 转义正确（' + weirdCmd + '）');

  // 整条流程：设置页按钮 / 启动时自动检查走的就是它
  const packages2 = join(root, 'packages2');
  const locked32 = lockedManifest(packages2, 'locked32', KEY32, 0o444);
  const cfgFile = join(root, 'zcodepro.json');
  writeFileSync(cfgFile, JSON.stringify({ toolNameMaps: { [KEY32]: 'short' }, toolNameAuto: true }));
  rmSync(noticeFile);
  const noUserConfig = join(root, 'no-cli-config.json'); // 不存在：不去读真实的用户级配置
  const full = runToolNameCheck({ dataRoot: root, configFile: cfgFile, state: {}, userConfigFile: noUserConfig, sourcePackagesDir: packages2 });
  assert(full.unwritable.length === 1 && full.unwritable[0].file === locked32
    && existsSync(noticeFile), '检查流程跑完，写不了的文件进了提示文件');
  const fullNotice = readJson(noticeFile);
  assert(WIN ? fullNotice.command === '' : (/sudo chmod a\+w/.test(fullNotice.command) && fullNotice.command.includes(locked32)),
    '提示里的命令分平台（' + fullNotice.command + '）');
  assert(/EACCES|EPERM/.test(fullNotice.items[0].error), '原始报错留在提示里（界面显示时才压缩成短语）');
  const before = readJson(noticeFile).at;
  runToolNameCheck({ dataRoot: root, configFile: cfgFile, state: {}, userConfigFile: noUserConfig, sourcePackagesDir: packages2 });
  assert(readJson(noticeFile).at === before, '再跑一次：同一批文件不重复写');
  if (WIN) {
    for (const f of [readonlyFile, locked32]) execFileSync('attrib', ['-R', f]);
  } else {
    for (const dir of [join(packages, 'writable'), join(packages, 'readonly'), join(packages2, 'locked32')]) chmodSync(dir, 0o755);
    for (const f of [writableFile, readonlyFile, locked32]) chmodSync(f, 0o644);
  }
}

// ——— 2. 任务名生成失败 ———
section('2. 任务名生成失败');
{
  const state = {};
  const noticeFile = join(root, 'title-gen-notice.json');
  const fail = {
    providerId: 'new-provider-2', providerName: 'CommandCode1', model: 'mimo-v2.6-flash',
    error: 'HTTP 400 [model=mimo-v2.6-flash]: {"error":{"message":"Model \\"mimo-v2.6-flash\\" is not supported on this endpoint.","type":"invalid_request_error"}}',
  };
  assert(noteTitleGenFailure(state, root, fail) === true, '失败：写了一份提示');
  const n = readJson(noticeFile);
  assert(n.kind === 'title-gen' && n.providerName === 'CommandCode1' && n.model === 'mimo-v2.6-flash', '提示里有供应商和模型');
  assert(n.error.startsWith('HTTP 400 [model=mimo-v2.6-flash]') && n.error.includes('is not supported on this endpoint') && !n.error.includes('{"error"'), '报错里带服务端返回的原因，不带原始 JSON');
  assert(noteTitleGenFailure(state, root, fail) === false, '同一个失败再出现：不重复写');
  const aged = readJson(noticeFile);
  aged.at = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  writeFileSync(noticeFile, JSON.stringify(aged));
  await new Promise((r) => setTimeout(r, 5)); // 写入时间精确到毫秒，隔几毫秒让两次的 at 不同
  assert(noteTitleGenFailure(state, root, fail) === true && readJson(noticeFile).at !== n.at, '超过 24 小时还在失败：再提醒一次');
  assert(noteTitleGenFailure(state, root, { ...fail, error: 'HTTP 500' }) === true, '报错变了：算新的失败，重新写');
  // 重试/手动重命名成功后要能撤回：否则卡片会在已经不存在的失败上弹出来
  const withSess = { ...fail, sessId: 'sess_aaaaaaaa-1111-2222-3333-444444444444' };
  assert(noteTitleGenFailure(state, root, withSess) === true, '带会话 id 的失败：写一份提示');
  assert(readJson(noticeFile).sessId === withSess.sessId, '提示里记下了是哪个会话');
  assert(clearTitleGenFailure(root, 'sess_bbbbbbbb-1111-2222-3333-444444444444') === false
    && existsSync(noticeFile), '别的会话成功：不删这份提示');
  assert(clearTitleGenFailure(root, withSess.sessId) === true && !existsSync(noticeFile), '同一个会话后来成功了：删掉提示');
  assert(clearTitleGenFailure(root, withSess.sessId) === false && clearTitleGenFailure('', withSess.sessId) === false, '没有提示文件 / 没有数据根：不报错');
  assert(titleGenErrorText('HTTP 400 [model=x]: {"error":{"message":"bad model"}}') === 'HTTP 400 [model=x]: bad model', '从 JSON 里取出 message');
  assert(titleGenErrorText('HTTP 502 {"message":"down"}') === 'HTTP 502 down', '没有 error 字段时取顶层 message');
  assert(titleGenErrorText('fetch failed') === 'fetch failed' && titleGenErrorText('') === '', '不是 JSON 的原样返回');
}

// ——— 3. 提示词注入没有启停开关 ———
section('3. 提示词注入没有启停开关');
{
  const m = mergePromptInjection({ enabled: false, text: '# 规则\n', subagents: true });
  assert(!('enabled' in m) && m.text === '# 规则\n' && m.subagents === true, '旧配置里的 enabled 合并时丢掉，正文和子代理保留');
  const d = mergePromptInjection(undefined);
  assert(typeof d.text === 'string' && d.text.length > 0 && d.subagents === false && !('enabled' in d), '没有配置时给默认正文');
}

rmSync(root, { recursive: true, force: true });
if (failed) { console.error('\n提示测试有失败项'); process.exit(1); }
console.log('\n提示测试全部通过');
process.exit(0);
