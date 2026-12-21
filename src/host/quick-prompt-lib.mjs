// 快捷提示词的后端库：zcode-quick-prompts.json 配置读写与校验。
// 照 translate-lib.mjs 的模式：独立配置文件、缺键补默认、非法值回退、
// 临时文件 + rename 防撕裂、合并写只覆盖提交的键。

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// 快捷提示词的配置文件（设置页“快捷提示词”标签与输入框弹窗共用）
export function defaultQuickPromptFile() {
  return join(homedir(), '.zcode', 'zcode-quick-prompts.json');
}

function readJsonFile(p) {
  try {
    // Windows 记事本/PowerShell 保存的 JSON 带 UTF-8 BOM，JSON.parse 不认：先剥掉
    const text = readFileSync(p, 'utf-8');
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch { return null; }
}

// ———— 配置：默认值、读取归一、校验、合并写 ————

export const QUICK_PROMPT_TRIGGER = '%';
// 客户端自己占的触发符（@ 文件/插件/会话、# 会话、$ 技能、/ 斜杠命令、¥ 是 $ 的别名），
// 快捷提示词的触发符不能跟它们撞车；字母数字和空白也不当触发符
const RESERVED_TRIGGERS = '@#$¥￥/';
// 提示词条数与各字段长度上限（正文是一段完整提示词，给足）。名称可不填，
// 留空时界面与弹窗显示正文开头；上限沿用旧“描述”的 120，容得下并进来的旧描述
const MAX_ITEMS = 200;
const MAX_NAME = 120;
const MAX_CONTENT = 4000;

export function isValidQuickPromptTrigger(ch) {
  return typeof ch === 'string' && ch.length === 1
    && !/\s/.test(ch) && !/[0-9A-Za-z]/.test(ch) && !RESERVED_TRIGGERS.includes(ch);
}

function defaultQuickPromptConfig() {
  return { trigger: QUICK_PROMPT_TRIGGER, prompts: [] };
}

// 读取并按默认归一：磁盘上缺的键补默认值，非法值回退，多出的未知键原样保留
export function readQuickPromptConfig(file) {
  const cur = readJsonFile(file);
  const def = defaultQuickPromptConfig();
  const doc = cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {};
  const out = { ...def, ...doc };
  out.trigger = isValidQuickPromptTrigger(doc.trigger) ? doc.trigger : QUICK_PROMPT_TRIGGER;
  out.prompts = (Array.isArray(doc.prompts) ? doc.prompts : [])
    .filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && p.id && typeof p.content === 'string')
    .slice(0, MAX_ITEMS)
    .map((p) => ({
      id: p.id.slice(0, 40),
      // 旧版“描述”并入名称：名称留空、描述有值的条目按描述显示
      name: String(p.name || p.description || '').slice(0, MAX_NAME),
      content: p.content.slice(0, MAX_CONTENT),
    }));
  return out;
}

// 校验前端提交的配置（返回 [cfg, err]，cfg 只含认识且合法的键）
export function validateQuickPromptConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [null, 'config 需为对象'];
  const out = {};
  if (raw.trigger !== undefined) {
    if (!isValidQuickPromptTrigger(raw.trigger)) {
      return [null, `trigger 需为单个符号，且不能是空白、字母数字或 ${RESERVED_TRIGGERS.split('').join(' ')}`];
    }
    out.trigger = raw.trigger;
  }
  if (raw.prompts !== undefined) {
    if (!Array.isArray(raw.prompts)) return [null, 'prompts 需为数组'];
    if (raw.prompts.length > MAX_ITEMS) return [null, `prompts 最多 ${MAX_ITEMS} 条`];
    const list = [];
    for (const p of raw.prompts) {
      if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id || typeof p.content !== 'string') {
        return [null, 'prompts 条目需含 id 与 content 字符串'];
      }
      list.push({
        id: p.id.slice(0, 40),
        name: String(p.name || p.description || '').slice(0, MAX_NAME),
        content: p.content.slice(0, MAX_CONTENT),
      });
    }
    out.prompts = list;
  }
  return [out, ''];
}

// 合并写：只覆盖提交的键，磁盘上其余键保留；临时文件 + rename 防多写者撕裂
export function writeQuickPromptConfig(file, cfg) {
  const cur = readJsonFile(file);
  const base = cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {};
  const merged = { ...base, ...cfg };
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
  renameSync(tmp, file);
}
