// 宠物市场（codex-pets.net 与 petdex.dev 两个来源）与本地宠物导入/删除。
// 网络请求走 Node fetch（无代理）或 curl（有代理）；测试可注入 fetchImpl。

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { findCurl } from './webdav.mjs';
import { extractZip } from './pet-electron.mjs';
import { listPetPacks, readPackDir, PET_ID_RE, BUILTIN_PET_ID, BUILTIN_PETS_DIR } from './pet-pack.mjs';

export const MARKET_BASE = 'https://codex-pets.net';
// petdex.dev：对方在仓库 README 里写给第三方客户端用的稳定接口是清单接口（一次返回全部已收录宠物），
// 所以搜索、筛选、排序、翻页都按清单在本地做，清单缓存 30 分钟。
// 两个站上有同名但不是同一只的宠物（比如 clawd），petdex 的 id 一律加前缀 pd- 和 codex-pets.net 的区分开。
export const PETDEX_BASE = 'https://petdex.dev';
export const PETDEX_ASSET_HOST = 'assets.petdex.dev';
export const PETDEX_ID_PREFIX = 'pd-';
const PETDEX_MANIFEST_URL = `${PETDEX_BASE}/api/manifest/v2`;
const PETDEX_MANIFEST_TTL_MS = 30 * 60_000;
const PETDEX_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
const PETDEX_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PETDEX_KINDS = new Set(['character', 'creature', 'object']);
// 请求 petdex.dev 时带上自己的标识，方便对方在访问日志里认出 zcode-pro
const PETDEX_UA = { 'User-Agent': 'zcode-pro pet-market' };
const PETDEX_JSON_HEADERS = { ...PETDEX_UA, Accept: 'application/json' };
const petdexManifestCache = { at: 0, pets: null, promise: null };
const MAX_SPRITE_BYTES = 16 * 1024 * 1024;
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const MAX_MARKET_IMAGE_BYTES = 2 * 1024 * 1024;
const MARKET_IMAGE_CACHE_MAX = 64;
// 海报图只从两个市场来源的域名取
const MARKET_IMAGE_HOSTS = new Set(['codex-pets.net', PETDEX_ASSET_HOST]);
const marketImageCache = new Map();
// 精灵图规格：宽固定 1536、每帧行高 208（图高必须是 208 的整数倍）；行数 9 是 v1、11 是 v2
const SPRITE_WIDTH = 1536;
const SPRITE_ROW_HEIGHT = 208;
const SPRITE_V1_ROWS = 9;
const SPRITE_V2_ROWS = 11;

function proxyEnv(proxyUrl) {
  if (!proxyUrl) {
    return {
      HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
      ALL_PROXY: '', all_proxy: '', NO_PROXY: '', no_proxy: '',
    };
  }
  return { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl };
}

