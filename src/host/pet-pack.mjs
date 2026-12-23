// 宠物包扫描：内置目录 + petdex 安装目录（~/.petdex/pets 与 ~/.codex/pets）。
// 兼容三种描述文件：petdex 的 pet.json、codex-pets 的 manifest.json、zcode-pet 的 meta.json。
// 只认带描述文件且精灵图文件存在、路径不越出包目录的目录；同一个 id 先到先得。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_DIR = dirname(fileURLToPath(import.meta.url));

export const BUILTIN_PETS_DIR = resolve(HOST_DIR, '..', '..', 'assets', 'pets');
// 默认宠物：codex-pets.net 的 ikunchick。assets/pets 下每个子目录都是一只内置宠物，
// 咕嘎（guga）和 deepseek酱也在里面（不是默认，可在设置里删除）
export const BUILTIN_PET_ID = 'ikunchick';

const PET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isNonEmptyFile(file) {
  try {
    const st = statSync(file);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function readJsonObject(file) {
  try {
    const obj = JSON.parse(readFileSync(file, 'utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function firstString(obj, keys) {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function parseVersionNumber(obj) {
  const n = Number(obj.spriteVersionNumber ?? obj.sprite_version_number);
  if (n === 1 || n === 2) return n;
  return 0;
}

function readPackDir(dir, source) {
  let json = null;
  let format = '';
  for (const [name, kind] of [['pet.json', 'petdex'], ['manifest.json', 'codex'], ['meta.json', 'meta']]) {
    const obj = readJsonObject(join(dir, name));
    if (obj) {
      json = obj;
      format = kind;
      break;
    }
  }
  if (!json) return null;
  const dirId = basename(dir);
  const rawId = typeof json.id === 'string' ? json.id.trim() : '';
  const id = rawId || dirId;
  if (!PET_ID_RE.test(id)) return null;
  const rel = firstString(json, ['spritesheetPath', 'spritesheet_path', 'spritesheetFile', 'spritesheet_file']);
  if (!rel) return null;
  const root = resolve(dir);
  const spriteAbs = resolve(root, rel);
  if (!spriteAbs.startsWith(root + sep)) return null;
  if (!isNonEmptyFile(spriteAbs)) return null;
  const displayName = firstString(json, ['displayName', 'display_name']) || id;
  // 描述只认字符串：外部包里的 description（描述）是对象、数字时不留 “[object Object]” 这类没意义的串
  const description = typeof json.description === 'string' ? json.description.trim().slice(0, 500) : '';
  return {
    id,
    displayName: displayName.slice(0, 80),
    description,
    source,
    format,
    spritesheetPath: spriteAbs,
    dir: root,
    spriteVersionNumber: parseVersionNumber(json),
  };
}

function scanRoot(root, source, out) {
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  const names = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const name of names) {
    const pack = readPackDir(join(root, name), source);
    if (pack && !out.some((p) => p.id === pack.id)) out.push(pack);
  }
}

export function listPetPacks({ home = homedir(), builtinDir = BUILTIN_PETS_DIR, hiddenBuiltinIds = [] } = {}) {
  const out = [];
  scanRoot(builtinDir, 'builtin', out);
  const hidden = new Set(Array.isArray(hiddenBuiltinIds) ? hiddenBuiltinIds : []);
  if (hidden.size) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].source === 'builtin' && hidden.has(out[i].id)) out.splice(i, 1);
    }
  }
  scanRoot(join(home, '.petdex', 'pets'), 'petdex', out);
  scanRoot(join(home, '.codex', 'pets'), 'petdex', out);
  return out;
}

export function petPacksForClient(packs) {
  return (packs || []).map((p) => ({
    id: p.id,
    displayName: p.displayName,
    description: p.description,
    source: p.source,
    spriteVersionNumber: p.spriteVersionNumber || 0,
  }));
}

export { readPackDir, PET_ID_RE };
