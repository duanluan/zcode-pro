// Electron 运行环境：按平台下载压缩包、解压到数据目录，供宠物进程使用。
// 压缩包自带文件权限与符号链接，这里用 Node 自带的流式解压，不依赖系统 unzip/tar。

import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, mkdirSync, openSync, closeSync, readSync, readFileSync, fstatSync, renameSync, rmSync, statSync, symlinkSync, chmodSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, inflateRawSync } from 'node:zlib';
import { findCurl } from './webdav.mjs';
import { normalizePetLocale, petIsZh } from './pet-i18n.mjs';

export const ELECTRON_VERSION = '45.5.0';

const ARCH_NAMES = {
  x64: 'x64',
  arm64: 'arm64',
  arm: 'armv7l',
  ia32: 'ia32',
};

export function electronArtifact(platform = process.platform, arch = process.arch) {
  const archName = ARCH_NAMES[arch];
  if (!archName) throw new Error(`不支持的 CPU 架构：${arch}`);
  if (!['win32', 'darwin', 'linux'].includes(platform)) throw new Error(`不支持的系统：${platform}`);
  const fileName = `electron-v${ELECTRON_VERSION}-${platform}-${archName}.zip`;
  return { version: ELECTRON_VERSION, platform, arch: archName, fileName };
}

export function electronExeRelPath(platform = process.platform) {
  if (platform === 'win32') return 'electron.exe';
  if (platform === 'darwin') return join('Electron.app', 'Contents', 'MacOS', 'Electron');
  return 'electron';
}

export function electronDir(dataRoot) {
  return join(dataRoot, 'desktop-pet', 'electron');
}

export function electronExePath(dataRoot, platform = process.platform) {
  return join(electronDir(dataRoot), electronExeRelPath(platform));
}

export function electronSourceOrder(locale) {
  return petIsZh(locale) ? ['npmmirror', 'github'] : ['github', 'npmmirror'];
}

export function downloadSources(locale, proxyUrl = '', platform = process.platform, arch = process.arch) {
  const { fileName, version } = electronArtifact(platform, arch);
  const urls = {
    github: `https://github.com/electron/electron/releases/download/v${version}/${fileName}`,
    npmmirror: `https://npmmirror.com/mirrors/electron/${version}/${fileName}`,
  };
  return electronSourceOrder(normalizePetLocale(locale)).map((id) => ({
    id,
    url: urls[id],
    proxyUrl: id === 'github' ? (proxyUrl || '') : '',
  }));
}

