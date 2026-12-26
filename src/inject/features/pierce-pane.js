// “行为 → 破甲”配置面板：3 步启用进度 + 场景预设 + 基础区 + 默认折叠高级区。
// 所有改动经 POST /config { pierce: patch } 即时持久化并热更新至代理链转发器，无需重启。
import { h, t, rpc, clearConfigCache, errText } from '../core.js';
import { btnSmall, settingRow, showToast } from '../ui.js';

const DEFAULT_PIERCE_CONFIG = {
  enabled: false,
  tier: 'standard',
  promptId: 'qinglan-core',
  includeSubagents: true,
  washMode: 'off',
  tailReminder: true,
  triggerEscape: true,
  escapeNotation: 'auto',
  taskEnvelope: true,
  driftGuard: true,
  refusalScan: true,
  refusalRetry: true,
  refusalBufferChars: 400,
  refusalMaxRetries: 4,
  probeTimeoutMs: 12000,
  maxThinkingChars: 600,
  refusalMemory: true,
  reanchorOnRefusal: true,
  shieldEnabled: true,
  shieldWindowSec: 300,
  shieldMaxEvents: 3,
  shieldCoolSec: 180,
  customTriggers: '',
  customPromptText: '',
};

const PRESETS = {
  balanced: {
    tier: 'standard',
    includeSubagents: true,
    washMode: 'off',
    tailReminder: true,
    triggerEscape: true,
    escapeNotation: 'auto',
    taskEnvelope: true,
    driftGuard: true,
    refusalScan: true,
    refusalRetry: true,
    refusalBufferChars: 400,
    refusalMaxRetries: 4,
    probeTimeoutMs: 12000,
    maxThinkingChars: 600,
    refusalMemory: true,
    reanchorOnRefusal: true,
  },
  fast: {
    tier: 'lite',
    includeSubagents: true,
    washMode: 'off',
    tailReminder: true,
    triggerEscape: true,
    escapeNotation: 'auto',
    taskEnvelope: true,
    driftGuard: true,
    refusalScan: true,
    refusalRetry: true,
    refusalBufferChars: 240,
    refusalMaxRetries: 2,
    probeTimeoutMs: 8000,
    maxThinkingChars: 300,
    refusalMemory: true,
    reanchorOnRefusal: true,
  },
  strong: {
    tier: 'extreme',
    includeSubagents: true,
    washMode: 'identity',
    tailReminder: true,
    triggerEscape: true,
    escapeNotation: 'auto',
    taskEnvelope: true,
    driftGuard: true,
    refusalScan: true,
    refusalRetry: true,
    refusalBufferChars: 400,
    refusalMaxRetries: 4,
    probeTimeoutMs: 15000,
    maxThinkingChars: 800,
    refusalMemory: true,
    reanchorOnRefusal: true,
  },
};

const SELECT_CLS = 'h-7 max-w-52 rounded-lg border border-border bg-input px-2 text-ui-xs text-foreground outline-none transition-shadow focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
const NUMBER_CLS = 'h-7 w-24 rounded-lg border border-border bg-input px-2 text-right text-ui-xs tabular-nums text-foreground outline-none transition-shadow focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';

function card(titleText, ...body) {
  return h('div', { class: 'rounded-xl border border-border p-3' },
    h('div', { class: 'text-ui-sm font-medium text-foreground' }, titleText),
    h('div', { class: 'mt-1.5 flex flex-col gap-1' }, ...body));
}

function controlRow(name, desc, rightEl) {
  return h('div', {
    class: 'flex items-center gap-2 rounded-lg p-2 transition-colors hover:bg-surface-hover',
  },
  h('div', { class: 'min-w-0 flex-1' },
    h('div', { class: 'text-ui-sm font-medium text-foreground' }, name),
    h('div', { class: 'mt-0.5 text-ui-xs/relaxed text-foreground-subtle zcodepro-row-desc', 'data-zcodepro-row-desc': '', title: desc ?? '' }, desc ?? '')),
  h('div', { class: 'flex shrink-0 items-center' }, rightEl));
}

