# ZCode Pro

[English](README.en.md) | 简体中文

ZCode Pro 是 ZCode 桌面版的增强包：壁纸引擎（图片/视频/网页）、皮肤主题、桌面宠物、会话快捷切换、状态栏统计等三十余项界面与功能增强。不修改客户端文件，用 ZCode Pro 快捷方式或终端命令 `zcode-pro` 启动即可生效，从原 ZCode 入口启动就是不带增强的原版。

[![npm](https://img.shields.io/npm/v/zcode-pro?logo=npm&logoColor=white)](https://www.npmjs.com/package/zcode-pro) [![PyPI](https://img.shields.io/pypi/v/zcode-pro?logo=pypi&logoColor=white)](https://pypi.org/project/zcode-pro/) [![AUR 版本](https://img.shields.io/aur/version/zcode-pro?logo=archlinux&logoColor=white)](https://aur.archlinux.org/packages/zcode-pro) [![Windows](https://img.shields.io/badge/-Windows-0078D6?logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZmZmZiIgZD0iTTAsMEgxMS4zNzdWMTEuMzcySDBaTTEyLjYyMywwSDI0VjExLjM3MkgxMi42MjNaTTAsMTIuNjIzSDExLjM3N1YyNEgwWm0xMi42MjMsMEgyNFYyNEgxMi42MjMiLz48L3N2Zz4%3D)](https://github.com/duanluan/zcode-pro#-windows) [![macOS](https://img.shields.io/badge/-macOS-000000?logo=apple&logoColor=white)](https://github.com/duanluan/zcode-pro#-linux--macos) [![Linux](https://img.shields.io/badge/-Linux-FCC624?logo=linux&logoColor=black)](https://github.com/duanluan/zcode-pro#-linux--macos) [![QQ 群](https://img.shields.io/badge/QQ-428403354-12B7F5?logo=qq&logoColor=white)](https://github.com/duanluan/zcode-pro#-交流与反馈) [![微信](https://img.shields.io/badge/%E5%BE%AE%E4%BF%A1-ai4only-07C160?logo=wechat&logoColor=white)](https://github.com/duanluan/zcode-pro#-交流与反馈)

> ⚙️ **打开设置：启动 ZCode Pro 后，右键点击 ZCode 侧边栏底部的设置按钮（齿轮）即可打开 ZCode Pro 设置窗口。**

<img src="https://raw.githubusercontent.com/duanluan/zcode-pro/main/assets/settings.png" width="420" alt="ZCode Pro 设置界面">

## ✨ 功能

按设置弹窗左侧导航分组排列：主页逐项列出各项功能，其余页面每页一行，分类只在每组第一行标出。

| 分类 | 功能 | 说明 |
| --- | --- | --- |
| 主页 | 项目菜单增强 | 项目“更多”菜单：在系统文件管理器中打开项目目录，或复制项目路径 |
|  | 侧边栏会话拖动排序 | 拖动调整置顶、项目与分组中的会话顺序，重启后不变 |
|  | 会话快捷切换 | `alt+z` 在当前与上次会话之间来回切换；`alt+e` 打开最近会话列表、`alt+r` 打开正在运行的任务列表，在列表里挑一条回车即切换；五个快捷键都可在“设置 → 快捷键”里修改 |
|  | 手动重命名保护 | 手动重命名过的会话不再被自动标题覆盖，侧栏始终显示重命名后的名字 |
|  | 已置顶分区可折叠 | 侧边栏“已置顶”标题可点击折叠/展开其任务列表，折叠状态会记住 |
|  | 文件菜单增强 | 会话中文件链接的右键菜单新增“默认应用打开”“打开所在目录” |
|  | 图片右键复制 | 右键会话中的图片或放大的预览图，复制到剪贴板 |
|  | 复制表格 | 回答内容表格的工具条新增“复制表格”按钮，复制后粘贴进 Excel、富文本编辑器就是表格，粘进纯文本场景自动按 Tab 分列 |
|  | 复制表格图片 | 表格工具条新增“复制图片”按钮：整表或拖选碰到的行存成清晰的 PNG 图片放进剪贴板；样式、留白、是否带表头在按钮菜单里选，选过会记住 |
|  | 会话 ID 显示为任务名链接 | 提问与回答里出现的会话 ID 显示成任务名，点击就跳到那个会话 |
|  | 模型名显示供应商 | 输入框的模型名前显示供应商名（如 BigModel-Max1），区分不同来源的同名模型 |
|  | 编辑时保持当前模型 | 编辑上一条消息时不换回当时的模型，继续用你现在选的模型 |
|  | 获取供应商模型 | 官方“添加模型 / 编辑模型”弹窗里多了“获取供应商模型”按钮：按供应商列出可用模型，搜索选中即自动填入模型 ID |
|  | 插件界面沙箱回收 | 同时开着很多插件卡片时，自动释放最早的卡片腾名额，新卡片一直打得开；被释放的卡片重新打开所在会话就恢复 |
|  | 插件卡片自动重试 | 没加载成功的插件卡片会自动重试，名额空出来后自动恢复 |
|  | 折叠时任务运行中提示 | 有会话在运行时，折叠的项目行和分区标题上也会显示运行中的小图标，全部结束后消失 |
|  | 子代理运行中提示 | 任务行上显示后台动静：子代理在跑显示机器人图标、后台命令在跑显示终端图标，跑完就消失 |
|  | 新标签页插件面板入口 | “新标签页”里补上第三方插件（headroom、rtk 等）的面板卡片，点击在侧边面板打开 |
|  | 自动更新 duanluan/zcode-plugins | 启动和打开设置时自动检查并更新 zcode-plugins 市场插件，可在设置里关掉 |
|  | 自动更新 ZCode Pro | 启动时自动检查并更新 ZCode Pro 自己；设置主页也可以手动检查或停止升级 |
| 外观 | 壁纸 | 给窗口铺壁纸：本地图库、图片/视频文件夹、图片网址、网页都支持，可定时轮换；左、中、右区域可以分别设置（静态图）；遮罩、模糊、透明度和视频播放可调，设置弹窗默认透出壁纸 |
|  | 主题 | 内置 11 套知名编辑器配色（Dracula、Nord、Tokyo Night 等），自动跟随 ZCode 的浅色 / 深色模式；也可以自定义配色，改色实时预览 |
|  | 样式 | 侧边栏菜单并进顶栏，收成图标按钮；界面字体、提问与回答字体、段落间距、内容宽度等排版都可调，改的时候会高亮预览受影响的区域 |
|  | 状态栏 | 输入框右下角常驻会话统计与全局统计（输出速度、缓存命中率、累计输入输出、上下文占用、今日 token 等），每条回答末尾标出该轮用量；显示哪些、排在哪可在设置里调，“启用统计”一键全关 |
| 桌面宠物 | 桌面宠物 | 桌面上悬浮一只小宠物，用动作表现会话状态：等待确认时弹“等你确认”气泡，任务完成、失败时播一段动作并弹气泡，空闲时沿屏幕底部溜达；单击看今日用量，双击回到 ZCode，右键切换宠物、打开设置或关闭；可以在宠物市场搜索、下载或导入别的宠物 |
| 行为 | 运行时 | 技能清单检查：清单超出注入预算时提示并给出建议预算；工具名合规检查：过长的工具名自动改短并记住对应关系。同页还有技能系统、会话压缩、子代理、MCP 工具等开关 |
|  | 全局提示词 | 全局提示词编辑所有项目共享的默认指令，新会话生效；提示词注入把一段文字加进每轮请求的系统提示词里，对勾选的供应商生效，可同时注入子代理 |
|  | 自动重命名会话 | 默认关闭。开启后新会话开始作答时自动生成任务名，生成的名字按手动重命名保存、不会被官方自动标题覆盖；供应商、模型、提示词可调，任务行上也能一键手动取名 |
|  | 提示词增强 | 输入框旁新增“增强提示词”按钮：把写好的提问交给模型改写得更完整，结果放回输入框，发不发送仍由你决定；不满意可以撤销、找回原文 |
|  | 快捷提示词 | 输入框里敲触发符（默认 %）弹出预设提示词列表，选中即插入正文；预设可增删改排序，触发符可换 |
|  | 自动继续会话 | 请求失败、回复中途截断或回复为空时自动把任务接上：正开着的会话直接续写，其他会话自动切过去续写再切回来；余额不足、认证失败这类重试也不会好的错误不重试，会弹卡片说明原因。依赖 ZCode 的钩子总开关；等待时间和失败上限可调 |
| 性能 | 空闲项目内存回收 | 长时间没用又没有任务在跑的项目自动释放内存，再打开时自动恢复，会话记录不受影响（时长可调） |
| 快捷键 | 会话快捷切换 | 五个会话切换快捷键可逐个改成别的键位，冲突会提示，可一键恢复默认 |
| 同步 | 设置同步 | 把 ZCode Pro 设置和模型设置备份到 WebDAV，换电脑时恢复；默认保留最近 10 个版本，可按版本找回；只在点击时传输，账号登录信息不参与备份 |
| 划词翻译 | 划词翻译 | 按住 Ctrl 拖选文字（触发方式可改）弹出翻译浮窗，支持 AI 翻译和多家机翻服务，可朗读、复制、查看历史；目标语言等在设置里调 |
| 导入 | 导入会话 | 把 Codex、Claude Code、dsh、pi 的历史会话导入成 ZCode 任务：按来源分页，可搜索、选目标项目、多选导入；导入是复制快照，不动原来的会话 |
| 插件 | Vision | 主模型不识图时自动把图片交给视觉模型识别，把描述带给主模型；什么时候用插件、失败怎么重试都可以设 |
|  | Headroom | 管理 Headroom 压缩插件的运行状态与升级；同页的 Serena 语义检索开关：用语义查找代替整文件读取，更省 token，重启会话生效 |
|  | rtk | 启停 rtk 命令改写提醒、管理命令白名单，可安装、检查更新与升级 rtk 插件 |
| 代理 | 供应商代理链 | 把压缩、提示词注入、出网代理串成一条链，勾选的供应商走这条链，取消勾选即还原直连；总开关一键全部还原（`zcode-pro restore` 同款，救急用）。出网代理建议放在链的最后 |
|  | 软件代理 | 给插件市场和 headroom、rtk 的下载更新设置 HTTP 代理，附连通性检测；WebDAV 同步可选走代理 |

## 📦 安装与使用

安装后，用已创建的“ZCode Pro”快捷方式（可用 `zcode-pro setup` 添加）或终端命令 `zcode-pro` 启动 ZCode。

### 🧯 救急还原

异常退出（强杀、断电）时来不及清理，供应商地址可能停在本机端口，之后直接用原生 ZCode 入口启动会连不上模型。在终端跑 `zcode-pro restore` 一键还原：把代理链管理过的供应商地址改回真实上游、清掉 headroom 登记里的链出口、关闭代理链总开关。“设置 → 代理 → 供应商代理链”里关总开关做的是同一件事。

### 📦 npm / PyPI

运行时优先复用 ZCode 自带的运行时；未找到 ZCode 时回退系统 Node.js（≥ 22）。

```bash
# 方式一：npm 安装/卸载
npm install -g zcode-pro
zcode-pro setup --uninstall  # 卸载前先运行：撤销快捷方式，并摘掉自动继续和桌面宠物的钩子登记
npm uninstall -g zcode-pro
# 方式二：pip 安装/卸载
pip install zcode-pro
zcode-pro setup --uninstall  # 卸载前先运行：撤销快捷方式，并摘掉自动继续和桌面宠物的钩子登记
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
| `setup [--desktop] [--uninstall]` | 安装/撤销本机快捷方式（`--desktop` 同时加桌面；卸载时一并摘掉自动继续和桌面宠物的钩子登记） |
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

按上文在卸载前先运行 `zcode-pro setup --uninstall`（脚本卸载会自动执行），即可撤销快捷方式与自动继续、桌面宠物的钩子登记；之后直接使用官方 ZCode 入口启动即可，无需清理系统位置。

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