function curlBuffer(url, { proxyUrl, timeoutMs, maxBytes, headers = {} }) {
  return new Promise((resolveBuf, rejectBuf) => {
    const curl = findCurl();
    if (!curl) {
      rejectBuf(new Error('未找到 curl，无法使用代理'));
      return;
    }
    const args = [
      '-fsSL',
      '--connect-timeout', '15',
      '--max-time', String(Math.max(5, Math.ceil(timeoutMs / 1000))),
    ];
    for (const [k, v] of Object.entries(headers)) if (v) args.push('-H', `${k}: ${v}`);
    // 用 -- 结束选项解析：地址即使是外部传进来的，也不会被 curl 当成命令行选项
    args.push('--', url);
    const child = spawn(curl, args, {
      env: { ...process.env, ...proxyEnv(proxyUrl) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks = [];
    let size = 0;
    let settled = false;
    let stderr = '';
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectBuf(err);
      else resolveBuf(buf);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error('请求超时'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error('响应内容过大'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) {
        finish(null, Buffer.concat(chunks));
        return;
      }
      const tail = stderr.trim().split(/\r?\n/).filter(Boolean).pop() || `curl 退出码 ${code ?? '?'}`;
      finish(new Error(tail));
    });
  });
}

export async function fetchBuffer(url, {
  proxyUrl = '',
  timeoutMs = 25_000,
  maxBytes = MAX_SPRITE_BYTES,
  headers = {},
  fetchImpl,
} = {}) {
  if (fetchImpl) {
    const res = await fetchImpl(url, { headers });
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > maxBytes) throw new Error('响应内容过大');
    return buf;
  }
  if (proxyUrl) return curlBuffer(url, { proxyUrl, timeoutMs, maxBytes, headers });
  // 直连时 Node 自带的连接逻辑（先试一个地址族再试另一个）每个地址只等 250 毫秒，握手稍慢就会整体报
  // ETIMEDOUT（实测到 petdex.dev 的握手约 240 毫秒，时好时坏）。连不上且失败得快的请求重试两次；
  // 等满超时才失败的、或者对方返回错误的，不重试。
  const attempts = 3;
  for (let i = 1; ; i++) {
    const started = Date.now();
    try {
      return await fetchDirect(url, { timeoutMs, maxBytes, headers });
    } catch (err) {
      if (i >= attempts || Date.now() - started >= QUICK_CONNECT_FAIL_MS || !isConnectError(err)) throw err;
      await new Promise((r) => setTimeout(r, 300 * i));
    }
  }
}

const QUICK_CONNECT_FAIL_MS = 5000;
const CONNECT_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

// Node 的 fetch 把真正的网络错误放在 cause 里，多地址失败时 cause 是 AggregateError，每个地址一个 error
function isConnectError(err) {
  const queue = [err];
  while (queue.length) {
    const e = queue.shift();
    if (!e || typeof e !== 'object') continue;
    if (typeof e.code === 'string' && CONNECT_ERROR_CODES.has(e.code)) return true;
    if (e.cause) queue.push(e.cause);
    if (Array.isArray(e.errors)) queue.push(...e.errors);
  }
  return false;
}

async function fetchDirect(url, { timeoutMs, maxBytes, headers }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length')) || 0;
    if (len > maxBytes) throw new Error('响应内容过大');
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > maxBytes) throw new Error('响应内容过大');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson(url, opts = {}) {
  const buf = await fetchBuffer(url, { ...opts, maxBytes: opts.maxBytes || 2 * 1024 * 1024 });
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('返回内容不是有效 JSON');
  }
}

// 市场列表的海报图由宿主经市场代理取回，转成 data URL 给设置页：
// 设置页直接加载 codex-pets.net 的远程图片时既不走代理，也会被页面 CSP 拦住。
export async function fetchMarketImage({ url = '', proxyUrl = '', fetchImpl } = {}) {
  const raw = String(url || '').trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('图片地址无效');
  }
  if (parsed.protocol !== 'https:' || !MARKET_IMAGE_HOSTS.has(parsed.hostname)) {
    throw new Error('图片地址无效');
  }
  const key = parsed.toString();
  if (marketImageCache.has(key)) return marketImageCache.get(key);
  const buf = await fetchBuffer(key, {
    proxyUrl,
    fetchImpl,
    timeoutMs: 20_000,
    maxBytes: MAX_MARKET_IMAGE_BYTES,
  });
  const kind = detectImage(buf);
  if (kind !== 'png' && kind !== 'webp') throw new Error('图片格式不支持');
  const result = { dataUrl: `data:image/${kind};base64,${buf.toString('base64')}`, bytes: buf.length };
  if (marketImageCache.size >= MARKET_IMAGE_CACHE_MAX) {
    const oldest = marketImageCache.keys().next().value;
    marketImageCache.delete(oldest);
  }
  marketImageCache.set(key, result);
  return result;
}

function rowsFromAtlasSize(size) {
  const m = /^(\d+)x(\d+)$/i.exec(String(size || ''));
  if (!m) return 0;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w !== SPRITE_WIDTH || h % SPRITE_ROW_HEIGHT !== 0) return 0;
  return h / SPRITE_ROW_HEIGHT;
}