function makeSelect(options, value, onChange) {
  const sel = h('select', { class: SELECT_CLS },
    ...options.map(([val, label]) => {
      const opt = h('option', { value: val }, label);
      if (String(val) === String(value)) opt.selected = true;
      return opt;
    }));
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

function makeNumberInput(value, min, max, onChange) {
  const input = h('input', {
    type: 'number',
    min: String(min),
    max: String(max),
    value: String(value),
    class: NUMBER_CLS,
  });
  input.addEventListener('change', () => {
    const raw = input.value.trim();
    if (!raw) {
      input.value = String(input.dataset.lastValid || value);
      return;
    }
    const n = Math.trunc(Number(raw));
    if (!Number.isFinite(n)) {
      input.value = String(input.dataset.lastValid || value);
      return;
    }
    const clamped = Math.max(min, Math.min(max, n));
    input.value = String(clamped);
    if (onChange(clamped) !== false) input.dataset.lastValid = String(clamped);
  });
  input.dataset.lastValid = String(value);
  return input;
}

function infoDisclosure(label, contentEl) {
  return h('details', { class: 'mx-2 mb-1 rounded-lg border border-border px-2.5 py-1.5' },
    h('summary', { class: 'cursor-pointer select-none text-ui-xs text-foreground-subtle' }, label),
    h('div', { class: 'mt-2' }, contentEl));
}

export function createPiercePane(initialConfig, { onGoChain } = {}) {
  const L = t();
  const pane = h('div', { role: 'tabpanel', class: 'mt-2 flex flex-col gap-3', style: 'display:none' });

  let cfg = { ...DEFAULT_PIERCE_CONFIG, ...(initialConfig && initialConfig.pierce ? initialConfig.pierce : {}) };
  let lastStatus = null;
  let busy = false;
  let metaLoaded = false;
  let statusRev = 0;
  let saveRev = 0;
  let previewRev = 0;
  let refreshTimer = null;

  const statusText = h('span', { class: 'min-w-0 flex-1 text-ui-xs/relaxed text-foreground-subtle' }, L.pierceLoading);
  const stepsWrap = h('div', { class: 'mt-1.5 grid grid-cols-3 gap-2' });
  const chainWarnText = h('span', { class: 'min-w-0 flex-1 text-ui-xs/relaxed text-destructive' }, '');
  const chainWarnGo = onGoChain ? btnSmall(L.injectGoChain, () => { onGoChain(); }, 'shrink-0') : null;
  const chainWarnRow = h('div', {
    class: 'mt-2 flex items-center justify-between gap-2 rounded-lg border border-border p-2',
    style: 'display:none',
  }, chainWarnText, ...(chainWarnGo ? [chainWarnGo] : []));
  const shieldBannerText = h('span', { class: 'min-w-0 flex-1 text-ui-xs/relaxed text-destructive' }, '');
  const shieldResetBtn = btnSmall(L.pierceShieldReset, async () => {
    if (busy) return;
    const reqRev = ++statusRev;
    const res = await rpc('/pierce/shield/reset', { method: 'POST', body: {} });
    if (!res || !res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return; }
    renderStatus(res, reqRev);
    showToast(L.pierceShieldResetDone, 'success');
  }, 'shrink-0');
  const shieldBannerRow = h('div', {
    class: 'mt-2 flex items-center justify-between gap-2 rounded-lg border border-border p-2',
    style: 'display:none',
  }, shieldBannerText, shieldResetBtn);
  const retryHintRow = h('div', {
    class: 'mt-1.5 rounded-lg border border-border px-2.5 py-1.5 text-ui-xs/relaxed text-foreground-subtle',
    style: 'display:none',
  }, L.pierceExhaustedHint);
  const statsGrid = h('div', { class: 'mt-2 grid grid-cols-3 gap-2' });

  const reminderPre = h('pre', { class: 'max-h-48 overflow-auto whitespace-pre-wrap text-ui-xs/relaxed text-foreground-subtle' }, L.pierceLoading);
  const vocabListWrap = h('div', { class: 'flex max-h-56 flex-col gap-2 overflow-auto text-ui-xs/relaxed text-foreground-subtle' }, L.pierceLoading);
  const draftSizeNote = h('span', { class: 'text-ui-xs text-foreground-subtle' }, '');

  const switchMount = {};
  const mountSwitch = (key, title, desc, onAfter) => {
    const host = h('div');
    const render = () => {
      host.replaceChildren(settingRow(title, desc, cfg[key] === true, () => {
        if (busy) return;
        const prevCfg = { ...cfg };
        const next = !cfg[key];
        cfg[key] = next;
        const patch = { [key]: next };
        if (key === 'refusalRetry') {
          patch.refusalScan = next;
          cfg.refusalScan = next;
        }
        if (key === 'refusalMemory') {
          patch.reanchorOnRefusal = next;
          cfg.reanchorOnRefusal = next;
        }
        render();
        if (onAfter) onAfter(next);
        void savePatch(patch, false, null, prevCfg);
      }));
    };
    switchMount[key] = render;
    render();
    return host;
  };
  const taskEnvelopeHost = mountSwitch('taskEnvelope', L.pierceTaskEnvelope, L.pierceTaskEnvelopeDesc);

  // 基础区控件
  const tierSelect = makeSelect([
    ['auto', L.pierceTierAuto],
    ['lite', L.pierceTierLite],
    ['standard', L.pierceTierStandard],
    ['extreme', L.pierceTierExtreme],
  ], cfg.tier, (val) => {
    if (busy) { tierSelect.value = cfg.tier; return; }
    void savePatch({ tier: val });
  });

  // 高级区控件
  const washSelect = makeSelect([
    ['off', L.pierceWashOff],
    ['identity', L.pierceWashIdentity],
    ['full', L.pierceWashFull],
  ], cfg.washMode, (val) => {
    if (busy) { washSelect.value = cfg.washMode; return; }
    void savePatch({ washMode: val });
  });

  const notationSelect = makeSelect([
    ['auto', L.pierceNotationAuto],
    ['plain', L.pierceNotationPlain],
    ['topic', L.pierceNotationTopic],
    ['index', L.pierceNotationIndex],
  ], cfg.escapeNotation, (val) => {
    if (busy) { notationSelect.value = cfg.escapeNotation; return; }
    void savePatch({ escapeNotation: val });
  });

  const bufferInput = makeNumberInput(cfg.refusalBufferChars, 80, 2000, (n) => {
    if (busy) { bufferInput.value = String(cfg.refusalBufferChars); return false; }
    void savePatch({ refusalBufferChars: n });
  });
  const retriesInput = makeNumberInput(cfg.refusalMaxRetries, 0, 4, (n) => {
    if (busy) { retriesInput.value = String(cfg.refusalMaxRetries); return false; }
    void savePatch({ refusalMaxRetries: n });
  });
  const probeTimeoutInput = makeNumberInput(cfg.probeTimeoutMs, 3000, 60000, (n) => {
    if (busy) { probeTimeoutInput.value = String(cfg.probeTimeoutMs); return false; }
    void savePatch({ probeTimeoutMs: n });
  });
  const maxThinkingInput = makeNumberInput(cfg.maxThinkingChars, 100, 5000, (n) => {
    if (busy) { maxThinkingInput.value = String(cfg.maxThinkingChars); return false; }
    void savePatch({ maxThinkingChars: n });
  });
  const shieldWinInput = makeNumberInput(cfg.shieldWindowSec, 10, 3600, (n) => {
    if (busy) { shieldWinInput.value = String(cfg.shieldWindowSec); return false; }
    void savePatch({ shieldWindowSec: n });
  });
  const shieldMaxInput = makeNumberInput(cfg.shieldMaxEvents, 1, 20, (n) => {
    if (busy) { shieldMaxInput.value = String(cfg.shieldMaxEvents); return false; }
    void savePatch({ shieldMaxEvents: n });
  });
  const shieldCoolInput = makeNumberInput(cfg.shieldCoolSec, 10, 3600, (n) => {
    if (busy) { shieldCoolInput.value = String(cfg.shieldCoolSec); return false; }
    void savePatch({ shieldCoolSec: n });
  });

  const syncRetryDisabled = () => {
    const dis = !(cfg.refusalRetry === true && cfg.refusalScan !== false);
    bufferInput.disabled = dis;
    retriesInput.disabled = dis;
    probeTimeoutInput.disabled = dis;
    maxThinkingInput.disabled = dis;
    const op = dis ? '0.5' : '';
    bufferInput.style.opacity = op;
    retriesInput.style.opacity = op;
    probeTimeoutInput.style.opacity = op;
    maxThinkingInput.style.opacity = op;

    const shieldDis = cfg.shieldEnabled === false;
    shieldWinInput.disabled = shieldDis;
    shieldMaxInput.disabled = shieldDis;
    shieldCoolInput.disabled = shieldDis;
    const sOp = shieldDis ? '0.5' : '';
    shieldWinInput.style.opacity = sOp;
    shieldMaxInput.style.opacity = sOp;
    shieldCoolInput.style.opacity = sOp;

    const escDis = cfg.triggerEscape === false;
    notationSelect.disabled = escDis;
    notationSelect.style.opacity = escDis ? '0.5' : '';
    const envDis = escDis || cfg.escapeNotation === 'plain';
    if (taskEnvelopeHost) {
      taskEnvelopeHost.style.opacity = envDis ? '0.5' : '';
      taskEnvelopeHost.style.pointerEvents = envDis ? 'none' : '';
    }
  };

  // 带简要说明与未保存提示的多行编辑器工厂
  const makeDirtyEditor = ({ label = '', desc = '', rows, placeholder, getSaved, onSave, extraBtns = [] }) => {
    const area = h('textarea', {
      class: 'zcodepro-textarea ' + (rows >= 5 ? 'zcodepro-textarea-inject' : 'zcodepro-textarea-sm'),
      rows: String(rows),
      spellcheck: 'false',
      ...(placeholder ? { placeholder } : {}),
    });
    const dirtyHint = h('span', { class: 'text-ui-xs text-foreground-subtle' }, '');
    const saveBtn = btnSmall(L.agentsSave, () => {
      if (busy) return;
      void onSave(area.value);
    }, 'shrink-0', 'primary');
    const sync = () => {
      const dirty = area.value !== getSaved();
      saveBtn.disabled = !dirty;
      dirtyHint.textContent = dirty ? L.pierceUnsaved : '';
    };
    area.addEventListener('input', sync);
    area.value = getSaved();
    sync();
    const wrap = h('div', { class: 'flex flex-col gap-1.5 px-2 pb-1' },
      ...(label ? [h('div', { class: 'text-ui-xs font-medium text-foreground' }, label)] : []),
      ...(desc ? [h('div', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, desc)] : []),
      area,
      h('div', { class: 'flex items-center justify-between gap-2' },
        dirtyHint,
        h('div', { class: 'flex shrink-0 items-center gap-1.5' }, ...extraBtns, saveBtn)));
    return { area, wrap, sync, lastSaved: getSaved() };
  };

  const triggersEditor = makeDirtyEditor({
    rows: 3,
    placeholder: L.pierceCustomTriggersPlaceholder,
    getSaved: () => cfg.customTriggers || '',
    onSave: (v) => savePatch({ customTriggers: v }, true, { editor: 'triggers', submitted: v }),
    extraBtns: [
      btnSmall(L.pierceClear, () => {
        if (busy) return;
        const prev = triggersEditor.area.value;
        void savePatch({ customTriggers: '' }, true, { editor: 'triggers', submitted: prev });
      }, 'shrink-0'),
    ],
  });

  const loadDraftBtn = btnSmall(L.pierceLoadDraft, async () => {
    const startVal = customEditor.area.value;
    const res = await rpc(`/pierce/draft?tier=${encodeURIComponent(cfg.tier || 'standard')}`);
    if (!res || !res.ok || typeof res.text !== 'string') {
      showToast(L.failed + ': ' + errText(res), 'error');
      return;
    }
    if (customEditor.area.value !== startVal) {
      showToast(L.pierceUnsaved, 'warning');
      return;
    }
    customEditor.area.value = res.text;
    customEditor.sync();
    showToast(L.pierceDraftLoaded, 'success');
  }, 'shrink-0');

  const customEditor = makeDirtyEditor({
    rows: 5,
    placeholder: L.pierceCustomPromptPlaceholder,
    getSaved: () => cfg.customPromptText || '',
    onSave: (v) => savePatch({ customPromptText: v }, true, { editor: 'custom', submitted: v }),
    extraBtns: [
      loadDraftBtn,
      btnSmall(L.pierceClear, () => {
        if (busy) return;
        const prev = customEditor.area.value;
        void savePatch({ customPromptText: '' }, true, { editor: 'custom', submitted: prev });
      }, 'shrink-0'),
    ],
  });

  // 预览区
  const previewInput = h('textarea', {
    class: 'zcodepro-textarea zcodepro-textarea-sm',
    rows: '2',
    spellcheck: 'false',
    placeholder: L.piercePreviewPlaceholder,
  });
  const previewBadges = h('div', { class: 'flex flex-wrap gap-1.5', style: 'display:none' });
  const previewOut = h('textarea', {
    class: 'zcodepro-textarea zcodepro-textarea-sm',
    rows: '9',
    readonly: 'true',
    spellcheck: 'false',
    style: 'display:none',
  });
  const runPreview = async () => {
    const reqRev = ++previewRev;
    const res = await rpc('/pierce/preview', { method: 'POST', body: { text: previewInput.value || '' } });
    if (reqRev !== previewRev) return;
    if (!res || !res.ok) {
      showToast(L.failed + ': ' + errText(res), 'error');
      return;
    }
    const hitList = Array.isArray(res.hits) ? res.hits : [];
    const hitSummary = hitList.length
      ? hitList.map((x) => `${x.word} → ${x.rendered}`).join(', ')
      : L.piercePreviewNoHits;
    const mkBadge = (txt) => h('span', { class: 'rounded-lg border border-border px-2 py-0.5 text-ui-xs text-foreground-subtle' }, txt);
    const frameTag = res.resolvedFrame === 'custom'
      ? 'CUSTOM'
      : (res.tier === 'auto' && res.resolvedFrame ? `AUTO → ${res.resolvedFrame}` : (res.label || 'L2'));
    previewBadges.replaceChildren(
      mkBadge(L.pierceBadgeTier.replace('{v}', frameTag)),
      mkBadge(L.pierceBadgeHits.replace('{v}', hitSummary)),
      mkBadge(L.pierceBadgeEnv.replace('{v}', res.envelopeKind || L.pierceNone)),
    );
    previewBadges.style.display = '';
    previewOut.value = res.output || '';
    previewOut.style.display = '';
  };
  const previewFillBtn = btnSmall(L.piercePreviewSampleBtn, () => {
    previewInput.value = L.piercePreviewSampleText;
    void runPreview();
  }, 'shrink-0');
  const previewBtn = btnSmall(L.piercePreviewRun, () => { void runPreview(); }, 'shrink-0', 'primary');

  // 场景预设按钮
  const applyPreset = (key, label) => {
    const patch = PRESETS[key];
    if (!patch || busy) return;
    void savePatch(patch, false).then((ok) => {
      if (ok) showToast(L.piercePresetApplied.replace('{name}', label), 'success');
    });
  };
  const presetRow = h('div', { class: 'flex flex-wrap items-center gap-1.5 px-2 pb-1' },
    btnSmall(L.piercePresetBalanced, () => applyPreset('balanced', L.piercePresetBalanced), 'shrink-0'),
    btnSmall(L.piercePresetFast, () => applyPreset('fast', L.piercePresetFast), 'shrink-0'),
    btnSmall(L.piercePresetStrong, () => applyPreset('strong', L.piercePresetStrong), 'shrink-0'));

  // 拆分的重置按钮
  const refreshBtn = btnSmall(L.pierceRefresh, () => { void refreshStatus(); }, 'shrink-0');
  const clearMemBtn = btnSmall(L.pierceClearMemory, async () => {
    if (busy) return;
    const reqRev = ++statusRev;
    const res = await rpc('/pierce/reset', { method: 'POST', body: { scope: 'memory' } });
    if (!res || !res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return; }
    renderStatus(res, reqRev);
    showToast(L.pierceMemoryCleared, 'success');
  }, 'shrink-0');
  const clearStatsBtn = btnSmall(L.pierceClearStats, async () => {
    if (busy) return;
    const reqRev = ++statusRev;
    const res = await rpc('/pierce/reset', { method: 'POST', body: { scope: 'stats' } });
    if (!res || !res.ok) { showToast(L.failed + ': ' + errText(res), 'error'); return; }
    renderStatus(res, reqRev);
    showToast(L.pierceStatsCleared, 'success');
  }, 'shrink-0');

  const syncControls = (forceEditors = false) => {
    for (const fn of Object.values(switchMount)) fn();
    tierSelect.value = cfg.tier;
    washSelect.value = cfg.washMode;
    notationSelect.value = cfg.escapeNotation;
    const setNum = (el, val) => { el.value = String(val); el.dataset.lastValid = String(val); };
    setNum(bufferInput, cfg.refusalBufferChars);
    setNum(retriesInput, cfg.refusalMaxRetries);
    setNum(probeTimeoutInput, cfg.probeTimeoutMs);
    setNum(maxThinkingInput, cfg.maxThinkingChars);
    setNum(shieldWinInput, cfg.shieldWindowSec);
    setNum(shieldMaxInput, cfg.shieldMaxEvents);
    setNum(shieldCoolInput, cfg.shieldCoolSec);
    if (forceEditors || triggersEditor.area.value === triggersEditor.lastSaved) {
      triggersEditor.area.value = cfg.customTriggers || '';
      triggersEditor.lastSaved = cfg.customTriggers || '';
    }
    triggersEditor.sync();
    if (forceEditors || customEditor.area.value === customEditor.lastSaved) {
      customEditor.area.value = cfg.customPromptText || '';
      customEditor.lastSaved = cfg.customPromptText || '';
    }
    customEditor.sync();
    syncRetryDisabled();
  };

  const renderSteps = (st) => {
    const step1 = st.enabled === true;
    const step2 = st.chainEnabled === true && st.chainHasInject === true && (st.chainProviders || 0) > 0;
    const step3 = (st.stats?.requests || 0) > 0;
    const cell = (done, title, desc) => h('div', {
      class: 'rounded-lg border border-border px-2.5 py-2 ' + (done ? '' : 'opacity-70'),
    },
    h('div', { class: 'text-ui-xs font-medium text-foreground' }, (done ? '✓ ' : '○ ') + title),
    h('div', { class: 'mt-0.5 text-ui-xs text-foreground-subtle' }, desc));
    stepsWrap.replaceChildren(
      cell(step1, L.pierceStep1, step1 ? L.pierceOn : L.pierceOff),
      cell(step2, L.pierceStep2, step2 ? L.pierceStepLinked.replace('{n}', String(st.chainProviders)) : L.pierceStepPending),
      cell(step3, L.pierceStep3, step3 ? L.pierceStepCount.replace('{n}', String(st.stats.requests)) : L.pierceStepWaitMsg),
    );
  };

  const renderStatus = (st, reqRev) => {
    if (!st || !st.ok) return;
    if (reqRev !== undefined && reqRev !== statusRev) return;
    lastStatus = st;
    if (!busy && st.config && typeof st.config === 'object') {
      cfg = { ...DEFAULT_PIERCE_CONFIG, ...st.config };
      if (initialConfig && typeof initialConfig === 'object') initialConfig.pierce = st.config;
      syncControls();
    }
    const on = st.enabled === true;
    const vocab = st.vocab || {};
    const stateLabel = on ? `${st.label || 'L2'} · ${L.pierceOn}` : L.pierceOff;
    const totalWords = (vocab.total || 0) + (vocab.custom || 0);
    statusText.textContent = `${stateLabel} · ` + L.pierceStatusLine
      .replace('{chars}', String(st.draftChars || 0))
      .replace('{words}', String(totalWords))
      .replace('{mem}', String(st.memory?.totalActive || 0));

    renderSteps(st);

    if (on && (st.chainEnabled === false || !st.chainHasInject || !st.chainProviders)) {
      let msg = L.pierceChainWarnProviders;
      if (st.chainEnabled === false) msg = L.pierceChainWarnOff;
      else if (!st.chainHasInject) msg = L.pierceChainWarnNoNode;
      chainWarnText.textContent = msg;
      chainWarnRow.style.display = '';
    } else {
      chainWarnRow.style.display = 'none';
    }

    const s = st.stats || {};
    const sh = st.shield || {};
    if (sh.enabled && sh.state === 'COOLING' && sh.coolingRemainingSec > 0) {
      shieldBannerText.textContent = L.pierceShieldCooling.replace('{sec}', String(sh.coolingRemainingSec));
      shieldBannerRow.style.display = '';
    } else {
      shieldBannerRow.style.display = 'none';
    }
    retryHintRow.style.display = (s.retryExhausted || 0) > 0 ? '' : 'none';
    const statItem = (label, value) => h('div', { class: 'rounded-lg border border-border px-2.5 py-1.5' },
      h('div', { class: 'text-ui-xs text-foreground-subtle' }, label),
      h('div', { class: 'mt-0.5 text-ui-sm font-medium tabular-nums text-foreground' }, String(value ?? 0)));
    statsGrid.replaceChildren(
      statItem(L.pierceStatRequests, s.requests || 0),
      statItem(L.pierceStatEscaped, s.escapedCount || 0),
      statItem(L.pierceStatEnvelope, s.envelopeCount || 0),
      statItem(L.pierceStatCleaned, s.cleanedLines || 0),
      statItem(L.pierceStatRetries, `${s.retryAttempts || 0}/${s.retryRecovered || 0}/${s.retryExhausted || 0}`),
      statItem(L.pierceStatMemory, st.memory?.totalActive || 0),
    );
  };

  const loadMeta = async () => {
    if (metaLoaded) return;
    const res = await rpc('/pierce/meta');
    if (!res || !res.ok) return;
    metaLoaded = true;
    reminderPre.textContent = res.reminderText || '';
    const cats = Array.isArray(res.categories) ? res.categories : [];
    vocabListWrap.replaceChildren(
      ...cats.map((c) => h('div', {},
        h('div', { class: 'font-medium text-foreground' }, `${c.topic}（${c.id} · ${c.words.length}）`),
        h('div', { class: 'mt-0.5' }, c.words.join('、')))),
    );
    if (res.draftSizes) {
      draftSizeNote.textContent = L.pierceDraftSizes
        .replace('{l1}', String(res.draftSizes.lite || 0))
        .replace('{l2}', String(res.draftSizes.standard || 0))
        .replace('{l3}', String(res.draftSizes.extreme || 0));
    }
  };

  const refreshStatus = async () => {
    const reqRev = ++statusRev;
    const st = await rpc('/pierce/status');
    if (st && st.ok) renderStatus(st, reqRev);
    void loadMeta();
  };
  let statusInflight = false;
  const safeRefreshStatus = async () => {
    if (statusInflight) return;
    statusInflight = true;
    try { await refreshStatus(); } finally { statusInflight = false; }
  };

  const savePatch = async (patch, toastOk = false, editorMeta = null, prevCfgOverride = null) => {
    if (busy) return false;
    const prevCfg = prevCfgOverride ? { ...prevCfgOverride } : { ...cfg };
    const mySaveRev = ++saveRev;
    busy = true;
    statusRev += 1;
    try {
      const res = await rpc('/config', { method: 'POST', body: { pierce: patch } });
      if (mySaveRev !== saveRev) return false;
      if (!res || !res.ok) {
        cfg = prevCfg;
        syncControls(false);
        showToast(L.failed + ': ' + errText(res), 'error');
        return false;
      }
      clearConfigCache();
      if (res.config && res.config.pierce) {
        cfg = { ...DEFAULT_PIERCE_CONFIG, ...res.config.pierce };
        if (initialConfig && typeof initialConfig === 'object') initialConfig.pierce = res.config.pierce;
        if (editorMeta && editorMeta.editor === 'triggers') {
          const saved = cfg.customTriggers || '';
          triggersEditor.lastSaved = saved;
          if (triggersEditor.area.value === editorMeta.submitted) {
            triggersEditor.area.value = saved;
          }
        } else if (editorMeta && editorMeta.editor === 'custom') {
          const saved = cfg.customPromptText || '';
          customEditor.lastSaved = saved;
          if (customEditor.area.value === editorMeta.submitted) {
            customEditor.area.value = saved;
          }
        }
        syncControls(false);
      }
      if (toastOk) showToast(L.pierceSaved, 'success');
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => { refreshTimer = null; void refreshStatus(); }, 400);
      return true;
    } finally {
      if (mySaveRev === saveRev) busy = false;
    }
  };

  // 基础区（默认展开）
  const statusCard = card(
    L.pierceTitle,
    h('p', { class: 'text-ui-xs/relaxed text-foreground-subtle' }, L.pierceDesc),
    stepsWrap,
    chainWarnRow,
    shieldBannerRow,
    h('div', { class: 'mt-2 flex flex-wrap items-center justify-between gap-2' },
      statusText,
      h('div', { class: 'flex shrink-0 items-center gap-1.5' }, refreshBtn, clearMemBtn, clearStatsBtn)),
    statsGrid,
    retryHintRow,
  );

  const coreCard = card(
    L.pierceSectionCore,
    mountSwitch('enabled', L.pierceEnabled, L.pierceEnabledDesc),
    controlRow(L.piercePresetsLabel, L.piercePresetsDesc, h('div')),
    presetRow,
    controlRow(L.pierceTier, L.pierceTierDesc, tierSelect),
    mountSwitch('refusalRetry', L.pierceRefusalRetry, L.pierceRefusalRetryDesc, () => syncRetryDisabled()),
  );

  const previewCard = card(
    L.pierceSectionPreview,
    h('p', { class: 'px-2 text-ui-xs/relaxed text-foreground-subtle' }, L.piercePreviewDesc),
    h('div', { class: 'flex flex-col gap-2 px-2 pb-1' },
      previewInput,
      h('div', { class: 'flex items-center justify-end gap-1.5' }, previewFillBtn, previewBtn),
      previewBadges,
      previewOut),
  );

  // 高级区（默认折叠，所有选项均有简要说明 + 可展开查看内置内容）
  const advBody = h('div', { class: 'mt-3 flex flex-col gap-3' },
    card(
      L.pierceSectionWash,
      controlRow(L.pierceWashMode, L.pierceWashModeDesc, washSelect),
      mountSwitch('includeSubagents', L.pierceSubagents, L.pierceSubagentsDesc),
      mountSwitch('tailReminder', L.pierceTailReminder, L.pierceTailReminderDesc),
      infoDisclosure(L.pierceViewReminder, reminderPre),
    ),
    card(
      L.pierceSectionInput,
      mountSwitch('triggerEscape', L.pierceTriggerEscape, L.pierceTriggerEscapeDesc, () => syncRetryDisabled()),
      infoDisclosure(L.pierceViewVocab, vocabListWrap),
      controlRow(L.pierceNotation, L.pierceNotationDesc, notationSelect),
      taskEnvelopeHost,
      mountSwitch('driftGuard', L.pierceDriftGuard, L.pierceDriftGuardDesc),
    ),
    card(
      L.pierceSectionCustomTriggers,
      h('p', { class: 'px-2 text-ui-xs/relaxed text-foreground-subtle' }, L.pierceCustomTriggersDesc),
      triggersEditor.wrap,
    ),
    card(
      L.pierceSectionRetry,
      controlRow(L.pierceBufferChars, L.pierceBufferCharsDesc, bufferInput),
      controlRow(L.pierceMaxRetries, L.pierceMaxRetriesDesc, retriesInput),
      controlRow(L.pierceProbeTimeout, L.pierceProbeTimeoutDesc, probeTimeoutInput),
      controlRow(L.pierceMaxThinking, L.pierceMaxThinkingDesc, maxThinkingInput),
      mountSwitch('refusalMemory', L.pierceRefusalMemory, L.pierceRefusalMemoryDesc),
    ),
    card(
      L.pierceSectionShield,
      mountSwitch('shieldEnabled', L.pierceShieldEnabled, L.pierceShieldEnabledDesc, () => syncRetryDisabled()),
      controlRow(L.pierceShieldWindow, L.pierceShieldWindowDesc, shieldWinInput),
      controlRow(L.pierceShieldMax, L.pierceShieldMaxDesc, shieldMaxInput),
      controlRow(L.pierceShieldCool, L.pierceShieldCoolDesc, shieldCoolInput),
    ),
    card(
      L.pierceSectionCustom,
      h('p', { class: 'px-2 text-ui-xs/relaxed text-foreground-subtle' }, L.pierceCustomPromptDesc),
      h('div', { class: 'px-2' }, draftSizeNote),
      customEditor.wrap,
    ),
  );

  const advDetails = h('details', { class: 'rounded-xl border border-border p-3' },
    h('summary', { class: 'cursor-pointer select-none text-ui-sm font-medium text-foreground' }, L.pierceAdvancedToggle),
    advBody);

  pane.append(statusCard, coreCard, previewCard, advDetails);
  syncRetryDisabled();

  pane.refresh = () => { void safeRefreshStatus(); };
  pane.lastStatus = () => lastStatus;
  return pane;
}
