// ZCode Pro 自身更新的纯逻辑：识别安装方式、推导安装根目录与包管理器位置、
// 比较版本号、解析各包管理器返回的版本。实际执行命令在 helper.mjs 里。
import { fileURLToPath } from 'node:url';

function toPosixPath(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (s.startsWith('file://')) {
    try { s = fileURLToPath(s); } catch { /* 保持原值 */ }
  }
  return s.replace(/\\/g, '/');
}

// 按 helper.mjs 的实际位置判断安装方式：
//   npm    任意 node_modules/zcode-pro/ 下（全局安装或 nvm 的版本目录）
//   pypi   (site-packages|dist-packages)/zcode_pro/app/ 下（pip、pipx、uv tool）
//   aur    /usr/lib/zcode-pro/ 下（AUR PKGBUILD 的固定落点）
//   script share/zcode-pro/ 下（install.sh）或 AppData/Local/ZCodePro/ 下（install.ps1）
// 其他（仓库直接运行、手动拷贝到别处）返回空串，让用户自行更新。
export const SELF_INSTALL_METHODS = ['npm', 'pypi', 'aur', 'script'];

// pnpm / yarn / bun 的全局目录也含 node_modules/zcode-pro，但安装布局与 npm 不同；
// 按 npm 的 --prefix 去更新只会装到错误位置，识别到这些目录时返回空串让用户手动更新。
function isOtherNodeManagerPath(lower) {
  return /(^|\/)\.pnpm\//.test(lower)
    || /(^|\/)pnpm\/global\//.test(lower)
    || /(^|\/)yarn\/(?:data\/)?global\//.test(lower)
    || /(^|\/)\.bun\/install\/global\//.test(lower);
}

