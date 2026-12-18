// 多语言字典回归：ZCode 支持的十种语言，界面文案键集合、占位符、错误码映射
// 与 t()/errText 的选择都必须一致。零依赖，node scripts/test-locales.mjs 直接跑。
import { enErrors } from '../src/inject/locales/en.js';
import { jaErrors } from '../src/inject/locales/ja.js';
import { koErrors } from '../src/inject/locales/ko.js';
import { ruErrors } from '../src/inject/locales/ru.js';
import { esErrors } from '../src/inject/locales/es.js';
import { ptErrors } from '../src/inject/locales/pt.js';
import { idErrors } from '../src/inject/locales/id.js';
import { hiErrors } from '../src/inject/locales/hi.js';
import { trErrors } from '../src/inject/locales/tr.js';
import { titleGenLocaleFromSettings } from '../src/host/helper.mjs';

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL: ' + msg); failed = 1; }
  else console.log('ok: ' + msg);
};

const LOCALES = ['zh-CN', 'en-US', 'ja-JP', 'ko-KR', 'ru-RU', 'es-ES', 'pt-BR', 'id-ID', 'hi-IN', 'tr-TR'];
const placeholders = (s) => [...String(s).matchAll(/\{[A-Za-z0-9_]+\}/g)]
  .map((m) => m[0]).sort().join(',');

const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const restoreGlobals = () => {
  if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
  else delete globalThis.window;
  if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
  else delete globalThis.navigator;
};
const setWindowPref = (getPref) => {
  globalThis.window = {
    localStorage: {
      getItem: (key) => (key === 'zcode-locale-preference' ? getPref() : null),
    },
  };
};

const dicts = {};
const texts = {};
// navigator 固定成 en-US，确保非英文语言是从 localStorage 偏好读出来的，
// 不会因为 navigator.language 恰好等于目标语言而误通过
Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true });
for (const loc of LOCALES) {
  setWindowPref(() => loc);
  const mod = await import(`../src/inject/core.js?locale=${encodeURIComponent(loc)}`);
  dicts[loc] = mod.t();
  texts[loc] = (code) => {
    setWindowPref(() => loc);
    return mod.errText({ code, error: '中文原始错误' });
  };
}

const base = Object.keys(dicts['zh-CN']);
assert(base.length > 600, '中文界面文案已加载（' + base.length + ' 条）');
for (const loc of LOCALES.slice(1)) {
  const keys = Object.keys(dicts[loc]);
  const missing = base.filter((k) => !(k in dicts[loc]));
  const extra = keys.filter((k) => !(k in dicts['zh-CN']));
  assert(missing.length === 0 && extra.length === 0, `${loc} 键集合与中文一致（缺 ${missing.length} / 多 ${extra.length}）`);
  let phBad = 0;
  let emptyBad = 0;
  for (const k of base) {
    const want = placeholders(dicts['zh-CN'][k]);
    if (placeholders(dicts[loc][k]) !== want) phBad++;
    if (dicts['zh-CN'][k].trim() && !String(dicts[loc][k] || '').trim()) emptyBad++;
  }
  assert(phBad === 0, `${loc} 占位符全部保留（不一致 ${phBad} 条）`);
  assert(emptyBad === 0, `${loc} 非空文案没有空值（空值 ${emptyBad} 条）`);
}

assert(dicts['zh-CN'].tabFeatures === '主页' && dicts['en-US'].tabFeatures === 'Home', 't() 按界面语言返回中文/英文');
assert(dicts['ja-JP'].tabFeatures === 'ホーム' && dicts['ko-KR'].tabFeatures === '홈' && dicts['ru-RU'].tabFeatures === 'Главная', 't() 按界面语言返回日/韩/俄文');
assert(dicts['es-ES'].tabFeatures === 'Inicio' && dicts['pt-BR'].tabFeatures === 'Início'
  && dicts['id-ID'].tabFeatures === 'Beranda' && dicts['hi-IN'].tabFeatures === 'होम'
  && dicts['tr-TR'].tabFeatures === 'Ana Sayfa', 't() 按界面语言返回西/葡/印尼/印地/土耳其文');
assert(texts['zh-CN']('not-found') === '中文原始错误', '中文界面保留 helper 原始错误');
for (const loc of LOCALES.slice(1)) {
  const msg = texts[loc]('not-found');
  // 日语里的汉字是正常书写，不能按“含 CJK 即中文”判断；其他语言才检查是否残留中文
  const leaker = loc !== 'ja-JP' && /[\u4e00-\u9fff]/.test(msg);
  assert(msg && msg !== '中文原始错误' && !leaker, `${loc} 错误码有对应语言文案`);
}

// 语言偏好改变后不刷新页面，下一次 uiLocale()/t() 立即用新语言（不能缓存旧值）
{
  let pref = 'zh-CN';
  setWindowPref(() => pref);
  const mod = await import('../src/inject/core.js?locale=live-switch');
  assert(mod.uiLocale() === 'zh-CN' && mod.t().tabFeatures === '主页', '切换语言前 uiLocale()/t() 返回中文');
  pref = 'ja-JP';
  assert(mod.uiLocale() === 'ja-JP' && mod.t().tabFeatures === 'ホーム', '语言偏好改变后 uiLocale()/t() 立即返回日文');
  pref = 'system';
  assert(mod.uiLocale() === 'en-US', '偏好为 system 时回退到系统语言（navigator）');
}

const errMaps = { en: enErrors, ja: jaErrors, ko: koErrors, ru: ruErrors, es: esErrors, pt: ptErrors, id: idErrors, hi: hiErrors, tr: trErrors };
const errKeys = Object.keys(jaErrors);
assert(errKeys.length > 80, '错误码映射已加载（实际 ' + errKeys.length + ' 条）');
for (const [lang, map] of Object.entries(errMaps)) {
  const keys = Object.keys(map);
  const miss = errKeys.filter((k) => !(k in map));
  const extra = keys.filter((k) => !(k in jaErrors));
  let empty = 0;
  for (const k of keys) if (!String(map[k] || '').trim()) empty++;
  assert(miss.length === 0 && extra.length === 0, `${lang} 错误码键集合一致（缺 ${miss.length} / 多 ${extra.length}）`);
  assert(empty === 0, `${lang} 错误码文案没有空值（空值 ${empty} 条）`);
}

// 宿主侧标题语言：ZCode 3.18.2 的 uiLocale* 优先于旧 locale/localePreference
//（旧字段对 ja/ko/ru 只写 en-US，先读旧字段会把三种语言都判成英文）
assert(titleGenLocaleFromSettings({
  uiLocale: 'ja-JP', uiLocalePreference: 'ja-JP', locale: 'en-US', localePreference: 'en-US',
}) === 'ja', '标题语言优先读 uiLocalePreference（日语）');
assert(titleGenLocaleFromSettings({
  uiLocale: 'ko-KR', uiLocalePreference: 'system', locale: 'en-US', localePreference: 'system',
}) === 'ko', 'uiLocalePreference=system 时用已解析的 uiLocale（韩语）');
assert(titleGenLocaleFromSettings({ uiLocale: 'ru-RU', uiLocalePreference: 'ru-RU' }) === 'ru', '俄语');
assert(titleGenLocaleFromSettings({ locale: 'zh-CN', localePreference: 'zh-CN' }) === 'zh', '旧版只有 locale 字段时仍识别中文');
assert(titleGenLocaleFromSettings({}) === '', '没有语言字段返回空串（由调用方回退）');

restoreGlobals();
console.log(failed ? '有失败' : 'all ok');
process.exit(failed ? 1 : 0);
