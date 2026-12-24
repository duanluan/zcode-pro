// 桌面宠物配置：字段默认值与校验。存进 zcodepro.json 的 pet 组（跟随 WebDAV 同步）；
// 窗口位置另存本地文件，不在这里。

// 每个动作的动作节奏（设置页“更多”里按动作配）：速度是倍数，停顿和停留时间按秒。
// 速度按动作种类共用，所以工具失败的停顿和速度在 failed 里；三类气泡各有一个显示时间。
// 缺省值沿用原来写死的值，只有运行中的停顿按用户要求一路改成 0 秒（一轮接一轮连着播）
const frozen = (o) => Object.freeze(o);
export const PET_ACTION_DEFAULTS = Object.freeze({
  idle: frozen({ speed: 1, pauseSec: 3 }),
  running: frozen({ speed: 1, pauseSec: 0 }),
  failed: frozen({ speed: 1, pauseSec: 4, staySec: 4 }),
  toolFailed: frozen({ staySec: 2.4 }),
  waiting: frozen({ speed: 1, staySec: 1.2 }),
  review: frozen({ speed: 1, staySec: 4 }),
  waving: frozen({ speed: 1, staySec: 1.2 }),
  jumping: frozen({ speed: 1, staySec: 1.5 }),
  patrol: frozen({ speed: 1 }),
  look: frozen({ speed: 1 }),
  noticeDone: frozen({ staySec: 4 }),
  noticeFail: frozen({ staySec: 4 }),
  noticeUsage: frozen({ staySec: 4 }),
});
// 每一项的取值范围和步长（设置页“更多”里的输入框按同一份范围收回边界、取整）。
// 停顿按 0.1 秒取，设置页用输入框填值得出 0.8 秒这样的值
export const PET_TIMING_RANGE = Object.freeze({
  speed: frozen({ min: 0.5, max: 2, step: 0.1 }),
  pauseSec: frozen({ min: 0, max: 10, step: 0.1 }),
  staySec: frozen({ min: 0.5, max: 15, step: 0.1 }),
});

export const PET_DEFAULTS = Object.freeze({
  enabled: false,
  alwaysOnTop: true,
  patrol: true,
  patrolPauseMin: 5,
  scale: 0.5,
  petId: 'ikunchick',
  deletedBuiltinPets: [],
  notifyDone: true,
  notifyFail: true,
  toolEvents: true,
  actionTiming: PET_ACTION_DEFAULTS,
});

const PET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function defaultPetConfig() {
  return { ...PET_DEFAULTS, deletedBuiltinPets: [] };
}

function boolOr(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}

// 空串、null、布尔值这些不算数字：Number('') 和 Number(null) 都算出 0，会把空输入错当成 0
function numOr(v, fallback) {
  let n = NaN;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && v.trim()) n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// 数值收敛到 [min, max] 并按 step 取整；非法值退回 fallback
function snapOr(v, fallback, min, max, step) {
  const n = numOr(v, fallback);
  const snapped = Math.round(n / step) * step;
  return Math.round(Math.min(max, Math.max(min, snapped)) * 1000) / 1000;
}

