// 回答表格工具条的“复制图片”按钮：把表格画成 2 倍清晰度 PNG 写入剪贴板。
// 排版沿用页面里已经算好的列宽、行高和换行（整表宽度，横向滚动条后面的列也画进去），
// 只替换颜色、边框与留白，所以不需要自己重排文字。可只画拖选文字碰到的行；
// 右侧箭头打开样式、包含表头、留白菜单，选择记在 localStorage 里跨重启保留。
//
// 画法：克隆选中的行（单元格内容保留行内格式），按原表格量出的列宽/行高写成内联样式，
// 放进隐藏容器量出最终尺寸，序列化成 SVG 的 foreignObject，经 Image 画到 2 倍 Canvas，
// 再写出 PNG。全部在页面内完成，不依赖外部库，也不把页面背景和滚动条带进图片。
import { ensureStyle, showToast } from '../ui.js';
import { t, getConfig, h } from '../core.js';

const SCALE = 2; // 输出 2 倍清晰度（CSS 像素 × 2）
const OPT_KEY = 'zcodepro:table-image-opts';
const DEFAULT_PADDING = 8;
const MAX_PADDING = 64;

export const TABLE_IMAGE_STYLES = ['plain', 'grid', 'striped', 'striped-grid', 'transparent-dark', 'transparent-light'];
export const TABLE_IMAGE_PADDING_PRESETS = [0, 8, 16];
const DEFAULT_OPTS = { style: 'plain', includeHeader: true, padding: DEFAULT_PADDING };

// 各样式配色固定为浅色系，不读取 ZCode 主题变量；透明样式的底色不写，PNG 保留透明通道
const PALETTES = {
  plain: {
    pageBg: '#ffffff', headerBg: '#f3f4f6', text: '#111827',
    line: '#e5e7eb', headerLine: '#d1d5db', codeBg: '#f3f4f6', link: '#2563eb',
    grid: false, stripe: false,
  },
  grid: {
    pageBg: '#ffffff', headerBg: '#f3f4f6', text: '#111827',
    line: '#d1d5db', headerLine: '#d1d5db', codeBg: '#f3f4f6', link: '#2563eb',
    grid: true, stripe: false,
  },
  striped: {
    pageBg: '#ffffff', headerBg: '#f3f4f6', evenRowBg: '#f9fafb', text: '#111827',
    line: '#e5e7eb', headerLine: '#d1d5db', codeBg: '#eef0f3', link: '#2563eb',
    grid: false, stripe: true,
  },
  'striped-grid': {
    pageBg: '#ffffff', headerBg: '#f3f4f6', evenRowBg: '#f9fafb', text: '#111827',
    line: '#d1d5db', headerLine: '#d1d5db', codeBg: '#eef0f3', link: '#2563eb',
    grid: true, stripe: true,
  },
  'transparent-dark': {
    pageBg: 'transparent', headerBg: 'transparent', text: '#111827',
    line: '#d1d5db', headerLine: '#9ca3af', codeBg: 'rgba(0, 0, 0, 0.06)', link: '#1d4ed8',
    grid: false, stripe: false,
  },
  'transparent-light': {
    pageBg: 'transparent', headerBg: 'transparent', text: '#f9fafb',
    line: 'rgba(255, 255, 255, 0.35)', headerLine: 'rgba(255, 255, 255, 0.55)',
    codeBg: 'rgba(255, 255, 255, 0.14)', link: '#93c5fd',
    grid: false, stripe: false,
  },
};

// 留白：0–64 的整数像素；空值/非法值回退到 fallback
export function clampTableImagePadding(value, fallback = DEFAULT_PADDING) {
  if (value === '' || value === null || value === undefined) return fallback;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(MAX_PADDING, n));
}

// 归一化存下来的选项；字段缺失或非法时回到默认
export function normalizeTableImageOpts(raw) {
  const out = { ...DEFAULT_OPTS };
  if (!raw || typeof raw !== 'object') return out;
  if (TABLE_IMAGE_STYLES.includes(raw.style)) out.style = raw.style;
  if (typeof raw.includeHeader === 'boolean') out.includeHeader = raw.includeHeader;
  if (raw.padding !== null && raw.padding !== undefined) {
    const n = Number(raw.padding);
    if (Number.isFinite(n)) out.padding = clampTableImagePadding(n, DEFAULT_PADDING);
  }
  return out;
}

