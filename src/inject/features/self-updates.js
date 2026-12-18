// ZCode Pro 自身更新：启动时检查是否有新版本；开了“自动更新 ZCode Pro”就在本次
// ZCode 启动里执行一次（同一启动批次不重复）。设置弹窗主页也走同一套 /self 端点。
import { rpc, getConfig, t, uiLocale, errText } from '../core.js';
import { showToast } from '../ui.js';

const NOTIFIED_KEY = 'zcodepro-self-updates-notified';
const AUTO_UPDATE_LAUNCH_KEY = 'zcodepro-self-autoupdate-launch';
const AUTO_UPDATE_SESSION_KEY = 'zcodepro-self-autoupdate-session-claim';

// 读全局存储对象：有些环境里读取 localStorage / sessionStorage 属性本身就会抛错
// （禁用存储、沙箱等），统一兜成 null，交给下一层存储或内存标记
function getStorage(name) {
  try {
    const s = globalThis[name];
    return s == null ? null : s;
  } catch { return null; }
}

// 当前 ZCode 启动批次的标记：页面 URL 的 zcodeLaunchMarks 带本次启动时间戳，
// 页面刷新不变、关掉重开变新值。取不到时退回 sessionStorage（刷新还在，
// 应用重启后失效），两条路都取不到时用本模块内存标记兜底。
function autoUpdateLaunchMark() {
  try {
    const raw = new URLSearchParams(location.search).get('zcodeLaunchMarks');
    if (raw) {
      const createdAt = JSON.parse(raw)?.createdAt;
      if (createdAt != null) return `launch:${createdAt}`;
    }
  } catch { /* ignore */ }
  try {
    const session = getStorage('sessionStorage');
    if (session) {
      let id = session.getItem('zcodepro-self-autoupdate-session');
      if (!id) {
        id = `session:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        session.setItem('zcodepro-self-autoupdate-session', id);
      }
      return id;
    }
  } catch { /* ignore */ }
  return `memory:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

let memoryClaimed = false;
const LAUNCH_MARK = autoUpdateLaunchMark();

function claimIn(storage, key, mark) {
  if (!storage) return null;
  try {
    if (storage.getItem(key) === mark) return false;
    storage.setItem(key, mark);
    return true;
  } catch { return null; }
}

// 领取本次启动的自动更新机会：同一启动批次只有第一次返回 true。
// 与插件自动更新各用各的存储键，互不占名额；只在真要执行更新前调用。
export function claimSelfAutoUpdateRun() {
  const mark = LAUNCH_MARK;
  const viaLocal = claimIn(getStorage('localStorage'), AUTO_UPDATE_LAUNCH_KEY, mark);
  if (viaLocal !== null) return viaLocal;
  const viaSession = claimIn(getStorage('sessionStorage'), AUTO_UPDATE_SESSION_KEY, mark);
  if (viaSession !== null) return viaSession;
  if (memoryClaimed) return false;
  memoryClaimed = true;
  return true;
}

let checkInflight = null;
let lastCheck = null;

// 最近一次成功的检查结果：关掉设置弹窗再打开时直接找回“有没有新版本”的状态，
// 不用重新发请求，也不让用户再点一次“检查更新”
export function peekSelfUpdateCheck() {
  return lastCheck;
}

// force=true 用于用户主动点“检查更新”：跳过缓存重新查；请求在途时仍共用同一个
export function checkSelfUpdate({ force = false } = {}) {
  if (checkInflight) return checkInflight;
  if (!force && lastCheck) return Promise.resolve(lastCheck);
  const p = rpc('/self', { method: 'POST', body: { checkUpdate: true, lang: uiLocale() } })
    .then((res) => {
      // 只记住成功结果；失败清掉旧结果，下次打开或点击时重新查
      lastCheck = res && res.ok ? res : null;
      return res;
    })
    .finally(() => { checkInflight = null; });
  checkInflight = p;
  return p;
}

let statusInflight = null;
export function getSelfStatus() {
  if (statusInflight) return statusInflight;
  const p = rpc('/self').finally(() => { statusInflight = null; });
  statusInflight = p;
  return p;
}

let autoRunPromise = null;

// 启动时或打开设置时调用：本次启动已经自动更新过（或已发起过）时返回 null；
// 同一启动里两处同时触发共用同一个升级过程，不会跑两遍。
export function startSelfAutoUpdate() {
  if (autoRunPromise) return autoRunPromise;
  if (!claimSelfAutoUpdateRun()) return null;
  autoRunPromise = (async () => {
    const started = await rpc('/self', { method: 'POST', body: { upgrade: true, lang: uiLocale() } });
    if (!started.ok) return { ok: false, error: errText(started) || '', code: started.code || '' };
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const res = await rpc('/self/upgrade');
      if (!res.ok) return { ok: false, error: errText(res) || '' };
      const snap = res.upgrade || {};
      if (snap.running) continue;
      if (!snap.done && !snap.canceled && !snap.error) {
        // 任务快照既没在跑也没结束（例如 helper 重启后丢了任务）：按已停止收尾，
        // 避免一直轮询下去
        if (snap.startedAt == null) return { ok: true, canceled: true };
        continue;
      }
      if (snap.canceled) return { ok: true, canceled: true };
      if (snap.error) return { ok: false, error: String(snap.error).split('\n')[0] };
      if (snap.upToDate) return { ok: true, upToDate: true, version: snap.version || '' };
      return { ok: true, version: snap.version || '' };
    }
  })().finally(() => { autoRunPromise = null; });
  return autoRunPromise;
}

export async function startSelfUpdateCheck() {
  const res = await checkSelfUpdate();
  if (!res.ok || res.upToDate) return;
  const L = t();
  const config = await getConfig();
  const methodOk = typeof res.method === 'string' && res.method !== '';
  if ((config.features || {}).autoUpdateSelf === true && methodOk) {
    const run = startSelfAutoUpdate();
    if (!run) return;
    const out = await run;
    if (!out.ok) {
      showToast(L.selfUpdateFailed + ': ' + (out.error || ''), 'error');
      return;
    }
    if (!out.canceled && !out.upToDate) {
      showToast(L.selfUpdateDoneRestart.replaceAll('{v}', out.version || res.latest || ''), 'success');
    }
    return;
  }
  const sig = String(res.latest || '');
  if (!sig) return;
  let seen = '';
  try { seen = localStorage.getItem(NOTIFIED_KEY) || ''; } catch { /* ignore */ }
  if (seen === sig) return;
  try { localStorage.setItem(NOTIFIED_KEY, sig); } catch { /* ignore */ }
  showToast((methodOk ? L.selfUpdatesAvailable : L.selfUpdatesAvailableManual).replaceAll('{v}', sig), 'info');
}
