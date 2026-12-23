// 宠物工具级 hook 的登记文件：写 ~/.zcode/cli/config.json 的 hooks.events，
// 并在数据目录写下 hook 转发脚本要用的宿主端口与 token。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PET_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
];

const HOOK_TIMEOUT_SEC = 5;

export function petHookScriptPath() {
  return fileURLToPath(new URL('../../hooks/pet-hook.mjs', import.meta.url));
}

export function petHookDescriptorPath(dataRoot) {
  return join(dataRoot, 'desktop-pet', 'hook.json');
}

export function writePetHookDescriptor(dataRoot, port, token) {
  // 端口要落在 1~65535 的整数：Number('') 是 0，只用 Number.isInteger 会把空值当合法端口写进登记文件
  const p = Number(port);
  if (!dataRoot || !Number.isInteger(p) || p <= 0 || p > 65535 || !token) return false;
  const file = petHookDescriptorPath(dataRoot);
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ port: p, token: String(token) }), { encoding: 'utf8', mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* Windows 忽略 */ }
    renameSync(tmp, file);
    return true;
  } catch {
    // 失败时把含 token 的临时文件删掉，不留在数据目录里
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

export function removePetHookDescriptor(dataRoot, token) {
  if (!dataRoot) return false;
  const file = petHookDescriptorPath(dataRoot);
  try {
    if (token) {
      const cur = JSON.parse(readFileSync(file, 'utf8'));
      if (!cur || cur.token !== token) return false;
    }
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function shellQuote(s, platform = process.platform) {
  return platform === 'win32'
    ? '"' + s + '"'
    : "'" + String(s).replace(/'/g, `'\\''`) + "'";
}

export function petHookCommand(script, descriptorFile, { electron = Boolean(process.versions.electron), platform = process.platform } = {}) {
  const parts = [shellQuote(process.execPath, platform), shellQuote(script, platform)];
  if (descriptorFile) parts.push(shellQuote(descriptorFile, platform));
  const run = parts.join(' ');
  if (!electron) return run;
  return platform === 'win32'
    ? 'set "ELECTRON_RUN_AS_NODE=1" && ' + run
    : 'ELECTRON_RUN_AS_NODE=1 ' + run;
}

function readZcodeConfig(file) {
  try {
    const raw = readFileSync(file, 'utf8');
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    return null;
  }
}

function writeJsonAtomic(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function isOurPetHook(hook, script = '') {
  if (!hook || typeof hook !== 'object') return false;
  const cmd = typeof hook.command === 'string' ? hook.command : '';
  if (script && (cmd.includes(script) || cmd.includes(JSON.stringify(script).slice(1, -1)))) return true;
  const lower = cmd.toLowerCase();
  return lower.includes('pet-hook.mjs') && (lower.includes('zcode-pro') || lower.includes('zcode_pro'));
}

function withoutOurPetHooks(arr, script) {
  const next = [];
  let removed = 0;
  for (const group of Array.isArray(arr) ? arr : []) {
    const hooks = group && typeof group === 'object' && Array.isArray(group.hooks) ? group.hooks : null;
    if (!hooks) { next.push(group); continue; }
    const kept = hooks.filter((h) => !isOurPetHook(h, script));
    if (kept.length === hooks.length) { next.push(group); continue; }
    removed += hooks.length - kept.length;
    if (kept.length) next.push({ ...group, hooks: kept });
  }
  return { next, removed };
}

export function hooksEnabled(configFile) {
  const cfg = readZcodeConfig(configFile);
  return Boolean(cfg && cfg.hooks && typeof cfg.hooks === 'object' && cfg.hooks.enabled === true);
}

export function registerPetHooks({ configFile, enabled = false, scriptPath = petHookScriptPath(), descriptorFile = '' } = {}) {
  if (!configFile) return { ok: false, changed: false, registered: false, error: 'missing config file' };
  const cfg = readZcodeConfig(configFile);
  if (!cfg) return { ok: false, changed: false, registered: false, error: 'zcode config is unreadable' };
  if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};
  if (!cfg.hooks.events || typeof cfg.hooks.events !== 'object' || Array.isArray(cfg.hooks.events)) cfg.hooks.events = {};
  const events = cfg.hooks.events;
  let changed = false;
  const want = Boolean(enabled && existsSync(scriptPath));
  const command = want ? petHookCommand(scriptPath, descriptorFile) : '';
  for (const ev of PET_HOOK_EVENTS) {
    const had = Object.prototype.hasOwnProperty.call(events, ev);
    const before = Array.isArray(events[ev]) ? events[ev] : [];
    const { next: cleaned } = withoutOurPetHooks(before, scriptPath);
    const desired = want ? [...cleaned, { hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SEC }] }] : cleaned;
    if (!had && !want) continue;
    if (had && JSON.stringify(before) === JSON.stringify(desired)) continue;
    changed = true;
    if (desired.length) events[ev] = desired;
    else delete events[ev];
  }
  if (changed) {
    if (!Object.keys(events).length) delete cfg.hooks.events;
    if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
    writeJsonAtomic(configFile, cfg);
  }
  return { ok: true, changed, registered: want, hooksEnabled: cfg.hooks && cfg.hooks.enabled === true };
}