function isFileNonEmpty(file) {
  try {
    const st = statSync(file);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function isElectronReady(dataRoot, platform) {
  const exe = electronExePath(dataRoot, platform);
  if (!isFileNonEmpty(exe)) return false;
  try {
    const text = readFileSync(join(electronDir(dataRoot), 'version'), 'utf8').trim();
    if (text && !text.startsWith(ELECTRON_VERSION)) return false;
  } catch { /* 没有 version 文件就按可执行文件判断 */ }
  return true;
}

function proxyEnv(proxyUrl) {
  if (!proxyUrl) {
    return {
      HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
      ALL_PROXY: '', all_proxy: '', NO_PROXY: '', no_proxy: '',
    };
  }
  return { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl };
}

function curlTotalBytes(url, proxyUrl, timeoutMs) {
  const curl = findCurl();
  if (!curl) return Promise.resolve(0);
  return new Promise((resolveTotal) => {
    let out = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolveTotal(v);
    };
    const child = spawn(curl, ['-sIL', '--connect-timeout', '15', '--max-time', String(Math.max(5, Math.ceil(timeoutMs / 1000)))], {
      env: { ...process.env, ...proxyEnv(proxyUrl) },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(0);
    }, Math.min(timeoutMs, 20_000));
    timer.unref?.();
    child.stdout.on('data', (d) => { out += d.toString('utf8'); if (out.length > 65536) out = out.slice(-65536); });
    child.on('error', () => { clearTimeout(timer); finish(0); });
    child.on('close', () => {
      clearTimeout(timer);
      const matches = [...out.matchAll(/^content-length:\s*(\d+)\s*$/gim)];
      const last = matches.length ? Number(matches[matches.length - 1][1]) : 0;
      finish(Number.isFinite(last) && last > 0 ? last : 0);
    });
  });
}

async function downloadWithCurl({ url, dest, proxyUrl, onProgress, timeoutMs, signal }) {
  const curl = findCurl();
  const stderrChunks = [];
  const total = await curlTotalBytes(url, proxyUrl, timeoutMs).catch(() => 0);
  return new Promise((resolveDownload, rejectDownload) => {
    let settled = false;
    let pollTimer = null;
    let killTimer = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (killTimer) clearTimeout(killTimer);
      try { signal?.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      rejectDownload(err);
    };
    const ok = () => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (killTimer) clearTimeout(killTimer);
      try { signal?.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      resolveDownload();
    };
    const child = spawn(curl, [
      '-fsSL', '--connect-timeout', '20', '--max-time', String(Math.ceil(timeoutMs / 1000)),
      '--retry', '2', '--retry-delay', '1', '-o', dest, url,
    ], {
      env: { ...process.env, ...proxyEnv(proxyUrl) },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      fail(Object.assign(new Error('已取消'), { name: 'AbortError' }));
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let lastReport = 0;
    const report = () => {
      let size = 0;
      try { size = statSync(dest).size; } catch { /* 文件还没建 */ }
      const now = Date.now();
      if (now - lastReport < 250 && size > 0) return;
      lastReport = now;
      const percent = total > 0 ? Math.min(100, Math.floor((size / total) * 100)) : 0;
      onProgress?.({ transferred: size, total, percent });
    };
    pollTimer = setInterval(report, 250);
    pollTimer.unref?.();
    killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      fail(new Error('下载超时'));
    }, timeoutMs + 10_000);
    killTimer.unref?.();
    child.stderr?.on('data', (d) => { stderrChunks.push(d); if (stderrChunks.length > 20) stderrChunks.shift(); });
    child.on('error', (err) => fail(err));
    child.on('close', (code) => {
      if (settled) return;
      if (code === 0 && isFileNonEmpty(dest)) {
        report();
        ok();
        return;
      }
      const detail = Buffer.concat(stderrChunks).toString('utf8').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      fail(new Error(detail || `curl 退出码 ${code ?? '?'}`));
    });
  });
}

async function downloadWithFetch({ url, dest, onProgress, timeoutMs, signal, fetchImpl }) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason || new Error('已取消'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('下载超时')), timeoutMs);
  timer.unref?.();
  let out = null;
  try {
    const res = await (fetchImpl || fetch)(url, { signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!res.body) throw new Error('响应没有内容');
    const total = Number(res.headers.get('content-length')) || 0;
    out = createWriteStream(dest);
    let outErr = null;
    out.on('error', (e) => { outErr = e; });
    let got = 0;
    let lastReport = 0;
    for await (const chunk of res.body) {
      if (outErr) throw outErr;
      if (!out.write(chunk)) {
        await new Promise((resolveDrain) => {
          const done = () => {
            out.off('drain', done);
            out.off('error', done);
            resolveDrain();
          };
          out.once('drain', done);
          out.once('error', done);
        });
        if (outErr) throw outErr;
      }
      got += chunk.length;
      const now = Date.now();
      if (now - lastReport >= 250) {
        lastReport = now;
        const percent = total > 0 ? Math.min(100, Math.floor((got / total) * 100)) : 0;
        onProgress?.({ transferred: got, total, percent });
      }
    }
    if (outErr) throw outErr;
    await new Promise((resolveEnd, rejectEnd) => {
      out.end(resolveEnd);
      out.once('error', rejectEnd);
    });
    onProgress?.({ transferred: got, total, percent: total > 0 ? 100 : 0 });
  } catch (err) {
    try { out?.destroy(); } catch { /* ignore */ }
    throw err;
  } finally {
    clearTimeout(timer);
    try { signal?.removeEventListener('abort', onAbort); } catch { /* ignore */ }
  }
}

