// 桌面宠物的页面侧上报：收集当前所有项目里的活跃会话和等待确认会话，定时发给 helper；
// 同时等 helper 的“打开桌面宠物设置”指令（长轮询）。
import { rpc, getConfig, uiLocale, liveBoot, HELPER_URL } from '../core.js';
import { findServices, listActiveIdsCached } from './ws-running.js';
import { openSettingsDialog } from './settings-dialog.js';

const CYCLE_MS = 2000;
const DISABLED_POLL_MS = 5000;
const PROJECTS_TTL_MS = 30_000;
const TERMINAL = new Set(['completed', 'error', 'interrupted']);
// 任务结束后 5 分钟内还算活跃，超过这段时间不再上报
const TERMINAL_LINGER_MS = 300_000;

let started = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}

export function startPetState() {
  if (started || typeof window === 'undefined') return;
  started = true;
  const pageId = 'p_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  let busy = false;
  let timer = null;
  let pendingImmediate = false;
  let forceConfig = false;
  let lastEnabled = null;
  let closed = false;
  let projectCache = { at: 0, paths: [] };

  const reportUrl = () => (liveBoot().helperUrl || HELPER_URL) + '/pet/report';

  async function postReport(body, keepalive = false) {
    const boot = liveBoot();
    try {
      const res = await fetch(reportUrl(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ZCodePro-Token': boot.token || '',
        },
        body: JSON.stringify(body),
        keepalive,
      });
      return await res.json().catch(() => null);
    } catch {
      return null;
    }
  }

  async function projectPaths() {
    const now = Date.now();
    if (now - projectCache.at < PROJECTS_TTL_MS) return projectCache.paths;
    const res = await rpc('/projects-v2').catch(() => null);
    const paths = [];
    if (res && res.ok && res.available) {
      for (const proj of res.projects || []) {
        for (const root of proj.roots || []) {
          const p = String(root && root.path || '').replace(/[\\/]+$/, '');
          if (p) paths.push(p);
        }
      }
    }
    projectCache = { at: now, paths };
    return paths;
  }

  function readDomRows() {
    const rows = [];
    for (const el of document.querySelectorAll('[data-task-item-key]')) {
      const key = el.getAttribute('data-task-item-key') || '';
      const cut = key.lastIndexOf(':');
      const id = cut >= 0 ? key.slice(cut + 1) : '';
      const ws = cut > 1 ? key.slice(0, cut).replace(/[\\/]+$/, '') : '';
      if (!id) continue;
      const running = Boolean(el.querySelector('svg[class*="lucide-loader"]'));
      const waiting = Boolean(el.querySelector('[data-task-interaction-badge]'));
      const selected = (el.className + '').includes('bg-selected');
      rows.push({ id, ws, running, waiting, selected });
    }
    return rows;
  }

  async function collectState() {
    const titles = {};
    const roots = new Set(await projectPaths());
    const domRows = readDomRows();
    for (const row of domRows) {
      if (row.ws) roots.add(row.ws);
    }
    const domRunning = new Set();
    const domIdle = new Set();
    for (const row of domRows) {
      if (row.running) domRunning.add(row.id);
      else domIdle.add(row.id);
    }

    const services = findServices();
    const ts = services && services.zcodeTaskService;
    const activeByWs = new Map();
    const activeAll = new Set();
    if (ts && typeof ts.listActiveTaskIds === 'function') {
      await Promise.all([...roots].map(async (base) => {
        const ids = await listActiveIdsCached(base, true).catch(() => null);
        if (!Array.isArray(ids) || !ids.length) return;
        const clean = ids.map(String).filter(Boolean);
        if (!clean.length) return;
        activeByWs.set(base, clean);
        for (const id of clean) activeAll.add(id);
      }));
    }
    for (const id of domRunning) activeAll.add(id);
    const browserWorkspaces = new Set(domRunning.size ? domRows.map((r) => r.ws).filter(Boolean) : []);

    let statuses = {};
    if (activeAll.size) {
      const ids = [...activeAll].slice(0, 200);
      const res = await rpc('/task-statuses?ids=' + encodeURIComponent(ids.join(','))).catch(() => null);
      if (res && res.ok && res.available) {
        statuses = res.statuses && typeof res.statuses === 'object' ? res.statuses : {};
        for (const [id, rec] of Object.entries(statuses)) {
          if (rec && typeof rec.title === 'string' && rec.title.trim()) titles[id] = rec.title.trim().slice(0, 200);
        }
      }
    }

    const active = new Set();
    const now = Date.now();
    for (const id of activeAll) {
      if (domRunning.has(id)) {
        active.add(id);
        continue;
      }
      if (domIdle.has(id)) continue;
      const rec = statuses[id];
      if (rec && TERMINAL.has(rec.status) && now - Number(rec.updatedAt || 0) >= TERMINAL_LINGER_MS) continue;
      active.add(id);
    }

    const waiting = new Set();
    const activeBases = new Set();
    for (const [base, ids] of activeByWs) {
      if (ids.some((id) => active.has(id))) activeBases.add(base);
    }
    for (const row of domRows) {
      if (!row.waiting) continue;
      waiting.add(row.id);
      if (row.ws) activeBases.add(row.ws);
    }
    if (document.querySelector('[data-elicitation-dialog-card="true"]')) {
      const sel = domRows.find((r) => r.selected) || domRows[0];
      if (sel) {
        waiting.add(sel.id);
        if (sel.ws) activeBases.add(sel.ws);
      }
    }
    for (const ws of browserWorkspaces) activeBases.add(ws);

    if (ts && typeof ts.listTasks === 'function' && activeBases.size) {
      await Promise.all([...activeBases].map(async (base) => {
        let tasks = await withTimeout(ts.listTasks({ workspacePath: base }), 5000);
        if (!Array.isArray(tasks) || !tasks.length) {
          tasks = await withTimeout(ts.listTasks({ workspacePath: base + '/' }), 5000);
        }
        if (!Array.isArray(tasks)) return;
        for (const task of tasks) {
          if (!task || !task.taskId) continue;
          const id = String(task.taskId);
          if (typeof task.title === 'string' && task.title.trim()) titles[id] = task.title.trim().slice(0, 200);
          if (task.pendingInteraction) waiting.add(id);
        }
      }));
    }

    const running = [...active].filter((id) => !waiting.has(id));
    return {
      pageId,
      lang: uiLocale(),
      running,
      waiting: [...waiting],
      titles,
    };
  }

  async function cycle() {
    if (busy || closed) return;
    busy = true;
    try {
      const cfg = await getConfig(forceConfig);
      forceConfig = false;
      const pet = cfg && typeof cfg.pet === 'object' && cfg.pet ? cfg.pet : null;
      const enabled = Boolean(pet && pet.enabled === true);
      if (!enabled) {
        if (lastEnabled !== false) {
          lastEnabled = false;
          await postReport({ pageId, closing: true });
        }
        schedule(DISABLED_POLL_MS);
        return;
      }
      lastEnabled = true;
      const state = await collectState();
      if (!closed) await postReport(state);
      schedule(CYCLE_MS);
    } catch {
      schedule(DISABLED_POLL_MS);
    } finally {
      busy = false;
      if (pendingImmediate && !closed) {
        pendingImmediate = false;
        clearTimeout(timer);
        timer = setTimeout(() => { void cycle(); }, 0);
      }
    }
  }

  function schedule(ms) {
    clearTimeout(timer);
    if (closed) return;
    timer = setTimeout(() => { void cycle(); }, ms);
  }

  function requestNow() {
    forceConfig = true;
    if (busy) {
      pendingImmediate = true;
      return;
    }
    schedule(0);
  }

  async function uiWaitLoop() {
    while (!closed) {
      try {
        const boot = liveBoot();
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), 30_000);
        const res = await fetch(
          (boot.helperUrl || HELPER_URL) + '/pet/ui-wait?pageId=' + encodeURIComponent(pageId),
          { headers: { 'X-ZCodePro-Token': boot.token || '' }, signal: controller.signal },
        );
        clearTimeout(abortTimer);
        const data = await res.json().catch(() => null);
        if (data && data.ok && data.command && data.command.type === 'openSettings') {
          try { openSettingsDialog('pet'); } catch { /* ignore */ }
        } else if (!data || data.ok === false) {
          await sleep(1500);
        }
      } catch {
        await sleep(2000);
      }
    }
  }

  function sendClosing() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const boot = liveBoot();
    try {
      fetch(reportUrl(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ZCodePro-Token': boot.token || '',
        },
        body: JSON.stringify({ pageId, closing: true }),
        keepalive: true,
      }).catch(() => {});
    } catch { /* ignore */ }
  }

  window.addEventListener('zcodepro:config-changed', requestNow);
  window.addEventListener('pagehide', sendClosing);
  window.addEventListener('beforeunload', sendClosing);
  void uiWaitLoop().catch(() => { /* ignore */ });
  schedule(0);
}
