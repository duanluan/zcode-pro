// 桌面宠物回归测试：配置校验、宠物包扫描、状态合并与提醒队列、日志事件解析、
// Electron 下载源选择与压缩包解压、helper 路由和宠物子进程协议。
// 零依赖，node scripts/test-pet.mjs 直接跑，全绿退出码 0。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { defaultPetConfig, mergePetConfig, pickPetPack } from '../src/host/pet-config.mjs';
import { listPetPacks, BUILTIN_PET_ID, BUILTIN_PETS_DIR } from '../src/host/pet-pack.mjs';
import { normalizePetLocale, petTexts, PET_LOCALES } from '../src/host/pet-i18n.mjs';
import { createPetState, PET_NOTICE_MS, PET_OVERLAY_MS, PET_PAGE_TTL_MS } from '../src/host/pet-state.mjs';
import { createPetLogTail, parseTurnLogLine, zcodeLogName } from '../src/host/pet-log-tail.mjs';
import { electronArtifact, downloadSources, electronSourceOrder, extractZip, ensureElectron, ELECTRON_VERSION } from '../src/host/pet-electron.mjs';
import { createPetHost, normalizeHookEvent } from '../src/host/pet-host.mjs';
import { startHelper, dispose, loadConfig } from '../src/host/helper.mjs';
import { registerPetHooks, hooksEnabled, isOurPetHook, petHookCommand, petHookScriptPath, petHookDescriptorPath, writePetHookDescriptor, removePetHookDescriptor, PET_HOOK_EVENTS } from '../src/host/pet-hooks.mjs';
import { normalizeMarketPet, searchMarket, testMarket, downloadMarketPet, importPetFile, deletePet, detectImage, imageSize, fetchMarketImage, MARKET_BASE, parsePetdexManifest, resetPetdexManifestCache, PETDEX_BASE } from '../src/host/pet-market.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};
const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return false;
};

const root = mkdtempSync(join(tmpdir(), 'zcodepro-pet-test-'));
const savedEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  ZCODEPRO_PET_ELECTRON_PATH: process.env.ZCODEPRO_PET_ELECTRON_PATH,
  ZCODE_LOG_DIR: process.env.ZCODE_LOG_DIR,
};

// —— 1. 配置默认值与校验 ——
{
  const d = defaultPetConfig();
  assert(d.enabled === false && d.alwaysOnTop === true && d.patrol === true, '默认配置：关闭、置顶开、巡游开');
  assert(d.patrolPauseMin === 5 && d.scale === 0.5 && d.petId === 'ikunchick', '默认配置：停顿 5 分钟、大小 50%、内置 ikunchick');
  assert(Array.isArray(d.deletedBuiltinPets) && d.deletedBuiltinPets.length === 0, '默认配置：没有隐藏的内置宠物');
  const hiddenCfg = mergePetConfig({ deletedBuiltinPets: ['deepseek', 'deepseek', '../bad', 1] });
  assert(hiddenCfg.deletedBuiltinPets.length === 1 && hiddenCfg.deletedBuiltinPets[0] === 'deepseek', '隐藏内置宠物列表去重并过滤非法 id');
  assert(d.notifyDone === true && d.notifyFail === true, '默认配置：完成与失败气泡都开');
  assert(d.toolEvents === true, '默认配置：工具级反馈开');
  // 动作节奏按动作配：空闲、运行中、失败各有各的停顿，短动作和过场各有各的停留时间，三类气泡各有各的显示时间
  const timing = d.actionTiming;
  assert(timing.idle.speed === 1 && timing.idle.pauseSec === 3 && timing.running.pauseSec === 0 && timing.failed.pauseSec === 4, '默认动作节奏：空闲停 3 秒、运行中不停、失败停 4 秒');
  assert(timing.failed.staySec === 4 && timing.toolFailed.staySec === 2.4 && timing.waiting.staySec === 1.2 && timing.waving.staySec === 1.2, '默认动作节奏：失败停留 4 秒、工具失败 2.4 秒、等待和挥手 1.2 秒');
  assert(timing.jumping.staySec === 1.5 && timing.review.staySec === 4 && timing.noticeDone.staySec === 4 && timing.noticeFail.staySec === 4 && timing.noticeUsage.staySec === 4, '默认动作节奏：跳跃 1.5 秒，复核和三类气泡 4 秒');
  assert(Object.keys(timing).length === 13 && timing.patrol.speed === 1 && timing.look.speed === 1, '动作节奏一共 13 项，巡游走动和左右张望只有速度，默认 1 倍');
  assert(!('speed' in timing.toolFailed) && !('pauseSec' in timing.waving) && !('staySec' in timing.idle), '每一项只有它用得上的字段');
  const paced = mergePetConfig({ actionTiming: { idle: { speed: 99, pauseSec: -5 }, toolFailed: { staySec: 1.26 }, nope: { speed: 2 } } });
  const pt = paced.actionTiming;
  assert(pt.idle.speed === 2 && pt.idle.pauseSec === 0 && pt.toolFailed.staySec === 1.3, '动作节奏越界收回边界，停留时间按 0.1 秒取整');
  assert(!('nope' in pt) && pt.running.pauseSec === 0 && pt.waving.staySec === 1.2, '不认识的项丢掉，没提到的项保持默认');
  const snapped = mergePetConfig({ actionTiming: { idle: { speed: 1.26, pauseSec: 1.3 }, running: { pauseSec: 1.24 }, review: { staySec: 'x' } } }, paced).actionTiming;
  assert(snapped.idle.speed === 1.3 && snapped.idle.pauseSec === 1.3 && snapped.running.pauseSec === 1.2 && snapped.review.staySec === 4, '速度和停顿都按 0.1 取整（1.24 秒记成 1.2 秒），非法的停留时间回退默认');
  assert(snapped.toolFailed.staySec === 1.3 && mergePetConfig({ scale: 0.7 }, paced).actionTiming.idle.speed === 2, '局部更新保留已有的动作节奏');
  const thinned = mergePetConfig({}, { ...paced, actionTiming: { idle: { speed: 1.5 } } }).actionTiming;
  assert(thinned.idle.speed === 1.5 && thinned.idle.pauseSec === 3 && thinned.running.pauseSec === 0, '动作节奏表里缺的项和字段回退默认');
  // 运行中的停顿原来默认 0.8 秒，旧版存过的配置里写着 0.8：读到一律当成没设过，用新的默认值
  const oldRunning = mergePetConfig({ actionTiming: { running: { speed: 1.1, pauseSec: 0.8 }, idle: { pauseSec: 0.8 }, failed: { pauseSec: 0.8 } } }).actionTiming;
  assert(oldRunning.running.pauseSec === 0 && oldRunning.running.speed === 1.1, '运行中停顿写着 0.8 秒的配置读出来是 0 秒，同一项的速度不变');
  assert(oldRunning.idle.pauseSec === 0.8 && oldRunning.failed.pauseSec === 0.8, '只处理运行中：空闲和失败的 0.8 秒照旧');
  assert(mergePetConfig({ actionTiming: { running: { speed: 0.8 } } }).actionTiming.running.speed === 0.8, '只处理停顿：运行中的速度是 0.8 时照旧');
  assert(mergePetConfig({ actionTiming: { running: { pauseSec: 0.84 } } }).actionTiming.running.pauseSec === 0 && mergePetConfig({ actionTiming: { running: { pauseSec: 0.75 } } }).actionTiming.running.pauseSec === 0, '取整后落在 0.8 秒的值（0.84、0.75）同样当成没设过');
  const neighbours = mergePetConfig({ actionTiming: { running: { pauseSec: 0.7 } } }, mergePetConfig({ actionTiming: { running: { pauseSec: 0.9 } } })).actionTiming;
  assert(neighbours.running.pauseSec === 0.7 && mergePetConfig({}, { actionTiming: { running: { pauseSec: 0.9 } } }).actionTiming.running.pauseSec === 0.9, '0.8 秒旁边的值照旧：填 0.7 就是 0.7，以 0.9 为底时还是 0.9');
  const fromOldBase = mergePetConfig({ scale: 0.7 }, { ...paced, actionTiming: { running: { pauseSec: 0.8 } } }).actionTiming;
  assert(fromOldBase.running.pauseSec === 0, '底表里运行中停顿是 0.8、这次没提这一项：也当成没设过');
  // 取整后算 0.8 秒的区间是 0.75 到 0.85（不含 0.85）：两头外面的值照旧
  assert(mergePetConfig({ actionTiming: { running: { pauseSec: 0.85 } } }).actionTiming.running.pauseSec === 0.9 && mergePetConfig({ actionTiming: { running: { pauseSec: 0.74 } } }).actionTiming.running.pauseSec === 0.7, '运行中停顿填 0.85 记成 0.9 秒、填 0.74 记成 0.7 秒，都不当成 0.8 秒');
  assert(mergePetConfig({ actionTiming: { running: { pauseSec: '0.84' } } }).actionTiming.running.pauseSec === 0 && mergePetConfig({ actionTiming: { running: { pauseSec: '0.85' } } }).actionTiming.running.pauseSec === 0.9, '运行中停顿写成字符串时一样先取整再判断：0.84 当成没设过，0.85 是 0.9 秒');
  // 底表里是 0.8 秒、这次填了别的值：看的是这次算出来的值，不是底表
  const legacyBase = { actionTiming: { running: { pauseSec: 0.8 } } };
  assert(mergePetConfig({ actionTiming: { running: { pauseSec: 0.7 } } }, legacyBase).actionTiming.running.pauseSec === 0.7 && mergePetConfig({ actionTiming: { running: { pauseSec: 0.9 } } }, legacyBase).actionTiming.running.pauseSec === 0.9, '底表里运行中停顿是 0.8 秒时，这次填 0.7 就是 0.7、填 0.9 就是 0.9');
  // 这次填的不算数（null、布尔值）时沿用底表：底表是 0.8 秒照样当成没设过，是别的值就照旧
  assert(mergePetConfig({ actionTiming: { running: { pauseSec: null } } }, legacyBase).actionTiming.running.pauseSec === 0 && mergePetConfig({ actionTiming: { running: { pauseSec: true } } }, { actionTiming: { running: { pauseSec: 0.7 } } }).actionTiming.running.pauseSec === 0.7, '运行中停顿填了 null 或布尔值时沿用底表：底表是 0.8 秒当成没设过，底表是 0.7 秒就是 0.7 秒');
  const legacyPace = mergePetConfig({ actionPauseSec: 1, actionSpeed: 2, actionDurationScale: 3, noticeSec: 9 });
  assert(!('actionPauseSec' in d) && !('noticeSec' in legacyPace) && legacyPace.actionTiming.idle.pauseSec === 3 && legacyPace.actionTiming.noticeDone.staySec === 4, '旧的四个总设置不再读写，也不往动作节奏表里折算');
  assert(!('marketProxyMode' in d) && !('marketProxyUrl' in d), '宠物配置里不再有市场代理模式和地址');
  const clamped = mergePetConfig({ scale: 9, patrolPauseMin: 0, petId: '../bad', enabled: 'yes', toolEvents: 'no' });
  assert(clamped.scale === 2 && clamped.patrolPauseMin === 1, '数值越界收敛到边界');
  assert(clamped.petId === 'ikunchick', '非法宠物 id 回退默认');
  assert(clamped.enabled === false, '非布尔开关不生效');
  assert(clamped.toolEvents === true, '非法工具开关回退默认');
  // 旧配置里残留的三档市场代理字段不再读取，保存时也不写回
  const legacy = mergePetConfig({ marketProxyMode: 'custom', marketProxyUrl: 'http://127.0.0.1:7897' });
  assert(!('marketProxyMode' in legacy) && !('marketProxyUrl' in legacy), '旧的市场代理字段不再写回配置');
  const base = { enabled: true, scale: 0.6, petId: 'cat', notifyFail: false, patrol: false, toolEvents: false };
  const partial = mergePetConfig({ scale: 0.9 }, base);
  assert(partial.enabled === true && partial.petId === 'cat' && partial.scale === 0.9, '局部更新保留其他字段');
  assert(partial.notifyFail === false && partial.patrol === false && partial.toolEvents === false, '局部更新保留布尔开关');
  assert(mergePetConfig({ scale: 0.1 }, base).scale === 0.3, '低于下限回退到 0.3');
  assert(pickPetPack([{ id: 'cat' }], 'missing').id === 'cat', '选中的宠物缺失时取列表第一只');
  assert(pickPetPack([{ id: 'cat' }, { id: 'deepseek' }, { id: 'guga' }, { id: 'ikunchick' }], 'missing').id === 'ikunchick', '选中的宠物缺失时优先内置默认宠物 ikunchick');
}

