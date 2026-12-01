// headroom 供应商登记提示：headroom 插件在会话启动时对账「ZCode 供应商配置 ↔ 本地
// 压缩路由登记表」，把结果写进数据根的 hr-reconcile-notice.json。这里轮询 helper 拿
// 最新一条，弹右下角卡片。
//
// 为什么轮询而不是直接收推送：helper 的鉴权 token 每次启动随机生成、不落盘、不进
// 环境变量，外部进程（headroom 钩子）拿不到，没法直接调 helper 接口；写文件 + 页面
// 轮询是仓库里既有的做法（auto-continue 同款）。
//
// 频率约定：一次应用启动最多弹一次。启动时刻记在 localStorage，8 小时内算同一次
// 启动（页面刷新、注入重载都不重弹），超过就当作新的一次。
// 对账文件由 headroom 钩子在“会话第一轮”写入，可能晚于页面注入，所以仍需轮询等着；
// 但弹出后不再重复，避免每开一个新会话就被同一条待办打扰。
//
// 开关：features.hrNotice（默认开）。
import { getConfig, rpc } from '../core.js';
import { closeCornerCard, showCornerCard } from '../ui.js';

const POLL_MS = 15_000;
// 本次启动是否已经弹过。用 localStorage 存时间戳而不是 sessionStorage 布尔值：
// 应用可能长期不关，只靠“页面会话”会把同一天里的多次启动合并成一次；
// 反过来页面刷新（注入重载）不该重弹，所以按时间窗判定，8 小时内算同一次启动
const LAUNCH_KEY = 'zcodeproHrNoticeShownAt';
const LAUNCH_WINDOW_MS = 8 * 60 * 60 * 1000;
// 同一份对账结果只弹一次（跨页面刷新），防止注入重载后重复
const SEEN_KEY = 'zcodeproHrNoticeSeen';
// 过期结果不再弹：
//   - 带「已自动修复」的结果是刚发生的事件，10 分钟后就不该再报（可能是几天前的）
//   - 只有「需要处理」的结果代表仍未解决的问题，放宽到 24 小时：
//     启动时若没有会话恢复（对账文件没被重写）也不至于把待办漏掉
const MAX_AGE_FIXED_MS = 10 * 60 * 1000;
const MAX_AGE_PENDING_MS = 24 * 60 * 60 * 1000;

function readStore(kind, key) {
  try {
    return String((kind === 'local' ? localStorage : sessionStorage).getItem(key) || '');
  } catch {
    return '';
  }
}

function writeStore(kind, key, value) {
  try {
    (kind === 'local' ? localStorage : sessionStorage).setItem(key, String(value ?? ''));
  } catch { /* 隐私模式等写不进去：本轮可能重复弹，可接受 */ }
}

// 8 小时内已经弹过就算本次启动已处理
function alreadyShownThisLaunch() {
  const raw = readStore('local', LAUNCH_KEY);
  if (!raw) return false;
  const at = Number(raw);
  if (!Number.isFinite(at) || at <= 0) return false;
  const age = Date.now() - at;
  return age >= 0 && age < LAUNCH_WINDOW_MS;
}

// 把对账结果拼成卡片文案；没有问题返回 null
function cardOf(notice) {
  const fixed = Array.isArray(notice?.fixed) ? notice.fixed : [];
  const pending = Array.isArray(notice?.pending) ? notice.pending : [];
  if (!fixed.length && !pending.length) return null;

  const parts = [];
  if (fixed.length) {
    // action 是插件对账给出的动作：key = 更新密钥，rename = 登记里的名称跟着 ZCode 里的
    // 改名更新，removed = 供应商在 ZCode 里被删、登记跟着删。以前除了 key 以外都写成
    // “补登记”，删除登记、同步名称也显示成补登记
    const ACTION_LABEL = { key: '更新密钥', rename: '已同步名称', removed: '已删除登记' };
    const items = fixed.map((x) => `${x.name}：${ACTION_LABEL[x.action] || '补登记'}`);
    parts.push(`已自动同步供应商登记：${items.join('；')}`);
  }
  if (pending.length) {
    parts.push(`${pending.map((x) => x.name).join('、')} 指向本地压缩路由但未登记，`
      + '且无法推断原上游地址。请运行 /hr-join 接入，否则这些供应商的请求会被拒绝。');
  }
  return {
    kind: pending.length ? 'warning' : 'success',
    title: pending.length ? 'headroom 供应商登记需要处理' : 'headroom 供应商登记已同步',
    desc: parts.join('\n\n'),
  };
}

let shownAt = null;
let shownThisLaunch = false;

// 右下角是否已经有卡片（自动继续、代理链迁移等）。showCornerCard 会先移除同位置的
// 旧卡片，两个提示叠着会互相覆盖，所以有别的卡片时就跳过本轮，等它关掉后再弹
function brOccupied() {
  return !!document.querySelector('.zcodepro-corner-card[data-zcodepro-corner="br"]');
}

async function tick() {
  if (shownThisLaunch || alreadyShownThisLaunch()) return;
  const cfg = await getConfig();
  if ((cfg.features || {}).hrNotice === false) return;
  const res = await rpc('/headroom/reconcile-notice');
  if (!res || res.ok === false) return;
  const notice = res.notice;
  if (!notice || !notice.at) return;
  const at = Date.parse(notice.at);
  if (!Number.isFinite(at)) return;
  // 全部都是“已自动修复”才按短窗口丢弃；只要还有待办就按长窗口
  const pendingList = Array.isArray(notice.pending) ? notice.pending : [];
  const age = Date.now() - at;
  if (age > (pendingList.length ? MAX_AGE_PENDING_MS : MAX_AGE_FIXED_MS)) return;
  // 同一份结果只处理一次：本进程内 + 跨刷新
  if (notice.at === shownAt || notice.at === readStore(SEEN_KEY)) return;
  const card = cardOf(notice);
  if (!card) return;
  if (brOccupied()) return; // 让用户先处理已在的卡片，本卡留到下轮
  shownAt = notice.at;
  shownThisLaunch = true;
  writeStore('local', LAUNCH_KEY, String(Date.now()));
  writeStore('session', SEEN_KEY, notice.at);
  showCornerCard({
    position: 'br',
    ...card,
    actions: [{ label: '知道了', primary: true, onClick: () => closeCornerCard('br') }],
  });
}

export function startHrNotice() {
  // 本次启动已经弹过就不再轮询：省掉每 15 秒一次的无用请求
  if (shownThisLaunch || alreadyShownThisLaunch()) return;
  const run = () => {
    // 首轮立即跑，之后按周期：对账文件可能比页面注入晚写出来
    tick().catch(() => { /* 单次失败不影响后续 */ });
  };
  run();
  setInterval(() => {
    if (shownThisLaunch) return; // 已弹过，停掉后续轮询
    if (document.hidden) return; // 后台标签页不轮询，回到前台由 visibilitychange 补一轮
    run();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !shownThisLaunch) run();
  });
}
