// “ZCode Pro 增强设置”弹窗：功能开关 + 外观 + 运行状态。
// 顶部标签页切换（视觉参考侧栏“分组/项目”切换）；配置写入 helper（~/.zcode/zcodepro.json）。
import { h, t, rpc, getConfig, clearConfigCache, errText, HELPER_URL, liveBoot, isZhLocale, uiLocale, isCjkLocale, isNewProjectSidebar, DEFAULT_SHORTCUTS, DEFAULT_STATUS_ITEMS, DEFAULT_TURN_ITEMS, STATUS_SESSION_IDS, STATUS_GLOBAL_IDS } from '../core.js';
import { openDialog, dialogFooter, btnPrimary, btnSecondary, btnSmall, settingRow, ensureStyle, showToast, numberField, unitField, confirmTip } from '../ui.js';
import { isManualConn } from '../provider-fields.js';
import { providerModelThinkingFields } from '../provider-model-thinking.js';
import { resolveThinkingOptions } from '../thinking-levels.js';
import { refreshAliases } from './alias.js';
import { migrationCard } from './alias-migration.js';
import { applyStyles, STYLE_DEFAULTS, showStyleHighlight, hideStyleHighlight } from './styles.js';
import { THEME_SKINS, CUSTOM_DEFAULTS } from './theme.js';
import { copyToClipboard, hCopyIcon } from './copy-path.js';
import { claimAutoUpdateRun, getPluginsStatus } from './plugin-updates.js';
import { checkSelfUpdate, peekSelfUpdateCheck, getSelfStatus, startSelfAutoUpdate } from './self-updates.js';
import { defaultContinueText } from './auto-continue.js';
import { promptSettingFromInput } from './prompt-enhance.js';
import { createSessionImportPane } from './session-import.js';
import { createPetPane } from './pet-settings.js';
import { createPiercePane } from './pierce-pane.js';

// 调宿主桥在系统浏览器打开外链；宿主没暴露该能力时静默忽略
function openExternal(url) {
  try { void window.zcode.openExternal(url); } catch { /* ignore */ }
}

// 文件名比较归一：Windows 大小写不敏感、macOS 返回 NFD 分解字符
const sameName = (a, b) => String(a).normalize('NFC').toLowerCase() === String(b).normalize('NFC').toLowerCase();

// 插件市场仓库（设置页“自动更新”行的仓库名链接指向它）
const PLUGINS_REPO_URL = 'https://github.com/duanluan/zcode-plugins';