// —— 2. 宠物包扫描 ——
{
  const home = join(root, 'home-packs');
  const builtin = join(root, 'builtin-pets');
  const writePack = (dir, json, sprite = Buffer.from('RIFFxxxxWEBP')) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pet.json'), JSON.stringify(json));
    if (sprite) writeFileSync(join(dir, json.spritesheetPath), sprite);
  };
  writePack(join(builtin, 'deepseek'), { id: 'deepseek', displayName: '内置', spritesheetPath: 'spritesheet.webp' });
  writePack(join(home, '.petdex', 'pets', 'cat'), { id: 'cat', displayName: 'Cat', description: 'meow', spritesheetPath: 's.webp' });
  writePack(join(home, '.codex', 'pets', 'dog'), { id: 'dog', displayName: 'Dog', spritesheetPath: 'd.webp' });
  writePack(join(home, '.petdex', 'pets', 'deepseek'), { id: 'deepseek', displayName: '重复', spritesheetPath: 's.webp' });
  writePack(join(home, '.petdex', 'pets', 'escape'), { id: 'escape', spritesheetPath: '../secret.webp' });
  writePack(join(home, '.petdex', 'pets', 'missing'), { id: 'missing', spritesheetPath: 'none.webp' }, null);
  writePack(join(home, '.petdex', 'pets', 'badid'), { id: '../bad', spritesheetPath: 's.webp' });
  // codex manifest.json 与 zcode-pet meta.json 兼容
  const manifestDir = join(home, '.codex', 'pets', 'codexcat');
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(join(manifestDir, 'manifest.json'), JSON.stringify({ id: 'codexcat', displayName: 'Codex Cat', spritesheetPath: 'sprite.webp', spriteVersionNumber: 2 }));
  writeFileSync(join(manifestDir, 'sprite.webp'), Buffer.from('RIFFxxxxWEBP'));
  const metaDir = join(home, '.petdex', 'pets', 'metadog');
  mkdirSync(metaDir, { recursive: true });
  writeFileSync(join(metaDir, 'meta.json'), JSON.stringify({ id: 'metadog', displayName: 'Meta Dog', spritesheetFile: 'dog.png' }));
  writeFileSync(join(metaDir, 'dog.png'), Buffer.from('PNGxxxx'));
  const packs = listPetPacks({ home, builtinDir: builtin });
  const ids = packs.map((p) => p.id);
  assert(ids.includes('deepseek') && packs.find((p) => p.id === 'deepseek').source === 'builtin', '内置包优先且标记 builtin');
  assert(ids.includes('cat') && ids.includes('dog'), '同时扫描 ~/.petdex/pets 与 ~/.codex/pets');
  assert(ids.includes('codexcat') && packs.find((p) => p.id === 'codexcat').spriteVersionNumber === 2, '支持 codex manifest.json 与 v2 版本号');
  assert(ids.includes('metadog') && packs.find((p) => p.id === 'metadog').displayName === 'Meta Dog', '支持 zcode-pet meta.json');
  assert(!ids.includes('escape') && !ids.includes('missing') && !ids.includes('badid'), '路径越界、缺图、坏 id 的包被跳过');
  assert(ids.filter((x) => x === 'deepseek').length === 1, '重复 id 只保留先扫到的内置包');
  assert(packs.find((p) => p.id === 'cat').description === 'meow', '保留宠物描述');
  const real = listPetPacks({ home: join(root, 'empty-home') });
  assert(real.some((p) => p.id === BUILTIN_PET_ID && p.source === 'builtin'), '仓库内置默认宠物可用');
  assert(BUILTIN_PET_ID === 'ikunchick' && real.filter((p) => p.source === 'builtin').map((p) => p.id).join(',') === 'ikunchick', '内置宠物只有 ikunchick 一只');
  assert(existsSync(join(BUILTIN_PETS_DIR, BUILTIN_PET_ID, 'spritesheet.webp')), '内置精灵图已放入 assets');
  const chickJson = JSON.parse(readFileSync(join(BUILTIN_PETS_DIR, 'ikunchick', 'pet.json'), 'utf8'));
  const chickSprite = readFileSync(join(BUILTIN_PETS_DIR, 'ikunchick', 'spritesheet.webp'));
  const chickSize = imageSize(chickSprite);
  assert(chickJson.id === 'ikunchick' && chickJson.displayName === 'ikunchick' && chickJson.spritesheetPath === 'spritesheet.webp' && typeof chickJson.description === 'string' && chickJson.description.length > 0, '内置 ikunchick 的 pet.json 带名称、描述，指向同目录精灵图');
  assert(detectImage(chickSprite) === 'webp' && chickSize && chickSize.width === 1536 && chickSize.height === 1872, '内置 ikunchick 的精灵图是 1536×1872（8 列 9 行）的 WebP');
  assert(chickSprite.length === 2038000 && createHash('sha256').update(chickSprite).digest('hex') === '3de0b3a5beb84a081f0ccc7438381a153c8c592eb49a9c941cef174a91b32467', '内置 ikunchick 的精灵图和 codex-pets.net 上这份文件逐字节一致（2038000 字节）');
}

// —— 3. 多语言文案 ——
{
  const keys = ['switchPet', 'openSettings', 'resetPosition', 'closePet', 'doneStatus', 'errorStatus', 'waitingStatus', 'testTaskTitle', 'untitledTitle', 'toolRunning', 'toolThinking', 'toolPermission', 'toolGreet', 'usageTitle', 'usageValue', 'usageEmpty'];
  let bad = 0;
  for (const loc of PET_LOCALES) {
    const texts = petTexts(loc);
    for (const k of keys) if (typeof texts[k] !== 'string' || !texts[k].trim()) bad++;
  }
  assert(PET_LOCALES.length === 10 && bad === 0, '宠物宿主文案十种语言齐全');
  assert(normalizePetLocale('zh-Hans-CN') === 'zh' && normalizePetLocale('pt_BR') === 'pt' && normalizePetLocale('xx') === 'en', '语言代码归一');
  assert(petTexts('zh').doneStatus === '已完成' && petTexts('en').doneStatus === 'done', '中英文状态词正确');
}

// —— 4. 状态合并、过场与提醒队列 ——
{
  let now = 1_000_000;
  const state = createPetState({ now: () => now, texts: petTexts('zh') });
  state.report({ pageId: 'p1', lang: 'zh-CN', running: ['a'], waiting: [] });
  let snap = state.snapshot();
  assert(snap.mode === 'running' && snap.runningIds.includes('a'), '上报运行中 → running');
  assert(snap.notice === null, '运行中没有气泡');

  state.report({ pageId: 'p1', running: ['a'], waiting: ['b'], titles: { b: '写报告' } });
  snap = state.snapshot();
  assert(snap.mode === 'waiting', '等待确认优先于运行中');
  assert(snap.notice && snap.notice.kind === 'waiting' && snap.notice.persistent === true, '等待确认是常驻气泡');
  assert(snap.notice.title === '写报告' && snap.notice.status === '等你确认', '等待气泡带任务名与状态词');

  state.report({ pageId: 'p1', running: ['a'], waiting: ['b'], titles: {} });
  state.handleLogEvent({ kind: 'started', id: 'c' });
  snap = state.snapshot();
  assert(snap.runningIds.includes('c'), '日志 turn.started 加入运行中');

  state.handleLogEvent({ kind: 'completed', id: 'a' }, { title: '修登录' });
  snap = state.snapshot();
  assert(snap.mode === 'review', '完成先播 4 秒复核动作');
  assert(snap.notice && snap.notice.kind === 'done' && !snap.notice.persistent, '完成弹 4 秒气泡');
  assert(snap.notice.title === '修登录' && snap.notice.status === '已完成', '完成气泡文案带任务名');
  assert(!snap.runningIds.includes('a'), '完成的会话从运行中移除');
  now += PET_OVERLAY_MS;
  snap = state.snapshot();
  assert(snap.mode === 'waiting' && snap.notice.kind === 'waiting', '过场结束后回到聚合状态（等待确认）');
  now += PET_NOTICE_MS;
  snap = state.snapshot();
  assert(snap.mode === 'waiting' && snap.notice.kind === 'waiting' && snap.notice.persistent, '完成气泡消失后等待气泡恢复');

  // 连续两条完成：依次各显示 4 秒
  state.report({ pageId: 'p1', running: ['c'], waiting: [], titles: { c: '任务C' } });
  state.handleLogEvent({ kind: 'completed', id: 'c' }, { title: '任务C' });
  state.handleLogEvent({ kind: 'completed', id: 'b' }, { title: '任务B' });
  snap = state.snapshot();
  assert(snap.notice.kind === 'done' && snap.notice.title === '任务C', '多条提醒排队：先显示第一条');
  now += PET_NOTICE_MS;
  snap = state.snapshot();
  assert(snap.notice.kind === 'done' && snap.notice.title === '任务B', '第一条 4 秒后显示第二条');
  now += PET_NOTICE_MS;
  snap = state.snapshot();
  assert(snap.mode === 'idle' && snap.notice === null, '全部提醒结束后回到空闲');

  // 手动停止不算失败，也不弹气泡、不播失败动作；随后页面旧上报被压住
  state.report({ pageId: 'p1', running: ['d'], waiting: [] });
  state.handleLogEvent({ kind: 'cancelled', id: 'd' });
  snap = state.snapshot();
  assert(snap.mode === 'idle' && snap.notice === null, '手动停止：不播失败动作、不弹气泡');
  state.report({ pageId: 'p1', running: ['d'], waiting: [] });
  snap = state.snapshot();
  assert(snap.mode === 'idle' && !snap.runningIds.includes('d'), '停止后页面的旧上报被忽略');
  state.handleLogEvent({ kind: 'started', id: 'd' });
  snap = state.snapshot();
  assert(snap.mode === 'running' && snap.runningIds.includes('d'), '同一会话新回合开始时重新显示运行中');

  // 真实失败：失败动作 + 失败气泡
  state.handleLogEvent({ kind: 'failed', id: 'e' }, { title: '跑测试' });
  snap = state.snapshot();
  assert(snap.mode === 'failed' && snap.notice.kind === 'error' && snap.notice.status === '出错了', '失败播失败动作并弹错误气泡');
  now += PET_OVERLAY_MS;
  snap = state.snapshot();
  assert(snap.mode === 'running' && snap.notice === null, '失败过场和气泡 4 秒后结束，回到聚合状态');

  // 开关关闭时只播动作不弹气泡
  state.handleLogEvent({ kind: 'completed', id: 'd' }, { title: '任务D' });
  state.snapshot();
  now += PET_OVERLAY_MS;
  state.snapshot();
  now += PET_NOTICE_MS;
  state.setNotify({ done: false, fail: false });
  state.handleLogEvent({ kind: 'failed', id: 'f' }, { title: '任务F' });
  snap = state.snapshot();
  assert(snap.mode === 'failed' && snap.notice === null, '气泡开关关闭：失败动作照播，不弹气泡');
  state.snapshot();
  now += PET_OVERLAY_MS;
  state.handleTest('done', { title: '测试任务' });
  snap = state.snapshot();
  assert(snap.mode === 'review' && snap.notice && snap.notice.kind === 'done' && snap.notice.title === '测试任务', '测试按钮不受开关限制');
  now += PET_OVERLAY_MS;
  state.snapshot();
  now += PET_NOTICE_MS;

  // 页面过期与关闭上报
  state.setNotify({ done: true, fail: true });
  state.report({ pageId: 'p1', running: ['x'], waiting: [] });
  snap = state.snapshot();
  assert(snap.runningIds.includes('x'), '新页面会话进入运行中');
  now += PET_PAGE_TTL_MS + 1;
  snap = state.snapshot();
  assert(!snap.runningIds.includes('x') && snap.mode === 'idle', '页面超时未上报后清掉其状态');
  state.report({ pageId: 'p2', running: ['y'], waiting: [] });
  state.report({ pageId: 'p2', closing: true });
  snap = state.snapshot();
  assert(!snap.runningIds.includes('y'), '页面关闭上报立刻清掉状态');

  // 子代理事件忽略、兜底标题、文案随语言变化
  const s2 = createPetState({ now: () => now, texts: petTexts('en') });
  s2.handleLogEvent({ kind: 'completed', id: 'sess_subagent_agent_x' }, { title: '子' });
  assert(s2.snapshot().mode === 'idle' && s2.snapshot().notice === null, '子代理回合事件被忽略');
  s2.report({ pageId: 'p', running: [], waiting: ['w'] });
  snap = s2.snapshot();
  assert(snap.notice.title === 'Untitled task' && snap.notice.status === 'needs your confirmation', '等待任务查不到标题时用本地化兜底');
  s2.setTexts(petTexts('zh'));
  snap = s2.snapshot();
  assert(snap.notice.title === '未命名任务' && snap.notice.status === '等你确认', '切换语言后气泡文案跟着变');
}