// 决定输出哪些行（返回原表格的行号，升序）：
// - 没有可用选区（null/空）→ 整表；关掉“包含表头”时去掉表头行
// - 有选区且开启表头 → 选中行原样保留；选到表体行时自动补上全部表头行
//   （只选中表头时只出表头）
// - 有选区且关闭表头 → 只留选中的表体行；结果可能为空
export function resolveTableImageRows(totalRows, headerRows, selectedRows, includeHeader) {
  const headerSet = new Set((headerRows || []).filter((i) => Number.isInteger(i) && i >= 0 && i < totalRows));
  const selected = (selectedRows || []).filter((i) => Number.isInteger(i) && i >= 0 && i < totalRows);
  const out = new Set();
  if (selected.length > 0) {
    if (includeHeader) {
      for (const i of selected) out.add(i);
      if (selected.some((i) => !headerSet.has(i))) for (const i of headerSet) out.add(i);
    } else {
      for (const i of selected) if (!headerSet.has(i)) out.add(i);
    }
  } else {
    for (let i = 0; i < totalRows; i++) out.add(i);
    if (!includeHeader) for (const i of headerSet) out.delete(i);
  }
  return [...out].sort((a, b) => a - b);
}

function loadOpts() {
  try { return normalizeTableImageOpts(JSON.parse(localStorage.getItem(OPT_KEY) || 'null')); } catch { return { ...DEFAULT_OPTS }; }
}

function saveOpts(opts) {
  try { localStorage.setItem(OPT_KEY, JSON.stringify(opts)); } catch { /* 读不到存储就只在本次运行内记住 */ }
}

function headerRowIndexes(table, rows) {
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].closest('thead')) out.push(i);
  }
  return out;
}

// 用文字选区碰到的表格行作为选中行：任一边界落在单元格内或包住单元格都算。
// 返回行号数组；没有选区或没碰到这张表时返回 null（调用方按整表处理）。
function selectedRowIndexes(table) {
  const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const ranges = [];
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = sel.getRangeAt(i);
    if (!r.collapsed) ranges.push(r);
  }
  if (!ranges.length) return null;
  const rows = [...table.rows];
  const picked = [];
  for (let i = 0; i < rows.length; i++) {
    const cells = [...rows[i].cells];
    const hit = cells.some((cell) => ranges.some((r) => {
      try { return r.intersectsNode(cell); } catch { return false; }
    }));
    if (hit) picked.push(i);
  }
  return picked.length ? picked : null;
}

// 量原表格的列宽和总宽。常规表格（各行列数一致、无跨列）用首行各单元格的渲染宽度，
// 克隆时按这些宽度固定列宽，文字换行才会和页面上一致。
function measureColumns(table, rows) {
  const rect = table.getBoundingClientRect();
  const first = rows[0];
  let colWidths = null;
  if (first && first.cells.length > 0) {
    const sameCount = rows.every((r) => r.cells.length === first.cells.length);
    const noSpan = rows.every((r) => [...r.cells].every((c) => c.colSpan === 1 && c.rowSpan === 1));
    if (sameCount && noSpan) {
      colWidths = [...first.cells].map((c) => c.getBoundingClientRect().width);
    }
  }
  if (colWidths && colWidths.every((w) => w > 0)) {
    const width = colWidths.reduce((a, b) => a + b, 0);
    return { colWidths, width: width > 0 ? width : rect.width };
  }
  return { colWidths: null, width: rect.width };
}

