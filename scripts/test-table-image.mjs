// 表格图片功能的纯逻辑回归：选项归一化、留白钳位、输出行选择规则。
// 零依赖，node scripts/test-table-image.mjs 直接跑，全绿退出码 0。
import {
  clampTableImagePadding,
  normalizeTableImageOpts,
  resolveTableImageRows,
} from '../src/inject/features/table-image.js';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

// 留白钳位：0 与 64 合法，越界收拢，小数四舍五入，空值/非法值回退
assert(clampTableImagePadding(0) === 0, '留白 0 合法');
assert(clampTableImagePadding(64) === 64, '留白 64 合法');
assert(clampTableImagePadding(999) === 64, '留白超过 64 钳到 64');
assert(clampTableImagePadding(-5) === 0, '留白负数钳到 0');
assert(clampTableImagePadding(7.6) === 8, '留白小数四舍五入');
assert(clampTableImagePadding('', 16) === 16, '留白空串回退当前值');
assert(clampTableImagePadding('abc', 12) === 12, '留白非法值回退当前值');
assert(clampTableImagePadding(8, 16) === 8, '留白合法数保留');

// 选项归一化：默认值、非法样式/类型回退、合法值保留
const d = normalizeTableImageOpts(null);
assert(d.style === 'plain' && d.includeHeader === true && d.padding === 8, '空选项用默认值（留白 8px）');
assert(normalizeTableImageOpts({ style: 'bogus' }).style === 'plain', '非法样式回默认');
assert(normalizeTableImageOpts({ style: 'striped-grid' }).style === 'striped-grid', '斑马纹网格线样式合法');
const o = normalizeTableImageOpts({ style: 'transparent-light', includeHeader: false, padding: 24 });
assert(o.style === 'transparent-light' && o.includeHeader === false && o.padding === 24, '合法选项原样保留');
assert(normalizeTableImageOpts({ includeHeader: 'no' }).includeHeader === true, '非布尔表头开关回默认开启');
assert(normalizeTableImageOpts({ padding: 100 }).padding === 64, '存下的越界留白被钳位');
assert(normalizeTableImageOpts({ padding: null }).padding === 8, 'null 留白用默认值');

// 输出行：没有选区 → 整表；关表头时去掉表头行
assert(JSON.stringify(resolveTableImageRows(4, [0], null, true)) === '[0,1,2,3]', '无选区输出整表');
assert(JSON.stringify(resolveTableImageRows(4, [0], [], true)) === '[0,1,2,3]', '空选区按无选区处理');
assert(JSON.stringify(resolveTableImageRows(4, [0], null, false)) === '[1,2,3]', '无选区且关表头去掉表头行');

// 有选区：选表体行默认补表头；选表头只出表头；跨表头与表体按选中行并集
assert(JSON.stringify(resolveTableImageRows(4, [0], [2, 3], true)) === '[0,2,3]', '选表体行自动补表头');
assert(JSON.stringify(resolveTableImageRows(4, [0], [0], true)) === '[0]', '只选表头只出表头');
assert(JSON.stringify(resolveTableImageRows(4, [0], [0, 2], true)) === '[0,2]', '选中表头加表体输出这两类行');
assert(JSON.stringify(resolveTableImageRows(4, [0], [2, 3], false)) === '[2,3]', '关表头只出选中的表体行');
assert(JSON.stringify(resolveTableImageRows(4, [0], [0], false)) === '[]', '关表头且只选表头时没有可输出的行');
assert(JSON.stringify(resolveTableImageRows(4, [0], [9, -1], true)) === '[0,1,2,3]', '越界选区行号按无有效选区处理');
assert(JSON.stringify(resolveTableImageRows(3, [0, 1], [2], true)) === '[0,1,2]', '多个表头行全部补上');
assert(JSON.stringify(resolveTableImageRows(3, [0, 1], [1, 2], false)) === '[2]', '多个表头行在关表头时都去掉');

if (failed) process.exit(1);
console.log('all ok');