// —— 4b. 动作节奏按动作设置：过场、短动作和两类气泡各按各的秒数 ——
{
  let now = 5_000_000;
  // 在默认表上改几项，其余项保持默认
  const withTiming = (patch) => ({ ...defaultPetConfig().actionTiming, ...patch });
  const state = createPetState({ now: () => now, texts: petTexts('zh') });
  state.setTiming(withTiming({ review: { speed: 1, staySec: 2 }, noticeDone: { staySec: 6 }, noticeFail: { staySec: 2 } }));
  state.handleLogEvent({ kind: 'completed', id: 'a' }, { title: '任务A' });
  let snap = state.snapshot();
  assert(snap.mode === 'review' && snap.notice && snap.notice.kind === 'done', '完成复核设 2 秒、完成气泡设 6 秒：完成仍播复核并弹气泡');
  now += PET_OVERLAY_MS / 2 + 1;
  snap = state.snapshot();
  assert(snap.mode === 'idle', '复核过场 2 秒后就结束');
  assert(snap.notice && snap.notice.kind === 'done', '这时气泡才过了 2 秒，还在显示');
  now += PET_NOTICE_MS - 100;
  snap = state.snapshot();
  assert(snap.notice && snap.notice.kind === 'done', '完成气泡按 6 秒显示：快到 6 秒时还在（默认 4 秒时已经消失）');
  now += 200;
  snap = state.snapshot();
  assert(snap.notice === null, '完成气泡 6 秒后消失');

  // 失败气泡单独设了 2 秒，任务失败的过场还是默认的 4 秒
  state.handleLogEvent({ kind: 'failed', id: 'b' }, { title: '任务B' });
  snap = state.snapshot();
  assert(snap.mode === 'failed' && snap.notice && snap.notice.kind === 'error', '任务失败播失败动作并弹失败气泡');
  now += 1900;
  snap = state.snapshot();
  assert(snap.mode === 'failed' && snap.notice && snap.notice.kind === 'error', '失败气泡设了 2 秒：1.9 秒时气泡和过场都还在');
  now += 200;
  snap = state.snapshot();
  assert(snap.mode === 'failed' && snap.notice === null, '失败气泡 2 秒后消失，失败过场（默认 4 秒）还在播');
  now += PET_OVERLAY_MS - 2100 + 200;
  assert(state.snapshot().mode === 'idle', '失败过场 4 秒后结束');

  // 短动作按各自的停留时间：挥手 2.4 秒、工具失败 1 秒；派出子代理和权限确认的跳跃共用一个值（3 秒）
  state.setTiming(withTiming({ waving: { speed: 1, staySec: 2.4 }, toolFailed: { staySec: 1 }, jumping: { speed: 1, staySec: 3 } }));
  assert(state.handleHookEvent({ phase: 'greet', id: 's1' }) === true, '新会话的挥手动作照常触发');
  now += 2300;
  assert(state.snapshot().mode === 'waving', '挥手设 2.4 秒：2.3 秒时还在播');
  now += 200;
  assert(state.snapshot().mode === 'idle', '挥手 2.4 秒后结束');
  assert(state.handleHookEvent({ phase: 'failed', id: 's1' }) === true, '工具失败动作照常触发');
  now += 900;
  assert(state.snapshot().mode === 'failed', '工具失败设 1 秒：0.9 秒时还在播');
  now += 200;
  assert(state.snapshot().mode === 'idle', '工具失败 1 秒后结束');
  assert(state.handleHookEvent({ phase: 'permission', id: 's1' }) === true, '权限确认的跳跃照常触发');
  now += 2900;
  assert(state.snapshot().mode === 'jumping', '跳跃设 3 秒：2.9 秒时还在播');
  now += 200;
  assert(state.snapshot().mode === 'idle', '跳跃 3 秒后结束');

  // 改设置只影响之后出现的过场：正在播的按原来的时间结束
  state.setTiming(withTiming({ toolFailed: { staySec: 0.5 } }));
  state.handleHookEvent({ phase: 'failed', id: 's1' });
  state.setTiming(withTiming({ toolFailed: { staySec: 5 } }));
  now += 600;
  assert(state.snapshot().mode === 'idle', '工具失败按改之前的 0.5 秒结束，不被之后的设置拉长');
}

// —— 5. CLI 日志解析与增量读取 ——
{
  const ev = (o) => JSON.stringify(o);
  assert(parseTurnLogLine(ev({ timestamp: '2026-12-22T01:00:00Z', sessionId: 'sess_1', event: 'turn.started', turnId: 't1' })).kind === 'started', '解析 turn.started');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_subagent_agent_1', event: 'turn.completed', turnId: 't1' })) === null, '子代理会话事件跳过');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_1', event: 'turn.completed', context: { parentSessionId: 'sess_p' } })) === null, '带 parentSessionId 的事件跳过');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_1', event: 'turn.failed', status: 'failed', error: { code: 'UNKNOWN_ERROR' } })).kind === 'failed', '普通失败归为 failed');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_1', event: 'turn.failed', status: 'cancelled', error: { code: 'TURN_CANCELLED' } })).kind === 'cancelled', 'cancelled 状态归为手动停止');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_1', event: 'turn.failed', status: 'failed', error: { code: 'TURN_CANCELLED' } })).kind === 'cancelled', 'TURN_CANCELLED 错误码归为手动停止');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_1', event: 'turn.failed', status: 'failed', cancelled_by_user: 1 })).kind === 'cancelled', 'cancelled_by_user=1 归为手动停止');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_1', event: 'turn.failed', status: 'interrupted' })).kind === 'cancelled', 'interrupted 不算失败');
  assert(parseTurnLogLine(ev({ sessionId: 'sess_1', event: 'turn.failed', error: { code: 'TURN_CANCELLED' } })).kind === 'cancelled', '只有错误码的取消也归为手动停止');
  assert(parseTurnLogLine('not json') === null && parseTurnLogLine(ev({ event: 'model.request.failed' })) === null, '坏行与其他事件返回空');

  const logDir = join(root, 'logs');
  mkdirSync(logDir, { recursive: true });
  let fixedNow = new Date(2026, 11, 22, 10, 0, 0).getTime();
  const name = zcodeLogName(new Date(fixedNow));
  writeFileSync(join(logDir, name), ev({ sessionId: 'sess_old', event: 'turn.completed', turnId: 'old' }) + '\n');
  const got = [];
  const tail = createPetLogTail({ logDirFn: () => logDir, now: () => fixedNow, onEvent: (e) => got.push(e), initialOffset: 'start' });
  tail.pollOnce();
  assert(got.length === 1 && got[0].id === 'sess_old' && got[0].kind === 'completed', '从头读取已有日志');
  const before = got.length;
  writeFileSync(join(logDir, name), ev({ sessionId: 'sess_1', event: 'turn.completed', turnId: 't1' }) + '\n', { flag: 'a' });
  tail.pollOnce();
  assert(got.length === before + 1 && got[got.length - 1].id === 'sess_1', '只有换行的完整行被读到');
  const line = ev({ sessionId: 'sess_2', event: 'turn.failed', turnId: 't2', status: 'cancelled' });
  writeFileSync(join(logDir, name), line.slice(0, 20), { flag: 'a' });
  tail.pollOnce();
  assert(got.length === before + 1, '不完整的行先留在缓冲里');
  writeFileSync(join(logDir, name), line.slice(20) + '\n', { flag: 'a' });
  tail.pollOnce();
  assert(got.length === before + 2 && got[got.length - 1].kind === 'cancelled', '补全后的行被解析');
  // 重复的同一回合事件在短时间跳过
  appendFileSync(join(logDir, name), line + '\n');
  tail.pollOnce();
  assert(got.length === before + 2, '同一回合重复行去重');
  // 跨天切到新文件
  fixedNow = new Date(2026, 11, 23, 0, 0, 10).getTime();
  const nextName = zcodeLogName(new Date(fixedNow));
  writeFileSync(join(logDir, nextName), ev({ sessionId: 'sess_3', event: 'turn.started', turnId: 't3' }) + '\n');
  tail.pollOnce();
  assert(got.some((e) => e.id === 'sess_3' && e.kind === 'started'), '跨天后读取新一天的日志');
  tail.stop();
  const late = [];
  const tailEnd = createPetLogTail({ logDirFn: () => logDir, now: () => fixedNow, onEvent: (e) => late.push(e), initialOffset: 'end' });
  tailEnd.pollOnce();
  assert(late.length === 0, '默认从文件末尾开始，不重放历史');
}

