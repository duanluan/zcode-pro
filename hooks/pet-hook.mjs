// ZCode 工具级 hook：把 7 个 hook 事件转发到 zcode-pro 宿主的 /pet/hook。
// 只依赖 Node 内置模块；任何错误都静默退出，绝不阻塞 ZCode。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function descriptorPath() {
  if (process.argv[2]) return process.argv[2];
  const base = (process.env.ZCODE_DATA_BASE_DIR || '').trim() || os.homedir();
  return path.join(base, '.zcode', 'desktop-pet', 'hook.json');
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    process.stdin.on('data', (chunk) => {
      size += chunk.length;
      if (size <= 8 * 1024 * 1024) chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

async function main() {
  let desc;
  try {
    desc = JSON.parse(fs.readFileSync(descriptorPath(), 'utf8'));
  } catch {
    process.exit(0);
    return;
  }
  const port = Number(desc && desc.port);
  const token = desc && typeof desc.token === 'string' ? desc.token : '';
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
    process.exit(0);
    return;
  }
  const body = await readStdin();
  if (!body.length) {
    process.exit(0);
    return;
  }
  const req = http.request({
    hostname: '127.0.0.1',
    port,
    path: '/pet/hook',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
      'X-ZCodePro-Token': token,
    },
  }, (res) => {
    res.resume();
    res.on('end', () => process.exit(0));
  });
  const timer = setTimeout(() => {
    try { req.destroy(); } catch { /* ignore */ }
    process.exit(0);
  }, 3000);
  timer.unref?.();
  req.on('error', () => {
    clearTimeout(timer);
    process.exit(0);
  });
  req.on('close', () => clearTimeout(timer));
  req.end(body);
}

main().catch(() => process.exit(0));