// 克隆单元格内容：保留加粗/斜体/行内代码/链接/删除线等行内格式与会影响排版的
// 计算样式（字体、行高、内边距等），颜色按所选样式替换，不带页面 class。
function cloneCellContent(src, dst, pal) {
  for (const node of src.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.nodeValue) dst.append(document.createTextNode(node.nodeValue));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') { dst.append(document.createElement('br')); continue; }
    if (tag === 'img') {
      const alt = node.getAttribute('alt');
      if (alt) dst.append(document.createTextNode(alt));
      continue;
    }
    if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'button') continue;
    const el = document.createElement(tag);
    const cs = getComputedStyle(node);
    const st = [
      `display:${cs.display}`,
      `font-family:${cs.fontFamily}`,
      `font-size:${cs.fontSize}`,
      `font-weight:${cs.fontWeight}`,
      `font-style:${cs.fontStyle}`,
      `line-height:${cs.lineHeight}`,
      `letter-spacing:${cs.letterSpacing}`,
      `white-space:${cs.whiteSpace}`,
      `word-break:${cs.wordBreak}`,
      `overflow-wrap:${cs.overflowWrap}`,
      `vertical-align:${cs.verticalAlign}`,
      `text-decoration-line:${cs.textDecorationLine}`,
      'color:inherit',
    ];
    if (cs.padding && cs.padding !== '0px') st.push(`padding:${cs.padding}`);
    if (cs.margin && cs.margin !== '0px') st.push(`margin:${cs.margin}`);
    if (cs.borderRadius && cs.borderRadius !== '0px') st.push(`border-radius:${cs.borderRadius}`);
    if (tag === 'code') {
      st.push(`background-color:${pal.codeBg}`, 'color:inherit');
    } else if (tag === 'a') {
      st.push(`color:${pal.link}`, 'text-decoration-line:underline');
    }
    if (tag === 'p' || tag === 'div' || tag === 'ul' || tag === 'ol' || tag === 'li') st.push('margin:0');
    el.style.cssText = st.join(';');
    cloneCellContent(node, el, pal);
    dst.append(el);
  }
}

// 构建隐藏容器里的克隆表格：只含要输出的行，样式全部写成内联属性
function buildClone(table, outIndexes, headerSet, opts) {
  const pal = PALETTES[opts.style] || PALETTES.plain;
  const rows = [...table.rows];
  const { colWidths, width: tableWidth } = measureColumns(table, rows);

  const container = document.createElement('div');
  container.style.cssText = `box-sizing:border-box;display:inline-block;margin:0;padding:${opts.padding}px;`
    + `background-color:${pal.pageBg};vertical-align:top;`;
  const cloneTable = document.createElement('table');
  cloneTable.setAttribute('cellspacing', '0');
  cloneTable.setAttribute('cellpadding', '0');
  cloneTable.style.cssText = 'box-sizing:border-box;border-collapse:separate;border-spacing:0 0;border:0;margin:0;padding:0;'
    + `table-layout:${colWidths ? 'fixed' : 'auto'};width:${tableWidth}px;background-color:${pal.pageBg};`;

  if (colWidths) {
    const colgroup = document.createElement('colgroup');
    for (const w of colWidths) {
      const col = document.createElement('col');
      col.style.width = `${w}px`;
      colgroup.append(col);
    }
    cloneTable.append(colgroup);
  }

  let bodyOrdinal = 0;
  for (let oi = 0; oi < outIndexes.length; oi++) {
    const idx = outIndexes[oi];
    const srcRow = rows[idx];
    if (!srcRow) continue;
    const isHeader = headerSet.has(idx);
    const isLastOutput = oi === outIndexes.length - 1;
    const rowH = srcRow.getBoundingClientRect().height;
    let bg;
    if (isHeader) {
      bg = pal.headerBg;
    } else if (pal.stripe && bodyOrdinal % 2 === 1) {
      bg = pal.evenRowBg;
    } else {
      bg = pal.pageBg;
    }
    if (!isHeader) bodyOrdinal++;

    const tr = document.createElement('tr');
    tr.style.cssText = `margin:0;padding:0;height:${rowH}px;background-color:${bg};`;
    const srcCells = [...srcRow.cells];
    for (let ci = 0; ci < srcCells.length; ci++) {
      const srcCell = srcCells[ci];
      const cs = getComputedStyle(srcCell);
      const cell = document.createElement(srcCell.tagName.toLowerCase() === 'th' ? 'th' : 'td');
      if (srcCell.colSpan > 1) cell.setAttribute('colspan', String(srcCell.colSpan));
      if (srcCell.rowSpan > 1) cell.setAttribute('rowspan', String(srcCell.rowSpan));
      const st = [
        'box-sizing:border-box',
        `padding:${cs.padding}`,
        `vertical-align:${cs.verticalAlign}`,
        `text-align:${cs.textAlign}`,
        `font-family:${cs.fontFamily}`,
        `font-size:${cs.fontSize}`,
        `font-weight:${isHeader ? 600 : cs.fontWeight}`,
        `font-style:${cs.fontStyle}`,
        `line-height:${cs.lineHeight}`,
        `letter-spacing:${cs.letterSpacing}`,
        `white-space:${cs.whiteSpace}`,
        `word-break:${cs.wordBreak}`,
        `overflow-wrap:${cs.overflowWrap}`,
        `color:${pal.text}`,
        `background-color:${bg}`,
        `height:${rowH}px`,
        'border:0',
        'margin:0',
      ];
      // 边框用内阴影画，不占文字排版宽度，也不会改变量好的列宽
      const shadows = [];
      if (pal.grid) {
        shadows.push(`inset -1px 0 0 0 ${pal.line}`, `inset 0 -1px 0 0 ${pal.line}`);
        if (oi === 0) shadows.push(`inset 0 1px 0 0 ${pal.line}`);
        if (ci === 0) shadows.push(`inset 1px 0 0 0 ${pal.line}`);
      } else if (!isLastOutput) {
        shadows.push(`inset 0 -1px 0 0 ${isHeader ? pal.headerLine : pal.line}`);
      }
      if (shadows.length) st.push(`box-shadow:${shadows.join(',')}`);
      cell.style.cssText = st.join(';');
      cloneCellContent(srcCell, cell, pal);
      tr.append(cell);
    }
    cloneTable.append(tr);
  }
  container.append(cloneTable);
  return container;
}