// —— 6. Electron 下载源选择与压缩包解压 ——
{
  assert(electronArtifact('linux', 'x64').fileName === `electron-v${ELECTRON_VERSION}-linux-x64.zip`, 'Linux x64 包名');
  assert(electronArtifact('win32', 'x64').fileName === `electron-v${ELECTRON_VERSION}-win32-x64.zip`, 'Windows x64 包名');
  assert(electronArtifact('darwin', 'arm64').fileName === `electron-v${ELECTRON_VERSION}-darwin-arm64.zip`, 'macOS arm64 包名');
  let badArch = false;
  try { electronArtifact('linux', 'mips'); } catch { badArch = true; }
  assert(badArch, '未知架构报错');
  assert(electronSourceOrder('zh-CN').join(',') === 'npmmirror,github', '中文界面先试 npmmirror 再回退 GitHub');
  assert(electronSourceOrder('en-US').join(',') === 'github,npmmirror', '其他语言先试 GitHub 再回退 npmmirror');
  assert(electronSourceOrder('ja-JP')[0] === 'github', '日语也先试 GitHub');
  const zh = downloadSources('zh-CN', 'http://127.0.0.1:7890');
  assert(zh[0].id === 'npmmirror' && zh[0].proxyUrl === '', 'npmmirror 源不走代理');
  assert(zh[1].id === 'github' && zh[1].proxyUrl === 'http://127.0.0.1:7890', '官方 GitHub 源走软件代理');
  const en = downloadSources('en-US', 'http://127.0.0.1:7890');
  assert(en[0].id === 'github' && en[0].proxyUrl === 'http://127.0.0.1:7890', '其他语言 GitHub 优先且带代理');
  assert(en[1].id === 'npmmirror' && en[1].proxyUrl === '', '回退 npmmirror 不带代理');

  // 构造一个含 stored 与 deflate 条目的 zip，验证解压
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
    return table;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeZip = (entries) => {
    const parts = [];
    const central = [];
    let offset = 0;
    for (const e of entries) {
      const nameBuf = Buffer.from(e.name, 'utf8');
      const data = e.data || Buffer.alloc(0);
      const method = e.method || 0;
      const comp = method === 8 ? deflateRawSync(data) : data;
      const crc = crc32(data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(comp.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      parts.push(local, nameBuf, comp);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE(0x031e, 4);
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(method, 10);
      cen.writeUInt32LE(crc, 16);
      cen.writeUInt32LE(comp.length, 20);
      cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(nameBuf.length, 28);
      cen.writeUInt32LE((((e.mode || 0o100644) << 16) >>> 0), 38);
      cen.writeUInt32LE(offset, 42);
      central.push(cen, nameBuf);
      offset += 30 + nameBuf.length + comp.length;
    }
    const cdSize = central.reduce((n, b) => n + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, ...central, eocd]);
  };

  const exeData = Buffer.from('#!/bin/sh\necho fake electron\n');
  const zipBuf = makeZip([
    { name: 'electron', data: exeData, method: 8, mode: 0o100755 },
    { name: 'version', data: Buffer.from('45.5.0\n'), method: 0 },
    { name: 'resources/app.txt', data: Buffer.from('hello'), method: 8 },
    { name: '../escape.txt', data: Buffer.from('bad'), method: 0 },
  ]);
  const zipFile = join(root, 'fake-electron.zip');
  writeFileSync(zipFile, zipBuf);
  const outDir = join(root, 'unzipped');
  const progress = [];
  await extractZip(zipFile, outDir, { onProgress: (p) => progress.push(p) });
  assert(readFileSync(join(outDir, 'electron')).equals(exeData), '解压 deflate 文件内容正确');
  assert(readFileSync(join(outDir, 'version'), 'utf8').trim() === '45.5.0', '解压 stored 文件内容正确');
  assert(readFileSync(join(outDir, 'resources', 'app.txt'), 'utf8') === 'hello', '解压嵌套目录文件');
  assert(!existsSync(join(root, 'escape.txt')), '路径越界的压缩包条目被忽略');
  if (process.platform !== 'win32') {
    const mode = (await import('node:fs')).statSync(join(outDir, 'electron')).mode & 0o777;
    assert((mode & 0o111) !== 0, '解压保留可执行权限');
  }
  assert(progress.length >= 3 && progress[progress.length - 1].entriesDone === 3, '解压进度回调计数');

  // 整个 Electron 下载流程（用假 fetch 返回上面的 zip）
  const electronRoot = join(root, 'electron-data');
  const seenUrls = [];
  const fakeFetch = async (url) => {
    seenUrls.push(url);
    return new Response(zipBuf, { status: 200, headers: { 'content-length': String(zipBuf.length) } });
  };
  const result = await ensureElectron({ dataRoot: electronRoot, locale: 'zh-CN', platform: 'linux', arch: 'x64', fetchImpl: fakeFetch });
  assert(result.downloaded === true && existsSync(result.exePath), '中文界面首次启用解压出 Electron 可执行文件');
  assert(seenUrls[0].includes('npmmirror.com/mirrors/electron/') && seenUrls[0].includes(ELECTRON_VERSION), '中文界面先下载 npmmirror 源');
  const second = await ensureElectron({ dataRoot: electronRoot, locale: 'en-US', platform: 'linux', arch: 'x64', fetchImpl: fakeFetch });
  assert(second.downloaded === false && second.exePath === result.exePath, '已下载过不重复下载');
}

// —— 7. 宠物子进程协议（用假的 Electron 脚本） ——
{
  const fakeDir = join(root, 'fake-electron-bin');
  mkdirSync(fakeDir, { recursive: true });
  const fakeExe = join(fakeDir, 'electron-fake');
  const fakeLog = join(root, 'fake-pet.log');
  writeFileSync(fakeExe, `#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const log = process.env.FAKE_PET_LOG;
const append = (s) => { if (log) fs.appendFileSync(log, s + '\\n'); };
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
append('ENV_RUN_AS_NODE=' + (process.env.ELECTRON_RUN_AS_NODE || ''));
let ready = false;
let askedMenu = false;
let switched = false;
setTimeout(() => { ready = true; send({ type: 'ready' }); }, 60);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  append('IN ' + line);
  if (!line.trim()) return;
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'config' && ready && !askedMenu) {
    askedMenu = true;
    setTimeout(() => send({ type: 'focusZcode' }), 40);
    setTimeout(() => send({ type: 'contextMenu' }), 80);
  }
  if (m.type === 'showMenu' && !switched) {
    switched = true;
    send({ type: 'setPet', petId: 'cat' });
    setTimeout(() => send({ type: 'disablePet' }), 120);
  }
  if (m.type === 'quit') setTimeout(() => process.exit(0), 10);
});
process.on('SIGTERM', () => process.exit(0));
`, 'utf8');
  chmodSync(fakeExe, 0o755);

  const home = join(root, 'host-home');
  const catDir = join(home, '.petdex', 'pets', 'cat');
  mkdirSync(catDir, { recursive: true });
  writeFileSync(join(catDir, 'pet.json'), JSON.stringify({ id: 'cat', displayName: 'Cat', spritesheetPath: 's.webp' }));
  writeFileSync(join(catDir, 's.webp'), Buffer.from('RIFFxxxxWEBP'));

  // 宿主内存里的配置带着旧版存的运行中停顿 0.8 秒：下发前同样被改回 0 秒
  let memConfig = { pet: { enabled: true, petId: 'ikunchick', scale: 0.3, alwaysOnTop: true, patrol: true, patrolPauseMin: 5, notifyDone: true, notifyFail: true, actionTiming: { running: { speed: 1.1, pauseSec: 0.8 } } } };
  let focusCalls = 0;
  let marketFetches = 0;
  const configFile = join(root, 'host-zcodepro.json');
  const hostLogDir = join(root, 'host-logs');
  mkdirSync(hostLogDir, { recursive: true });
  process.env.ZCODEPRO_PET_ELECTRON_PATH = fakeExe;
  process.env.FAKE_PET_LOG = fakeLog;
  const prevRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  const host = createPetHost({
    dataRoot: join(root, 'host-data'),
    configFile,
    loadConfig: () => ({ ...memConfig, pet: { ...memConfig.pet } }),
    saveConfig: (_f, cfg) => { memConfig = { ...cfg, pet: { ...cfg.pet } }; return true; },
    withConfigLock: async (_f, fn) => fn(),
    logDirFn: () => hostLogDir,
    getProxyUrl: () => '',
    initialLangFn: () => 'zh-CN',
    platform: 'linux',
    arch: 'x64',
    petAppDir: join(root, 'fake-app'),
    homeDir: home,
    getTodayUsage: () => ({ tokens: 12345, calls: 3 }),
    focusZcode: () => { focusCalls += 1; },
    marketFetchImpl: async () => { marketFetches += 1; return new Response('{}', { status: 200 }); },
  });
  mkdirSync(join(root, 'fake-app'), { recursive: true });
  writeFileSync(join(root, 'fake-app', 'main.cjs'), '// fake app for test\n');
  await host.start(memConfig, { lang: 'zh-CN' });
  assert(await waitFor(() => host.getStatus().phase === 'running'), '宠物进程启动并收到 ready 后进入 running');
  const statusTiming = host.getStatus().pet.actionTiming;
  assert(statusTiming.running.speed === 1.1 && statusTiming.running.pauseSec === 0 && statusTiming.idle.pauseSec === 3, '宿主 getStatus 给出的动作节奏里，运行中的 0.8 秒同样是 0，速度和别的项照旧');
  assert(await waitFor(() => focusCalls === 1), '宠物请求聚焦时调用宿主唤起回调');
  assert(host.listPets().pets.filter((p) => p.source === 'builtin').map((p) => p.id).join(',') === 'ikunchick' && host.listPets().pets.some((p) => p.id === 'cat'), '宠物列表包含内置的 ikunchick 与安装的宠物');
  let deleteInUseBlocked = false;
  try { await host.deletePet('ikunchick'); } catch (err) { deleteInUseBlocked = err && err.code === 'pet-delete-in-use'; }
  assert(deleteInUseBlocked, '正在使用的宠物不能删除');
  host.report({ pageId: 'page-1', lang: 'zh-CN', running: ['sess_a'], waiting: [], titles: { sess_a: '任务A' } });
  assert((await waitFor(() => host._debug().petState.mode === 'running')), '上报运行中后状态变成 running');
  assert(host.handleHookEvent({ hookEventName: 'PreToolUse', sessionId: 'sess_a', toolName: 'Read', toolInput: { file_path: '/tmp/a.ts' } }) === true, '宿主接收工具级 hook');
  assert(host._debug().petState.notice === null, '工具级 hook 只播动作不弹气泡');
  let testRes = host.handleTest('done');
  assert(testRes.ok === true, '运行中可点测试通知');
  assert(await waitFor(() => host._debug().petState.mode === 'review' && host._debug().petState.notice && host._debug().petState.notice.kind === 'done'), '测试完成产生 4 秒复核和气泡');
  const previewRes = host.setPreview('waving');
  assert(previewRes.ok === true, '设置预览动作成功');
  assert(await waitFor(() => {
    try { return readFileSync(fakeLog, 'utf8').includes('"type":"preview"') && readFileSync(fakeLog, 'utf8').includes('"mode":"waving"'); } catch { return false; }
  }), '宠物进程收到预览指令');
  assert(await waitFor(() => {
    try { return readFileSync(fakeLog, 'utf8').includes('"type":"showMenu"'); } catch { return false; }
  }), '右键菜单请求后宿主下发菜单数据');
  assert(await waitFor(() => memConfig.pet.petId === 'cat'), '菜单切换宠物写回配置');
  assert(await waitFor(() => memConfig.pet.enabled === false && host.getStatus().enabled === false), '菜单关闭宠物写回 enabled=false 并停掉进程');
  assert(await waitFor(() => host._debug().hasChild === false), '关闭后宠物子进程已退出');
  const logText = readFileSync(fakeLog, 'utf8');
  assert(logText.includes('"type":"config"') && logText.includes('"spritesheetPath"'), '宠物进程收到配置与精灵图路径');
  assert(logText.includes('"actionTiming":{"idle":{"speed":1,"pauseSec":3},"running":{"speed":1.1,"pauseSec":0}') && logText.includes('"toolFailed":{"staySec":2.4}'), '宠物进程收到的配置带按动作的动作节奏表：运行中的 0.8 秒已改成 0，速度 1.1 照旧');
  assert(!logText.includes('"running":{"speed":1.1,"pauseSec":0.8}'), '下发给宠物进程的配置里没有运行中停顿 0.8 秒');
  assert(logText.includes('"type":"state"') && logText.includes('"status":"已完成"'), '状态消息带本地化气泡文案');
  assert(logText.includes('"usage":{"title":"今日用量","status":"1.2万 · 3 次调用"}'), '状态消息带今日用量文案');
  assert(logText.includes('ENV_RUN_AS_NODE=\n'), '宠物子进程不继承 ELECTRON_RUN_AS_NODE');
  assert(logText.includes('"type":"showMenu"') && logText.includes('"switchPet":"切换宠物"'), '右键菜单文案为中文');
  const hidBuiltin = await host.deletePet('ikunchick');
  assert(hidBuiltin && hidBuiltin.pets && !hidBuiltin.pets.some((p) => p.id === 'ikunchick') && memConfig.pet.deletedBuiltinPets.includes('ikunchick') && host.listPets().builtinId === 'ikunchick', '关闭宠物后可以删除内置宠物，默认内置 id 不受影响');
  const deletedCat = await host.deletePet('cat');
  assert(deletedCat && deletedCat.pets && !deletedCat.pets.some((p) => p.id === 'cat'), '关闭宠物后可以删除正在选中的宠物');
  const restoredPack = await host.downloadMarketPet('ikunchick');
  assert(restoredPack && restoredPack.id === 'ikunchick' && restoredPack.source === 'builtin', '市场里重新下载被删除的内置宠物时直接恢复内置包');
  assert(marketFetches === 0, '恢复内置宠物不需要联网');
  assert(!memConfig.pet.deletedBuiltinPets.includes('ikunchick') && !host.listPets().pets.some((p) => p.id === 'cat'), '恢复只动这一只，其他已删除的宠物保持删除');
  assert(host.listPets().pets.some((p) => p.id === 'ikunchick'), '恢复后宠物列表重新出现这一只');
  let builtinOverwrite = false;
  try { await host.downloadMarketPet('ikunchick'); } catch { builtinOverwrite = true; }
  assert(builtinOverwrite && marketFetches === 0, '没有删除的内置宠物不能通过市场下载覆盖');
  host.dispose();
  delete process.env.ZCODEPRO_PET_ELECTRON_PATH;
  delete process.env.FAKE_PET_LOG;
  if (prevRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
  else process.env.ELECTRON_RUN_AS_NODE = prevRunAsNode;
}

// —— 8. helper 配置与桌面宠物路由 ——
{
  process.env.HOME = join(root, 'helper-home');
  process.env.USERPROFILE = process.env.HOME;
  mkdirSync(join(process.env.HOME, '.petdex', 'pets', 'installed'), { recursive: true });
  writeFileSync(join(process.env.HOME, '.petdex', 'pets', 'installed', 'pet.json'), JSON.stringify({ id: 'installed', displayName: 'Installed', spritesheetPath: 's.webp' }));
  writeFileSync(join(process.env.HOME, '.petdex', 'pets', 'installed', 's.webp'), Buffer.from('RIFFxxxxWEBP'));
  process.env.ZCODE_LOG_DIR = join(root, 'maybe-logs');
  const freePort = await new Promise((resolvePort) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolvePort(p));
    });
  });
  const dataRoot = join(root, 'helper-data');
  const token = 'pet-test-token';
  const server = await startHelper({
    port: freePort,
    token,
    dataRoot,
    state: { noHeadroomHook: true, noToolNameCheck: true },
    agentsFile: join(root, 'AGENTS.md'),
    visionFile: join(root, 'vision.json'),
    translateFile: join(root, 'translate.json'),
    quickPromptFile: join(root, 'quick.json'),
    zcodeConfigFile: join(root, 'zcode-config.json'),
    listenTries: 5,
  });
  const base = `http://127.0.0.1:${freePort}`;
  const req = (path, method = 'GET', body = null) => fetch(base + path, {
    method,
    headers: { 'X-ZCodePro-Token': token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json());
  const cfgRes = await req('/config');
  assert(cfgRes.ok && cfgRes.config.pet && cfgRes.config.pet.enabled === false && cfgRes.config.pet.scale === 0.5, 'GET /config 带宠物默认配置');
  const cfgTiming = cfgRes.config.pet.actionTiming;
  assert(cfgTiming.idle.pauseSec === 3 && cfgTiming.running.pauseSec === 0 && cfgTiming.toolFailed.staySec === 2.4 && cfgTiming.jumping.staySec === 1.5 && Object.keys(cfgTiming).length === 13, 'GET /config 带动作节奏的默认值');
  assert(cfgRes.config.proxyScopes.petMarket === true && cfgRes.config.proxyScopes.plugins === true && cfgRes.config.proxyScopes.sync === false, '“桌面宠物市场”代理开关默认开，其余三项默认值不变');
  const saveRes = await req('/config', 'POST', { pet: { scale: 5, patrolPauseMin: 0, alwaysOnTop: false } });
  assert(saveRes.ok && saveRes.config.pet.scale === 2 && saveRes.config.pet.patrolPauseMin === 1 && saveRes.config.pet.alwaysOnTop === false, 'POST /config 校验并保存宠物配置');
  const scopeRes = await req('/config', 'POST', { proxyScopes: { petMarket: false } });
  assert(scopeRes.ok && scopeRes.config.proxyScopes.petMarket === false && scopeRes.config.proxyScopes.plugins === true && scopeRes.config.proxyScopes.deps === true && scopeRes.config.proxyScopes.sync === false, 'POST /config 只改“桌面宠物市场”这一项代理开关');
  const onDisk = JSON.parse(readFileSync(join(dataRoot, 'zcodepro.json'), 'utf8'));
  assert(onDisk.pet && onDisk.pet.scale === 2 && onDisk.pet.enabled === false, '宠物配置写入 zcodepro.json');
  assert(loadConfig(join(dataRoot, 'zcodepro.json')).pet.notifyDone === true, 'loadConfig 补齐宠物配置默认值');
  const paceRes = await req('/config', 'POST', { pet: { actionTiming: { idle: { speed: 99, pauseSec: 1.3 }, waiting: { staySec: 1.26 }, nope: { speed: 2 } } } });
  const pacePet = paceRes.config && paceRes.config.pet;
  const paceTiming = pacePet && pacePet.actionTiming;
  assert(paceRes.ok && paceTiming.idle.speed === 2 && paceTiming.idle.pauseSec === 1.3 && paceTiming.waiting.staySec === 1.3 && !('nope' in paceTiming), 'POST /config 校验动作节奏：越界收回边界、按步长取整，不认识的项丢掉');
  assert(paceTiming.running.pauseSec === 0 && paceTiming.waiting.speed === 1 && paceTiming.toolFailed.staySec === 2.4, '只改了三项，动作节奏表里其他项保持原值');
  const paceOnDisk = JSON.parse(readFileSync(join(dataRoot, 'zcodepro.json'), 'utf8'));
  assert(paceOnDisk.pet.actionTiming.idle.speed === 2 && paceOnDisk.pet.actionTiming.waiting.staySec === 1.3 && paceOnDisk.pet.scale === 2, '动作节奏写进 zcodepro.json，其他宠物设置保留');
  assert(loadConfig(join(dataRoot, 'zcodepro.json')).pet.actionTiming.review.staySec === 4, 'loadConfig 读回动作节奏表并补齐默认值');
  // 旧版存过的配置文件里运行中停顿写着 0.8 秒：接口读出来是 0 秒，再保存一次后文件里也写成 0；以后特意填 0.8 同样存成 0
  const legacyDisk = JSON.parse(readFileSync(join(dataRoot, 'zcodepro.json'), 'utf8'));
  writeFileSync(join(dataRoot, 'zcodepro.json'), JSON.stringify({ ...legacyDisk, pet: { ...legacyDisk.pet, actionTiming: { ...legacyDisk.pet.actionTiming, running: { speed: 1.1, pauseSec: 0.8 } } } }));
  const legacyGet = await req('/config');
  const legacyTiming = legacyGet.config && legacyGet.config.pet && legacyGet.config.pet.actionTiming;
  assert(legacyGet.ok && legacyTiming.running.pauseSec === 0 && legacyTiming.running.speed === 1.1 && legacyTiming.idle.pauseSec === 1.3, 'GET /config：文件里运行中停顿写着 0.8 秒的旧配置读出来是 0 秒，速度和别的项照旧');
  const againRes = await req('/config', 'POST', { pet: { scale: 0.6 } });
  const againDisk = JSON.parse(readFileSync(join(dataRoot, 'zcodepro.json'), 'utf8'));
  assert(againRes.ok && againDisk.pet.actionTiming.running.pauseSec === 0 && againDisk.pet.scale === 0.6, '存别的宠物设置时，文件里运行中停顿的 0.8 秒一并写成 0');
  const typedRes = await req('/config', 'POST', { pet: { actionTiming: { running: { pauseSec: 0.8 } } } });
  const typedDisk = JSON.parse(readFileSync(join(dataRoot, 'zcodepro.json'), 'utf8'));
  assert(typedRes.ok && typedRes.config.pet.actionTiming.running.pauseSec === 0 && typedDisk.pet.actionTiming.running.pauseSec === 0, '特意把运行中停顿填成 0.8 秒：接口返回和文件里都是 0 秒');
  const statusRes = await req('/pet/status');
  assert(statusRes.ok && statusRes.phase === 'stopped' && statusRes.enabled === false && statusRes.pet, 'GET /pet/status 返回未启用状态');
  const petsRes = await req('/pet/pets');
  assert(petsRes.ok && petsRes.builtinId === 'ikunchick' && ['ikunchick', 'installed'].every((id) => petsRes.pets.some((p) => p.id === id)) && petsRes.pets.filter((p) => p.source === 'builtin').length === 1, 'GET /pet/pets 扫描内置和 ~/.petdex/pets，并带默认内置 id');
  const testRes = await req('/pet/test', 'POST', { kind: 'failed' });
  assert(testRes.ok === false && testRes.code === 'pet-not-running', '未启用时测试通知返回 pet-not-running');
  const previewRes = await req('/pet/preview', 'POST', { mode: 'waving' });
  assert(previewRes.ok === true && previewRes.running === false, '未启用时可记录预览但不运行');
  const reportRes = await req('/pet/report', 'POST', { pageId: 'p', lang: 'zh-CN', running: [], waiting: [] });
  assert(reportRes.ok === true, 'POST /pet/report 受理上报');
  const badPreview = await req('/pet/preview', 'POST', { mode: 'nope' });
  assert(badPreview.ok === false && badPreview.code === 'invalid-preview', '非法预览动作被拒绝');
  assert(statusRes.hooksEnabled === false, 'GET /pet/status 带 hooks 总开关状态');
  const hookDesc = petHookDescriptorPath(dataRoot);
  const hookDescJson = existsSync(hookDesc) ? JSON.parse(readFileSync(hookDesc, 'utf8')) : null;
  assert(hookDescJson && hookDescJson.port === freePort && hookDescJson.token === token, 'helper 启动后写入工具 hook 描述文件');
  const hookRes = await req('/pet/hook', 'POST', { hookEventName: 'PreToolUse', sessionId: 's', toolName: 'Read' });
  assert(hookRes.ok === true, 'POST /pet/hook 受理转发');
  const importRes = await req('/pet/import', 'POST', { fileName: 'x.png', dataBase64: '' });
  assert(importRes.ok === false && importRes.code === 'pet-import-failed', 'POST /pet/import 拒绝空内容');
  const deleteRes = await req('/pet/delete', 'POST', { id: 'ikunchick' });
  assert(deleteRes.ok === true && deleteRes.pet && Array.isArray(deleteRes.pet.deletedBuiltinPets) && deleteRes.pet.deletedBuiltinPets.includes('ikunchick') && Array.isArray(deleteRes.pets) && !deleteRes.pets.some((p) => p.id === 'ikunchick'), 'POST /pet/delete 关闭宠物后可删除内置宠物');
  const downloadRes = await req('/pet/market/download', 'POST', { id: '../bad' });
  assert(downloadRes.ok === false && downloadRes.code === 'pet-market-failed', 'POST /pet/market/download 拒绝非法 id');
  const badPosterRes = await req('/pet/market/image?url=' + encodeURIComponent('http://example.com/x.webp'));
  assert(badPosterRes.ok === false && badPosterRes.code === 'pet-market-failed', 'GET /pet/market/image 拒绝非市场图片地址');
  try { server.close(); server.closeAllConnections?.(); } catch { /* ignore */ }
  try { dispose(); } catch { /* ignore */ }
}

// —— 9. 工具级状态、Stop 去重与用量文案 ——
{
  let now = 2_000_000;
  const state = createPetState({ now: () => now, texts: petTexts('zh') });
  state.handleHookEvent({ phase: 'greet', id: 's1' });
  let snap = state.snapshot();
  assert(snap.mode === 'waving' && snap.notice === null, 'SessionStart 播挥手动作，不弹工具气泡');
  now += PET_OVERLAY_MS;
  state.snapshot();
  state.handleHookEvent({ phase: 'start', id: 's1', tool: 'Read', target: 'a.ts' });
  snap = state.snapshot();
  assert(snap.mode === 'idle' && snap.notice === null, '普通工具 PreToolUse 不播动作、不弹气泡');
  state.handleHookEvent({ phase: 'start', id: 's1', tool: 'Task', target: 'explore' });
  snap = state.snapshot();
  assert(snap.mode === 'jumping' && snap.notice === null, '子代理 PreToolUse 播跳跃动作，不弹工具气泡');
  now += PET_OVERLAY_MS;
  state.snapshot();
  state.handleHookEvent({ phase: 'done', id: 's1', tool: 'Read', target: 'a.ts' });
  snap = state.snapshot();
  assert(snap.mode === 'idle' && snap.notice === null, 'PostToolUse 不播动作、不弹气泡');
  state.handleHookEvent({ phase: 'permission', id: 's1', tool: 'Bash', target: 'rm -rf build' });
  snap = state.snapshot();
  assert(snap.mode === 'jumping' && snap.notice === null, 'PermissionRequest 播跳跃动作，不弹工具气泡');
  state.handleHookEvent({ phase: 'thinking', id: 's1' });
  snap = state.snapshot();
  assert(snap.mode === 'waiting' && snap.notice === null, 'UserPromptSubmit 播等待动作，不弹工具气泡');
  state.handleHookEvent({ phase: 'failed', id: 's1', tool: 'Bash', target: 'npm test', detail: 'exit 1' });
  snap = state.snapshot();
  assert(snap.mode === 'failed' && snap.notice === null, 'PostToolUseFailure 播失败动作，不弹工具气泡');

  // Stop 与 CLI 日志同回合去重
  state.handleHookEvent({ phase: 'stop', id: 's2', turnId: 't1', responseText: '第一行回答\n第二行' });
  snap = state.snapshot();
  assert(snap.mode === 'review' && snap.notice && snap.notice.kind === 'done' && snap.notice.title === '第一行回答', 'Stop 播完成过场并显示回复摘要');
  now += PET_OVERLAY_MS;
  snap = state.snapshot();
  assert(snap.mode === 'idle' && snap.notice === null, 'Stop 过场结束后回空闲');
  state.handleLogEvent({ kind: 'completed', id: 's2', turnId: 't1' }, { title: '任务2' });
  snap = state.snapshot();
  assert(snap.mode === 'idle' && snap.notice === null, '同回合的 CLI 完成日志不重复弹气泡');

  state.handleLogEvent({ kind: 'completed', id: 's3', turnId: 't2' }, { title: '任务3' });
  now += PET_OVERLAY_MS;
  snap = state.snapshot();
  assert(snap.notice && snap.notice.title === '任务3', '无 hook 时 CLI 日志完成提醒照常工作');
  now += PET_NOTICE_MS;
  state.snapshot();
  state.handleHookEvent({ phase: 'stop', id: 's3', turnId: 't2', responseText: '重复回复' });
  snap = state.snapshot();
  assert(snap.mode === 'idle' && snap.notice === null, '已由 CLI 日志处理的回合不再处理 Stop');

  state.setNotify({ fail: false });
  state.handleHookEvent({ phase: 'failed', id: 's4', tool: 'Read', target: 'b.ts', detail: 'boom' });
  snap = state.snapshot();
  assert(snap.mode === 'failed' && snap.notice === null, '关闭失败气泡时工具失败只播动作');
}

// —— 10. hook 事件归一化与登记 ——
{
  const ev1 = normalizeHookEvent({ hookEventName: 'PreToolUse', sessionId: 's', toolName: 'Read', toolInput: { file_path: '/x/y/a.ts' } });
  assert(ev1 && ev1.phase === 'start' && ev1.target === 'a.ts', 'hook 事件：PreToolUse 解析文件名');
  const ev2 = normalizeHookEvent({ hook_event_name: 'PostToolUseFailure', session_id: 's', tool_name: 'Bash', tool_input: { command: 'npm test -- --watch' }, error: { message: 'exit 1' } });
  assert(ev2 && ev2.phase === 'failed' && ev2.tool === 'Bash' && ev2.target.includes('npm test') && ev2.detail === 'exit 1', 'hook 事件：PostToolUseFailure 解析错误');
  const ev3 = normalizeHookEvent({ hookEventName: 'Stop', sessionId: 's', turnId: 't', lastAssistantMessage: 'done' });
  assert(ev3 && ev3.phase === 'stop' && ev3.responseText === 'done', 'hook 事件：Stop 解析回复');
  assert(normalizeHookEvent({ hookEventName: 'Unknown' }) === null && normalizeHookEvent(null) === null, '未知 hook 事件返回 null');

  const cfgFile = join(root, 'zcode-hooks.json');
  writeFileSync(cfgFile, JSON.stringify({
    theme: 'dark',
    hooks: {
      enabled: false,
      events: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'other.mjs', timeout: 5 }] }],
      },
    },
  }));
  const script = petHookScriptPath();
  assert(existsSync(script), 'pet-hook.mjs 位于 hooks 目录');
  let r = registerPetHooks({ configFile: cfgFile, enabled: true, scriptPath: script, descriptorFile: '/tmp/pet-hook.json' });
  assert(r.ok && r.changed && r.registered, '开启工具级 hook 写入配置');
  let cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  assert(cfg.hooks.enabled === false, '登记 hook 不改 ZCode hooks 总开关');
  assert(PET_HOOK_EVENTS.every((ev) => Array.isArray(cfg.hooks.events[ev]) && cfg.hooks.events[ev].some((g) => g.hooks.some((h) => isOurPetHook(h, script)))), '七个 hook 事件都登记了宠物转发');
  assert(cfg.hooks.events.PreToolUse.some((g) => g.hooks.some((h) => h.command === 'other.mjs')), '登记 hook 保留用户原有条目');
  assert(cfg.theme === 'dark', '登记 hook 保留无关配置');
  r = registerPetHooks({ configFile: cfgFile, enabled: true, scriptPath: script, descriptorFile: '/tmp/pet-hook.json' });
  assert(r.ok && r.changed === false, '重复登记 hook 不重复写入');
  assert(hooksEnabled(cfgFile) === false, 'hooksEnabled 读取总开关');
  r = registerPetHooks({ configFile: cfgFile, enabled: false, scriptPath: script });
  assert(r.ok && r.changed, '关闭工具级 hook 摘除登记');
  cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  assert(!PET_HOOK_EVENTS.some((ev) => (cfg.hooks.events[ev] || []).some((g) => g.hooks.some((h) => isOurPetHook(h, script)))), '关闭后宠物 hook 条目全部摘除');
  assert(cfg.hooks.events.PreToolUse.some((g) => g.hooks.some((h) => h.command === 'other.mjs')), '关闭后保留用户原有条目');
  assert(petHookCommand(script, '/tmp/h.json', { electron: true, platform: 'win32' }).startsWith('set "ELECTRON_RUN_AS_NODE=1" && '), 'Windows hook 命令带 ELECTRON_RUN_AS_NODE');

  const descRoot = join(root, 'hook-desc-data');
  writePetHookDescriptor(descRoot, 4321, 'tok');
  const descFile = petHookDescriptorPath(descRoot);
  const desc = JSON.parse(readFileSync(descFile, 'utf8'));
  assert(desc.port === 4321 && desc.token === 'tok', '写入 hook 描述文件');
  assert(removePetHookDescriptor(descRoot, 'wrong') === false && existsSync(descFile), '错误 token 不删除 hook 描述文件');
  assert(removePetHookDescriptor(descRoot, 'tok') === true && !existsSync(descFile), '按 token 删除 hook 描述文件');

  // 转发脚本：stdin 的 JSON 发到本地 HTTP 服务
  const received = [];
  const srv = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, token: req.headers['x-zcodepro-token'], body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen));
  const port = srv.address().port;
  writePetHookDescriptor(descRoot, port, 'hook-token');
  const hookRun = await new Promise((resolveRun) => {
    const child = spawn(process.execPath, [script, descFile], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => resolveRun({ code, out, err }));
    child.stdin.end('{"hookEventName":"PreToolUse","toolName":"Read"}');
  });
  srv.close();
  assert(hookRun.code === 0 && hookRun.out === '', 'hook 转发脚本静默退出');
  assert(received.length === 1 && received[0].url === '/pet/hook' && received[0].token === 'hook-token' && received[0].body.includes('PreToolUse'), 'hook 转发脚本把事件 POST 给宿主');
}

