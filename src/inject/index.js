// ZCode Pro 注入脚本入口（由 esbuild 打包为 dist/inject.js，launcher 拼上启动参数后注入页面）。
// 幂等守卫：同一启动器的重复注入（CDP 重连）只初始化一次；换了启动器（开发重载，
// token 每次启动随机生成）则让页面整页刷新，由新启动器注入唯一一份新代码。
import { observeRadixPopups, startLocaleResolver } from './core.js';
import { handleProjectMenu } from './features/project-menu.js';
import { handleFileMenu } from './features/file-menu.js';
import { startImageMenu } from './features/image-menu.js';
import { startSettingsEntry } from './features/settings-entry.js';
import { startAliasWatcher } from './features/alias.js';
import { startAliasMigrationWatcher } from './features/alias-migration.js';
import { startTaskOrderWatcher } from './features/task-order.js';
import { startSessionSwitch } from './features/session-switch.js';
import { startNewtabPanels } from './features/newtab-panels.js';
import { startStatusBar } from './features/status-bar.js';
import { startTurnUsage } from './features/turn-usage.js';
import { startTitleLock } from './features/title-lock.js';
import { startTitleGen } from './features/title-gen.js';
import { startAutoRename, handleTaskRowMenu } from './features/auto-rename.js';
import { startPromptEnhance } from './features/prompt-enhance.js';
import { startWsRunningSpin } from './features/ws-running.js';
import { startSubagentIcon } from './features/subagent-icon.js';
import { startIdleReclaim } from './features/idle-reclaim.js';
import { startSandboxReclaim } from './features/sandbox-reclaim.js';
import { startPluginCardRetry } from './features/plugin-card-retry.js';
import { startAutoContinue } from './features/auto-continue.js';
import { startToolbarIcons } from './features/toolbar-icons.js';
import { startPinnedCollapse } from './features/pinned-collapse.js';
import { startStyleAdjustments } from './features/styles.js';
import { startTheme } from './features/theme.js';
import { startTableCopy } from './features/table-copy.js';
import { startTableImage } from './features/table-image.js';
import { startTranslatePanel } from './features/translate-panel.js';
import { startQuickPrompt } from './features/quick-prompt.js';
import { startSelectionToolbarTranslate } from './features/selection-toolbar-translate.js';
import { startSessionLink } from './features/session-link.js';
import { startComposerProvider } from './features/composer-provider.js';
import { startComposerEditModel } from './features/composer-edit-model.js';
import { startProviderModels } from './features/provider-models.js';
import { startPluginUpdateCheck } from './features/plugin-updates.js';
import { startSelfUpdateCheck } from './features/self-updates.js';
import { startHrNotice } from './features/hr-notice.js';
import { startProxyChainNotice } from './features/proxy-chain-notice.js';
import { startPetState } from './features/pet-state.js';
import { ensureStyle } from './ui.js';

