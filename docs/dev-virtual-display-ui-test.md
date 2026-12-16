# 虚拟屏 + 真实键鼠的界面级测试

给 zcode-pro 的功能做端到端界面验证：起一个隔离的第二 ZCode 实例在虚拟屏上，用真实鼠标键盘操作，截图核对结果，全程不碰正在用的实例。

**适用场景**：只在真实界面里才会暴露的问题——控件渲染、布局、点击目标、键盘输入、跨进程写入后的界面刷新。纯逻辑用 `scripts/test-*.mjs` 的单测更快，不必上这一套。

**已实现的例子**：`scripts/test-auto-continue-ui.mjs`（自动继续的界面场景）、`scripts/test-auto-continue-e2e.mjs`（宿主 HTTP 接口）。照这两个写新的。

## 为什么这么做

单测能证明逻辑对，证明不了：

- 控件在真实弹窗里渲染出来（`settings-dialog.js` 拼的 DOM 嵌套很深，一个 null 就整块不显示）
- 真实点击落在正确的元素上（`settingRow` 的 onClick 在整行，点滑块也会冒泡触发）
- 键盘输入进得去（Electron 的输入框有焦点、选区、异步提交这些坑）
- 无头进程写完会话后，桌面界面会不会自己刷新（答案是：不会，见下）

## 环境准备

### 依赖

```bash
Xvfb        # 虚拟屏
twm         # 窗口管理器（必须，见下文"没有窗口管理器会怎样"）
xdotool     # 真实键鼠
import      # 截图（ImageMagick）
```

### 隔离：全部换掉

| 项 | 做法 | 为什么 |
|---|---|---|
| 家目录 | `HOME=/var/tmp/xxx/home` | 单实例锁、`cli/config.json`、`v2/setting.json`、会话库全部按家目录定位，一个 `HOME` 全覆盖 |
| 显示 | `Xvfb :97`（挑一个没用的号） | 不抢你正在用的 `:0` |
| CDP 端口 | `9557`（避开真实实例的 9333） | |
| helper 端口 | `47957` | |
| 数据根 | 假家目录下的 `.zcode` | helper 的 `resolveDataRootDir()` 认 `ZCODE_DATA_BASE_DIR`，没设时用 `$HOME` |

数据根必须**整份拷贝**而不是只建几个配置：应用启动依赖其中的凭据（`v2/credentials.json`）、provider 配置（`v2/config.json`）。只拷一部分会在启动初期因为凭据解密失败而退出。

拷贝时排除大缓存，否则每次几分钟：

```bash
rsync -a --exclude='v2/checkpoints/' --exclude='v2/logs/' --exclude='cli/artifacts/' \
      --exclude='cli/log/' --exclude='cli/image-cache/' --exclude='v2/cache/' \
      ~/.zcode/ /var/tmp/xxx/home/.zcode/
```

**拷贝里有凭据**：登录态、各供应商密钥、WebDAV 应用密码。不要把里面的配置整份打印到终端或对话里，测试完删掉假家目录。

## 启动

```bash
# 1. 虚拟屏（-nolisten tcp：不需要远程连）
Xvfb :97 -screen 0 1600x1000x24 -nolisten tcp &
sleep 2

# 2. 窗口管理器（必需！）
DISPLAY=:97 twm -f /dev/null &
sleep 1

# 3. 第二实例
setsid nohup env -i HOME=/var/tmp/xxx/home DISPLAY=:97 PATH=/usr/bin:/bin LANG=zh_CN.utf8 \
  /opt/ZCode/zcode --remote-debugging-port=9557 --disable-gpu --password-store=basic \
  > /var/tmp/xxx/zcode.log 2>&1 < /dev/null &

# 4. 等 CDP 就绪
until curl -s --max-time 2 http://127.0.0.1:9557/json/version >/dev/null; do sleep 3; done

# 5. 注入 zcode-pro（仓库源码即改即生效）
cd <仓库目录>
setsid nohup env -i HOME=/var/tmp/xxx/home DISPLAY=:97 PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" \
  LANG=zh_CN.utf8 ZCODEPRO_DEV=1 node cli.mjs --inject-only --cdp-port 9557 --helper-port 47957 \
  > /var/tmp/xxx/inject.log 2>&1 < /dev/null &
```

