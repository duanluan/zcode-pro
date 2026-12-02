# baoyu-translate 翻译偏好（2026-12-02 初始化）
# 本次任务：zcode-pro 界面字典（881 键 + 105 错误码）→ es-ES/pt-BR/id-ID/hi-IN/tr-TR
# target_language 只是默认值，具体目标语言按任务指定

target_language: zh-CN
default_mode: normal   # quick | normal | refined
audience: technical    # 开发者/工程师，技术名词不加解释
style: technical       # 精确、简洁、无修饰，适合设置界面文案

chunk_threshold: 4000
chunk_max_words: 5000

# 通用词表：产品名与专有名词不翻译
glossary:
  - from: "ZCode Pro"
    to: "ZCode Pro"
    note: "产品名，保留原文"
  - from: "ZCode"
    to: "ZCode"
    note: "产品名，保留原文"
  - from: "GitHub"
    to: "GitHub"
    note: "保留原文"
  - from: "WebDAV"
    to: "WebDAV"
    note: "保留原文"
  - from: "MCP"
    to: "MCP"
    note: "保留原文"
  - from: "Git"
    to: "Git"
    note: "保留原文"
  - from: "headroom"
    to: "headroom"
    note: "插件名，保留原文"
  - from: "rtk"
    to: "rtk"
    note: "插件名，保留原文"
  - from: "ffmpeg"
    to: "ffmpeg"
    note: "保留原文"
  - from: "Webhook"
    to: "Webhook"
    note: "保留原文"
