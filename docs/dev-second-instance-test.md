# 第二实例虚拟屏 UI 测试

在不打扰正在使用的 ZCode 实例的前提下，起一个隔离的第二实例做设置弹窗与功能的端到端测试：真实点击界面、截图核对、验证配置写入和 MCP 加载。整套流程零模型调用（截图核对可借 zcode-vision 的 `vision_ask` 代看）。

## 做法：把家目录整个换成假的

ZCode 有好几样东西按“家目录”找文件，用几个环境变量各挪一处挪不干净（原因见下文“为什么只换 HOME”）。所以直接给它一个假的家目录，把 `~/.zcode` 拷进去，再用这个家目录启动。

2026-12-04 按下面的步骤完整跑过两遍（第一遍没关“开关清单”里的开关，第二遍关了），下面是两遍的共同结果，不一样的地方单独写明。

**已经隔离掉的**（两遍都实测到）：

- 单实例锁落在假家目录的 `.config/ZCode/` 下，第二实例正常启动。
- helper 的数据根是 `/var/tmp/ztest/home/.zcode`（注入日志里有一行 `data root …`）。
- 应用设置写进拷贝（第一遍）：用 xdotool 改第二实例的窗口大小后，拷贝里的 `v2/setting.json` 记下了新尺寸，真实文件里没有。
- zcode-pro 的配置写进拷贝：代理链对齐（两遍）和第一遍在第二实例设置里删共享代理，改的都是拷贝里的 `zcodepro.json`、`headroom.json`、`v2/provider_config.json`，真实文件运行前后哈希一致。
- 打开的文件：按进程树数出第二实例的 31 个进程，它们打开的文件和内存映射里，真实家目录下只有 node 可执行文件，真实 `~/.zcode` 下一个都没有。第一遍在启动后、操作界面后、结束前各查了一次，第二遍启动后查了一次。
- 真实的插件目录和 ZCode 安装目录在运行期间没有新文件。

**仍会碰到的真实东西**：

- **拷贝时正在运行的会话**：第二实例把它当成自己的，并给它拉起一套 MCP 进程，这些进程的工作目录是那个会话当时所在的真实目录。第一遍那个目录是 `~/.zcode/workspace/draft-…`（15 个进程），第二遍是 `~/workspaces/` 下的一个真实项目目录（16 个进程，其中 1 个是会话的运行进程）。这些进程打开的文件都在假家目录里，两个目录运行后也都没有新文件。在第二实例里让这些会话跑任务，相对路径的写入会落到真实目录，所以不要在第二实例里发消息、跑任务。
- **插件文件**：拷贝里的配置记的是真实目录的绝对路径（比如 `cli/plugins/installed_plugins.json` 里的 `installPath`），第二实例读的是真实的插件和技能文件。
- **模型和外部服务**：拷贝里有登录凭据和各供应商的密钥，第二实例发出去的请求是真的。设置里“同步”页的测试连接、上传、版本列表这些按钮会连真实的 WebDAV（只有这些按钮会触发，没有定时同步），测试时别点。
- **headroom 脚本**：helper 启动后会运行真实目录下的 headroom 脚本（`…/headroom/1.3.7/hooks/ensure-proxy.mjs ensure`）。PATH 里找不到 `headroom` 可执行文件时，它报“找不到 headroom 可执行文件”就结束，不起任何进程。下面的步骤就是这个效果（本机的 `headroom` 装在 `~/miniforge3/bin`，不在 `/usr/bin`）。PATH 里带着它时，会在假家目录下再起一套 headroom 代理进程（之前这样试过一次，起了 8 个），清理时要多做一步，见“清理”。
- **靠 npx 拉起的 MCP 会联网下载**：第一遍里 `magic-mcp` 往假家目录的 `~/.npm` 下了约 50 MiB。

## 步骤