export function normalizeMarketPet(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!PET_ID_RE.test(id)) return null;
  let rows = rowsFromAtlasSize(raw.validationReport && raw.validationReport.atlasSize);
  if (!rows) {
    const n = Number(raw.spriteVersionNumber);
    rows = n === 2 ? SPRITE_V2_ROWS : SPRITE_V1_ROWS;
  }
  return {
    id,
    // 外部返回的显示名只认字符串，其他类型退回 id（和描述等字段的处理一致）
    displayName: (typeof raw.displayName === 'string' ? raw.displayName.trim().slice(0, 80) : '') || id,
    description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 500) : '',
    kind: typeof raw.kind === 'string' ? raw.kind : '',
    // 作者名、喜欢数：设置页卡片的第二行要显示；petdex.dev 的作者在 parsePetdexManifest 里另填
    author: typeof raw.ownerName === 'string' ? raw.ownerName.trim().slice(0, 60) : '',
    likeCount: Number(raw.likeCount) || 0,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string').slice(0, 12) : [],
    spriteUrl: typeof raw.spritesheetUrl === 'string' ? raw.spritesheetUrl : '',
    posterUrl: typeof raw.posterUrl === 'string' ? raw.posterUrl : '',
    // 这只宠物在来源网站上的网页（站点的宠物页是 /#/pets/<id>），设置页点名称时打开
    pageUrl: `${MARKET_BASE}/#/pets/${encodeURIComponent(id)}`,
    spriteRows: rows,
    spriteVersionNumber: rows >= SPRITE_V2_ROWS ? 2 : 1,
    viewCount: Number(raw.viewCount) || 0,
    downloadCount: Number(raw.downloadCount) || 0,
    uploadedAt: typeof raw.uploadedAt === 'string' ? raw.uploadedAt : '',
  };
}

const RANDOM_TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;