// 合并一份宠物配置：缺的字段沿用 base，非法值回退 base，数值收敛到允许范围
export function mergePetConfig(input, base = PET_DEFAULTS) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const b = base && typeof base === 'object' ? base : PET_DEFAULTS;
  const pause = numOr(src.patrolPauseMin, numOr(b.patrolPauseMin, PET_DEFAULTS.patrolPauseMin));
  const scale = numOr(src.scale, numOr(b.scale, PET_DEFAULTS.scale));
  let id = typeof b.petId === 'string' ? b.petId : PET_DEFAULTS.petId;
  if (typeof src.petId === 'string') id = src.petId.trim();
  const hiddenList = Array.isArray(src.deletedBuiltinPets) ? src.deletedBuiltinPets : b.deletedBuiltinPets;
  const hiddenRaw = Array.isArray(hiddenList) ? hiddenList : PET_DEFAULTS.deletedBuiltinPets;
  const deletedBuiltinPets = [...new Set(hiddenRaw
    .filter((v) => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => PET_ID_RE.test(v)))]
    .slice(0, 50);
  return {
    enabled: boolOr(src.enabled, boolOr(b.enabled, PET_DEFAULTS.enabled)),
    alwaysOnTop: boolOr(src.alwaysOnTop, boolOr(b.alwaysOnTop, PET_DEFAULTS.alwaysOnTop)),
    patrol: boolOr(src.patrol, boolOr(b.patrol, PET_DEFAULTS.patrol)),
    patrolPauseMin: Math.min(30, Math.max(1, Math.round(pause))),
    scale: Math.round(Math.min(2, Math.max(0.3, scale)) * 100) / 100,
    petId: PET_ID_RE.test(id) ? id : PET_DEFAULTS.petId,
    deletedBuiltinPets,
    notifyDone: boolOr(src.notifyDone, boolOr(b.notifyDone, PET_DEFAULTS.notifyDone)),
    notifyFail: boolOr(src.notifyFail, boolOr(b.notifyFail, PET_DEFAULTS.notifyFail)),
    toolEvents: boolOr(src.toolEvents, boolOr(b.toolEvents, PET_DEFAULTS.toolEvents)),
    actionTiming: mergeActionTiming(src.actionTiming, b.actionTiming),
  };
}

// 1.17.0–1.17.1 里运行中停顿的默认值。这两个版本把整张动作节奏表写进了配置文件，光改默认值管不到它们，
// 所以按用户要求：读到运行中停顿是这个值时一律当成没设过，用默认值（以后特意填 0.8 也会被改掉）
const LEGACY_RUNNING_PAUSE_SEC = 0.8;

// 合并动作节奏表：逐项逐字段合并，缺的沿用 base，非法值回退默认，数值收敛到允许范围；不认识的项和字段丢掉。
// 运行中的停顿读到 LEGACY_RUNNING_PAUSE_SEC 时当成没设过，用默认值
export function mergeActionTiming(input, base) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const b = base && typeof base === 'object' && !Array.isArray(base) ? base : {};
  const out = {};
  for (const [id, fields] of Object.entries(PET_ACTION_DEFAULTS)) {
    out[id] = {};
    for (const [field, fallback] of Object.entries(fields)) {
      const { min, max, step } = PET_TIMING_RANGE[field];
      const srcEntry = src[id] && typeof src[id] === 'object' ? src[id] : {};
      const baseEntry = b[id] && typeof b[id] === 'object' ? b[id] : {};
      const value = snapOr(srcEntry[field], numOr(baseEntry[field], fallback), min, max, step);
      const legacyRunningPause = id === 'running' && field === 'pauseSec'
        && Math.abs(value - LEGACY_RUNNING_PAUSE_SEC) < 1e-9;
      out[id][field] = legacyRunningPause ? fallback : value;
    }
  }
  return out;
}

// 运行时读某个动作的某一项：表里没有或非法时用默认值
export function actionTimingValue(table, id, field) {
  const fallback = PET_ACTION_DEFAULTS[id] ? PET_ACTION_DEFAULTS[id][field] : undefined;
  const entry = table && typeof table === 'object' ? table[id] : null;
  const n = numOr(entry && typeof entry === 'object' ? entry[field] : undefined, NaN);
  return Number.isFinite(n) ? n : fallback;
}

// 找运行时真正使用的宠物：选中的 id 找不到时退回内置默认宠物 ikunchick（仍找不到取列表第一只）
export function pickPetPack(packs, petId) {
  const list = Array.isArray(packs) ? packs : [];
  const wanted = typeof petId === 'string' ? petId.trim() : '';
  return list.find((p) => p && p.id === wanted)
    || list.find((p) => p && p.id === PET_DEFAULTS.petId)
    || list[0]
    || null;
}