```bash
# 0) 记下 node 的目录：下面用 env -i 清空环境启动，PATH 里默认没有它
NODEBIN="$(dirname "$(command -v node)")"

# 1) 假的家目录，把 ~/.zcode 拷进去（套用当前配置）。拷的时候剔掉大缓存：
#    v2/checkpoints、v2/logs、cli/artifacts、cli/log、cli/image-cache（约 11G 拷成 4.6G）
mkdir -p /var/tmp/ztest/home
rsync -a --exclude='v2/checkpoints/' --exclude='v2/logs/' --exclude='cli/artifacts/' \
      --exclude='cli/log/' --exclude='cli/image-cache/' \
      ~/.zcode/ /var/tmp/ztest/home/.zcode/

# 2) 在拷贝里关掉会动真实东西的开关（见下文“开关清单”）

# 3) 虚拟屏
Xvfb :99 -screen 0 1600x1000x24 &

# 4) 第二实例：env -i 清空环境，只留下面几项（端口、目录按需换；setsid 让它脱离终端存活）
setsid nohup env -i HOME=/var/tmp/ztest/home DISPLAY=:99 PATH=/usr/bin:/bin LANG=zh_CN.utf8 \
  /opt/ZCode/zcode --remote-debugging-port=9444 --disable-gpu --password-store=basic \
  > /var/tmp/ztest/zcode.log 2>&1 < /dev/null &

# 5) 等 CDP 就绪后注入 zcode-pro（仓库源码即改即生效）。注入进程带同一个 HOME，helper 的数据根才在假家目录里
cd <zcode-pro 仓库目录>
curl -s --max-time 3 http://127.0.0.1:9444/json/version   # 有输出即就绪
setsid nohup env -i HOME=/var/tmp/ztest/home PATH="$NODEBIN:/usr/bin:/bin" LANG=zh_CN.utf8 \
  ZCODEPRO_DEV=1 "$NODEBIN/node" cli.mjs --inject-only --cdp-port 9444 --helper-port 47901 \
  > /var/tmp/ztest/inject.log 2>&1 < /dev/null &
```

两个参数的来由：