### 三个必须知道的坑

**1. 参数要空格分隔，不能用 `--flag=value`**

`cli.mjs` 的解析器只认空格分隔，`--cdp-port=9557` 会让它打印 usage 后退出，注入静默失败。

**2. `env -i` 是必要的**

从 ZCode 的内置终端启动时，环境里带着主实例注入的一批 `ZCODE_*` 变量，其中几个指向真实 `~/.zcode` 下的文件。清空最稳妥。

**3. 启动前按端口杀残留，别按进程名**

`ZCode` 的进程名是 `ZCode`（大写），`pkill -f zcode` 匹配不到。上一轮跑的实例会占着端口，新实例起不来或者被误判成"已就绪"（连到了旧实例的死壳上）。清理要按端口：

```bash
ss -lntp | grep ':9557 ' | grep -oP 'pid=\K[0-9]+' | xargs -r kill -9
```

## 没有窗口管理器会怎样

`Xvfb` 只是块画布，不管焦点。没有 WM 时：

- `xdotool windowactivate` 报 `_NET_ACTIVE_WINDOW` 不支持
- **真实鼠标点击能命中元素，但输入框不会获得键盘焦点**，`xdotool type` 打不进字
- `<select>` 的原生下拉弹窗不渲染

装了 `twm`（最小 WM，支持 ICCCM 的 `windowfocus`）之后前两条解决；`<select>` 的下拉仍不渲染——这是 Xvfb 限制，`twm` 也救不了。

**绕过 `<select>` 的办法**：用 CDP 改 `select.value` 再派发 `change` 事件。这仍然是真实的事件路径（注入层的监听器会跑），只是绕开了原生弹窗的渲染。

## 真实键鼠操作

```bash
DISPLAY=:97 xdotool mousemove 884 537 click 1     # 点击
DISPLAY=:97 xdotool key --clearmodifiers ctrl+a   # 全选
DISPLAY=:97 xdotool type --delay 80 "90"          # 输入
DISPLAY=:97 xdotool key Return                    # 提交
DISPLAY=:97 import -window root shot.png          # 截图
```

### 坐标换算

窗口不一定占满屏幕，也有偏移。先查：

```bash
DISPLAY=:97 xdotool search --onlyvisible --name ZCode getwindowgeometry %@
# Window 2097155
#   Position: 32,0
#   Geometry: 1536x1000
```

CDP 里 `getBoundingClientRect()` 给的是**视口坐标**，真实点击要加上窗口的 `Position` 偏移。要的是**中心点**（`x + width/2`），不是左上角——用左上角会点到相邻元素。

```js
const r = el.getBoundingClientRect();
const cx = Math.round(r.x + r.width / 2);
const cy = Math.round(r.y + r.height / 2);
```

### 先确认落点对不对

点之前用 CDP 验证：

```js
document.elementFromPoint(cx, cy) === 目标元素
```

返回 `false` 说明坐标算错或布局变了（滚动、内容高度变化都会让坐标失效）。

### 键盘输入前先给焦点

```js
el.focus();  // CDP 里调，确保元素拿到焦点
```

Xvfb + twm 下真实点击**可以**让输入框获得焦点，但为了稳定，先用 CDP `focus()` 再发键盘。

## 桩掉危险端点

**这是这套方法最重要的一条。**

界面测试常常需要"让某个功能真的触发"（比如造一次失败看自动继续有没有动作）。如果那个功能会调模型、写文件、起进程，测试就会真的执行它们。

2026-12-05 的实例：为了测自动继续，往日志里伪造了一条 `turn.failed`。自动继续真的把会话续上了，模型在**真实仓库**里跑了一轮任务。

**做法**：在页面里只劫掉那一个端点，其余全走真实代码路径。

