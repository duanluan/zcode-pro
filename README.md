# ZCode Pro

[English](README.en.md) | 简体中文

ZCode Pro 是 ZCode 桌面版的增强包：壁纸引擎（图片/视频/网页）、皮肤主题、会话快捷切换、状态栏统计等三十余项界面与功能增强。不修改客户端文件，用 ZCode Pro 快捷方式或终端命令 `zcode-pro` 启动即可生效，从原 ZCode 入口启动就是不带增强的原版。

[![npm](https://img.shields.io/npm/v/zcode-pro?logo=npm&logoColor=white)](https://www.npmjs.com/package/zcode-pro) [![PyPI](https://img.shields.io/pypi/v/zcode-pro?logo=pypi&logoColor=white)](https://pypi.org/project/zcode-pro/) [![AUR 版本](https://img.shields.io/aur/version/zcode-pro?logo=archlinux&logoColor=white)](https://aur.archlinux.org/packages/zcode-pro) [![Windows](https://img.shields.io/badge/-Windows-0078D6?logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZmZmZiIgZD0iTTAsMEgxMS4zNzdWMTEuMzcySDBaTTEyLjYyMywwSDI0VjExLjM3MkgxMi42MjNaTTAsMTIuNjIzSDExLjM3N1YyNEgwWm0xMi42MjMsMEgyNFYyNEgxMi42MjMiLz48L3N2Zz4%3D)](https://github.com/duanluan/zcode-pro#-windows) [![macOS](https://img.shields.io/badge/-macOS-000000?logo=apple&logoColor=white)](https://github.com/duanluan/zcode-pro#-linux--macos) [![Linux](https://img.shields.io/badge/-Linux-FCC624?logo=linux&logoColor=black)](https://github.com/duanluan/zcode-pro#-linux--macos) [![QQ 群](https://img.shields.io/badge/QQ-428403354-12B7F5?logo=qq&logoColor=white)](https://github.com/duanluan/zcode-pro#-交流与反馈) [![微信](https://img.shields.io/badge/%E5%BE%AE%E4%BF%A1-ai4only-07C160?logo=wechat&logoColor=white)](https://github.com/duanluan/zcode-pro#-交流与反馈)

> ⚙️ **打开设置：启动 ZCode Pro 后，右键点击 ZCode 侧边栏底部的设置按钮（齿轮）即可打开 ZCode Pro 设置窗口。**

<img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/settings.png" width="420" alt="ZCode Pro 设置界面">

## ✨ 功能

按设置弹窗左侧导航分组排列：主页逐项列出各项功能，其余页面每页一行，分类只在每组第一行标出。

| 分类 | 功能 | 说明 |
| --- | --- | --- |
| 主页 | 项目菜单增强 | 项目“更多”菜单：在系统文件管理器中打开项目目录，或复制项目路径 |
|  | 侧边栏会话拖动排序 | 拖动调整置顶、项目与分组中的会话顺序，重启后不变 |
|  | 会话快捷切换 | `alt+z` 在当前与上次会话/新建任务之间来回切换；按住 `alt` 按 `x`（上移）/ `c`（下移）在最近会话列表中选择（初始 10 条，`c` 到底再加载 5 条），`alt+e` 直接打开最近 10 条，`alt+r` 打开正在运行与运行完未查看的任务；方向键同样可选，`Enter` 或点击行切换；五个入口键可在“设置 → 快捷键”中修改 |
|  | 手动重命名保护 | 手动重命名过的会话不再被自动标题覆盖，侧栏始终显示重命名后的名字 |
|  | 已置顶分区可折叠 | 侧边栏“已置顶”标题可点击折叠/展开其任务列表，折叠状态会记住 |
|  | 文件菜单增强 | 会话中文件链接的右键菜单新增“默认应用打开”“打开所在目录” |
|  | 图片右键复制 | 右键会话中的图片或放大的预览图，复制到剪贴板 |
|  | 复制表格 | 回答内容表格的工具条新增“复制表格”按钮：以富文本写入剪贴板，粘贴进 Excel / 富文本编辑器即被识别为表格（分列成格、不带边框与背景色）；纯文本场景自动降级为 Tab 分列 |
|  | 复制表格图片 | 回答内容表格的工具条新增“复制图片”按钮，右侧箭头可调样式、包含表头和留白：按页面当前列宽行高把整表或拖选文字碰到的行画成 2 倍清晰度 PNG 写入剪贴板，表格比可视区域宽时输出完整宽度；样式有简洁白底、完整网格线、斑马纹、斑马纹（完整网格线）、透明（深色字/浅色字）六种，留白有无（0）/默认（8px）/宽松（16px）/自定义（0–64px），选择和表头开关重启后保留 |
|  | 会话 ID 显示为任务名链接 | 提问与回答里出现的会话 ID（`sess_` / `session_` 开头）显示为任务名，点击切换到该会话，悬停显示原 ID；代码块里的 ID 不处理 |
|  | 模型名显示供应商 | 输入框的模型名前显示供应商名（如 BigModel-Max1 / glm-5.3），区分同名模型 |
|  | 编辑时保持当前模型 | 编辑上一条消息时保持你点编辑前选的模型，不换成这条消息当时用的模型；进入编辑后仍可再换，重跑用最终选的模型 |
|  | 获取供应商模型 | 在官方“设置 → 模型设置”的“添加模型 / 编辑模型配置”弹窗里，“模型 ID”旁多一个“获取供应商模型”按钮：点开是带搜索的下拉，选中即填入模型 ID。支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 三种 API 格式 |
|  | 导入会话 | 在设置弹窗里把 Codex、Claude Code、dsh、pi 的历史会话导入成 ZCode 任务；关闭后在左侧导航隐藏“导入”页 |
|  | 插件界面沙箱回收 | 插件卡片沙箱数量超过 60 个（上限 64）时释放最早创建的（正在查看的排最后），避免名额耗尽后新卡片打不开；被释放的旧卡片重新打开所在会话即恢复 |
|  | 插件卡片自动重试 | 自动重试因 64 上限加载失败的插件卡片（自动点“重新加载”），名额空出后恢复 |
|  | 折叠时任务运行中提示 | 有会话在运行时，折叠的项目行以及折叠后的“项目”“任务”“已置顶”分区头显示与任务运行中同款的加载图标，全部结束后消失 |
|  | 子代理运行中提示 | 任务行在后台子代理运行时显示机器人图标、后台终端命令运行时显示终端图标（同时运行机器人优先）；未读圆点让位到行尾常显；会话运行中始终显示转圈图标；项目未读徽标忽略错误行 |
|  | 新标签页插件面板入口 | 官方“新标签页”只列官方面板与推荐的官方插件；本功能把第三方市场插件（headroom、rtk 等）的面板卡片加进去，点击在侧边面板打开 |
|  | 自动更新 duanluan/zcode-plugins | 一键检查并更新 zcode-plugins 市场插件，启动与打开设置时自动更新（默认开启，可在设置中关闭） |
|  | 自动更新 ZCode Pro | 启动时检查并自动更新 ZCode Pro 自身（识别 npm / PyPI / AUR / 脚本安装），设置主页可手动检查更新或停止升级 |
| 外观 | 壁纸 | 整窗铺背景，五种来源：无壁纸 / 本地图库（可上传图片/视频、点选当前、可单删）/ 文件夹（原地读取，按间隔定时轮换，可选随机或按文件名顺序）/ 图片网址（可按间隔定时刷新，配合随机图 API）/ 网页（沙箱 iframe 铺在后方）；左侧边栏 / 中间区域 / 右侧边栏可分区独立设置（仅静态图，缩放与遮罩可单独调、可跟随全局）；遮罩不透明度（图片向主题背景色淡化程度）、画面模糊、面板不透明度（左侧边栏、中间区域与右侧边栏的不透明程度）、插件卡片遮罩（插件卡片透出壁纸时垫在卡片底下的主题色遮罩）四个滑杆调节，另有切换转场、视频音量/倍速/帧率上限与暂停条件；设置弹窗默认磨砂透出壁纸（可在该页关掉），菜单等浮层保持不透明保可读；图库随 WebDAV 同步的 zcode-pro 组一起上传（覆盖式，不留历史版本） |
|  | 主题 | 内置 11 套知名编辑器主题配色（Dracula / Nord / Tokyo Night / Catppuccin / Gruvbox / One Dark / Solarized / Rosé Pine / Everforest / Night Owl / Kanagawa），自动匹配 ZCode 的浅色 / 深色模式；另可自定义主题：浅色、深色各选 5 个颜色生成整套配色，改色实时生效 |
|  | 样式 | 侧栏菜单并入顶栏：“新建任务 / 搜索 / 自动化 / 插件市场”收成顶部导航栏的图标按钮，对应界面打开时高亮；可调界面字体（除终端外全部界面文字）、提问字体与回答字体，侧边栏项目间距与任务间距，以及段落间距、内容宽度、各类行高、列表/引用块/表格间距与单元格边距；聚焦样式输入框时高亮预览受影响区域 |
|  | 状态栏 | “启用统计”总开关关闭后，输入框右下角的统计行与每轮回答的用量标注一起停用；输入框右下角显示会话统计（最近输出 tokens/s，流式生成中按文本增长估算并标 ≈，调用完成后优先切到官方 60 秒窗口值，回答结束后停留在最后速率；平均缓存命中率；累计输入/输出；上下文占用，占用高时变色；本会话轮数与主请求数，窄屏只留轮数，悬停展开主会话与子代理的轮数/请求数）与总统计（今日 token、累计 token、任务总数，以官方数据为主）；每条回答末尾操作按钮的时间后面显示该轮的输入、输出、输出速率（tok/s）、缓存命中率、首字延迟与思考 token；各项顺序与显隐可在本页调整；输出速率、平均缓存命中率、累计输入/输出、轮数与主请求数以及每轮用量都按主轮请求统计；子代理的轮数/请求数与输入/输出单独显示在悬停提示里，不混入主会话数字 |
| 桌面宠物 | 桌面宠物 | 在桌面上悬浮一只小宠物，用动作表示全部会话的合并状态（失败 > 等待确认 > 运行中 > 空闲）：空闲时沿屏幕底部巡游（碰到边缘或回到空闲后停顿，停顿时长可调），等待确认时显示“等你确认”气泡，任务完成和失败各播放一段动作并弹出气泡（默认 4 秒，可在设置里关闭），手动停止不算失败；可调始终置顶、宠物大小、巡游停顿与通知开关，“更多”里按动作设停顿、速度、停留时长和气泡时长；单击挥手、显示今日用量气泡并打开/聚焦 ZCode，双击跳跃并打开/聚焦 ZCode、按住可拖动（限制在屏幕工作区内），右键切换宠物 / 打开设置 / 回到右下角 / 关闭；内置 ikunchick（默认）、咕嘎（guga）和 deepseek酱，也会列出 `~/.petdex/pets` 与 `~/.codex/pets` 里的宠物（兼容 `pet.json`、`manifest.json`、`meta.json` 和 11 行 v2 精灵图），设置页有 codex-pets.net 和 petdex.dev 两个来源的宠物市场（“来源”下拉切换：codex-pets.net 支持搜索和最新 / 最多点赞 / 最多浏览 / 最多讨论 / 随机排序，petdex.dev 按对方公开的清单在本地按名称搜索、按种类筛选，排序只有名称和随机；两边都能下载、删除；是否走软件代理由“代理 → 软件代理”里的“桌面宠物市场”开关控制）、petdex 安装提示和本地导入（PNG/WebP 精灵图或宠物包 zip）；工具级反馈开关（默认开）通过 ZCode hook 显示子代理派出、权限确认、工具失败、思考中、新会话等细粒度动作；首次启用会自动下载约 100MB 的运行组件，中文界面优先国内镜像、其他语言优先官方源（官方源走“软件代理”设置），失败时保持关闭并显示原因；动画预览只在设置弹窗打开期间生效 |
| 行为 | 运行时 | 技能清单检查：统计完整清单字符数并对照注入预算，超出时提示清单被降级为只剩技能名和路径并给出建议预算；同页可配置技能清单预算、技能系统、技能说明注入、额外技能目录，以及会话压缩、会话回溯、子代理、技能工具、MCP 工具开关；工具名合规检查：有的模型服务限制 MCP 工具名长度（如 64 字符），超长会让整次请求失败，把过长的服务器键名改短（映射存在配置里），ZCode 升级或插件更新改回长名后每次启动自动改短（启动时自动改写可关闭），只读文件跳过、继续处理别的并在右下角提示一键加写权限的命令；工作区记忆仍在官方“设置 → Agent 能力 → 记忆”中配置，改动新会话起生效 |
|  | 全局提示词 | 全局提示词：编辑所有项目共享的默认指令，新会话起生效；提示词注入：把一段文字追加到每一轮请求的系统提示词末尾，保存后下一轮即生效，进系统层而不是对话层，不会被后续对话稀释；只对在“代理 → 供应商代理链”里勾选的供应商生效，勾选就是开关，本功能没有单独的启停开关，也不会自动为供应商开启转发；可设为同时注入子代理，正文不设长度上限，超过两万字符时提示会明显占用对话上下文 |
|  | 自动重命名会话 | 默认关闭，开启后新会话开始作答时按所选供应商与提示词生成任务名（供应商默认跟随当前会话，模型默认 glm-5.3-flash，提问阶段的多条消息都计入），生成结果按手动重命名保存，官方自动标题不再覆盖；可在设置中选供应商、模型、思考等级并编辑提示词，附测试按钮；任务行悬浮的“自动重命名”按钮与右键菜单“重命名任务”下方的同名项可按最近问答手动重命名，入口开关与问答数在设置里；自动起名失败时右下角提示供应商、模型与原因 |
|  | 提示词增强 | 输入框语音输入按钮左侧新增“增强提示词”按钮：把写好的提问交给模型改写成更完整、更具体的提问，结果放回输入框，是否发送仍由你决定；改写后输入框上方出现可撤销的提示条（停留 5 秒，鼠标悬停时不消失，可恢复原文），增强按钮左边同时出现“撤销增强提示词”按钮（只在做过增强的会话里出现），提示条消失以后也能用它找回增强前的提问（一次退一步，窗口重载或 ZCode 重启之前一直有效），模型判断不需要改写时保持原样并给出提示；命令、技能、文件等引用卡片原样保留；默认跟随当前会话的模型，设置中可改选供应商、模型与思考等级并编辑提示词（内置中文、英文各一份），按钮可关闭 |
|  | 自动继续会话 | 回合因请求失败（红色报错横幅）而停下，或当前打开的会话回复中途截断时，自动把任务接上：你正开着的会话直接在输入框里发“继续”，其他会话自动切过去继续、继续后切回你原来的会话；余额不足、认证失败这类重试也不会好的错误不自动继续，那个会话没开着时弹一张卡片说明原因；手动停止的不继续。回合正常结束但回复是空的，也会让它接着写——这一项会在 ZCode 的钩子配置（`~/.zcode/cli/config.json`）里登记一条命令，需要 ZCode 的钩子总开关开着才生效；卸载 ZCode Pro 时这条登记会一并摘掉（用系统包管理器卸载的，卸载前先运行一次 `zcode-pro setup --uninstall`）。等待时间、连续失败上限、无响应提醒的间隔可在设置中调整 |
| 性能 | 空闲项目内存回收 | 长时间未使用且无任务运行的项目自动释放其占用的内存，启动后也会自动回收一次未使用的项目；会话记录不受影响，再次打开时自动恢复（时长可调） |
| 快捷键 | 会话快捷切换 | 五个入口键（默认 `alt+z` / `x` / `c` / `e` / `r`）逐个修改：点“修改”后按下新键位（字母/数字）即生效，键位冲突会提示；可一键重置为默认 |
| 同步 | 设置同步 | 手动把 ZCode Pro 设置与模型设置备份到 WebDAV，或在新电脑上恢复；两项各自独立成文件，模型设置包含自定义供应商与模型配置（含 API Key）及 Headroom 供应商映射，账号登录凭据不参与；默认保留最近 10 个历史版本（可在设置中调整，设为 0 不保留），可按版本恢复；仅在点击时传输 |
| 划词翻译 | 划词翻译 | 按住 Ctrl 拖选（可改为选中后敲一下 Ctrl，或按住 Alt 拖选）在选区旁弹出翻译浮窗，会话选区工具条也有“翻译”按钮；支持 AI 翻译（LLM 通道）与 9 家机翻服务，面板内可切换通道、思考等级与提示词，可查看历史、朗读与复制；触发方式、目标语言、面板尺寸、主题、历史条数上限与机翻密钥在设置中调整 |
| 导入 | 导入会话 | 把 Codex、Claude Code、dsh、pi 的历史会话复制成 ZCode 任务：按来源分标签，可搜索、选目标项目并按项目筛选、多选导入；导入是快照，保留文字、思考、工具调用和图片，不改变源会话 |
| 插件 | Vision | 主模型不识图时自动把图片交给视觉模型识别，把描述带给主模型；可设主模型策略（不能识图就使用插件 / 始终使用插件 / 不使用插件）、链模式（依次尝试 / 逐级加工）、连续失败跳过（次数与跳过分钟数）、压缩阈值，可开启“思考过程显示 Vision 卡片”（zcode-vision 插件） |
|  | Headroom | Headroom 插件：管理压缩设备、何时强制 CPU 压缩、代理运行状态（启动 / 停止 / 重启）与启用开关，检查并升级 headroom 本体；同页提供 Serena 语义检索开关：注册 Serena MCP，用符号定位、引用查找等语义工具代替整文件读取，省 token，写入 ZCode MCP 配置，重启会话后生效 |
|  | rtk | 启用或停用 rtk 命令改写提醒、管理命令白名单，安装、检查更新与升级 rtk 本体（rtk 插件） |
| 代理 | 供应商代理链 | 把压缩（headroom）、提示词注入、出网代理按节点顺序串成一条链：勾选供应商即经过 zcode-pro（默认压缩 → 注入 → 出网），共用一份配置与一个转发器；取消勾选即还原为直连并保持直连状态。总开关一键把全部供应商还原为直连（命令行 `zcode-pro restore` 同款，救急用）。勾选期间供应商地址由链管理：在 ZCode 里改了地址（或从别的设备同步来新地址）会自动退出链、保持改后地址，并在右下角提示；删除链需确认。出网代理（如 clash）建议放在链的最后——普通代理不转发本机端口，放在 headroom 之前会失败。ZCode 自带的套餐供应商（Start Plan 等）不在可勾选列表里。附 OpenCode Go 兼容开关（默认开）。每 30 秒巡检转发器、压缩实例与压缩路由，掉了自动补起并在右下角提示 |
|  | 软件代理 | 为插件市场的检查更新、安装与卸载，以及 headroom 与 rtk 的安装、检查更新与升级设置 HTTP 代理（WebDAV 同步可选走代理，默认关），附连通性检测 |

## 📦 安装与使用

安装后，用已创建的“ZCode Pro”快捷方式（可用 `zcode-pro setup` 添加）或终端命令 `zcode-pro` 启动 ZCode。

### 🧯 救急还原

异常退出（强杀、断电）时来不及清理，供应商地址可能停在本机端口，之后直接用原生 ZCode 入口启动会连不上模型。在终端跑 `zcode-pro restore` 一键还原：把代理链管理过的供应商地址改回真实上游、清掉 headroom 登记里的链出口、关闭代理链总开关。“设置 → 代理 → 供应商代理链”里关总开关做的是同一件事。

### 📦 npm / PyPI

运行时优先复用 ZCode 自带的运行时；未找到 ZCode 时回退系统 Node.js（≥ 22）。

```bash
# 方式一：npm 安装/卸载
npm install -g zcode-pro
zcode-pro setup --uninstall  # 卸载前先运行：撤销快捷方式，并摘掉自动继续的钩子登记
npm uninstall -g zcode-pro
# 方式二：pip 安装/卸载
pip install zcode-pro
zcode-pro setup --uninstall  # 卸载前先运行：撤销快捷方式，并摘掉自动继续的钩子登记
pip uninstall zcode-pro

# 通过命令启动
zcode-pro
# 添加本机快捷方式
zcode-pro setup
# 添加本机快捷方式 + 桌面快捷方式
zcode-pro setup --desktop
# 撤销添加快捷方式与钩子登记
zcode-pro setup --uninstall
```

### 🐧 Linux / macOS

- 安装至 `~/.local`，可通过 `PREFIX=` 指定其他位置；
- Linux 会注册应用菜单快捷方式“ZCode Pro”（图标复用已安装的 ZCode）；
- 已通过 AUR 安装时请勿再使用本脚本（脚本会检测并拒绝），用户级安装会遮蔽系统级入口；
- 卸载：`./scripts/install.sh --uninstall`。

```bash
git clone https://github.com/duanluan/zcode-pro.git
cd zcode-pro && ./scripts/install.sh
```

### 🪟 Windows

使用 **PowerShell** 运行：
```powershell
git clone https://github.com/duanluan/zcode-pro.git
cd zcode-pro

# 添加开始菜单快捷方式
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
# 添加开始菜单快捷方式 + 桌面快捷方式
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Desktop
# ZCode 装在非默认目录且自动定位不到时，显式指定其路径（持久保存，卸载时清除）
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Desktop -ZCodePath "D:\ProgramFiles\Zcode\ZCode.exe"

# 卸载
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall
```

### 📦 AUR

安装 `/usr/bin/zcode-pro` 与系统级应用菜单快捷方式，依赖 AUR 的 [zcode](https://aur.archlinux.org/packages/zcode) 包。

```bash
yay -S zcode-pro
paru -S zcode-pro
# 手动安装方式
git clone https://aur.archlinux.org/zcode-pro.git && cd zcode-pro && makepkg -si
```

从手动安装（`install.sh`）迁移到 AUR 前，请先在原仓库执行 `./scripts/install.sh --uninstall` 清理 `~/.local` 下的旧文件，再安装本包；否则旧的用户级快捷方式会一直遮蔽系统级入口，实际运行的仍是旧版本。

### 🚀 手动运行（不安装）

无需单独安装 Node.js：优先使用 ZCode 内置运行时；默认安装位置自动探测，装在自定义目录时用 `ZCODEPRO_ZCODE_PATH` 或 `--zcode-path` 指定。

```bash
git clone https://github.com/duanluan/zcode-pro.git && cd zcode-pro

# Linux / macOS（自动探测 /opt/ZCode、/Applications/ZCode.app）
./bin/zcode-pro
# Windows（自动探测默认安装位置，找不到时查注册表）
bin\zcode-pro.cmd

# 手动添加快捷方式（--desktop 同时添加桌面快捷方式，--uninstall 撤销添加快捷方式与钩子登记）
./bin/zcode-pro setup
bin\zcode-pro.cmd setup
```

## 📖 参考

命令行选项（`zcode-pro --help` 查看全部）：

| 选项 | 说明 |
| --- | --- |
| `--cdp-port` | 调试端口，默认 9333 |
| `--helper-port` | 本地辅助服务端口，默认 47889 |
| `--zcode-path` | 显式指定 ZCode 可执行文件 |
| `--inject-only`（别名 `--no-launch`） | 只接管已在运行的实例，不启动新实例 |
| `--verbose`、`-v` | 详细日志 |
| `-h`、`--help` | 显示帮助 |
| `setup [--desktop] [--uninstall]` | 安装/撤销本机快捷方式（`--desktop` 同时加桌面；卸载时一并摘掉自动继续的钩子登记） |
| `wallpaper <操作>` | 壁纸命令行：list / set / rotate / params / upload / delete（`wallpaper -h` 看详细用法） |
| `restore` | 关闭代理链总开关，把链上的供应商地址还原为真实上游（zcode-pro 不可用时救急） |

仅 `--cdp-port`、`--helper-port`、`--zcode-path` 三个选项另有对应环境变量 `ZCODEPRO_CDP_PORT`、`ZCODEPRO_HELPER_PORT`、`ZCODEPRO_ZCODE_PATH`，命令行参数优先。另有 `ZCODE_DATA_BASE_DIR`（ZCode 数据根目录）、`ZCODEPRO_DEV`（设为 `1` 开启开发者模式，设置里多出“调试”页）、`RTK_DIR`（rtk 状态目录），完整列表见 `zcode-pro --help`。

配置与数据位置：

| 内容 | 位置 |
| --- | --- |
| 功能开关与各项设置（外观、快捷键、自动重命名、提示词增强、状态栏、代理、同步等） | `~/.zcode/zcodepro.json` |
| 诊断日志（启动与任务名等） | `~/.zcode/zcodepro.log` |
| 全局提示词、提示词注入 | `~/.zcode/AGENTS.md`、`~/.zcode/zcodepro.json` |
| 自动继续配置 | `~/.zcode/auto-continue.json` |
| 划词翻译配置与历史 | `~/.zcode/zcode-translate.json`、`~/.zcode/zcode-translate-history.json` |
| ZCode 行为配置（技能清单预算、钩子登记、Serena MCP 等） | `~/.zcode/cli/config.json` |
| 模型设置（同步的模型组） | `~/.zcode/v2/config.json`、`~/.zcode/v2/provider_config.json` |
| 壁纸图库 | `~/.zcode/backgrounds/` |
| Vision（zcode-vision 插件） | `~/.zcode/zcode-vision.json` |
| rtk 压缩（rtk 插件） | `~/.zcode-rtk/` |
| Headroom（headroom 插件） | `~/.zcode/headroom.json` |

按上文在卸载前先运行 `zcode-pro setup --uninstall`（脚本卸载会自动执行），即可撤销快捷方式与自动继续的钩子登记；之后直接使用官方 ZCode 入口启动即可，无需清理系统位置。

## 🔌 插件推荐

[duanluan/zcode-plugins](https://github.com/duanluan/zcode-plugins) 是配套的 ZCode 插件市场，提供 AI 代码评审、对话请求压缩、命令输出压缩等插件，可显著节省 token。安装方式：ZCode → 插件市场 → 右上角“添加”→ 添加插件市场，填写 `duanluan/zcode-plugins`。已安装的插件可在 ZCode Pro 设置中一键检查并更新。

## 💬 交流与反馈

- QQ 群：**428403354**（[点击加入](https://qm.qq.com/q/WXuISJK3ug)）
- 微信群：添加微信 **ai4only** 邀请进群

<p>
  <img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/qq-group.png" width="200" alt="QQ 群二维码" />
  &nbsp;&nbsp;
  <img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/wechat-ai4only.png" width="200" alt="微信二维码（ai4only）" />
</p>