- **`env -i`**：从 ZCode 的内置终端或工具环境里启动时，环境里带着主实例注入的一批 `ZCODE_*` 变量。其中 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`、`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`、`ZCODE_GEN_UI_OUTPUT_ROOT` 指向真实 `~/.zcode` 下的文件，`ZCODE_OFFICIAL_ENDPOINT`、`ZCODE_OFFICIAL_ENDPOINT_TOKEN` 指向主实例的本地端点。第二实例读不读这些变量没有实测，清空最稳妥。查环境变量时只列变量名，不要把值打印出来。
- **`--password-store=basic`**：Electron 的开关，让应用把加密密钥放在自己的数据目录里，不去用桌面的钥匙串。带着它两遍都正常；不加会怎样没有对比过。

## 开关清单

拷完配置后，在 `/var/tmp/ztest/home/.zcode/zcodepro.json` 里改。只改拷贝，不动真实配置。

建议关掉：

- `"toolNameAuto": false`：启动时的工具名检查会扫 ZCode 安装目录和用户级 `cli/config.json`，并尝试改写（`src/host/helper.mjs` 里 `ensureToolNamesAtStartup` 上方的注释）。两遍运行时安装目录都没有新文件，但不想让测试实例碰安装目录就关掉。
- `"titleGen": { "enabled": false }`（在原有的 `titleGen` 里改 `enabled`）：新会话自动起名会调用模型（`/title-gen/run`）。在第二实例里新建会话，就会真的调一次。
- `"features"` 里的 `"autoUpdatePlugins": false`：自动更新插件跑的更新命令用的是假家目录，两遍运行期间真实插件目录都没有新文件。但插件登记表里记的是真实目录的绝对路径，更新会不会照着绝对路径写没查实，保守起见关掉。

不用关，它们只作用于第二实例自己：

- `proxyChainEnabled`：转发器运行在第二实例自己的 helper 进程里，常用端口被占时自动换空闲端口（两遍都是 18731），它改的供应商地址、登记都在拷贝里。
- `features.idleReclaim`、`features.sandboxReclaim`：回收的是第二实例自己里面空闲的进程。

第二遍就是关着这三个开关跑的：页面和注入正常，结果和第一遍相同。

## 为什么只换 HOME

1. **单实例锁**按家目录定位（设了 `XDG_CONFIG_HOME` 时按它）。`env -i` 把 `XDG_CONFIG_HOME` 也清掉了，锁一定落在假家目录。
2. **数据根、用户级配置 `cli/config.json`、应用设置 `v2/setting.json`** 都按家目录定位，一个 `HOME` 全部覆盖。以前分别用 `ZCODE_DATA_BASE_DIR`、`ZCODE_DESKTOP_HOME_DIR` 去挪：`cli/config.json` 挪不动，聊天记录主数据库 `cli/db/db.sqlite` 也会被第二实例读写打开。现在打开的是拷贝里那份。
3. **helper 的数据根**取 `ZCODE_DATA_BASE_DIR`，没设时用 `$HOME`，再拼 `.zcode`（`src/host/paths.mjs` 的 `resolveDataRootDir`）。所以注入进程也要带同一个 `HOME` 启动。

## 驱动 UI（scripts/cdp-drive.mjs）

```bash
node scripts/cdp-drive.mjs pages                      # 看页面 target
node scripts/cdp-drive.mjs shot 01-initial            # 截图
node scripts/cdp-drive.mjs eval "document.title"      # 页面里执行 JS
node scripts/cdp-drive.mjs rightclick-gear            # 右键齿轮开增强设置弹窗
node scripts/cdp-drive.mjs click-text "Headroom"      # 切 tab（文本全匹配）
node scripts/cdp-drive.mjs row-state "Serena"         # 读设置行开关状态
node scripts/cdp-drive.mjs toggle-row "Serena"        # 点设置行翻转开关
```

关键选择器：齿轮入口 `data-testid="task-settings-button"`（右键才弹增强弹窗，左键是原生设置）；弹窗 `[data-zcodepro-settings]`；tab 按钮 `button[role=tab]`；开关轨道 `[data-zcodepro-switch]` 的 `data-state` 就是开/关。

“代理”页里有两个“删除”按钮，别点错：共享代理那一行的小“删除”没有确认框，点了直接删；链名那一行的“删除”才弹确认小框（`confirmTip`）。

## 验证生效

- 配置写入：读假家目录里的文件（`/var/tmp/ztest/home/.zcode/…`）。要确认没写到真实文件，运行前后各算一次真实文件的 sha256sum 对比。`v2/setting.json` 的哈希变了不代表第二实例写了它：正在用的主实例自己会频繁改写这个文件（2026-12-04 一天写了一千多次）。要确认是谁写的，到主实例日志 `~/.zcode/v2/logs/<日期>.log` 里按时间找 `[settingService] writing settings to:` 这一行，行里带着进程号和写入路径（2026-12-04 核对过：写的是主实例自己的会话宿主进程，路径是真实的 `setting.json`）。
- 文件访问：按进程树找第二实例的进程，看 `/proc/<pid>/fd`、`/proc/<pid>/maps`、`/proc/<pid>/cwd` 里有没有真实家目录下的路径。根是环境变量里 `HOME` 等于假家目录的 ZCode 主进程和注入进程，再把它们的子孙全算上。不要只按环境变量找：会话宿主进程 `zcode-host-local-*` 会清空自己的环境变量，只按环境变量找会漏掉它拉起的进程。
- MCP 加载：测试实例里点开一个已有会话（`task-item-*` 元素），然后 `ps` 找该会话拉起的 MCP 进程、看参数。serena 激活的项目看 `.serena/logs/<日期>/*.txt` 里的 `RegisteredProject[project_root=...]`，这个目录跟着 `HOME` 走，在假家目录下（按定位规则推的，这次没有核对）。
- 截图核对：模型看不了图时，把截图路径交给 zcode-vision 的 `vision_ask` 代看。

## 注意

- **数据根拷贝里有凭据**：登录凭据、各供应商的密钥、WebDAV 同步的应用密码都在里面。不要把拷贝里的（或真实数据根里的）配置文件整份打印到终端、日志或对话里，要看结构时只列键名；测完删掉假家目录。凭据一旦出现在对话或日志里，按已经泄露处理，到对应服务换新的。
- **拷贝的时机**：拷贝时正在运行的会话会被第二实例恢复并拉起 MCP 进程（见上文“仍会碰到的真实东西”的第一条）。

## 清理

按进程树结束第二实例的进程（ZCode 主进程、注入进程和它们的子孙，两遍都是 31 个，SIGTERM 就全部退出了），再结束 `Xvfb :99`。

PATH 里带着 `headroom` 时，再按环境变量 `HOME=/var/tmp/ztest/home` 找出多出来的 headroom 进程并结束。

删掉 `/var/tmp/ztest/home`（里面有凭据，4.6G）。截图和日志留着做证据。

不要碰正在用的主实例：它的 CDP 端口是 9333，它的 serena 进程和测试实例的同名，按进程树区分。