export function installMethodFromPath(input) {
  const p = toPosixPath(input);
  if (!p) return '';
  const lower = p.toLowerCase();
  if (/(^|\/)node_modules\/zcode-pro\//.test(lower)) {
    return isOtherNodeManagerPath(lower) ? '' : 'npm';
  }
  if (/(^|\/)(?:site-packages|dist-packages)\/zcode_pro\/app\//.test(lower)) return 'pypi';
  if (/^\/usr\/lib\/zcode-pro\//.test(lower)) return 'aur';
  if (/(^|\/)share\/zcode-pro\//.test(lower)) return 'script';
  if (/(^|\/)appdata\/local\/zcodepro\//.test(lower)) return 'script';
  return '';
}

// npm 全局安装前缀：POSIX 是 <prefix>/lib/node_modules/zcode-pro，Windows 是
// <prefix>/node_modules/zcode-pro。安装时带 --prefix 指回同一个前缀，避免
// PATH 上的 npm 属于另一个 Node 版本时把包装到别处。
export function npmPrefixFromPath(input) {
  const p = toPosixPath(input);
  if (!p) return '';
  const lower = p.toLowerCase();
  if (isOtherNodeManagerPath(lower)) return '';
  const segs = p.split('/');
  let idx = -1;
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i].toLowerCase() === 'node_modules') { idx = i; break; }
  }
  if (idx <= 0 || (segs[idx + 1] || '').toLowerCase() !== 'zcode-pro') return '';
  const parent = segs.slice(0, idx);
  if ((parent[parent.length - 1] || '').toLowerCase() === 'lib') parent.pop();
  let prefix = parent.join('/');
  if (!prefix && p.startsWith('/')) prefix = '/';
  return prefix;
}

// PyPI 包装后的落点：.../(site-packages|dist-packages)/zcode_pro/app/src/host/helper.mjs。
// 从路径推导所属 Python 环境的根目录和版本，用来找安装 zcode-pro 的那个解释器。
export function pypiLayoutFromPath(input) {
  const p = toPosixPath(input);
  if (!p) return null;
  const m = /^(.*?)\/(site-packages|dist-packages)\/zcode_pro\/app\//i.exec(p);
  if (!m) return null;
  const before = m[1]; // site-packages 之前：.../lib/python3.12 或 .../Lib
  const segs = before.split('/');
  const last = segs[segs.length - 1] || '';
  const isWinPath = /^[A-Za-z]:\//.test(p);
  let prefix = before;
  let pyVersion = '';
  let winPythonTag = '';
  // Windows 的 pip --user 落点是 ...\AppData\Roaming\Python\Python312\site-packages；
  // 这里的 Python312 不是解释器版本目录，真正的解释器在 LOCALAPPDATA\Programs\Python 下
  const winm = isWinPath ? /^python(\d{2,3})$/i.exec(last) : null;
  const vm = /^python(\d+(?:\.\d+)?)$/i.exec(last);
  // macOS pip --user 落点是 ~/Library/Python/3.12/lib/python/site-packages（目录名是 python 不带版本）
  const macLib = segs[segs.length - 2] || '';
  const macPrev = segs[segs.length - 3] || '';
  const macPython = !isWinPath && /^python$/i.test(last)
    && /^lib(?:64)?$/i.test(macLib)
    && /^\d+(?:\.\d+)+$/.test(macPrev);
  if (winm) {
    winPythonTag = winm[1];
  } else if (vm) {
    pyVersion = vm[1];
    prefix = segs.slice(0, -1).join('/');
    // 有些发行版用 lib64（Fedora 等）；Windows 的 Lib 也要剥掉
    if (/(^|\/)lib(?:64)?$/i.test(prefix)) prefix = prefix.replace(/\/lib(?:64)?$/i, '');
  } else if (macPython) {
    pyVersion = macPrev;
    prefix = segs.slice(0, -2).join('/');
  } else if (/(^|\/)lib(?:64)?$/i.test(before)) {
    prefix = before.replace(/\/lib(?:64)?$/i, '');
  }
  if (!prefix && p.startsWith('/')) prefix = '/';
  return {
    prefix,
    pyVersion,
    ...(winPythonTag ? { winPythonTag } : {}),
    packageRoot: `${before}/${m[2]}/zcode_pro`,
  };
}

export function normalizeVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

// 把文本里的主目录前缀替换成 ~（只匹配完整路径前缀，/home/u 不会误伤 /home/user）
export function redactHomePath(text, home) {
  const raw = String(text || '');
  const h = String(home || '').replace(/[\\/]+$/, '');
  if (!h) return raw;
  // 分隔符统一成 [\\/]，Windows 下正反斜杠混用也能命中；只替换完整路径前缀
  const pattern = [...h].map((ch) => (ch === '\\' || ch === '/'
    ? '[\\\\/]'
    : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  return raw.replace(new RegExp(pattern + '(?=$|[\\\\/])', 'gi'), '~');
}

// 当前包的安装根目录是不是当前解释器的用户级 site-packages（pip --user 场景）
export function isUserSiteInstall(packageRoot, userSite) {
  const norm = (s) => String(s || '').trim()
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\/+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  const root = norm(packageRoot);
  const site = norm(userSite);
  if (!root || !site) return false;
  return root === site || root.startsWith(site + '/');
}

// 版本号只接受数字段加可选预发布/构建后缀；用来挡住网络或文件里读到的脏值
export function isVersionString(v) {
  return /^\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/.test(String(v || '').trim());
}

// GitHub tag/Release 名称 → 纯版本号；不合版本格式返回空串
export function normalizeTagVersion(input) {
  const s = normalizeVersion(input);
  return isVersionString(s) ? s : '';
}

// Windows cmd.exe 参数引号：含空白或 cmd 元字符时用双引号包住。
// Windows 文件名不能含双引号，去掉避免破坏引号配对；% 的展开无法在命令行里可靠转义
export function quoteCmdArg(v) {
  const s = String(v);
  return /[\s"&|<>^()%!]/.test(s) ? `"${s.replace(/"/g, '')}"` : s;
}

// PyPI 解释器探测脚本的固定输出前缀：stdout 后面的 stderr 警告不能干扰解析
export const PY_PROBE_MARK = '__ZP_PY_PROBE__';

export function parsePyProbeOutput(output) {
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.startsWith(PY_PROBE_MARK)) continue;
    const rest = line.slice(PY_PROBE_MARK.length);
    const tab = rest.indexOf('\t');
    if (tab <= 0) continue;
    const tail = rest.slice(tab + 1);
    const tab2 = tail.indexOf('\t');
    const exe = rest.slice(0, tab).trim();
    if (!exe) continue;
    const out = { exe, file: (tab2 >= 0 ? tail.slice(0, tab2) : tail).trim() };
    if (tab2 >= 0) out.userSite = tail.slice(tab2 + 1).trim();
    return out;
  }
  return null;
}

// 数字段比较：1.15.0-2（AUR 的 pkgver-pkgrel）按 [1,15,0,2] 比较，
// 这样只升 pkgrel 的修复也会被识别为可更新。
export function versionParts(version) {
  const s = normalizeVersion(version);
  const m = /^(\d+(?:\.\d+)*)(?:-(\d+))?/.exec(s);
  if (!m) return null;
  const parts = m[1].split('.').map((n) => Number(n));
  if (m[2] !== undefined) parts.push(Number(m[2]));
  return parts;
}

export function compareVersions(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(latest, current) {
  const l = normalizeVersion(latest);
  const c = normalizeVersion(current);
  // 非法版本号不能当成“比当前新”，否则包管理器/GitHub 返回脏值时两边都显示可更新
  if (!isVersionString(l) || !isVersionString(c)) return false;
  const cmp = compareVersions(l, c);
  return cmp !== null && cmp > 0;
}

// pip index versions 输出里的第一项是最新版本
export function parsePipLatestVersion(output) {
  const m = /Available versions:\s*([^\s,]+)/i.exec(String(output || ''));
  const v = m ? m[1].trim() : '';
  return isVersionString(v) ? v : '';
}

// npm view <pkg> version 通常只输出一行版本号；兼容前面带警告行
export function parseNpmVersion(output) {
  const lines = String(output || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(lines[i]);
    if (m) return m[1];
  }
  return '';
}

// pacman -Q zcode-pro 输出 "zcode-pro 1.15.0-1"
export function parsePacmanVersion(output) {
  const m = /^\s*zcode-pro\s+(\S+)/m.exec(String(output || ''));
  return m ? m[1].trim() : '';
}

// AUR RPC 返回 {"results":[{"Version":"1.15.0-1","Name":"zcode-pro"}]}
export function parseAurVersion(body) {
  try {
    const v = JSON.parse(String(body || ''))?.results?.[0]?.Version;
    const s = String(v ?? '').trim();
    return isVersionString(s) ? s : '';
  } catch { return ''; }
}