export async function searchMarket({
  q = '',
  kind = '',
  // 排序取值和站点一致：new（最新）、popular（最多点赞）、views（最多浏览）、
  // discussed（最多讨论）、random（随机）
  sort = '',
  random = '',
  page = 1,
  pageSize = 24,
  proxyUrl = '',
  fetchImpl,
  // 来源：留空或 codex 是 codex-pets.net，petdex 是 petdex.dev（按清单在本地筛）
  source = '',
  now,
} = {}) {
  if (source === 'petdex') return searchPetdexMarket({ q, kind, sort, random, page, pageSize, proxyUrl, fetchImpl, now });
  const url = new URL(MARKET_BASE + '/api/pets');
  if (String(q || '').trim()) url.searchParams.set('q', String(q).trim().slice(0, 100));
  if (String(kind || '').trim()) url.searchParams.set('kind', String(kind).trim().slice(0, 30));
  const sortKey = String(sort || '').trim().slice(0, 30);
  if (sortKey) url.searchParams.set('sort', sortKey);
  // 随机排序和站点一样只取第 1 页，并带一个每次不同的 random 值，否则会反复拿到同一批
  const isRandom = sortKey === 'random';
  // 每页条数先取整并限制在 1~50，下面回给调用方的每页条数、总页数兜底都用这个值，
  // 避免传进来的 0 或负数把总页数算成 Infinity
  const size = Math.min(50, Math.max(1, Math.round(Number(pageSize) || 24)));
  url.searchParams.set('page', String(isRandom ? 1 : Math.max(1, Math.round(Number(page) || 1))));
  url.searchParams.set('pageSize', String(size));
  if (isRandom) {
    const token = String(random || '').trim();
    url.searchParams.set('random', RANDOM_TOKEN_RE.test(token) ? token : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  }
  const data = await fetchJson(url.toString(), { proxyUrl, fetchImpl });
  if (!data || typeof data !== 'object') throw new Error('市场返回格式不正确');
  const pets = Array.isArray(data.pets) ? data.pets.map(normalizeMarketPet).filter(Boolean) : [];
  return {
    pets,
    page: Number(data.page) || 1,
    pageSize: Number(data.pageSize) || size,
    total: Number(data.total) || pets.length,
    totalPages: Number(data.totalPages) || Math.max(1, Math.ceil((Number(data.total) || pets.length) / size)),
  };
}

// —— petdex.dev 来源 ——

// 名称排序跟随宿主进程的系统语言：中文系统里中文名按拼音排在前面，其他语言系统里拉丁名排在前面
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function petdexIdToSlug(id) {
  const s = String(id || '');
  if (!s.startsWith(PETDEX_ID_PREFIX)) return '';
  const slug = s.slice(PETDEX_ID_PREFIX.length);
  return PETDEX_SLUG_RE.test(slug) ? slug : '';
}

// 清单里的文件地址、安装接口返回的地址都必须落在对方的资源域名上，别的域名一律不下载
function petdexAssetUrl(raw, assetBase = `https://${PETDEX_ASSET_HOST}`) {
  try {
    const u = new URL(String(raw || ''), assetBase);
    if (u.protocol !== 'https:' || u.hostname !== PETDEX_ASSET_HOST) return '';
    return u.toString();
  } catch {
    return '';
  }
}

// 清单有两种格式：v2 紧凑格式（每只宠物是一个数组，列名在 fields 里）和旧的对象数组格式。
// 返回的宠物已按名称排好序，清单里没有的描述、点赞数等留空。
export function parsePetdexManifest(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pets)) throw new Error('petdex.dev 清单格式不正确');
  const assetBase = typeof raw.assetBase === 'string' && raw.assetBase
    ? raw.assetBase.replace(/\/+$/, '')
    : `https://${PETDEX_ASSET_HOST}`;
  const fields = Array.isArray(raw.fields) && raw.fields.length ? raw.fields : null;
  const out = [];
  for (const entry of raw.pets) {
    let e = null;
    if (fields) {
      if (!Array.isArray(entry)) continue;
      // 列名是外部清单给的，用无原型对象接收，防止列名叫 __proto__ 时赋值改到原型
      e = Object.create(null);
      fields.forEach((name, i) => { e[name] = entry[i]; });
    } else if (entry && typeof entry === 'object') {
      e = entry;
    }
    if (!e) continue;
    const slug = typeof e.slug === 'string' ? e.slug.trim() : '';
    if (!PETDEX_SLUG_RE.test(slug)) continue;
    const spriteUrl = petdexAssetUrl(e.spritesheet ?? e.spritesheetUrl, assetBase);
    if (!spriteUrl) continue;
    const pet = normalizeMarketPet({
      id: PETDEX_ID_PREFIX + slug,
      displayName: typeof e.displayName === 'string' ? e.displayName : '',
      kind: typeof e.kind === 'string' ? e.kind : '',
      spritesheetUrl: spriteUrl,
      posterUrl: `${assetBase}/pets/${encodeURIComponent(slug)}/preview.webp`,
      spriteVersionNumber: e.spriteVersionNumber === 2 ? 2 : 1,
    });
    if (!pet) continue;
    pet.author = typeof e.submittedBy === 'string' ? e.submittedBy.trim().slice(0, 60) : '';
    // petdex.dev 每只宠物也有网页，地址按 slug 拼
    pet.pageUrl = `${PETDEX_BASE}/pets/${encodeURIComponent(slug)}`;
    // petdex.dev 的预览图是精灵图的一整行：6 帧（每帧 192×208）左右拼成的 1152×208 长条，不是方图。
    // 设置页按这个标记只取第一帧当缩略图
    pet.posterLayout = 'row';
    out.push(pet);
  }
  if (!out.length) throw new Error('petdex.dev 清单里没有可用的宠物');
  // 排序同名时再比 id，返回 -1 / 0 / 1
  out.sort((a, b) => nameCollator.compare(a.displayName, b.displayName) || ((a.id > b.id) - (a.id < b.id)));
  return out;
}

// 并发请求共用同一次下载；过期后下一次调用重新取
export async function getPetdexManifest({ proxyUrl = '', fetchImpl, now = Date.now } = {}) {
  if (petdexManifestCache.pets && now() - petdexManifestCache.at < PETDEX_MANIFEST_TTL_MS) return petdexManifestCache.pets;
  if (!petdexManifestCache.promise) {
    petdexManifestCache.promise = (async () => {
      try {
        const buf = await fetchBuffer(PETDEX_MANIFEST_URL, {
          proxyUrl,
          fetchImpl,
          timeoutMs: 40_000,
          maxBytes: PETDEX_MANIFEST_MAX_BYTES,
          headers: PETDEX_JSON_HEADERS,
        });
        let data;
        try {
          data = JSON.parse(buf.toString('utf8'));
        } catch {
          throw new Error('返回内容不是有效 JSON');
        }
        const pets = parsePetdexManifest(data);
        petdexManifestCache.pets = pets;
        petdexManifestCache.at = now();
        return pets;
      } finally {
        petdexManifestCache.promise = null;
      }
    })();
  }
  return petdexManifestCache.promise;
}

