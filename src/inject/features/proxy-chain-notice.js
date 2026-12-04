// 右下角提示卡片（helper 那边发生的事）。helper 写提示文件，页面轮询 helper 读取、
// 按写入时间去重、只在首次见到时弹卡片。做法与 hr-notice 一致：helper 的 token
// 不落盘，外部进程调不了接口，写文件 + 轮询是仓库里既有的做法。
// 四种提示，由同一个接口一起返回，页面不用为每种各轮询一次：
//   proxy-chain-notice.json
//     auto-unchecked：有供应商因为地址变了（在 ZCode 里手动改的，或从别的设备同步来的）
//                     自动退出了代理链。卡片上可以直接跳到代理链页
//     （没有 kind）：  旧的一次性迁移说明（供应商代理改成按代理链展示）
//   proxy-health-notice.json
//     health：        每 30 秒的巡检发现问题（转发器不在监听、走链的 headroom 实例不在
//                     监听）。helper 发现时已经自动处理，卡片说明发现了什么、做了什么
//   title-gen-notice.json
//     title-gen：     新会话自动起名失败（供应商或模型不支持），会话名还是 ZCode 默认的
//   tool-name-notice.json
//     tool-name：     工具名合规检查有文件写不了（ZCode 自带插件在 root 目录下）
// 右下角同一时间只放一张卡片：每轮按上面的顺序处理第一个没提示过的，右下角被占时
// 由 showCornerCard 排队，空出来再弹。开关：features.proxyChainNotice（默认开）。
import { getConfig, isCjkLocale, rpc, t } from '../core.js';
import { openSettingsDialog } from './settings-dialog.js';
import { showCornerCard } from '../ui.js';

const POLL_MS = 10_000;
const MAX_AGE_MS = 10 * 60 * 1000;

function storeGet(key) {
  try { return String(sessionStorage.getItem(key) || ''); } catch { return ''; }
}
function storeSet(key, at) {
  try { sessionStorage.setItem(key, String(at || '')); } catch { /* 隐私模式写不进去：本轮会重复弹，可接受 */ }
}
// 写入时间在 10 分钟内才弹：页面刚打开时不补弹旧提示
function fresh(atStr) {
  const at = Date.parse(atStr);
  return Number.isFinite(at) && Date.now() - at <= MAX_AGE_MS;
}
// 端口列表的分隔符：中文用顿号，其他语言用逗号
const listSep = () => (isCjkLocale() ? '、' : ', ');

// 下面的 cardXxx 把每种提示拼成卡片内容（kind、标题、说明、按钮），弹出统一交给
// tick 里的 showCornerCard；没有可显示的条目时返回 undefined
function cardAutoUnchecked(notice, L) {
  const items = (Array.isArray(notice.items) ? notice.items : [])
    .filter((it) => it && typeof it === 'object');
  const lines = items.map((it) => L.noticeAutoUncheckedItem
    .replace('{name}', String(it.name || it.id || ''))
    .replace('{url}', String(it.url || ''))
    .replace('{chain}', String(it.chain || '')));
  return {
    kind: 'info',
    title: L.noticeAutoUncheckedTitle,
    desc: [L.noticeAutoUncheckedDesc, ...lines, L.noticeAutoUncheckedHow].join('\n\n'),
    actions: [{
      label: L.noticeGoChain,
      primary: true,
      onClick: (self) => { self.close(); openSettingsDialog('proxy', 'vendor'); },
    }],
  };
}

function cardMigration(notice) {
  const cleared = Array.isArray(notice.cleared) ? notice.cleared : [];
  const rebuilt = Array.isArray(notice.rebuilt) ? notice.rebuilt : [];
  const parts = ['供应商代理已改为按代理链展示，原有配置已重置。'];
  if (rebuilt.length) parts.push(`已重建：${rebuilt.join('、')}`);
  if (cleared.length) parts.push(`已还原为直连或 headroom：${cleared.join('、')}`);
  parts.push('请到 设置 → 代理 → 供应商代理 重新配置。');
  return {
    kind: 'warning',
    title: '供应商代理配置已重置',
    desc: parts.join('\n\n'),
    actions: [{ label: '知道了', primary: true, onClick: (self) => self.close() }],
  };
}

function cardOf(notice, L) {
  return notice.kind === 'auto-unchecked' ? cardAutoUnchecked(notice, L) : cardMigration(notice);
}

// 巡检提示：每条说明一个发现（端口、做了什么、有没有处理成功）。
// 全是 headroom 实例的问题，按钮就去 Headroom 页；有转发器的问题就去代理链页
function cardHealth(health, L) {
  const items = (Array.isArray(health.items) ? health.items : [])
    .filter((it) => it && typeof it === 'object');
  if (!items.length) return;
  const ports = (list) => (Array.isArray(list) ? list : []).map(String).join(listSep());
  const lines = items.map((it) => {
    if (it.type === 'router' || it.type === 'headroom') {
      const tpl = it.type === 'router' ? L.noticeHealthRouter : L.noticeHealthInstance;
      return tpl.replace('{ports}', ports(it.ports))
        + (it.failed ? L.noticeHealthInstanceFailed.replace('{error}', String(it.error || '')) : '');
    }
    return L.noticeHealthForwarder.replace('{ports}', ports(it.ports))
      + (it.stillDown ? L.noticeHealthForwarderDown : '');
  });
  const hasHeadroom = items.some((it) => it.type === 'headroom' || it.type === 'router');
  const parts = [L.noticeHealthDesc, ...lines];
  if (hasHeadroom) parts.push(L.noticeHealthHint);
  const toHeadroom = hasHeadroom && items.every((it) => it.type === 'headroom' || it.type === 'router');
  return {
    kind: 'warning',
    title: L.noticeHealthTitle,
    desc: parts.join('\n\n'),
    actions: [{
      label: toHeadroom ? L.noticeHealthGoHeadroom : L.noticeGoChain,
      primary: true,
      onClick: (self) => {
        self.close();
        if (toHeadroom) openSettingsDialog('plugins', 'headroom');
        else openSettingsDialog('proxy', 'vendor');
      },
    }],
  };
}