// 把克隆容器序列化进 SVG foreignObject 再画到 Canvas，返回 PNG Blob
async function rasterizeClone(container, outW, outH) {
  const xml = new XMLSerializer().serializeToString(container);
  const pxW = outW * SCALE;
  const pxH = outH * SCALE;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pxW}" height="${pxH}" viewBox="0 0 ${outW} ${outH}">`
    + `<foreignObject x="0" y="0" width="${outW}" height="${outH}">${xml}</foreignObject></svg>`;
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('svg image load failed'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
  const canvas = document.createElement('canvas');
  canvas.width = pxW;
  canvas.height = pxH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas context unavailable');
  ctx.drawImage(img, 0, 0, pxW, pxH);
  return await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('png encode failed'))), 'image/png');
  });
}

async function renderTableImage(table, outIndexes, headerSet, opts) {
  if (document.fonts && document.fonts.ready) {
    try { await document.fonts.ready; } catch { /* 字体就绪失败不拦渲染 */ }
  }
  const container = buildClone(table, outIndexes, headerSet, opts);
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none;z-index:-1;';
  host.append(container);
  document.body.append(host);
  try {
    const r = container.getBoundingClientRect();
    const outW = Math.max(1, Math.ceil(r.width));
    const outH = Math.max(1, Math.ceil(r.height));
    container.style.width = outW + 'px';
    container.style.height = outH + 'px';
    return await rasterizeClone(container, outW, outH);
  } finally {
    host.remove();
  }
}

// 写 PNG 到剪贴板：优先 navigator.clipboard；部分 Electron/Linux 组合写图片会失败，
// 回退为选中临时 <img> 后 execCommand('copy')（与 image-menu.js 同一套兜底）
async function writePngToClipboard(blob) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.write === 'function'
    && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return true;
    } catch { /* 走下面的兜底 */ }
  }
  try {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    img.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;user-select:text;';
    document.body.append(img);
    await new Promise((resolve) => {
      if (img.complete) { resolve(); return; }
      img.onload = resolve;
      img.onerror = resolve;
    });
    const sel = window.getSelection();
    const saved = [];
    if (sel) for (let i = 0; i < sel.rangeCount; i++) saved.push(sel.getRangeAt(i).cloneRange());
    const range = document.createRange();
    range.selectNode(img);
    if (sel) { sel.removeAllRanges(); sel.addRange(range); }
    const ok = document.execCommand('copy');
    if (sel) {
      sel.removeAllRanges();
      for (const r of saved) { try { sel.addRange(r); } catch { /* 选区节点已失效就丢弃 */ } }
    }
    img.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return ok;
  } catch {
    return false;
  }
}

