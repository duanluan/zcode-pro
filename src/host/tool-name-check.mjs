// 工具名合规检查：有的模型服务（如 Meta）限制 MCP 工具名 64 字符，超长整包 400。
// 工具全名按 mcp__<服务器键名>__<工具名> 拼（插件提供的服务器中间还带插件名），
// 工具名由插件自己定、改不了，缩短服务器键名是唯一能动手的地方。
// zcodepro.json 的 toolNameMaps 存“服务器键名 → 短键名”，这里把它写到三处：
//   1. ~/.zcode/cli/config.json 的 mcp.servers（用户级 MCP）；
//   2. 已装插件的清单（插件缓存里的 .mcp.json 与 .zcode-plugin/plugin.json）；
//   3. ZCode 安装目录的源包清单（packages/<插件>/.mcp.json 等，插件安装时从这里生成缓存）。
// ZCode 升级、插件更新会把键名改回长名，所以 helper 每次启动都对一次；设置页按钮可手动跑。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

function readJson(file) {
  try {
    const text = readFileSync(file, 'utf8');
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); // 记事本存的带 BOM 文件也能解析
  } catch {
    return null;
  }
}

// 写 JSON：覆盖前留备份，再“临时文件 + 改名”原子写。临时文件建不出来时
//（EACCES/EPERM：目录属于 root、建不了新文件——ZCode 自带插件在 /opt 下就是这种，
// 但文件本身往往开放写）改成直接覆盖写目标文件；直接写也不行（文件本身只读）才抛错，
// 由调用方记成“写不了的文件”。直接覆盖写不保证原子（崩溃可能留半截文件），所以备份
// 先留住：同目录建不了（同样因为目录只读）就写到数据根的 tool-name-backups/ 下
function writeJsonWithBackup(file, obj, dataRoot) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  let backed = false;
  try { copyFileSync(file, file + '.zcodepro-backup'); backed = true; } catch { /* 同目录建不了备份：换地方 */ }
  if (!backed && dataRoot) {
    try {
      const dir = join(dataRoot, 'tool-name-backups');
      mkdirSync(dir, { recursive: true });
      copyFileSync(file, join(dir, `${createHash('sha1').update(file).digest('hex').slice(0, 8)}-${basename(file)}`));
    } catch { /* 两处都留不下备份不阻塞：改写内容可由映射表反推 */ }
  }
  try {
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`; // 防多写者共用同一 .tmp 撕裂
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
    return;
  } catch (err) {
    // 目录不可写导致临时文件建不出来才走直接写；其他错误（磁盘满等）直接抛
    if (!err || !['EACCES', 'EPERM'].includes(err.code)) throw err;
  }
  writeFileSync(file, text, { encoding: 'utf8' }); // 目标文件本身开放写（如 666）时能写成功
}

// 把 servers 表里的长键名换成短名：目标短名已被占用就不动（不覆盖别人的服务器），
// 返回改过的 [{ from, to }]。导出以便测试。
export function renameServerKeys(servers, maps) {
  const changed = [];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return changed;
  if (!maps || typeof maps !== 'object') return changed;
  for (const [longName, shortName] of Object.entries(maps)) {
    if (!Object.prototype.hasOwnProperty.call(servers, longName)) continue;
    if (Object.prototype.hasOwnProperty.call(servers, shortName)) continue; // 短名已有配置，不动
    servers[shortName] = servers[longName];
    delete servers[longName];
    changed.push({ from: longName, to: shortName });
  }
  return changed;
}

// 列出一层子目录（目录不存在返回空）
function subDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
  } catch {
    return [];
  }
}

// 收集要处理的清单文件：用户级配置单独按 mcp.servers 处理，其余按 mcpServers 处理
function collectManifestFiles({ dataRoot, sourcePackagesDir }) {
  const files = [];
  const cacheRoot = join(dataRoot, 'cli', 'plugins', 'cache');
  for (const marketDir of subDirs(cacheRoot)) {
    for (const pluginDir of subDirs(marketDir)) {
      for (const versionDir of subDirs(pluginDir)) {
        files.push(join(versionDir, '.mcp.json'));
        files.push(join(versionDir, '.zcode-plugin', 'plugin.json'));
      }
    }
  }
  if (sourcePackagesDir) {
    for (const pkgDir of subDirs(sourcePackagesDir)) {
      files.push(join(pkgDir, '.mcp.json'));
      files.push(join(pkgDir, '.zcode-plugin', 'plugin.json'));
    }
  }
  return files.filter((f) => existsSync(f));
}

// 跑一轮检查：返回 { scanned, changed: [文件 + from/to], warnings, unwritable }。
// unwritable 是想改但写不进去的文件（典型：ZCode 自带插件在安装目录下，目录属于 root）：
// 跳过它继续处理别的文件，由调用方决定怎么提示。
// dryRun=true 只看不改（设置页“检查”用）。
export function applyToolNameMaps({ dataRoot, zcodeConfigFile, maps, sourcePackagesDir = '', dryRun = false } = {}) {
  const scanned = [];
  const changed = [];
  const warnings = [];
  const unwritable = [];
  const table = (maps && typeof maps === 'object' && !Array.isArray(maps)) ? maps : {};
  // 映射为空也照样扫一遍：报告“扫了 N 个文件、无需改动”，而不是给个 0 让用户以为没查到
  if (!Object.keys(table).length) warnings.push('没有配置工具名映射，只扫描未改动');

  // 1. 用户级 MCP：~/.zcode/cli/config.json 的 mcp.servers
  if (zcodeConfigFile && existsSync(zcodeConfigFile)) {
    const cfg = readJson(zcodeConfigFile);
    if (!cfg) {
      warnings.push(`${zcodeConfigFile} 无法解析，跳过`);
    } else {
      scanned.push(zcodeConfigFile);
      const mcp = (cfg.mcp && typeof cfg.mcp === 'object' && !Array.isArray(cfg.mcp)) ? { ...cfg.mcp } : null;
      if (mcp && mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)) {
        const servers = { ...mcp.servers };
        const hits = renameServerKeys(servers, table);
        if (hits.length) {
          if (!dryRun) {
            mcp.servers = servers;
            cfg.mcp = mcp;
            try { writeJsonWithBackup(zcodeConfigFile, cfg, dataRoot); } catch (err) {
              warnings.push(`${zcodeConfigFile} 写入失败（${err?.message || err}）`);
              unwritable.push({ file: zcodeConfigFile, error: String(err?.message || err), renames: hits });
            }
          }
          for (const h of hits) changed.push({ file: zcodeConfigFile, ...h });
        }
      }
    }
  }

  // 2. 插件清单：顶层 mcpServers
  for (const file of collectManifestFiles({ dataRoot, sourcePackagesDir })) {
    const doc = readJson(file);
    if (!doc) { warnings.push(`${file} 无法解析，跳过`); continue; }
    scanned.push(file);
    if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) continue;
    const servers = { ...doc.mcpServers };
    const hits = renameServerKeys(servers, table);
    if (!hits.length) continue;
    if (!dryRun) {
      doc.mcpServers = servers;
      try { writeJsonWithBackup(file, doc, dataRoot); } catch (err) {
        warnings.push(`${file} 写入失败（${err?.message || err}）`);
        unwritable.push({ file, error: String(err?.message || err), renames: hits });
        continue;
      }
    }
    for (const h of hits) changed.push({ file, ...h });
  }
  return { scanned: scanned.length, changed, warnings, unwritable };
}

// 一行结果文案（设置页按钮下方显示）
export function toolNameCheckSummary(result) {
  const r = result || { scanned: 0, changed: [], warnings: [] };
  if (r.warnings && r.warnings.length) return `检查 ${r.scanned} 个文件，${r.changed.length} 处改短；${r.warnings[0]}`;
  if (!r.changed.length) return `检查 ${r.scanned} 个文件，服务器键名都合规，无需改动`;
  const names = [...new Set(r.changed.map((c) => `${c.from} → ${c.to}`))];
  return `检查 ${r.scanned} 个文件，把 ${r.changed.length} 处改短：${names.join('、')}`;
}