// 任务名生成失败：哪家供应商、哪个模型、服务端返回的原因。跟随会话起名时供应商一栏
// 写成“会话用的供应商”
function cardTitleGen(notice, L) {
  const provider = String(notice.providerName || '') || L.noticeTitleGenSession;
  const item = L.noticeTitleGenItem
    .replace('{provider}', provider)
    .replace('{model}', String(notice.model || '—'))
    .replace('{error}', String(notice.error || ''));
  return {
    kind: 'error',
    title: L.noticeTitleGenTitle,
    desc: [L.noticeTitleGenDesc, item, L.noticeTitleGenHow].join('\n\n'),
    actions: [{
      label: L.noticeTitleGenGo,
      primary: true,
      onClick: (self) => { self.close(); openSettingsDialog('agents', 'titleGen'); },
    }],
  };
}

// 工具名检查有文件改不了：列出文件、想改成什么、为什么写不进去
function cardToolName(notice, L) {
  const items = (Array.isArray(notice.items) ? notice.items : [])
    .filter((it) => it && typeof it === 'object');
  if (!items.length) return;
  // 报错原文里混着临时文件名（.mcp.json.502418.…tmp），界面上压缩成短语；
  // 认不出的错保留原文、截到 120 字符。原始报错在提示文件里留着
  const errText = (raw) => {
    const s = String(raw || '');
    if (/EACCES|EPERM/i.test(s)) return L.noticeToolNameNoPerm;
    return s.length > 120 ? s.slice(0, 120) + '…' : s;
  };
  const lines = items.map((it) => {
    const renames = (Array.isArray(it.renames) ? it.renames : [])
      .map((x) => `${String((x && x.from) || '')} → ${String((x && x.to) || '')}`).join(listSep());
    return L.noticeToolNameItem
      .replace('{file}', String(it.file || ''))
      .replace('{changes}', renames)
      .replace('{error}', errText(it.error));
  });
  // 说明 + 可复制的命令 + 后续行为。条目之间不空行（路径长，空行会把卡片撑很高）
  const cmd = String(notice.command || '').trim();
  const parts = [L.noticeToolNameDesc, lines.join('\n')];
  if (cmd) parts.push(L.noticeToolNameFix, cmd, L.noticeToolNameAfter);
  else parts.push(L.noticeToolNameFixNoCmd);
  return {
    kind: 'warning',
    title: L.noticeToolNameTitle,
    desc: parts.join('\n\n'),
    actions: [{
      label: L.noticeToolNameGo,
      primary: true,
      onClick: (self) => { self.close(); openSettingsDialog('agents', 'zcode'); },
    }],
  };
}

// 顺序即优先级：链的提示最先，然后是巡检、任务名、工具名
const KINDS = [
  { field: 'notice', seenKey: 'zcodeproProxyChainNoticeSeen', card: cardOf },
  { field: 'health', seenKey: 'zcodeproProxyHealthNoticeSeen', card: cardHealth },
  { field: 'titleGen', seenKey: 'zcodeproTitleGenNoticeSeen', card: cardTitleGen },
  { field: 'toolName', seenKey: 'zcodeproToolNameNoticeSeen', card: cardToolName },
];
const shownBy = {};

function markSeen(kind, at) {
  shownBy[kind.field] = at;
  storeSet(kind.seenKey, at);
}

async function tick() {
  const cfg = await getConfig();
  if ((cfg.features || {}).proxyChainNotice === false) return;
  const res = await rpc('/provider-proxies/migration-notice');
  if (!res || res.ok === false) return;
  for (const kind of KINDS) {
    const n = res[kind.field];
    if (!n || !n.at || !fresh(n.at)) continue;
    if (n.at === shownBy[kind.field] || n.at === storeGet(kind.seenKey)) continue;
    const content = kind.card(n, t());
    // 没有可显示的条目：不弹卡片，照样记为已提示过，下一轮不再处理它
    if (!content) { markSeen(kind, n.at); return; }
    // 右下角被别的卡片占着时由 showCornerCard 排队，前面的关掉后按先后顺序弹出。
    // “已提示过”等卡片真正显示出来再记（onShow）：排队期间不算
    showCornerCard({
      position: 'br',
      key: kind.field,
      ...content,
      onShow: () => markSeen(kind, n.at),
    });
    return;
  }
}

export function startProxyChainNotice() {
  const run = () => { tick().catch(() => { /* 单次失败不影响后续 */ }); };
  run();
  setInterval(() => {
    if (document.hidden) return;
    run();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) run(); });
}