async function copyTableImage(table, picked) {
  const L = t();
  const opts = loadOpts();
  const rows = [...table.rows];
  const headers = headerRowIndexes(table, rows);
  const headerSet = new Set(headers);
  const outIndexes = resolveTableImageRows(rows.length, headers, picked, opts.includeHeader);
  if (!outIndexes.length) {
    showToast(L.tableImageNoRows, 'warning');
    return;
  }
  let blob;
  try {
    blob = await renderTableImage(table, outIndexes, headerSet, opts);
  } catch {
    showToast(L.tableImageFailed, 'error');
    return;
  }
  const ok = await writePngToClipboard(blob);
  showToast(ok ? L.tableImageCopied : L.tableImageFailed, ok ? 'success' : 'error');
}

// 与复制表格按钮同款的 ghost 图标按钮；箭头按钮略窄，两者作为一个整体挂在工具条上
function makeMainButton(onMousedown, onClick) {
  const L = t();
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('aria-label', L.tableImageBtn);
  btn.title = L.tableImageBtn;
  btn.className = 'group/button inline-flex items-center justify-center border border-transparent bg-clip-padding whitespace-nowrap transition-colors outline-none select-none text-foreground hover:bg-hover hover:text-foreground size-7 rounded-lg [&_svg:not([class*=\'size-\'])]:size-4 shrink-0';
  btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-image size-3.5" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"></rect><circle cx="9" cy="9" r="2"></circle><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"></path></svg>';
  btn.addEventListener('mousedown', onMousedown);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function makeArrowButton() {
  const L = t();
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('aria-label', L.tableImageOptions);
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-expanded', 'false');
  btn.title = L.tableImageOptions;
  btn.className = 'group/button inline-flex items-center justify-center border border-transparent bg-clip-padding whitespace-nowrap transition-colors outline-none select-none text-foreground hover:bg-hover hover:text-foreground rounded-lg [&_svg:not([class*=\'size-\'])]:size-4 shrink-0';
  btn.style.cssText = 'width:18px;height:28px;';
  btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-down size-3" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>';
  return btn;
}

let installed = false;
let enabled = null; // null = 还没读到配置，先不挂按钮；true/false 由 applyEnabled 设置
let menuEl = null;
let menuAnchor = null;
let closeMenu = () => {};

function buildMenuChildren(opts, refresh) {
  const L = t();
  const out = [];
  const addLabel = (text) => out.push(h('div', { class: 'zcodepro-tableimg-label' }, text));
  const addSep = () => out.push(h('div', { class: 'zcodepro-tableimg-sep' }));
  const addItem = ({ label, active, role = 'menuitemradio', onClick, extra, data }) => {
    const check = h('span', { class: 'zcodepro-tableimg-check' }, active ? '✓' : '');
    const item = h('div', {
      role,
      'aria-checked': active ? 'true' : 'false',
      'data-active': active ? '1' : '0',
      class: 'zcodepro-tableimg-item',
      tabindex: '0',
      ...(data || {}),
      onClick: (e) => { e.stopPropagation(); onClick(); },
      onKeydown: (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        onClick();
      },
    }, check, h('span', {}, label), ...(extra ? [extra] : []));
    out.push(item);
    return item;
  };
  const setOpt = (patch) => {
    Object.assign(opts, patch);
    saveOpts(opts);
    refresh();
  };

  addLabel(L.tableImageStyleLabel);
  addItem({ label: L.tableImageStylePlain, active: opts.style === 'plain', data: { 'data-style': 'plain' }, onClick: () => setOpt({ style: 'plain' }) });
  addItem({ label: L.tableImageStyleGrid, active: opts.style === 'grid', data: { 'data-style': 'grid' }, onClick: () => setOpt({ style: 'grid' }) });
  addItem({ label: L.tableImageStyleStriped, active: opts.style === 'striped', data: { 'data-style': 'striped' }, onClick: () => setOpt({ style: 'striped' }) });
  addItem({ label: L.tableImageStyleStripedGrid, active: opts.style === 'striped-grid', data: { 'data-style': 'striped-grid' }, onClick: () => setOpt({ style: 'striped-grid' }) });
  addItem({ label: L.tableImageStyleTransparentDark, active: opts.style === 'transparent-dark', data: { 'data-style': 'transparent-dark' }, onClick: () => setOpt({ style: 'transparent-dark' }) });
  addItem({ label: L.tableImageStyleTransparentLight, active: opts.style === 'transparent-light', data: { 'data-style': 'transparent-light' }, onClick: () => setOpt({ style: 'transparent-light' }) });
  addSep();
  addItem({
    label: L.tableImageIncludeHeader,
    active: opts.includeHeader,
    role: 'menuitemcheckbox',
    data: { 'data-header': '1' },
    onClick: () => setOpt({ includeHeader: !opts.includeHeader }),
  });
  addSep();
  addLabel(L.tableImagePaddingLabel);

  const addPad = (value, label) => addItem({
    label,
    active: opts.padding === value,
    data: { 'data-padding': String(value) },
    onClick: () => setOpt({ padding: value }),
  });
  addPad(0, L.tableImagePadNone);
  addPad(8, L.tableImagePadDefault);
  addPad(16, L.tableImagePadLoose);

  // 自定义留白：右侧直接放数字框，回车或移开焦点生效；非法值还原为当前值
  const input = h('input', {
    type: 'number', min: '0', max: String(MAX_PADDING), step: '1',
    class: 'zcodepro-tableimg-input',
    'aria-label': L.tableImagePadCustom,
    onFocus: (e) => { try { e.target.select(); } catch { /* ignore */ } },
    onKeydown: (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
    },
    onChange: () => {
      const next = clampTableImagePadding(input.value, opts.padding);
      if (next !== opts.padding) {
        opts.padding = next;
        saveOpts(opts);
      }
      refresh();
    },
    onClick: (e) => e.stopPropagation(),
  });
  input.value = String(opts.padding);
  const customActive = !TABLE_IMAGE_PADDING_PRESETS.includes(opts.padding);
  const customItem = h('div', {
    role: 'menuitemradio',
    'aria-checked': customActive ? 'true' : 'false',
    'data-active': customActive ? '1' : '0',
    'data-custom': '1',
    class: 'zcodepro-tableimg-item',
    tabindex: '0',
    onClick: (e) => { e.stopPropagation(); input.focus(); },
    onKeydown: (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      input.focus();
    },
  }, h('span', { class: 'zcodepro-tableimg-check' }, customActive ? '✓' : ''), h('span', {}, L.tableImagePadCustom), input);
  out.push(customItem);
  return out;
}

function openOptionsMenu(anchor) {
  closeMenu();
  const opts = loadOpts();
  const menu = h('div', {
    role: 'menu',
    class: 'zcodepro-tableimg-menu fixed rounded-xl border border-border bg-menu p-1 text-ui-sm text-foreground',
  });
  // 选项变更后原地刷新勾选状态，不重建菜单（自定义输入框失焦触发 change 时
  // 点击中的预设项不能被移除，否则这次点击会丢）
  const refresh = () => {
    if (menuEl !== menu) return;
    const setActive = (el, active) => {
      if (!el) return;
      el.dataset.active = active ? '1' : '0';
      el.setAttribute('aria-checked', active ? 'true' : 'false');
      const chk = el.querySelector('.zcodepro-tableimg-check');
      if (chk) chk.textContent = active ? '✓' : '';
    };
    for (const el of menu.querySelectorAll('[data-style]')) setActive(el, el.getAttribute('data-style') === opts.style);
    for (const el of menu.querySelectorAll('[data-header]')) setActive(el, opts.includeHeader);
    for (const el of menu.querySelectorAll('[data-padding]')) setActive(el, Number(el.getAttribute('data-padding')) === opts.padding);
    setActive(menu.querySelector('[data-custom]'), !TABLE_IMAGE_PADDING_PRESETS.includes(opts.padding));
    const input = menu.querySelector('.zcodepro-tableimg-input');
    if (input) input.value = String(opts.padding);
  };
  document.body.append(menu);
  menuEl = menu;
  menuAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  menu.replaceChildren(...buildMenuChildren(opts, refresh));
  refresh();

  const r = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  let left = Math.min(r.right - mr.width, window.innerWidth - mr.width - 8);
  left = Math.max(8, left);
  let top = r.bottom + 4;
  if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - 4);
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';

  const onPointerDown = (e) => {
    if (!menuEl) return;
    if (menuEl.contains(e.target) || anchor.contains(e.target)) return;
    closeMenu();
  };
  const onKeyDown = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
  };
  const onWin = () => closeMenu();
  closeMenu = () => {
    if (menuEl) menuEl.remove();
    menuEl = null;
    if (menuAnchor) menuAnchor.setAttribute('aria-expanded', 'false');
    menuAnchor = null;
    closeMenu = () => {};
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('scroll', onWin, true);
    window.removeEventListener('blur', onWin);
    window.removeEventListener('resize', onWin);
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('scroll', onWin, true);
  window.addEventListener('blur', onWin);
  window.addEventListener('resize', onWin);
  return menu;
}