```js
(() => {
  if (window.__stub) return 'already';
  window.__stub = { calls: [] };
  const orig = window.fetch;
  window.fetch = function (url, opts) {
    if (String(url).includes('/ac-continue')) {
      // 记下调用，返回成功，不真起进程
      window.__stub.calls.push(JSON.parse((opts && opts.body) || '{}'));
      return Promise.resolve(new Response(JSON.stringify({ ok: true, started: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return orig.apply(this, arguments);
  };
  return 'installed';
})()
```

这样：注入层的判定逻辑、计数、记录、界面反馈全部真实执行；只有"真起无头模型进程"这一步被替换成空操作。

**桩要装得早**——在触发任何场景之前。装完查一下 `window.__stub` 确认生效。

## 用 CDP 做诊断和断言

`scripts/cdp-drive.mjs` 提供基础命令：

```bash
CDP_PORT=9557 node scripts/cdp-drive.mjs pages           # 列页面
CDP_PORT=9557 node scripts/cdp-drive.mjs shot 01-boot    # 截图
CDP_PORT=9557 node scripts/cdp-drive.mjs eval "document.title"
CDP_PORT=9557 node scripts/cdp-drive.mjs click-text "行为"
```

复杂断言直接写 `eval`：

```bash
# 元素是否可见（width > 0 才算真的渲染出来）
CDP_PORT=9557 node scripts/cdp-drive.mjs eval \
  "JSON.stringify([...document.querySelectorAll('button[role=tab]')].filter(b=>b.getBoundingClientRect().width>0).map(b=>b.textContent.trim()))"
```

### 内容检测用 `textContent`，别用 `innerText`

`innerText` 受 CSS 影响：元素被 `display:none` 或在滚动区外时返回空串。`textContent` 不管可见性，适合"内容是否渲染"的判断。

### 二级 tab 有记忆，别硬断言点击结果

设置弹窗的二级 tab 会记住上次打开的位置。如果上次就停在目标页，那个 tab 按钮可能根本不在当前可见栏里，"点中了没有"这个断言会误报。

**改成断言结果**：点完等一会儿，检查面板内容（如"失败后等多久再继续"这几个字）是否在 `textContent` 里。

## 断言写法

每条断言都带"实际值"，失败时能直接看出差在哪：

```js
assert(rec && rec.failures === 2, '连续失败计数达到上限 2（实际 ' + (rec && rec.failures) + '）');
assert(labels.length === 4, '四组控件都在（实际 ' + labels.join(',') + '）');
```

场景里的诊断信息也打印出来，方便失败后定位：

```js
console.log('  诊断: 点击前可见 tab = ' + tabs.join(','));
```

## 快速测试：把参数调到极限

不要等真实的时间间隔。把配置改成最小值：

```js
{ custom: { startSec: 0, factor: 1 }, maxConsecutive: 2, stuckAfterMin: 5 }
```

- 起步等待 0 秒、倍数 1 → 失败后立刻续，不用等几分钟
- `maxConsecutive: 2` → 两次就到上限，不用跑满 5 次
- `stuckAfterMin: 5` → 无响应判定的最小值

**但要注意扫描周期**：注入层的 watchdog 是 60 秒一轮（`STUCK_POLL_MS`），参数调得再快也要等这一轮。如果场景需要验证"到上限后停止"，手工调 `/ac-state` 直接造计数比等 N 轮快得多——**判定逻辑本身由单测覆盖，界面测试验证的是链路通不通**。

## 常见失败与原因