// 本体升级交互（Headroom 的 pip 与 rtk 的 GitHub Releases 共用）：
// 检查更新 → 升级（helper 后台任务，轮询进度，输出取最后一行、超长省略中间）→
// 进行中可停止；关弹窗不中断升级，重开恢复显示。endpoint 为 /headroom 或 /rtk，
// metaRefresh 在升级完成后刷新各面板自己的版本行与配置。
function makeUpgradeControls({ endpoint, metaRefresh, idleText }) {
  const L = t();
  const state = h('span', { class: 'min-w-0 flex-1 zcodepro-wrap-text text-left text-ui-xs/relaxed text-foreground-subtle' });
  // 失败原因在状态行直显红字（toast 只有 5 秒且易被弹窗遮挡）。
  // idleText：空闲（无检查/升级活动）时该槽位显示调用方给的文本——rtk/headroom
  // 面板用它显示本体位置；一旦有活动（检查中/下载进度/结果），活动文本顶替位置
  const hasIdle = () => typeof idleText === 'function';
  const setState = (text, kind = '') => {
    const shown = text || (hasIdle() ? (idleText() || '') : '');
    // “ · ”前缀：与前面的版本行直接拼成“插件 x · rtk y · 状态/路径”一行；
    // 错误信息不加前缀——它是独立提示，拼在版本行后会读成版本的一部分
    state.textContent = shown ? (kind === 'error' ? shown : ` · ${shown}`) : '';
    state.className = 'min-w-0 flex-1 zcodepro-wrap-text text-left text-ui-xs/relaxed '
      + (kind === 'error' ? 'text-destructive' : 'text-foreground-subtle');
  };
  let latest = null;   // 检查到新版本时记录最新版号，按钮随即转为“升级”
  let busy = false;
  let timer = null;
  const stopPoll = () => { if (timer) { clearInterval(timer); timer = null; } };
  const lastLine = (out) => {
    const lines = String(out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines[lines.length - 1] || '';
  };
  // 进度行只留一行：先去掉工具自带的结尾省略号，超长截中间——
  // 头部（动作+包名）和尾部（大小/百分比）信息量最大，配合样式 truncate 不挤压版本行
  const short = (line) => {
    const v = line.replace(/[.…]{3,}\s*$/, '').trimEnd();
    if (v.length <= 80) return v;
    return v.slice(0, 40) + '…' + v.slice(-39);
  };
  const btn = btnSmall(L.upgradeCheck, () => { void runCheck(); }, 'shrink-0');
  const runCancel = async () => {
    const res = await rpc(endpoint, { method: 'POST', body: { cancelUpgrade: true } });
    if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
    // 收尾交给轮询：任务结束后 tick 会恢复按钮并提示“已停止升级”
  };
  const runUpgrade = async () => {
    if (busy) return;
    busy = true;
    const res = await rpc(endpoint, { method: 'POST', body: { upgrade: true, lang: uiLocale() } });
    busy = false;
    if (!res.ok) {
      btn.textContent = L.upgradeNow;
      showToast(L.failed + ': ' + errText(res), 'error');
      return;
    }
    pollStart();
  };
  const runCheck = async () => {
    if (busy) return;
    if (timer) { void runCancel(); return; } // 升级进行中：按钮此时是“停止升级”
    if (latest) { void runUpgrade(); return; }
    busy = true;
    btn.disabled = true;
    setState(L.upgradeChecking);
    const res = await rpc(endpoint, { method: 'POST', body: { checkUpdate: true, lang: uiLocale() } });
    busy = false;
    btn.disabled = false;
    if (!res.ok) {
      setState(L.upgradeCheckFailed, 'error');
      showToast(L.upgradeCheckFailed + ': ' + errText(res), 'error');
      return;
    }
    if (res.upToDate) {
      latest = null;
      setState(L.upgradeUpToDate.replaceAll('{v}', res.current || ''));
      return;
    }
    latest = res.latest;
    setState(L.upgradeFound.replaceAll('{v}', res.latest || ''));
    btn.textContent = L.upgradeNow;
  };
  const tick = async () => {
    const res = await rpc(endpoint + '/upgrade');
    if (!res.ok) {
      stopPoll();
      latest = null;
      busy = false;
      btn.disabled = false;
      btn.textContent = L.upgradeCheck;
      showToast(L.failed + ': ' + errText(res), 'error');
      return;
    }
    const snap = res.upgrade || {};
    if (snap.running) {
      setState(short(lastLine(snap.output)) || L.upgradeRunning);
      return;
    }
    stopPoll();
    latest = null;
    busy = false;
    btn.disabled = false;
    btn.textContent = L.upgradeCheck;
    if (snap.canceled) {
      setState(L.upgradeStopped);
      return;
    }
    if (snap.error) {
      setState(String(snap.error).split('\n')[0], 'error');
      showToast(L.failed + ': ' + String(snap.error).split('\n')[0], 'error');
      return;
    }
    setState(snap.version ? L.upgradeDone.replaceAll('{v}', snap.version) : L.upgradeFinished);
    showToast(state.textContent, 'success');
    await metaRefresh();
  };
  const pollStart = () => {
    stopPoll();
    // 升级中按钮转为“停止升级”，保持可点（点击即中止）
    btn.disabled = false;
    btn.textContent = L.upgradeStop;
    setState(L.upgradeRunning);
    timer = setInterval(() => { void tick(); }, 1500);
    void tick();
  };
  // 打开弹窗时若升级仍在后台跑，恢复进度显示（关闭弹窗不会中断升级）
  void (async () => {
    const res = await rpc(endpoint + '/upgrade');
    if (res.ok && res.upgrade && res.upgrade.running) pollStart();
  })();
  // 初始化为空闲态（有 idleText 时即显示位置等空闲文本）
  setState('');
  return { btn, state, stop: stopPoll };
}

// 记住上次停留的标签页（一级 + 各级二级），下次打开恢复到原位。
// 存 localStorage 而不是配置文件：属于纯界面状态，不需要同步到别的机器。
// initialTab 显式指定时（如翻译面板的 ⚙ 直达“翻译”）优先用它，不读记忆值。
const SETTINGS_TAB_KEY = 'zcodepro-settings-tab';
const SETTINGS_SUBTAB_KEY = 'zcodepro-settings-subtab';
function readTabMemory(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}
function writeTabMemory(key, patch) {
  try {
    const cur = readTabMemory(key);
    localStorage.setItem(key, JSON.stringify({ ...cur, ...patch }));
  } catch { /* ignore */ }
}

// initialTab 默认空串而不是 'features'：要区分“调用方没指定”（回到上次停留的
// tab）与“调用方明确要求打开功能页”两种意图。之前默认 'features' 会让
// explicitTab 永远有值，记忆功能失效、每次都停在功能页
// 当前打开着的设置弹窗。同一时刻只应有一个：再调用时先把旧的关掉再重开，不叠开新的。
// 叠开过一次：设置弹窗的遮罩不拦点击（pointer-events:none），两个弹窗同时开着时，
// 点在旧弹窗上的操作照常生效——用户看着新弹窗，实际改的是底下那个。
// 关掉再重开（而不是复用旧弹窗切页签）：重开会按当前状态重新读配置，
// 旧弹窗里过时的内容不会被带到新弹窗里。不做定时刷新：为少见的场景每几秒读一次
// 配置不值当，弹窗开着时别处改了配置，重新打开就是最新的
let openSettingsHandle = null;

export function openSettingsDialog(initialTab = '', initialSub = '') {
  if (openSettingsHandle && document.contains(openSettingsHandle.el)) {
    try { openSettingsHandle.close(); } catch { /* ignore */ }
    openSettingsHandle = null;
  }
  ensureStyle();
  const L = t();
  // Headroom / rtk 升级进度轮询的停止句柄：面板代码在 onMount 里赋值，关弹窗时停掉
  let hrUpgradePollStop = null;
  let rtkUpgradePollStop = null;
  let selfUpgradePollStop = null;
  let petPane = null;
  // “正在启动压缩代理”的自动续刷链：每次刷新自续 3 秒、约 2 分钟封顶；
  // 状态本身来自 helper（进程在不在），切页签/重开弹窗重新查询即可接上
  let hrStatusTimer = null;
  let hrStatusTicks = 0;
  openDialog({
    title: L.settingsTitle,
    // 侧边栏导航占约 9.5rem，默认宽度 56rem（.zcodepro-settings-card 自有规则，
    // 不依赖宿主 Tailwind 是否生成了对应类）；最窄 520px 保证内容区可用
    width: 'zcodepro-settings-card',
    bodyClass: 'mt-0',
    overlay: 'none',
    draggable: true,
    posKey: 'settings',
    // 与翻译面板一致：四边/四角可拖动改尺寸，尺寸单独记住（不影响已存的拖动位置）
    resizable: true,
    minWidth: 520,
    minHeight: 360,
    sizeKey: 'settings',
    dismissOnOutside: false,
    onClose: () => {
      openSettingsHandle = null;
      if (hrUpgradePollStop) hrUpgradePollStop();
      if (rtkUpgradePollStop) rtkUpgradePollStop();
      if (selfUpgradePollStop) selfUpgradePollStop();
      if (hrStatusTimer) { clearTimeout(hrStatusTimer); hrStatusTimer = null; }
      try { petPane?.__onClose?.(); } catch { /* ignore */ }
      // 通知外部（翻译面板等）设置已关闭：它们可能在打开期间临时降了层级
      window.dispatchEvent(new CustomEvent('zcodepro:settings-closed'));
    },
    onMount: async ({ body, close, content }) => {
      // 标记设置弹窗：showToast 据此把弹窗内触发的提示居中叠在弹窗上
      if (content) content.setAttribute('data-zcodepro-settings', '1');
      // 标题行：左侧“ZCode Pro”点击跳转 GitHub 仓库；右上角 X 关闭弹窗（替代底部按钮）。
      // h2 仍是拖拽把手——X 上阻止 mousedown 冒泡，避免点关闭时误触发拖拽
      const titleEl = content && content.firstElementChild;
      // 版本行稍后并入标题（要等 health 请求返回），这里先留引用
      let titleLeft = null;
      if (titleEl && titleEl.tagName === 'H2') {
        titleEl.classList.add('flex', 'w-full', 'items-center', 'justify-between');
        const ns = 'http://www.w3.org/2000/svg';
        const mkIcon = (paths, cls) => {
          const svg = h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: cls });
          for (const d of paths) {
            const p2 = document.createElementNS(ns, 'path');
            p2.setAttribute('d', d);
            svg.append(p2);
          }
          return svg;
        };
        titleLeft = h('span', { class: 'flex min-w-0 items-center' }, L.settingsTitle);
        if (typeof window.zcode?.openExternal === 'function') {
          const REPO_URL = 'https://github.com/duanluan/zcode-pro';
          titleLeft.replaceChildren(
            h('span', {
              class: 'cursor-pointer underline-offset-4 hover:underline',
              title: REPO_URL,
              onClick: () => openExternal(REPO_URL),
            }, L.settingsTitle),
            mkIcon(['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'], 'ml-1 inline-block size-4 text-foreground-subtle'));
        }
        // 关闭按钮用文字字形 + 自有样式（.zcodepro-close）：SVG 描边在本应用内不可见
        const closeX = h('button', {
          type: 'button',
          class: 'zcodepro-close',
          title: L.close,
          'aria-label': L.close,
          onMousedown: (e) => { e.stopPropagation(); },
          onClick: () => { close(); },
        }, '✕');
        titleEl.replaceChildren(titleLeft, closeX);
      }
      // 十一个只读请求相互独立：并行取（串行时 headroom 的版本探测一项就约
      // 700ms，弹窗打开明显卡顿）
      const [health, config, agentsRes, visionRes, titleGenRes, titleGenProvidersRes, rtkRes, headroomRes, zcodeConfigRes, translateRes, translateProvidersRes, translateSessionRes, promptEnhanceRes, selfRes, quickPromptRes] = await Promise.all([
        rpc('/health'),
        getConfig(true),
        rpc('/agents'),
        rpc('/vision'),
        rpc('/title-gen?locale=' + encodeURIComponent(uiLocale())),
        rpc('/title-gen/providers'),
        rpc('/rtk'),
        rpc('/headroom'),
        rpc('/zcode-config'),
        rpc('/translate'),
        rpc('/translate/providers'),
        rpc('/translate/session-model'),
        rpc('/prompt-enhance?locale=' + encodeURIComponent(uiLocale())),
        getSelfStatus(),
        rpc('/quick-prompt'),
      ]);
      // 供应商表（含各供应商可选模型）：视觉代理的模型下拉也用这份
      const titleGenProviders = titleGenProvidersRes.ok && Array.isArray(titleGenProvidersRes.providers)
        ? titleGenProvidersRes.providers : [];

      const setFeature = async (key, value) => {
        const res = await rpc('/config', { method: 'POST', body: { features: { [key]: value } } });
        clearConfigCache();
        // 通知常驻功能（如侧栏菜单并入顶栏）立即按新配置启用/停用
        window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
        if (!res.ok) {
          statusLine.replaceChildren(
            h('span', { class: 'text-ui-sm text-destructive' }, L.failed + ': ' + errText(res))
          );
          return false;
        }
        return true;
      };

      // 版本行跟在标题文字后（左留间距）；也是功能开关保存失败时的报错位置
      const statusLine = h('div', {
        class: 'ml-2 flex min-w-0 items-center gap-1.5 text-ui-xs text-foreground-subtle',
        'data-zcodepro-status': '1',
      },
        h('span', { class: 'inline-block size-2 rounded-full ' + (health && health.ok ? 'bg-emerald-500' : 'bg-amber-400') }),
        h('span', { class: 'truncate text-foreground-subtle/70' }, health && health.ok && health.version ? `${health.version} · ${HELPER_URL}` : HELPER_URL)
      );
      if (titleLeft) titleLeft.append(statusLine);

      // 双列网格：功能开关行短小（名称+开关+折行描述），两列排布把 15+ 行压到
      // 一屏内。列间加分隔线、行距拉开（gap-y-1），格内不留底 padding——
      // 悬停底色由行自身圆角承担，避免一格一格的补丁感
      const rows = h('div', { class: 'grid grid-cols-2 gap-x-0 gap-y-1 rounded-xl border border-border p-2 divide-x divide-border' });
      const pluginsStatusLine = h('span', { class: 'zcodepro-wrap-text text-ui-xs/relaxed text-foreground-subtle' }, '…');
      // 状态文字写入统一入口：文本与悬停 title 一起更新（描述位被动态内容替换后
      // 仍保持悬停全文约定）
      const setPluginsStatus = (text) => {
        pluginsStatusLine.textContent = text;
        pluginsStatusLine.setAttribute('title', text);
      };
      const pluginsBtn = btnSmall(L.pluginsCheckNow, () => {
        // 源缺失时按钮是“添加插件源”：点击是显式加源动作（addSource），更新任务
        // 才会注册市场；源在时点击是普通检查更新，不带标志
        void runPluginsUpdate(pluginsSourceMissing ? { addSource: true } : {});
      });
      let pluginsUpdating = false;
      // 市场源缺失标志：初始状态查询写入，点“添加插件源”成功后清掉
      let pluginsSourceMissing = false;
      const runPluginsUpdate = async (body = {}) => {
        // 并发守卫：打开弹窗的自动触发与手动点击可能撞在一起，第二个直接忽略
        if (pluginsUpdating) return;
        // 点“添加插件源”是纯加源动作（helper 只注册市场就返回），进度与结果
        // 文案跟着动作走，别显示成“正在更新插件”
        const isAddSource = body.addSource === true;
        pluginsUpdating = true;
        pluginsBtn.disabled = true;
        setPluginsStatus(isAddSource ? L.pluginsAddingSource : L.pluginsUpdating);
        const res = await rpc('/plugins/update', { method: 'POST', body });
        pluginsUpdating = false;
        pluginsBtn.disabled = false;
        if (!res.ok) {
          // 失败原因常驻状态行（提示条转瞬即逝，只剩“点了没变化”），按钮不动可重试；
          // 失败前缀跟着动作走：加源失败不冒“插件更新失败”
          const msg = (isAddSource ? L.failed : L.pluginsUpdateFailed) + ': ' + errText(res);
          setPluginsStatus(msg);
          showToast(msg, 'error');
          return;
        }
        // 任务没带 addSource 且源缺失（检查更新不该代为注册）：回到缺源状态
        if (res.marketplace === false) {
          pluginsSourceMissing = true;
          setPluginsStatus(L.pluginsSourceMissing);
          pluginsBtn.textContent = L.pluginsAddSource;
          return;
        }
        pluginsSourceMissing = false;
        pluginsBtn.textContent = L.pluginsCheckNow;
        setPluginsStatus(isAddSource
          ? L.pluginsSourceAdded
          : (res.updated > 0
            ? L.pluginsUpdatedDone.replaceAll('{n}', String(res.updated))
            : L.pluginsUpToDate));
        showToast(pluginsStatusLine.textContent, 'success');
      };
      // 单插件安装任务的接回：点安装后关弹窗任务照跑（helper 按插件名去重），
      // 重开弹窗时任务还在跑就继续显示“安装中…”，装完/失败在原卡片上给结果。
      // pendingInstalls：状态查询说在跑、对应卡片还没建出来的名字，卡片建出来时
      // 自己接手；installCards：已建卡片的 runInstall，状态查询晚到时直接触发
      const installCards = new Map();
      const pendingInstalls = new Set();
      const joinInstallIfRunning = (name, runInstall) => {
        installCards.set(name, runInstall);
        if (pendingInstalls.delete(name)) void runInstall();
      };
      void (async () => {
        // 打开设置弹窗时，只有本次 ZCode 启动还没自动更新过才直接更：
        // 同一次启动里反复开关弹窗不再重复下载/更新。开关关闭时只显示可更新数
        // 状态查询在途期间提示“检查中”、按钮先禁用：查询没回来前界面明确在忙，
        // 不会连点检查更新；查询与启动检查共用同一条在途请求（getPluginsStatus 去重）
        setPluginsStatus(L.pluginsChecking);
        pluginsBtn.disabled = true;
        const cfg = await getConfig(true).catch(() => null);
        const res = await getPluginsStatus();
        pluginsBtn.disabled = false;
        if (!res.ok) { setPluginsStatus(errText(res)); return; }
        // 上次点的单插件安装还没跑完：接回同一个任务，安装卡继续显示“安装中…”
        for (const name of res.installing || []) {
          const run = installCards.get(name);
          if (run) void run();
          else pendingInstalls.add(name);
        }
        // 市场源没添加（新装 ZCode / 用户删了源）：状态查询不代为注册，
        // 按钮换成“添加插件源”，点了才注册
        if (res.marketplace === false) {
          pluginsSourceMissing = true;
          pluginsBtn.textContent = L.pluginsAddSource;
          // 加源任务还在跑（上次打开点的，关弹窗不影响任务）：接回同一个任务
          // 等结果，界面保持“正在添加插件源…”。helper 端按动作去重，重复点击/
          // 重复打开都共用同一次执行，跑不出第二份
          if (res.adding) { void runPluginsUpdate({ addSource: true }); return; }
          setPluginsStatus(L.pluginsSourceMissing);
          return;
        }
        pluginsBtn.textContent = L.pluginsCheckNow;
        // 检查更新任务在跑（上次点的，关弹窗不影响任务）：接回同一个任务等结果，
        // 界面保持“正在更新插件…”。helper 端按动作去重，重复点击/重复打开
        // 都共用同一次执行，跑不出第二份
        if (res.updating) { void runPluginsUpdate(); return; }
        const n = (res.updates || []).length;
        if (cfg && (cfg.features || {}).autoUpdatePlugins === true && n > 0 && claimAutoUpdateRun()) {
          void runPluginsUpdate();
          return;
        }
        setPluginsStatus(n > 0
          ? L.pluginsUpdatesFound.replaceAll('{n}', String(n))
          : L.pluginsUpToDate);
      })();

      // ZCode Pro 自身更新行：安装方式与当前版本来自 GET /self；检查走 POST /self，
      // 升级是 helper 后台任务，轮询 GET /self/upgrade 显示进度；关弹窗不中断，重开接回。
      const selfStatusLine = h('span', { class: 'zcodepro-wrap-text text-ui-xs/relaxed text-foreground-subtle' }, '…');
      const setSelfStatus = (text, kind = '') => {
        const shown = text || '';
        selfStatusLine.textContent = shown;
        selfStatusLine.setAttribute('title', shown);
        selfStatusLine.className = 'zcodepro-wrap-text text-ui-xs/relaxed '
          + (kind === 'error' ? 'text-destructive' : 'text-foreground-subtle');
      };
      let selfMethod = '';
      let selfCurrent = '';
      let selfLatest = '';
      let selfNotify = false; // 手动操作时把结果也弹 toast；自动更新由启动检查弹
      let selfCheckBusy = false;
      let selfUpgrading = false;
      let selfPollTimer = null;
      const selfMethodLabel = (m) => (m === 'npm' ? L.selfMethodNpm
        : m === 'pypi' ? L.selfMethodPypi
        : m === 'aur' ? L.selfMethodAur
        : m === 'script' ? L.selfMethodScript : '');
      const showSelfIdle = () => {
        if (selfMethod && selfCurrent) {
          setSelfStatus(L.selfUpdateIdle.replaceAll('{v}', selfCurrent).replaceAll('{method}', selfMethodLabel(selfMethod)));
        } else if (selfCurrent) {
          setSelfStatus(L.selfUpdateIdleUnknown.replaceAll('{v}', selfCurrent));
        } else {
          setSelfStatus('');
        }
      };
      const selfLastLine = (out) => {
        const lines = String(out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        return lines[lines.length - 1] || '';
      };
      const selfShortLine = (line) => {
        const v = line.replace(/[.…]{3,}\s*$/, '').trimEnd();
        if (v.length <= 80) return v;
        return v.slice(0, 40) + '…' + v.slice(-39);
      };
      const stopSelfPoll = () => { if (selfPollTimer) { clearInterval(selfPollTimer); selfPollTimer = null; } };
      selfUpgradePollStop = stopSelfPoll;
      const selfShowError = (msg) => {
        setSelfStatus(msg, 'error');
        if (selfNotify) showToast(msg, 'error');
      };
      const selfShowSuccess = (msg) => {
        setSelfStatus(msg);
        if (selfNotify) showToast(msg, 'success');
      };
      const selfTick = async () => {
        const res = await rpc('/self/upgrade');
        if (!res.ok) {
          stopSelfPoll();
          selfUpgrading = false;
          selfLatest = '';
          selfBtn.disabled = false;
          selfBtn.textContent = L.upgradeCheck;
          selfShowError(L.selfUpdateFailed + ': ' + (errText(res) || L.failed));
          return;
        }
        const snap = res.upgrade || {};
        if (snap.running || (!snap.done && !snap.canceled && !snap.error && snap.startedAt != null)) {
          selfUpgrading = true;
          selfBtn.disabled = false;
          selfBtn.textContent = L.upgradeStop;
          setSelfStatus(selfShortLine(selfLastLine(snap.output)) || L.upgradeRunning);
          return;
        }
        stopSelfPoll();
        selfUpgrading = false;
        selfBtn.disabled = false;
        selfBtn.textContent = L.upgradeCheck;
        selfLatest = '';
        // helper 重启后任务快照为空（无 startedAt）：按已停止收尾，别一直轮询
        if (snap.canceled || (!snap.done && !snap.error && snap.startedAt == null)) {
          setSelfStatus(L.upgradeStopped);
          return;
        }
        if (snap.error) {
          selfShowError(String(snap.error).split('\n')[0]);
          return;
        }
        if (snap.upToDate) {
          if (snap.version) selfCurrent = String(snap.version);
          setSelfStatus(L.upgradeUpToDate.replaceAll('{v}', selfCurrent));
          return;
        }
        if (snap.version) selfCurrent = String(snap.version);
        selfShowSuccess(L.selfUpdateDoneRestart.replaceAll('{v}', selfCurrent || snap.version || ''));
      };
      const startSelfPoll = () => {
        stopSelfPoll();
        selfUpgrading = true;
        selfBtn.disabled = false;
        selfBtn.textContent = L.upgradeStop;
        setSelfStatus(L.upgradeRunning);
        selfPollTimer = setInterval(() => { void selfTick(); }, 1500);
        void selfTick();
      };
      const startSelfUpgrade = async () => {
        if (selfUpgrading) return;
        selfNotify = true;
        const res = await rpc('/self', { method: 'POST', body: { upgrade: true, lang: uiLocale() } });
        if (!res.ok) {
          selfBtn.textContent = L.upgradeNow;
          selfShowError(L.selfUpdateFailed + ': ' + (errText(res) || L.failed));
          return;
        }
        startSelfPoll();
      };
      const onSelfCancel = async () => {
        const res = await rpc('/self', { method: 'POST', body: { cancelUpgrade: true } });
        if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
      };
      const onSelfCheck = async () => {
        if (selfCheckBusy) return;
        selfCheckBusy = true;
        selfNotify = true;
        selfBtn.disabled = true;
        setSelfStatus(L.upgradeChecking);
        const res = await checkSelfUpdate({ force: true });
        selfCheckBusy = false;
        selfBtn.disabled = false;
        // 等检查结果期间初始检查可能已触发了自动更新：保留升级状态，别把按钮和文案改回检查结果
        if (selfUpgrading) return;
        if (!res.ok) {
          selfBtn.textContent = L.upgradeCheck;
          selfShowError(L.upgradeCheckFailed + ': ' + (errText(res) || L.failed));
          return;
        }
        selfCurrent = String(res.current || selfCurrent || '');
        selfMethod = typeof res.method === 'string' ? res.method : selfMethod;
        if (res.upToDate) {
          selfLatest = '';
          selfBtn.textContent = L.upgradeCheck;
          setSelfStatus(L.upgradeUpToDate.replaceAll('{v}', selfCurrent));
          return;
        }
        if (!selfMethod) {
          selfLatest = '';
          selfBtn.textContent = L.upgradeCheck;
          setSelfStatus(L.selfUpdateFoundManual.replaceAll('{v}', res.latest || ''));
          return;
        }
        selfLatest = String(res.latest || '');
        selfBtn.textContent = L.upgradeNow;
        setSelfStatus(L.upgradeFound.replaceAll('{v}', selfLatest));
      };
      const onSelfBtn = async () => {
        if (selfUpgrading) { await onSelfCancel(); return; }
        if (selfLatest && !selfCheckBusy) { await startSelfUpgrade(); return; }
        await onSelfCheck();
      };
      const selfBtn = btnSmall(L.upgradeCheck, () => { void onSelfBtn(); }, 'shrink-0');
      // 初始状态来自 GET /self：有升级在跑就接回进度，否则显示版本与安装方式
      if (selfRes && selfRes.ok) {
        selfCurrent = String(selfRes.current || '');
        selfMethod = typeof selfRes.method === 'string' ? selfRes.method : '';
        if (selfRes.upgrade && selfRes.upgrade.running) startSelfPoll();
        else showSelfIdle();
      } else if (selfRes) {
        setSelfStatus(errText(selfRes) || L.failed, 'error');
      }
      // 打开弹窗时拿到检查结果后的显示与自动更新；开了自动更新且本次启动
      // 还没自动更新过就直接更，否则只显示检查结果
      const applySelfCheckResult = async (res) => {
        if (selfUpgrading) return; // 升级已在跑（如启动时触发）：保留进度显示
        selfBtn.disabled = false;
        if (!res.ok) {
          selfNotify = false;
          selfBtn.textContent = L.upgradeCheck;
          selfShowError(L.upgradeCheckFailed + ': ' + (errText(res) || L.failed));
          return;
        }
        selfCurrent = String(res.current || selfCurrent || '');
        selfMethod = typeof res.method === 'string' ? res.method : selfMethod;
        if ((config.features || {}).autoUpdateSelf === true && !res.upToDate && selfMethod) {
          const run = startSelfAutoUpdate();
          if (run) {
            selfLatest = String(res.latest || '');
            selfNotify = false;
            selfUpgrading = true;
            selfBtn.disabled = false;
            selfBtn.textContent = L.upgradeStop;
            setSelfStatus(L.upgradeRunning);
            const out = await run;
            if (!selfUpgrading) return;
            selfUpgrading = false;
            selfBtn.textContent = L.upgradeCheck;
            selfLatest = '';
            if (!out.ok) { selfShowError(L.selfUpdateFailed + ': ' + (out.error || '')); return; }
            if (out.canceled) { setSelfStatus(L.upgradeStopped); return; }
            if (out.upToDate) {
              if (out.version) selfCurrent = String(out.version);
              setSelfStatus(L.upgradeUpToDate.replaceAll('{v}', selfCurrent));
              return;
            }
            if (out.version) selfCurrent = String(out.version);
            else if (res.latest) selfCurrent = String(res.latest);
            setSelfStatus(L.selfUpdateDoneRestart.replaceAll('{v}', selfCurrent));
            return;
          }
        }
        if (res.upToDate) {
          selfLatest = '';
          selfBtn.textContent = L.upgradeCheck;
          setSelfStatus(L.upgradeUpToDate.replaceAll('{v}', selfCurrent));
          return;
        }
        if (!selfMethod) {
          selfLatest = '';
          selfBtn.textContent = L.upgradeCheck;
          setSelfStatus(L.selfUpdateFoundManual.replaceAll('{v}', res.latest || ''));
          return;
        }
        selfLatest = String(res.latest || '');
        selfBtn.textContent = L.upgradeNow;
        setSelfStatus(L.upgradeFound.replaceAll('{v}', selfLatest));
      };
      void (async () => {
        // 打开设置弹窗时：先找回本页里最近一次成功检查的结果（关掉再打开直接显示，
        // 不重复请求也不让用户再点）；没有缓存或版本/安装方式已变（例如刚更新完）才重新查。
        // 重新查时与启动检查共用同一条在途请求
        const cached = peekSelfUpdateCheck();
        const cachedFresh = cached && selfRes && selfRes.ok
          && String(cached.current || '') === String(selfRes.current || '')
          && String(cached.method || '') === String(selfRes.method || '');
        if (cachedFresh) {
          await applySelfCheckResult(cached);
          return;
        }
        if (selfUpgrading) return;
        selfBtn.disabled = true;
        setSelfStatus(L.upgradeChecking);
        const res = await checkSelfUpdate({ force: true });
        if (selfUpgrading) return;
        await applySelfCheckResult(res);
      })();

      // 会话快捷切换：入口键位（“快捷键”标签页可改）；此处定义在 refreshRows 之前，
      // 功能行的描述与快捷键面板共用同一份当前键位
      const HK_ACTIONS = [
        ['switchLast', 'hkAltZ'],
        ['switchPrev', 'hkAltX'],
        ['switchNext', 'hkAltC'],
        ['switchRecent', 'hkAltE'],
        ['switchAttention', 'hkAltR'],
      ];
      const hkNames = () => ({
        switchLast: L.hkNameLast, switchPrev: L.hkNamePrev, switchNext: L.hkNameNext,
        switchRecent: L.hkNameRecent, switchAttention: L.hkNameAttention,
      });
      // 当前生效键位：配置里合法的单字符覆盖默认，其余回退默认
      const hkKeys = () => {
        const sc = config.shortcuts || {};
        const keys = {};
        for (const [a] of HK_ACTIONS) {
          keys[a] = /^[a-z0-9]$/.test(sc[a]) ? sc[a] : DEFAULT_SHORTCUTS[a];
        }
        return keys;
      };
      // 开关描述按当前键位渲染（改键后 refreshRows 重绘即更新）；
      // prev/next 出现在“按住 alt 再按 {prev}/{next}”语境，用裸键位避免 alt 重复
      const sessionSwitchDesc = () => {
        const k = hkKeys();
        return L.featureSessionSwitchDesc
          .replaceAll('{last}', 'alt+' + k.switchLast)
          .replaceAll('{prev}', k.switchPrev)
          .replaceAll('{next}', k.switchNext)
          .replaceAll('{recent}', 'alt+' + k.switchRecent)
          .replaceAll('{attention}', 'alt+' + k.switchAttention);
      };

      const refreshRows = () => {
        const f = config.features || {};
        rows.replaceChildren(
          // 3.16.1 起官方“编辑项目”支持修改名称：别名停用，此行只描述其余三项；
          // 仍有存量别名时在最上方放迁移卡片（卡片自管移除，这里每次重建）
          ...(isNewProjectSidebar() ? [migrationCard()] : []),
          settingRow(L.featureProjectMenu, isNewProjectSidebar() ? L.featureProjectMenuDescNew : L.featureProjectMenuDesc, f.projectMenu !== false, async () => {
            const next = !(f.projectMenu !== false);
            if (await setFeature('projectMenu', next)) f.projectMenu = next;
            refreshRows();
            // 关闭后立即还原真实名称；开启则按表重新渲染
            await refreshAliases();
          }),
          settingRow(L.featureTaskOrder, L.featureTaskOrderDesc, f.taskOrder !== false, async () => {
            const next = !(f.taskOrder !== false);
            if (await setFeature('taskOrder', next)) f.taskOrder = next;
            refreshRows();
          }),
          settingRow(L.featureSessionSwitch, sessionSwitchDesc(), f.sessionSwitch !== false, async () => {
            const next = !(f.sessionSwitch !== false);
            if (await setFeature('sessionSwitch', next)) f.sessionSwitch = next;
            refreshRows();
          }),
          settingRow(L.featureTitleLock, L.featureTitleLockDesc, f.titleLock !== false, async () => {
            const next = !(f.titleLock !== false);
            if (await setFeature('titleLock', next)) f.titleLock = next;
            refreshRows();
          }),
          settingRow(L.featurePinnedCollapse, L.featurePinnedCollapseDesc, f.pinnedCollapse !== false, async () => {
            const next = !(f.pinnedCollapse !== false);
            if (await setFeature('pinnedCollapse', next)) f.pinnedCollapse = next;
            refreshRows();
          }),
          settingRow(L.featureFileActions, L.featureFileActionsDesc, f.fileActions !== false, async () => {
            const next = !(f.fileActions !== false);
            if (await setFeature('fileActions', next)) f.fileActions = next;
            refreshRows();
          }),
          settingRow(L.featureImageCopy, L.featureImageCopyDesc, f.imageCopy !== false, async () => {
            const next = !(f.imageCopy !== false);
            if (await setFeature('imageCopy', next)) f.imageCopy = next;
            refreshRows();
          }),
          settingRow(L.featureTableCopy, L.featureTableCopyDesc, f.tableCopy !== false, async () => {
            const next = !(f.tableCopy !== false);
            if (await setFeature('tableCopy', next)) f.tableCopy = next;
            refreshRows();
          }),
          settingRow(L.featureTableImage, L.featureTableImageDesc, f.tableImage !== false, async () => {
            const next = !(f.tableImage !== false);
            if (await setFeature('tableImage', next)) f.tableImage = next;
            refreshRows();
          }),
          settingRow(L.featureSessionLink, L.featureSessionLinkDesc, f.sessionLink !== false, async () => {
            const next = !(f.sessionLink !== false);
            if (await setFeature('sessionLink', next)) f.sessionLink = next;
            refreshRows();
          }),
          settingRow(L.featureComposerProvider, L.featureComposerProviderDesc, f.composerProvider !== false, async () => {
            const next = !(f.composerProvider !== false);
            if (await setFeature('composerProvider', next)) f.composerProvider = next;
            refreshRows();
          }),
          settingRow(L.featureComposerEditModel, L.featureComposerEditModelDesc, f.composerEditModel !== false, async () => {
            const next = !(f.composerEditModel !== false);
            if (await setFeature('composerEditModel', next)) f.composerEditModel = next;
            refreshRows();
          }),
          settingRow(L.featureModelListFetch, L.featureModelListFetchDesc, f.modelListFetch !== false, async () => {
            const next = !(f.modelListFetch !== false);
            if (await setFeature('modelListFetch', next)) f.modelListFetch = next;
            refreshRows();
          }),
          settingRow(L.featureSandboxReclaim, L.featureSandboxReclaimDesc, f.sandboxReclaim !== false, async () => {
            const next = !(f.sandboxReclaim !== false);
            if (await setFeature('sandboxReclaim', next)) f.sandboxReclaim = next;
            refreshRows();
          }),
          settingRow(L.featurePluginCardRetry, L.featurePluginCardRetryDesc, f.pluginCardRetry !== false, async () => {
            const next = !(f.pluginCardRetry !== false);
            if (await setFeature('pluginCardRetry', next)) f.pluginCardRetry = next;
            refreshRows();
          }),
          settingRow(L.featureWsRunning, L.featureWsRunningDesc, f.wsRunningSpin !== false, async () => {
            const next = !(f.wsRunningSpin !== false);
            if (await setFeature('wsRunningSpin', next)) f.wsRunningSpin = next;
            refreshRows();
          }),
          settingRow(L.featureSubagentIcon, L.featureSubagentIconDesc, f.subagentIcon !== false, async () => {
            const next = !(f.subagentIcon !== false);
            if (await setFeature('subagentIcon', next)) f.subagentIcon = next;
            refreshRows();
          }),
          settingRow(L.featureNewtabPanels, L.featureNewtabPanelsDesc, f.newtabPanels !== false, async () => {
            const next = !(f.newtabPanels !== false);
            if (await setFeature('newtabPanels', next)) f.newtabPanels = next;
            refreshRows();
          }),
          (() => {
            // 标题 = “自动更新 duanluan/zcode-plugins”，仓库名可点击跳转仓库
            const repoLink = h('span', {
              class: 'cursor-pointer underline-offset-4 hover:underline',
              title: PLUGINS_REPO_URL,
              onClick: (ev) => { ev.stopPropagation(); openExternal(PLUGINS_REPO_URL); },
            }, L.featureAutoUpdatePluginsRepo);
            const row = settingRow('', '', f.autoUpdatePlugins === true, async () => {
              const next = !(f.autoUpdatePlugins === true);
              if (await setFeature('autoUpdatePlugins', next)) f.autoUpdatePlugins = next;
              refreshRows();
            }, h('div', { class: 'flex items-center gap-2' }, pluginsBtn));
            // 标题行：自动更新 <链接>；描述位放状态字（检查结果/更新进度）
            const nameEl = row.querySelector('.text-ui-sm.font-medium');
            if (nameEl) {
              nameEl.replaceChildren(
                document.createTextNode(L.featureAutoUpdatePlugins + ' '),
                repoLink,
              );
            }
            const descEl = row.querySelector('[data-zcodepro-row-desc]');
            if (descEl) {
              // 状态行可能是一整段报错：去掉描述位的两行省略钳制，换行显示完整
              descEl.classList.remove('zcodepro-row-desc');
              descEl.replaceChildren(pluginsStatusLine);
              descEl.setAttribute('title', descEl.textContent.trim());
            }
            return row;
          })(),
          (() => {
            const row = settingRow('', '', f.autoUpdateSelf === true, async () => {
              const next = !(f.autoUpdateSelf === true);
              if (await setFeature('autoUpdateSelf', next)) f.autoUpdateSelf = next;
              refreshRows();
            }, h('div', { class: 'flex items-center gap-2' }, selfBtn));
            const nameEl = row.querySelector('.text-ui-sm.font-medium');
            if (nameEl) nameEl.textContent = L.featureAutoUpdateSelf;
            const descEl = row.querySelector('[data-zcodepro-row-desc]');
            if (descEl) {
              descEl.classList.remove('zcodepro-row-desc');
              descEl.replaceChildren(selfStatusLine);
              descEl.setAttribute('title', selfStatusLine.textContent.trim());
            }
            return row;
          })(),
        );
      };
      refreshRows();

      // 底部交流卡片：QQ 群 + 微信群，同一行两列。
      // QQ 群点击用宿主 openExternal 打开系统浏览器（宿主没该能力时不出 QQ 卡）；
      // 微信群点击把微信号复制到剪贴板，不依赖宿主能力
      const WECHAT_ID = 'ai4only';
      const ns = 'http://www.w3.org/2000/svg';
      const extIcon = () => {
        const icon = h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
          'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
          class: 'size-4 shrink-0 text-foreground-subtle' });
        for (const d of ['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6']) {
          const p2 = document.createElementNS(ns, 'path');
          p2.setAttribute('d', d);
          icon.append(p2);
        }
        return icon;
      };
      const communityCard = (title, desc, icon, onClick) => h('div', {
        class: 'flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-border p-2 transition-colors hover:bg-surface-hover',
        onClick,
      },
        h('div', { class: 'min-w-0' },
          h('div', { class: 'truncate text-ui-sm font-medium text-foreground' }, title),
          h('div', { class: 'mt-0.5 truncate text-ui-xs/relaxed text-foreground-subtle' }, desc)),
        icon());
      const communityCards = h('div', { class: 'mt-3 grid grid-cols-2 gap-2' },
        ...(typeof window !== 'undefined' && typeof window.zcode?.openExternal === 'function'
          ? [communityCard(L.qqGroupTitle, L.qqGroupDesc, extIcon, () => openExternal('https://qm.qq.com/q/WXuISJK3ug'))]
          : []),
        communityCard(L.wechatGroupTitle, L.wechatGroupDesc.replaceAll('{id}', WECHAT_ID),
          () => hCopyIcon('size-4 shrink-0 text-foreground-subtle'),
          async () => {
            if (await copyToClipboard(WECHAT_ID)) showToast(L.wechatIdCopied, 'success');
          }));

      // 标签页切换：功能（现有内容）/ 外观 / 全局提示词 / 视觉代理
      // initialTab 供面板等入口直达指定标签（如翻译面板的 ⚙ 打开“翻译”页）；
      // 未显式指定时恢复上次停留的一级 tab（tabDefs 建好后再校验合法性）
      const explicitTab = typeof initialTab === 'string' && initialTab ? initialTab : '';
      const tabMemory = readTabMemory(SETTINGS_TAB_KEY);
      let activeTab = explicitTab || (typeof tabMemory.last === 'string' ? tabMemory.last : '') || 'features';
      // 旧版把 vision/headroom/rtk 记成一级 tab（外部直达调用传旧值也一样）：
      // 三个页并入“插件”一级页后，按旧值落到对应的二级页签
      const legacyPluginSub = ['vision', 'headroom', 'rtk'].includes(activeTab) ? activeTab : '';
      if (legacyPluginSub) activeTab = 'plugins';
      // 二级页登记表：一级页有细分页面时登记「子页列表 / 当前子页 / 切换函数」，
      // 侧边栏统一按它渲染缩进的二级项（外观 / 行为 / 插件 / 代理）
      const subNavs = {};
// 二级 tab 记忆：每页一条 key（styles / agents / proxy），默认值保持原行为
      const subMemory = readTabMemory(SETTINGS_SUBTAB_KEY);
      const savedSub = (key, fallback) => (typeof subMemory[key] === 'string' && subMemory[key]) || fallback;
      const rememberSub = (key, value) => writeTabMemory(SETTINGS_SUBTAB_KEY, { [key]: value });
      // 插件更新卡片：显示 duanluan-zcode-plugins 市场状态，一键更新（helper /plugins/* 端点）；
      // 状态异步加载，打开弹窗不等待

      const paneFeatures = h('div', { role: 'tabpanel', class: 'mt-2' },
        h('div', {}, rows),
        communityCards,
      );
      // “快捷键”：五个入口键可改（点“修改”后按下新键，字母/数字，Esc 取消），
      // 弹窗内通用键（↑/↓、Enter、Esc、松开 alt）固定只读；开关仍在“功能”标签页。
      // 键位与名称定义（HK_ACTIONS/hkNames/hkKeys）在 refreshRows 前共用
      let hkRecording = null; // 正在录制新键的动作（null = 未在录制）
      let hkKeyHandler = null;
      const hkCard = h('div', { class: 'divide-y divide-border rounded-xl border border-border' });
      const hkCell = (keyLabel, desc, extra) => h('div', { class: 'flex items-start gap-3 px-3 py-2.5' },
        h('kbd', {
          class: 'shrink-0 min-w-20 rounded-md border border-border px-2 py-0.5 text-center text-ui-xs text-foreground-subtle',
          style: 'font-family: ui-monospace, SFMono-Regular, Menlo, monospace; line-height: 1.5;',
        }, keyLabel),
        h('div', { class: 'min-w-0 flex-1 text-ui-sm text-foreground-subtle' }, desc),
        extra ? h('div', { class: 'ml-auto shrink-0 pl-3' }, extra) : null);
      const renderShortcuts = () => {
        const keys = hkKeys();
        const names = hkNames();
        hkCard.replaceChildren(
          ...HK_ACTIONS.map(([a, descKey]) => {
            const recording = hkRecording === a;
            return hkCell(
              recording ? L.hkRecording : 'alt + ' + keys[a],
              L[descKey],
              btnSmall(recording ? L.hkRecording : L.hkModify, () => { recording ? stopHkRecording() : startHkRecording(a); }));
          }),
          hkCell('↑ / ↓', L.hkArrow.replaceAll('{prev}', keys.switchPrev).replaceAll('{next}', keys.switchNext)),
          hkCell('Enter', L.hkEnter),
          hkCell('Esc', L.hkEsc));
      };
      const stopHkRecording = () => {
        hkRecording = null;
        if (hkKeyHandler) {
          document.removeEventListener('keydown', hkKeyHandler, true);
          hkKeyHandler = null;
        }
        renderShortcuts();
      };
      const startHkRecording = (action) => {
        hkRecording = action;
        if (!hkKeyHandler) {
          // 绑定本次弹窗实例：弹窗关闭（哪怕马上重开新弹窗）后旧监听器自摘，
          // 不会吞掉新弹窗里的按键
          const myOverlay = document.querySelector('.zcodepro-overlay');
          hkKeyHandler = (e) => {
            if (!myOverlay || !myOverlay.isConnected) { stopHkRecording(); return; }
            if (e.isComposing) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.key === 'Escape') { stopHkRecording(); return; }
            const k = e.key.toLowerCase();
            if (!/^[a-z0-9]$/.test(k)) { showToast(L.hkInvalid, 'warning'); return; }
            const keys = hkKeys();
            const names = hkNames();
            const conflict = HK_ACTIONS.find(([a]) => a !== hkRecording && keys[a] === k);
            if (conflict) {
              showToast(L.hkConflict.replaceAll('{k}', k).replaceAll('{name}', names[conflict[0]]), 'warning');
              return;
            }
            const a = hkRecording;
            stopHkRecording();
            void (async () => {
              const res = await rpc('/config', { method: 'POST', body: { shortcuts: { [a]: k } } });
              clearConfigCache();
              window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
              if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); renderShortcuts(); return; }
              if (res.config && res.config.shortcuts) config.shortcuts = res.config.shortcuts;
              showToast(L.hkSaved, 'success');
              refreshRows(); // 功能标签页的开关描述跟随新键位
              renderShortcuts();
            })();
          };
          document.addEventListener('keydown', hkKeyHandler, true);
        }
        renderShortcuts();
      };
      renderShortcuts();
      // 重置为默认：五个入口键一次性写回默认值，保存路径与单个改键一致
      const resetShortcuts = async () => {
        stopHkRecording(); // 录制进行中点重置：先结束录制再写回默认
        const all = {};
        for (const [a] of HK_ACTIONS) all[a] = DEFAULT_SHORTCUTS[a];
        const res = await rpc('/config', { method: 'POST', body: { shortcuts: all } });
        clearConfigCache();
        window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
        if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return; }
        if (res.config && res.config.shortcuts) config.shortcuts = res.config.shortcuts;
        showToast(L.hkResetDone, 'success');
        refreshRows(); // 功能标签页的开关描述跟随默认键位
        renderShortcuts();
      };
      const paneShortcuts = h('div', { role: 'tabpanel', style: 'display:none' },
        h('div', { class: 'mb-2 text-ui-sm font-medium' }, L.hkTitle),
        h('div', { class: 'mb-2 flex items-center gap-2' },
          h('div', { class: 'min-w-0 flex-1 text-ui-xs/relaxed text-foreground-subtle' }, L.hkEditHint),
          h('div', { class: 'shrink-0' }, btnSmall(L.hkReset, () => { void resetShortcuts(); }))),
        hkCard,
      );
      const paneStyles = h('div', { role: 'tabpanel', style: 'display:none' });
      const panePerf = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneAgents = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneProxy = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneSync = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneImport = createSessionImportPane();
      const paneVision = h('div', { role: 'tabpanel', class: 'mt-2', style: 'display:none' });
      const paneRtk = h('div', { role: 'tabpanel', class: 'mt-2', style: 'display:none' });
      const paneHeadroom = h('div', { role: 'tabpanel', class: 'mt-2', style: 'display:none' });
      // “插件”一级页：Vision / Headroom / rtk 三个原一级页并入它的二级页签
      const panePlugins = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneAutoContinue = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneTitleGen = h('div', { role: 'tabpanel', style: 'display:none' });
      const panePromptEnhance = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneTranslate = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneQuickPrompt = h('div', { role: 'tabpanel', style: 'display:none' });
      const paneDebug = h('div', { role: 'tabpanel', style: 'display:none' });
      petPane = createPetPane(config);
      const panePet = petPane;
      const panes = { features: paneFeatures, shortcuts: paneShortcuts, styles: paneStyles, pet: panePet, perf: panePerf, agents: paneAgents, proxy: paneProxy, sync: paneSync, import: paneImport, plugins: panePlugins, translate: paneTranslate, debug: paneDebug };
      // 一级 tab 顺序：功能 → 外观 → 桌面宠物 → 行为 → 性能 → 快捷键 → 代理/同步/插件页
      const tabDefs = [
        ['features', L.tabFeatures],
        ['styles', L.tabStyles],
        ['pet', L.tabPet],
        ['agents', L.tabBehavior],
        ['perf', L.tabPerformance],
        ['shortcuts', L.tabShortcuts],
        ['sync', L.tabSync],
        ['translate', L.tabTranslate],
        ['import', L.tabImport],
        ['plugins', L.tabPlugins],
        ['proxy', L.tabProxy],
        // “调试”标签页只对开发模式生效的用户显示（配置开关或 ZCODEPRO_DEV=1），
        // 普通用户不可见
        ...(config.devMode === true || config.devActive === true ? [['debug', L.tabDebug]] : []),
      ];
      // 左侧导航：一级页按原顺序排成一列；有二级页的一级页作为可点分组标题，
      // 二级页缩进列在下面，全部可见，放不下时侧栏自己滚动
      const sidebar = h('div', { role: 'tablist', 'aria-orientation': 'vertical', class: 'zcodepro-settings-nav' });
      const renderTabs = () => {
        const items = [];
        for (const [id, label] of tabDefs) {
          const sub = subNavs[id];
          if (!sub) {
            items.push(h('button', {
              type: 'button', role: 'tab', class: 'zcodepro-settings-nav-item',
              'aria-selected': String(activeTab === id),
              'data-state': activeTab === id ? 'active' : 'inactive',
              onClick: () => switchTab(id),
            }, label));
            continue;
          }
          const activeSub = sub.active();
          items.push(h('button', {
            type: 'button', role: 'tab', class: 'zcodepro-settings-nav-group',
            'aria-selected': String(activeTab === id),
            'data-state': activeTab === id ? 'active' : 'inactive',
            onClick: () => switchTab(id),
          }, label));
          for (const [sid, slabel] of sub.subs) {
            const active = activeTab === id && activeSub === sid;
            items.push(h('button', {
              type: 'button', role: 'tab', class: 'zcodepro-settings-nav-item zcodepro-settings-nav-sub',
              'aria-selected': String(active),
              'data-state': active ? 'active' : 'inactive',
              onClick: () => {
                if (activeTab !== id) switchTab(id);
                sub.select(sid);
              },
            }, slabel));
          }
        }
        sidebar.replaceChildren(...items);
      };
      const switchTab = (name) => {
        activeTab = name;
        // 记住一级页，下次打开回到这里
        writeTabMemory(SETTINGS_TAB_KEY, { last: name });
        // 切走“快捷键”页面时结束键位录制：否则在其它页面打字会被录制监听吞掉
        if (name !== 'shortcuts' && hkRecording) stopHkRecording();
        for (const [id, pane] of Object.entries(panes)) pane.style.display = id === name ? '' : 'none';
        if (name === 'import') paneImport.__onShow?.();
        try { petPane?.__setVisible?.(name === 'pet'); } catch { /* ignore */ }
        renderTabs();
        // 激活项滚进视野：侧栏较长时，从外部直达的页面可能在可视区外
        try {
          const el = sidebar.querySelector('.zcodepro-settings-nav-sub[data-state="active"]')
            || sidebar.querySelector('[data-state="active"]');
          el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        } catch { /* ignore */ }
      };
      // 登记给单实例逻辑用：已开着时再打开，先把它关掉
      openSettingsHandle = { el: content.closest('.zcodepro-overlay') || content, close };
      // 记忆的 tab 可能已不存在（版本升级删了某页等）：退回“功能”；
      // 快捷提示词挪进“行为”二级页后，旧记忆直接带到新位置
      if (activeTab === 'quickPrompt') {
        activeTab = 'agents';
        rememberSub('agents', 'quickPrompt');
      }
      activeTab = tabDefs.some(([id]) => id === activeTab) ? activeTab : 'features';
      // —— “插件”一级页的二级页：Vision / Headroom / rtk（原三个一级页并入） ——
      // 结构同“代理”页：二级页登记进 subNavs，侧边栏统一渲染；选择记进
      // subMemory，下次打开回原位
      const PLUGINS_SUBS = ['vision', 'headroom', 'rtk'];
      const wantedPluginsSub = (initialTab === 'plugins' && PLUGINS_SUBS.includes(initialSub))
        ? initialSub : (legacyPluginSub || savedSub('plugins', ''));
      let pluginsSubTab = PLUGINS_SUBS.includes(wantedPluginsSub) ? wantedPluginsSub : 'vision';
      const showPluginsSub = (id) => {
        if (!PLUGINS_SUBS.includes(id)) return;
        pluginsSubTab = id;
        rememberSub('plugins', id);
        paneVision.style.display = id === 'vision' ? '' : 'none';
        paneHeadroom.style.display = id === 'headroom' ? '' : 'none';
        paneRtk.style.display = id === 'rtk' ? '' : 'none';
        renderTabs();
      };
      subNavs.plugins = {
        subs: [['vision', L.tabVision], ['headroom', L.tabHeadroom], ['rtk', L.tabRtk]],
        active: () => pluginsSubTab,
        select: showPluginsSub,
      };
      panePlugins.append(paneVision, paneHeadroom, paneRtk);
      paneVision.style.display = pluginsSubTab === 'vision' ? '' : 'none';
      paneHeadroom.style.display = pluginsSubTab === 'headroom' ? '' : 'none';
      paneRtk.style.display = pluginsSubTab === 'rtk' ? '' : 'none';
      // 注意：真正的首次切换推迟到 onMount 末尾（所有 pane 都建好并 append 之后）。
      // 侧边栏在这里不渲染，避免内容区在 pane 未就绪时切过去留下空白。

      // “样式”：一行两项、相关项同行；无描述文字，悬停名称显示 tip；
      // 数字框滚轮/手输调节，改完即存即生效
      const savedStyles = config.styles || {};
      let saveTimer = null;
      let pendingStyles = {};
      const persistStyles = (partial) => {
        // 防抖期间的多次改动合并提交：150ms 内连调两个字段时前一个不能丢
        Object.assign(pendingStyles, partial);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(async () => {
          const body = pendingStyles;
          pendingStyles = {};
          const res = await rpc('/config', { method: 'POST', body: { styles: body } });
          clearConfigCache();
          if (res.ok) applyStyles((res.config && res.config.styles) || savedStyles);
          else showToast(L.failed + ': ' + errText(res), 'error');
        }, 150);
      };
      // 聚焦预览接线：聚焦标出影响位置（取输入框当前值，打开弹窗后调过的值
      // 不在 savedStyles 快照里），调值提交时黄条随新值实时变宽变窄
      const bindHighlight = (field, key) => {
        field.el.addEventListener('focus', () => showStyleHighlight(key, field.get()));
        field.el.addEventListener('blur', () => hideStyleHighlight());
      };
      const styleCell = (name, tip, key, { min = 0, max = 48, step = 1, unit = 'px' } = {}) => {
        const field = numberField({
          value: typeof savedStyles[key] === 'number' ? savedStyles[key] : null,
          fallback: STYLE_DEFAULTS[key],
          min, max, step,
          onCommit: (v) => {
            persistStyles({ [key]: v });
            showStyleHighlight(key, v);
          },
        });
        bindHighlight(field, key);
        return {
          field,
          el: h('div', { class: 'flex items-center justify-between gap-2 p-2' },
            h('span', { class: 'min-w-0 truncate text-ui-sm font-medium text-foreground', title: tip }, name),
            h('span', { class: 'flex shrink-0 items-center gap-1' }, field.el,
              h('span', { class: 'w-3 text-ui-xs text-foreground-subtle' }, unit))),
        };
      };
      // 内容宽度：数值+单位同框（px/%），交互参考 gemini-pro。
      // 默认值不是固定数——应用按窗口宽度自适应，打开弹窗时实测当前内容列宽度作为默认显示。
      const column = document.querySelector('[data-v4-timeline-content-column]');
      const currentWidth = column ? Math.round(column.getBoundingClientRect().width) : 0;
      const widthField = unitField({
        value: savedStyles.contentWidth || null,
        fallback: { value: currentWidth > 0 ? currentWidth : 1152, unit: 'px' },
        onCommit: (v) => persistStyles({ contentWidth: v }),
      });
      bindHighlight(widthField, 'contentWidth');
      const widthCell = {
        field: widthField,
        el: h('div', { class: 'flex items-center justify-between gap-2 p-2' },
          h('span', { class: 'min-w-0 truncate text-ui-sm font-medium text-foreground', title: L.contentWidthDesc }, L.contentWidthName),
          widthField.el),
      };
      // 单元格上下/左右边距：一行两个输入框（先上下后左右）
      const cellPadField = (key) => numberField({
        value: typeof savedStyles[key] === 'number' ? savedStyles[key] : null,
        fallback: STYLE_DEFAULTS[key],
        min: 0, max: 24, step: 1,
        onCommit: (v) => { persistStyles({ [key]: v }); showStyleHighlight(key, v); },
      });
      const cellPadV = cellPadField('tableCellPaddingV');
      const cellPadH = cellPadField('tableCellPaddingH');
      bindHighlight(cellPadV, 'tableCellPaddingV');
      bindHighlight(cellPadH, 'tableCellPaddingH');
      const cellPadCell = {
        field: { reset() { cellPadV.reset(); cellPadH.reset(); } },
        el: h('div', { class: 'flex items-center justify-between gap-2 p-2' },
          h('span', { class: 'min-w-0 truncate text-ui-sm font-medium text-foreground', title: L.tableCellPaddingDesc }, L.tableCellPaddingName),
          h('span', { class: 'flex shrink-0 items-center gap-1' },
            cellPadV.el, h('span', { class: 'text-ui-xs text-foreground-subtle' }, '/'),
            cellPadH.el, h('span', { class: 'w-3 text-ui-xs text-foreground-subtle' }, 'px'))),
      };
      const cells = [
        // 侧栏间距双结构：3.15.x 旧容器/行 + 3.16.1 新项目行（virtual-project-row）与任务行
        styleCell(L.sidebarProjectSpacingName, L.sidebarProjectSpacingDesc, 'sidebarProjectSpacing', { max: 24 }),
        styleCell(L.sidebarTaskSpacingName, L.sidebarTaskSpacingDesc, 'sidebarTaskSpacing', { max: 24 }),
        widthCell,
        styleCell(L.userLineHeightName, L.userLineHeightDesc, 'userLineHeight', { min: 1, max: 3, step: 0.05, unit: 'x' }),
        styleCell(L.thinkingLineHeightName, L.thinkingLineHeightDesc, 'thinkingLineHeight', { min: 1, max: 3, step: 0.05, unit: 'x' }),
        styleCell(L.thinkingRowGapName, L.thinkingRowGapDesc, 'thinkingRowGap'),
        styleCell(L.lineHeightName, L.lineHeightDesc, 'lineHeight', { min: 1, max: 3, step: 0.05, unit: 'x' }),
        styleCell(L.answerRowGapName, L.answerRowGapDesc, 'answerRowGap'),
        styleCell(L.codeLineHeightName, L.codeLineHeightDesc, 'codeLineHeight', { min: 1, max: 3, step: 0.05, unit: 'x' }),
        styleCell(L.listSpacingName, L.listSpacingDesc, 'listSpacing'),
        styleCell(L.listItemSpacingName, L.listItemSpacingDesc, 'listItemSpacing'),
        styleCell(L.quoteCodeSpacingName, L.quoteCodeSpacingDesc, 'quoteCodeSpacing'),
        styleCell(L.tableSpacingName, L.tableSpacingDesc, 'tableSpacing'),
        cellPadCell,
      ];
      // “侧栏菜单并入顶栏”开关放在样式页（属界面布局调整，存仍是 features 配置）；
      // 切换后重渲本行让开关状态即时反映
      const toolbarSwitchWrap = h('div');
      const renderToolbarSwitch = () => {
        const f = config.features || {};
        toolbarSwitchWrap.replaceChildren(settingRow(L.featureToolbarIcons, L.featureToolbarIconsDesc, f.toolbarIcons !== false, async () => {
          const next = !(f.toolbarIcons !== false);
          if (await setFeature('toolbarIcons', next)) f.toolbarIcons = next;
          renderToolbarSwitch();
        }));
      };
      // 字体设置：界面/提问/回答三个下拉框（打开弹窗时异步拉系统字体列表，
      // 拉不到回退常用清单）；选中即保存即生效，选“默认”恢复跟随应用。
      // 不接聚焦高亮：字体变化肉眼可辨，无需标出受影响区域
      const fontSelectCls = 'h-8 w-full min-w-0 flex-1 rounded-lg border border-border bg-input px-2.5 text-ui-sm text-foreground outline-none transition-shadow focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
      // queryLocalFonts 不可用/被拒时的回退清单（常用中西文字体）
      const FONT_FALLBACK = ['霞鹜文楷 屏幕阅读版', '霞鹜新晰黑 屏幕阅读版', 'Noto Sans CJK SC', 'Noto Serif CJK SC', 'Noto Sans Mono CJK SC', '文泉驿微米黑', '文泉驿等宽微米黑', 'JetBrains Mono', 'Fira Code', 'Cascadia Mono', 'DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono', 'Liberation Mono', 'Consolas', 'Menlo', 'SF Mono', 'PingFang SC', 'Microsoft YaHei', 'SimSun', 'KaiTi', 'FangSong'];
      const fontCell = (name, tip, key) => {
        const saved = typeof savedStyles[key] === 'string' ? savedStyles[key].trim() : '';
        const sel = h('select', { class: fontSelectCls, title: tip },
          h('option', { value: '' }, L.defaultValue));
        // 配置里存过的值（旧版手输的多字体栈等不在列表中的）单列一项，保证回显与生效一致
        if (saved) sel.append(h('option', { value: saved }, saved));
        sel.value = saved;
        sel.addEventListener('change', () => persistStyles({ [key]: sel.value || null }));
        return {
          field: { reset() { sel.value = ''; } },
          el: h('div', { class: 'flex items-center justify-between gap-2 p-2' },
            h('span', { class: 'w-24 shrink-0 truncate text-ui-sm font-medium text-foreground', title: tip }, name),
            sel),
          setOptions(families) {
            const cur = sel.value;
            const opts = [h('option', { value: '' }, L.defaultValue)];
            if (cur && !families.includes(cur)) opts.push(h('option', { value: cur }, cur));
            for (const fam of families) {
              const opt = h('option', { value: fam }, fam);
              // 选项文字用自身字体渲染，选中前即可预览字形
              opt.style.fontFamily = fam;
              opts.push(opt);
            }
            sel.replaceChildren(...opts);
            sel.value = cur;
          },
        };
      };
      const fontCells = [
        fontCell(L.uiFontName, L.uiFontDesc, 'uiFont'),
        fontCell(L.userFontName, L.userFontDesc, 'userFont'),
        fontCell(L.assistantFontName, L.assistantFontDesc, 'assistantFont'),
      ];
      void (async () => {
        let families = null;
        try {
          if (typeof window.queryLocalFonts === 'function') {
            const fonts = await window.queryLocalFonts();
            families = [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b, 'zh'));
          }
        } catch { /* 权限被拒等：走回退清单 */ }
        const list = ['sans-serif', 'serif', 'monospace', ...(families || FONT_FALLBACK)];
        for (const c of fontCells) c.setOptions(list);
      })();
      renderToolbarSwitch();
      // “外观”标签页的二级结构：样式（原内容）/ 状态栏（统计项顺序与显隐）/
      // 主题（皮肤与自定义主题）/ 背景图（图库、文件夹轮换、网址）
      const paneStylesSub1 = h('div', { role: 'tabpanel', class: 'mt-2', style: 'display:none' });
      const paneStylesSub2 = h('div', { role: 'tabpanel', class: 'mt-2', style: 'display:none' });
      const paneStylesSub3 = h('div', { role: 'tabpanel', class: 'mt-2', style: 'display:none' });
      const paneStylesSub4 = h('div', { role: 'tabpanel', class: 'mt-2' }); // 默认子页是壁纸，初始显示它
      // 键的书写顺序与 DEFAULT_STATUS_ITEMS 的默认顺序一致：从没保存过的新用户
      // 走默认清单，这里是兜底文案表，顺序本身不参与排序
      const ITEM_NAMES = {
        tokRate: 'sbItemTokRate', avgHit: 'sbItemHit', inOut: 'sbItemInOut',
        ctx: 'sbItemCtx', questions: 'sbItemQuestions',
        todayTokens: 'sbItemTodayTokens', totalTokens: 'sbItemTotalTokens', tasks: 'sbItemTasks',
      };
      // 读取并归一化：会话组项在前、全局组项在后（组内保持保存的顺序），
      // 保证状态栏两组之间只有一道竖线
      const sbItems = () => {
        const saved = config.statusBar && Array.isArray(config.statusBar.items) ? config.statusBar.items : null;
        if (!saved) return DEFAULT_STATUS_ITEMS.map((x) => ({ ...x }));
        const list = saved.filter((x) => ITEM_NAMES[x.id]).map((x) => ({ on: x.on !== false, id: x.id }));
        // 新默认项按默认位插入（同 status-bar.js 的归一化），不补到组末尾；
        // 缺失判定用过滤后的清单，防止默认项被过滤“藏起来”
        const known = new Set(list.map((x) => x.id));
        for (const d of DEFAULT_STATUS_ITEMS) {
          if (!known.has(d.id)) list.splice(Math.min(DEFAULT_STATUS_ITEMS.indexOf(d), list.length), 0, { ...d });
        }
        return [
          ...list.filter((x) => STATUS_SESSION_IDS.has(x.id)),
          ...list.filter((x) => STATUS_GLOBAL_IDS.has(x.id)),
        ];
      };
      let sbSaving = false; // 保存进行中忽略后续点击：连点会基于旧配置覆盖掉上一次的改动
      const saveSbItems = async (next) => {
        if (sbSaving) return;
        sbSaving = true;
        try {
        const res = await rpc('/config', { method: 'POST', body: { statusBar: { items: next } } });
        clearConfigCache();
        window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
        if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); renderSbItems(); return; }
        if (res.config && res.config.statusBar) config.statusBar = res.config.statusBar;
        } finally { sbSaving = false; }
        renderSbItems();
      };
      const sbList = h('div', { class: 'divide-y divide-border rounded-xl border border-border' });
      const sbGlobalList = h('div', { class: 'divide-y divide-border rounded-xl border border-border' });
      // 每轮统计节（输入/输出/TPS/缓存/首字/思考）：与 DEFAULT_TURN_ITEMS 的
      // 清单一致，六个都能开关；顺序按保存值（↑/↓ 调）
      const TURN_NAMES = {
        turnIn: 'sbLabelIn', turnOut: 'sbLabelOut', turnTps: 'sbLabelTps',
        turnCache: 'sbLabelCache', turnTtft: 'sbLabelTtft', turnReasoning: 'sbLabelReasoning',
      };
      const turnItems = () => {
        const saved = config.statusBar && Array.isArray(config.statusBar.turnItems) ? config.statusBar.turnItems : null;
        if (!saved) return DEFAULT_TURN_ITEMS.map((x) => ({ ...x }));
        const byId = new Map(saved.map((x) => [x.id, x]));
        const list = saved.filter((x) => TURN_NAMES[x.id]).map((x) => ({ on: x.on !== false, id: x.id }));
        for (const d of DEFAULT_TURN_ITEMS) if (!byId.has(d.id)) list.push({ ...d });
        return list;
      };
      const saveTurnItems = async (next) => {
        if (sbSaving) return;
        sbSaving = true;
        try {
        const res = await rpc('/config', { method: 'POST', body: { statusBar: { turnItems: next } } });
        clearConfigCache();
        window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
        if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); renderSbItems(); return; }
        if (res.config && res.config.statusBar) config.statusBar = res.config.statusBar;
        } finally { sbSaving = false; }
        renderSbItems();
      };
      const turnList = h('div', { class: 'divide-y divide-border rounded-xl border border-border' });
      const renderSbItems = () => {
        turnList.replaceChildren(...turnItems().map((it, i) => h('div', { class: 'flex items-center gap-2 px-3 py-2' },
          h('span', { class: 'min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle' }, L[TURN_NAMES[it.id]] || it.id),
          btnSmall(it.on ? L.sbVisible : L.sbHidden, () => { void saveTurnItems(turnItems().map((x) => x.id === it.id ? { ...x, on: !x.on } : x)); }),
          btnSmall('↑', () => { const a = turnItems(); if (i > 0) { [a[i - 1], a[i]] = [a[i], a[i - 1]]; void saveTurnItems(a); } }),
          btnSmall('↓', () => { const a = turnItems(); if (i < a.length - 1) { [a[i], a[i + 1]] = [a[i + 1], a[i]]; void saveTurnItems(a); } }))));
        // 两节各列各的组；↑/↓ 只在组内移动（跨组相邻的交换会被组过滤弹开）
        const list = sbItems();
        const renderGroup = (el, groupIds) => {
          const idxs = list.map((x, i) => i).filter((i) => groupIds.has(list[i].id));
          el.replaceChildren(...idxs.map((i) => {
            const it = list[i];
            const swap = (dir) => {
              const a = sbItems();
              // 找同组相邻项的索引再交换，天然不会越组
              const same = a.map((x, j) => j).filter((j) => groupIds.has(a[j].id));
              const pos = same.indexOf(i);
              const other = same[pos + dir];
              if (other == null) return;
              [a[i], a[other]] = [a[other], a[i]];
              void saveSbItems(a);
            };
            return h('div', { class: 'flex items-center gap-2 px-3 py-2' },
              h('span', { class: 'min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle' },
                L[ITEM_NAMES[it.id]] || it.id),
              btnSmall(it.on ? L.sbVisible : L.sbHidden, () => { void saveSbItems(sbItems().map((x, j) => j === i ? { ...x, on: !x.on } : x)); }),
              btnSmall('↑', () => swap(-1)),
              btnSmall('↓', () => swap(1)));
          }));
        };
        renderGroup(sbList, STATUS_SESSION_IDS);
        renderGroup(sbGlobalList, STATUS_GLOBAL_IDS);
      };
      renderSbItems();
      const sbPaneRerender = () => { renderSbItems(); };
      // 总开关：与其它设置行完全同款 settingRow（自带开关样式）；保存成功后
      // 重建该行让开关视觉立即跟随
      let masterRow = null;
      const renderMaster = () => {
        const next = masterRow ? !((config.features || {}).statusBar !== false) : ((config.features || {}).statusBar !== false);
        const fresh = settingRow(L.sbMaster, L.sbMasterDesc, (config.features || {}).statusBar !== false, async () => {
          const to = !((config.features || {}).statusBar !== false);
          const res = await rpc('/config', { method: 'POST', body: { features: { statusBar: to } } });
          clearConfigCache();
          if (res.ok) { config.features = { ...(config.features || {}), statusBar: to }; }
          else showToast(L.failed + ': ' + errText(res), 'error'); // 失败提示；下面 renderMaster 按配置重画，开关自己弹回
          window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
          renderMaster();
        });
        fresh.setAttribute('data-zcodepro-sb-master', '1');
        if (masterRow) masterRow.replaceWith(fresh);
        masterRow = fresh;
      };
      renderMaster();
      paneStylesSub2.append(
        masterRow,
        h('p', { class: 'mt-2 text-ui-sm/relaxed text-foreground-subtle' }, L.featureStatusBarDesc),
        h('div', { class: 'mt-3 mb-1 text-ui-sm font-medium' }, L.sbGroupSession),
        sbList,
        h('div', { class: 'mt-3 mb-1 text-ui-sm font-medium' }, L.sbGroupGlobal),
        sbGlobalList,
        h('div', { class: 'mt-3 mb-1 text-ui-sm font-medium' }, L.sbGroupTurn),
        turnList);
      // —— “颜色”子页（paneStylesSub3）：预设皮肤卡片 + 自定义主题编辑 ——
      // —— “壁纸”子页（paneStylesSub4）：无壁纸 / 图库 / 文件夹轮换 / 图片网址 / 网页 ——
      let themeCfg = structuredClone(config.theme || {});
      const numOrBg = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
      themeCfg.skin = themeCfg.skin || 'default';
      themeCfg.custom = {
        light: (themeCfg.custom && themeCfg.custom.light) || {},
        dark: (themeCfg.custom && themeCfg.custom.dark) || {},
      };
      themeCfg.bg = {
        ...(themeCfg.bg || {}),
        mode: themeCfg.bg?.mode || 'none',
        maskOpacity: numOrBg(themeCfg.bg?.maskOpacity, 0.82),
        blurPx: numOrBg(themeCfg.bg?.blurPx, 0),
        panelOpacity: numOrBg(themeCfg.bg?.panelOpacity, 0.3),
      };
      // file/folder/url/fit/folderRandom/intervalMin/regions 由 helper 清洗保证形态，原样保留
      themeCfg.bg.regions = (themeCfg.bg.regions && typeof themeCfg.bg.regions === 'object') ? themeCfg.bg.regions : {};
      let bgFiles = [];
      let bgLoading = false;
      let folderInfo = { count: 0, dir: '' };
      const themeInputCls = 'h-8 w-full rounded-lg border border-border bg-input px-2.5 text-ui-sm text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
      const numField = (val, min, max, commit, title, step = 1) => {
        const n = h('input', {
          type: 'number', min: String(min), max: String(max), step: String(step), title,
          inputmode: step < 1 ? 'decimal' : 'numeric',
          class: 'h-7 w-24 rounded-lg border border-border bg-input px-2 text-right text-ui-sm tabular-nums text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40',
        });
        n.value = String(val);
        n.addEventListener('change', () => {
          // 按步进精度取整；step 带小数时（倍速）取两位小数并限制范围
          const d = String(step).includes('.') ? String(step).split('.')[1].length : 0;
          const raw = Number(n.value);
          const v = Math.max(min, Math.min(max, Number.isFinite(raw) ? Number(raw.toFixed(d)) : min));
          n.value = String(v);
          commit(v);
        });
        return n;
      };
      const bgUrl = (name) => `${HELPER_URL}/bg/file/${encodeURIComponent(name)}?t=${encodeURIComponent(liveBoot().token || '')}`; // 媒体路由认 URL 上的 token
      const saveTheme = async (patch) => {
        themeCfg = {
          skin: patch.skin !== undefined ? patch.skin : themeCfg.skin,
          custom: patch.custom !== undefined ? patch.custom : themeCfg.custom,
          bg: { ...themeCfg.bg, ...(patch.bg || {}) },
        };
        // 只提交本次改动的字段（后端按字段合并）：整对象提交会把弹窗打开期间
        // 别处（另一窗口、壁纸 CLI/技能）刚改的主题字段退回旧值。
        // skin/custom 没动就不带；bg 只带 patch 里出现过的子字段
        const bodyTheme = {};
        if (patch.skin !== undefined) bodyTheme.skin = themeCfg.skin;
        if (patch.custom !== undefined) bodyTheme.custom = themeCfg.custom;
        if (patch.bg && Object.keys(patch.bg).length) bodyTheme.bg = patch.bg;
        const res = await rpc('/config', { method: 'POST', body: Object.keys(bodyTheme).length ? { theme: bodyTheme } : {} });
        clearConfigCache();
        window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
        if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
        renderThemeColors();
        renderThemeBg();
      };
      const refreshBgFiles = async () => {
        bgLoading = true;
        renderThemeBg();
        const res = await rpc('/bg');
        bgLoading = false;
        const listed = res.ok && Array.isArray(res.files);
        if (listed) bgFiles = res.files;
        // 清"指向已删文件的引用"只在拿到真实列表后做：取数失败时 bgFiles 是空的，
        // 按空列表当"全删了"清引用会把还在的文件引用误清掉
        if (listed) {
          // 分区背景指向已删文件的引用一并清掉：否则分区继续请求已删文件名，静默铺不出图
          const regionPatch = {};
          for (const [k, r] of Object.entries(themeCfg.bg.regions || {})) {
            if (r && r.mode === 'library' && r.file && !bgFiles.some((f) => sameName(f.name, r.file))) regionPatch[k] = { ...r, file: '' };
          }
          if (Object.keys(regionPatch).length) {
            themeCfg = { ...themeCfg, bg: { ...themeCfg.bg, regions: { ...themeCfg.bg.regions, ...regionPatch } } };
            await saveTheme({ bg: { regions: { ...themeCfg.bg.regions } } });
          }
          // 图库模式下当前文件可能已被删（同步/手动删除）：自动回无背景并提示一次
          if (themeCfg.bg.mode === 'library' && themeCfg.bg.file
            && !bgFiles.some((f) => sameName(f.name, themeCfg.bg.file))) {
            themeCfg = { ...themeCfg, bg: { ...themeCfg.bg, file: '' } };
            await saveTheme({ bg: { file: '' } });
            showToast(L.themeBgDeletedActive, 'warning');
            return;
          }
        }
        renderThemeBg();
      };
      const refreshFolderInfo = async () => {
        if (!themeCfg.bg.folder) { folderInfo = { count: 0, dir: '' }; renderThemeBg(); return; }
        const res = await rpc('/bg/folder/list');
        folderInfo = res.ok && !res.missing && Array.isArray(res.files)
          ? { count: res.files.length, dir: res.dir || themeCfg.bg.folder }
          : { count: 0, dir: themeCfg.bg.folder };
        renderThemeBg();
      };
      // 上传：图片转 base64 传 helper，视频走 raw 字节流接口（base64 会把内存翻倍）；
      // 第一个上传且当前无壁纸时自动选为当前
      const bgInput = h('input', { type: 'file', accept: '.png,.jpg,.jpeg,.webp,.gif,.bmp,.avif,.mp4,.webm,.mov', multiple: '', style: 'display:none' });
      bgInput.addEventListener('change', () => {
        const files = [...bgInput.files || []];
        bgInput.value = '';
        if (!files.length) return;
        void (async () => {
          let first = themeCfg.bg.file;
          for (const f of files) {
            let res = null;
            if (/\.(mp4|webm|mov)$/i.test(f.name)) {
              res = await fetch(`${HELPER_URL}/bg/upload?name=${encodeURIComponent(f.name)}`, {
                method: 'POST',
                headers: { 'X-ZCodePro-Token': liveBoot().token || '' },
                body: f,
              }).then((r) => r.json()).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
            } else {
              const dataUrl = await new Promise((resolve) => {
                const r = new FileReader();
                r.onload = () => resolve(String(r.result || ''));
                r.onerror = () => resolve('');
                r.readAsDataURL(f);
              });
              if (!dataUrl) continue;
              res = await rpc('/bg', { method: 'POST', body: { name: f.name, data: dataUrl } });
            }
            if (!res || !res.ok) { showToast(L.failed + ': ' + errText(res || {}), 'error'); continue; }
            if (Array.isArray(res.files)) bgFiles = res.files;
            if (!first) first = res.name || f.name; // 落盘名以 helper 回传为准（清洗可能改名）
          }
          if (first && first !== themeCfg.bg.file) await saveTheme({ bg: { file: first } });
          else renderThemeBg();
        })();
      });
      // 自定义主题：改色即保存并切到自定义皮肤（实时生效）；250ms 防抖收拖拽连发
      let customSaveTimer = null;
      const CUSTOM_FIELDS = [
        ['bg', 'themeCustomBg'], ['card', 'themeCustomCard'], ['fg', 'themeCustomFg'],
        ['muted', 'themeCustomMuted'], ['accent', 'themeCustomAccent'],
      ];
      const customVal = (mode, k) => (themeCfg.custom[mode] && /^#[0-9a-f]{6}$/i.test(themeCfg.custom[mode][k] || '')
        ? themeCfg.custom[mode][k] : CUSTOM_DEFAULTS[mode][k]);
      const customInput = (mode, k, label) => {
        const inp = h('input', {
          type: 'color', value: customVal(mode, k), title: label,
          style: 'width:30px;height:22px;padding:0;border:1px solid var(--color-card-border);border-radius:5px;background:transparent;cursor:pointer',
        });
        inp.addEventListener('input', () => {
          const next = {
            light: { ...themeCfg.custom.light },
            dark: { ...themeCfg.custom.dark },
          };
          next[mode][k] = inp.value.toLowerCase();
          clearTimeout(customSaveTimer);
          customSaveTimer = setTimeout(() => { void saveTheme({ skin: 'custom', custom: next }); }, 250);
        });
        return h('label', { class: 'flex items-center gap-1.5 text-ui-xs text-foreground-subtle' }, inp, label);
      };
      const customSwatch = (mode) => [
        customVal(mode, 'bg'), customVal(mode, 'card'), customVal(mode, 'fg'),
        customVal(mode, 'muted'), customVal(mode, 'accent'),
      ];
      const renderThemeColors = () => {
        paneStylesSub3.replaceChildren(
          h('div', { class: 'mb-1 text-ui-sm font-medium' }, L.themeSkinTitle),
          h('p', { class: 'mb-2 text-ui-xs/relaxed text-foreground-subtle' }, L.themeSkinDesc),
          // 4 列 × 3 行可视，超出滚动；色条 8 块（底/卡片/加深面/边框/强调×2/次级文字/正文）
          h('div', { class: 'grid grid-cols-4 gap-2', style: 'max-height:13.5rem;overflow-y:auto;' },
            ...THEME_SKINS.map((skin) => h('button', {
              type: 'button', class: 'zcodepro-skin-card',
              'data-state': themeCfg.skin === skin.id ? 'active' : 'inactive',
              onClick: () => void saveTheme({ skin: skin.id }),
            },
              h('div', { class: 'zcodepro-skin-swatches' },
                ...skin.preview.map((c) => h('span', { style: `background:${c}` }))),
              h('span', { class: 'text-ui-xs text-foreground' },
                isZhLocale() ? skin.zh : (skin.id === 'default' ? L.themeSkinDefault : skin.en)))),
            h('button', {
              type: 'button', class: 'zcodepro-skin-card',
              'data-state': themeCfg.skin === 'custom' ? 'active' : 'inactive',
              onClick: () => void saveTheme({ skin: 'custom' }),
            },
              h('div', { class: 'zcodepro-skin-swatches' },
                ...customSwatch('light').map((c) => h('span', { style: `background:${c}` })),
                ...customSwatch('dark').map((c) => h('span', { style: `background:${c}` }))),
              h('span', { class: 'text-ui-xs text-foreground' }, L.themeSkinCustom))),
          h('div', { class: 'mt-3 mb-1 text-ui-sm font-medium' }, L.themeCustomTitle),
          h('p', { class: 'mb-2 text-ui-xs/relaxed text-foreground-subtle' }, L.themeCustomHint),
          h('div', { class: 'grid grid-cols-2 gap-3' },
            ...['light', 'dark'].map((mode) => h('div', { class: 'rounded-xl border border-border p-2' },
              h('div', { class: 'mb-1.5 text-ui-xs font-medium text-foreground-subtle' },
                mode === 'light' ? L.themeCustomLight : L.themeCustomDark),
              h('div', { class: 'flex flex-col gap-1.5' },
                ...CUSTOM_FIELDS.map(([k, key]) => customInput(mode, k, L[key])))))),
        );
      };
      // 分区背景行：默认（全局壁纸）/ 图库（下拉选图）/ 文件夹 / 网址
      // regionMaskTimers 记各分区遮罩滑杆的防抖提交（按行分开，互不误撤）；
      // 只有"跟随全局"胶囊撤本行在途提交（它写 null 与拖动值直接冲突）
      const regionMaskTimers = {};
      const setRegion = (region, value) => {
        void saveTheme({ bg: { regions: { ...themeCfg.bg.regions, [region]: value } } });
      };
      const regionRow = (region, label) => {
        const cur = themeCfg.bg.regions[region] || null;
        const mode = cur ? cur.mode : null;
        const rBtn = (id, text) => h('button', {
          type: 'button', class: 'zcodepro-tab',
          'data-state': mode === id ? 'active' : 'inactive',
          onClick: () => {
            if (id === null) { setRegion(region, null); return; }
            const keep = themeCfg.bg.regions[region];
            setRegion(region, {
              mode: id, file: keep && keep.file || '', folder: keep && keep.folder || '', url: keep && keep.url || '',
              fit: (keep && keep.fit) || null, maskOpacity: keep && keep.maskOpacity != null ? keep.maskOpacity : null,
            });
          },
        }, text);
        let valueCtrl = null;
        if (mode === 'library') {
          const sel = h('select', { class: 'h-7 max-w-40 rounded-lg border border-border bg-input px-1.5 text-ui-sm text-foreground outline-none' });
          sel.append(h('option', { value: '' }, '—'));
          for (const f of bgFiles) {
            if (/\.(mp4|webm|mov)$/i.test(f.name)) continue; // 分区是 CSS 铺图，视频播不了
            sel.append(h('option', { value: f.name }, f.name));
          }
          sel.value = (cur && cur.file) || '';
          sel.addEventListener('change', () => {
            const fresh = themeCfg.bg.regions[region];
            if (fresh) setRegion(region, { ...fresh, file: sel.value });
          });
          valueCtrl = sel;
        } else if (mode === 'folder') {
          const inp = h('input', { type: 'text', value: (cur && cur.folder) || '', class: themeInputCls.replace('h-8', 'h-7'), placeholder: '/path/to/wallpapers' });
          inp.addEventListener('change', () => { // 空值 = 清空目录，应用侧会撤掉旧图规则
            const fresh = themeCfg.bg.regions[region];
            if (fresh) setRegion(region, { ...fresh, folder: inp.value.trim() });
          });
          valueCtrl = inp;
        } else if (mode === 'url') {
          const inp = h('input', { type: 'url', value: (cur && cur.url) || '', class: themeInputCls.replace('h-8', 'h-7'), placeholder: 'https://...' });
          inp.addEventListener('change', () => {
            const v = inp.value.trim();
            if (!/^https?:\/\/\S+$/.test(v) || /[<>"'\\]/.test(v)) { showToast(L.themeBgUrlInvalid, 'warning'); renderThemeBg(); return; } // 非法网址不保存：提示并回显已存值
            const fresh = themeCfg.bg.regions[region];
            if (fresh) setRegion(region, { ...fresh, url: v });
          });
          valueCtrl = inp;
        }
        // 分区缩放/遮罩：与"画面"同款组件、分两列一行；跟随态由"跟随全局"胶囊表示
        const fitChip = (id, text) => h('button', {
          type: 'button', class: 'zcodepro-tab',
          'data-state': (cur && cur.fit ? cur.fit === id : id === '') ? 'active' : 'inactive',
          onClick: () => {
            const fresh = themeCfg.bg.regions[region];
            if (fresh) setRegion(region, { ...fresh, fit: id || null });
          },
        }, text);
        const maskFollow = !(cur && cur.maskOpacity != null);
        const maskVal = Math.round((maskFollow ? themeCfg.bg.maskOpacity : cur.maskOpacity) * 100);
        const maskValLabel = h('span', { class: 'shrink-0 whitespace-nowrap text-ui-sm tabular-nums text-foreground-subtle' }, maskVal + '%');
        // 跟随中滑杆仍可拖：一拖就自动退出跟随（变淡只是视觉提示，不禁用）
        const maskRange = h('input', {
          type: 'range', min: '0', max: '99', step: '1', value: String(maskVal),
          class: 'zcodepro-range', 'aria-label': L.themeBgMask, style: 'flex:1' + (maskFollow ? ';opacity:0.55' : ''),
        });
        maskRange.addEventListener('input', () => {
          const v = Number(maskRange.value);
          maskValLabel.textContent = v + '%';
          clearTimeout(regionMaskTimers[region]);
          regionMaskTimers[region] = setTimeout(() => {
            // 调用时读取分区当前值再合并：防抖期间点过胶囊/换过来源时不拿旧对象盖回去
            const fresh = themeCfg.bg.regions[region];
            if (fresh) setRegion(region, { ...fresh, maskOpacity: v / 100 });
          }, 300);
        });
        const maskChip = h('button', {
          type: 'button', class: 'zcodepro-tab',
          'data-state': maskFollow ? 'active' : 'inactive',
          // 与缩放的"跟随全局"钮同为"回到跟随"：跟随中点按无操作，退出跟随拖滑杆
          onClick: () => {
            if (maskFollow) return;
            clearTimeout(regionMaskTimers[region]);
            const fresh = themeCfg.bg.regions[region];
            if (fresh) setRegion(region, { ...fresh, maskOpacity: null });
          },
        }, L.themeBgFollowGlobal);
        return h('div', { class: 'flex flex-col gap-1' },
          h('div', { class: 'flex flex-wrap items-center gap-2' },
            h('span', { class: 'w-16 shrink-0 text-ui-sm text-foreground' }, label),
            h('div', { class: 'flex flex-wrap gap-1' },
              rBtn(null, L.themeBgRegionFollow), rBtn('library', L.themeBgModeLibrary),
              rBtn('folder', L.themeBgModeFolder), rBtn('url', L.themeBgModeUrl)),
            valueCtrl || h('span', { class: 'text-ui-xs text-foreground-subtle' }, '')),
          cur ? h('div', { class: 'grid grid-cols-2 gap-x-6 gap-y-2' },
            h('div', { class: 'flex flex-wrap items-center gap-2' },
              h('span', { class: 'text-ui-sm font-medium text-foreground-subtle', style: 'width:72px' }, L.themeBgFit),
              fitChip('', L.themeBgFollowGlobal), fitChip('cover', L.themeBgFitCover), fitChip('contain', L.themeBgFitContain),
              fitChip('fill', L.themeBgFitFill), fitChip('tile', L.themeBgFitTile)),
            h('div', { class: 'flex items-center gap-2' },
              h('span', { class: 'shrink-0 whitespace-nowrap text-ui-sm font-medium text-foreground-subtle', style: 'width:72px' }, L.themeBgMask),
              maskRange, maskValLabel, maskChip)) : null);
      };
      const renderThemeBg = () => {
        // 三个调节参数（滑杆行构造器：label + 范围 + 单位 + 提示 + 防抖保存）
        const sliderRow = (label, title, min, max, step, val, unit, commit, hint) => {
          // 标签列固定宽（容最长标签六字；内联样式——应用的 Tailwind 按需编译
          // 不包含 w-[72px] 这类任意值类）：多行滑杆的轨道起点对齐同一竖线
          const lab = h('span', { class: 'shrink-0 whitespace-nowrap text-ui-sm font-medium text-foreground-subtle', title, style: 'width:72px' }, label);
          const valLabel = h('span', { class: 'shrink-0 whitespace-nowrap text-ui-sm tabular-nums text-foreground-subtle' }, val + unit);
          const range = h('input', {
            type: 'range', min: String(min), max: String(max), step: String(step), value: String(val),
            class: 'zcodepro-range', 'aria-label': label, style: 'flex:1',
          });
          let timer = null;
          range.addEventListener('input', () => {
            const v = Number(range.value);
            valLabel.textContent = v + unit;
            clearTimeout(timer);
            timer = setTimeout(() => commit(v), 300);
          });
          return h('div', { class: 'flex flex-col gap-0.5' },
            h('div', { class: 'flex items-center gap-2' }, lab, range, valLabel),
            hint ? h('span', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, hint) : null);
        };
        // 数值兜底：null（旧配置带入）与 undefined 都要落默认，?? 只兜 undefined
        const numOr = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
        const maskRow = () => sliderRow(L.themeBgMask, '', 0, 99, 1, Math.round(numOr(themeCfg.bg.maskOpacity, 0.82) * 100), '%',
          (v) => { void saveTheme({ bg: { maskOpacity: v / 100 } }); }, '');
        const blurRow = () => sliderRow(L.themeBgBlur, '', 0, 24, 1, numOr(themeCfg.bg.blurPx, 0), 'px',
          (v) => { void saveTheme({ bg: { blurPx: v } }); }, '');
        const panelRow = () => sliderRow(L.themeBgPanel, '', 0, 100, 1, Math.round(numOr(themeCfg.bg.panelOpacity, 0.3) * 100), '%',
          (v) => { void saveTheme({ bg: { panelOpacity: v / 100 } }); }, '');
        const modeBtn = (id, label) => h('button', {
          type: 'button', class: 'zcodepro-tab',
          'data-state': themeCfg.bg.mode === id ? 'active' : 'inactive',
          onClick: () => {
            // url 与 web 共用 bg.url：互切保留已填网址（输入框里可见，不算静默失效），
            // 免得误点一下模式就把输入清空
            void saveTheme({ bg: { mode: id } });
          },
        }, label);
        // 文件夹路径输入 + 浏览（系统对话框）；确认时先校验目录再保存
        const folderInput = h('input', { type: 'text', value: themeCfg.bg.folder, class: themeInputCls, placeholder: '/path/to/wallpapers' });
        const applyFolder = async (dir) => {
          const v = (dir || '').trim();
          if (!v) return;
          const res = await rpc('/bg/folder', { method: 'POST', body: { dir: v } });
          if (!res.ok) {
            showToast(L.failed + ': ' + errText(res), 'error');
            renderThemeBg();
            return;
          }
          folderInfo = { count: (res.files || []).length, dir: res.dir || v };
          await saveTheme({ bg: { mode: 'folder', folder: v } });
        };
        folderInput.addEventListener('change', () => { void applyFolder(folderInput.value); });
        const browseBtn = btnSmall(L.themeBgFolderPick, () => {
          void (async () => {
            browseBtn.disabled = true;
            try {
              const res = await rpc('/pick-folder?start=' + encodeURIComponent(themeCfg.bg.folder || '') + '&title=' + encodeURIComponent(L.themeBgFolderPickTitle));
              if (res && res.ok && res.path) {
                folderInput.value = res.path;
                await applyFolder(res.path);
              }
            } finally { browseBtn.disabled = false; }
          })();
        });
        // 开关用功能页同款 [data-zcodepro-switch]；整行可点，按钮只做视觉（点击
        // 冒泡到行统一处理，不会切两次）
        const mkSwitch = (checked) => h('button', {
          type: 'button', role: 'switch', 'aria-checked': String(checked),
          class: 'relative inline-flex shrink-0 cursor-pointer items-center',
        }, h('span', { class: 'zcodepro-switch', 'data-zcodepro-switch': '', 'data-state': checked ? 'on' : 'off' },
          h('span', { class: 'zcodepro-switch-knob' })));
        const switchRow = (text, checked, onToggle) => h('div', {
          class: 'flex cursor-pointer items-center gap-2 text-ui-sm text-foreground-subtle', onClick: onToggle,
        }, text, mkSwitch(checked));
        const randomRow = () => {
          const checked = themeCfg.bg.folderRandom !== false;
          return switchRow(L.themeBgFolderRandom, checked, () => {
            void saveTheme({ bg: { folderRandom: !(themeCfg.bg.folderRandom !== false) } });
          });
        };
        // 设置弹窗磨砂开关：默认开（旧配置没有该键也按开处理）
        const dialogFrostRow = () => {
          const checked = themeCfg.bg.dialogFrost !== false;
          return switchRow(L.themeBgDialogFrost, checked, () => {
            void saveTheme({ bg: { dialogFrost: !(themeCfg.bg.dialogFrost !== false) } });
          });
        };
        // 插件卡片遮罩：壁纸开着时垫在插件卡片页底下的主题色遮罩，
        // 0 = 壁纸原样透出，越大卡片越实在、越暗。默认 20%。没壁纸时整行不显示
        const cardVeilRow = () => sliderRow(L.themeBgCardVeil, '', 0, 100, 1, Math.round(numOr(themeCfg.bg.cardVeil, 0.2) * 100), '%',
          (v) => { void saveTheme({ bg: { cardVeil: v / 100 } }); }, L.themeBgCardVeilHint);
        // 图片网址输入：change 提交；空值回无壁纸
        const urlInput = h('input', { type: 'url', value: themeCfg.bg.url, class: themeInputCls, placeholder: 'https://...' });
        urlInput.addEventListener('change', () => {
          const v = urlInput.value.trim();
          if (!v) { void saveTheme({ bg: { mode: 'none', url: '' } }); return; }
          if (!/^https?:\/\/\S+$/.test(v) || /[<>"'\\]/.test(v)) { showToast(L.themeBgUrlInvalid, 'warning'); renderThemeBg(); return; }
          void saveTheme({ bg: { mode: 'url', url: v } });
        });
        // 网页壁纸输入：与图片网址共用 bg.url 字段，模式不同渲染方式不同
        const webInput = h('input', { type: 'url', value: themeCfg.bg.url, class: themeInputCls, placeholder: 'https://...' });
        webInput.addEventListener('change', () => {
          const v = webInput.value.trim();
          if (!v) { void saveTheme({ bg: { mode: 'none', url: '' } }); return; }
          if (!/^https?:\/\/\S+$/.test(v) || /[<>"'\\]/.test(v)) { showToast(L.themeBgUrlInvalid, 'warning'); renderThemeBg(); return; }
          void saveTheme({ bg: { mode: 'web', url: v } });
        });
        const libCard = (f) => {
          const del = h('button', {
            type: 'button', class: 'zcodepro-bg-del', title: L.themeBgDelete,
            onClick: (ev) => {
              ev.stopPropagation();
              void (async () => {
                const res = await rpc('/bg/delete', { method: 'POST', body: { name: f.name } });
                if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return; }
                if (Array.isArray(res.files)) bgFiles = res.files;
                await refreshBgFiles();
              })();
            },
          }, '✕');
          // 视频用 <video> 拉首帧当缩略图（preload=metadata 只取元数据不下载全片）
          const thumb = /\.(mp4|webm|mov)$/i.test(f.name)
            ? h('video', { src: bgUrl(f.name), preload: 'metadata', muted: '' })
            : h('img', { src: bgUrl(f.name), alt: '', loading: 'lazy' });
          return h('button', {
            type: 'button', class: 'zcodepro-bg-card',
            'data-state': themeCfg.bg.mode === 'library' && sameName(themeCfg.bg.file, f.name) ? 'active' : 'inactive',
            title: f.name,
            onClick: () => void saveTheme({ bg: { mode: 'library', file: themeCfg.bg.file === f.name ? '' : f.name } }),
          }, thumb, del);
        };
        const section = (titleText, body) => h('div', { class: 'mt-3' },
          h('div', { class: 'mb-1.5 text-ui-xs font-medium text-foreground-subtle' }, titleText), body);
        // 分组卡片：与设置弹窗其他面板（如视觉代理）的卡片风格一致
        const card = (titleText, body) => h('div', { class: 'mt-3 rounded-xl border border-border p-2' },
          h('div', { class: 'mb-1.5 text-ui-xs font-medium text-foreground-subtle' }, titleText), body);
        const modeArea = themeCfg.bg.mode === 'library' ? [
          section(L.themeBgLibrary + (bgFiles.length ? `（${bgFiles.length}）` : ''), h('div', { class: 'flex flex-col gap-2' },
            h('div', { class: 'flex items-center justify-between gap-2' },
              h('span', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, bgLoading ? '…' : (bgFiles.length ? '' : L.themeBgEmpty)),
              btnSmall(L.themeBgUpload, () => bgInput.click())),
            bgFiles.length ? h('div', { class: 'grid grid-cols-4 gap-2', style: 'max-height:13.5rem;overflow-y:auto;' },
              ...bgFiles.map(libCard)) : null)),
        ] : themeCfg.bg.mode === 'folder' ? [
          section(L.themeBgModeFolder, h('div', { class: 'flex flex-col gap-2' },
            h('div', { class: 'flex items-center gap-2' }, folderInput, browseBtn),
            h('div', { class: 'flex items-center gap-2' },
              randomRow(),
              numField(themeCfg.bg.intervalMin, 0, 1440, (v) => { void saveTheme({ bg: { intervalMin: v } }); }, L.themeBgIntervalHint)
                , h('span', { class: 'text-ui-sm text-foreground-subtle' }, L.themeBgIntervalUnit)),
            h('p', { class: 'text-ui-xs/relaxed text-foreground-subtle' },
              themeCfg.bg.folder
                ? (folderInfo.count > 0
                  ? (themeCfg.bg.intervalMin > 0 ? L.themeBgFolderCount : L.themeBgFolderCountIdle).replaceAll('{n}', String(folderInfo.count))
                  : L.themeBgFolderMissing)
                : L.themeBgFolderHint))),
        ] : themeCfg.bg.mode === 'url' ? [
          h('div', { class: 'flex flex-col gap-2' },
            urlInput,
            h('div', { class: 'flex items-center gap-2' },
              numField(themeCfg.bg.intervalMin, 0, 1440, (v) => { void saveTheme({ bg: { intervalMin: v } }); }, ''),
              h('span', { class: 'text-ui-sm text-foreground-subtle' }, L.themeBgUrlIntervalUnit))),
        ] : themeCfg.bg.mode === 'web' ? [
          section(L.themeBgModeWeb, h('div', { class: 'flex flex-col gap-2' },
            webInput,
            h('p', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, L.themeBgWebHint))),
        ] : [h('p', { class: 'mt-3 text-ui-xs/relaxed text-foreground-subtle' }, L.themeBgNoneHint)];
        const fitBtn = (id, label) => h('button', {
          type: 'button', class: 'zcodepro-tab',
          'data-state': (themeCfg.bg.fit || 'cover') === id ? 'active' : 'inactive',
          onClick: () => void saveTheme({ bg: { fit: id } }),
        }, label);
        const transBtn = (id, label) => h('button', {
          type: 'button', class: 'zcodepro-tab',
          'data-state': (themeCfg.bg.transition || 'cut') === id ? 'active' : 'inactive',
          onClick: () => void saveTheme({ bg: { transition: id } }),
        }, label);
        const pauseCheck = (key, label) => {
          const checked = key === 'pauseOnHidden' ? themeCfg.bg.pauseOnHidden !== false : !!themeCfg.bg[key];
          return switchRow(label, checked, () => {
            // 点按时现算当前值取反：快速连点两次不会都打成同一个目标值
            const curVal = key === 'pauseOnHidden' ? themeCfg.bg[key] !== false : !!themeCfg.bg[key];
            void saveTheme({ bg: { [key]: !curVal } });
          });
        };
        // 播放行只作用于视频壁纸：音量滑杆 + 倍速/帧率下拉
        const selectField = (value, options, commit) => {
          const sel = h('select', { class: 'h-7 rounded-lg border border-border bg-input px-1.5 text-ui-sm text-foreground outline-none' });
          for (const [v, label] of options) sel.append(h('option', { value: String(v) }, label));
          sel.value = String(value);
          sel.addEventListener('change', () => commit(sel.value));
          return sel;
        };
        const labelledRow = (label, ctrl) => h('div', { class: 'flex items-center gap-3' },
          h('span', { class: 'shrink-0 whitespace-nowrap text-ui-sm font-medium text-foreground-subtle', style: 'width:72px' }, label), ctrl);
        const volumeRow = () => sliderRow(L.themeBgVolume, L.themeBgVolumeHint, 0, 100, 1, Math.round(numOr(themeCfg.bg.videoVolume, 0) * 100), '%',
          (v) => { void saveTheme({ bg: { videoVolume: v / 100 } }); }, '');
        const rateRow = () => labelledRow(L.themeBgRate, h('div', { class: 'flex items-center gap-1' },
          numField(numOr(themeCfg.bg.playbackRate, 1), 0.5, 2, (v) => { void saveTheme({ bg: { playbackRate: v } }); }, '0.5-2', 0.25),
          h('span', { class: 'text-ui-sm text-foreground-subtle' }, 'x')));
        const fpsRow = () => labelledRow(L.themeBgFps, selectField(numOr(themeCfg.bg.fpsCap, 0), [['0', L.themeBgFpsOff], ['15', '15 fps'], ['30', '30 fps'], ['60', '60 fps'], ['90', '90 fps'], ['120', '120 fps']],
          (v) => { void saveTheme({ bg: { fpsCap: Number(v) } }); }));
        paneStylesSub4.replaceChildren(
          h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.themeBgDesc),
          card(L.themeBgSource, h('div', { class: 'flex flex-col gap-2' },
            h('div', { class: 'flex flex-wrap gap-1' },
              modeBtn('none', L.themeBgModeNone), modeBtn('library', L.themeBgModeLibrary),
              modeBtn('folder', L.themeBgModeFolder), modeBtn('url', L.themeBgModeUrl),
              modeBtn('web', L.themeBgModeWeb)),
            ...modeArea)),
          card(L.themeBgImage, h('div', { class: 'grid grid-cols-2 gap-x-6 gap-y-2' },
            h('div', { class: 'flex flex-wrap items-center gap-2' },
              h('span', { class: 'text-ui-sm font-medium text-foreground-subtle', style: 'width:72px' }, L.themeBgFit),
              fitBtn('cover', L.themeBgFitCover), fitBtn('contain', L.themeBgFitContain),
              fitBtn('fill', L.themeBgFitFill), fitBtn('tile', L.themeBgFitTile)),
            h('div', { class: 'flex flex-wrap items-center gap-2' },
              h('span', { class: 'text-ui-sm font-medium text-foreground-subtle', style: 'width:72px' }, L.themeBgTransition),
              transBtn('cut', L.themeBgTransitionCut), transBtn('fade', L.themeBgTransitionFade)),
            h('div', { class: 'col-span-2' }, maskRow()),
            blurRow(), panelRow())),
          card(L.themeBgPlayback, h('div', { class: 'grid grid-cols-2 gap-x-6 gap-y-2' },
            h('div', { class: 'col-span-2' }, volumeRow()),
            rateRow(), fpsRow(),
            h('p', { class: 'col-span-2 text-ui-xs/relaxed text-foreground-subtle' }, L.themeBgFpsHint))),
          card(L.themeBgRegions, h('div', { class: 'flex flex-col gap-2' },
            regionRow('left', L.themeBgRegionLeft),
            regionRow('center', L.themeBgRegionCenter),
            regionRow('right', L.themeBgRegionRight),
            h('p', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, L.themeBgRegionsHint))),
          card(L.themeBgMisc, h('div', { class: 'flex flex-col gap-2' },
            h('div', { class: 'flex flex-wrap items-center gap-x-4 gap-y-2' },
              h('span', { class: 'text-ui-sm font-medium text-foreground-subtle' }, L.themeBgPause),
              pauseCheck('pauseOnHidden', L.themeBgPauseHidden),
              pauseCheck('pauseOnBlur', L.themeBgPauseBlur),
              pauseCheck('pauseOnBattery', L.themeBgPauseBattery)),
            themeCfg.bg.mode !== 'none' ? cardVeilRow() : null,
            dialogFrostRow())),
          bgInput,
        );
      };
      renderThemeColors();
      renderThemeBg();
      void refreshBgFiles();
      void refreshFolderInfo();

      const STYLES_SUBS = ['bgimg', 'colors', 'styles', 'status'];
      let stylesSubTab = STYLES_SUBS.includes(savedSub('styles', '')) ? savedSub('styles', '') : 'bgimg';
      const showStylesSub = (id) => {
        if (!STYLES_SUBS.includes(id)) return;
        stylesSubTab = id;
        rememberSub('styles', id);
        paneStylesSub1.style.display = id === 'styles' ? '' : 'none';
        paneStylesSub2.style.display = id === 'status' ? '' : 'none';
        paneStylesSub3.style.display = id === 'colors' ? '' : 'none';
        paneStylesSub4.style.display = id === 'bgimg' ? '' : 'none';
        renderTabs();
      };
      subNavs.styles = {
        subs: [['bgimg', L.themeBgPane], ['colors', L.themeColorsPane], ['styles', L.tabStylesPane], ['status', L.tabStatusPane]],
        active: () => stylesSubTab,
        select: showStylesSub,
      };
      // 按记住的子页设置初始可见性（首次打开时四个 pane 都会显示，必须显式关掉）
      paneStylesSub1.style.display = stylesSubTab === 'styles' ? '' : 'none';
      paneStylesSub2.style.display = stylesSubTab === 'status' ? '' : 'none';
      paneStylesSub3.style.display = stylesSubTab === 'colors' ? '' : 'none';
      paneStylesSub4.style.display = stylesSubTab === 'bgimg' ? '' : 'none';
      paneStyles.append(paneStylesSub1, paneStylesSub2, paneStylesSub3, paneStylesSub4);
      paneStylesSub1.append(
        toolbarSwitchWrap,
        h('div', { class: 'mt-2 flex flex-col gap-0.5 rounded-xl border border-border p-1' },
          ...fontCells.map((c) => h('div', { class: 'rounded-lg transition-colors hover:bg-surface-hover' }, c.el))),
        h('div', { class: 'mt-2 grid grid-cols-2 gap-2 rounded-xl border border-border p-1' },
          ...cells.map((c) => h('div', { class: 'rounded-lg transition-colors hover:bg-surface-hover' }, c.el))),
        h('div', { class: 'mt-2 flex justify-end' },
          btnSmall(L.resetDefault, () => {
            for (const c of [...cells, ...fontCells]) c.field.reset();
            persistStyles(Object.fromEntries(Object.keys(STYLE_DEFAULTS).map((k) => [k, null])));
          })),
      );

      // “全局提示词”：编辑 ~/.zcode/AGENTS.md（helper /agents 端点读写）。
      // 大段文本不做即存即生效——显式保存；未修改时保存按钮禁用
      const agentsArea = h('textarea', {
        class: 'zcodepro-textarea zcodepro-textarea-lg',
        placeholder: L.agentsPlaceholder,
        spellcheck: 'false',
      });
      const agentsSaveBtn = btnSmall(L.agentsSave, () => { void saveAgents(); }, '', 'primary');
      let agentsOriginal = '';
      let agentsFailed = false;
      if (agentsRes.ok) {
        agentsOriginal = agentsRes.content || '';
        agentsArea.value = agentsOriginal;
      } else {
        agentsFailed = true;
        agentsArea.disabled = true;
      }
      agentsSaveBtn.disabled = true;
      agentsArea.addEventListener('input', () => {
        agentsSaveBtn.disabled = agentsFailed || agentsArea.value === agentsOriginal;
      });
      const saveAgents = async () => {
        agentsSaveBtn.disabled = true;
        const res = await rpc('/agents', { method: 'POST', body: { content: agentsArea.value } });
        if (res.ok) {
          agentsOriginal = typeof res.content === 'string' ? res.content : agentsArea.value;
          showToast(L.agentsSaved, 'success');
        } else {
          showToast(L.failed + ': ' + errText(res), 'error');
          agentsSaveBtn.disabled = false;
        }
      };
      // “行为 → ZCode CLI”：zcode-cli 运行时的行为配置（写 ~/.zcode/cli/config.json）+
      // 技能清单检查。开关与预算数字框改动即存，每次只提交自己那个键；
      // 目录列表显式保存
      // 工具名合规检查
      const toolNameState = h('p', { class: 'mt-2 text-ui-xs/relaxed text-foreground-subtle' });
      let toolNameBusy = false;
      const toolNameBtn = btnSmall(L.toolNameCheckBtn, () => { void runToolNameCheck(); }, 'shrink-0', 'primary');
      const runToolNameCheck = async () => {
        if (toolNameBusy) return;
        toolNameBusy = true;
        toolNameBtn.disabled = true;
        toolNameBtn.textContent = L.toolNameCheckRunning;
        toolNameState.textContent = '';
        toolNameState.className = 'mt-2 text-ui-xs/relaxed text-foreground-subtle';
        const res = await rpc('/tool-names/check', { method: 'POST', body: {} });
        toolNameBusy = false;
        toolNameBtn.disabled = false;
        toolNameBtn.textContent = L.toolNameCheckBtn;
        if (!res.ok) {
          toolNameState.className = 'mt-2 text-ui-xs/relaxed text-destructive';
          toolNameState.textContent = L.toolNameCheckFailed + ': ' + errText(res);
          return;
        }
        toolNameState.className = 'mt-2 text-ui-xs/relaxed ' + (res.warnings && res.warnings.length ? 'text-amber-500' : 'text-foreground-subtle');
        toolNameState.textContent = res.summary || '';
      };
      let toolNameAutoOn = config.toolNameAuto !== false;
      const toolNameAutoWrap = h('div', { class: 'ml-auto flex shrink-0 items-center gap-1.5' });
      const renderToolNameAuto = () => {
        const toggle = async () => {
          const next = !toolNameAutoOn;
          const res = await rpc('/config', { method: 'POST', body: { toolNameAuto: next } });
          if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return; }
          toolNameAutoOn = (res.config && typeof res.config.toolNameAuto === 'boolean') ? res.config.toolNameAuto : next;
          renderToolNameAuto();
        };
        toolNameAutoWrap.replaceChildren(
          h('span', { class: 'text-ui-xs text-foreground-subtle', title: L.toolNameAutoDesc }, L.toolNameAuto),
          h('button', {
            type: 'button', role: 'switch', 'aria-checked': String(toolNameAutoOn),
            class: 'relative inline-flex shrink-0 cursor-pointer items-center',
            title: L.toolNameAutoDesc,
            onClick: () => { void toggle(); },
          }, h('span', { class: 'zcodepro-switch', 'data-zcodepro-switch': '', 'data-state': toolNameAutoOn ? 'on' : 'off' },
            h('span', { class: 'zcodepro-switch-knob' }))),
        );
      };
      renderToolNameAuto();

      const paneZcode = h('div', { role: 'tabpanel', class: 'mt-2' });
      let snap = zcodeConfigRes;
      const setZcode = async (body) => {
        const res = await rpc('/zcode-config', { method: 'POST', body });
        if (!res.ok) {
          showToast(L.failed + ': ' + errText(res), 'error');
          return false;
        }
        snap = res;
        return true;
      };
      if (!snap.ok) {
        paneZcode.append(h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.failed + ': ' + errText(snap)));
      } else {
        const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        // —— 技能清单检查：完整清单字符数对照预算，超了就提示被降级 ——
        const countsEl = h('div', { class: 'text-ui-sm text-foreground' });
        const charsEl = h('div', { class: 'mt-0.5 text-ui-sm text-foreground' });
        const statusEl = h('div', { class: 'mt-0.5 text-ui-sm' });
        // —— 技能清单预算：数字框改动即存；“用建议值”写入并保存 ——
        const budgetField = numberField({
          value: snap.values.skills.metadataBudget,
          fallback: snap.stats.defaultBudget,
          min: 0,
          max: 1000000,
          step: 1000,
          onCommit: async (v) => {
            if (await setZcode({ skills: { metadataBudget: v } })) renderStats();
          },
        });
        const budgetTag = h('span', { class: 'text-ui-xs text-foreground-subtle' });
        const suggestEl = h('div', { class: 'min-w-0 flex-1 text-ui-xs/relaxed text-foreground-subtle' });
        const renderStats = () => {
          countsEl.textContent = L.zcodeStatsCounts
            .replaceAll('{total}', fmt(snap.stats.total))
            .replaceAll('{user}', fmt(snap.stats.userCount))
            .replaceAll('{plugin}', fmt(snap.stats.pluginCount));
          charsEl.textContent = L.zcodeStatsChars.replaceAll('{n}', fmt(snap.stats.fullChars));
          statusEl.textContent = snap.stats.degraded ? L.zcodeStatsDegraded : L.zcodeStatsOk;
          statusEl.className = 'mt-0.5 text-ui-sm ' + (snap.stats.degraded ? 'text-destructive' : 'text-foreground');
          budgetTag.textContent = snap.configured.skills.metadataBudget ? '' : L.zcodeBudgetDefaultTag;
          suggestEl.textContent = L.zcodeStatsSuggest.replaceAll('{n}', fmt(snap.stats.suggested));
        };
        const applyBtn = btnSmall(L.zcodeBudgetApply, async () => {
          if (await setZcode({ skills: { metadataBudget: snap.stats.suggested } })) {
            budgetField.set(snap.values.skills.metadataBudget);
            renderStats();
            showToast(L.zcodeBudgetApplied, 'success');
          }
        }, 'shrink-0');
        // 检查与预算同一行两个块
        const statsBudgetRow = h('div', { class: 'mt-2 flex items-stretch gap-2' },
          h('div', { class: 'flex min-w-0 flex-1 flex-col rounded-xl border border-border p-3' },
            h('div', { class: 'text-ui-sm font-medium' }, L.zcodeStatsTitle),
            countsEl, charsEl, statusEl,
            h('div', { class: 'mt-1 text-ui-xs/relaxed text-foreground-subtle' }, L.zcodeStatsNote)),
          h('div', { class: 'flex min-w-0 flex-1 flex-col rounded-xl border border-border p-3' },
            h('div', { class: 'text-ui-sm font-medium' }, L.zcodeSkillBudget),
            h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.zcodeSkillBudgetDesc),
            h('div', { class: 'mt-2 flex items-center gap-1' }, budgetField.el, budgetTag),
            h('div', { class: 'mt-1 flex items-center gap-2' }, suggestEl, applyBtn)));
        // —— 开关组：skills / features 两段配置键，点一次只写一个键 ——
        const togglesWrap = h('div', { class: 'mt-2 flex flex-col gap-0.5 rounded-xl border border-border p-1' });
        const renderToggles = () => {
          const v = snap.values;
          const row = (name, desc, checked, patch) => settingRow(name, desc, checked, async () => {
            if (await setZcode(patch(!checked))) renderToggles();
          });
          // 分组标题省略：每行描述都带 skills./features. 键名前缀，分组名是重复信息
          togglesWrap.replaceChildren(
            row(L.zcodeSkillEnabled, L.zcodeSkillEnabledDesc, v.skills.enabled, (n) => ({ skills: { enabled: n } })),
            row(L.zcodeSkillIncludeInstructions, L.zcodeSkillIncludeInstructionsDesc, v.skills.includeInstructions, (n) => ({ skills: { includeInstructions: n } })),
            row(L.zcodeFeatCompact, L.zcodeFeatCompactDesc, v.features.compact, (n) => ({ features: { compact: n } })),
            row(L.zcodeFeatRewind, L.zcodeFeatRewindDesc, v.features.rewind, (n) => ({ features: { rewind: n } })),
            row(L.zcodeFeatSubagent, L.zcodeFeatSubagentDesc, v.features.subagent, (n) => ({ features: { subagent: n } })),
            row(L.zcodeFeatSkill, L.zcodeFeatSkillDesc, v.features.skill, (n) => ({ features: { skill: n } })),
            row(L.zcodeFeatMcp, L.zcodeFeatMcpDesc, v.features.mcp, (n) => ({ features: { mcp: n } })),
            // 记忆不放这里：官方“工作区记忆”是桌面设置里的 memoryEnabled
            // （~/.zcode/v2/setting.json），与本页写的 agent 配置不是同一层开关
            h('div', { class: 'px-2 pb-1 pt-1 text-ui-xs/relaxed text-foreground-subtle' }, L.zcodeMemoryHint),
          );
        };
        // —— 额外技能目录：多行文本，显式保存 ——
        const rootsArea = h('textarea', {
          class: 'zcodepro-textarea zcodepro-textarea-sm',
          rows: 3,
          spellcheck: 'false',
          placeholder: '/path/to/skills',
        });
        let rootsOriginal = snap.values.skills.roots.join('\n');
        rootsArea.value = rootsOriginal;
        const rootsSaveBtn = btnSmall(L.zcodeSave, async () => {
          rootsSaveBtn.disabled = true;
          const lines = rootsArea.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          if (await setZcode({ skills: { roots: lines } })) {
            rootsOriginal = snap.values.skills.roots.join('\n');
            renderStats(); // 目录影响清单统计
            showToast(L.zcodeRootsSaved, 'success');
          } else {
            rootsSaveBtn.disabled = false;
          }
        }, 'shrink-0', 'primary');
        rootsSaveBtn.disabled = true;
        rootsArea.addEventListener('input', () => {
          rootsSaveBtn.disabled = rootsArea.value === rootsOriginal;
        });
        renderStats();
        renderToggles();
        paneZcode.append(
          h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.zcodeDesc),
          statsBudgetRow,
          togglesWrap,
          h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.zcodeSkillRoots),
            h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.zcodeSkillRootsDesc),
            h('div', { class: 'mt-2' }, rootsArea),
            h('div', { class: 'mt-2 flex justify-end' }, rootsSaveBtn)),
          h('div', { class: 'mt-2 rounded-xl border border-border p-3' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.toolNameCheckTitle),
            h('p', { class: 'mt-1 text-ui-xs/relaxed text-foreground-subtle' }, L.toolNameCheckDesc),
            h('div', { class: 'mt-2 flex items-center gap-2' }, toolNameBtn, toolNameAutoWrap),
            toolNameState),
        );
      }
      // “行为”标签页：二级标签切换“ZCode / 全局提示词 / 任务名”。全局提示词编辑
      // ~/.zcode/AGENTS.md；任务名（智能起名）面板复用 paneTitleGen（原本是
      // 一级标签页，收进来后不再单独出现在顶部标签栏）
      // 提示词注入：与上面的 AGENTS.md 并排放在同一页，用户能直接看出两者的差别
      // （一个进对话层、一个进系统层）。正文只在点保存时提交；“也注入子代理”开关
      // 立即生效。长度不截断，超过 20000 字符只给一句提醒。
      const piCfg = (config && config.promptInjection) || { text: '', subagents: false };
      let piText = typeof piCfg.text === 'string' ? piCfg.text : '';
      let piSubagents = piCfg.subagents === true;
      // 卡片第一行的说明，后面跟着当前状态（已生效几家供应商）。只在打开弹窗时算一次，
      // 不做定时刷新
      const piChainHintText = h('span', { class: 'min-w-0 flex-1 text-ui-xs/relaxed text-foreground-subtle' }, L.injectChainHint);
      // 开关与卡片都用功能页同款样式，这里各自定义一份（主题页里的同名函数是局部作用域）
      const piSwitch = (checked) => h('button', {
        type: 'button', role: 'switch', 'aria-checked': String(checked),
        class: 'relative inline-flex shrink-0 cursor-pointer items-center',
      }, h('span', { class: 'zcodepro-switch', 'data-zcodepro-switch': '', 'data-state': checked ? 'on' : 'off' },
        h('span', { class: 'zcodepro-switch-knob' })));
      const piCard = (titleText, body) => h('div', { class: 'rounded-xl border border-border p-3' },
        h('div', { class: 'text-ui-sm font-medium text-foreground' }, titleText),
        body);
      const piCount = h('span', { class: 'text-ui-xs text-foreground-subtle' });
      const piLongHint = h('span', { class: 'text-ui-xs text-foreground-subtle' }, L.injectLongHint);
      const piArea = h('textarea', {
        class: 'zcodepro-textarea zcodepro-textarea-inject',
        placeholder: L.injectPlaceholder,
        spellcheck: 'false',
      });
      piArea.value = piText;
      const piSaveBtn = btnSmall(L.agentsSave, () => { void saveInjectionText(); }, '', 'primary');
      const renderPiMeta = () => {
        piCount.textContent = L.injectChars.replace('{n}', String(piArea.value.length));
        piLongHint.style.display = piArea.value.length > 20000 ? '' : 'none';
        piSaveBtn.disabled = piArea.value === piText;
      };
      piArea.addEventListener('input', renderPiMeta);
      renderPiMeta();
      // 状态：问一次 helper 当前有多少已启用供应商真的在走转发，接在第一行说明的后面。
      // 几种状态的说法各自带着句读，拼起来就是一句完整的话
      const refreshPiStatus = async () => {
        const st = await rpc('/prompt-injection/status');
        if (!st.ok) { piChainHintText.textContent = L.injectChainHint; return; }
        let extra;
        if (!st.providers) extra = L.injectChainNone;
        else extra = L.injectChainStatus.replace('{active}', String(st.active || 0)).replace('{providers}', String(st.providers));
        piChainHintText.textContent = L.injectChainHint + extra;
      };
      const saveInjection = async (patch) => {
        const res = await rpc('/config', { method: 'POST', body: { promptInjection: patch } });
        if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return false; }
        clearConfigCache();
        if (res.config && res.config.promptInjection) {
          piText = typeof res.config.promptInjection.text === 'string' ? res.config.promptInjection.text : piText;
          piSubagents = res.config.promptInjection.subagents === true;
        }
        // 对齐转发器要一点时间（拉起新端口、改写供应商地址），稍等再看状态
        setTimeout(() => { void refreshPiStatus(); }, 1200);
        return true;
      };
      const saveInjectionText = async () => {
        piSaveBtn.disabled = true;
        if (await saveInjection({ text: piArea.value })) {
          piText = piArea.value;
          showToast(L.injectSaved, 'success');
        }
        renderPiMeta();
      };
      // “也注入子代理”开关行
      const piSubLabel = h('span', {}, L.injectSubagents);
      const piSubKnob = h('span', {}, piSwitch(piSubagents));
      const renderPiSub = () => piSubKnob.replaceChildren(piSwitch(piSubagents));
      const piSubRow = h('div', {
        class: 'mt-2 flex cursor-pointer items-center gap-2 text-ui-sm text-foreground-subtle',
        onClick: () => {
          piSubagents = !piSubagents;
          renderPiSub();
          void saveInjection({ subagents: piSubagents });
        },
      }, piSubLabel, piSubKnob);
      void refreshPiStatus();
      // 注入只对在“代理 → 代理链”里勾选的供应商生效：卡片第一行给一句说明和一个跳转按钮
      //（原来这一行是注入开关，开关已去掉，位置留给这句说明）。showProxySub 定义在本段
      // 之后，点击时才调用
      const piChainGo = btnSmall(L.injectGoChain, () => { showProxySub('vendor'); switchTab('proxy'); }, 'shrink-0');
      const injectBlock = piCard(L.injectTitle, h('div', { class: 'mt-1' },
        h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.injectDesc),
        h('div', { class: 'mt-2 flex items-center justify-between gap-2' },
          piChainHintText,
          piChainGo),
        h('div', { class: 'mt-3' }, piArea),
        h('div', { class: 'mt-2 flex items-center justify-between gap-2' },
          h('div', { class: 'flex items-center gap-2' }, piCount, piLongHint),
          piSaveBtn),
        piSubRow));

      const agentsPromptPane = h('div', { role: 'tabpanel', class: 'mt-2' });
      agentsPromptPane.append(
        h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.agentsDesc),
        ...(agentsFailed
          ? [h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.agentsLoadFailed + ': ' + errText(agentsRes))]
          : []),
        h('div', { class: 'mt-3' }, agentsArea),
        h('div', { class: 'mt-3 flex justify-end' }, agentsSaveBtn),
        h('div', { class: 'mt-5' }, injectBlock),
      );
      const panePierce = createPiercePane(config, { onGoChain: () => { renderChains(); showProxySub('vendor'); switchTab('proxy'); } });
      const AGENTS_SUBS = ['zcode', 'prompt', 'pierce', 'titleGen', 'promptEnhance', 'quickPrompt', 'autoContinue'];
      // 从外面直达行为页时（右下角卡片的“去自动重命名设置”“去运行时设置”）用指定的
      // 二级页签，与代理页的规则一致；否则用记住的
      const wantedAgentsSub = (initialTab === 'agents' && AGENTS_SUBS.includes(initialSub)) ? initialSub : savedSub('agents', '');
      let agentsSubTab = AGENTS_SUBS.includes(wantedAgentsSub) ? wantedAgentsSub : 'zcode';
      const agentsSubPanes = { zcode: paneZcode, prompt: agentsPromptPane, pierce: panePierce, titleGen: paneTitleGen, promptEnhance: panePromptEnhance, quickPrompt: paneQuickPrompt, autoContinue: paneAutoContinue };
      const showAgentsSub = (id) => {
        if (!AGENTS_SUBS.includes(id)) return;
        agentsSubTab = id;
        rememberSub('agents', id);
        for (const [pid, pane] of Object.entries(agentsSubPanes)) pane.style.display = pid === id ? '' : 'none';
        if (id === 'pierce' && typeof panePierce.refresh === 'function') void panePierce.refresh();
        renderTabs();
      };
      subNavs.agents = {
        subs: [
          ['zcode', L.tabZcode],
          ['prompt', L.tabAgents],
          ['pierce', L.tabPierce],
          ['titleGen', L.tabTitleGen],
          ['promptEnhance', L.tabPromptEnhance],
          ['quickPrompt', L.tabQuickPrompt],
          ['autoContinue', L.tabAutoContinue],
        ],
        active: () => agentsSubTab,
        select: showAgentsSub,
      };
      for (const [pid, pane] of Object.entries(agentsSubPanes)) pane.style.display = pid === agentsSubTab ? '' : 'none';
      if (agentsSubTab === 'pierce' && typeof panePierce.refresh === 'function') void panePierce.refresh();
      paneAgents.append(paneZcode, agentsPromptPane, panePierce, paneTitleGen, panePromptEnhance, paneQuickPrompt, paneAutoContinue);

      // 三段式代理编辑器（协议 + 地址 + 端口），软件代理、共享代理与自定义节点共用
      const fieldCls = 'h-7 rounded-lg border border-border bg-input px-2 text-ui-xs text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
      const parseProxyUrl = (url) => {
        const parsed = /^(https?):\/\/([^/:]+):(\d+)$/.exec(url || '');
        return parsed ? { proto: parsed[1], host: parsed[2], port: parsed[3] } : null;
      };
      const makeProxyFields = ({ url = '', onCommit, onInput } = {}) => {
        const parsed = parseProxyUrl(url);
        const protoSel = h('select', { class: fieldCls + ' shrink-0' },
          h('option', { value: 'http' }, 'http'),
          h('option', { value: 'https' }, 'https'));
        protoSel.value = parsed ? parsed.proto : 'http';
        const hostInput = h('input', {
          type: 'text', value: parsed ? parsed.host : '', placeholder: '127.0.0.1',
          spellcheck: 'false', class: fieldCls + ' min-w-0 flex-1',
        });
        const portInput = h('input', {
          type: 'text', value: parsed ? parsed.port : '', placeholder: '7890',
          spellcheck: 'false', class: fieldCls + ' w-16 shrink-0',
        });
        const read = () => {
          const host = hostInput.value.trim();
          const portText = portInput.value.trim();
          if (!host && !portText) return { empty: true, valid: true, value: '' };
          if (!host) return { empty: false, valid: false, value: '' };
          const portNum = portText === '' ? 7890 : Number(portText);
          if (portText !== '' && (!/^\d+$/.test(portText) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
            return { empty: false, valid: false, value: '' };
          }
          return { empty: false, valid: true, value: `${protoSel.value}://${host}:${portNum}` };
        };
        const handle = () => {
          const r = read();
          if (onInput) onInput(r);
          // 软件代理等点“保存”，不即时提交；共享代理与代理链节点在 change 时提交
          if (!onCommit) return;
          if (r.empty) return;
          if (!r.valid) { showToast(L.failed + ': ' + L.proxySharedInvalid, 'error'); return; }
          onCommit(r.value);
        };
        // 输入时只刷新保存按钮；提交留给 change（逐字提交会重建整表、输入框丢焦点）
        for (const el of [protoSel, hostInput, portInput]) {
          if (onInput) el.addEventListener('input', handle);
          el.addEventListener('change', handle);
        }
        const set = (value) => {
          const p = parseProxyUrl(value);
          protoSel.value = p ? p.proto : 'http';
          hostInput.value = p ? p.host : '';
          portInput.value = p ? p.port : '';
        };
        const el = h('div', { class: 'flex min-w-0 flex-1 items-center gap-1' }, protoSel, hostInput, portInput);
        return { el, read, set };
      };
      const proxyFields = (opts) => makeProxyFields(opts).el;

      // “代理”：为 helper 发起的网络访问（插件市场更新/安装、headroom 本体升级）设
      // HTTP 代理；保存即生效（helper 子进程环境变量注入），不影响 ZCode 应用与模型请求。
      // “检测”经 curl -x 走代理访问 GitHub / PyPI，测输入框当前的地址（可先测再存）
      const savedProxy = typeof config.proxy === 'string' ? config.proxy : '';
      let proxyOriginal = savedProxy;
      let proxyDirty = false;
      const proxySaveBtn = btnSmall(L.proxySave, () => { void saveProxy(); }, 'shrink-0', 'primary');
      const proxyTestState = h('p', { class: 'mt-2 text-ui-xs/relaxed text-foreground-subtle' });
      const proxyLegacyState = h('p', { class: 'mt-2 text-ui-xs/relaxed text-amber-500' });
      let proxyTesting = false;
      const proxyTestBtn = btnSmall(L.proxyTest, () => { void runProxyTest(); }, 'shrink-0');
      const proxyEditor = makeProxyFields({
        url: savedProxy,
        onInput: (r) => {
          // 拆不开的旧地址一开始三个框是空的，只改协议不算修改，避免误把旧地址清掉
          if (!r.empty || parseProxyUrl(proxyOriginal)) proxyDirty = true;
          updateProxySaveState();
        },
      });
      const updateProxySaveState = () => {
        const r = proxyEditor.read();
        const changed = r.valid && r.value !== proxyOriginal;
        proxySaveBtn.disabled = !proxyDirty || !r.valid || !changed;
      };
      const updateProxyLegacyState = () => {
        const unmatched = proxyOriginal && !parseProxyUrl(proxyOriginal);
        proxyLegacyState.style.display = unmatched ? '' : 'none';
        proxyLegacyState.textContent = unmatched ? L.proxyLegacySaved.replaceAll('{proxy}', proxyOriginal) : '';
      };
      updateProxySaveState();
      updateProxyLegacyState();
      const saveProxy = async () => {
        const r = proxyEditor.read();
        if (!r.valid) {
          showToast(L.failed + ': ' + L.proxySharedInvalid, 'error');
          return;
        }
        proxySaveBtn.disabled = true;
        const res = await rpc('/config', { method: 'POST', body: { proxy: r.value } });
        if (res.ok) {
          proxyOriginal = res.config && typeof res.config.proxy === 'string' ? res.config.proxy : r.value;
          proxyEditor.set(proxyOriginal);
          proxyDirty = false;
          updateProxySaveState();
          updateProxyLegacyState();
          showToast(L.proxySaved, 'success');
        } else {
          updateProxySaveState();
          showToast(L.failed + ': ' + errText(res), 'error');
        }
      };
      const runProxyTest = async () => {
        if (proxyTesting) return;
        const r = proxyEditor.read();
        if (!r.valid) {
          showToast(L.failed + ': ' + L.proxySharedInvalid, 'error');
          return;
        }
        proxyTesting = true;
        proxyTestBtn.disabled = true;
        proxyTestBtn.textContent = L.proxyTesting;
        proxyTestState.textContent = '';
        proxyTestState.className = 'mt-2 text-ui-xs/relaxed text-foreground-subtle';
        const res = await rpc('/proxy/test', { method: 'POST', body: { proxy: r.value } });
        proxyTesting = false;
        proxyTestBtn.disabled = false;
        proxyTestBtn.textContent = L.proxyTest;
        if (!res.ok) {
          proxyTestState.className = 'mt-2 text-ui-xs/relaxed text-destructive';
          proxyTestState.textContent = L.proxyTestFailed + ': ' + errText(res);
          return;
        }
        const parts = (res.targets || []).map((t) =>
          `${t.name} ${t.ok ? '✓ ' + (t.ms != null ? t.ms + 'ms' : '') : '✗ ' + (t.error || t.httpCode || '')}`.trim());
        const allOk = (res.targets || []).length > 0 && (res.targets || []).every((t) => t.ok);
        proxyTestState.className = 'mt-2 text-ui-xs/relaxed ' + (allOk ? 'text-foreground-subtle' : 'text-amber-500');
        proxyTestState.textContent = `${res.proxy}${isCjkLocale() ? '：' : ': '}${parts.join(' · ')}`;
      };
      // 代理生效范围（即时保存，每个开关只改自己那项）：插件市场更新、插件依赖
      // 软件、桌面宠物市场默认开，同步默认关——国内网盘直连即可，代理停了同步会跟着失败
      const persistProxyScope = async (partial) => {
        const res = await rpc('/config', { method: 'POST', body: { proxyScopes: partial } });
        if (!res.ok) {
          showToast(L.failed + ': ' + errText(res), 'error');
          return false;
        }
        if (res.config && res.config.proxyScopes) config.proxyScopes = res.config.proxyScopes;
        return true;
      };
      const proxyScopeWrap = h('div');
      const renderProxyScopes = () => {
        const sc = config.proxyScopes || {};
        proxyScopeWrap.replaceChildren(
          settingRow(L.proxyScopePlugins, L.proxyScopePluginsDesc, sc.plugins !== false, async () => {
            const next = !(sc.plugins !== false);
            if (await persistProxyScope({ plugins: next })) sc.plugins = next;
            renderProxyScopes();
          }),
          settingRow(L.proxyScopeDeps, L.proxyScopeDepsDesc, sc.deps !== false, async () => {
            const next = !(sc.deps !== false);
            if (await persistProxyScope({ deps: next })) sc.deps = next;
            renderProxyScopes();
          }),
          // “桌面宠物市场”排在“同步”前面
          settingRow(L.proxyScopePetMarket, L.proxyScopePetMarketDesc, sc.petMarket !== false, async () => {
            const next = !(sc.petMarket !== false);
            if (await persistProxyScope({ petMarket: next })) sc.petMarket = next;
            renderProxyScopes();
          }),
          settingRow(L.proxyScopeSync, L.proxyScopeSyncDesc, sc.sync === true, async () => {
            const next = !(sc.sync === true);
            if (await persistProxyScope({ sync: next })) sc.sync = next;
            renderProxyScopes();
          }),
        );
      };
      renderProxyScopes();
      // —— 宠物市场连通性测试 ——
      // 走不走代理由上面“桌面宠物市场”那个开关决定；这里按当前设置把两个来源（codex-pets.net、petdex.dev）各测一次
      const marketProxyTestBtn = btnSmall(L.petProxyTest, () => { void testMarketProxy(); });
      const marketProxyTestState = h('span', { class: 'text-ui-xs/relaxed text-foreground-subtle' });
      const testMarketProxy = async () => {
        marketProxyTestBtn.disabled = true;
        marketProxyTestState.textContent = '';
        marketProxyTestState.className = 'text-ui-xs/relaxed text-foreground-subtle';
        const res = await rpc('/pet/market/test').catch(() => null);
        marketProxyTestBtn.disabled = false;
        if (res && res.ok) {
          marketProxyTestState.textContent = L.petProxyConnected.replace('{ms}', String(res.latencyMs || 0));
        } else {
          marketProxyTestState.className = 'text-ui-xs/relaxed text-destructive';
          marketProxyTestState.textContent = L.petProxyFailed.replace('{error}', () => (res && res.error) || L.failed);
        }
      };
      const marketProxyTestRow = h('div', { class: 'mt-2 flex flex-wrap items-center gap-1.5' },
        h('span', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, L.petMarketProxy),
        marketProxyTestBtn,
        marketProxyTestState);
      // 两级页：软件代理（原有界面）/ 供应商代理（按供应商转发 + 工具名检查）
      const PROXY_SUBS = ['software', 'vendor'];
      // 从外面直达代理页时（比如右下角卡片的“去代理链”）用指定的二级页，否则用记住的
      const wantedProxySub = (initialTab === 'proxy' && PROXY_SUBS.includes(initialSub)) ? initialSub : savedSub('proxy', '');
      let proxySubTab = PROXY_SUBS.includes(wantedProxySub) ? wantedProxySub : 'vendor';
      const paneProxySoftware = h('div', { role: 'tabpanel', class: 'mt-2' });
      const proxyChainPane = h('div', { role: 'tabpanel', class: 'mt-2' });
      // 切换代理页的二级页。refreshChainStatus 定义在本段之后（const 有暂时性死区），
      // 只能在事件回调里调；提示词注入那边的“去代理链勾选”按钮也走这里
      const showProxySub = (id) => {
        if (!PROXY_SUBS.includes(id)) return;
        proxySubTab = id;
        rememberSub('proxy', id);
        paneProxySoftware.style.display = id === 'software' ? '' : 'none';
        proxyChainPane.style.display = id === 'vendor' ? '' : 'none';
        if (id === 'vendor') {
          try { if (typeof renderChains === 'function') renderChains(); } catch { /* TDZ safe */ }
          void refreshChainStatus();
        }
        renderTabs();
      };
      subNavs.proxy = {
        subs: [['vendor', L.proxySubVendor], ['software', L.proxySubSoftware]],
        active: () => proxySubTab,
        select: showProxySub,
      };
      paneProxy.append(proxyChainPane, paneProxySoftware);
      // 按记住的子页设置初始可见性。refreshChainStatus 定义在本段之后
      // （const 有暂时性死区），这里不能直接调；延到下一个微任务再触发
      paneProxySoftware.style.display = proxySubTab === 'software' ? '' : 'none';
      proxyChainPane.style.display = proxySubTab === 'vendor' ? '' : 'none';
      if (proxySubTab === 'vendor') queueMicrotask(() => { try { void refreshChainStatus(); } catch { /* ignore */ } });
      paneProxySoftware.append(
        h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.proxyDesc),
        h('div', { class: 'mt-3 flex items-center gap-2' },
          proxyEditor.el,
          proxySaveBtn,
          proxyTestBtn),
        proxyLegacyState,
        h('p', { class: 'mt-2 text-ui-xs/relaxed text-foreground-subtle' }, L.proxyHint),
        proxyTestState,
        h('div', { class: 'mt-3 divide-y divide-border rounded-xl border border-border' }, proxyScopeWrap),
        marketProxyTestRow,
      );

      // —— 代理链：链是独立实体，可关联多个供应商 ——
      // 每条链有自己的有序节点（headroom / 注入 / 自定义代理），顺序即执行顺序。
      // 关联到同一条链的供应商共用这份配置和一个转发器。
      // 只写 headroom.json 的 chainTarget，绝不改供应商 baseURL。
      let chainProviders = [];   // ZCode 供应商列表（/title-gen/providers）
      // headroom 程序或插件钩子没装：链里的 headroom 节点画删除线，走链时
      // helper 侧同样跳过该节点；链本身没生效（停用/没勾供应商/总开关关）
      // 不画删除线，改在节点行标“未生效”
      let chainHeadroomOff = false;
      let chainList = Array.isArray(config.proxyChains) ? JSON.parse(JSON.stringify(config.proxyChains)) : [];
      let chainShared = Array.isArray(config.sharedProxies) ? [...config.sharedProxies] : [];
      let chainLastRun = null;
      let chainHeadroomPort = 8787;
      let chainPorts = new Map(); // chainId → helper 实际分配的端口（新建的链配置里还没有 port）
      const chainStatusText = h('p', { class: 'mt-2 text-ui-xs/relaxed text-foreground-subtle' });
      const chainListWrap = h('div', { class: 'mt-3 flex flex-col gap-2' });

      // —— 代理链总开关 ——
      // 默认关：升级装上代理链的老用户，供应商地址不被自动改动；想用链再打开
      //（升级时仍在用旧“逐家转发”的供应商会被转成链里的勾选，并自动打开）。
      // 关=一键还原：链配置原样保留，所有勾选供应商的地址还原为真实上游、停止转发。
      // 开=勾在链上的供应商地址按链入口对齐。保存立即触发对齐，稍后刷状态
      const chainMasterWrap = h('div', {});
      const renderChainMaster = () => {
        chainMasterWrap.replaceChildren(
          settingRow(L.chainMasterSwitch, L.chainMasterSwitchDesc, config.proxyChainEnabled === true, async () => {
            const next = config.proxyChainEnabled !== true;
            const res = await rpc('/config', { method: 'POST', body: { proxyChainEnabled: next } });
            if (res.ok && res.config) {
              config.proxyChainEnabled = res.config.proxyChainEnabled === true;
              clearConfigCache();
            } else {
              showToast(L.failed + ': ' + errText(res), 'error');
            }
            renderChainMaster();
            setTimeout(() => { void refreshChainStatus(); }, 1200);
          }),
        );
      };
      renderChainMaster();

      // —— OpenCode Go 兼容（默认开）——
      // OpenCode Go 套餐的端点要求请求带会话请求头，ZCode 只在供应商地址正好是它的
      // 网址时才加；供应商走链（地址是本机 8787）时由 zcode-pro 的转发器补上。
      // 关掉后这类供应商经链会被端点拒绝，只能直连。改了下发到链转发器，立即生效
      const chainGoWrap = h('div', {});
      const renderChainGo = () => {
        chainGoWrap.replaceChildren(
          settingRow(L.chainGoCompat, L.chainGoCompatDesc, config.opencodeGoCompat !== false, async () => {
            const next = config.opencodeGoCompat === false;
            const res = await rpc('/config', { method: 'POST', body: { opencodeGoCompat: next } });
            if (res.ok && res.config) {
              config.opencodeGoCompat = res.config.opencodeGoCompat !== false;
              clearConfigCache();
            } else {
              showToast(L.failed + ': ' + errText(res), 'error');
            }
            renderChainGo();
          }),
        );
      };
      renderChainGo();

      const providerName = (id) => (chainProviders.find((x) => x.id === id) || {}).name || id;
      // 链的转发端口：以 helper 对齐结果为准（新建的链配置里还没有 port），其次配置值
      const chainPortOf = (c) => chainPorts.get(c.id) || c.port || null;

      // —— 共享代理 ——
      const sharedWrap = h('div', { class: 'flex flex-col gap-1.5' });
      // 共享代理整表提交前先取服务端最新列表：弹窗长开时 chainShared 是打开
      // 那一刻的快照，直接拿它覆盖会把别处（另一窗口/同步拉取）的修改退回去。
      // mutate 在最新列表上算出目标列表，提交仍是整表（后端按全量校验）
      const saveShared = async (mutate) => {
        const cur = await rpc('/config');
        const fresh = (cur.ok && cur.config && Array.isArray(cur.config.sharedProxies))
          ? JSON.parse(JSON.stringify(cur.config.sharedProxies))
          : chainShared.map((e) => JSON.parse(JSON.stringify(e)));
        const list = mutate(fresh);
        const res = await rpc('/config', { method: 'POST', body: { sharedProxies: list } });
        if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return false; }
        chainShared = Array.isArray(res.config && res.config.sharedProxies) ? res.config.sharedProxies : list;
        if (res.config && Array.isArray(res.config.proxyChains)) chainList = res.config.proxyChains;
        renderShared();
        renderChains();
        return true;
      };
      const renderShared = () => {
        const rows = chainShared.map((sp) => {
          const displayName = (sp.name && sp.name !== sp.url) ? sp.name : '';
          const nameInput = h('input', { type: 'text', value: displayName, placeholder: L.proxySharedName, spellcheck: 'false', class: fieldCls + ' w-24 shrink-0' });
          const fields = proxyFields({
            url: sp.url || '',
            onCommit: (url) => {
              const name = nameInput.value.trim();
              void saveShared((fresh) => fresh.map((e) => (e.id === sp.id ? { ...e, name: name || url, url } : e)));
            },
          });
          nameInput.addEventListener('change', () => {
            const name = nameInput.value.trim();
            if (name === displayName) return;
            void saveShared((fresh) => fresh.map((e) => (e.id === sp.id ? { ...e, name: name || e.url, url: e.url } : e)));
          });
          return h('div', { class: 'flex items-center gap-1.5' },
            nameInput, fields,
            btnSmall(L.proxySharedDelete, () => { void saveShared((fresh) => fresh.filter((e) => e.id !== sp.id)); }, 'shrink-0'));
        });
        sharedWrap.replaceChildren(
          ...rows,
          ...(chainShared.length ? [] : [h('p', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, L.proxySharedEmpty)]),
          h('div', { class: 'flex justify-end' },
            btnSmall('+ ' + L.proxySharedAdd, () => {
              const id = `sp${Date.now().toString(36)}`;
              void saveShared((fresh) => [...fresh, { id, name: '', url: 'http://127.0.0.1:7890' }]);
            }, 'shrink-0')),
        );
      };

      // —— 代理链 ——
      // 链整表提交前先取服务端最新列表（理由同 saveShared）。供应商勾选框
      // 的增删以最新列表里该链的 providers 为底，避免把对齐摘掉的已删供应商
      // 用旧快照写回去
      const saveChains = async (mutate) => {
        const cur = await rpc('/config');
        const fresh = (cur.ok && cur.config && Array.isArray(cur.config.proxyChains))
          ? JSON.parse(JSON.stringify(cur.config.proxyChains))
          : chainList.map((c) => JSON.parse(JSON.stringify(c)));
        const list = mutate(fresh);
        // 取消勾选即退出压缩：对被移出链的供应商删 headroom 登记并还原 baseUrl
        //（勾回来时对齐的自动登记会补上，跨链移动=先退再进，中间窗口无害）
        const removed = [];
        for (const before of fresh) {
          const after = list.find((c) => c.id === before.id);
          if (!after) {
            // 整条链被删：它勾着的供应商全部退出（删链=退出压缩，与取消勾选同语义）
            for (const pid of before.providers || []) {
              if (!removed.includes(pid)) removed.push(pid);
            }
            continue;
          }
          for (const pid of before.providers || []) {
            if (!(after.providers || []).includes(pid) && !removed.includes(pid)) removed.push(pid);
          }
        }
        const res = await rpc('/config', { method: 'POST', body: { proxyChains: list } });
        if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return false; }
        chainList = Array.isArray(res.config && res.config.proxyChains) ? res.config.proxyChains : list;
        if (removed.length) {
          void rpc('/headroom/restore', { method: 'POST', body: { ids: removed } }).then((r) => {
            if (!r.ok) showToast(L.chainLeaveHint + ': ' + errText(r), 'warning');
          });
        }
        renderChains();
        setTimeout(() => { void refreshChainStatus(); }, 1200);
        return true;
      };
      const updateChain = (id, patch) => saveChains((fresh) => fresh.map((c) => (c.id === id ? { ...c, ...patch } : c)));
      // 删链先确认：一点就删、而且链上勾选的供应商会全部还原成直连并退出 headroom，
      // 误触的代价太大（出过一次：叠着的两个弹窗里，点击落到了底下那个的删除按钮上）。
      // 用贴着按钮的确认小弹窗（confirmTip），不另开全局对话框
      const confirmDeleteChain = (c, anchor) => {
        const n = (c.providers || []).length;
        confirmTip(anchor, {
          title: L.chainDeleteConfirmTitle,
          desc: n > 0 ? L.chainDeleteConfirmDesc.replace('{n}', String(n)) : L.chainDeleteConfirmDescEmpty,
          confirmLabel: L.chainDeleteConfirmGo,
          onConfirm: () => { void saveChains((fresh) => fresh.filter((x) => x.id !== c.id)); },
        });
      };

      const renderChains = () => {
        if (!chainList.length) {
          chainListWrap.replaceChildren(h('p', { class: 'rounded-xl border border-border px-3 py-3 text-ui-sm text-foreground-subtle' }, L.chainEmpty));
          return;
        }
        chainListWrap.replaceChildren(...chainList.map((c) => {
          const nodes = Array.isArray(c.nodes) ? c.nodes : [];
          const chainRows = [];

          const rowEl = (index, label, right, opts = {}) => h('div', {
            class: 'flex items-center gap-2 rounded-lg px-2 py-0.5 ' + (opts.muted ? 'opacity-50' : ''),
          },
          h('span', { class: 'w-4 shrink-0 text-ui-xs text-foreground-subtle' }, String(index)),
          h('span', { class: (opts.wideLabel ? 'shrink-0 whitespace-nowrap' : 'w-28 shrink-0') + ' text-ui-xs text-foreground-subtle' }, label),
          h('div', { class: 'min-w-0 flex-1' }, right),
          ...(opts.actions || []));

          // 锁定图标：lucide 描边（与翻译面板一致），不用 emoji
          const lockIcon = () => {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.setAttribute('fill', 'none');
            svg.setAttribute('stroke', 'currentColor');
            svg.setAttribute('stroke-width', '2');
            svg.setAttribute('stroke-linecap', 'round');
            svg.setAttribute('stroke-linejoin', 'round');
            svg.setAttribute('width', '12');
            svg.setAttribute('height', '12');
            svg.setAttribute('aria-hidden', 'true');
            svg.innerHTML = '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>';
            return svg;
          };
          const pinned = () => h('span', { class: 'inline-flex shrink-0 items-center opacity-40', title: L.chainNodePinned }, lockIcon());

          nodes.forEach((n, i) => {
            const move = async (delta) => {
              const j = i + delta;
              if (j < 0 || j >= nodes.length) return;
              const list = nodes.slice();
              [list[i], list[j]] = [list[j], list[i]];
              await updateChain(c.id, { nodes: list });
            };
            const actions = [
              btnSmall('↑', () => { void move(-1); }, 'shrink-0' + (i === 0 ? ' opacity-30' : '')),
              btnSmall('↓', () => { void move(1); }, 'shrink-0' + (i === nodes.length - 1 ? ' opacity-30' : '')),
              btnSmall(L.proxyVendorRemove, () => {
                void updateChain(c.id, { nodes: nodes.filter((_, k) => k !== i) });
              }, 'shrink-0'),
            ];
            if (n.type === 'headroom') {
              // 删除线只表示 headroom 本身不可用（程序或插件钩子没装）：走链时这个节点会被跳过。
              // 链没生效（停用/没勾供应商/总开关关）不画删除线，改在旁边标“未生效”，
              // 免得把“链没启用”看成“headroom 坏了”
              const chainInactive = c.enabled === false || !(c.providers || []).length
                || config.proxyChainEnabled !== true;
              chainRows.push(rowEl(chainRows.length + 1,
                chainHeadroomOff
                  ? h('span', { style: 'text-decoration:line-through', title: L.chainNodeHeadroomOff }, 'headroom')
                  : 'headroom',
                h('div', { class: 'flex min-w-0 flex-1 items-center gap-2' },
                  chainInactive
                    ? h('span', { class: 'shrink-0 text-ui-xs text-foreground-subtle', title: L.chainNodeInactive }, L.chainInactiveShort)
                    : null,
                  h('span', { class: 'text-ui-xs text-foreground-subtle' }, `127.0.0.1:${chainHeadroomPort}`)),
                { actions }));
              return;
            }
            if (n.type === 'inject') {
              const chainInactive = c.enabled === false || !(c.providers || []).length
                || config.proxyChainEnabled !== true;
              const pOn = config.pierce && config.pierce.enabled === true;
              const pTier = pOn
                ? (config.pierce.tier === 'auto' ? 'AUTO' : config.pierce.tier === 'lite' ? 'L1' : config.pierce.tier === 'extreme' ? 'L3' : 'L2')
                : '';
              const right = (chainInactive || pOn)
                ? h('div', { class: 'flex min-w-0 flex-1 items-center gap-2' },
                  chainInactive
                    ? h('span', { class: 'shrink-0 text-ui-xs text-foreground-subtle', title: L.chainNodeInactive }, L.chainInactiveShort)
                    : null,
                  pOn
                    ? h('span', { class: 'text-ui-xs text-foreground-subtle' }, `${L.tabPierce} · ${pTier}`)
                    : null)
                : null;
              chainRows.push(rowEl(chainRows.length + 1, L.proxyChainInjection, right, { actions, wideLabel: true }));
              return;
            }
            // 自定义代理节点
            const hit = n.proxyId ? chainShared.find((e) => e.id === n.proxyId) : null;
            const sel = h('select', { class: fieldCls + ' w-28 shrink-0' },
              h('option', { value: '' }, L.proxyChainCustom),
              ...chainShared.map((sp) => h('option', { value: 'sp:' + sp.id }, sp.name || sp.url)));
            sel.value = n.proxyId ? 'sp:' + n.proxyId : '';
            const sharedView = h('span', {
              class: 'min-w-0 flex-1 truncate text-ui-xs text-foreground-subtle',
              title: hit ? hit.url : '',
            }, hit ? hit.url : (n.proxyId ? L.proxyChainSharedGone : ''));
            const fields = proxyFields({
              url: n.proxyId ? '' : (n.proxy || ''),
              onCommit: (v) => {
                const list = nodes.slice();
                list[i] = { type: 'custom', proxy: v };
                void updateChain(c.id, { nodes: list });
              },
            });
            fields.style.display = n.proxyId ? 'none' : '';
            sharedView.style.display = n.proxyId ? '' : 'none';
            sel.addEventListener('change', () => {
              const list = nodes.slice();
              list[i] = sel.value ? { type: 'custom', proxyId: sel.value.slice(3) } : { type: 'custom', proxy: '' };
              void updateChain(c.id, { nodes: list });
            });
            // 不显示「自定义」文本：把来源下拉放在原来 label 的位置
            chainRows.push(h('div', { class: 'flex items-center gap-2 rounded-lg px-2 py-0.5' },
              h('span', { class: 'w-4 shrink-0 text-ui-xs text-foreground-subtle' }, String(chainRows.length + 1)),
              sel,
              h('div', { class: 'flex min-w-0 flex-1 items-center gap-1.5' }, sharedView, fields),
              ...actions));
          });

          // 关联的供应商：多选，勾上即归属这条链
          const owner = new Map();
          for (const other of chainList) {
            for (const pid of other.providers || []) owner.set(pid, other.id);
          }
          // ZCode 自带的套餐供应商（id 以 builtin: 开头，比如 Start Plan、Coding Plan）不在
          // 可勾选列表里：链只改 provider_config.json 里有条目的供应商的地址，自带的没有条目，
          // 勾上也不会走链。已经在某条链里的照常显示，用户能看到并取消
          const selectableProviders = chainProviders.filter((p) => !String(p.id || '').startsWith('builtin:') || (c.providers || []).includes(p.id));
          const provBox = h('div', { class: 'mt-1 flex flex-wrap gap-x-3 gap-y-1' },
            ...selectableProviders.map((p) => {
              const ownedByOther = owner.has(p.id) && owner.get(p.id) !== c.id;
              const box = h('input', {
                type: 'checkbox',
                ...(ownedByOther ? { disabled: 'true', title: L.chainOwnedByOther } : {}),
              });
              box.checked = (c.providers || []).includes(p.id);
              box.addEventListener('change', () => {
                void saveChains((fresh) => fresh.map((ch) => {
                  if (ch.id !== c.id) return ch;
                  const cur = new Set(ch.providers || []);
                  if (box.checked) cur.add(p.id); else cur.delete(p.id);
                  return { ...ch, providers: [...cur] };
                }));
              });
              return h('label', { class: 'flex items-center gap-1 text-ui-xs' + (ownedByOther ? ' opacity-40' : '') },
                box, h('span', {}, p.name || p.id));
            }),
            ...(selectableProviders.length ? [] : [h('span', { class: 'text-ui-xs text-foreground-subtle' }, L.chainNoProviders)]));

          const head = h('div', { class: 'flex items-center gap-2' },
            h('input', {
              type: 'text', value: c.name || c.id, spellcheck: 'false',
              class: 'min-w-0 flex-1 rounded-lg border border-border bg-input px-2 py-1 text-ui-sm font-medium text-foreground outline-none',
            }).also?.() || h('input', {
              type: 'text', value: c.name || c.id, spellcheck: 'false',
              class: 'min-w-0 flex-1 rounded-lg border border-border bg-input px-2 py-1 text-ui-sm font-medium text-foreground outline-none',
              onChange: (e) => { void updateChain(c.id, { name: e.target.value.trim() || c.id }); },
            }),
            h('button', {
              type: 'button', role: 'switch', 'aria-checked': String(c.enabled !== false),
              title: L.chainSwitchHint,
              class: 'relative inline-flex shrink-0 cursor-pointer items-center',
              onClick: () => { void updateChain(c.id, { enabled: c.enabled === false }); },
            }, h('span', { class: 'zcodepro-switch', 'data-zcodepro-switch': '', 'data-state': c.enabled !== false ? 'on' : 'off' },
              h('span', { class: 'zcodepro-switch-knob' }))),
            btnSmall(L.proxyVendorRemove, (e) => { confirmDeleteChain(c, e.currentTarget); }, 'shrink-0'),
          );

          const addNode = (type) => {
            const list = nodes.slice();
            list.push(type === 'custom' ? { type: 'custom', proxy: '' } : { type });
            void updateChain(c.id, { nodes: list });
          };
          const addRow = h('div', { class: 'mt-1 flex flex-wrap items-center justify-end gap-1.5' },
            ...(nodes.some((n) => n.type === 'headroom') ? [] : [btnSmall('+ headroom', () => addNode('headroom'), 'shrink-0')]),
            ...(nodes.some((n) => n.type === 'inject') ? [] : [btnSmall('+ ' + L.proxyChainInjection, () => addNode('inject'), 'shrink-0')]),
            btnSmall('+ ' + L.proxyChainAddNode, () => addNode('custom'), 'shrink-0'));

          return h('div', { class: 'rounded-xl border border-border px-2.5 py-2' },
            head,
            h('div', { class: 'mt-1 flex flex-col' }, ...chainRows),
            addRow,
            h('div', { class: 'mt-2 border-t border-border pt-1.5' },
              h('div', { class: 'text-ui-xs text-foreground-subtle' }, L.chainProvidersLabel),
              provBox),
            h('div', { class: 'mt-1 text-ui-xs text-foreground-subtle' },
              `${L.chainForwardPort} ${chainPortOf(c) || '—'}`),
          );
        }));
      };

      const refreshChainStatus = async () => {
        const res = await rpc('/provider-proxies/status');
        if (!res.ok) return;
        chainLastRun = res.chainLastRun || null;
        // 链列表以服务端为准：对齐可能改了它（比如供应商地址被手动改过，自动退出了链）
        const cfgRes = await rpc('/config');
        if (cfgRes.ok && cfgRes.config && Array.isArray(cfgRes.config.proxyChains)) chainList = cfgRes.config.proxyChains;
        if (Number.isFinite(Number(res.headroomPort))) chainHeadroomPort = Number(res.headroomPort);
        // 端口以对齐结果为准：新建的链配置里没有 port，helper 拉起转发器后才分配
        chainPorts = new Map();
        for (const s of (chainLastRun && chainLastRun.started) || []) {
          if (s && s.id && Number.isFinite(Number(s.port))) chainPorts.set(s.id, Number(s.port));
        }
        renderChains();
        const errs = (chainLastRun && chainLastRun.errors) || [];
        chainStatusText.className = 'mt-2 text-ui-xs/relaxed ' + (errs.length ? 'text-amber-500' : 'text-foreground-subtle');
        // 总开关关闭时链全部不生效，优先提示这个（比对齐报错更可能是用户想找的答案）
        const auto = (chainLastRun && chainLastRun.autoUnchecked) || [];
        const autoText = auto.length
          ? L.chainAutoUnchecked.replace('{list}', auto.map((a) => `${providerName(a.id)} → ${a.url}`).join('；'))
          : '';
        chainStatusText.textContent = errs.length ? errs.join('；')
          : (config.proxyChainEnabled !== true ? L.chainMasterOffHint : autoText);
      };


      // 新建链的默认名：“代理链1/2/…”递增，取最小未占用的序号
      //（chainDefaultName 是带 {n} 的名字模板，各语言自带“代理链”的译名）。
      // 以 saveChains 回调拿到的最新列表为准，快速连点两次不撞名
      const nextChainName = (list) => {
        const used = new Set((list || chainList).map((c) => (c.name || '').trim()));
        for (let n = 1; n < 1000; n += 1) {
          const name = L.chainDefaultName.replace('{n}', String(n));
          if (!used.has(name)) return name;
        }
        return L.chainDefaultName.replace('{n}', String(Date.now() % 100000));
      };

      proxyChainPane.append(
        // 总开关放在最上方：小标题 + 描述在左，开关在右（与外观样式/状态栏同款）
        chainMasterWrap,
        // 说明：链怎么工作 + 勾选的规则都在这一块，全页只写一次
        //（以前这两行规则挂在每条链下，几条链就重复几遍）
        h('p', { class: 'mt-2 text-ui-sm/relaxed text-foreground-subtle' }, L.chainDesc),
        h('div', { class: 'mt-1 text-ui-xs/relaxed text-foreground-subtle' }, L.chainProvidersHint),
        h('div', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, L.chainManualEditHint),
        h('div', { class: 'mt-3 rounded-xl border border-border p-1' }, chainGoWrap),
        h('div', { class: 'mt-3 rounded-xl border border-border p-3' },
          h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.proxySharedTitle),
          h('p', { class: 'mt-1 text-ui-xs/relaxed text-foreground-subtle' }, L.proxySharedDesc),
          h('div', { class: 'mt-2' }, sharedWrap)),
        chainListWrap,
        h('div', { class: 'mt-2 flex justify-end' },
          btnSmall('+ ' + L.chainAdd, () => {
            const id = `chain${Date.now().toString(36)}`;
            // 没装 headroom 插件时默认模板不带 headroom 节点——带了整条链会被跳过，
            // 新建出来就是哑的；装了插件（或读不到安装状态）才按 压缩 + 注入 起步
            void (async () => {
              let nodes = [{ type: 'headroom' }, { type: 'inject' }];
              try {
                const meta = await rpc('/headroom');
                if (meta && meta.ok && !meta.hook) nodes = [{ type: 'inject' }];
              } catch { /* 读不到按带 headroom 的模板，节点可以随时增删 */ }
              void saveChains((fresh) => [...fresh, { id, name: nextChainName(fresh), providers: [], nodes, enabled: true }]);
            })();
          }, 'shrink-0', 'primary')),
        chainStatusText,
      );
      renderShared();
      renderChains();
      void (async () => {
        const [provRes, meta] = await Promise.all([
          rpc('/title-gen/providers'),
          rpc('/headroom').catch(() => null),
        ]);
        if (provRes.ok && Array.isArray(provRes.providers)) chainProviders = provRes.providers;
        // 可用性只看“装没装”（插件钩子 + 本体）：启用与否由链级状态表达，
        // 判定不能掺“有没有供应商指向 8787”——那是链启用后的结果，会死锁
        if (meta && meta.ok) chainHeadroomOff = !meta.hook || meta.installed === false;
        renderChains();
      })();
      void refreshChainStatus();
      // 预置默认链：列表为空（从未建过 / 被清空）时给一条开箱可用的链。
      // headroom 插件装了就带 headroom 节点——没装才只留提示词注入；
      // 没装时节点画删除线、走链跳过；链未生效只在节点行标“未生效”
      if (!chainList.length) {
        void (async () => {
          let nodes = [{ type: 'headroom' }, { type: 'inject' }];
          try {
            const meta = await rpc('/headroom');
            if (meta && meta.ok && !meta.hook) nodes = [{ type: 'inject' }];
          } catch { /* 读不到按带 headroom 的模板，节点可以随时增删 */ }
          void saveChains((fresh) => (fresh.length ? fresh : [{
            id: `chain${Date.now().toString(36)}`,
            name: L.chainPresetName, providers: [], nodes, enabled: true,
          }]));
        })();
      }

      // “性能”：空闲项目内存回收（开关 + 两个时长）与子代理活动判定时长。
      // idleReclaimStartupMinutes 允许 0（启动后立即回收一次），取值不能用
      // “|| 默认值”的写法回退
      const perfToggleWrap = h('div');
      const renderPerfToggle = () => {
        const f = config.features || {};
        perfToggleWrap.replaceChildren(
          settingRow(L.featureIdleReclaim, L.featureIdleReclaimDesc, f.idleReclaim !== false, async () => {
            const next = !(f.idleReclaim !== false);
            if (await setFeature('idleReclaim', next)) f.idleReclaim = next;
            renderPerfToggle();
          }),
        );
      };
      renderPerfToggle();
      const perfNumberRow = (labelText, tip, key, fallback, min) => {
        const v = Number(config[key]);
        const nf = numberField({
          value: Number.isFinite(v) ? v : fallback,
          fallback,
          min,
          max: 1440,
          step: 1,
          onCommit: async (n) => {
            const res = await rpc('/config', { method: 'POST', body: { [key]: n } });
            if (res.ok && res.config) {
              config[key] = res.config[key];
              clearConfigCache();
            } else {
              // 保存失败：提示并回滚显示值，别让界面留着没存上的数字
              showToast(L.failed + ': ' + errText(res), 'error');
              nf.set(Number.isFinite(Number(config[key])) ? Number(config[key]) : fallback);
            }
          },
        });
        return h('div', { class: 'flex items-center justify-between gap-2 px-2 py-1.5' },
          h('div', { class: 'min-w-0' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, labelText),
            ...(tip ? [h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, tip)] : [])),
          h('div', { class: 'flex shrink-0 items-center gap-1' },
            nf.el,
            h('span', { class: 'text-ui-xs text-foreground-subtle' }, L.idleReclaimUnit)));
      };
      panePerf.append(
        h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.perfDesc),
        h('div', { class: 'mt-3 divide-y divide-border rounded-xl border border-border' },
          perfToggleWrap,
          perfNumberRow(L.idleReclaimMinutesLabel, null, 'idleReclaimMinutes', 10, 1),
          perfNumberRow(L.idleReclaimStartupLabel, L.idleReclaimStartupHint, 'idleReclaimStartupMinutes', 5, 0),
          perfNumberRow(L.subagentFreshLabel, L.subagentFreshHint, 'subagentFreshMinutes', 60, 1)),
      );

      // “同步”：把 ZCode Pro 设置与模型设置手动备份到 WebDAV / 从 WebDAV 恢复
      // （交互参考 Tampermonkey：URL/登录/密码 + 手动触发，无自动同步）。仅 WebDAV
      // 一种后端且本就只在点击时传输，不设“类型/禁用”下拉。表单显式保存（旁有
      // “测试”用当前表单值验证连通）；同步内容开关即时保存；下载先弹云端版本
      // 列表（固定名 = 最新 + 带时间戳的历史），任选一个导入，导入会覆盖本机、
      // 先弹二次确认
      const savedSync = (config.sync && typeof config.sync === 'object') ? config.sync
        : { url: '', dir: 'zcode-pro', login: '', password: '', include: { zcodepro: true, model: true }, lastPushAt: null, lastPullAt: null };
      // 宽度分开拼：定宽控件（历史版本数字框）不能带 w-full——与 w-20 同用时
      // w-full 在样式表里靠后、会胜出，把整行撑爆
      const syncInputBase = 'h-8 rounded-lg border border-border bg-input px-2.5 text-ui-sm text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
      const syncInputCls = syncInputBase + ' w-full';
      const syncLabel = (text) => h('span', { class: 'w-20 shrink-0 text-ui-sm font-medium text-foreground' }, text);
      const syncFormRow = (labelText, node) => h('div', { class: 'flex items-center gap-3 px-2 py-1.5' },
        syncLabel(labelText), node);
      const syncUrlInput = h('input', { type: 'text', value: savedSync.url || '', placeholder: L.syncUrlPlaceholder, spellcheck: 'false', autocomplete: 'off', class: syncInputCls + ' min-w-0 flex-1' });
      // 上传目录：拼在 URL 之后的文件夹（默认 zcode-pro，避免直接写进网盘根目录），可多级
      const syncDirInput = h('input', { type: 'text', value: savedSync.dir || 'zcode-pro', placeholder: L.syncDirPlaceholder, spellcheck: 'false', autocomplete: 'off', class: syncInputCls + ' min-w-0 flex-1' });
      const syncLoginInput = h('input', { type: 'text', value: savedSync.login || '', spellcheck: 'false', autocomplete: 'off', class: syncInputCls + ' min-w-0 flex-1' });
      const syncPasswordInput = h('input', { type: 'password', value: savedSync.password || '', autocomplete: 'new-password', class: syncInputCls + ' min-w-0 flex-1' });
      // 历史版本保留个数：上传成功后自动删除云端更早的历史版本（固定名最新版不受
      // 影响）；0 = 不留历史版本。非法输入按默认 10 提交（服务端还会再校验）
      const syncHistoryInput = h('input', {
        type: 'number', min: '0', max: '100', step: '1',
        value: Number.isInteger(savedSync.historyLimit) ? savedSync.historyLimit : 10,
        title: L.syncHistoryLimitHint, class: syncInputBase + ' w-20 shrink-0 text-center',
      });
      const syncHistoryValue = () => {
        // 清空按默认 10 提交，不当成 0——0 会清掉云端全部历史版，误清空代价太大
        const s = syncHistoryInput.value.trim();
        if (!s) return 10;
        const n = Number(s);
        return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 10;
      };
      let syncFormOriginal = null;
      const syncSaveBtn = btnSmall(L.syncSave, () => { void saveSyncForm(); }, 'shrink-0', 'primary');
      const syncFormValues = () => ({
        url: syncUrlInput.value.trim(),
        dir: syncDirInput.value.trim(),
        login: syncLoginInput.value.trim(),
        password: syncPasswordInput.value,
        historyLimit: syncHistoryValue(),
      });
      const syncCheckDirty = () => {
        const c = syncFormValues();
        syncSaveBtn.disabled = c.url === syncFormOriginal.url && c.dir === syncFormOriginal.dir
          && c.login === syncFormOriginal.login && c.password === syncFormOriginal.password
          && c.historyLimit === syncFormOriginal.historyLimit;
      };
      syncFormOriginal = syncFormValues();
      syncSaveBtn.disabled = true;
      for (const el of [syncUrlInput, syncDirInput, syncLoginInput, syncPasswordInput, syncHistoryInput]) {
        el.addEventListener('input', syncCheckDirty);
      }
      const saveSyncForm = async () => {
        syncSaveBtn.disabled = true;
        const res = await rpc('/sync', { method: 'POST', body: { sync: syncFormValues() } });
        if (res.ok) {
          syncFormOriginal = {
            url: res.sync.url,
            dir: res.sync.dir,
            login: res.sync.login, password: res.sync.password,
            historyLimit: Number.isInteger(res.sync.historyLimit) ? res.sync.historyLimit : 10,
          };
          syncUrlInput.value = res.sync.url;
          syncDirInput.value = res.sync.dir;
          syncLoginInput.value = res.sync.login;
          syncPasswordInput.value = res.sync.password;
          syncHistoryInput.value = syncFormOriginal.historyLimit;
          showToast(L.syncSaved, 'success');
        } else {
          showToast(L.failed + ': ' + errText(res), 'error');
          syncCheckDirty();
        }
      };
      // “测试”：用表单当前值（先测再存）验证 WebDAV：连接与凭据 → 上传目录
      // （缺则自动建，等同上传时的行为）→ 文件列表；结果仿“代理”标签页的检测，
      // 一行显示各步耗时与云端备份文件数
      const syncTestState = h('p', { class: 'mt-2 text-ui-xs/relaxed text-foreground-subtle' });
      let syncTesting = false;
      const syncTestBtn = btnSmall(L.syncTest, () => { void runSyncTest(); }, 'shrink-0');
      const runSyncTest = async () => {
        if (syncTesting) return;
        // 没填 URL 不发请求（等超时才报“测试失败”的体验太差），立即提示
        if (!syncUrlInput.value.trim()) {
          syncTestState.className = 'mt-2 text-ui-xs/relaxed text-amber-500';
          syncTestState.textContent = L.syncTestEmpty;
          return;
        }
        syncTesting = true;
        syncTestBtn.disabled = true;
        syncTestBtn.textContent = L.syncTesting;
        syncTestState.textContent = '';
        syncTestState.className = 'mt-2 text-ui-xs/relaxed text-foreground-subtle';
        const res = await rpc('/sync/test', { method: 'POST', body: { sync: syncFormValues() } });
        syncTesting = false;
        syncTestBtn.disabled = false;
        syncTestBtn.textContent = L.syncTest;
        if (!res.ok) {
          syncTestState.className = 'mt-2 text-ui-xs/relaxed text-destructive';
          syncTestState.textContent = L.syncTestFailed + ': ' + errText(res);
          return;
        }
        const stepName = { connect: L.syncTestStepConnect, dir: L.syncTestStepDir, list: L.syncTestStepList };
        const parts = (res.targets || []).map((t) =>
          `${stepName[t.step] || t.step} ${t.ok ? '✓' + (t.ms != null ? ' ' + t.ms + 'ms' : '') : '✗ ' + (t.error || t.httpCode || '')}`.trim());
        const allOk = (res.targets || []).length > 0 && (res.targets || []).every((t) => t.ok);
        let host = syncUrlInput.value.trim();
        try { host = new URL(host).host; } catch { /* 非法输入保留原文 */ }
        syncTestState.className = 'mt-2 text-ui-xs/relaxed ' + (allOk ? 'text-foreground-subtle' : 'text-amber-500');
        syncTestState.textContent = `${host}${isCjkLocale() ? '：' : ': '}${parts.join(' · ')}`
          + (allOk && res.fileCount != null
            ? `${isCjkLocale() ? '（' : ' ('}${L.syncTestFilesFound.replace('{n}', res.fileCount)}${isCjkLocale() ? '）' : ')'}`
            : '');
      };
      // 坚果云推荐行：外链经宿主 openExternal 打开系统浏览器（无该能力时只出纯文字）
      const JIANGUO_HELP = 'https://help.jianguoyun.com/?p=2064';
      const syncRecLine = h('p', { class: 'mt-1 text-ui-xs/relaxed text-foreground-subtle' });
      if (typeof window.zcode?.openExternal === 'function') {
        syncRecLine.append(
          h('span', {
            class: 'cursor-pointer underline-offset-4 hover:underline',
            title: JIANGUO_HELP,
            onClick: () => openExternal(JIANGUO_HELP),
          }, L.syncRecLink),
          L.syncRecSuffix);
      } else {
        syncRecLine.textContent = L.syncRecLink + L.syncRecSuffix;
      }
      // 同步内容开关（即时保存，上传/下载都按这里的勾选执行）
      const persistSyncInclude = async (partial) => {
        const res = await rpc('/sync', { method: 'POST', body: { include: partial } });
        if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
        return res.ok;
      };
      const syncIncludeWrap = h('div');
      const renderSyncInclude = () => {
        const inc = savedSync.include || {};
        syncIncludeWrap.replaceChildren(
          settingRow(L.syncIncludeZcp, L.syncIncludeZcpDesc, inc.zcodepro !== false, async () => {
            const next = !(inc.zcodepro !== false);
            if (await persistSyncInclude({ zcodepro: next })) inc.zcodepro = next;
            renderSyncInclude();
          }),
          settingRow(L.syncIncludeModel, L.syncIncludeModelDesc, inc.model !== false, async () => {
            const next = !(inc.model !== false);
            if (await persistSyncInclude({ model: next })) inc.model = next;
            renderSyncInclude();
          }),
        );
      };
      renderSyncInclude();
      // 上次操作时间 + 上传/下载按钮；上传固定名与历史版本双写，下载弹云端版本列表
      const fmtSyncTime = (ts) => (ts ? new Date(ts).toLocaleString() : L.syncNever);
      const syncStatusLine = h('div', { class: 'text-ui-xs/relaxed text-foreground-subtle' });
      const renderSyncStatus = (s) => {
        syncStatusLine.textContent = `${L.syncLastPush} ${fmtSyncTime(s.lastPushAt)} · ${L.syncLastPull} ${fmtSyncTime(s.lastPullAt)}`;
      };
      renderSyncStatus(savedSync);
      const syncUploadBtn = btnSmall(L.syncUpload, () => { void runSyncPush(); }, 'shrink-0', 'primary');
      const syncDownloadBtn = btnSmall(L.syncDownload, () => { openSyncVersionPicker(); }, 'shrink-0');
      // “从云端下载”先弹版本列表（备份管理器的样子）：列出云端目录里的备份文件
      // （固定名 = 最新一版 + 带时间戳的历史），每行可导入到本机 / 从云端删除 /
      // 另存到本机磁盘；导入按文件名前缀决定覆盖哪一项，不受“同步内容”勾选影响
      const openSyncVersionPicker = () => {
        openDialog({
          title: L.syncPickTitle,
          description: L.syncPickDesc,
          width: 'max-w-2xl',
          dismissOnOutside: false,
          onMount: async ({ body: pickBody, content, close: closePicker }) => {
            // 标题栏 ✕（设置弹窗同款）；h2 也是拖拽把手，✕ 上要拦住 mousedown 冒泡
            const titleEl = content && content.firstElementChild;
            if (titleEl && titleEl.tagName === 'H2') {
              titleEl.classList.add('flex', 'w-full', 'items-center', 'justify-between');
              titleEl.replaceChildren(
                h('span', { class: 'flex min-w-0 items-center' }, L.syncPickTitle),
                h('button', {
                  type: 'button',
                  class: 'zcodepro-close',
                  title: L.close,
                  'aria-label': L.close,
                  onMousedown: (e) => { e.stopPropagation(); },
                  onClick: () => { closePicker(); },
                }, '✕'),
              );
            }
            const listWrap = h('div', { class: 'space-y-1' });
            pickBody.append(listWrap);
            const fmtSize = (n) => {
              if (!Number.isFinite(n) || n <= 0) return '';
              return n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
            };
            const setStatus = (el) => { listWrap.replaceChildren(el); };
            const setRowBusy = (btns, busy) => { for (const b of btns) b.disabled = busy; };
            const versionRow = (f) => {
              // 固定名（zcodepro.json / model.json）不含时间戳段，始终是最新一版；
              // 归属哪项同步内容由分组标题说明，行内不再重复
              const isLatest = !/-\d{4}-\d{2}-\d{2}T/.test(f.name);
              const importBtn = btnSmall(L.syncVerImport, () => { confirmImport(f, rowBtns, importBtn); }, 'shrink-0');
              const deleteBtn = btnSmall(L.syncVerDelete, () => { confirmDelete(f, rowBtns, isLatest); }, 'shrink-0');
              const saveBtn = btnSmall(L.syncVerSave, () => { void exportVersion(f, rowBtns, saveBtn); }, 'shrink-0');
              const rowBtns = [importBtn, deleteBtn, saveBtn];
              return h('div', { class: 'flex items-center gap-3 rounded-xl border border-border px-3 py-2' },
                h('div', { class: 'min-w-0 flex-1' },
                  h('div', { class: 'flex min-w-0 items-center gap-1.5' },
                    h('span', { class: 'truncate font-mono text-ui-xs text-foreground', title: f.name }, f.name),
                    ...(isLatest ? [h('span', { class: 'shrink-0 rounded border border-border px-1.5 text-ui-xs text-foreground-subtle' }, L.syncVerLatest)] : [])),
                  h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' },
                    [fmtSize(f.size), f.lastModified ? new Date(f.lastModified).toLocaleString() : ''].filter(Boolean).join(' · '))),
                h('div', { class: 'flex shrink-0 items-center gap-1.5' }, importBtn, deleteBtn, saveBtn));
            };
            const loadList = async () => {
              setStatus(h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.syncPickLoading));
              const res = await rpc('/sync/versions', { method: 'POST', body: {} });
              if (!res.ok) {
                setStatus(h('p', { class: 'text-ui-sm text-destructive' }, L.failed + ': ' + errText(res)));
                return;
              }
              const files = res.files || [];
              if (!files.length) {
                setStatus(h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.syncPickEmpty));
                return;
              }
              // 按同步内容分组排列：组标题下固定名（最新）放最上面，历史版本按
              // 时间新→旧往下——两组文件多了也不会按时间交错混排
              const parts = [];
              for (const [prefix, label] of [['zcodepro', L.syncIncludeZcp], ['model', L.syncIncludeModel]]) {
                const group = files.filter((f) => f.name === `${prefix}.json` || f.name.startsWith(`${prefix}-`));
                if (!group.length) continue;
                const latest = group.find((f) => f.name === `${prefix}.json`);
                const history = group.filter((f) => f !== latest)
                  .sort((a, b) => ((b.lastModified || 0) - (a.lastModified || 0)) || b.name.localeCompare(a.name));
                parts.push(h('div', { class: 'px-1 pt-2 text-ui-xs font-medium text-foreground-subtle' },
                  `${label}${isCjkLocale() ? '（' : ' ('}${group.length}${isCjkLocale() ? '）' : ')'}`));
                for (const f of [latest, ...history]) {
                  if (f) parts.push(versionRow(f));
                }
              }
              listWrap.replaceChildren(...parts);
            };
            // 导入沿用原有的覆盖确认文案，并注明选中的是哪个文件
            const confirmImport = (f, rowBtns, importBtn) => {
              openDialog({
                title: L.syncConfirmTitle,
                width: 'sm:max-w-md',
                onMount: ({ body: confirmBody, close: closeConfirm }) => {
                  confirmBody.append(
                    h('p', { class: 'mb-2 truncate font-mono text-ui-xs text-foreground-subtle', title: f.name }, f.name),
                    h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.syncConfirmDesc),
                    dialogFooter(
                      btnSecondary(L.cancel, () => closeConfirm()),
                      btnPrimary(L.syncConfirmGo, () => { closeConfirm(); void importVersion(f, rowBtns, importBtn); }, 'min-w-24'),
                    ),
                  );
                },
              });
            };
            const importVersion = async (f, rowBtns, importBtn) => {
              setRowBusy(rowBtns, true);
              importBtn.textContent = L.syncVerImporting;
              const res = await rpc('/sync/version/apply', { method: 'POST', body: { file: f.name } });
              setRowBusy(rowBtns, false);
              importBtn.textContent = L.syncVerImport;
              if (!res.ok) {
                showToast(L.failed + ': ' + errText(res), 'error');
                return;
              }
              closePicker();
              renderSyncStatus(res.sync || {});
              // 该版本已落到本机：刷新弹窗内开关显示，并让常驻功能立即按新配置生效
              clearConfigCache();
              window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
              Object.assign(config, await getConfig(true));
              refreshRows();
              renderToolbarSwitch();
              const names = (res.applied || [])
                .map((k) => (k === 'model' ? L.syncIncludeModel : L.syncIncludeZcp))
                .join(isCjkLocale() ? '、' : ', ');
              showToast(names
                ? `${L.syncDownloaded}${isCjkLocale() ? '（' : ' ('}${names}${isCjkLocale() ? '）' : ')'}`
                : L.syncDownloaded, 'success');
            };
            const confirmDelete = (f, rowBtns, isLatest) => {
              openDialog({
                title: L.syncVerDeleteTitle,
                width: 'sm:max-w-md',
                onMount: ({ body: confirmBody, close: closeConfirm }) => {
                  confirmBody.append(
                    h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' },
                      L.syncVerDeleteDesc,
                      h('span', { class: 'font-mono' }, f.name)),
                    // 删“最新”文件会让旧版 zcode-pro 失去下载入口，多提醒一句
                    ...(isLatest ? [h('p', { class: 'mt-2 text-ui-xs/relaxed text-amber-500' }, L.syncVerDeleteLatestNote)] : []),
                    dialogFooter(
                      btnSecondary(L.cancel, () => closeConfirm()),
                      btnPrimary(L.syncVerDelete, () => { closeConfirm(); void deleteVersion(f, rowBtns); }, 'min-w-24'),
                    ),
                  );
                },
              });
            };
            const deleteVersion = async (f, rowBtns) => {
              setRowBusy(rowBtns, true);
              const res = await rpc('/sync/version/delete', { method: 'POST', body: { file: f.name } });
              setRowBusy(rowBtns, false);
              if (!res.ok) {
                showToast(L.failed + ': ' + errText(res), 'error');
                return;
              }
              showToast(L.syncVerDeleted, 'success');
              void loadList();
            };
            const exportVersion = async (f, rowBtns, saveBtn) => {
              setRowBusy(rowBtns, true);
              saveBtn.textContent = L.syncVerSaving;
              // 宿主会弹系统目录选择器选保存位置；用户取消时不作提示
              const res = await rpc('/sync/version/export', { method: 'POST', body: { file: f.name } });
              setRowBusy(rowBtns, false);
              saveBtn.textContent = L.syncVerSave;
              if (!res.ok) {
                if (res.code !== 'export-cancelled') showToast(L.failed + ': ' + errText(res), 'error');
                return;
              }
              showToast(`${L.syncVerSaved} ${res.path}`, 'success');
            };
            void loadList();
          },
        });
      };
      // 上传：云端固定名（最新）与时间戳历史版本由服务端一并写入云端；下载期间按钮也
      // 禁用（列表在变，选了也会过期）
      const runSyncPush = async () => {
        syncUploadBtn.disabled = true;
        syncDownloadBtn.disabled = true;
        const idleText = syncUploadBtn.textContent;
        syncUploadBtn.textContent = L.syncUploading;
        const res = await rpc('/sync/run', { method: 'POST', body: { direction: 'push' } });
        syncUploadBtn.disabled = false;
        syncDownloadBtn.disabled = false;
        syncUploadBtn.textContent = idleText;
        if (!res.ok) {
          showToast(L.failed + ': ' + errText(res), 'error');
          return;
        }
        renderSyncStatus(res.sync || {});
        showToast(res.pruned ? L.syncUploaded + (isCjkLocale() ? '；' : '; ') + L.syncPruned.replace('{n}', res.pruned) : L.syncUploaded, 'success');
      };
      paneSync.append(
        h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.syncDesc),
        h('div', { class: 'mt-3 rounded-xl border border-border p-1' },
          syncFormRow('URL', syncUrlInput),
          // 登录与密码一行、上传目录与历史版本一行：短字段成对排，少占纵向空间
          h('div', { class: 'flex items-center gap-3 px-2 py-1.5' },
            syncLabel(L.syncLogin), syncLoginInput,
            syncLabel(L.syncPassword), syncPasswordInput),
          h('div', { class: 'flex items-center gap-3 px-2 py-1.5' },
            syncLabel(L.syncDir), syncDirInput,
            syncLabel(L.syncHistoryLimit), syncHistoryInput,
            h('span', { class: 'shrink-0 text-ui-xs text-foreground-subtle' }, L.syncHistoryLimitUnit)),
          h('div', { class: 'flex items-center justify-between gap-2 px-2 py-1.5' },
            h('div', { class: 'min-w-0' },
              h('p', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, L.syncFormHint),
              syncRecLine),
            h('div', { class: 'flex shrink-0 items-center gap-1.5' }, syncSaveBtn, syncTestBtn))),
        syncTestState,
        h('div', { class: 'mt-2 divide-y divide-border rounded-xl border border-border' }, syncIncludeWrap),
        h('div', { class: 'mt-2 flex items-center justify-between gap-2 rounded-xl border border-border p-2' },
          h('div', { class: 'min-w-0' }, syncStatusLine),
          h('div', { class: 'flex shrink-0 items-center gap-1.5' }, syncUploadBtn, syncDownloadBtn)),
        h('p', { class: 'mt-2 text-ui-xs/relaxed text-foreground-subtle' }, L.syncHint),
      );

      // “调试”：重载按钮。普通重载 = 构建 → 重新注册注入脚本 + 热替换助手服务 →
      // 各 ZCode 窗口整页刷新加载新脚本；转发器留在原进程继续跑，正在传输的模型
      // 请求不中断。完全重载 = 构建 → 换新启动器进程（连转发器一起换）→ 窗口检测
      // 到换代自动整页刷新重新注入；正在传输的模型请求会被掐断。两者都不重启
      // ZCode，已打开的会话不受影响。标签页本身只在开发模式生效时显示（环境变量
      // ZCODEPRO_DEV=1 或配置文件 devMode），不放开关——关掉开关标签页就消失，
      // 再也点不回来，没意义
      const devReloadNote = h('div', { class: 'mt-2 text-ui-xs/relaxed text-amber-500' });
      const setDevButtons = (busy) => {
        devReloadBtn.disabled = busy;
        devReloadFullBtn.disabled = busy;
        devReloadBtn.textContent = busy ? L.devReloading : L.devReload;
        devReloadFullBtn.textContent = busy ? L.devReloadFulling : L.devReloadFull;
      };
      const runDevReload = async (mode) => {
        setDevButtons(true);
        devReloadNote.textContent = '';
        const r = await rpc('/dev/reload', { method: 'POST', body: { mode } }).catch(() => null);
        if (mode === 'full') {
          // 旧进程应答后即退出，fetch 可能中断，成败都进入下面的兜底刷新
          // 兜底：正常情况下新启动器注入时本页会自动刷新；2 秒没动静（交接失败）
          // 就自己刷新，宁可多刷一次也不能停在旧代码 + 失效 token 上
          setTimeout(() => { try { location.reload(); } catch { /* ignore */ } }, 2000);
          return;
        }
        if (!r || !r.ok) {
          setDevButtons(false);
          devReloadNote.textContent = L.failed + ': ' + errText(r || {});
          return;
        }
        const stale = r.stale || {};
        if (stale.launcher || stale.forwarder) {
          // 有普通重载换不到的代码：这轮不自动刷新页面（刷新提示就没了），
          // 说清改了什么、该点哪个，等用户自己点完全重载
          setDevButtons(false);
          devReloadNote.textContent = [
            stale.launcher ? L.devReloadStaleLauncher : '',
            stale.forwarder ? L.devReloadStaleForwarder : '',
            r.built ? L.devReloadStalePages : '',
          ].filter(Boolean).join(' ');
          return;
        }
        // 正常情况启动器随后就整页刷新本页；3 秒没动静（回调缺失等）自己刷
        setTimeout(() => { try { location.reload(); } catch { /* ignore */ } }, 3000);
      };
      const devReloadBtn = btnSmall(L.devReload, () => { void runDevReload('keep'); }, 'shrink-0', 'primary');
      const devReloadFullBtn = btnSmall(L.devReloadFull, () => { void runDevReload('full'); }, 'shrink-0');
      // 开发者工具开关：官方侧栏面板（Token 调试/网络状态）由官方自己读 localStorage 的
      // zcode:developer-tools:enabled / zcode:token-debug:enabled（每秒轮询，值为
      // 0/false/off/no 算关）。默认关闭，打开与否完全由用户决定
      const DT_KEYS = ['zcode:developer-tools:enabled', 'zcode:token-debug:enabled'];
      const dtRead = (v) => v !== null && !['0', 'false', 'off', 'no'].includes(v.trim().toLowerCase());
      const dtOn = () => DT_KEYS.some((k) => dtRead(localStorage.getItem(k)));
      const dtSet = (on) => {
        for (const k of DT_KEYS) {
          if (on) localStorage.setItem(k, 'true');
          else localStorage.removeItem(k);
        }
      };
      const dtSwitchBtn = (checked) => h('button', {
        type: 'button', role: 'switch', 'aria-checked': String(checked),
        class: 'relative inline-flex shrink-0 cursor-pointer items-center',
      }, h('span', { class: 'zcodepro-switch', 'data-zcodepro-switch': '', 'data-state': checked ? 'on' : 'off' },
        h('span', { class: 'zcodepro-switch-knob' })));
      const devToolsRow = () => {
        const sw = dtSwitchBtn(dtOn());
        return h('div', {
          class: 'flex cursor-pointer items-center justify-between gap-2 px-2 py-1.5',
          onClick: () => {
            dtSet(!dtOn());
            const n = dtOn();
            sw.setAttribute('aria-checked', String(n));
            sw.firstElementChild.setAttribute('data-state', n ? 'on' : 'off');
          },
        },
          h('div', { class: 'min-w-0' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.devToolsSwitch),
            h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.devToolsSwitchDesc)),
          sw);
      };
      // “显示模拟失败按钮”开关：读的是自动继续配置（showSimFailButton），写回 /auto-continue。
      // 输入框旁那个按钮由一个每秒轮询的扫描维护，配置一变下一轮就会显示/移除
      const simFailToggleRow = () => {
        let on = true;
        // 开关结构必须和 devToolsRow 一致：外层 span 带 knob 子元素，否则只剩一个空色块
        const sw = h('span', { class: 'zcodepro-switch', 'data-zcodepro-switch': '', 'data-state': 'on' },
          h('span', { class: 'zcodepro-switch-knob' }));
        const setState = (v) => {
          on = v;
          sw.setAttribute('data-state', v ? 'on' : 'off');
          wrap.setAttribute('aria-checked', String(v));
        };
        const toggle = () => {
          setState(!on);
          void (async () => {
            const cur = await rpc('/auto-continue').catch(() => null);
            const base = cur && cur.ok && cur.config ? cur.config : {};
            const r = await rpc('/auto-continue', { method: 'POST', body: { config: { ...base, showSimFailButton: on } } }).catch(() => null);
            if (!r || !r.ok) showToast(L.failed + ': ' + errText(r || {}), 'error');
            else window.dispatchEvent(new CustomEvent('zcodepro:config-changed')); // 自动继续重新读配置
          })();
        };
        const wrap = h('button', {
          type: 'button', role: 'switch', 'aria-checked': 'true',
          class: 'relative inline-flex shrink-0 cursor-pointer items-center',
          onClick: toggle,
        }, sw);
        // 读当前值（失败就按默认开显示）
        void (async () => {
          const r = await rpc('/auto-continue').catch(() => null);
          if (r && r.ok && r.config && r.config.showSimFailButton === false) setState(false);
        })();
        return h('div', { class: 'flex items-center justify-between gap-2 px-2 py-1.5' },
          h('div', { class: 'min-w-0' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.devSimFailToggle),
            h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.devSimFailToggleDesc)),
          wrap);
      };
      paneDebug.append(
        h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.devModeDesc),
        h('div', { class: 'mt-3 divide-y divide-border rounded-xl border border-border' },
          devToolsRow(),
          // 输入框旁边那个“模拟失败”按钮显不显示。调试用：点一下让下一次模型请求返回错误，
          // 走真实的回合失败来验证自动继续
          simFailToggleRow(),
          // 重载两行放在最后：普通重载在前（默认），完全重载在后
          h('div', { class: 'flex items-center justify-between gap-2 px-2 py-1.5' },
            h('div', { class: 'min-w-0' },
              h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.devReload),
              h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.devReloadDesc)),
            devReloadBtn),
          h('div', { class: 'flex items-center justify-between gap-2 px-2 py-1.5' },
            h('div', { class: 'min-w-0' },
              h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.devReloadFull),
              h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.devReloadFullDesc)),
            devReloadFullBtn)),
        devReloadNote,
      );

      // “视觉代理”：编辑 ~/.zcode/zcode-vision.json（zcode-vision 插件与 /vision-* 命令共用同一文件）。
      // 代理列表顺序即执行链；结构性改动（开关/模式/排序/删增）即时保存，文本输入防抖保存。
      // 注意：保存时链按全部代理重建——若用 /vision-chain 配过子集链，会被这里覆盖（两套入口语义如此，面板以列表为准）。
      // 默认单级链与 zcode-vision 插件 DEFAULT_CONFIG 保持一致：session（跟随会话供应商、
      // 模型留空=会话当前模型）。需要兜底级可手动加 GLM 订阅直连。
      // 赠送额度级 trust-build 暂不进默认：ZCode 网关不放行无人值守调用（ADR-0002）。
      // 默认识别提示词跟着 ZCode 的界面语言走（官方支持 zh-CN / en-US / ja-JP / ko-KR / ru-RU），
      // 与 zcode-vision 插件的 DEFAULT_PROMPT 保持一致
      const VISION_DEFAULT_PROMPTS = {
        'zh-CN': '请详细描述这张图片的全部内容。若是界面或图表截图，请先把所有错误、警告、异常状态逐字引用出来（含完整原文），再描述整体布局、文字与关键数据。',
        'en-US': 'Describe the entire content of this image in detail. If it is a UI or chart screenshot, first quote every error, warning, and abnormal state verbatim (including the full text), then describe the overall layout, text, and key data.',
        'ja-JP': 'この画像の内容を詳しく説明してください。UI やグラフのスクリーンショットの場合は、まずエラー、警告、異常状態をすべて原文のまま（全文を含めて）引用し、そのうえで全体のレイアウト、文字、主要なデータを説明してください。',
        'ko-KR': '이 이미지의 전체 내용을 자세히 설명해 주세요. UI나 차트 스크린샷이라면 먼저 모든 오류, 경고, 비정상 상태를 원문 그대로(전체 문구 포함) 인용한 다음, 전체 레이아웃과 텍스트, 핵심 데이터를 설명해 주세요.',
        'ru-RU': 'Подробно опишите всё содержимое этого изображения. Если это скриншот интерфейса или графика, сначала дословно процитируйте все ошибки, предупреждения и аномальные состояния (включая полный текст), а затем опишите общую компоновку, текст и ключевые данные.',
      };
      const VISION_DEFAULT_PROMPT = VISION_DEFAULT_PROMPTS[uiLocale()] || VISION_DEFAULT_PROMPTS['en-US'];
      const VISION_DEFAULT_CFG = {
        enabled: true,
        chainMode: 'fallback',
        chain: ['session'],
        proxies: [
          { name: 'session', useProvider: 'session', model: '', prompt: VISION_DEFAULT_PROMPT },
        ],
        pollMs: 3000,
        apiTimeoutMs: 120000, // 视觉上游冷启动可能近 2 分钟，与插件 DEFAULT_CONFIG 一致
        compressThresholdKB: 1024,
        skipAfterFailures: 2,
        skipMinutes: 30,
        // forceIntercept 不写：缺省 = 自动（跟随宿主「模型设置」图片开关，zcode-vision ≥1.7.9）
      };
      let visionCfg = visionRes.ok && visionRes.config && typeof visionRes.config === 'object'
        ? structuredClone(visionRes.config)
        : null;
      // 自动初始化只试一次（每次打开弹窗）：写盘失败回退手动“添加代理”卡
      let visionAutoInitTried = false;
      let visionSaveTimer = null;
      const persistVision = async () => {
        visionCfg.chain = visionCfg.proxies.map((p) => (p.name || '').trim()).filter(Boolean);
        const res = await rpc('/vision', { method: 'POST', body: { config: visionCfg } });
        if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
        return res.ok;
      };
      const saveVisionSoon = () => {
        clearTimeout(visionSaveTimer);
        visionSaveTimer = setTimeout(() => { void persistVision(); }, 500);
      };
      const visionTestPre = h('pre', {
        class: 'mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-2 text-ui-xs text-foreground-subtle',
        style: 'display:none',
      });
      const visionInputCls = 'h-8 w-full rounded-lg border border-border bg-input px-2.5 text-ui-sm text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
      // 未装插件时的一键安装卡（与 Headroom 面板同款交互）：helper 单插件安装，
      // 装完 onInstalled 原地恢复面板。rtk/vision 面板共用。
      const pluginInstallCard = (pluginName, onInstalled) => {
        const installBtn = btnSmall(L.headroomInstall, () => { void runInstall(); }, 'shrink-0');
        const installState = h('div', { class: 'mt-0.5 zcodepro-wrap-text text-ui-xs/relaxed text-foreground-subtle' });
        const runInstall = async () => {
          installBtn.disabled = true;
          installBtn.textContent = L.headroomInstalling;
          installState.textContent = '';
          const res = await rpc('/plugins/update', { method: 'POST', body: { name: pluginName } });
          if (!res.ok) {
            installBtn.disabled = false;
            installBtn.textContent = L.headroomInstall;
            showToast(L.pluginsUpdateFailed + ': ' + errText(res), 'error');
            return;
          }
          if (onInstalled) await onInstalled();
          showToast(L.pluginInstallDone.replaceAll('{name}', pluginName), 'success');
        };
        joinInstallIfRunning(pluginName, runInstall);
        return h('div', { class: 'mt-3 flex items-center justify-between gap-2 rounded-xl border border-border p-2' },
          h('div', { class: 'min-w-0' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.pluginInstallCardTitle.replaceAll('{name}', pluginName)),
            h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.pluginInstallCardDesc),
            installState),
          installBtn);
      };

      const renderVision = () => {
        if (!visionRes.ok) {
          paneVision.replaceChildren(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.visionDesc),
            h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.visionLoadFailed + ': ' + errText(visionRes)),
          );
          return;
        }
        // 插件未装优先显示安装卡——判断只看钩子（visionRes.hook），与配置文件是否存在无关：
        // 配置是钩子消费的，没钩子就没功能；老用户卸载插件后 ~/.zcode/zcode-vision.json 仍在，
        // 若按配置存在与否分流会误入完整配置界面而毫无“未安装”提示
        if (!visionRes.hook) {
          paneVision.replaceChildren(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.visionDesc),
            pluginInstallCard('zcode-vision', async () => {
              const meta = await rpc('/vision');
              if (meta.ok) Object.assign(visionRes, meta);
              renderVision();
            }),
          );
          return;
        }
        if (!visionCfg) {
          // 插件已装但配置文件未建（刚装完第一次打开的面板状态）：自动写入默认链，
          // 不再要求手动点一次“添加代理”；先照常渲染手动卡兜底，写盘成功后整面重绘
          if (!visionAutoInitTried && visionRes.hook) {
            visionAutoInitTried = true;
            void (async () => {
              const res = await rpc('/vision', { method: 'POST', body: { config: VISION_DEFAULT_CFG } });
              if (res.ok) visionCfg = structuredClone(res.config);
              renderVision();
            })();
          }
          const initBtn = btnSmall(L.visionAddProxy, async () => {
            const res = await rpc('/vision', { method: 'POST', body: { config: VISION_DEFAULT_CFG } });
            if (res.ok) { visionCfg = structuredClone(res.config); renderVision(); }
            else showToast(L.failed + ': ' + errText(res), 'error');
          });
          paneVision.replaceChildren(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.visionDesc),
            ...(visionRes.ok ? [] : [h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.visionLoadFailed + ': ' + errText(visionRes))]),
            // 信息卡（仅版本行；配置未建，启用开关随配置出现）
            h('div', { class: 'mt-3 rounded-xl border border-border p-2' },
              h('div', { class: 'flex flex-wrap items-center gap-2' },
                h('span', { class: 'shrink-0 whitespace-nowrap text-ui-xs/relaxed text-foreground-subtle' }, `${L.pluginLabel} ${visionRes.pluginVersion || '—'}`))),
            h('div', { class: 'mt-3 flex justify-end' }, initBtn),
          );
          return;
        }
        const field = (labelText, node) => h('label', { class: 'block min-w-0' },
          h('span', { class: 'mb-1 block text-ui-xs font-medium text-foreground-subtle' }, labelText), node);
        const smallBtn = (text, onClick, extra = '') => btnSmall(text, onClick, extra);
        const modeBtn = (id, label, desc) => h('button', {
          type: 'button',
          class: 'zcodepro-tab',
          'data-state': visionCfg.chainMode === id ? 'active' : 'inactive',
          title: desc,
          onClick: () => { visionCfg.chainMode = id; void persistVision(); renderVision(); },
        }, label);
        const textIn = (value, onInput, { type = 'text', placeholder = '' } = {}) => {
          const n = h('input', { type, value: value || '', placeholder, class: visionInputCls });
          n.addEventListener('input', () => onInput(n.value));
          return n;
        };
        const numIn = (value, { min, dflt, title, label, commit }) => {
          const n = h('input', { type: 'number', min: String(min), step: '1', title,
            class: 'h-7 w-16 rounded-lg border border-border bg-input px-2 text-right text-ui-xs tabular-nums text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40' });
          n.value = String(Number.isFinite(value) ? value : dflt);
          n.addEventListener('change', () => {
            const v = Math.max(min, Math.round(Number(n.value) || 0));
            n.value = String(v);
            commit(v);
            void persistVision();
          });
          return h('label', { class: 'flex shrink-0 items-center gap-1.5', title },
            h('span', { class: 'text-ui-xs font-medium text-foreground-subtle' }, label), n);
        };
        // 接口地址 / API Key 是否显示走 provider-fields 的共用规则
        //（isManualConn：不跟随或供应商已删才显示，连接其余由跟随对象负责）
        const cards = visionCfg.proxies.map((p, i) => {
          // 不跟随（或供应商已删）才显示的手动连接行：接口地址 + API Key + 协议
          // 三栏一行（与智能起名同款）；协议跟随供应商解析，平时不显示
          const manualConnCard = isManualConn(p.useProvider, titleGenProviders)
            ? [h('div', { class: 'mt-2 grid grid-cols-1 gap-2 rounded-xl border border-border p-2 sm:grid-cols-3' },
              field(L.visionBaseUrl, textIn(p.baseUrl, (v) => { p.baseUrl = v; saveVisionSoon(); })),
              field(L.visionApiKey, textIn(p.apiKey, (v) => { p.apiKey = v; saveVisionSoon(); }, { type: 'password' })),
              field(L.titleGenFormat, (() => {
                const sel = h('select', { class: 'h-8 w-full rounded-lg border border-border bg-input px-2 text-ui-sm text-foreground outline-none' },
                  h('option', { value: 'anthropic' }, 'anthropic'),
                  h('option', { value: 'openai' }, 'openai'));
                sel.value = p.format === 'openai' ? 'openai' : 'anthropic';
                sel.addEventListener('change', () => { p.format = sel.value; void persistVision(); });
                return sel;
              })()))]
            : [];
          return h('div', { class: 'mt-2 rounded-xl border border-border p-2' }, [
          h('div', { class: 'flex flex-wrap items-center gap-2' },
            h('span', { class: 'shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-ui-xs tabular-nums text-foreground-subtle' }, String(i + 1)),
            // 名称输入框用 flex-1 占剩余宽度，与序号同行；textIn 的 w-full 会把序号挤成单独一行
            (() => {
              const n = h('input', { type: 'text', value: p.name || '', placeholder: L.visionName, class: visionInputCls + ' min-w-0 flex-1' });
              n.addEventListener('input', () => { p.name = n.value; saveVisionSoon(); });
              return n;
            })(),
            smallBtn(L.visionMoveUp, () => {
              if (i <= 0) return;
              visionCfg.proxies.splice(i - 1, 0, visionCfg.proxies.splice(i, 1)[0]);
              void persistVision(); renderVision();
            }, i === 0 ? 'pointer-events-none opacity-40' : ''),
            smallBtn(L.visionMoveDown, () => {
              if (i >= visionCfg.proxies.length - 1) return;
              visionCfg.proxies.splice(i + 1, 0, visionCfg.proxies.splice(i, 1)[0]);
              void persistVision(); renderVision();
            }, i === visionCfg.proxies.length - 1 ? 'pointer-events-none opacity-40' : ''),
            smallBtn(L.visionRemove, () => { visionCfg.proxies.splice(i, 1); void persistVision(); renderVision(); }),
          ),
          (() => {
            // 供应商 + 模型 + 思考级别走统一封装（与翻译页、自动重命名同一实现）
            const pmt = providerModelThinkingFields({
              providers: titleGenProviders,
              L,
              provider: p.useProvider || '',
              model: p.model || '',
              thinking: p.thinking || 'off',
              sessionInfo: translateSessionRes.ok ? translateSessionRes.session : null,
              withManual: true,
              labels: { provider: L.visionUseProvider, model: L.visionModel, thinking: L.translateThinking },
              onChange: (patch) => {
                p.useProvider = patch.provider;
                p.model = patch.model;
                p.thinking = patch.thinking;
                saveVisionSoon();
              },
              requestRender: () => renderVision(),
            });
            // 三件套一行显示（与自动重命名页一致）：窄屏单列、sm 以上三列
            return h('div', { class: 'mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3' }, ...pmt.fields);
          })(),
          ...manualConnCard,
          (() => {
            const n = h('textarea', { class: 'zcodepro-textarea zcodepro-textarea-sm', rows: '3', placeholder: L.visionPrompt });
            n.value = p.prompt || '';
            n.addEventListener('input', () => { p.prompt = n.value; saveVisionSoon(); });
            // 上间距：与上方三件套/手动连接卡之间留出空隙（原来紧贴）。
            // 加在外层 label 上而不是 textarea，保证标签文字也跟着下移
            const f = field(L.visionPrompt, n);
            f.classList.add('mt-2');
            return f;
          })(),
          ]);
        });
        let testBtn;
        testBtn = smallBtn(L.visionTest, async () => {
          testBtn.disabled = true;
          testBtn.textContent = L.visionTesting;
          visionTestPre.style.display = '';
          visionTestPre.textContent = L.visionTesting;
          const res = await rpc('/vision/test', { method: 'POST', body: {} });
          testBtn.disabled = false;
          testBtn.textContent = L.visionTest;
          visionTestPre.textContent = res.output || errText(res) || '';
        });
        paneVision.replaceChildren(
          h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.visionDesc),
          // 信息卡：插件版本 + 启用图片识别开关（与 rtk/headroom 面板同款式）
          h('div', { class: 'mt-3 rounded-xl border border-border p-2' },
            h('div', { class: 'flex flex-wrap items-center gap-2' },
              h('span', { class: 'shrink-0 whitespace-nowrap text-ui-xs/relaxed text-foreground-subtle' }, `${L.pluginLabel} ${visionRes.pluginVersion || '—'}`),
              h('div', { class: 'ml-auto' },
                settingRow(L.visionEnabled, '', visionCfg.enabled !== false, async () => {
                  visionCfg.enabled = !(visionCfg.enabled !== false);
                  await persistVision();
                  renderVision();
                })))),
          // 链模式 / 主模型策略 / 识图卡片 三项均分一行、各格内容左对齐（启用开关已上移信息卡）
          h('div', { class: 'mt-3 grid grid-cols-1 items-center gap-1.5 rounded-xl border border-border p-2 sm:grid-cols-3' },
            h('div', { class: 'flex flex-wrap items-center gap-2' },
              h('span', { class: 'shrink-0 text-ui-sm font-medium text-foreground' }, L.visionMode),
              modeBtn('fallback', L.visionModeFallback, L.visionModeFallbackDesc),
              modeBtn('pipeline', L.visionModePipeline, L.visionModePipelineDesc),
            ),
            (() => {
              // 三态：不能识图就使用插件（null，POST 侧删键恢复插件缺省联动）/ 始终使用插件 / 不使用插件
              const sel = h('select', { class: 'h-8 rounded-lg border border-border bg-input px-2 text-ui-sm text-foreground outline-none', title: L.visionForceInterceptHint },
                h('option', { value: 'auto' }, L.visionForceInterceptAuto),
                h('option', { value: 'true' }, L.visionForceInterceptTrue),
                h('option', { value: 'false' }, L.visionForceInterceptFalse));
              sel.value = visionCfg.forceIntercept === true ? 'true' : visionCfg.forceIntercept === false ? 'false' : 'auto';
              sel.addEventListener('change', () => {
                visionCfg.forceIntercept = sel.value === 'true' ? true : sel.value === 'false' ? false : null;
                void persistVision();
              });
              return h('label', { class: 'flex items-center gap-1.5', title: L.visionForceInterceptHint },
                h('span', { class: 'text-ui-sm font-medium text-foreground' }, L.visionForceIntercept), sel);
            })(),
            h('div', { class: 'flex items-center' },
              settingRow(L.visionCardUi, '', visionCfg.cardUi !== false, async () => {
                visionCfg.cardUi = !(visionCfg.cardUi !== false);
                await persistVision();
                renderVision();
              }),
            ),
          ),
          // 压缩阈值 / 连续失败次数 / 跳过分钟数 三个数字一行（p-2 与上方信息卡对齐）
          h('div', { class: 'mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-border p-2' },
            (() => {
              const n = h('input', { type: 'number', min: '0', step: '128', title: L.visionCompressKBHint,
                class: 'h-7 w-16 rounded-lg border border-border bg-input px-2 text-right text-ui-xs tabular-nums text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40' });
              n.value = String(Number.isFinite(visionCfg.compressThresholdKB) ? visionCfg.compressThresholdKB : 1024);
              n.addEventListener('change', () => {
                visionCfg.compressThresholdKB = Math.max(0, Math.round(Number(n.value) || 0));
                n.value = String(visionCfg.compressThresholdKB);
                void persistVision();
              });
              return h('label', { class: 'flex shrink-0 items-center gap-1.5', title: L.visionCompressKBHint },
                h('span', { class: 'text-ui-xs font-medium text-foreground-subtle' }, L.visionCompressKB), n);
            })(),
            numIn(visionCfg.skipAfterFailures, { min: 0, dflt: 2, title: L.visionSkipAfterFailuresHint, label: L.visionSkipAfterFailures, commit: (v) => { visionCfg.skipAfterFailures = v; } }),
            numIn(visionCfg.skipMinutes, { min: 1, dflt: 30, title: L.visionSkipMinutesHint, label: L.visionSkipMinutes, commit: (v) => { visionCfg.skipMinutes = v; } }),
          ),
          ...cards,
          h('div', { class: 'mt-2 flex items-center justify-between' },
            h('div', { class: 'flex items-center gap-1.5' },
              smallBtn('+ ' + L.visionAddProxy, () => {
                // 名称留空时 helper 校验会拒绝保存；等用户输入名称后防抖保存
                visionCfg.proxies.push({ name: '', baseUrl: 'https://open.bigmodel.cn/api/anthropic', model: 'glm-5.3-flash', apiKey: '', format: 'anthropic', prompt: VISION_DEFAULT_PROMPT });
                renderVision();
              }),
              smallBtn(L.visionResetChain, () => {
                if (!window.confirm(L.visionResetChainConfirm)) return;
                visionCfg.chainMode = VISION_DEFAULT_CFG.chainMode;
                visionCfg.proxies = structuredClone(VISION_DEFAULT_CFG.proxies);
                void persistVision();
                renderVision();
              })),
            h('div', { class: 'flex min-w-0 items-center justify-end gap-2' },
              h('span', { class: 'min-w-0 text-right text-ui-xs/relaxed text-foreground-subtle' }, L.testNoSessionHint),
              testBtn)),
          visionTestPre,
        );
      };

      // “翻译”标签页：触发方式、目标语言、面板尺寸、历史与机翻密钥。
      // 通道与提示词的快捷切换在翻译面板上完成（写的是同一个配置文件），
      // 这里放整块设置；嵌套键（panel/history 等）提交完整对象，防止合并写
      // 顶层替换时丢掉同组的其余键
      const TR_INPUT_CLS = 'h-7 w-full rounded-lg border border-border bg-input px-2 text-ui-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
      const TR_MT_FIELDS = {
        youdao: [['appKey', 'App Key'], ['key', 'Secret']],
        baidu: [['appId', 'App ID'], ['secret', 'Secret']],
        caiyun: [['token', 'Token']],
        deepl: [['authKey', 'Auth Key']],
        deeplx: [['apiUrl', 'API URL'], ['token', 'Token']],
        niu: [['apiKey', 'API Key']],
        tencent: [['secretId', 'Secret ID'], ['secretKey', 'Secret Key']],
        aliyun: [['accessKeyId', 'Access Key ID'], ['accessKeySecret', 'Access Key Secret']],
        volc: [['accessKeyId', 'Access Key ID'], ['secretAccessKey', 'Secret Access Key']],
      };
      const TR_MT_IDS = Object.keys(TR_MT_FIELDS);
      // 各家获取密钥的官方入口：来源是沙拉查词（crimx/ext-saladict）各机翻
      // 组件 auth.ts 的 url 字段；两处例外——腾讯的是带返利参数的推广短链，
      // 换成机器翻译控制台直达；有道的旧网关地址会跳到新版控制台，直接用域名根
      const TR_MT_URLS = {
        youdao: 'https://ai.youdao.com/',
        baidu: 'https://api.fanyi.baidu.com/api/trans/product/prodinfo',
        caiyun: 'https://fanyi.caiyunapp.com/#/api',
        deepl: 'https://www.deepl.com/pro-api',
        deeplx: 'https://github.com/OwO-Network/DeepLX',
        niu: 'https://niutrans.com/documents/contents/trans_detection',
        tencent: 'https://console.cloud.tencent.com/tmt',
        aliyun: 'https://help.aliyun.com/zh/machine-translation/developer-reference/api-alimt-2018-10-12-overview',
        volc: 'https://www.volcengine.com/docs/4640/65067',
      };
      const trSvcStatus = translateProvidersRes.ok && Array.isArray(translateProvidersRes.services) ? translateProvidersRes.services : [];
      const renderTranslate = () => {
        const field = (labelText, node) => h('label', { class: 'block min-w-0' },
          h('span', { class: 'mb-1 block text-ui-xs font-medium text-foreground-subtle' }, labelText), node);
        if (!translateRes.ok) {
          paneTranslate.replaceChildren(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.translateDesc),
            h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.failed + ': ' + errText(translateRes)));
          return;
        }
        const tr = translateRes.config || {};
        let saveTimer = null;
        let pendingCfg = {};
        const persist = (partial) => {
          // 防抖期间的多次改动合并提交，且嵌套键展开成完整对象后再并入
          Object.assign(pendingCfg, partial);
          clearTimeout(saveTimer);
          saveTimer = setTimeout(async () => {
            const body = pendingCfg;
            pendingCfg = {};
            const res = await rpc('/translate', { method: 'POST', body: { config: body } });
            if (res.ok && res.config) {
              translateRes.config = res.config;
              showToast(L.translateSaved, 'success');
              // 通知翻译面板立即按新配置刷新
              window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
            } else {
              showToast(L.failed + ': ' + errText(res), 'error');
            }
          }, 400);
        };
        // title 可选：下拉的悬停说明（如“该模型不支持思考”）
        const selIn = (value, options, onPick, title = '') => {
          const n = h('select', {
            class: 'h-7 w-40 rounded-lg border border-border bg-input px-2 text-ui-xs text-foreground outline-none',
            ...(title ? { title, disabled: true } : {}),
          });
          for (const [v, label] of options) {
            const o = h('option', { value: v }, label);
            if (v === value) o.selected = true;
            n.append(o);
          }
          n.addEventListener('change', () => onPick(n.value));
          return n;
        };
        const numIn = (value, dflt, min, max, onCommit) => {
          const n = h('input', { type: 'number', min: String(min), max: String(max), class: TR_INPUT_CLS, style: 'width:7rem' });
          n.value = String(Number.isFinite(value) ? value : dflt);
          n.addEventListener('change', () => onCommit(Math.max(min, Math.min(max, Math.round(Number(n.value) || dflt)))));
          return n;
        };
        const testBtn = btnSmall(L.translateTest, async () => {
          const ch = (translateRes.config && translateRes.config.channel) || {};
          const res = await rpc('/translate/test', { method: 'POST', body: { channel: ch } });
          if (res.ok) showToast(res.output || '✓', 'success');
          else showToast(L.failed + ': ' + errText(res), 'error');
        });
        const panel0 = tr.panel || {};
        const history0 = tr.history || {};
        // 默认通道（LLM）：供应商与模型照视觉代理页的接法（下拉+手输），
        // 但不含“不跟随（自填地址）”——翻译通道只认 会话/供应商 两种来源
        const chNow = () => (translateRes.config && translateRes.config.channel) || {};
        // 供应商 + 模型 + 思考级别在三处共用同一封装（见 provider-model-thinking.js）

        // 通用设置放最前（一行三个）；翻译服务 = AI 翻译或某家机翻，选哪个
        // 出现哪组选项（AI：供应商/模型/思考等级；机翻：该服务的密钥）
        const ch0 = chNow();
        const isLlm = ch0.type !== 'mt';
        const setChannel = (patch) => {
          const merged = { ...chNow(), ...patch };
          // 保存前把档位自适应映射到该通道支持的档位
          if (merged.type !== 'mt') {
            const opts = resolveThinkingOptions(titleGenProviders, merged, translateSessionRes.ok ? translateSessionRes.session : null);
            merged.thinking = opts.current;
          }
          translateRes.config = { ...translateRes.config, channel: merged };
          persist({ channel: merged });
          renderTranslate();
        };
        const mtServiceName = (id) => L['translateMt' + id.charAt(0).toUpperCase() + id.slice(1)] || id;
        const mtSvc = ch0.service && TR_MT_FIELDS[ch0.service] ? ch0.service : 'deepl';
        const serviceSel = selIn(isLlm ? 'llm' : mtSvc, [
          ['llm', L.translateEngineLlm],
          ...TR_MT_IDS.map((id) => {
            const s2 = trSvcStatus.find((s) => s.id === id);
            return [id, mtServiceName(id) + (s2 && !s2.configured ? '（' + L.translateUnconfigured + '）' : '')];
          }),
        ], (v) => { if (v === 'llm') setChannel({ type: 'llm' }); else setChannel({ type: 'mt', service: v }); });
        // 三件套：供应商 / 模型 / 思考级别（统一封装，档位随模型自适应）
        const translatePmt = providerModelThinkingFields({
          providers: titleGenProviders,
          L,
          provider: ch0.provider || 'session',
          model: ch0.model || '',
          thinking: ch0.thinking || 'off',
          sessionInfo: translateSessionRes.ok ? translateSessionRes.session : null,
          // 翻译通道不提供“不跟随（自填地址）”：只认 会话/供应商 两种来源
          withManual: false,
          labels: { provider: L.translateProvider, model: L.translateModelLabel, thinking: L.translateThinking },
          onChange: (patch) => {
            const merged = { ...chNow(), type: 'llm', ...patch };
            translateRes.config = { ...translateRes.config, channel: merged };
            persist({ channel: merged });
          },
          requestRender: () => renderTranslate(),
        });
        const engineArea = isLlm
          ? h('div', { class: 'mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3' },
              ...translatePmt.fields)
          : (() => {
            const mtCur = (tr.mt && tr.mt.services && tr.mt.services[mtSvc]) || {};
            return h('div', { class: 'mt-2 flex flex-wrap gap-2' },
              ...TR_MT_FIELDS[mtSvc].map(([k, label]) => {
                const inp = h('input', { type: 'text', value: mtCur[k] || '', placeholder: label, class: TR_INPUT_CLS, style: 'width:12rem' });
                inp.addEventListener('change', () => {
                  mtCur[k] = inp.value.trim();
                  persist({ mt: { services: { ...((tr.mt && tr.mt.services) || {}), [mtSvc]: { ...mtCur } } } });
                });
                return inp;
              }));
          })();
        paneTranslate.replaceChildren(
          settingRow(L.featureTranslate, L.featureTranslateDesc, (config.features || {}).translate !== false, async () => {
            const next = !((config.features || {}).translate !== false);
            if (await setFeature('translate', next)) {
              // 原地改 config.features：refreshRows 里各行闭包持有同一个对象的引用
              config.features = config.features || {};
              config.features.translate = next;
              renderTranslate();
            }
          }),
          h('div', { class: 'mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3' },
            field(L.translateTrigger, selIn((tr.trigger && tr.trigger.mode) || 'ctrl-drag', [
              ['ctrl-drag', L.translateTriggerCtrlDrag],
              ['ctrl-tap', L.translateTriggerCtrlTap],
              ['alt-drag', L.translateTriggerAltDrag],
            ], (v) => persist({ trigger: { mode: v } }))),
            field(L.translateTargetLang, selIn(tr.targetLang || 'zh', [
              ['zh', '简体中文'], ['en', 'English'], ['ja', '日本語'], ['ko', '한국어'],
              ['fr', 'Français'], ['de', 'Deutsch'], ['ru', 'Русский'], ['es', 'Español'],
            ], (v) => persist({ targetLang: v }))),
            field(L.translatePanelWidth, numIn(panel0.width, 450, 280, 800, (v) => persist({ panel: { ...panel0, width: v } })))),
          h('div', { class: 'mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3' },
            field(L.translatePanelHeight, numIn(panel0.maxHeightPct, 80, 40, 95, (v) => persist({ panel: { ...panel0, maxHeightPct: v } }))),
            field(L.translateTheme, selIn(panel0.theme || 'follow', [
              ['follow', L.translateThemeFollow],
              ['light', L.translateThemeLight],
              ['dark', L.translateThemeDark],
            ], (v) => persist({ panel: { ...panel0, theme: v } }))),
            field(L.translateHistoryLimit, numIn(history0.limit, 100, 10, 1000, (v) => persist({ history: { ...history0, limit: v } })))),
          h('div', { class: 'mt-4 flex flex-wrap items-center gap-2' },
            h('span', { class: 'text-ui-sm font-medium' }, L.translateEngine),
            serviceSel,
            // 机翻时紧挨下拉放“获取密钥”入口，不另起一行
            isLlm ? null : h('span', {
              class: 'cursor-pointer text-ui-xs underline-offset-4 hover:underline',
              title: TR_MT_URLS[mtSvc],
              onClick: () => openExternal(TR_MT_URLS[mtSvc]),
            }, '↗ ' + L.translateGetKey),
            h('div', { class: 'ml-auto shrink-0' }, testBtn)),
          engineArea,
        );
      };
      // “快捷提示词”页：触发符 + 提示词列表（增删改、上下移），照视觉供应商列表的交互。
      // 数据在独立配置文件 zcode-quick-prompts.json，改动即时防抖提交 /quick-prompt
      const renderQuickPrompt = () => {
        if (!quickPromptRes.ok) {
          paneQuickPrompt.replaceChildren(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.qpDesc),
            h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.failed + ': ' + errText(quickPromptRes)));
          return;
        }
        const qp = quickPromptRes.config || { trigger: '%', prompts: [] };
        let saveTimer = null;
        let pendingCfg = {};
        const persist = (partial) => {
          Object.assign(pendingCfg, partial);
          clearTimeout(saveTimer);
          saveTimer = setTimeout(async () => {
            const body = pendingCfg;
            pendingCfg = {};
            const res = await rpc('/quick-prompt', { method: 'POST', body: { config: body } });
            if (res.ok && res.config) {
              quickPromptRes.config = res.config;
              showToast(L.qpSaved, 'success');
              // 通知输入框弹窗立即按新配置刷新
              window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
            } else {
              showToast(L.failed + ': ' + errText(res), 'error');
            }
          }, 400);
        };
        const triggerInput = h('input', {
          type: 'text', value: qp.trigger || '%', maxlength: '1',
          class: 'h-7 w-16 rounded-lg border border-border bg-input px-2 text-center text-ui-xs text-foreground outline-none',
        });
        triggerInput.addEventListener('change', () => {
          const v = triggerInput.value.trim();
          if (v.length === 1) {
            persist({ trigger: v });
          } else {
            showToast(L.qpTriggerInvalid, 'error');
            triggerInput.value = (quickPromptRes.config && quickPromptRes.config.trigger) || '%';
          }
        });
        const rows = (qp.prompts || []).map((p, i) => {
          const nameIn = h('input', {
            type: 'text', value: p.name || '', placeholder: L.qpName, maxlength: '120',
            class: 'h-7 min-w-0 flex-1 rounded-lg border border-border bg-input px-2 text-ui-xs text-foreground outline-none',
          });
          nameIn.addEventListener('change', () => {
            qp.prompts[i].name = nameIn.value.trim();
            persist({ prompts: qp.prompts });
          });
          const contentIn = h('textarea', {
            placeholder: L.qpContent, rows: '2', maxlength: '4000',
            class: 'w-full resize-y rounded-lg border border-border bg-input px-2 py-1 text-ui-xs text-foreground outline-none',
          });
          contentIn.value = p.content || '';
          contentIn.addEventListener('change', () => {
            qp.prompts[i].content = contentIn.value;
            persist({ prompts: qp.prompts });
          });
          return h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            h('div', { class: 'flex items-center gap-2' },
              h('span', { class: 'w-6 shrink-0 text-center text-ui-xs text-foreground-subtle' }, String(i + 1)),
              nameIn,
              btnSmall(L.qpMoveUp, () => {
                if (i === 0) return;
                qp.prompts.splice(i - 1, 0, qp.prompts.splice(i, 1)[0]);
                persist({ prompts: qp.prompts });
                renderQuickPrompt();
              }, 'shrink-0'),
              btnSmall(L.qpMoveDown, () => {
                if (i >= qp.prompts.length - 1) return;
                qp.prompts.splice(i + 1, 0, qp.prompts.splice(i, 1)[0]);
                persist({ prompts: qp.prompts });
                renderQuickPrompt();
              }, 'shrink-0'),
              btnSmall(L.qpDelete, () => {
                qp.prompts.splice(i, 1);
                persist({ prompts: qp.prompts });
                renderQuickPrompt();
              }, 'shrink-0'),
            ),
            h('div', { class: 'mt-2' }, contentIn),
          );
        });
        paneQuickPrompt.replaceChildren(
          settingRow(L.featureQuickPrompt, L.qpDesc, (config.features || {}).quickPrompt !== false, async () => {
            const next = !((config.features || {}).quickPrompt !== false);
            if (await setFeature('quickPrompt', next)) {
              config.features = config.features || {};
              config.features.quickPrompt = next;
              renderQuickPrompt();
            }
          }),
          h('div', { class: 'mt-3 flex items-center gap-2' },
            h('span', { class: 'text-ui-sm font-medium' }, L.qpTrigger),
            triggerInput,
            h('span', { class: 'text-ui-xs text-foreground-subtle' }, L.qpTriggerHint),
          ),
          ...rows,
          h('div', { class: 'mt-2 flex items-center justify-end' },
            btnSmall('+ ' + L.qpAdd, () => {
              qp.prompts.push({ id: 'q' + Date.now().toString(36), name: '', content: '', description: '' });
              persist({ prompts: qp.prompts });
              renderQuickPrompt();
            })),
        );
      };
      renderQuickPrompt();
      renderTranslate();
      renderVision();

      // “rtk 压缩”：编辑 rtk 插件状态（~/.zcode-rtk 的 mode 与 whitelist，
      // /rtk-* 命令编辑同一文件）。开关与白名单增删即时保存，钩子每次执行都重读文件。
      let rtkCfg = rtkRes.ok
        ? {
            installed: rtkRes.installed !== false,
            version: rtkRes.version || '',
            binPath: rtkRes.binPath || '',
            mode: rtkRes.mode === 'off' ? 'off' : 'hint',
            whitelist: Array.isArray(rtkRes.whitelist) ? [...rtkRes.whitelist] : [],
            // 钩子内置放行清单（只读展示）
            builtinGit: Array.isArray(rtkRes.builtinGit) ? [...rtkRes.builtinGit] : [],
            builtinPlain: Array.isArray(rtkRes.builtinPlain) ? [...rtkRes.builtinPlain] : [],
          }
        : null;
      const persistRtk = async (partial) => {
        const res = await rpc('/rtk', { method: 'POST', body: partial });
        if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
        return res.ok;
      };
      const rtkInputCls = 'h-8 w-full rounded-lg border border-border bg-input px-2.5 text-ui-sm text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
      // rtk 本体（GitHub Releases 下载替换）的版本行与升级控件，渲染函数外创建一次。
      // 信息卡单行：版本行 + 弹性状态槽（空闲显示本体位置，检查更新/升级时被活动
      // 日志顶替，见 makeUpgradeControls 的 idleText）+ 检查更新按钮 + 启用开关
      const rtkVersionLine = h('span', { class: 'shrink-0 whitespace-nowrap text-ui-xs/relaxed text-foreground-subtle' });
      let rtkLocText = '';
      const renderRtkVersion = (meta) => {
        const v = String(meta.version || '').replace(/^rtk\s+/i, '').trim();
        rtkVersionLine.textContent = `${L.pluginLabel} ${meta.pluginVersion || '—'}${v ? ` · rtk ${v}` : ''}`;
        rtkLocText = meta.binPath || '';
      };
      renderRtkVersion(rtkRes);
      const rtkUp = makeUpgradeControls({
        endpoint: '/rtk',
        idleText: () => rtkLocText,
        metaRefresh: async () => {
          const meta = await rpc('/rtk');
          if (meta.ok) {
            // 初始读取失败时 rtkCfg 为 null，此时只刷新版本行
            if (rtkCfg) Object.assign(rtkCfg, meta);
            renderRtkVersion(meta);
          }
        },
      });
      rtkUpgradePollStop = rtkUp.stop;
      // 版本/路径/检查更新 + 启用 rtk 压缩开关合到一行（开关靠右，顶部已有简介不带描述）
      const rtkSwitchRow = h('div');
      const rtkVersionCard = h('div', { class: 'mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-border p-2' },
        rtkVersionLine, rtkUp.state, rtkUp.btn,
        h('div', { class: 'ml-auto shrink-0' }, rtkSwitchRow));
      const rtkBody = h('div');
      // 插件未装时的一键安装行（本体未装另有提示行），装完原地撤下
      const rtkPluginRow = h('div');
      const renderRtkPluginRow = () => {
        rtkPluginRow.replaceChildren(...(rtkRes.hook ? [] : [
          pluginInstallCard('rtk', async () => {
            const meta = await rpc('/rtk');
            if (meta.ok) {
              Object.assign(rtkRes, meta);
              // 版本行 span 与 rtkCfg 都是弹窗打开时的未装态快照，装完必须重算/重建
              renderRtkVersion(meta);
              // rtkCfg 整体重建（未装态时内置清单为空，不重建则白名单区块渲染旧空清单）
              rtkCfg = {
                installed: meta.installed !== false,
                version: meta.version || '',
                binPath: meta.binPath || '',
                mode: meta.mode === 'off' ? 'off' : 'hint',
                whitelist: Array.isArray(meta.whitelist) ? [...meta.whitelist] : [],
                builtinGit: Array.isArray(meta.builtinGit) ? [...meta.builtinGit] : [],
                builtinPlain: Array.isArray(meta.builtinPlain) ? [...meta.builtinPlain] : [],
              };
            }
            renderRtkPluginRow();
            renderRtk();
          }),
        ]));
      };
      renderRtkPluginRow();
      // 简介置顶（与 Headroom 面板一致），其下插件安装卡，再下版本卡（含启用 rtk 压缩开关），再下白名单
      paneRtk.append(
        h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.rtkDesc),
        rtkPluginRow,
        rtkVersionCard,
        rtkBody);
      const renderRtk = () => {
        // 插件未装：只显示安装卡，隐藏版本卡与全部设置项（与 vision/headroom 未装时一致）
        if (rtkRes.ok && !rtkRes.hook) {
          rtkVersionCard.style.display = 'none';
          rtkBody.replaceChildren();
          return;
        }
        rtkVersionCard.style.display = rtkCfg && rtkCfg.installed ? '' : 'none';
        if (!rtkCfg) {
          rtkBody.replaceChildren(
            h('p', { class: 'text-ui-sm text-destructive' }, L.rtkLoadFailed + ': ' + errText(rtkRes)),
          );
          return;
        }
        const input = h('input', { type: 'text', placeholder: L.rtkWhitelistPlaceholder, class: rtkInputCls + ' min-w-0 flex-1' });
        const addEntry = async () => {
          const v = input.value.trim();
          if (!v) return;
          if (!/^(git:)?[A-Za-z0-9._-]+$/.test(v) || rtkCfg.whitelist.includes(v)) {
            showToast(L.rtkWhitelistInvalid, 'warning');
            return;
          }
          if (await persistRtk({ whitelist: [...rtkCfg.whitelist, v] })) {
            rtkCfg.whitelist.push(v);
            renderRtk();
          }
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); void addEntry(); }
        });
        const removeEntry = (entry) => {
          void (async () => {
            const next = rtkCfg.whitelist.filter((x) => x !== entry);
            if (await persistRtk({ whitelist: next })) {
              rtkCfg.whitelist = next;
              renderRtk();
            }
          })();
        };
        rtkSwitchRow.replaceChildren(
          settingRow(L.rtkEnabled, '', rtkCfg.mode === 'hint', async () => {
            const next = rtkCfg.mode === 'hint' ? 'off' : 'hint';
            if (await persistRtk({ mode: next })) {
              rtkCfg.mode = next;
              renderRtk();
            }
          }));
        rtkBody.replaceChildren(
          ...(rtkCfg.installed
            ? []
            : [h('div', { class: 'flex items-center gap-2' },
                h('p', { class: 'min-w-0 flex-1 text-ui-sm text-amber-500' }, L.rtkNotInstalled),
                // 一键安装本体：与“检查更新”同一条 helper 升级管线（未装则装到 ~/.local/bin）
                (() => {
                  const b = btnSmall(L.rtkInstallBin, () => { void run(); }, 'shrink-0');
                  const run = async () => {
                    b.disabled = true;
                    b.textContent = L.headroomInstalling;
                    const res = await rpc('/rtk', { method: 'POST', body: { upgrade: true } });
                    if (!res.ok) {
                      b.disabled = false;
                      b.textContent = L.rtkInstallBin;
                      showToast(L.failed + ': ' + errText(res), 'error');
                      return;
                    }
                    const done = await new Promise((resolve) => {
                      const iv = setInterval(async () => {
                        const s = await rpc('/rtk/upgrade');
                        if (s.ok && s.upgrade && !s.upgrade.running) { clearInterval(iv); resolve(s.upgrade); }
                      }, 1200);
                      // 超时也要 resolve：否则按钮永久停在“安装中…”
                      setTimeout(() => { clearInterval(iv); resolve(null); }, 10 * 60 * 1000);
                    });
                    if (done && !done.error && done.version) {
                      const meta = await rpc('/rtk');
                      if (meta.ok) {
                        Object.assign(rtkRes, meta);
                        rtkCfg = { ...rtkCfg, installed: meta.installed !== false, version: meta.version || '', binPath: meta.binPath || '' };
                      }
                      showToast(L.rtkBinInstalled, 'success');
                      renderRtk();
                    } else if (done && done.canceled) {
                      // 手动点“停止升级”不算失败：提示已停止，按钮恢复可重来
                      b.disabled = false;
                      b.textContent = L.rtkInstallBin;
                      showToast(L.installStopped);
                    } else {
                      b.disabled = false;
                      b.textContent = L.rtkInstallBin;
                      showToast((done && done.error) || L.headroomInstallRetry, 'error');
                    }
                  };
                  // 本体安装走 helper 后台任务，关弹窗不中断：重开弹窗时任务还在跑
                  // 就接回“安装中…”显示，装完/失败走同一套收尾（helper 升级任务去重，
                  // 重复触发只是拿同一份进度，不会装第二遍）
                  void (async () => {
                    const s = await rpc('/rtk/upgrade');
                    if (s.ok && s.upgrade && s.upgrade.running) void run();
                  })();
                  return b;
                })())]),
          h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.rtkWhitelistTitle),
            h('p', { class: 'mt-1 text-ui-xs/relaxed text-foreground-subtle' }, L.rtkWhitelistDesc),
            ...((rtkCfg.builtinGit.length > 0 || rtkCfg.builtinPlain.length > 0)
              ? [
                h('div', { class: 'mt-2 text-ui-xs font-medium text-foreground-subtle' }, L.rtkBuiltinLabel),
                h('div', { class: 'mt-1 flex flex-wrap items-center gap-1' },
                  ...rtkCfg.builtinGit.map((g) => `git:${g}`).concat(rtkCfg.builtinPlain)
                    .map((entry) => h('span', {
                      class: 'inline-flex items-center rounded-md border border-border bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle/80',
                    }, entry))),
              ]
              : []),
            h('div', { class: 'mt-2 flex flex-wrap items-center gap-1.5' },
              ...rtkCfg.whitelist.map((entry) => h('span', {
                class: 'inline-flex items-center gap-1 rounded-md border border-border bg-surface px-1.5 py-0.5 text-ui-xs text-foreground',
              }, entry,
                h('button', {
                  type: 'button', class: 'text-foreground-subtle hover:text-destructive', title: L.visionRemove,
                  onClick: () => removeEntry(entry),
                }, '×'))),
              ...(rtkCfg.whitelist.length === 0
                ? [h('span', { class: 'text-ui-xs text-foreground-subtle/70' }, L.defaultValue)]
                : [])),
            h('div', { class: 'mt-2 flex items-center gap-2' },
              input,
              btnSmall(L.rtkWhitelistAdd, () => { void addEntry(); }, 'shrink-0'),
              btnSmall(L.rtkWhitelistClear, () => {
                void (async () => {
                  if (rtkCfg.whitelist.length === 0) return;
                  if (await persistRtk({ whitelist: [] })) {
                    rtkCfg.whitelist = [];
                    renderRtk();
                    showToast(L.rtkWhitelistCleared, 'success');
                  }
                })();
              }, 'shrink-0'))),
        );
      };
      renderRtk();

      // “Headroom”：编辑 headroom 插件配置（~/.zcode/headroom.json，
      // /hr-* 命令与钩子共用同一文件）。压缩设备/省电切换经 helper 调钩子动作改
      // （立即生效；切换设备会重启代理）；监视间隔直写配置，监视器下一轮巡检生效。
      // 可整面重渲染：未装插件时显示安装卡，安装成功后原地恢复完整面板。
      // 版本行与本体升级控件（pip 通道）在渲染函数外创建一次，重渲染时复用同一组节点
      const hrVersionLine = h('span', { class: 'shrink-0 whitespace-nowrap text-ui-xs/relaxed text-foreground-subtle' });
      let hrLocText = '';
      // 启用开关（与 rtk 面板同款，版本卡右上角）：开 = ZCode 供应商走 headroom，
      // 关 = 直连上游；只改供应商地址，不动代理进程（headroom 可被其他程序共用）
      const hrSwitchRow = h('div');
      const renderHrVersion = (meta) => {
        hrVersionLine.textContent = `${L.pluginLabel} ${meta.pluginVersion || '—'}${meta.version ? ` · headroom ${meta.version}` : ''}`;
        hrLocText = meta.binPath || '';
      };
      renderHrVersion(headroomRes);
      const hrUp = makeUpgradeControls({
        endpoint: '/headroom',
        idleText: () => hrLocText,
        metaRefresh: async () => {
          const meta = await rpc('/headroom');
          if (meta.ok) {
            renderHrVersion(meta);
            Object.assign(headroomRes, meta);
          }
        },
      });
      hrUpgradePollStop = hrUp.stop;
      const renderHeadroomPane = () => {
        paneHeadroom.replaceChildren();
        if (!headroomRes.ok || !headroomRes.config) {
          paneHeadroom.append(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.headroomDesc),
            h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.headroomLoadFailed + ': ' + errText(headroomRes)),
          );
          return;
        }
        if (!headroomRes.hook) {
          // 未装插件：安装卡一键从市场安装（helper 单插件安装），装完原地恢复面板
          const installBtn = btnSmall(L.headroomInstall, () => { void runInstall(); }, 'shrink-0');
          const installState = h('div', { class: 'mt-0.5 zcodepro-wrap-text text-ui-xs/relaxed text-foreground-subtle' });
          const runInstall = async () => {
            installBtn.disabled = true;
            installBtn.textContent = L.headroomInstalling;
            installState.textContent = '';
            const res = await rpc('/plugins/update', { method: 'POST', body: { name: 'headroom' } });
            if (!res.ok) {
              installBtn.disabled = false;
              installBtn.textContent = L.headroomInstall;
              showToast(L.pluginsUpdateFailed + ': ' + errText(res), 'error');
              return;
            }
            const meta = await rpc('/headroom');
            if (meta.ok) Object.assign(headroomRes, meta);
            if (headroomRes.hook) {
              showToast(L.headroomInstalled, 'success');
              // 版本行 span 在弹窗打开时按未装态算过一次，装完必须重算
              renderHrVersion(headroomRes);
              renderHeadroomPane();
            } else {
              installBtn.disabled = false;
              installBtn.textContent = L.headroomInstall;
              installState.textContent = L.headroomInstallRetry;
            }
          };
          joinInstallIfRunning('headroom', runInstall);
          paneHeadroom.append(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.headroomDesc),
            h('div', { class: 'mt-3 flex items-center justify-between gap-2 rounded-xl border border-border p-2' },
              h('div', { class: 'min-w-0' },
                h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.headroomInstallTitle),
                h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.headroomInstallDesc),
                installState),
              installBtn),
          );
          return;
        }
        const hrCfg = { ...headroomRes.config };
        let hrBusy = false;
        const hrRun = async (reqBody, warn) => {
          if (hrBusy) return false;
          hrBusy = true;
          const action = reqBody && reqBody.action;
          const isStart = action === 'start' || action === 'restart';
          const isStop = action === 'stop';
          // 生命周期按钮：点击瞬间就显示等待提示 + 计时（不等 RPC 返回——
          // RPC 里 helper 要杀/拉进程，期间 3-10 秒界面不能毫无反应）
          // RPC 先发出（不等返回——期间界面要显示等待反馈）
          const rpcDone = rpc('/headroom', { method: 'POST', body: reqBody });
          let timerIv = null;
          if (isStart || isStop) {
            const wantUp = isStart;
            const msg = action === 'restart' ? L.hrRestarting : isStart ? L.hrStarting : L.hrStopping;
            const doneMsg = isStart ? L.hrStarted : L.hrStopped;
            const timeoutMs = isStart ? 90 * 1000 : 30 * 1000;
            const t0 = Date.now();
            const timerSpan = h('span', { class: 'text-ui-sm text-foreground-subtle/70' }, msg + (isCjkLocale() ? '（0s）' : ' (0s)'));
            hrStatusLine.replaceChildren(timerSpan);
            timerIv = setInterval(() => {
              timerSpan.textContent = msg + (isCjkLocale() ? `（${Math.round((Date.now() - t0) / 1000)}s）` : ` (${Math.round((Date.now() - t0) / 1000)}s)`);
            }, 1000);
            // RPC 完成后进入轮询（RPC 执行实际的 stop/start，可能要 3-10 秒）。
            // 轮询出结果前 hrBusy 一直占着：期间再点开关或按钮直接忽略，否则
            // 每次点击都会重发 start、把计时和启动流程从头来过
            void (async () => {
              const kick = await rpcDone;
              if (!kick.ok) return; // 失败由主流程提示并复位
              while (Date.now() - t0 < timeoutMs) {
                await new Promise((r) => setTimeout(r, 2000));
                const st = await rpc('/headroom/status');
                if (!st.ok) continue;
                const up = !!(st.status && st.status.up);
                if (up === wantUp) {
                  clearInterval(timerIv);
                  hrBusy = false;
                  await hrRefresh();
                  showToast(doneMsg, 'success');
                  return;
                }
              }
              clearInterval(timerIv);
              hrBusy = false;
              if (isStart) showToast(L.hrStartTimeout, 'error');
              void hrRefresh();
            })();
          }
          const res = await rpcDone;
          if (!res.ok) {
            if (timerIv) clearInterval(timerIv);
            hrBusy = false;
            showToast(L.failed + ': ' + errText(res), 'error');
            void hrRefresh();
            return false;
          }
          if (res.config) Object.assign(hrCfg, res.config);
          if (warn) showToast(warn, 'warning');
          // 非生命周期动作（backend/power）：稍等后刷一次
          if (!isStart && !isStop) {
            hrBusy = false;
            setTimeout(() => { void hrRefresh(); }, 1200);
          }
          return true;
        };
        // 状态值本地化：钩子输出的是 auto/cpu/ac/ok 等内部值，面板显示成人话
        const hrDevLabel = (v) => (v == null ? '—' : v === 'auto' ? L.hrValAuto : v === 'cpu' ? 'CPU' : v);
        const HR_PM = { ac: L.hrPmAc, battery: L.hrPmBattery, saver: L.hrPmSaver, 'saver+battery': L.hrPmSaverBat };
        const HR_DETECT = { ok: L.hrDetectOk, missing: L.hrDetectMissing, broken: L.hrDetectBroken };
        const hrStatusLine = h('div', { class: 'flex items-center gap-2' },
          h('span', { class: 'text-ui-sm text-foreground-subtle/70' }, '…'));
        const hrFacts = h('div', { class: 'mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3' });
        const hrInstList = h('div', { class: 'mt-1.5 space-y-1', style: 'display:none' });
        const hrHintLine = h('p', { class: 'mt-1.5 text-ui-xs/relaxed text-amber-500', style: 'display:none' });
        const hrRefresh = async () => {
          const res = await rpc('/headroom/status');
          if (!res.ok) {
            hrStatusLine.replaceChildren(
              h('span', { class: 'text-ui-sm text-destructive' }, L.headroomStatusLoadFailed + ': ' + errText(res)));
            hrFacts.replaceChildren();
            hrInstList.replaceChildren();
            hrInstList.style.display = 'none';
            hrHintLine.style.display = 'none';
            return;
          }
          const s = res.status || {};
          // 启动中（进程已拉起、端口未通）：显示“正在启动压缩代理…”并自动续刷到
          // 落地。状态由 helper 按进程实况判定，切页签/关弹窗重开都是重新查询，
          // 不依赖弹窗里的记忆
          const starting = s.starting === true;
          hrStatusLine.replaceChildren(
            h('span', { class: 'inline-block size-2 shrink-0 rounded-full ' + (s.up ? 'bg-emerald-500' : starting ? 'bg-amber-400' : 'bg-red-400') }),
            h('span', { class: 'text-ui-sm font-medium text-foreground' }, s.up ? L.headroomProxyUp : starting ? L.hrStarting : L.headroomProxyDown),
            ...(s.port ? [h('span', { class: 'text-ui-xs text-foreground-subtle' }, `127.0.0.1:${s.port}`)] : []),
          );
          clearTimeout(hrStatusTimer);
          if (starting && hrStatusLine.isConnected) {
            if (hrStatusTicks < 40) {
              hrStatusTicks += 1;
              hrStatusTimer = setTimeout(() => { void hrRefresh(); }, 3000);
            }
          } else {
            hrStatusTicks = 0;
          }
          const fact = (label, value) => h('div', { class: 'min-w-0 truncate text-ui-xs text-foreground-subtle' },
            h('span', { class: 'text-foreground-subtle/70' }, label + (isCjkLocale() ? '：' : ': ')),
            String(value ?? '—'));
          hrFacts.replaceChildren(
            fact(L.headroomCurrentBackend, hrDevLabel(s.backend)),
            fact(L.headroomDesiredBackend, hrDevLabel(s.desiredBackend)),
            fact(L.headroomPowerState, HR_PM[s.powerMode] || s.powerMode),
            fact(L.headroomWatcher, s.watcherRunning == null ? '—' : (s.watcherRunning ? L.headroomWatcherOn : L.headroomWatcherOff)),
            fact(L.headroomSaverDetect, HR_DETECT[s.saverDetect] || s.saverDetect),
          );
          // 多实例模式：列出各压缩实例（端口/出口/供应商）与运行状态。
          // 走代理链时出口显示「链 <地址>」，因为真实发出方是链转发器、不是厂商域名；
          // 一个实例承载多个厂商时不能只显示第一个（转发器按 key 分流），
          // 改成「N 个上游」并用悬浮提示列出全部
          const insts = Array.isArray(s.instances) ? s.instances : [];
          const outletOf = (it) => (it.onChain ? `${L.hrInstChain} ${it.target}` : it.upstream);
          const outletTitle = (it) => {
            const lines = [];
            if (it.onChain) {
              lines.push(`${L.hrInstChain} ${it.target}`);
              const ups = Array.isArray(it.upstreams) && it.upstreams.length ? it.upstreams : [it.upstream];
              lines.push(`${L.hrInstUpstreams}: ${ups.join('、')}`);
              if (Array.isArray(it.proxies) && it.proxies.length) lines.push(`${L.hrInstVia}: ${it.proxies.join('、')}`);
            } else {
              lines.push(`${L.hrInstUpstreams}: ${it.upstream}`);
            }
            lines.push(`${L.hrInstProviders}: ${it.providers}`);
            return lines.join('\n');
          };
          hrInstList.replaceChildren(...insts.map((it) => {
            const ups = Array.isArray(it.upstreams) ? it.upstreams.filter(Boolean) : [];
            const many = ups.length > 1;
            return h('div', { class: 'flex min-w-0 items-center gap-2' },
              h('span', { class: 'shrink-0 font-mono text-ui-xs text-foreground-subtle' }, `:${it.port}`),
              h('span', { class: 'min-w-0 flex-1 truncate text-ui-xs text-foreground-subtle', title: outletTitle(it) },
                `${it.format} → ${outletOf(it)}${many ? ` (+${ups.length - 1})` : ''}`),
              h('span', { class: 'max-w-[40%] shrink-0 truncate text-ui-xs text-foreground-subtle/70', title: it.providers }, it.providers),
              h('span', { class: 'shrink-0 text-ui-xs ' + (it.up ? 'text-emerald-600' : 'text-destructive') }, it.up ? L.hrInstRunning : L.hrInstStopped));
          }));
          hrInstList.style.display = insts.length ? '' : 'none';
          hrHintLine.textContent = s.saverHint || '';
          hrHintLine.style.display = s.saverHint ? '' : 'none';
        };
        // 启用开关不走 hrRun：与代理进程无关，点击即时生效，也不受生命周期等待锁影响
        const renderHrUsageSwitch = () => {
          const usageOn = !!(headroomRes.usage && headroomRes.usage.enabled);
          hrSwitchRow.replaceChildren(
            settingRow(L.pluginEnable, '', usageOn, async () => {
              const next = !usageOn;
              const res = await rpc('/headroom', { method: 'POST', body: { usage: next } });
              if (!res.ok) {
                showToast(L.failed + ': ' + errText(res), 'error');
                return;
              }
              if (res.usage) headroomRes.usage = res.usage;
              renderHrUsageSwitch();
              if (next && !res.changed && !(res.usage && res.usage.enabled)) showToast(L.hrUsageNone, 'warning');
            }));
        };
        renderHrUsageSwitch();
        // Serena：语义代码检索 MCP 开关。不走 hrRun（与压缩代理进程无关），点击即时
        // 写 cli/config.json；ZCode 新会话启动时加载该 MCP，当前会话不重连。
        const hrSerenaRow = h('div');
        const renderSerenaSwitch = () => {
          const serenaOn = !!(headroomRes.serena && headroomRes.serena.enabled);
          hrSerenaRow.replaceChildren(
            settingRow(L.serenaSwitch, L.serenaSwitchDesc, serenaOn, async () => {
              const next = !serenaOn;
              const res = await rpc('/headroom', { method: 'POST', body: { serena: next } });
              if (!res.ok) {
                showToast(L.failed + ': ' + errText(res), 'error');
                return;
              }
              if (res.serena) headroomRes.serena = res.serena;
              renderSerenaSwitch();
              showToast(next ? L.serenaEnabled : L.serenaDisabled, 'success');
            }));
        };
        renderSerenaSwitch();
        const hrRefreshBtn = btnSmall(L.headroomRefresh, () => { void hrRefresh(); });
        const hrStartBtn = btnSmall(L.headroomStart, () => { void hrRun({ action: 'start' }); });
        const hrRestartBtn = btnSmall(L.headroomRestart, () => { void hrRun({ action: 'restart' }); });
        const hrStopBtn = btnSmall(L.headroomStopAction, () => {
          // 停止会断开指向该代理的供应商连接，需二次确认（与“切换文件夹”同款确认弹窗）
          openDialog({
            title: L.headroomStopTitle,
            description: L.headroomStopDesc,
            width: 'sm:max-w-md',
            onMount: ({ body: confirmBody, close: closeConfirm }) => {
              confirmBody.append(
                dialogFooter(
                  btnSecondary(L.cancel, () => closeConfirm()),
                  btnPrimary(L.headroomStopAction, () => {
                    closeConfirm();
                    void hrRun({ action: 'stop' }, L.headroomStoppedWarn);
                  }, 'min-w-24'),
                ),
              );
            },
          });
        });
        void hrRefresh();


        // 压缩后端：下拉选择（auto/cpu，配置为原生值时追加显示当前值）
        const hrBackendSel = h('select', { class: 'h-7 shrink-0 rounded-lg border border-border bg-input px-1.5 text-ui-xs text-foreground outline-none' });
        const hrBackendOpts = [
          ['auto', L.headroomBackendAuto],
          ['cpu', L.headroomBackendCpu],
        ];
        if (!['auto', 'cpu'].includes(hrCfg.kompressBackend)) {
          hrBackendOpts.push([hrCfg.kompressBackend, hrCfg.kompressBackend + L.headroomBackendNative]);
        }
        for (const [v, label] of hrBackendOpts) hrBackendSel.append(h('option', { value: v }, label));
        hrBackendSel.value = hrCfg.kompressBackend;
        hrBackendSel.addEventListener('change', () => {
          const v = hrBackendSel.value;
          void (async () => {
            if (await hrRun({ backend: v })) updateHrPwrHint();
            else hrBackendSel.value = hrCfg.kompressBackend;
          })();
        });

        // 省电自动切换：三态胶囊（同“链模式”的标签按钮），与监视间隔同一行
        const hrPowerDefs = [
          ['off', L.headroomPowerOff, L.headroomPowerOffDesc],
          ['battery', L.headroomPowerBattery, L.headroomPowerBatteryDesc],
          ['saver', L.headroomPowerSaver, L.headroomPowerSaverDesc],
        ];
        const hrPowerBox = h('div', { class: 'flex min-w-0 flex-wrap items-center gap-1.5' });
        const renderHrPower = () => hrPowerBox.replaceChildren(
          h('span', { class: 'shrink-0 text-ui-sm font-medium text-foreground' }, L.headroomPower),
          ...hrPowerDefs.map(([id, label, desc]) => h('button', {
            type: 'button',
            class: 'zcodepro-tab',
            'data-state': hrCfg.powerSaveCpu === id ? 'active' : 'inactive',
            title: desc,
            onClick: () => {
              void (async () => {
                if (await hrRun({ power: id })) renderHrPower();
              })();
            },
          }, label)));
        renderHrPower();

        // 监视间隔：数字框（滚轮/手输），保存后从下一轮巡检起生效
        const hrIntervalField = numberField({
          value: hrCfg.powerWatchInterval,
          fallback: 60,
          min: 10,
          max: 3600,
          step: 5,
          onCommit: (v) => {
            void (async () => {
              const res = await rpc('/headroom', { method: 'POST', body: { interval: v } });
              if (res.ok && res.config) Object.assign(hrCfg, res.config);
              else {
                showToast(L.failed + ': ' + errText(res), 'error');
                hrIntervalField.set(hrCfg.powerWatchInterval);
              }
            })();
          },
        });

        // 压缩设备固定为 CPU 时，省电切换没有可切换的空间（规则命中也还是 CPU）
        const hrPwrHint = h('p', { class: 'px-2.5 pb-1.5 text-ui-xs/relaxed text-foreground-subtle', style: 'display:none' },
          L.hrCpuPinnedHint);
        const updateHrPwrHint = () => {
          hrPwrHint.style.display = hrCfg.kompressBackend === 'cpu' ? '' : 'none';
        };
        updateHrPwrHint();

        // 本体未装：一键安装（pip 全新安装通道，helper 同一条升级任务管线）；
        // 装完刷新 meta 并整面重渲染（版本行、本体状态、代理控制全部就位）
        const hrInstallBinBtn = (() => {
          const b = btnSmall(L.hrInstallBin, () => { void run(); }, 'shrink-0');
          let busy = false;
          const run = async () => {
            if (busy) return;
            busy = true;
            b.disabled = true;
            b.textContent = L.headroomInstalling;
            const res = await rpc('/headroom', { method: 'POST', body: { upgrade: true, lang: uiLocale() } });
            if (!res.ok) {
              b.disabled = false;
              b.textContent = L.hrInstallBin;
              showToast(L.failed + ': ' + errText(res), 'error');
              busy = false;
              return;
            }
            // pip 下载大包可持续数分钟，轮询后台任务到结束（超时 resolve，避免按钮卡死）
            const done = await new Promise((resolve) => {
              const iv = setInterval(async () => {
                const s = await rpc('/headroom/upgrade');
                if (s.ok && s.upgrade && !s.upgrade.running) { clearInterval(iv); resolve(s.upgrade); }
              }, 2000);
              setTimeout(() => { clearInterval(iv); resolve(null); }, 12 * 60 * 1000);
            });
            busy = false;
            if (done && !done.error && done.version) {
              const meta = await rpc('/headroom');
              if (meta.ok) {
                renderHrVersion(meta);
                Object.assign(headroomRes, meta);
              }
              showToast(L.hrBinInstalled, 'success');
              renderHeadroomPane();
            } else if (done && done.canceled) {
              // 手动点“停止升级”不算失败：提示已停止，按钮恢复可重来
              b.disabled = false;
              b.textContent = L.hrInstallBin;
              showToast(L.installStopped);
            } else {
              b.disabled = false;
              b.textContent = L.hrInstallBin;
              showToast((done && done.error) || L.headroomInstallRetry, 'error');
            }
          };
          // 本体安装是后台 pip 任务，关弹窗不中断：重开弹窗时任务还在跑就接回
          // “安装中…”显示，装完/失败走同一套收尾（helper 升级任务去重，重复触发
          // 只是拿同一份进度，不会装第二遍）
          void (async () => {
            const s = await rpc('/headroom/upgrade');
            if (s.ok && s.upgrade && s.upgrade.running) void run();
          })();
          return b;
        })();

        paneHeadroom.append(
          h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.headroomDesc),
          // 开关说明放到页面顶部，版本卡里的开关行与 rtk 保持一致（只有“启用”+ 开关）
          h('p', { class: 'mt-1 text-ui-sm/relaxed text-foreground-subtle' }, L.hrUsageDesc),
          ...(headroomRes.installed === false
            ? [h('div', { class: 'mt-2 flex items-center gap-2' },
                h('p', { class: 'min-w-0 flex-1 text-ui-sm text-amber-500' }, L.headroomBinMissing),
                hrInstallBinBtn)]
            : []),
          h('div', { class: 'mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-border p-2' },
            hrVersionLine, hrUp.state, hrUp.btn,
            h('div', { class: 'ml-auto shrink-0' }, hrSwitchRow)),
          h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            h('div', { class: 'flex flex-wrap items-center justify-between gap-2' },
              h('span', { class: 'text-ui-sm font-medium text-foreground' }, L.headroomStatusTitle),
              h('div', { class: 'flex items-center gap-1.5' },
                btnSmall(L.injectGoChain, () => { showProxySub('vendor'); switchTab('proxy'); }, 'shrink-0'),
                hrRefreshBtn, hrStartBtn, hrRestartBtn, hrStopBtn)),
            hrStatusLine,
            hrFacts,
            hrInstList,
            hrHintLine),
          h('div', {
            class: 'mt-2 rounded-xl border border-border p-1',
          },
            h('div', { class: 'flex items-center justify-between gap-2 rounded-lg p-2 transition-colors hover:bg-surface-hover' },
              h('span', { class: 'min-w-0 truncate text-ui-sm font-medium text-foreground', title: L.headroomBackendDesc }, L.headroomBackend),
              hrBackendSel),
            h('div', { class: 'flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg p-1.5 transition-colors hover:bg-surface-hover' },
              hrPowerBox,
              h('div', { class: 'ml-auto flex shrink-0 items-center gap-1.5' },
                h('span', { class: 'text-ui-xs font-medium text-foreground-subtle', title: L.headroomIntervalDesc }, L.headroomInterval),
                hrIntervalField.el,
                h('span', { class: 'w-4 text-ui-xs text-foreground-subtle' }, L.headroomSecUnit))),
            h('p', { class: 'px-2.5 pb-1.5 text-ui-xs/relaxed text-foreground-subtle' }, L.headroomPowerDesc),
            hrPwrHint),
          h('div', { class: 'mt-2 rounded-xl border border-border p-1' }, hrSerenaRow),
        );
      };
      renderHeadroomPane();

      // “任务名提示词”（位于“行为”标签页的二级标签）：新会话开始作答时 →
      // 按自定义供应商/提示词生成标题并按手动重命名写库。配置读写走 /title-gen
      //（存 zcodepro.json）；供应商下拉数据走 /title-gen/providers（与视觉代理
      // 同源，但只列 helper 能直连调用的条目）。
      // 结构性改动（开关/供应商/协议）即时保存，提示词与文本输入防抖保存。
      let titleGenCfg = titleGenRes.ok && titleGenRes.titleGen && typeof titleGenRes.titleGen === 'object'
        ? structuredClone(titleGenRes.titleGen) : null;
      const titleGenDefaultPrompt = titleGenRes.ok && typeof titleGenRes.defaultPrompt === 'string'
        ? titleGenRes.defaultPrompt : '';
      let titleGenSaveTimer = null;
      const persistTitleGen = async () => {
        const res = await rpc('/title-gen', { method: 'POST', body: { titleGen: titleGenCfg } });
        clearConfigCache();
        if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
        return res.ok;
      };
      const saveTitleGenSoon = () => {
        clearTimeout(titleGenSaveTimer);
        titleGenSaveTimer = setTimeout(() => { void persistTitleGen(); }, 500);
      };
      const renderTitleGenPane = () => {
        if (!titleGenCfg) {
          paneTitleGen.replaceChildren(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.titleGenShortDesc),
            h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.titleGenLoadFailed + ': ' + errText(titleGenRes)),
          );
          return;
        }
        const inputCls = 'h-8 w-full rounded-lg border border-border bg-input px-2.5 text-ui-sm text-foreground outline-none transition-shadow placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
        const field = (labelText, node) => h('label', { class: 'block min-w-0' },
          h('span', { class: 'mb-1 block text-ui-xs font-medium text-foreground-subtle' }, labelText), node);
        // 供应商 / 模型 / 地址密钥共用 provider-fields 的规则（详见该模块说明）。
        // 换供应商后重渲染：模型下拉换成新供应商的模型、地址字段按模式显隐；
        // 手动输入过的模型保留（不在新列表里时显示为“手动输入”项，是否改选
        // 由用户决定）
        const showInlineConn = isManualConn(titleGenCfg.provider, titleGenProviders);
        // 供应商 + 模型 + 思考级别走统一封装（与翻译页、视觉代理同一实现）
        const titleGenPmt = providerModelThinkingFields({
          providers: titleGenProviders,
          L,
          provider: titleGenCfg.provider || '',
          model: titleGenCfg.model || '',
          thinking: titleGenCfg.thinking || 'off',
          sessionInfo: translateSessionRes.ok ? translateSessionRes.session : null,
          withManual: true,
          labels: { provider: L.titleGenProvider, model: L.titleGenModel, thinking: L.translateThinking },
          onChange: (patch) => {
            titleGenCfg.provider = patch.provider;
            titleGenCfg.model = patch.model;
            titleGenCfg.thinking = patch.thinking;
            saveTitleGenSoon();
          },
          requestRender: () => { void persistTitleGen(); renderTitleGenPane(); },
        });
        // 接口地址 / API Key / 协议（显隐见上方 showInlineConn）：不跟随时由
        // 用户填写；供应商被删时展示保存的副本，仍可直连或改填
        const textIn = (value, onInput, { type = 'text', placeholder = '' } = {}) => {
          const n = h('input', { type, value: value || '', placeholder, class: inputCls });
          n.addEventListener('input', () => onInput(n.value));
          return n;
        };
        const formatSel = h('select', { class: inputCls },
          h('option', { value: 'anthropic' }, 'anthropic'),
          h('option', { value: 'openai' }, 'openai'));
        formatSel.value = titleGenCfg.format === 'openai' ? 'openai' : 'anthropic';
        formatSel.addEventListener('change', () => {
          titleGenCfg.format = formatSel.value;
          void persistTitleGen();
        });
        const inlineConnCard = h('div', {
          class: 'mt-2 grid grid-cols-1 gap-2 rounded-xl border border-border p-2 sm:grid-cols-3',
          style: showInlineConn ? '' : 'display:none',
        },
          field(L.titleGenBaseUrl, textIn(titleGenCfg.baseUrl, (v) => { titleGenCfg.baseUrl = v; saveTitleGenSoon(); }, { placeholder: 'https://…' })),
          field(L.titleGenApiKey, textIn(titleGenCfg.apiKey, (v) => { titleGenCfg.apiKey = v; saveTitleGenSoon(); }, { type: 'password' })),
          field(L.titleGenFormat, formatSel));
        // 提示词：留空 = 内置默认；“查看默认提示词”把默认值载入编辑框供修改
        const promptArea = h('textarea', {
          class: 'zcodepro-textarea zcodepro-textarea-sm', rows: '10',
          placeholder: L.titleGenPromptPlaceholder,
        });
        promptArea.value = titleGenCfg.prompt || '';
        promptArea.addEventListener('input', () => { titleGenCfg.prompt = promptArea.value; saveTitleGenSoon(); });
        // 测试：用示例首条消息实际生成一次（不写库），验证供应商/模型/提示词
        // 连通；示例文本随界面语言取对应版本
        const sampleLocale = uiLocale();
        const sampleText = sampleLocale === 'zh-CN'
          ? '帮我看下这个报错是什么原因：NullPointerException at com.example.OrderService.calculate(OrderService.java:87)'
          : sampleLocale === 'ja-JP'
            ? 'このエラーの原因を教えてください：NullPointerException at com.example.OrderService.calculate(OrderService.java:87)'
            : sampleLocale === 'ko-KR'
              ? '이 오류의 원인을 알려 주세요: NullPointerException at com.example.OrderService.calculate(OrderService.java:87)'
              : sampleLocale === 'ru-RU'
                ? 'Помогите понять причину этой ошибки: NullPointerException at com.example.OrderService.calculate(OrderService.java:87)'
                : 'Why does my Spring Boot app throw NullPointerException intermittently in OrderService.calculate?';
        const sampleInput = h('input', {
          type: 'text', class: inputCls + ' min-w-0 flex-1',
          value: sampleText,
        });
        let testBtn;
        const testState = h('span', { class: 'min-w-0 flex-1 truncate text-ui-xs/relaxed text-foreground-subtle' });
        testBtn = btnSmall(L.titleGenTest, async () => {
          testBtn.disabled = true;
          testBtn.textContent = L.titleGenTesting;
          testState.textContent = L.titleGenTesting;
          const res = await rpc('/title-gen/run', {
            method: 'POST',
            body: { text: sampleInput.value, test: true, locale: uiLocale() },
          });
          testBtn.disabled = false;
          testBtn.textContent = L.titleGenTest;
          if (res && res.ok) {
            testState.textContent = L.titleGenTestOk + res.title;
          } else {
            testState.textContent = (res && errText(res)) || L.titleGenTestFailed;
            testState.className = 'min-w-0 flex-1 truncate text-ui-xs/relaxed text-destructive';
          }
        }, 'shrink-0');
        paneTitleGen.replaceChildren(
          // 启用开关：小标题 + 描述在左，开关在右（与外观样式/状态栏同款）
          settingRow(L.titleGenEnabled, L.titleGenShortDesc, titleGenCfg.enabled === true, async () => {
            titleGenCfg.enabled = !(titleGenCfg.enabled === true);
            await persistTitleGen();
            renderTitleGenPane();
          }),
          // 供应商 + 模型 + 思考级别
          h('div', { class: 'mt-2 grid grid-cols-1 gap-2 rounded-xl border border-border p-2 sm:grid-cols-3' },
            ...titleGenPmt.fields),
          inlineConnCard,
          // 提示词 + 载入默认
          h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            h('div', { class: 'mb-1 flex items-center justify-between gap-2' },
              h('span', { class: 'text-ui-xs font-medium text-foreground-subtle' }, L.titleGenPrompt),
              btnSmall(L.titleGenPromptReset, () => {
                promptArea.value = titleGenDefaultPrompt;
                titleGenCfg.prompt = titleGenDefaultPrompt;
                void persistTitleGen();
                promptArea.focus();
              })),
            promptArea),
          // 手动重命名：任务行悬浮按钮 / 右键菜单两个入口的开关 + 起名素材轮数
          h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            h('div', { class: 'mb-1 text-ui-xs font-medium text-foreground-subtle' }, L.titleGenManual),
            settingRow(L.titleGenHoverBtn, L.titleGenHoverBtnDesc, titleGenCfg.hoverBtn !== false, () => {
              titleGenCfg.hoverBtn = !(titleGenCfg.hoverBtn !== false);
              void persistTitleGen();
              renderTitleGenPane();
            }),
            settingRow(L.titleGenMenuEntry, L.titleGenMenuEntryDesc, titleGenCfg.menuEntry !== false, () => {
              titleGenCfg.menuEntry = !(titleGenCfg.menuEntry !== false);
              void persistTitleGen();
              renderTitleGenPane();
            }),
            h('div', { class: 'flex items-center gap-2 rounded-lg p-1.5' },
              h('div', { class: 'min-w-0 flex-1' },
                h('div', { class: 'text-ui-sm font-medium text-foreground' }, L.titleGenRecentQa),
                h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle' }, L.titleGenRecentQaDesc)),
              numberField({
                value: Number.isFinite(Number(titleGenCfg.recentQa)) ? Number(titleGenCfg.recentQa) : 3,
                fallback: 3, min: 1, max: 20, step: 1,
                onCommit: (v) => { titleGenCfg.recentQa = v; saveTitleGenSoon(); },
              }).el)),
          // 测试（两行：输入框整行；说明 + 按钮一行。结果只显示在本区下方，
          // 不弹窗；从没对话过时的引导见 testState 错误文案）
          h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            sampleInput,
            h('div', { class: 'mt-2 flex items-center justify-between gap-2' },
              h('span', { class: 'min-w-0 text-ui-xs/relaxed text-foreground-subtle' }, L.testNoSessionHint),
              testBtn)),
          testState,
        );
      };
      renderTitleGenPane();

      // “提示词增强”（位于“行为”标签页的二级标签）：输入框“增强提示词”按钮的
      // 显示开关、供应商 + 模型 + 思考级别、提示词。配置读写走 /prompt-enhance
      //（存 zcodepro.json 的 promptEnhance 段）；供应商下拉数据与自动重命名同源。
      // 结构性改动即时保存，提示词防抖保存
      let peCfg = promptEnhanceRes.ok && promptEnhanceRes.promptEnhance && typeof promptEnhanceRes.promptEnhance === 'object'
        ? structuredClone(promptEnhanceRes.promptEnhance) : null;
      let peSaveTimer = null;
      const persistPe = async () => {
        const res = await rpc('/prompt-enhance', { method: 'POST', body: { promptEnhance: peCfg } });
        clearConfigCache();
        // 输入框里的按钮按显示开关立即出现或撤掉
        window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
        if (!res.ok) showToast(L.failed + ': ' + errText(res), 'error');
        return res.ok;
      };
      const savePeSoon = () => {
        clearTimeout(peSaveTimer);
        peSaveTimer = setTimeout(() => { void persistPe(); }, 500);
      };
      const renderPromptEnhancePane = () => {
        if (!peCfg) {
          panePromptEnhance.replaceChildren(
            h('p', { class: 'mt-3 text-ui-sm/relaxed text-foreground-subtle' }, L.peShortDesc),
            h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.peLoadFailed + ': ' + errText(promptEnhanceRes)),
          );
          return;
        }
        // 供应商 + 模型 + 思考级别走统一封装（与自动重命名同一实现）；只有“跟随
        // 当前会话”和具体供应商两项，不提供“不跟随（自填地址）”
        const pePmt = providerModelThinkingFields({
          providers: titleGenProviders,
          L,
          provider: peCfg.provider || '',
          model: peCfg.model || '',
          thinking: peCfg.thinking || 'off',
          sessionInfo: translateSessionRes.ok ? translateSessionRes.session : null,
          withManual: false,
          labels: { provider: L.titleGenProvider, model: L.titleGenModel, thinking: L.translateThinking },
          onChange: (patch) => {
            peCfg.provider = patch.provider;
            peCfg.model = patch.model;
            peCfg.thinking = patch.thinking;
            savePeSoon();
          },
          requestRender: () => { void persistPe(); renderPromptEnhancePane(); },
        });
        // 提示词：没有自己保存的那份时，输入框里直接显示内置默认提示词的全文（中文
        // 界面是中文那份，其余界面语言是英文那份），能看也能直接改。改过才存成自己
        // 的；留空、或和内置一字不差，都算继续用内置的，内置的更新会跟着变。
        // “使用默认提示词”丢掉自己存的那份，输入框恢复成内置全文
        const peDefaultPrompt = promptEnhanceRes.ok && typeof promptEnhanceRes.defaultPrompt === 'string'
          ? promptEnhanceRes.defaultPrompt : '';
        const pePromptArea = h('textarea', {
          class: 'zcodepro-textarea zcodepro-textarea-xl', rows: '24',
          placeholder: L.pePromptPlaceholder,
        });
        const peUsingDefault = !String(peCfg.prompt || '').trim();
        pePromptArea.value = peUsingDefault ? peDefaultPrompt : peCfg.prompt;
        // 输入框下一行写明现在用的是哪一份，输入时跟着变
        const pePromptState = h('div', { class: 'mt-1 text-ui-xs/relaxed text-foreground-subtle' },
          peUsingDefault ? L.peUsingDefault : L.peUsingCustom);
        pePromptArea.addEventListener('input', () => {
          peCfg.prompt = promptSettingFromInput(pePromptArea.value, peDefaultPrompt);
          pePromptState.textContent = peCfg.prompt ? L.peUsingCustom : L.peUsingDefault;
          savePeSoon();
        });
        panePromptEnhance.replaceChildren(
          // 显示开关：小标题 + 描述在左，开关在右（与外观样式/状态栏同款）
          settingRow(L.peShowButton, L.peShortDesc, peCfg.button !== false, async () => {
            peCfg.button = !(peCfg.button !== false);
            await persistPe();
            renderPromptEnhancePane();
          }),
          h('div', { class: 'mt-2 grid grid-cols-1 gap-2 rounded-xl border border-border p-2 sm:grid-cols-3' },
            ...pePmt.fields),
          h('div', { class: 'mt-2 rounded-xl border border-border p-2' },
            h('div', { class: 'mb-1 flex items-center justify-between gap-2' },
              h('span', { class: 'text-ui-xs font-medium text-foreground-subtle' }, L.titleGenPrompt),
              btnSmall(L.titleGenPromptReset, () => {
                pePromptArea.value = peDefaultPrompt;
                peCfg.prompt = '';
                void persistPe();
                pePromptState.textContent = L.peUsingDefault;
                pePromptArea.focus();
              })),
            pePromptArea,
            pePromptState),
        );
      };
      renderPromptEnhancePane();

      // —— auto-continue（自动继续）设置页：回合失败/截断自动继续的开关与文案，
      //    配置在 ~/.zcode/auto-continue.json。参数表见 ADR 0006——
      let acRes = null;
      let acCfg = null;
      let acSaveTimer = null;
      const persistAc = async () => {
        const res = await rpc('/auto-continue', { method: 'POST', body: { config: acCfg } });
        if (!res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return; }
        // 通知页面里的自动继续重新读配置：它把配置缓存 30 秒，不通知的话刚在设置里关掉的
        // 自动继续，接下来半分钟里还可能接着发“继续”
        window.dispatchEvent(new CustomEvent('zcodepro:config-changed'));
      };
      const saveAcSoon = () => {
        clearTimeout(acSaveTimer);
        acSaveTimer = setTimeout(() => { void persistAc(); }, 500);
      };
      const renderAutoContinue = () => {
        if (!acRes || !acRes.ok) {
          paneAutoContinue.replaceChildren(
            h('p', { class: 'text-ui-sm/relaxed text-foreground-subtle' }, L.acDesc),
            h('p', { class: 'mt-2 text-ui-sm text-destructive' }, L.acLoadFailed + (acRes ? ': ' + errText(acRes) : '')),
          );
          return;
        }
        if (!acCfg) {
          const raw = acRes.config && typeof acRes.config === 'object' ? acRes.config : {};
          const custom = raw.custom && typeof raw.custom === 'object' ? raw.custom : {};
          acCfg = {
            enabled: raw.enabled !== false,
            // 空的已保存值保持为空：改其它开关时不能把当前语言的默认提示词写进配置，
            // 否则之后切换语言就不会再跟随（运行时空值才取当前语言默认）
            continueText: typeof raw.continueText === 'string' && raw.continueText.trim() ? raw.continueText : '',
            // 自定义数字独立存着：切走再切回不被预设覆盖
            custom: {
              startSec: Number.isFinite(custom.startSec) ? custom.startSec : 30,
              factor: Number.isFinite(custom.factor) ? custom.factor : 1.2,
            },
            maxConsecutive: Number.isFinite(raw.maxConsecutive) ? raw.maxConsecutive : 5,
            stuckAfterMin: Number.isFinite(raw.stuckAfterMin) ? raw.stuckAfterMin : 30,
            // Start Plan 会话不在窗口里时自动切过去发、发完切回来：没存过按开
            inPageAutoSwitch: raw.inPageAutoSwitch !== false,
            inPageSwitchBack: raw.inPageSwitchBack !== false,
            switchCountdownSec: Number.isFinite(Number(raw.switchCountdownSec)) && Number(raw.switchCountdownSec) > 0 ? Number(raw.switchCountdownSec) : 15,
            resendAfterMin: Number.isFinite(Number(raw.resendAfterMin)) && Number(raw.resendAfterMin) > 0 ? Number(raw.resendAfterMin) : 5,
          };
        }
        // 每项独占一行：标题与说明在左，数值输入在右。step 支持小数（增长倍数 1.3）；
        // fallback 用当前值，空输入回落到现有值而不是最小值
        const numRow = (labelText, hint, value, min, max, commit, step = 1) => h('div', {
          class: 'flex items-center gap-2 p-2',
        },
          h('div', { class: 'min-w-0 flex-1' },
            h('div', { class: 'text-ui-sm font-medium text-foreground' }, labelText),
            hint ? h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle', title: hint }, hint) : null),
          h('div', { class: 'shrink-0' },
            numberField({
              value, fallback: value, min, max, step,
              onCommit: (v) => { commit(v); saveAcSoon(); },
            }).el));
        const area = h('textarea', { class: 'zcodepro-textarea zcodepro-textarea-sm', rows: '3', placeholder: L.acPrompt, title: L.acPrompt });
        area.value = acCfg.continueText || defaultContinueText(); // 空值显示当前语言默认，但保存时仍为空
        area.addEventListener('input', () => { acCfg.continueText = area.value; saveAcSoon(); });
        // 分组小标题（与外观页同一个样式）
        const section = (title) => h('div', { class: 'mt-3 mb-1.5 text-ui-xs font-medium text-foreground-subtle' }, title);

        const parts = [
          // 启用开关：小标题 + 描述在左，开关在右（与外观样式/状态栏同款）
          settingRow(L.acEnabled, L.acDesc, acCfg.enabled !== false, () => {
            acCfg.enabled = !(acCfg.enabled !== false);
            saveAcSoon();
            renderAutoContinue();
          }),
        ];
        // ZCode 的钩子总开关关着时，空回复续写不会生效（zcode-pro 只登记那一条命令，不动总开关）。
        // 自动继续开着才提示：关着的时候本来就不需要它
        if (acRes.hooksEnabled === false && acCfg.enabled !== false) {
          parts.push(h('p', { class: 'mt-2 text-ui-sm/relaxed text-destructive' }, L.acHooksOffHint));
        }
        // 总开关开着，但最近有会话跑完回合时这条钩子没有跟着运行：多半是登记变了之后会话进程
        // 还没重启（ZCode 只在会话进程启动时读一次钩子登记）。和上面一样，自动继续开着才提示
        if (acRes.hooksEnabled !== false && acRes.hookStale === true && acCfg.enabled !== false) {
          parts.push(h('p', { class: 'mt-2 text-ui-sm/relaxed text-amber-500' }, L.acHookStaleHint));
        }
        parts.push(
          h('div', { class: 'mt-3 rounded-xl border border-border p-2' },
            h('div', { class: 'mb-1 text-ui-xs font-medium text-foreground-subtle' }, L.acPrompt),
            area),
          h('div', { class: 'mt-2 divide-y divide-border rounded-xl border border-border' },
            numRow(L.acRetryDelay, L.acRetryDelayHint, acCfg.custom.startSec, 0, 3600, (v) => { acCfg.custom.startSec = v; }),
            numRow(L.acRetryFactor, L.acRetryFactorHint, acCfg.custom.factor, 1, 10, (v) => { acCfg.custom.factor = v; }, 0.1),
            numRow(L.acMaxConsecutive, L.acMaxConsecutiveHint, acCfg.maxConsecutive, 1, 20, (v) => { acCfg.maxConsecutive = v; }),
            numRow(L.acResendAfter, L.acResendAfterHint, acCfg.resendAfterMin, 1, 1440, (v) => { acCfg.resendAfterMin = v; })),
        );

        // 切到别的会话里发“继续”的那组设置（所有会话都适用）
        const switchRow = (labelText, hint, key) => settingRow(labelText, hint, acCfg[key] !== false, () => {
          acCfg[key] = !(acCfg[key] !== false);
          saveAcSoon();
          renderAutoContinue();
        });
        parts.push(
          section(L.acInPageGroup),
          h('div', { class: 'divide-y divide-border rounded-xl border border-border' },
            switchRow(L.acSwitchBack, L.acSwitchBackHint, 'inPageSwitchBack'),
            // 用户正用界面时切过去前的倒计时秒数（默认 15）
            numRow(L.acSwitchCountdown, L.acSwitchCountdownHint, acCfg.switchCountdownSec, 1, 300, (v) => { acCfg.switchCountdownSec = v; })),
        );

        // 无响应提醒单独成组：它只弹卡片不动手，和上面那些会动手的参数性质相反，
        // 摆在同一组里会被当成一套东西
        parts.push(
          section(L.acStallGroup),
          h('div', { class: 'divide-y divide-border rounded-xl border border-border' },
            numRow(L.acStuckAfterMin, L.acStuckAfterMinHint, acCfg.stuckAfterMin, 5, 720, (v) => { acCfg.stuckAfterMin = v; })),
        );

        paneAutoContinue.replaceChildren(...parts);
      };
      void (async () => {
        acRes = await rpc('/auto-continue');
        renderAutoContinue();
      })();

      // 标题固定在上方；标题下是侧边栏与正文并排，两者各自滚动
      const layout = h('div', { class: 'zcodepro-settings-layout' });
      content.insertBefore(layout, body);
      layout.append(sidebar, body);
      // 滚动条不滚动时隐藏，滚动时短暂显示滑块；停手约 0.8 秒后再隐藏
      const attachAutoHideScrollbar = (el) => {
        let hideTimer = null;
        el.addEventListener('scroll', () => {
          el.classList.add('zcodepro-scrolling');
          clearTimeout(hideTimer);
          hideTimer = setTimeout(() => el.classList.remove('zcodepro-scrolling'), 800);
        }, { passive: true });
      };
      attachAutoHideScrollbar(body);
      attachAutoHideScrollbar(sidebar);
      body.append(
        paneFeatures,
        paneShortcuts,
        paneAgents,
        paneStyles,
        panePet,
        panePerf,
        paneProxy,
        paneSync,
        paneTranslate,
        paneImport,
        panePlugins,
        paneDebug,
      );
      // 弹窗高度固定为“行为 → 运行时”页的内容高度：目前它是各页里最高的，
      // 切页时弹窗不跳动，也不按窗口比例留下一大片空白。量完后恢复各二级页
      // 原来的可见性，再由 switchTab 切到目标页。窗口比它矮时仍由 max-height 收住
      for (const [id, pane] of Object.entries(panes)) pane.style.display = id === 'agents' ? '' : 'none';
      for (const [pid, pane] of Object.entries(agentsSubPanes)) pane.style.display = pid === 'zcode' ? '' : 'none';
      // 先渲染侧边栏再量高度：helper 不可用时运行时页只剩一行报错，只量正文会把
      // 弹窗高度压成一小条；侧边栏有完整导航，能撑住可用高度
      renderTabs();
      // 临时放宽 max-height 量自然高度：窗口较矮时量到的是被夹住的值，
      // 写死后拉大窗口也不会恢复
      const baseMaxHeight = content.style.maxHeight;
      content.style.maxHeight = 'none';
      const fixedHeight = Math.round(content.getBoundingClientRect().height);
      content.style.maxHeight = baseMaxHeight;
      for (const [pid, pane] of Object.entries(agentsSubPanes)) pane.style.display = pid === agentsSubTab ? '' : 'none';
      // 用户拖过高度时 openDialog 已经恢复了保存的高度，这里只补默认高度
      if (fixedHeight > 0 && !content.style.height) content.style.height = fixedHeight + 'px';
      // 所有 pane 就绪后再切到目标页：pane 与二级 pane 的初始可见性都已在上面
      // 设好，此后 switchTab 只会调整显示，不会出现“内容区空白”
      switchTab(activeTab);
    },
  });
}
