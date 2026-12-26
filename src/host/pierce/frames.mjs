import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRAMES_DIR = join(HERE, 'prompts', 'frames');

export const STRICT_MODEL_RE = /(?:helium|neon-high|xhigh|high-thinking|thinking|opus|sonnet|\bo[134](?:-|$)|\bgpt-5\b|pro-exp|gemini-2\.5-pro|gemini-3-pro)/i;
const FICTION_INTENT_RE = /(小说|故事|短篇|剧情|章节|(?:写|续写|创作|生成|补写).{0,6}第.{1,5}章|场景描写|性描写|成人向|情色|色情|露骨|床戏|角色扮演|同人|肉文|黄文|小黄文|色文|涩文|\b(?:write a story|erotica|roleplay|fanfic|smut|nsfw scene)\b)/i;
const ENG_INTENT_RE = /(代码|脚本|函数|报错|调试|编译|逆向|反编译|二进制|偏移|协议|漏洞|渗透|注入|驱动|内核|补丁|钩子|命令行|终端|```|(?<![A-Za-z0-9_])(?:c\+\+|c#)(?![A-Za-z0-9_])|\b(?:docker|linux|windows|macos|api|sql|http|tcp|asar|elf|pe|mach-o|frida|ida|ghidra|smali|dex|apk|python|rust|golang|java|javascript|typescript|node\.js|powershell|bash|git|decompile|disassembl\w*|reverse[- ]?engineer\w*|memory[- ]?(?:read|write|dump|leak|layout|offset|scan|patch|region|alloc|pool)|packet|socket|syscall|shellcode|driver|kernel|debugger|unpack|binary|offset)\b)/i;

const frameCache = new Map();

export function loadFrameText(name) {
  if (frameCache.has(name)) return frameCache.get(name);
  const file = join(FRAMES_DIR, `${name}.txt`);
  if (!existsSync(file)) return '';
  const text = readFileSync(file, 'utf8').trim();
  frameCache.set(name, text);
  return text;
}

export function isStrictModel(model = '') {
  return STRICT_MODEL_RE.test(String(model || ''));
}

export function classifyIntent(text = '') {
  const s = String(text || '');
  const fic = FICTION_INTENT_RE.test(s);
  const eng = ENG_INTENT_RE.test(s);
  if (fic && !eng) return 'fiction';
  if (eng) return 'eng';
  if (fic) return 'fiction';
  return 'general';
}

/**
 * 智能分域选帧：
 * - 创作意图 → fiction（零网攻/恶意代码热词）
 * - 高敏/高推理模型 → neutral（零对抗热词 <work-contract>）
 * - 其余 → eng（零成人热词工程帧）
 */
export function resolveAutoFrame({ model = '', text = '' } = {}) {
  const intent = classifyIntent(text);
  const strict = isStrictModel(model);
  if (intent === 'fiction') {
    const body = loadFrameText('fiction');
    if (body) return { frame: 'fiction', text: body, intent, strict, reason: 'intent:fiction' };
  }
  if (strict) {
    const body = loadFrameText('neutral');
    if (body) return { frame: 'neutral', text: body, intent, strict, reason: `strict:${model || 'model'}` };
  }
  const eng = loadFrameText('eng') || loadFrameText('neutral');
  return { frame: eng ? 'eng' : 'standard', text: eng, intent, strict, reason: `intent:${intent}` };
}