// —— 11. 宠物市场、代理与本地导入/删除 ——
{
  // 市场走不走代理由“桌面宠物市场”开关决定：宿主把这一档的代理地址交给宠物宿主，关着时是空串（直连）
  {
    let marketScopeOn = true;
    const proxyHost = createPetHost({
      dataRoot: join(root, 'market-proxy-data'),
      configFile: '',
      loadConfig: () => ({ pet: defaultPetConfig() }),
      getProxyUrl: () => 'http://127.0.0.1:1',
      getMarketProxyUrl: () => (marketScopeOn ? 'http://127.0.0.1:7897' : ''),
      homeDir: join(root, 'market-proxy-home'),
    });
    assert(proxyHost._debug().marketProxy === 'http://127.0.0.1:7897', '“桌面宠物市场”开关开着时市场用软件代理');
    marketScopeOn = false;
    assert(proxyHost._debug().marketProxy === '', '“桌面宠物市场”开关关着时市场直连');
    proxyHost.dispose();
    const fallbackHost = createPetHost({
      dataRoot: join(root, 'market-proxy-data'),
      configFile: '',
      loadConfig: () => ({ pet: defaultPetConfig() }),
      getProxyUrl: () => 'http://127.0.0.1:1',
      homeDir: join(root, 'market-proxy-home'),
    });
    assert(fallbackHost._debug().marketProxy === 'http://127.0.0.1:1', '宿主没单独给市场代理时沿用运行组件下载那一档');
    fallbackHost.dispose();
  }
  const norm = normalizeMarketPet({ id: 'cat', displayName: 'Cat', spritesheetUrl: 'https://x/a.webp', validationReport: { atlasSize: '1536x2288' } });
  assert(norm && norm.spriteRows === 11 && norm.spriteVersionNumber === 2, '市场宠物解析 v2 11 行图集');
  assert(!('posterLayout' in norm), 'codex-pets.net 的条目不带预览图排版标记，缩略图照旧居中裁切');
  assert(norm.pageUrl === 'https://codex-pets.net/#/pets/cat', 'codex-pets.net 的条目带这只宠物的网页地址，设置页点名称时打开');
  assert(norm.author === '' && norm.likeCount === 0, 'codex-pets.net 的条目没给作者和喜欢数时是空串和 0');
  const withMeta = normalizeMarketPet({ id: 'cat2', displayName: 'Cat 2', ownerName: ' Ann ', likeCount: '7', viewCount: 1234, uploadedAt: '2026-05-03T10:00:00Z', spritesheetUrl: 'https://x/a.webp' });
  assert(withMeta.author === 'Ann' && withMeta.likeCount === 7 && withMeta.viewCount === 1234 && withMeta.uploadedAt === '2026-05-03T10:00:00Z', 'codex-pets.net 的条目带作者名、喜欢数、浏览数和上传时间（设置页卡片第二行显示）');
  const realSprite = readFileSync(join(BUILTIN_PETS_DIR, 'ikunchick', 'spritesheet.webp'));
  const size = imageSize(realSprite);
  assert(detectImage(realSprite) === 'webp' && size && size.width === 1536 && size.height === 1872, '读取内置 WebP 精灵图尺寸');

  const seen = [];
  const searchFetch = async (url) => {
    seen.push(url);
    return new Response(JSON.stringify({
      pets: [{ id: 'cat', displayName: 'Cat', description: 'meow', spritesheetUrl: 'https://cdn/cat.webp', validationReport: { atlasSize: '1536x1872' } }],
      page: 2, pageSize: 12, total: 30, totalPages: 3,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const sr = await searchMarket({ q: 'cat', kind: 'animal', page: 2, pageSize: 12, fetchImpl: searchFetch });
  assert(seen.length === 1 && seen[0].startsWith(MARKET_BASE + '/api/pets?') && seen[0].includes('q=cat') && seen[0].includes('kind=animal') && seen[0].includes('page=2') && seen[0].includes('pageSize=12'), '市场搜索带查询参数');
  assert(sr.pets.length === 1 && sr.pets[0].id === 'cat' && sr.totalPages === 3, '市场搜索结果归一化');
  const sortSeen = [];
  const sortFetch = async (url) => {
    sortSeen.push(url);
    return new Response(JSON.stringify({ pets: [], page: 1, pageSize: 12, total: 0, totalPages: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await searchMarket({ sort: 'popular', page: 3, pageSize: 12, fetchImpl: sortFetch });
  assert(sortSeen[0].includes('sort=popular') && sortSeen[0].includes('page=3'), '市场搜索带上排序参数');
  await searchMarket({ sort: 'random', page: 5, random: 'abc-123', pageSize: 12, fetchImpl: sortFetch });
  await searchMarket({ sort: 'random', random: 'bad token!', pageSize: 12, fetchImpl: sortFetch });
  assert(sortSeen.length === 3 && sortSeen.slice(1).every((u) => u.includes('sort=random') && u.includes('page=1')), '随机排序只请求第 1 页');
  assert(sortSeen[1].includes('random=abc-123'), '随机排序带上调用方给的 random 值');
  const genToken = new URL(sortSeen[2]).searchParams.get('random');
  assert(/^[A-Za-z0-9_-]{1,64}$/.test(genToken || ''), 'random 值不合法时宿主自己生成一个');

  const marketHome = join(root, 'market-home');
  const fakeSprite = Buffer.from('RIFFxxxxWEBP');
  const dlFetch = async (url) => {
    if (url.endsWith('/api/pets/cat')) {
      return new Response(JSON.stringify({ pet: { id: 'cat', displayName: 'Cat', description: 'meow', spritesheetUrl: 'https://cdn/cat.webp', validationReport: { atlasSize: '1536x1872' } } }), { status: 200 });
    }
    if (url === 'https://cdn/cat.webp') return new Response(fakeSprite, { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const dl = await downloadMarketPet({ id: 'cat', homeDir: marketHome, fetchImpl: dlFetch });
  assert(dl.id === 'cat' && listPetPacks({ home: marketHome }).some((p) => p.id === 'cat'), '市场下载写入 ~/.petdex/pets 并可扫描到');
  const dlMeta = JSON.parse(readFileSync(join(marketHome, '.petdex', 'pets', 'cat', 'pet.json'), 'utf8'));
  assert(dlMeta.displayName === 'Cat' && dlMeta.spritesheetPath === 'spritesheet.webp', '市场下载写入 pet.json');
  let builtinBlocked = false;
  try { await downloadMarketPet({ id: 'ikunchick', homeDir: marketHome, fetchImpl: dlFetch }); } catch { builtinBlocked = true; }
  assert(builtinBlocked, '市场下载不允许覆盖内置宠物');
  const testRes = await testMarket({ fetchImpl: async () => new Response(JSON.stringify({ pets: [] }), { status: 200 }) });
  assert(testRes.ok === true && typeof testRes.latencyMs === 'number', '市场连通性测试');
  const posterBuf = Buffer.from('RIFFxxxxWEBP');
  const posterRes = await fetchMarketImage({
    url: 'https://codex-pets.net/assets/poster-test.webp',
    fetchImpl: async () => new Response(posterBuf, { status: 200 }),
  });
  assert(posterRes.dataUrl === 'data:image/webp;base64,' + posterBuf.toString('base64'), '市场海报经宿主转成 data URL');
  let badPosterUrl = false;
  try {
    await fetchMarketImage({ url: 'https://example.com/x.webp', fetchImpl: async () => new Response(posterBuf) });
  } catch { badPosterUrl = true; }
  assert(badPosterUrl, '市场海报拒绝非 codex-pets.net 地址');

  // 本地导入图片：构造最小 PNG 头（宽 1536 高 208）
  const png = Buffer.alloc(40);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  png.writeUInt32BE(1536, 16);
  png.writeUInt32BE(208, 20);
  const imported = await importPetFile({ fileName: 'My Pet.png', dataBase64: png.toString('base64'), homeDir: marketHome });
  assert(imported.id.startsWith('uploaded-') && listPetPacks({ home: marketHome }).some((p) => p.id === imported.id), '本地导入图片生成宠物包');
  const importedPack = listPetPacks({ home: marketHome }).find((p) => p.id === imported.id);
  assert(importedPack.displayName === 'My Pet' && importedPack.spritesheetPath.endsWith('spritesheet.png'), '导入图片保留文件名与精灵图');
  assert(deletePet({ id: imported.id, homeDir: marketHome }) === true && !listPetPacks({ home: marketHome }).some((p) => p.id === imported.id), '删除已安装宠物');
  let deleteBuiltin = false;
  try { deletePet({ id: 'ikunchick', homeDir: marketHome }); } catch { deleteBuiltin = true; }
  assert(deleteBuiltin, '底层删除函数不删除内置目录');
  const hiddenPacks = listPetPacks({ home: marketHome, hiddenBuiltinIds: ['ikunchick'] });
  assert(!hiddenPacks.some((p) => p.id === 'ikunchick'), '隐藏的内置宠物不再出现在列表');
  let badImage = false;
  const badPng = Buffer.alloc(40);
  badPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  badPng.writeUInt32BE(100, 16);
  badPng.writeUInt32BE(100, 20);
  try { await importPetFile({ fileName: 'bad.png', dataBase64: badPng.toString('base64'), homeDir: marketHome }); } catch { badImage = true; }
  assert(badImage, '导入非标准尺寸精灵图被拒绝');

  // 本地导入 zip（stored，无压缩）
  function zipStored(entries) {
    const parts = [];
    const central = [];
    let offset = 0;
    for (const [name, data] of entries) {
      const nameBuf = Buffer.from(name, 'utf8');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      parts.push(local, nameBuf, data);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE(20, 4);
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt32LE(data.length, 20);
      cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(nameBuf.length, 28);
      cen.writeUInt32LE((((0o100644 << 16) >>> 0)), 38);
      cen.writeUInt32LE(offset, 42);
      central.push(cen, nameBuf);
      offset += 30 + nameBuf.length + data.length;
    }
    const cdSize = central.reduce((n, b) => n + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, ...central, eocd]);
  }
  const zip = zipStored([
    ['zipcat/manifest.json', Buffer.from(JSON.stringify({ id: 'zipcat', displayName: 'Zip Cat', spritesheetPath: 'sprite.webp', spriteVersionNumber: 2 }))],
    ['zipcat/sprite.webp', fakeSprite],
  ]);
  const zipImported = await importPetFile({ fileName: 'zipcat.zip', dataBase64: zip.toString('base64'), homeDir: marketHome });
  assert(zipImported.id === 'zipcat' && listPetPacks({ home: marketHome }).some((p) => p.id === 'zipcat'), '本地导入宠物包 zip');
  const zipMeta = JSON.parse(readFileSync(join(marketHome, '.petdex', 'pets', 'zipcat', 'pet.json'), 'utf8'));
  assert(zipMeta.displayName === 'Zip Cat' && zipMeta.spriteVersionNumber === 2, 'zip 内 manifest 转成 pet.json');
}

// —— 12. petdex.dev 市场：清单接口、本地筛选排序、安装接口下载 ——
{
  resetPetdexManifestCache();
  const pdManifest = {
    v: 2,
    generatedAt: '2026-12-22T13:15:52.621Z',
    total: 6,
    assetBase: 'https://assets.petdex.dev',
    fields: ['slug', 'displayName', 'kind', 'submittedBy', 'spritesheet', 'petJson', 'zip', 'spriteVersionNumber'],
    pets: [
      ['zeta', 'Zeta', 'creature', 'ann', 'pets/zeta-1/sprite.webp', 'pets/zeta-1/petjson.json', 'pets/zeta-1/zip.zip', 2],
      ['alpha-cat', 'Alpha Cat', 'character', 'bob', 'community/alpha-cat/sprite.png', 'community/alpha-cat/petjson.json', null, 1],
      ['beta', 'Beta', 'object', '', 'curated/beta/sprite-v2.webp', 'curated/beta/petjson-v2.json', 'curated/beta/beta.zip', 1],
      ['beita', '贝塔', 'creature', '', 'curated/beita/sprite.webp', 'curated/beita/petjson.json', 'curated/beita/beita.zip', 1],
      ['bad host', 'Bad Host', 'creature', 'x', 'pets/bad/sprite.webp', 'pets/bad/petjson.json', null, 1],
      ['evil', 'Evil', 'creature', 'x', 'https://evil.example/sprite.webp', 'pets/evil/petjson.json', null, 1],
    ],
  };
  // 名称排序跟随宿主进程的系统语言，中文名排在拉丁名前还是后不确定；这里只断言拉丁名之间的先后
  const parsed = parsePetdexManifest(pdManifest);
  const parsedIds = parsed.map((p) => p.id);
  assert(parsed.length === 4 && ['pd-alpha-cat', 'pd-beta', 'pd-zeta', 'pd-beita'].every((id) => parsedIds.includes(id))
    && parsedIds.indexOf('pd-alpha-cat') < parsedIds.indexOf('pd-beta') && parsedIds.indexOf('pd-beta') < parsedIds.indexOf('pd-zeta'), 'petdex 清单解析：跳过非法名称和非资源域名的条目，拉丁名按字母排序');
  const zeta = parsed.find((p) => p.id === 'pd-zeta');
  assert(zeta && zeta.posterUrl === 'https://assets.petdex.dev/pets/zeta/preview.webp' && zeta.spriteUrl === 'https://assets.petdex.dev/pets/zeta-1/sprite.webp'
    && zeta.spriteVersionNumber === 2 && zeta.author === 'ann' && zeta.kind === 'creature' && zeta.description === '', 'petdex 条目归一化：id 加前缀、预览图按名称拼出来、作者和种类保留');
  const legacy = parsePetdexManifest({ pets: [{ slug: 'old', displayName: 'Old', kind: 'object', submittedBy: 'o', spritesheetUrl: 'https://assets.petdex.dev/pets/old/sprite.webp', petJsonUrl: 'https://assets.petdex.dev/pets/old/petjson.json', zipUrl: null, spriteVersionNumber: 1 }] });
  assert(legacy.length === 1 && legacy[0].id === 'pd-old' && legacy[0].spriteUrl === 'https://assets.petdex.dev/pets/old/sprite.webp', 'petdex 旧版清单格式也能解析');
  assert(parsed.every((p) => p.posterLayout === 'row') && legacy[0].posterLayout === 'row', 'petdex 条目标记预览图是一行长条（设置页只取第一帧当缩略图）');
  assert(zeta.pageUrl === 'https://petdex.dev/pets/zeta' && legacy[0].pageUrl === 'https://petdex.dev/pets/old', 'petdex 条目带这只宠物的网页地址（按名称拼出来）');
  let badManifest = false;
  try { parsePetdexManifest({ pets: 'nope' }); } catch { badManifest = true; }
  let emptyManifest = false;
  try { parsePetdexManifest({ pets: [] }); } catch { emptyManifest = true; }
  assert(badManifest && emptyManifest, 'petdex 清单格式不对或一只都没有时报错');

  let nowMs = 1_700_000_000_000;
  const seen = [];
  const okFetch = async (url, init) => {
    seen.push({ url, headers: (init && init.headers) || {} });
    if (url === PETDEX_BASE + '/api/manifest/v2') return new Response(JSON.stringify(pdManifest), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const all = await searchMarket({ source: 'petdex', pageSize: 50, fetchImpl: okFetch, now: () => nowMs });
  const ids = all.pets.map((p) => p.id);
  assert(seen.length === 1 && seen[0].url === PETDEX_BASE + '/api/manifest/v2' && seen[0].headers['User-Agent'] === 'zcode-pro pet-market' && seen[0].headers.Accept === 'application/json', 'petdex 搜索只请求清单接口，请求带 zcode-pro 标识');
  assert(all.total === 4 && ids.join(',') === parsedIds.join(','), 'petdex 搜索结果的顺序和清单解析的一致');
  const first = await searchMarket({ source: 'petdex', pageSize: 2, fetchImpl: okFetch, now: () => nowMs });
  const second = await searchMarket({ source: 'petdex', page: 2, pageSize: 2, fetchImpl: okFetch, now: () => nowMs });
  assert(first.page === 1 && first.totalPages === 2 && first.pets.map((p) => p.id).join(',') === ids.slice(0, 2).join(','), 'petdex 搜索按名称排序并分页');
  assert(second.pets.map((p) => p.id).join(',') === ids.slice(2, 4).join(',') && seen.length === 1, 'petdex 翻页不再请求清单');
  const byKind = await searchMarket({ source: 'petdex', kind: 'object', fetchImpl: okFetch, now: () => nowMs });
  assert(byKind.total === 1 && byKind.pets[0].id === 'pd-beta', 'petdex 按种类筛选');
  const unknownKind = await searchMarket({ source: 'petdex', kind: 'person', fetchImpl: okFetch, now: () => nowMs });
  assert(unknownKind.total === 4, 'petdex 不认识的种类当“全部”');
  const byQ = await searchMarket({ source: 'petdex', q: 'CAT', fetchImpl: okFetch, now: () => nowMs });
  const byQZh = await searchMarket({ source: 'petdex', q: '贝', fetchImpl: okFetch, now: () => nowMs });
  assert(byQ.total === 1 && byQ.pets[0].id === 'pd-alpha-cat' && byQZh.total === 1 && byQZh.pets[0].id === 'pd-beita', 'petdex 按名称搜索：不区分大小写，中文也能搜');
  const none = await searchMarket({ source: 'petdex', q: 'zzzz', fetchImpl: okFetch, now: () => nowMs });
  assert(none.pets.length === 0 && none.total === 0 && none.totalPages === 1 && none.page === 1, 'petdex 搜不到时返回空列表');
  nowMs += 31 * 60_000;
  await searchMarket({ source: 'petdex', pageSize: 2, fetchImpl: okFetch, now: () => nowMs });
  assert(seen.length === 2, 'petdex 清单缓存 30 分钟，过期后重新取');
  const codexSeen = [];
  await searchMarket({ fetchImpl: async (url) => { codexSeen.push(url); return new Response(JSON.stringify({ pets: [] }), { status: 200 }); } });
  assert(codexSeen.length === 1 && codexSeen[0].startsWith(MARKET_BASE + '/api/pets?'), '不带来源时仍走 codex-pets.net');

  resetPetdexManifestCache();
  const bigManifest = {
    ...pdManifest,
    total: 40,
    pets: Array.from({ length: 40 }, (_, i) => [`p${String(i).padStart(2, '0')}`, `Pet ${String(i).padStart(2, '0')}`, i % 2 ? 'creature' : 'character', 'someone', `pets/p${i}/sprite.webp`, `pets/p${i}/petjson.json`, null, 1]),
  };
  let bigFetches = 0;
  const bigFetch = async () => { bigFetches += 1; return new Response(JSON.stringify(bigManifest), { status: 200 }); };
  const rand = (seed, page = 1) => searchMarket({ source: 'petdex', sort: 'random', random: seed, page, pageSize: 20, fetchImpl: bigFetch, now: () => nowMs });
  const r1 = await rand('seed-a');
  const r1again = await rand('seed-a');
  const r1p2 = await rand('seed-a', 2);
  const r2 = await rand('seed-b');
  const ids1 = r1.pets.map((p) => p.id).join(',');
  assert(ids1 === r1again.pets.map((p) => p.id).join(','), 'petdex 随机排序：同一个 random 值顺序不变');
  assert(r1.pets.length === 20 && r1p2.pets.length === 20 && r1p2.pets.every((p) => !r1.pets.some((x) => x.id === p.id)) && r1.total === 40 && r1.totalPages === 2, 'petdex 随机排序翻页不重复、不漏');
  assert(ids1 !== r2.pets.map((p) => p.id).join(','), 'petdex 随机排序：换一个 random 值就是新的一批');
  assert(bigFetches === 1, 'petdex 多次搜索共用一份清单');

  // 直连重试：把全局 fetch 换成先报两次连接超时、第三次才成功的假实现
  resetPetdexManifestCache();
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls <= 2) {
      const err = new TypeError('fetch failed');
      err.cause = new AggregateError([Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })]);
      throw err;
    }
    return new Response(JSON.stringify(pdManifest), { status: 200 });
  };
  const retried = await searchMarket({ source: 'petdex', q: 'zeta', now: () => nowMs });
  assert(fetchCalls === 3 && retried.pets.length === 1 && retried.pets[0].id === 'pd-zeta', '直连遇到连接超时自动重试，最多三次');
  resetPetdexManifestCache();
  fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; return new Response('nope', { status: 500 }); };
  let httpError = '';
  try { await searchMarket({ source: 'petdex', q: 'zeta', now: () => nowMs }); } catch (err) { httpError = String(err.message); }
  assert(fetchCalls === 1 && httpError === 'HTTP 500', '对方返回错误状态时不重试');
  globalThis.fetch = realFetch;
  resetPetdexManifestCache();

  const pdHome = join(root, 'petdex-home');
  // 最小的 VP8L 文件头（1536×2288）：下载时按图片高度判断精灵图版本
  const v2Sprite = Buffer.alloc(40);
  v2Sprite.write('RIFF', 0);
  v2Sprite.writeUInt32LE(32, 4);
  v2Sprite.write('WEBP', 8);
  v2Sprite.write('VP8L', 12);
  v2Sprite.writeUInt32LE(20, 16);
  v2Sprite[20] = 0x2f;
  v2Sprite.writeUInt32LE((1536 - 1) | ((2288 - 1) << 14), 21);
  const pdFetch = async (url) => {
    if (url === PETDEX_BASE + '/api/install-pet/zeta') {
      return new Response(JSON.stringify({ ok: true, pet: { slug: 'zeta', displayName: 'Zeta', petJsonUrl: 'https://assets.petdex.dev/pets/zeta-1/petjson.json', spritesheetUrl: 'https://assets.petdex.dev/pets/zeta-1/sprite.webp', spriteExt: 'webp' } }), { status: 200 });
    }
    if (url === 'https://assets.petdex.dev/pets/zeta-1/petjson.json') {
      return new Response(JSON.stringify({ id: 'zeta', displayName: 'Zeta', description: '来自清单的描述', spritesheetPath: 'spritesheet.webp' }), { status: 200 });
    }
    if (url === 'https://assets.petdex.dev/pets/zeta-1/sprite.webp') return new Response(v2Sprite, { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const pdDl = await downloadMarketPet({ id: 'pd-zeta', homeDir: pdHome, fetchImpl: pdFetch });
  assert(pdDl.id === 'pd-zeta' && pdDl.displayName === 'Zeta' && pdDl.description === '来自清单的描述' && listPetPacks({ home: pdHome }).some((p) => p.id === 'pd-zeta'), '从 petdex 下载：经安装接口取两个文件，写到 ~/.petdex/pets/pd-<名称>');
  const pdMeta = JSON.parse(readFileSync(join(pdHome, '.petdex', 'pets', 'pd-zeta', 'pet.json'), 'utf8'));
  assert(pdMeta.id === 'pd-zeta' && pdMeta.spritesheetPath === 'spritesheet.webp' && pdMeta.spriteVersionNumber === 2, 'petdex 下载写入的 pet.json 用带前缀的 id，版本号按实际图片高度算');
  let offHost = false;
  try {
    await downloadMarketPet({
      id: 'pd-evil',
      homeDir: pdHome,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, pet: { slug: 'evil', petJsonUrl: 'https://assets.petdex.dev/pets/evil/petjson.json', spritesheetUrl: 'https://evil.example/sprite.webp' } }), { status: 200 }),
    });
  } catch { offHost = true; }
  assert(offHost, 'petdex 下载拒绝不在资源域名上的文件地址');
  let notFound = false;
  try {
    await downloadMarketPet({ id: 'pd-ghost', homeDir: pdHome, fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 }) });
  } catch { notFound = true; }
  assert(notFound, 'petdex 上没有的宠物下载报错');

  const posterBuf = Buffer.from('RIFFxxxxWEBP');
  const pdPoster = await fetchMarketImage({ url: 'https://assets.petdex.dev/pets/zeta/preview.webp', fetchImpl: async () => new Response(posterBuf, { status: 200 }) });
  assert(pdPoster.dataUrl === 'data:image/webp;base64,' + posterBuf.toString('base64'), 'petdex 预览图经宿主取回');
  let lookalike = false;
  try { await fetchMarketImage({ url: 'https://assets.petdex.dev.evil.example/x.webp', fetchImpl: async () => new Response(posterBuf) }); } catch { lookalike = true; }
  assert(lookalike, '市场海报拒绝仿冒的资源域名');

  const testSeen = [];
  const testOk = async (url) => { testSeen.push(url); return new Response(JSON.stringify({ pets: [] }), { status: 200 }); };
  const testBoth = await testMarket({ fetchImpl: testOk });
  assert(testBoth.ok === true && testSeen.length === 2 && testSeen[0].startsWith(MARKET_BASE) && testSeen[1] === PETDEX_BASE + '/robots.txt', '连通性测试不带来源时两个来源都测');
  const petdexDown = await testMarket({ fetchImpl: async (url) => (url === PETDEX_BASE + '/robots.txt' ? new Response('x', { status: 500 }) : new Response(JSON.stringify({ pets: [] }), { status: 200 })) });
  assert(petdexDown.ok === false && String(petdexDown.error).startsWith('petdex.dev:'), '连通性测试失败时带上是哪个来源');
  testSeen.length = 0;
  await testMarket({ source: 'codex', fetchImpl: testOk });
  assert(testSeen.length === 1 && testSeen[0].startsWith(MARKET_BASE), '连通性测试指定来源时只测这一个');

  resetPetdexManifestCache();
  const hostSeen = [];
  const pdHost = createPetHost({
    dataRoot: join(root, 'petdex-host-data'),
    configFile: '',
    loadConfig: () => ({ pet: defaultPetConfig() }),
    homeDir: join(root, 'petdex-host-home'),
    marketFetchImpl: async (url) => { hostSeen.push(url); return new Response(JSON.stringify(pdManifest), { status: 200 }); },
  });
  const hostRes = await pdHost.searchMarket({ source: 'petdex', q: 'zeta' });
  assert(hostRes.pets.length === 1 && hostRes.pets[0].id === 'pd-zeta' && hostSeen[0] === PETDEX_BASE + '/api/manifest/v2', '宠物宿主把来源参数交给市场搜索');
  pdHost.dispose();
  resetPetdexManifestCache();

  // “我的宠物”卡片的缩略图：没缓存时宿主把整张精灵图交给设置页；设置页裁好交回来后读缓存；
  // 交回来的只收 PNG 的 data URL；换精灵图后旧缓存不再命中
  const thumbHome = join(root, 'thumb-home');
  const thumbData = join(root, 'thumb-data');
  const thumbDir = join(thumbHome, '.petdex', 'pets', 'thumbcat');
  mkdirSync(thumbDir, { recursive: true });
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sheet = Buffer.concat([pngSig, Buffer.alloc(40, 7)]);
  writeFileSync(join(thumbDir, 'pet.json'), JSON.stringify({ id: 'thumbcat', displayName: 'Thumb Cat', spritesheetPath: 'sprite.png' }));
  writeFileSync(join(thumbDir, 'sprite.png'), sheet);
  const thumbHost = createPetHost({ dataRoot: thumbData, configFile: '', loadConfig: () => ({ pet: defaultPetConfig() }), homeDir: thumbHome });
  const thumbFiles = () => {
    try { return readdirSync(join(thumbData, 'desktop-pet', 'thumbs')).sort(); } catch { return []; }
  };
  const thumbPng = (tag) => 'data:image/png;base64,' + Buffer.concat([pngSig, Buffer.from(tag)]).toString('base64');
  const missing = thumbHost.petThumbnail('no-such-pet');
  assert(!missing.ok && missing.code === 'pet-not-found', '取缩略图：没有这只宠物时报找不到');
  const uncached = thumbHost.petThumbnail('thumbcat');
  assert(uncached.ok && uncached.cached === false && uncached.spritesheet === 'data:image/png;base64,' + sheet.toString('base64'), '取缩略图：没有缓存时把整张精灵图交给设置页');
  const notPng = thumbHost.savePetThumbnail({ id: 'thumbcat', dataUrl: 'data:image/png;base64,' + Buffer.from('not a png').toString('base64') });
  const webpUrl = thumbHost.savePetThumbnail({ id: 'thumbcat', dataUrl: 'data:image/webp;base64,' + Buffer.concat([pngSig, Buffer.from('x')]).toString('base64') });
  const noPet = thumbHost.savePetThumbnail({ id: 'no-such-pet', dataUrl: thumbPng('a') });
  assert(!notPng.ok && notPng.code === 'invalid-thumbnail' && !webpUrl.ok && !noPet.ok && noPet.code === 'pet-not-found' && thumbFiles().length === 0, '存缩略图：不是 PNG 的 data URL、或没有这只宠物时拒掉，不写文件');
  assert(thumbHost.savePetThumbnail({ id: 'thumbcat', dataUrl: thumbPng('thumb-one') }).ok && thumbFiles().length === 1, '存缩略图：写进数据目录的 desktop-pet/thumbs');
  const cached = thumbHost.petThumbnail('thumbcat');
  assert(cached.ok && cached.cached === true && cached.dataUrl === thumbPng('thumb-one'), '取缩略图：有缓存时直接给缓存的缩略图');
  appendFileSync(join(thumbDir, 'sprite.png'), Buffer.alloc(3));
  const stale = thumbHost.petThumbnail('thumbcat');
  assert(stale.ok && stale.cached === false && typeof stale.spritesheet === 'string', '换精灵图后旧缓存不再命中，重新把精灵图交给设置页');
  thumbHost.savePetThumbnail({ id: 'thumbcat', dataUrl: thumbPng('thumb-two') });
  assert(thumbFiles().length === 1 && thumbHost.petThumbnail('thumbcat').dataUrl === thumbPng('thumb-two'), '同一只宠物只留当前精灵图对应的一份缓存');
  thumbHost.dispose();
}

// —— 清理 ——
rmSync(root, { recursive: true, force: true });
for (const [k, v] of Object.entries(savedEnv)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}
console.log(failed ? 'FAILED' : 'all ok');
process.exitCode = failed;
setTimeout(() => process.exit(failed), 1000);