| 现象 | 原因 | 处理 |
|---|---|---|
| `等待超时: 注入完成` | 注入器参数用了 `--flag=value` | 改空格分隔 |
| `等待超时: 设置弹窗` | 齿轮还没渲染 / 右键事件没派发 | 先 `waitFor` 齿轮出现，再派发 `contextmenu` |
| 点 `<select>` 没反应 | Xvfb 不渲染原生下拉 | CDP 改 `value` + 派发 `change` |
| `xdotool type` 打不进字 | 没有窗口管理器，元素没焦点 | 起 `twm`，先 CDP `focus()` |
| 测试一开始就卡住 | 上一轮实例占着端口 | 按端口 `kill -9` |
| 实例启动后立刻退出 | 凭据解密失败（数据根没拷全）或 X 显示已死 | 整份拷数据根；重启 `Xvfb` |
| 跑到一半截图全部超时（一张都没写出来），最后报 `CDP … 20 秒没有应答`；或者第二实例起来后 90 秒内不出页面 | 虚拟屏卡住了（`xdpyinfo -display :97` 不返回），原因没查实。2026-12-14 实测：带着 twm 跑两轮，一轮卡在开头、一轮卡在最后；不带窗口管理器重跑正常 | 先按下面“清理”停掉实例和 `Xvfb`，再用 `AC_UI_NO_WM=1` 重跑 |
| `Missing X server or $DISPLAY` | `Xvfb` 进程在但 socket 坏了 | 换显示号重起，清 `/tmp/.X11-unix/` |
| 实例退了，`ps` 里还有一批 `serena`、语言服务进程 | zcode-pro 的 MCP 桥接守护进程独立于实例运行，不占上面两个端口 | 按环境变量里的 `HOME` 找出来停掉，见下面“清理” |

## 清理

```bash
# 端口
for port in 9557 47957; do
  ss -lntp | grep ":$port " | grep -oP 'pid=\K[0-9]+' | xargs -r kill -9
done
pkill -x twm
pkill -f "Xvfb :97"

# 测试实例留下的 MCP 桥接守护进程和 MCP 服务进程：不占端口，按环境变量里的 HOME 找
FAKE_HOME=/var/tmp/zcp-ac-ui/home   # 换成你的测试数据根
for d in /proc/[0-9]*; do
  tr '\0' '\n' < "$d/environ" 2>/dev/null | grep -qx "HOME=$FAKE_HOME" && kill "${d#/proc/}"
done

# 数据根（含凭据）
rm -rf /var/tmp/xxx
```

按端口只能清掉主进程和注入器。测试实例第一次用到 MCP 时会带起 zcode-pro 自己的桥接守护进程（`mcp-bridge.mjs --daemon-role`），它独立于实例运行，实例退了，它和它手里的 MCP 服务进程还在（2026-12-06 实测：守护进程加 7 个服务进程，半个多小时后仍在）。这些进程不占 9557 和 47957，按环境变量里的 `HOME` 认：只有测试实例带起来的进程 `HOME` 指向测试数据根，主实例的指向真实主目录。`scripts/test-auto-continue-ui.mjs` 启动前和收尾时都按这个办法停掉它们（`stopTestDataRootProcesses`）。

测试前后各算一次真实 `~/.zcode` 下关键文件的 md5，确认没被写：

```bash
md5sum ~/.zcode/auto-continue.json ~/.zcode/zcodepro.json > /var/tmp/before.md5
# …跑测试…
md5sum -c /var/tmp/before.md5
```

**不要碰正在用的主实例**：它的 CDP 端口是 9333，进程名同样是 `ZCode`。区分靠端口和 `HOME`。

## 写新功能测试的步骤

1. 从 `scripts/test-auto-continue-ui.mjs` 复制骨架
2. 改 `ROOT`、`DISPLAY`、`CDP_PORT`、`HELPER_PORT`（挑没用的）
3. 找出该功能会"真的做事"的端点，在桩里拦掉
4. 用 CDP 打开功能所在页面，断言控件渲染
5. 需要真实键鼠的步骤用 `xdotool`，坐标按上面的方法换算并先验证落点
6. 每个场景的配置改到最快，避免等真实时间
7. 清理写在 `finally` 里（脚本异常也要清）

## 相关文件

- `scripts/cdp-drive.mjs`：CDP 基础驱动
- `scripts/test-auto-continue-ui.mjs`：界面场景测试（本方法的第一份实现）
- `scripts/test-auto-continue-e2e.mjs`：宿主 HTTP 接口测试（不需要虚拟屏，更快）
- `docs/dev-second-instance-test.md`：更早的第二实例测试记录，含"仍会碰到的真实东西"清单