export function resetPetdexManifestCache() {
  petdexManifestCache.at = 0;
  petdexManifestCache.pets = null;
  petdexManifestCache.promise = null;
}

// 随机排序按 random 值定死顺序：同一个值翻页时前后一致，“换一批”换个值就是新的一批
function seededShuffle(list, seed) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let a = h || 1;
  const rand = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const items = list.slice();
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export async function searchPetdexMarket({
  q = '',
  kind = '',
  sort = '',
  random = '',
  page = 1,
  pageSize = 24,
  proxyUrl = '',
  fetchImpl,
  now,
} = {}) {
  const all = await getPetdexManifest({ proxyUrl, fetchImpl, now });
  let items = all;
  if (kind && PETDEX_KINDS.has(kind)) items = items.filter((p) => p.kind === kind);
  // 清单里只有名称和 slug 可搜：中英文名称都按包含匹配
  const needle = String(q || '').trim().toLowerCase().slice(0, 100);
  if (needle) {
    items = items.filter((p) => (p.displayName || '').toLowerCase().includes(needle) || petdexIdToSlug(p.id).includes(needle));
  }
  // 除了随机都按名称排（清单读进来时已经排好，筛选不会打乱顺序）
  if (String(sort || '').trim() === 'random') {
    const token = String(random || '').trim();
    items = seededShuffle(items, RANDOM_TOKEN_RE.test(token) ? token : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  }
  const size = Math.min(50, Math.max(1, Math.round(Number(pageSize) || 24)));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const pageNo = Math.min(totalPages, Math.max(1, Math.round(Number(page) || 1)));
  return { pets: items.slice((pageNo - 1) * size, pageNo * size), page: pageNo, pageSize: size, total, totalPages };
}

// 清单是个约 1MB 的静态文件，这里只测 petdex.dev 通不通，不下载清单
async function testPetdexMarket({ proxyUrl = '', fetchImpl } = {}) {
  const started = Date.now();
  try {
    const buf = await fetchBuffer(`${PETDEX_BASE}/robots.txt`, {
      proxyUrl,
      fetchImpl,
      timeoutMs: 15_000,
      maxBytes: 64 * 1024,
      headers: PETDEX_UA,
    });
    if (!buf.length) throw new Error('返回内容为空');
    return { ok: true, latencyMs: Date.now() - started, error: '' };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: String(err?.message || err).slice(0, 200) };
  }
}

// source 留空时两个来源都测；报错时带上是哪个来源连不上
export async function testMarket({ proxyUrl = '', fetchImpl, source = '' } = {}) {
  const results = [];
  if (source !== 'petdex') {
    const r = await testCodexMarket({ proxyUrl, fetchImpl });
    results.push({ name: 'codex-pets.net', ...r });
  }
  if (source !== 'codex') {
    const r = await testPetdexMarket({ proxyUrl, fetchImpl });
    results.push({ name: 'petdex.dev', ...r });
  }
  const bad = results.find((r) => !r.ok);
  return {
    ok: !bad,
    latencyMs: results.reduce((sum, r) => sum + (r.latencyMs || 0), 0),
    error: bad ? `${bad.name}: ${bad.error}` : '',
    proxyUsed: proxyUrl || '',
  };
}

async function testCodexMarket({ proxyUrl = '', fetchImpl } = {}) {
  const started = Date.now();
  try {
    const buf = await fetchBuffer(`${MARKET_BASE}/api/pets?pageSize=1`, {
      proxyUrl,
      fetchImpl,
      timeoutMs: 15_000,
      maxBytes: 2 * 1024 * 1024,
    });
    JSON.parse(buf.toString('utf8'));
    return { ok: true, latencyMs: Date.now() - started, error: '', proxyUsed: proxyUrl || '' };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: String(err?.message || err).slice(0, 200), proxyUsed: proxyUrl || '' };
  }
}

