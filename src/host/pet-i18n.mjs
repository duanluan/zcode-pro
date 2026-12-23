// 桌面宠物的宿主侧文案：宠物窗右键菜单、气泡状态词、任务名兜底。
// 界面注入层的设置页文案在 src/inject/locales 里，这里是宿主进程和宠物进程用的另一套。

const TEXTS = {
  zh: {
    switchPet: '切换宠物',
    openSettings: '打开桌面宠物设置',
    resetPosition: '回到右下角',
    closePet: '关闭桌面宠物',
    doneStatus: '已完成',
    errorStatus: '出错了',
    waitingStatus: '等你确认',
    testTaskTitle: '测试任务',
    untitledTitle: '未命名任务',
    toolRunning: "进行中",
    toolThinking: "思考中…",
    toolPermission: "需要确认",
    toolGreet: "开始新会话",
    usageTitle: "今日用量",
    usageValue: "{tokens} · {calls} 次调用",
    usageEmpty: "今天还没有调用",
  },
  en: {
    switchPet: 'Switch pet',
    openSettings: 'Desktop pet settings',
    resetPosition: 'Move to bottom-right',
    closePet: 'Turn off desktop pet',
    doneStatus: 'done',
    errorStatus: 'failed',
    waitingStatus: 'needs your confirmation',
    testTaskTitle: 'Test task',
    untitledTitle: 'Untitled task',
    toolRunning: "working",
    toolThinking: "thinking…",
    toolPermission: "needs confirmation",
    toolGreet: "new session",
    usageTitle: "Today's usage",
    usageValue: "{tokens} · {calls} calls",
    usageEmpty: "No calls yet today",
  },
  ja: {
    switchPet: 'ペットを切り替え',
    openSettings: 'デスクトップペットの設定',
    resetPosition: '右下に戻す',
    closePet: 'デスクトップペットをオフにする',
    doneStatus: '完了',
    errorStatus: 'エラー',
    waitingStatus: '確認待ち',
    testTaskTitle: 'テストタスク',
    untitledTitle: '無題のタスク',
    toolRunning: "実行中",
    toolThinking: "考え中…",
    toolPermission: "確認が必要",
    toolGreet: "新しいセッション",
    usageTitle: "今日の使用量",
    usageValue: "{tokens} · {calls} 回",
    usageEmpty: "今日はまだ呼び出しがありません",
  },
  ko: {
    switchPet: '펫 전환',
    openSettings: '데스크톱 펫 설정',
    resetPosition: '오른쪽 아래로 이동',
    closePet: '데스크톱 펫 끄기',
    doneStatus: '완료',
    errorStatus: '오류',
    waitingStatus: '확인 대기',
    testTaskTitle: '테스트 작업',
    untitledTitle: '제목 없는 작업',
    toolRunning: "진행 중",
    toolThinking: "생각 중…",
    toolPermission: "확인 필요",
    toolGreet: "새 세션",
    usageTitle: "오늘 사용량",
    usageValue: "{tokens} · {calls}회 호출",
    usageEmpty: "오늘은 아직 호출이 없습니다",
  },
  ru: {
    switchPet: 'Сменить питомца',
    openSettings: 'Настройки настольного питомца',
    resetPosition: 'Вернуть в правый нижний угол',
    closePet: 'Отключить настольного питомца',
    doneStatus: 'Готово',
    errorStatus: 'Ошибка',
    waitingStatus: 'Ждёт подтверждения',
    testTaskTitle: 'Тестовая задача',
    untitledTitle: 'Задача без названия',
    toolRunning: "выполняется",
    toolThinking: "думает…",
    toolPermission: "нужно подтверждение",
    toolGreet: "новая сессия",
    usageTitle: "Расход за сегодня",
    usageValue: "{tokens} · вызовов: {calls}",
    usageEmpty: "Сегодня вызовов ещё нет",
  },
  es: {
    switchPet: 'Cambiar mascota',
    openSettings: 'Ajustes de la mascota de escritorio',
    resetPosition: 'Mover a la esquina inferior derecha',
    closePet: 'Desactivar mascota de escritorio',
    doneStatus: 'Completado',
    errorStatus: 'Error',
    waitingStatus: 'Espera tu confirmación',
    testTaskTitle: 'Tarea de prueba',
    untitledTitle: 'Tarea sin título',
    toolRunning: "en curso",
    toolThinking: "pensando…",
    toolPermission: "necesita confirmación",
    toolGreet: "nueva sesión",
    usageTitle: "Uso de hoy",
    usageValue: "{tokens} · {calls} llamadas",
    usageEmpty: "Aún no hay llamadas hoy",
  },
  pt: {
    switchPet: 'Trocar mascote',
    openSettings: 'Configurações do pet da área de trabalho',
    resetPosition: 'Mover para o canto inferior direito',
    closePet: 'Desativar pet da área de trabalho',
    doneStatus: 'Concluído',
    errorStatus: 'Erro',
    waitingStatus: 'Aguarda sua confirmação',
    testTaskTitle: 'Tarefa de teste',
    untitledTitle: 'Tarefa sem título',
    toolRunning: "em andamento",
    toolThinking: "pensando…",
    toolPermission: "precisa de confirmação",
    toolGreet: "nova sessão",
    usageTitle: "Uso de hoje",
    usageValue: "{tokens} · {calls} chamadas",
    usageEmpty: "Ainda não há chamadas hoje",
  },
  id: {
    switchPet: 'Ganti pet',
    openSettings: 'Pengaturan pet desktop',
    resetPosition: 'Pindahkan ke kanan bawah',
    closePet: 'Matikan pet desktop',
    doneStatus: 'Selesai',
    errorStatus: 'Gagal',
    waitingStatus: 'Menunggu konfirmasi',
    testTaskTitle: 'Tugas uji',
    untitledTitle: 'Tugas tanpa judul',
    toolRunning: "berjalan",
    toolThinking: "berpikir…",
    toolPermission: "perlu konfirmasi",
    toolGreet: "sesi baru",
    usageTitle: "Pemakaian hari ini",
    usageValue: "{tokens} · {calls} panggilan",
    usageEmpty: "Belum ada panggilan hari ini",
  },
  hi: {
    switchPet: 'पालतू बदलें',
    openSettings: 'डेस्कटॉप पालतू सेटिंग्स',
    resetPosition: 'नीचे-दाएँ कोने में ले जाएँ',
    closePet: 'डेस्कटॉप पालतू बंद करें',
    doneStatus: 'पूर्ण',
    errorStatus: 'त्रुटि',
    waitingStatus: 'आपकी पुष्टि का इंतज़ार',
    testTaskTitle: 'परीक्षण कार्य',
    untitledTitle: 'बिना शीर्षक कार्य',
    toolRunning: "चल रहा है",
    toolThinking: "सोच रहा है…",
    toolPermission: "पुष्टि चाहिए",
    toolGreet: "नया सत्र",
    usageTitle: "आज का उपयोग",
    usageValue: "{tokens} · {calls} कॉल",
    usageEmpty: "आज अभी कोई कॉल नहीं",
  },
  tr: {
    switchPet: 'Evcil hayvanı değiştir',
    openSettings: 'Masaüstü evcil hayvan ayarları',
    resetPosition: 'Sağ alta taşı',
    closePet: 'Masaüstü evcil hayvanı kapat',
    doneStatus: 'Tamamlandı',
    errorStatus: 'Hata',
    waitingStatus: 'Onayınızı bekliyor',
    testTaskTitle: 'Test görevi',
    untitledTitle: 'Başlıksız görev',
    toolRunning: "çalışıyor",
    toolThinking: "düşünüyor…",
    toolPermission: "onay gerekiyor",
    toolGreet: "yeni oturum",
    usageTitle: "Bugünkü kullanım",
    usageValue: "{tokens} · {calls} çağrı",
    usageEmpty: "Bugün henüz çağrı yok",
  },
};

export const PET_LOCALES = Object.keys(TEXTS);

export function normalizePetLocale(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (!s) return 'en';
  if (s.startsWith('zh')) return 'zh';
  if (s.startsWith('ja')) return 'ja';
  if (s.startsWith('ko')) return 'ko';
  if (s.startsWith('ru')) return 'ru';
  if (s.startsWith('es')) return 'es';
  if (s.startsWith('pt')) return 'pt';
  if (s.startsWith('id')) return 'id';
  if (s.startsWith('hi')) return 'hi';
  if (s.startsWith('tr')) return 'tr';
  if (s.startsWith('en')) return 'en';
  return 'en';
}

export function petTexts(locale) {
  const key = normalizePetLocale(locale);
  return { ...TEXTS.en, ...(TEXTS[key] || {}) };
}

export function petIsZh(locale) {
  return normalizePetLocale(locale) === 'zh';
}
