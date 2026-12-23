// 读 ZCode CLI 运行日志里的回合事件：turn.started / turn.completed / turn.failed。
// 日志按本地日期命名（zcode-YYYY-MM-DD.jsonl），只在文件末尾追加；启动时从当天文件末尾
// 开始读，不重放历史事件。子代理会话的事件不算在主会话上，直接跳过。

import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_READ_BYTES = 4 * 1024 * 1024;
const DEDUPE_MS = 30_000;

export function zcodeLogName(d) {
  return `zcode-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
}

export function parseTurnLogLine(line, fallbackAt = 0) {
  if (!line || !line.includes('"event":"turn.')) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const ev = typeof obj.event === 'string' ? obj.event : '';
  if (ev !== 'turn.started' && ev !== 'turn.completed' && ev !== 'turn.failed') return null;
  const id = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
  if (!id || id.startsWith('sess_subagent_')) return null;
  if (obj.context && typeof obj.context === 'object' && obj.context.parentSessionId) return null;
  const turnId = String(obj.turnId || obj.context?.turnId || '');
  const parsedAt = Date.parse(obj.timestamp || '');
  const at = Number.isFinite(parsedAt) ? parsedAt : fallbackAt;
  if (ev === 'turn.started') return { kind: 'started', id, turnId, at };
  if (ev === 'turn.completed') return { kind: 'completed', id, turnId, at };
  const status = String(obj.status || obj.context?.status || '').toLowerCase();
  const err = obj.error && typeof obj.error === 'object' ? obj.error : {};
  const code = String(err.code || err.cause?.code || '');
  const type = String(err.type || '');
  const msg = String(err.message || '');
  const cancelledByUser = obj.cancelled_by_user === 1 || obj.cancelled_by_user === true
    || obj.cancelledByUser === true
    || err.cancelled_by_user === 1 || err.cancelled_by_user === true || err.cancelledByUser === true;
  const interrupted = /interrupt/i.test(status) || code === 'TURN_INTERRUPTED' || type === 'turn_interrupted';
  const cancelled = /cancel/i.test(status) || code === 'TURN_CANCELLED' || type === 'turn_cancelled'
    || cancelledByUser || /^turn was cancelled/i.test(msg);
  if (cancelled || interrupted) return { kind: 'cancelled', id, turnId, at };
  return { kind: 'failed', id, turnId, at };
}

export function createPetLogTail({
  logDirFn,
  now = () => Date.now(),
  onEvent = () => {},
  initialOffset = 'end',
  pollMs = 500,
} = {}) {
  let timer = null;
  let dayKey = '';
  let filePath = '';
  let offset = 0;
  let ino = null;
  let dev = null;
  let carry = Buffer.alloc(0);
  let firstPoll = true;
  const seen = new Map();

  const pruneSeen = (at) => {
    if (seen.size <= 500) return;
    for (const [k, ts] of seen) {
      if (at - ts > DEDUPE_MS * 2) seen.delete(k);
    }
  };

  const emit = (evt, at) => {
    const key = evt.turnId ? `${evt.kind}:${evt.id}:${evt.turnId}` : `${evt.kind}:${evt.id}:${evt.at}`;
    const prev = seen.get(key);
    if (prev !== undefined && at - prev < DEDUPE_MS) return;
    seen.set(key, at);
    pruneSeen(at);
    // 回调抛错只影响这一条：读取位置已经推进过，往外抛会把同一批里后面的事件也丢掉
    try { onEvent(evt); } catch { /* 单条事件回调失败不影响后面的事件 */ }
  };

  const pollOnce = () => {
    const at = now();
    const dir = logDirFn ? logDirFn() : '';
    if (!dir) return [];
    const nextDay = zcodeLogName(new Date(at));
    if (nextDay !== dayKey) {
      dayKey = nextDay;
      filePath = join(dir, nextDay);
      offset = 0;
      carry = Buffer.alloc(0);
      ino = null;
      dev = null;
    }
    let info;
    try {
      info = statSync(filePath);
    } catch {
      firstPoll = false;
      ino = null;
      dev = null;
      return [];
    }
    if (firstPoll) {
      firstPoll = false;
      ino = info.ino;
      dev = info.dev;
      if (initialOffset === 'end') {
        offset = info.size;
        return [];
      }
    } else if (ino !== info.ino || dev !== info.dev || info.size < offset) {
      ino = info.ino;
      dev = info.dev;
      offset = 0;
      carry = Buffer.alloc(0);
    }
    if (info.size <= offset) return [];
    const events = [];
    let fd;
    try {
      fd = openSync(filePath, 'r');
      const size = fstatSync(fd).size;
      const want = Math.min(MAX_READ_BYTES, size - offset);
      if (want <= 0) return [];
      const buf = Buffer.allocUnsafe(want);
      const got = readSync(fd, buf, 0, want, offset);
      if (got <= 0) return [];
      offset += got;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
      const lastNl = data.lastIndexOf(10);
      if (lastNl < 0) {
        carry = Buffer.from(data);
        return [];
      }
      const text = data.toString('utf8', 0, lastNl);
      carry = Buffer.from(data.subarray(lastNl + 1));
      let from = 0;
      for (;;) {
        const nl = text.indexOf('\n', from);
        const line = nl < 0 ? text.slice(from) : text.slice(from, nl);
        if (line) {
          const evt = parseTurnLogLine(line, at);
          if (evt) {
            events.push(evt);
            emit(evt, at);
          }
        }
        if (nl < 0) break;
        from = nl + 1;
      }
    } catch {
      /* 单个文件读失败：下一轮再试 */
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
    return events;
  };

  return {
    pollOnce,
    start() {
      if (timer) return;
      pollOnce();
      timer = setInterval(() => {
        try { pollOnce(); } catch { /* ignore */ }
      }, Math.max(100, pollMs));
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
