// 宠物状态合并：注入页上报的活跃/等待会话 + CLI 日志里的回合开始/完成/失败事件
// + 工具级 hook 事件。状态只在这里算一份，宠物窗按快照画。时间由调用方注入，测试可以控制。

import { normalizePetLocale, petTexts } from './pet-i18n.mjs';
import { PET_ACTION_DEFAULTS, actionTimingValue } from './pet-config.mjs';

// 默认时长：气泡每条 4 秒，完成复核和任务失败的过场各 4 秒（设置页“更多”里可按动作改）
export const PET_NOTICE_MS = 4000;
export const PET_OVERLAY_MS = 4000;
export const PET_PAGE_TTL_MS = 90_000;

function cleanIds(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 500) break;
  }
  return out;
}

function snippetOf(text, max = 120) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((s) => s.trim()).filter(Boolean);
  const first = lines[0] || '';
  const flat = first.replace(/\s+/g, ' ');
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export function createPetState({ now = () => Date.now(), texts = petTexts('en'), notifyDone = true, notifyFail = true } = {}) {
  let labels = { ...texts };
  let notify = { done: notifyDone !== false, fail: notifyFail !== false };
  let lang = 'en';
  const pages = new Map();
  const logRunning = new Set();
  const finished = new Map();
  const titles = new Map();
  let overlay = null;
  let queue = [];
  let transient = null;
  let seq = 0;
  // 动作节奏表（见 pet-config）：这里只用短动作和过场的停留时间、气泡的显示时间，按动作各取各的
  let timing = PET_ACTION_DEFAULTS;
  const stayMs = (id) => Math.round(Math.max(0.1, actionTimingValue(timing, id, 'staySec')) * 1000);
  // 完成提醒和失败提醒两条气泡各有各的显示时间；等待确认的气泡常驻，不走这里
  const bubbleMs = (kind) => stayMs(kind === 'done' ? 'noticeDone' : 'noticeFail');
  const hookStopTurns = new Map();
  const logCompletedTurns = new Map();
  const hookStopAt = new Map();
  const logCompletedAt = new Map();
  const TURN_DEDUPE_MS = 60_000;

  const turnKey = (id, turnId) => (turnId ? `${id}:${turnId}` : '');
  const pruneTurns = (at) => {
    for (const map of [hookStopTurns, logCompletedTurns, hookStopAt, logCompletedAt]) {
      if (map.size > 200) {
        for (const [k, ts] of map) if (at - ts > TURN_DEDUPE_MS) map.delete(k);
      }
    }
  };

  const finish = (id, at) => {
    logRunning.delete(id);
    finished.set(id, at);
  };

  const enqueue = (kind, title) => {
    seq += 1;
    queue.push({
      kind,
      title: String(title || '').trim().slice(0, 200),
      seq,
    });
  };

  const prunePages = (at) => {
    for (const [id, p] of pages) {
      if (at - p.at > PET_PAGE_TTL_MS) pages.delete(id);
    }
    if (finished.size > 2000) {
      for (const [id, ts] of finished) {
        if (at - ts > 24 * 3600_000) finished.delete(id);
      }
    }
    pruneTurns(at);
  };

  const advance = (at) => {
    prunePages(at);
    if (overlay && at >= overlay.until) overlay = null;
    if (transient && at >= transient.until) transient = null;
    if (!transient && queue.length) {
      const next = queue.shift();
      transient = { kind: next.kind, title: next.title, seq: next.seq, until: at + bubbleMs(next.kind) };
    }
  };

  // action 是 pet-config 里动作节奏表的项名（jumping、toolFailed、waiting、waving）
  const setToolOverlay = (mode, at, action) => {
    // 主完成/失败过场优先，工具事件的短动作不和它抢
    if (overlay && at < overlay.until && overlay.source === 'main') return;
    overlay = { mode, source: 'tool', until: at + stayMs(action) };
  };

  return {
    report({ pageId, lang: pageLang, running, waiting, titles: pageTitles, closing } = {}) {
      const at = now();
      const key = typeof pageId === 'string' ? pageId.trim() : '';
      if (!key) return false;
      if (closing === true) {
        pages.delete(key);
        return true;
      }
      if (pageLang) lang = normalizePetLocale(pageLang);
      if (pageTitles && typeof pageTitles === 'object' && !Array.isArray(pageTitles)) {
        for (const [id, title] of Object.entries(pageTitles)) {
          const sid = String(id || '').trim();
          const value = typeof title === 'string' ? title.trim().slice(0, 200) : '';
          if (sid && value) titles.set(sid, value);
        }
      }
      pages.set(key, {
        running: new Set(cleanIds(running)),
        waiting: new Set(cleanIds(waiting)),
        at,
      });
      return true;
    },

    handleLogEvent(evt, { title = '' } = {}) {
      const id = evt && typeof evt.id === 'string' ? evt.id.trim() : '';
      if (!id || id.startsWith('sess_subagent_')) return false;
      const at = now();
      const value = typeof title === 'string' ? title.trim().slice(0, 200) : '';
      if (value) titles.set(id, value);
      const kind = evt.kind;
      const key = turnKey(id, evt.turnId);
      if (kind === 'started') {
        logRunning.add(id);
        finished.delete(id);
        hookStopAt.delete(id);
        logCompletedAt.delete(id);
        if (key) {
          hookStopTurns.delete(key);
          logCompletedTurns.delete(key);
        }
        return true;
      }
      if (kind === 'completed') {
        if (key && hookStopTurns.has(key)) {
          hookStopTurns.delete(key);
          hookStopAt.delete(id);
          return true;
        }
        const stopAt = hookStopAt.get(id);
        if (stopAt !== undefined && at - stopAt < 5000) {
          hookStopAt.delete(id);
          return true;
        }
        if (key) logCompletedTurns.set(key, at);
        logCompletedAt.set(id, at);
        finish(id, at);
        overlay = { mode: 'review', source: 'main', until: at + stayMs('review') };
        if (notify.done) enqueue('done', value);
        return true;
      }
      if (kind === 'failed') {
        if (key) hookStopTurns.delete(key);
        finish(id, at);
        overlay = { mode: 'failed', source: 'main', until: at + stayMs('failed') };
        if (notify.fail) enqueue('error', value);
        return true;
      }
      if (kind === 'cancelled') {
        if (key) hookStopTurns.delete(key);
        finish(id, at);
        return true;
      }
      return false;
    },

    // evt: { phase, id, turnId, tool, target, detail, responseText }
    // phase: greet | thinking | start | done | failed | permission | stop
    handleHookEvent(evt, { title = '' } = {}) {
      if (!evt || typeof evt !== 'object') return false;
      const at = now();
      const id = typeof evt.id === 'string' ? evt.id.trim() : '';
      if (id.startsWith('sess_subagent_')) return false;
      const phase = String(evt.phase || '');
      const tool = String(evt.tool || '').slice(0, 40);
      const key = turnKey(id, evt.turnId);
      if (phase === 'stop') {
        if (key && logCompletedTurns.has(key)) {
          logCompletedTurns.delete(key);
          logCompletedAt.delete(id);
          return true;
        }
        if (key && hookStopTurns.has(key)) return true;
        const logAt = logCompletedAt.get(id);
        if (logAt !== undefined && at - logAt < 5000) {
          logCompletedAt.delete(id);
          return true;
        }
        if (key) hookStopTurns.set(key, at);
        if (id) hookStopAt.set(id, at);
        const snippet = snippetOf(evt.responseText || evt.responsePreview || '');
        if (id) finish(id, at);
        overlay = { mode: 'review', source: 'main', until: at + stayMs('review') };
        if (notify.done) enqueue('done', snippet || title);
        return true;
      }
      if (phase === 'start') {
        // 普通工具的读写/执行很频繁，只在派出子代理时跳一下；其余开始事件不抢动作
        if (/^(task|agent)$/i.test(tool)) {
          setToolOverlay('jumping', at, 'jumping');
          return true;
        }
        return false;
      }
      if (phase === 'done') {
        // 工具成功结束不播动作，任务完成时由 Stop 的复核动作承接
        return false;
      }
      if (phase === 'failed') {
        setToolOverlay('failed', at, 'toolFailed');
        return true;
      }
      if (phase === 'permission') {
        setToolOverlay('jumping', at, 'jumping');
        return true;
      }
      if (phase === 'thinking') {
        if (id) {
          hookStopAt.delete(id);
          logCompletedAt.delete(id);
        }
        setToolOverlay('waiting', at, 'waiting');
        return true;
      }
      if (phase === 'greet') {
        setToolOverlay('waving', at, 'waving');
        return true;
      }
      return false;
    },

    handleTest(kind, { title = '' } = {}) {
      const at = now();
      if (kind === 'done' || kind === 'completed') {
        overlay = { mode: 'review', source: 'main', until: at + stayMs('review') };
        enqueue('done', title);
        return true;
      }
      if (kind === 'failed' || kind === 'error') {
        overlay = { mode: 'failed', source: 'main', until: at + stayMs('failed') };
        enqueue('error', title);
        return true;
      }
      return false;
    },

    setTexts(next) {
      labels = { ...petTexts('en'), ...(next || {}) };
    },

    // 设置页改了动作节奏时调用；只影响之后出现的气泡和过场，正在显示的按原来的时间结束
    setTiming(table) {
      timing = table && typeof table === 'object' && !Array.isArray(table) ? table : PET_ACTION_DEFAULTS;
    },

    setNotify({ done, fail } = {}) {
      if (typeof done === 'boolean') notify.done = done;
      if (typeof fail === 'boolean') notify.fail = fail;
    },

    setTitle(id, title) {
      const sid = String(id || '').trim();
      const value = typeof title === 'string' ? title.trim().slice(0, 200) : '';
      if (!sid || !value) return false;
      if (titles.get(sid) === value) return false;
      titles.set(sid, value);
      return true;
    },

    getTitle(id) {
      return titles.get(String(id || '').trim()) || '';
    },

    getLang() {
      return lang;
    },

    reset() {
      pages.clear();
      logRunning.clear();
      finished.clear();
      titles.clear();
      overlay = null;
      queue = [];
      transient = null;
      seq = 0;
      hookStopTurns.clear();
      logCompletedTurns.clear();
      hookStopAt.clear();
      logCompletedAt.clear();
    },

    snapshot() {
      const at = now();
      advance(at);
      const waitingSet = new Set();
      const runningSet = new Set();
      for (const p of pages.values()) {
        for (const id of p.waiting) if (!finished.has(id)) waitingSet.add(id);
        for (const id of p.running) if (!finished.has(id)) runningSet.add(id);
      }
      for (const id of logRunning) if (!finished.has(id)) runningSet.add(id);
      const waitingIds = [...waitingSet].sort();
      const runningIds = [...runningSet].sort();
      let mode = 'idle';
      if (overlay) mode = overlay.mode;
      else if (waitingIds.length) mode = 'waiting';
      else if (runningIds.length) mode = 'running';
      let notice = null;
      if (transient) {
        notice = {
          kind: transient.kind,
          title: transient.title || labels.untitledTitle,
          status: transient.kind === 'done' ? labels.doneStatus : labels.errorStatus,
          persistent: false,
          key: `t:${transient.seq}`,
        };
      } else if (waitingIds.length) {
        const id = waitingIds[0];
        const title = titles.get(id) || labels.untitledTitle;
        notice = {
          kind: 'waiting',
          title,
          status: labels.waitingStatus,
          persistent: true,
          key: `w:${id}:${title}`,
        };
      }
      return {
        lang,
        mode,
        runningIds,
        waitingIds,
        notice,
      };
    },
  };
}