export function startTableImage() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  ensureStyle();

  // 与 table-copy.js 同一套定位：工具条与表格在同一个包裹容器里，向上一层找表
  const tableOf = (bar) => {
    let scope = bar.parentElement;
    for (let i = 0; i < 3 && scope; i++) {
      const table = scope.querySelector('table');
      if (table) return table;
      scope = scope.parentElement;
    }
    return null;
  };

  const enhance = (bar) => {
    if (bar.dataset.zcodeproTableImage) return;
    bar.dataset.zcodeproTableImage = '1';
    const table = tableOf(bar);
    if (!table) return;

    let captured; // mousedown 时记下选区覆盖的行；undefined 表示还没记过
    const setMainLabel = (picked) => {
      const L = t();
      const label = picked && picked.length ? L.tableImageBtnSelected : L.tableImageBtn;
      mainBtn.setAttribute('aria-label', label);
      mainBtn.title = label;
    };
    const mainBtn = makeMainButton(
      () => { captured = selectedRowIndexes(table); setMainLabel(captured); },
      () => {
        const picked = captured !== undefined ? captured : selectedRowIndexes(table);
        captured = undefined;
        void copyTableImage(table, picked);
      },
    );
    // 悬停/聚焦时按当前有没有表内选区切换提示文案（选中后移过来就能看到）
    mainBtn.addEventListener('pointerenter', () => setMainLabel(selectedRowIndexes(table)));
    mainBtn.addEventListener('focus', () => setMainLabel(selectedRowIndexes(table)));
    const arrowBtn = makeArrowButton();
    arrowBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (menuEl && menuAnchor === arrowBtn) closeMenu();
      else openOptionsMenu(arrowBtn);
    });
    const group = document.createElement('span');
    group.className = 'zcodepro-tableimg-group';
    group.style.cssText = 'display:inline-flex;align-items:center;';
    group.append(mainBtn, arrowBtn);
    bar.append(group);
  };

  const removeInjected = () => {
    closeMenu();
    for (const bar of document.querySelectorAll('[data-markdown-table-toolbar][data-zcodepro-table-image]')) {
      delete bar.dataset.zcodeproTableImage;
      bar.querySelector('.zcodepro-tableimg-group')?.remove();
    }
  };
  const applyEnabled = (on) => {
    enabled = on;
    if (on) scan();
    else removeInjected();
  };

  const scan = () => {
    for (const bar of document.querySelectorAll('[data-markdown-table-toolbar]')) enhance(bar);
  };
  // 先等配置再决定要不要挂按钮：功能关着时一开始就不该看到按钮，避免闪烁
  void getConfig().then((cfg) => {
    applyEnabled(cfg.features ? cfg.features.tableImage !== false : true);
  }).catch(() => { applyEnabled(true); });
  window.addEventListener('zcodepro:config-changed', () => {
    void getConfig(true).then((cfg) => {
      applyEnabled(cfg.features ? cfg.features.tableImage !== false : true);
    }).catch(() => {});
  });
  let scanTimer = 0;
  const scheduleScan = () => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = 0; if (enabled) scan(); }, 300);
  };
  const maybeTable = (muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (!(n instanceof Element)) continue;
        if (n.matches('[data-markdown-table-toolbar]') || n.querySelector('[data-markdown-table-toolbar]')) return true;
      }
    }
    return false;
  };
  const observer = new MutationObserver((muts) => { if (enabled && maybeTable(muts)) scheduleScan(); });
  observer.observe(document.body, { childList: true, subtree: true });
}