export function detectImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'zip';
  return null;
}

export function imageSize(buf) {
  const kind = detectImage(buf);
  try {
    if (kind === 'png' && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (kind === 'webp' && buf.length >= 30) {
      const chunk = buf.slice(12, 16).toString('ascii');
      if (chunk === 'VP8X') {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8L' && buf[20] === 0x2f) {
        const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
        const w = 1 + (((b1 & 0x3f) << 8) | b0);
        const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width: w, height: h };
      }
      if (chunk === 'VP8 ' && buf.length >= 30) {
        const w = buf.readUInt16LE(26) & 0x3fff;
        const h = buf.readUInt16LE(28) & 0x3fff;
        return { width: w, height: h };
      }
    }
  } catch { /* 损坏的图片头 */ }
  return null;
}

function isBuiltinId(id) {
  return id === BUILTIN_PET_ID || existsSync(join(BUILTIN_PETS_DIR, id));
}

function packRoots(homeDir) {
  return [resolve(join(homeDir, '.petdex', 'pets')), resolve(join(homeDir, '.codex', 'pets'))];
}

function nextUploadId() {
  const nanos = BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
  return 'uploaded-' + nanos.toString(16).padStart(16, '0').slice(-16);
}

function writePackAtomic(root, id, writes) {
  const dest = join(root, id);
  const tmp = join(root, `.${id}.tmp-${process.pid}-${Date.now().toString(36)}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    for (const w of writes) w(tmp);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(tmp, dest);
    return dest;
  } catch (err) {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export async function downloadMarketPet({ id, homeDir, proxyUrl = '', fetchImpl } = {}) {
  const petId = String(id || '').trim();
  if (!PET_ID_RE.test(petId)) throw new Error('非法的宠物 id');
  if (isBuiltinId(petId)) throw new Error('内置宠物不能覆盖');
  if (petdexIdToSlug(petId)) return downloadPetdexPet({ petId, homeDir, proxyUrl, fetchImpl });
  const detailRaw = await fetchJson(`${MARKET_BASE}/api/pets/${encodeURIComponent(petId)}`, { proxyUrl, fetchImpl });
  const rawPet = detailRaw && detailRaw.pet && typeof detailRaw.pet === 'object' ? detailRaw.pet : detailRaw;
  const pet = normalizeMarketPet({ ...rawPet, id: petId });
  if (!pet || !pet.spriteUrl) throw new Error('该宠物没有可下载的精灵图');
  if (!/^https:\/\//i.test(pet.spriteUrl)) throw new Error('精灵图地址无效');
  const sprite = await fetchBuffer(pet.spriteUrl, { proxyUrl, fetchImpl, maxBytes: MAX_SPRITE_BYTES });
  const ext = detectImage(sprite);
  if (ext !== 'png' && ext !== 'webp') throw new Error('下载到的精灵图不是 PNG / WebP');
  const fileName = `spritesheet.${ext}`;
  const root = join(homeDir, '.petdex', 'pets');
  mkdirSync(root, { recursive: true });
  writePackAtomic(root, pet.id, [
    (dir) => {
      writeFileSync(join(dir, fileName), sprite);
      writeFileSync(join(dir, 'pet.json'), JSON.stringify({
        id: pet.id,
        displayName: pet.displayName,
        description: pet.description,
        spritesheetPath: fileName,
        spriteVersionNumber: pet.spriteVersionNumber,
      }, null, 2) + '\n');
    },
  ]);
  return { id: pet.id, displayName: pet.displayName, description: pet.description, source: 'petdex' };
}

// petdex.dev 的安装接口返回 pet.json 和精灵图两个文件的地址（和它命令行工具 `petdex install` 用的是同一个，
// 会给作者记一次安装）。写进本地的 pet.json 把 id 换成带 pd- 前缀的，和另一个来源的同名宠物区分开。
async function downloadPetdexPet({ petId, homeDir, proxyUrl, fetchImpl }) {
  const slug = petdexIdToSlug(petId);
  const infoRaw = await fetchJson(`${PETDEX_BASE}/api/install-pet/${encodeURIComponent(slug)}`, { proxyUrl, fetchImpl, headers: PETDEX_JSON_HEADERS });
  const info = infoRaw && infoRaw.ok === true && infoRaw.pet && typeof infoRaw.pet === 'object' ? infoRaw.pet : null;
  if (!info || info.slug !== slug) throw new Error('petdex.dev 上没有找到这只宠物');
  const spriteUrl = petdexAssetUrl(info.spritesheetUrl);
  const petJsonUrl = petdexAssetUrl(info.petJsonUrl);
  if (!spriteUrl || !petJsonUrl) throw new Error('宠物文件地址无效');
  const metaRaw = await fetchJson(petJsonUrl, { proxyUrl, fetchImpl, headers: PETDEX_JSON_HEADERS });
  const meta = metaRaw && typeof metaRaw === 'object' && !Array.isArray(metaRaw) ? metaRaw : {};
  const sprite = await fetchBuffer(spriteUrl, { proxyUrl, fetchImpl, maxBytes: MAX_SPRITE_BYTES, headers: PETDEX_UA });
  const ext = detectImage(sprite);
  if (ext !== 'png' && ext !== 'webp') throw new Error('下载到的精灵图不是 PNG / WebP');
  const fileName = `spritesheet.${ext}`;
  // 行数按实际图片高度算：清单里标的版本和文件不一定一致
  const size = imageSize(sprite);
  const rows = size && size.width === SPRITE_WIDTH && size.height % SPRITE_ROW_HEIGHT === 0 ? Math.round(size.height / SPRITE_ROW_HEIGHT) : 0;
  // 显示名和描述只认字符串，对象、数字等其他类型不当显示名用
  const metaName = typeof meta.displayName === 'string' ? meta.displayName : '';
  const infoName = typeof info.displayName === 'string' ? info.displayName : '';
  const displayName = (metaName || infoName).trim().slice(0, 80) || petId;
  const description = typeof meta.description === 'string' ? meta.description.trim().slice(0, 500) : '';
  const root = join(homeDir, '.petdex', 'pets');
  mkdirSync(root, { recursive: true });
  writePackAtomic(root, petId, [
    (dir) => {
      writeFileSync(join(dir, fileName), sprite);
      writeFileSync(join(dir, 'pet.json'), JSON.stringify({
        id: petId,
        displayName,
        description,
        spritesheetPath: fileName,
        spriteVersionNumber: rows >= SPRITE_V2_ROWS ? 2 : 1,
      }, null, 2) + '\n');
    },
  ]);
  return { id: petId, displayName, description, source: 'petdex' };
}

function dirHasManifest(dir) {
  return existsSync(join(dir, 'pet.json')) || existsSync(join(dir, 'manifest.json')) || existsSync(join(dir, 'meta.json'));
}

function findExtractedPackDir(root) {
  if (dirHasManifest(root)) {
    const pack = readPackDir(root, 'petdex');
    if (pack) return { dir: root, pack };
  }
  let entries = [];
  try { entries = readdirSync(root); } catch { /* ignore */ }
  for (const name of entries) {
    const dir = join(root, name);
    if (!dirHasManifest(dir)) continue;
    const pack = readPackDir(dir, 'petdex');
    if (pack) return { dir, pack };
  }
  return null;
}

export async function importPetFile({ fileName = '', dataBase64 = '', homeDir } = {}) {
  if (typeof dataBase64 !== 'string' || !dataBase64.trim()) throw new Error('导入内容为空');
  let buf;
  try {
    buf = Buffer.from(dataBase64, 'base64');
  } catch {
    throw new Error('导入内容不是有效的 base64');
  }
  if (!buf.length) throw new Error('导入内容为空');
  if (buf.length > MAX_IMPORT_BYTES) throw new Error('导入文件过大');
  const kind = detectImage(buf);
  if (!kind) throw new Error('不支持的文件格式（仅支持 PNG、WebP 或宠物包 zip）');
  const root = join(homeDir, '.petdex', 'pets');
  mkdirSync(root, { recursive: true });
  const existing = listPetPacks({ home: homeDir });
  if (kind === 'zip') {
    const tmp = mkdtempSync(join(tmpdir(), 'zcodepro-pet-zip-'));
    try {
      await extractZipBuf(buf, tmp);
      const found = findExtractedPackDir(tmp);
      if (!found) throw new Error('压缩包内没有找到宠物描述文件（pet.json / manifest.json / meta.json）');
      const { dir, pack } = found;
      if (isBuiltinId(pack.id) || existing.some((p) => p.id === pack.id)) throw new Error('已经存在同 id 的宠物');
      const relSprite = relative(dir, pack.spritesheetPath).split(sep).join('/');
      writePackAtomic(root, pack.id, [
        (dest) => {
          for (const name of readdirSync(dir)) {
            if (name === 'pet.json') continue;
            cpSync(join(dir, name), join(dest, name), { recursive: true });
          }
          const normalized = {
            id: pack.id,
            displayName: pack.displayName,
            description: pack.description,
            spritesheetPath: relSprite,
          };
          if (pack.spriteVersionNumber) normalized.spriteVersionNumber = pack.spriteVersionNumber;
          writeFileSync(join(dest, 'pet.json'), JSON.stringify(normalized, null, 2) + '\n');
        },
      ]);
      return { id: pack.id, displayName: pack.displayName, description: pack.description, source: 'petdex' };
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  const size = imageSize(buf);
  if (!size || size.width !== SPRITE_WIDTH || size.height < SPRITE_ROW_HEIGHT || size.height % SPRITE_ROW_HEIGHT !== 0) {
    throw new Error('精灵图尺寸需为 1536 宽、208 的整数倍（如 1536×1872 或 1536×2288）');
  }
  const baseName = String(fileName || '').replace(/^.*[\\/]/, '').replace(/\.(png|webp)$/i, '').trim() || 'pet';
  let id = nextUploadId();
  for (let i = 0; i < 5 && (existing.some((p) => p.id === id) || existsSync(join(root, id))); i++) id = nextUploadId();
  // 重试后仍撞上已有 id 就不再往下写：写包时会先删同名目录，硬写会把已有宠物覆盖掉
  if (existing.some((p) => p.id === id) || existsSync(join(root, id))) throw new Error('已经存在同 id 的宠物');
  const spriteFile = `spritesheet.${kind}`;
  const rows = size.height / SPRITE_ROW_HEIGHT;
  writePackAtomic(root, id, [
    (dir) => {
      writeFileSync(join(dir, spriteFile), buf);
      writeFileSync(join(dir, 'pet.json'), JSON.stringify({
        id,
        displayName: baseName.slice(0, 80),
        description: '',
        spritesheetPath: spriteFile,
        spriteVersionNumber: rows >= SPRITE_V2_ROWS ? 2 : 1,
      }, null, 2) + '\n');
    },
  ]);
  return { id, displayName: baseName.slice(0, 80), description: '', source: 'petdex' };
}

async function extractZipBuf(buf, destDir) {
  const tmpZip = join(destDir, '.pack.zip');
  writeFileSync(tmpZip, buf);
  try {
    await extractZip(tmpZip, join(destDir, 'content'));
  } finally {
    try { rmSync(tmpZip, { force: true }); } catch { /* ignore */ }
  }
  const content = join(destDir, 'content');
  // 把 content 下的内容移到 destDir 根下，调用方按 destDir 查找
  try {
    for (const name of readdirSync(content)) {
      renameSync(join(content, name), join(destDir, name));
    }
    rmSync(content, { recursive: true, force: true });
  } catch { /* ignore */ }
}

export function deletePet({ id, homeDir } = {}) {
  const petId = String(id || '').trim();
  if (!PET_ID_RE.test(petId)) throw new Error('非法的宠物 id');
  const packs = listPetPacks({ home: homeDir });
  const pack = packs.find((p) => p.id === petId);
  if (!pack) throw new Error('没有找到这只宠物');
  if (pack.source === 'builtin') throw new Error('内置宠物不能删除');
  const roots = packRoots(homeDir);
  const dir = resolve(pack.dir || '');
  const inRoot = roots.some((root) => dir !== root && dir.startsWith(root + sep));
  if (!inRoot) throw new Error('宠物目录不在可删除范围内');
  rmSync(dir, { recursive: true, force: true });
  return true;
}