export async function downloadFile({ url, dest, proxyUrl = '', onProgress, timeoutMs = 10 * 60 * 1000, signal, fetchImpl }) {
  if (proxyUrl && findCurl() && !fetchImpl) {
    return downloadWithCurl({ url, dest, proxyUrl, onProgress, timeoutMs, signal });
  }
  return downloadWithFetch({ url, dest, onProgress: (p) => onProgress?.(p), timeoutMs, signal, fetchImpl });
}

function readU16(buf, off) {
  return buf[off] | (buf[off + 1] << 8);
}

function readU32(buf, off) {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function safeEntryName(raw) {
  const name = String(raw || '').replace(/\\/g, '/');
  if (!name || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null;
  const parts = name.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  if (!parts.length) return null;
  return parts.join('/');
}

// 解压 zip：支持 stored / deflate、目录、unix 权限与符号链接；路径越界的条目跳过
// （条目名越界、或符号链接指向解压目录外，都算越界）
export async function extractZip(zipPath, destDir, { onProgress } = {}) {
  const root = resolve(destDir);
  mkdirSync(root, { recursive: true });
  const fd = openSync(zipPath, 'r');
  let totalEntries = 0;
  let entriesDone = 0;
  try {
    const size = fstatSync(fd).size;
    const tailLen = Math.min(65557, size);
    const tail = Buffer.allocUnsafe(tailLen);
    readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (readU32(tail, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip 文件');
    totalEntries = readU16(tail, eocd + 10);
    const cdSize = readU32(tail, eocd + 12);
    const cdOffset = readU32(tail, eocd + 16);
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('暂不支持 zip64 压缩包');
    const cd = Buffer.allocUnsafe(cdSize);
    readSync(fd, cd, 0, cdSize, cdOffset);
    let pos = 0;
    const headerBuf = Buffer.allocUnsafe(30);
    for (let n = 0; n < totalEntries; n++) {
      if (pos + 46 > cd.length || readU32(cd, pos) !== 0x02014b50) throw new Error('zip 中央目录损坏');
      const flags = readU16(cd, pos + 8);
      const method = readU16(cd, pos + 10);
      let compSize = readU32(cd, pos + 20);
      let uncompSize = readU32(cd, pos + 24);
      const nameLen = readU16(cd, pos + 28);
      const extraLen = readU16(cd, pos + 30);
      const commentLen = readU16(cd, pos + 32);
      const extAttr = readU32(cd, pos + 38);
      const localOffset = readU32(cd, pos + 42);
      const rawName = cd.toString('utf8', pos + 46, pos + 46 + nameLen);
      pos += 46 + nameLen + extraLen + commentLen;
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) throw new Error('暂不支持 zip64 压缩包');
      if (flags & 0x1) throw new Error('不支持加密的 zip 条目');
      const name = safeEntryName(rawName);
      if (!name) continue;
      const dest = resolve(root, name);
      if (dest !== root && !dest.startsWith(root + sep)) continue;
      const mode = (extAttr >>> 16) & 0xffff;
      const fileType = mode & 0o170000;
      const isDir = rawName.endsWith('/') || fileType === 0o040000;
      if (isDir) {
        mkdirSync(dest, { recursive: true });
        entriesDone += 1;
        onProgress?.({ entriesDone, totalEntries, name });
        continue;
      }
      readSync(fd, headerBuf, 0, 30, localOffset);
      if (readU32(headerBuf, 0) !== 0x04034b50) throw new Error(`zip 本地头损坏：${name}`);
      const localNameLen = readU16(headerBuf, 26);
      const localExtraLen = readU16(headerBuf, 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const parent = dirname(dest);
      mkdirSync(parent, { recursive: true });
      const perm = mode & 0o777;
      const isSymlink = fileType === 0o120000;
      if (isSymlink) {
        if (compSize > 64 * 1024) throw new Error(`符号链接目标过大：${name}`);
        let data;
        if (method === 0) {
          data = Buffer.allocUnsafe(compSize);
          if (compSize) readSync(fd, data, 0, compSize, dataStart);
        } else if (method === 8) {
          const comp = Buffer.allocUnsafe(compSize);
          if (compSize) readSync(fd, comp, 0, compSize, dataStart);
          data = inflateRawSync(comp);
        } else {
          throw new Error(`不支持的 zip 压缩方式：${method}`);
        }
        const target = data.toString('utf8');
        // 符号链接的目标也必须落在解压目录内：恶意压缩包可以“先放一个指向目录外的链接，
        // 再往这条链接路径下写文件”，把内容写到解压目录之外
        const linkTarget = resolve(dirname(dest), target);
        if (linkTarget !== root && !linkTarget.startsWith(root + sep)) continue;
        try { rmSync(dest, { force: true }); } catch { /* ignore */ }
        try {
          symlinkSync(target, dest);
        } catch (err) {
          if (process.platform !== 'win32') throw new Error(`创建符号链接失败 ${name}：${err?.message || err}`);
        }
        entriesDone += 1;
        onProgress?.({ entriesDone, totalEntries, name });
        continue;
      }
      if (method !== 0 && method !== 8) throw new Error(`不支持的 zip 压缩方式：${method}`);
      if (method === 8 && compSize === 0) {
        await writeFile(dest, Buffer.alloc(0));
      } else {
        const end = dataStart + compSize - 1;
        const src = compSize > 0 ? createReadStream(zipPath, { start: dataStart, end }) : null;
        const out = createWriteStream(dest, { mode: perm || 0o644 });
        if (!src) {
          await new Promise((resolveEnd, rejectEnd) => {
            out.on('error', rejectEnd);
            out.end(resolveEnd);
          });
        } else if (method === 0) {
          await pipeline(src, out);
        } else {
          await pipeline(src, createInflateRaw(), out);
        }
      }
      if (process.platform !== 'win32') {
        try { chmodSync(dest, perm || 0o644); } catch { /* ignore */ }
      }
      entriesDone += 1;
      onProgress?.({ entriesDone, totalEntries, name });
    }
  } finally {
    closeSync(fd);
  }
}

export async function ensureElectron({
  dataRoot,
  locale = 'en',
  proxyUrl = '',
  onProgress,
  fetchImpl,
  platform = process.platform,
  arch = process.arch,
  timeoutMs = 10 * 60 * 1000,
  signal,
} = {}) {
  if (isElectronReady(dataRoot, platform)) {
    return { exePath: electronExePath(dataRoot, platform), downloaded: false };
  }
  const dir = electronDir(dataRoot);
  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true });
  const artifact = electronArtifact(platform, arch);
  const sources = downloadSources(locale, proxyUrl, platform, arch);
  const errors = [];
  for (const source of sources) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
    const part = join(parent, `.${artifact.fileName}.${process.pid}.part`);
    const tmpDir = `${dir}.tmp-${process.pid}-${Date.now()}`;
    try {
      try { rmSync(part, { force: true }); } catch { /* ignore */ }
      await downloadFile({
        url: source.url,
        dest: part,
        proxyUrl: source.proxyUrl,
        timeoutMs,
        signal,
        fetchImpl,
        onProgress: (p) => onProgress?.({
          phase: 'downloading',
          source: source.id,
          transferred: p.transferred || 0,
          total: p.total || 0,
          percent: p.percent || 0,
        }),
      });
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      await extractZip(part, tmpDir, {
        onProgress: (p) => onProgress?.({
          phase: 'extracting',
          source: source.id,
          entriesDone: p.entriesDone,
          totalEntries: p.totalEntries,
          percent: p.totalEntries ? Math.min(100, Math.floor((p.entriesDone / p.totalEntries) * 100)) : 0,
        }),
      });
      const rel = electronExeRelPath(platform);
      const extractedExe = join(tmpDir, rel);
      if (!isFileNonEmpty(extractedExe)) throw new Error('解压后没有找到 Electron 可执行文件');
      if (platform !== 'win32') {
        try { chmodSync(extractedExe, 0o755); } catch { /* ignore */ }
      }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      renameSync(tmpDir, dir);
      try { rmSync(part, { force: true }); } catch { /* ignore */ }
      return { exePath: join(dir, rel), downloaded: true };
    } catch (err) {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { rmSync(part, { force: true }); } catch { /* ignore */ }
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      const label = source.id === 'npmmirror' ? 'npmmirror' : 'GitHub';
      errors.push(`${label}: ${err?.message || String(err)}`);
    }
  }
  throw new Error(errors.join('; ') || 'Electron 下载失败');
}
