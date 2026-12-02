// 宿主界面文字的各语言表：zcode-pro 靠这些文字在宿主 DOM 里认出对应元素
// （菜单项、按钮、分区标题、提示语……）。全部抄自 4.1.2 官方 i18n 字典原文，
// 改词前先核对官方字典——自己翻译的词会匹配不上宿主界面。
// 组织方式：一个概念一张“语言代码 → 文字”表（一个语言有多个变体时放数组），
// 表名 = 导出名 + _MAP；表下导出各功能直接用的扁平数组/Set。新增界面语言时
// 在每张表补一行即可；某张表缺语言是有意的（历史上未覆盖，维持原状），
// 各表注释写明。比较规则（前缀匹配/全等/包含、是否忽略大小写）留在各功能里，
// 这里只放文字；文字保留比较时的形态（个别表存的是小写形态，见各表注释）。
// 按语言而异的显示规则（日期在前、点分时间）在文件末尾。
// 与本目录 ja/ko/ru.js 的区别：那是 zcode-pro 自有界面的显示文案，这里是匹配
// 宿主 DOM 的参照文字，两者不要混用。

// 任务菜单“重命名任务”（i18n 键 taskList.rename）——core.js isRenameLabel
// 两边转小写后按包含匹配
const RENAME_LABELS_MAP = {
  'zh-CN': '重命名任务',
  'en-US': 'rename task',
  'ja-JP': 'タスクの名前を変更',
  'ko-KR': '작업 이름 바꾸기',
  'ru-RU': 'переименовать задачу',
  'es-ES': 'cambiar nombre de la tarea',
  'pt-BR': 'renomear tarefa',
  'id-ID': 'ubah nama tugas',
  'hi-IN': 'टास्क का नाम बदलें',
  'tr-TR': 'görevi yeniden adlandır',
};

// 项目菜单“移除…”（i18n 键 projectManagement.removeOne）——project-menu.js
// 按前缀匹配（大小写敏感）。ja/ko/ru 原本未覆盖，维持原状
const REMOVE_TEXTS_MAP = {
  'zh-CN': '移除',
  'en-US': 'Remove',
  'es-ES': 'Quitar',
  'pt-BR': 'Remover',
  'id-ID': 'Keluarkan',
  'hi-IN': 'हटाएँ',
  'tr-TR': 'Kaldır',
};

// 文件菜单“复制绝对路径”（i18n 键 fileActions.copyAbsolutePath）——file-menu.js
// 按前缀匹配（大小写敏感）。ja/ko/ru 原本未覆盖，维持原状
const COPY_ABS_TEXTS_MAP = {
  'zh-CN': '复制绝对路径',
  'en-US': 'Copy absolute path',
  'es-ES': 'Copiar ruta absoluta',
  'pt-BR': 'Copiar caminho absoluto',
  'id-ID': 'Salin jalur absolut',
  'hi-IN': 'एब्सोल्यूट पाथ कॉपी करें',
  'tr-TR': 'Mutlak yolu kopyala',
};

// 预览卡“未找到可用 App”（i18n 键 chat.previewCards.noOpenApps）——file-menu.js
// 全等匹配（大小写敏感）。ja/ko/ru 原本未覆盖，维持原状
const NO_APPS_TEXTS_MAP = {
  'zh-CN': '未找到可用 App',
  'en-US': 'No apps found',
  'es-ES': 'No se encontraron apps',
  'pt-BR': 'Nenhum app encontrado',
  'id-ID': 'Tidak ada aplikasi yang ditemukan',
  'hi-IN': 'कोई ऐप नहीं मिला',
  'tr-TR': 'Uygulama bulunamadı',
};

// 新标签页终端模块的描述片段（i18n 键 sidePane.launcher.terminal）——
// newtab-panels.js 按包含匹配。十种语言全覆盖
const GRID_HINTS_MAP = {
  'zh-CN': '运行命令和查看输出',
  'en-US': 'Run commands and view output',
  'ja-JP': 'コマンドを実行して出力を確認します',
  'ko-KR': '명령을 실행하고 출력을 확인합니다',
  'ru-RU': 'Выполнять команды и смотреть вывод',
  'es-ES': 'Ejecuta comandos y consulta la salida',
  'pt-BR': 'Execute comandos e veja a saída',
  'id-ID': 'Jalankan perintah dan lihat output-nya',
  'hi-IN': 'कमांड रन करें और आउटपुट देखें',
  'tr-TR': 'Komutları çalıştırın ve çıktıyı görüntüleyin',
};

// 失败卡片的“重新加载”按钮（i18n 键 pluginUi.retry 与 extensions.launcher.reload
// 两个键的文案，一个语言可能有两个变体）——plugin-card-retry.js 全等匹配，
// 比较时两边转小写，所以存的是小写形态。ja/ko/ru 原本未覆盖，维持原状
const BUTTON_TEXTS_MAP = {
  'zh-CN': '重新加载',
  'en-US': 'reload',
  'es-ES': ['recargar', 'volver a cargar'],
  'pt-BR': 'recarregar',
  'id-ID': 'muat ulang',
  'hi-IN': ['फिर लोड करें', 'फिर से लोड करें'],
  'tr-TR': 'yeniden yükle',
};

