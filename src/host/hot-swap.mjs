// 开发模式的按代号加载（辅助服务热替换用）。
//
// Node 的 ESM 模块缓存按完整 URL 区分。给某个目录下模块的 URL 统一加上 ?g=<代号>，
// 代号每换一代加一，入口模块连同它整条本地依赖链就都是全新的模块实例。
// 只给入口加时间戳是不够的：它 import 的依赖仍是进程启动时那一份，
// 改了依赖不重启启动器就一直是旧代码。
//
// 代号 0 是进程启动时静态 import 进来的那一代（URL 不带代号）。代号 0 期间不改写任何
// URL，与启动时的加载保持一致，同一份代码不会被加载两遍。
//
// 依赖 Node 的同步模块钩子 module.registerHooks（22.15 / 23.5 起提供）。没有时退回
// 只给入口带时间戳的旧做法：入口是新的，依赖仍是旧的。

import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 目录下全部 .mjs 文件（子目录也算，exclude 里的不算）的签名：
// 任一文件的修改时间或大小变了，签名就变。目录读不了或没有文件时返回空串
export function dirStamp(dir, { exclude = [] } = {}) {
  try {
    const skip = new Set(exclude.map((f) => resolve(f)));
    const parts = [];
    const walk = (d) => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile() && p.endsWith('.mjs') && !skip.has(resolve(p))) {
          const st = statSync(p);
          parts.push(p + ':' + st.mtimeMs + ':' + st.size);
        }
      }
    };
    walk(dir);
    if (!parts.length) return '';
    parts.sort();
    return createHash('sha1').update(parts.join('\n')).digest('hex');
  } catch { return ''; }
}

// 创建某个目录的代号加载器。
//   entry    入口模块的 file URL
//   exclude  不参与代号改写的文件（启动器自身等）
// 返回 { supported, generation, reload(stamp), deregister }
export function createGenerationLoader(dir, { entry, exclude = [] } = {}) {
  const prefix = pathToFileURL(resolve(dir) + '/').href; // 末尾保留斜杠：只匹配目录内的文件
  const skip = new Set(exclude.map((f) => pathToFileURL(resolve(f)).href));
  let generation = 0;
  let hooks = null;
  if (typeof registerHooks === 'function') {
    hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        const r = nextResolve(specifier, context);
        if (generation > 0 && r && typeof r.url === 'string' && r.url.startsWith(prefix)
          && !skip.has(r.url) && !r.url.includes('?g=')) {
          return { ...r, url: `${r.url}?g=${generation}` };
        }
        return r;
      },
    });
  }
  return {
    // 是否支持整条依赖链一起换（旧版 Node 只能换入口）
    supported: hooks !== null,
    get generation() { return generation; },
    // 换下一代并加载入口，返回新模块实例（Promise<Module>）
    reload(stamp) {
      if (!hooks) return import(`${entry}?mtime=${stamp}`);
      generation += 1;
      return import(entry);
    },
    deregister() { try { hooks?.deregister(); } catch { /* 已注销 */ } },
  };
}