(function zcodeproInject() {
  if (typeof window === 'undefined') return;
  if (window.__zcodeproInjected) {
    // 已有实例在跑：bootstrap 里 token 相同 = 同一启动器的重复注入，跳过；
    // token 不同（或旧版脚本没记 token）= 开发重载换了个启动器 → 刷新页面接管
    const boot = window.__ZCODEPRO__ || {};
    const sameGeneration = window.__zcodeproBootedToken && boot.token
      && window.__zcodeproBootedToken === boot.token;
    if (!sameGeneration) {
      // 换代刷新限次（记在 sessionStorage，跨刷新存活）：两个不同 token 的注入器
      // 互相看对方不顺眼时，30 秒内最多刷 2 次，别进无限刷新
      const key = 'zcodeproReloadLog';
      let log = [];
      try { log = JSON.parse(sessionStorage.getItem(key) || '[]'); } catch { /* ignore */ }
      if (!Array.isArray(log)) log = [];
      log = log.filter((ts) => Date.now() - ts < 30000);
      if (log.length < 2) {
        try { sessionStorage.setItem(key, JSON.stringify([...log, Date.now()])); } catch { /* ignore */ }
        location.reload();
      }
    }
    return;
  }
  window.__zcodeproInjected = true;
  window.__zcodeproBootedToken = (window.__ZCODEPRO__ || {}).token || '';

  // 尽早取回系统语言（异步 IPC）：system 偏好下 macOS 的 navigator.language 可能与
  // 实际不符；start() 里会再调一次，覆盖 preload 桥未就绪的情况
  try { startLocaleResolver(); } catch { /* ignore */ }

  // 注意：本脚本可能在 document start 阶段执行（head 尚未就绪），
  // 因此所有 DOM 操作都推迟到 DOMContentLoaded 之后。
  const start = () => {
    ensureStyle();
    try { startLocaleResolver(); } catch { /* ignore */ }
    observeRadixPopups((content) => {
      try { handleProjectMenu(content); } catch { /* 单个功能失败不影响其他 */ }
      try { handleFileMenu(content); } catch { /* ignore */ }
      try { handleTaskRowMenu(content); } catch { /* ignore */ }
    });
    try { void startAliasWatcher(); } catch { /* ignore */ }
    // 别名迁移弹窗（3.16.1+ 且仍有存量别名时才动作），内部自带等待与窗口聚焦判断
    try { startAliasMigrationWatcher(); } catch { /* ignore */ }
    try { startTaskOrderWatcher(); } catch { /* ignore */ }
    try { startSessionSwitch(); } catch { /* ignore */ }
    try { startTitleLock(); } catch { /* ignore */ }
    try { startTitleGen(); } catch { /* ignore */ }
    try { startAutoRename(); } catch { /* ignore */ }
    try { startPromptEnhance(); } catch { /* ignore */ }
    try { startImageMenu(); } catch { /* ignore */ }
    try { startWsRunningSpin(); } catch { /* ignore */ }
    try { startSubagentIcon(); } catch { /* ignore */ }
    try { startIdleReclaim(); } catch { /* ignore */ }
    try { startSandboxReclaim(); } catch { /* ignore */ }
    try { startPluginCardRetry(); } catch { /* ignore */ }
    try { startAutoContinue(); } catch { /* ignore */ }
    try { startToolbarIcons(); } catch { /* ignore */ }
    try { startNewtabPanels(); } catch { /* ignore */ }
    try { startStatusBar(); } catch { /* ignore */ }
    try { startTurnUsage(); } catch { /* ignore */ }
    try { startPinnedCollapse(); } catch { /* ignore */ }
    try { startStyleAdjustments(); } catch { /* ignore */ }
    try { startTheme(); } catch { /* ignore */ }
    try { startTableCopy(); } catch { /* ignore */ }
    try { startTableImage(); } catch { /* ignore */ }
    try { startTranslatePanel(); } catch { /* ignore */ }
    try { startQuickPrompt(); } catch { /* ignore */ }
    try { startSelectionToolbarTranslate(); } catch { /* ignore */ }
    try { startSessionLink(); } catch { /* ignore */ }
    try { startComposerProvider(); } catch { /* ignore */ }
    try { startComposerEditModel(); } catch { /* ignore */ }
    // 官方“添加模型 / 编辑模型配置”弹窗里的“获取供应商模型”按钮
    try { startProviderModels(); } catch { /* ignore */ }
    try { startSettingsEntry(); } catch { /* ignore */ }
    // headroom 供应商登记提示：首轮立即查，有问题才弹右下角卡片
    try { startHrNotice(); } catch { /* ignore */ }
    // 代理链改造的迁移说明：升级后第一次打开时弹一次，说明配置被重置
    try { startProxyChainNotice(); } catch { /* ignore */ }
    // 桌面宠物：上报活跃会话/等待确认会话，接收“打开桌面宠物设置”指令
    try { startPetState(); } catch { /* ignore */ }
    // 插件更新检查慢（可能 git pull），异步进行，不阻塞其他功能
    try { void startPluginUpdateCheck(); } catch { /* ignore */ }
    // ZCode Pro 自身更新检查同样异步进行
    try { void startSelfUpdateCheck(); } catch { /* ignore */ }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => start(), { once: true });
  } else {
    start();
  }
})();