// 插件加载失败文案里的独特措辞片段（i18n 键 pluginUi.loadFailed）——
// plugin-card-retry.js markerHit 按小写包含匹配；zh 只取“插件界面”词根，
// en 用“plugin + 失败类词”双重判定（不是固定文案）留在功能里。
// ja/ko/ru 原本未覆盖，维持原状
const PLUGIN_UI_FAIL_MARKERS_MAP = {
  'zh-CN': '插件界面',
  'es-ES': 'no se pudo cargar',
  'pt-BR': 'falha ao carregar',
  'id-ID': 'gagal memuat',
  'hi-IN': 'प्लगइन ui लोड',
  'tr-TR': 'eklenti arayüzü yüklenemedi',
};

// 侧栏分区标题（i18n 键 project.projects / project.tasks）——ws-running.js
// 按小写全等匹配，存的是小写形态。zh/en 与 4.1.2 新增的五种；
// ja/ko/ru 原本未覆盖，维持原状
const PROJECT_HEAD_TEXTS_MAP = {
  'zh-CN': '项目',
  'en-US': 'projects',
  'es-ES': 'proyectos',
  'pt-BR': 'projetos',
  'id-ID': 'proyek',
  'hi-IN': 'प्रोजेक्ट',
  'tr-TR': 'projeler',
};
const TASK_HEAD_TEXTS_MAP = {
  'zh-CN': '任务',
  'en-US': 'tasks',
  'es-ES': 'tareas',
  'pt-BR': 'tarefas',
  'id-ID': 'tugas',
  'hi-IN': 'टास्क',
  'tr-TR': 'görevler',
};

// 输入框工具栏上下文显示的判定词——status-bar.js parseCtxTitle 忽略大小写的
// 包含匹配。es/pt 的“contexto”含 en 的“context”子串，一并命中，不单列
const CTX_WORDS_MAP = {
  'zh-CN': '上下文',
  'en-US': 'context',
  'ja-JP': 'コンテキスト',
  'ko-KR': '컨텍스트',
  'ru-RU': 'контекст',
  'id-ID': 'konteks',
  'hi-IN': 'कॉन्टेक्स्ट',
  'tr-TR': 'bağlam',
};

// 回答行时间里的“昨天”判定词——turn-usage.js rowTimeTs 忽略大小写的包含匹配。
// 十种语言全覆盖
const YESTERDAY_WORDS_MAP = {
  'zh-CN': '昨天',
  'en-US': 'Yesterday',
  'ja-JP': '昨日',
  'ko-KR': '어제',
  'ru-RU': 'Вчера',
  'es-ES': 'Ayer',
  'pt-BR': 'Ontem',
  'id-ID': 'Kemarin',
  'hi-IN': 'कल',
  'tr-TR': 'Dün',
};

// —— 扁平导出：各功能直接用 —— //
export const RENAME_LABELS = Object.values(RENAME_LABELS_MAP).flat();
export const REMOVE_TEXTS = Object.values(REMOVE_TEXTS_MAP).flat();
export const COPY_ABS_TEXTS = Object.values(COPY_ABS_TEXTS_MAP).flat();
export const NO_APPS_TEXTS = Object.values(NO_APPS_TEXTS_MAP).flat();
export const GRID_HINTS = Object.values(GRID_HINTS_MAP).flat();
export const BUTTON_TEXTS = Object.values(BUTTON_TEXTS_MAP).flat();
export const PLUGIN_UI_FAIL_MARKERS = Object.values(PLUGIN_UI_FAIL_MARKERS_MAP).flat();
export const PROJECT_HEAD_TEXTS = new Set(Object.values(PROJECT_HEAD_TEXTS_MAP).flat());
export const TASK_HEAD_TEXTS = new Set(Object.values(TASK_HEAD_TEXTS_MAP).flat());
export const CTX_WORDS = Object.values(CTX_WORDS_MAP).flat();
export const YESTERDAY_WORDS = Object.values(YESTERDAY_WORDS_MAP).flat();

// —— 按语言而异的显示规则（Intl 核对过）—— //
// 短日期日在前的语言（其余界面是月/日）：ru 与 4.1.2 新增的 es/pt/id/hi/tr
export const DAY_FIRST = ['ru-RU', 'es-ES', 'pt-BR', 'id-ID', 'hi-IN', 'tr-TR'];
// 时间分隔符用点的语言（Intl id-ID 输出“15.41”，十语里仅此一家）——
// rowTimeTs 只在这些语言下按点分兜底，避免把 ru 的“21.10”日期误当时间
export const DOT_TIME_LOCALES = ['id-ID'];
