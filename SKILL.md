---
name: browser-agent-control
description: Chrome/Edge（Chromium 内核）浏览器通用的 Agent 操控插件：双通道——MV3 扩展常驻后台，或 Tampermonkey 油猴桥脚本（userscript/bridge.user.js，v1.4.1）——都连本机 relay，Agent 用命令行直接操作现有标签页（读文本/DOM、点击、填写、按键、执行 JS、导航、多标签、事件推送、多 Agent 租约与协作让行；扩展通道另有截图、跨域 iframe、原始 CDP）。当用户说「控制我的浏览器」「操控 Chrome/Edge」「打开网页/点一下/填表/截图/读取页面」时使用。
metadata:
  version: "1.4.1"
  transport: "chrome-extension | tampermonkey-bridge <-> ws://127.0.0.1:9333 <-> CLI"
---

# Chrome浏览器通用的Agent操控插件

> Chrome 与 Edge（Chromium 内核）通用。下文命令以 Edge 为例，在 Chrome 中同样适用：扩展加载入口为 chrome://extensions，其余命令、relay、CLI 完全一致。

## 与用户协作（最高优先级，高于本文件其余所有命令说明）

浏览器是用户的，不是 Agent 的独占资源。扩展在技术上已加保护，Agent 在行为上必须遵守：

1. **默认只操作自己 open 出来的后台工作标签。** `open` 默认后台打开、不抢焦点；记下返回的 tabId，后续所有命令显式 `--tab <id>`，不要依赖全局活动标签。
2. **不碰用户原有标签。** 对用户原有标签的写操作（click/fill/type/key/scroll/nav/reload/back/forward/activate/close/page-watch/page-unwatch）默认被扩展拒绝。若用户明确要求操作他当前页面，先用一句话说明将要做什么并得到用户确认，再加 `--allow-user-tab`。读操作不改变界面，但也不要读取与任务无关的隐私内容。
3. **让行。** 用户刚在某标签输入（8 秒内）时，该标签的写操作被拒绝；用户刚在浏览器操作（2.5 秒内）时不 `activate`、不前台打开。遇到这些提示应等待或直接请用户完成，不要换身份、换标签或加 `--allow-user-tab` 去绕过。
4. **该用户做的，立刻停下来请用户做。** 包括但不限于：登录/注册、扫码、短信或邮箱验证码、滑块/点选/图形验证码、二次验证、支付确认、权限或授权弹窗、文件选择对话框、浏览器原生对话框、受保护页面（`edge://`、扩展商店、内置 PDF 阅读器）、标签页已被 DevTools 占用。用一句话说明“请你……，完成后告诉我”，然后等待；不要反复重试，不要尝试绕过验证码或反自动化机制。
5. **不可逆动作先确认。** 发送邮件/消息/评论/弹幕、提交表单或作业、发布、删除、支付、修改账号设置等，必须先向用户确认；用户同意后才执行。
6. **不要死磕。** 同一障碍失败两次、或需要猜测/绕过用户意图时，停止并汇报：已做到哪、卡在哪、需要用户做哪一步、做完后 Agent 会继续什么。
7. **不读、不回显敏感信息。** 密码框、支付信息、验证码、无关邮件正文、聊天记录不读取、不写入回复；浏览器自动填充的凭据不要覆盖。需要登录态时请用户自己登录。
8. **不抢焦点、不刷屏。** 不要为测试反复开关、激活、滚动用户正在看的标签；测试用后台工作标签，用完 `close` 自己的标签并释放租约。`eval`/`shot`/真实输入会短暂出现调试提示条，避免在用户正在使用的标签上使用。

技术上已实现的保护（v1.1.0）：

- `open` 默认 `active:false`；`--active` 才前台（用户 3 秒内操作过则拒绝）。
- 扩展记录 `agentTabs`（本扩展 open 的标签）；`tabs` 输出 `agentOpened`、`userBusy` 与 `lastUserActivityAgoMs`。
- 内容脚本只上报用户真实输入的时间戳（pointerdown/keydown/wheel/touchstart），不读取按键内容；Agent 自己经调试器派发的真实输入会被打标，不误判为用户。
- 写操作保护顺序：用户原有标签拒绝 → 用户正在操作则让行 → 租约检查 → 执行。被拒绝时按提示等待或请用户操作，不要试图绕过。

本 skill 由三部分组成，全部在本机：

| 组件 | 位置 | 作用 |
| --- | --- | --- |
| 本机 relay | `scripts/relay.mjs` | 监听 `127.0.0.1:9333`，同时接受 `/ext`（扩展）、`/us`（油猴桥）、`/agent`（CLI）三种连接，按 id 转发命令与事件；WMI 独立进程常驻，并已注册 HKCU Run 登录自启 |
| 控制 CLI | `scripts/edge.mjs` / `edge.cmd` | Agent 的唯一入口，零第三方依赖；`--channel auto\|ext\|us` 选通道 |
| 浏览器侧 A：Edge 扩展（MV3） | `extension/` | 在用户日常 Edge 内常驻，执行标签页/页面/Debugger 指令（能力最全） |
| 浏览器侧 B：油猴桥（Tampermonkey） | `userscript/bridge.user.js` → `.runtime/userscript/bridge.user.js` | 不加载扩展时由 Tampermonkey 运行，连回 `/us`，提供与扩展对齐的读写、导航、事件、租约、协作保护（v1.4.1） |

运行数据（token、截图、日志）在 `.runtime/`。relay 只监听回环地址，连接需 `.runtime/token` 中的随机令牌。

## 前置：接入浏览器（两条通道，二选一或同时在线）

relay 已安装并常驻。浏览器侧有两条通道，任一条在线即可工作；同时在线时 `auto` 优先扩展。

### 通道 A：加载扩展（能力最全）

扩展只需在 Edge 里手动加载一次（之后 Edge 重启会自动恢复，无需再操作）：

1. Edge 地址栏打开 `edge://extensions`
2. 打开「开发人员模式」
3. 点「加载解压缩的扩展」，选择 `<插件目录>\extension`
4. 验证：`edge status` 输出「扩展: 在线」

扩展加载后 service worker 自动连接 relay；Edge 关闭期间扩展离线，重新打开 Edge 后自动重连。

### 通道 B：Tampermonkey 油猴桥（不加载扩展也能用）

1. `edge us-bridge` 生成带本机令牌的桥脚本 `.runtime/userscript/bridge.user.js`
2. 用 Edge 打开该文件（`file:///…`）或在 Tampermonkey 管理面板导入，点「安装」
3. 刷新任意普通网页标签（或新开一个），`edge status` 应输出「油猴桥: 在线（N 个标签连接）」

桥脚本 `@match *://*/*`、`@noframes`、`@run-at document-idle`，在 Tampermonkey（Beta 5.6.6242 实测）里运行。模板 `userscript/bridge.user.js` 改动后要重新 `us-bridge` 并在 Tampermonkey 里更新已安装脚本。

## 调用方式

在 PowerShell 中：

```powershell
$edge = "<插件目录>\edge.cmd"
& $edge status
& $edge tabs
& $edge text --max 2000
```

或直接：`node <插件目录>\scripts\edge.mjs <命令>`。

## 命令参考

### 标签页

| 命令 | 说明 |
| --- | --- |
| `status` | relay 状态、扩展是否在线、当前活动标签 |
| `tabs` | 列出全部标签页（`[tabId]`、标题、URL） |
| `active` | 当前活动标签 |
| `open <url> [--active]` | 新建 Agent 工作标签页（默认后台打开、不抢用户焦点；`--active` 才切前台） |
| `nav <url> [--tab ID]` | 导航并等待加载完成 |
| `reload` / `back` / `forward` `[--tab ID]` | 刷新 / 后退 / 前进 |
| `activate <tabId>` | 激活标签页并聚焦窗口 |
| `close <tabId>` | 关闭标签页 |

不指定 `--tab` 时，所有页面命令作用于当前活动标签。多标签操作前先 `tabs` 拿 id。

### 读取页面

| 命令 | 说明 |
| --- | --- |
| `text [selector] [--max N]` | 可见文本；默认截断到 4000 字，`--max 0` 全文 |
| `html [selector] [--max N]` | outerHTML；默认截断到 8000 字 |
| `query <selector> [--index N]` | 列出匹配元素：序号、标签、id、文本、值、链接、位置、是否可见（最多 60 个） |
| `eval <js表达式 \| -> [--tab ID]` | 页面内执行任意 JS（Promise 自动 await，按值返回）；`-` 从 stdin 读 |
| `cdp <Domain.method> [json] [--tab ID]` | 原始 CDP 调用，如 `cdp Page.getLayoutMetrics` |

### 操作页面

| 命令 | 说明 |
| --- | --- |
| `click <selector> [--index N] [--real]` | 默认 `el.click()`；`--real` 经 CDP 在元素中心派发真实鼠标事件（需要 isTrusted 的站点用它） |
| `fill <selector> <text> [--index N]` | 用原生 setter 写值并触发 input/change，兼容 React/Vue 受控输入 |
| `type <text> [--selector sel]` | 真实文本输入（CDP Input.insertText），可先聚焦指定元素 |
| `key <按键> [--selector sel]` | 真实按键：Enter/Tab/Escape/Backspace/Delete/Space/Arrow*/Home/End/PageUp/PageDown/F5 |
| `scroll [--by N] [--selector sel] [--to-y N]` | 滚动页面或把元素滚到视口中央 |
| `wait <selector> [--timeout ms]` | 轮询等待元素出现 |
| `shot [out.png] [--full] [--format png\|jpeg] [--tab ID]` | 截图；默认存 `.runtime/shots/`，输出绝对路径；`--full` 整页长图 |

通用选项：`--tab <tabId>`、`--index <n>`、`--timeout <ms>`、`--json`（输出原始 JSON）。

## 全双工事件流（扩展主动推送）

命令通道是请求-响应；同一条 WebSocket 上扩展还会主动推送浏览器事件，Agent 用长连接订阅即可同时收发。

```powershell
& $edge page-watch "body" --events dom,click,input,submit,keydown   # 给当前页注入常驻监听器（刷新后自动重注入）
& $edge watch --events tab,page --timeout 60000 --json              # 长连接订阅并实时逐行输出
```

| 命令 | 说明 |
| --- | --- |
| `watch [--events tab,page] [--timeout ms] [--json]` | 订阅事件流并实时输出；默认 30 秒，`--timeout 0` 持续监听 |
| `page-watch [selector] [--events dom,click,input,submit,keydown] [--tab ID]` | 在页面注入常驻监听器（MutationObserver + 捕获阶段事件监听），配置存 `chrome.storage.session`，页面刷新/跳转完成后自动重注入 |
| `page-unwatch [--tab ID]` | 移除页面监听器 |
| `watchers` | 列出正在监听的标签页 |

| 事件 | 触发 | 主要字段 |
| --- | --- | --- |
| `tab_created` / `tab_removed` | 新建 / 关闭标签 | tabId, windowId, title, url |
| `tab_activated` | 切换活动标签 | tabId, windowId |
| `tab_updated` | 状态 / 标题 / URL / 固定状态变化 | tabId, title, url, status, changed[] |
| `window_focus` | 窗口焦点切换 | windowId |
| `page_watch_ready` | 监听器注入成功（含刷新后自动重注入） | tabId, selector, url, title |
| `page_dom` | 监听范围内 DOM 变化（每批 MutationObserver 回调即时推送） | added, removed, changed, title, url, textLength |
| `page_click` | 页面点击，`trusted:true` 为真实用户点击 | target, x, y, trusted |
| `page_input` | 输入框值变化（250ms 防抖） | target, value |
| `page_submit` | 表单提交 | target |
| `page_key` | 按键（需在 `--events` 里加 keydown） | key, target, trusted |
| `page_heartbeat` | 每 15 秒 | url, title |

订阅值：`tab`（全部 `tab_*`）、`page`（全部 `page_*`）、`window`、完整事件名或前缀通配如 `tab_up*`。扩展断线期间事件进入内存队列（最多 300 条），WS 重连后补发。

典型用法：后台 job 跑 `edge watch --json` 落盘，同时用 `edge click/fill/key` 操作页面；`trusted` 字段可区分真实用户操作与脚本合成事件。

## 多 Agent 并发协作

多个 Agent 可以各自用独立身份同时操作不同标签页，已实现并验证：

| 机制 | 行为 |
| --- | --- |
| Agent 身份 | 每条命令带 `--agent <id>`（或环境变量 `EDGE_AGENT_ID`，默认 `default`）；relay 把身份透传给扩展 |
| 不同标签页并行 | 扩展按 tabId 分队列，`tab:A` 与 `tab:B` 的命令同时执行，互不阻塞 |
| 同一标签页串行 | 同一 tabId 的命令按到达顺序排队，避免 debugger 附加冲突与操作乱序 |
| 未指定标签页 | 走 global 队列串行（“当前活动标签”是全局概念）；多 Agent 场景必须显式 `--tab` |
| 标签页租约 | `claim <tabId> [--timeout ms]` 独占（默认 60 秒，重复 claim 续期）；其他 Agent 对该页的写操作被拒绝并提示持有者；读操作不受限；`release` 释放；标签关闭自动释放；TTL 到期自动失效 |
| 事件隔离 | `watch --tab id1,id2` 只接收指定标签页的事件（`window_*` 除外）；不同 Agent 各订阅自己的页面互不串台 |
| 请求路由 | relay 为每条请求分配内部 rid 并记录来源 Agent 连接，响应按 id 精确回传 |

写操作范围：`click`、`fill`、`type`、`key`、`scroll`、`nav`、`reload`、`back`、`forward`、`activate`、`close`、`watch_start`、`watch_stop`。读操作（`text`、`html`、`query`、`eval`、`shot`、`cdp`、`tabs` 等）不检查租约。

```powershell
# Agent A（planner）
& $edge --agent planner open "https://example.com/a"     # 记下 tabId，例如 111
& $edge --agent planner claim 111 --timeout 120000
& $edge --agent planner fill "#q" "A 的输入" --tab 111
& $edge --agent planner watch --events tab,page --tab 111 --timeout 0 --json

# Agent B（reviewer）同时运行
& $edge --agent reviewer open "https://example.com/b"    # tabId 222
& $edge --agent reviewer claim 222 --timeout 120000
& $edge --agent reviewer click "#submit" --tab 222
& $edge --agent reviewer watch --events tab,page --tab 222 --timeout 0 --json

& $edge leases                                            # 查看全部租约
& $edge --agent planner release 111
```

注意：`--agent`、`--tab` 是全局选项，位置不限；`watch --tab` 支持逗号分隔的多个 id。租约与队列状态保存在扩展 service worker 内存中，SW 重启或扩展重载后会清空；未指定 `--agent` 时所有调用共享 `default` 身份，同身份之间不受租约限制。

回归测试：`node <插件目录>\tests\multi-agent.test.mjs`（覆盖并行、同页串行、租约互斥/读放行/释放、事件按标签隔离、关闭自动清理）。

## 油猴脚本（Userscript）支持

本 skill 内置轻量 Userscript 运行时（v1.3.0）：Agent 可安装、查看、启停、移除标准 `.user.js`，扩展会在匹配页面自动注入。无需用户另装 Tampermonkey。

| 命令 | 说明 |
| --- | --- |
| `userscripts` | 查看 userScripts API 状态、当前注入模式、已保存/已注册脚本 |
| `us-install <file.user.js \| URL \| ->` | 安装脚本：解析元数据、抓取 `@require`、保存并注册 |
| `us-enable <id>` / `us-disable <id>` | 启用 / 禁用；刷新匹配页面后生效 |
| `us-remove <id>` | 移除脚本 |
| `us-code <id>` | 输出已安装脚本源码 |

- 元数据：`@name`、`@namespace`、`@version`、`@description`、`@match`、`@include`、`@exclude` / `@exclude-match`、`@run-at`、`@grant`、`@require`。`@include` 仅支持 `*://host/path` 通配形式，不支持正则字面量。
- GM API：`GM_getValue` / `GM_setValue` / `GM_deleteValue` / `GM_listValues`（localStorage 按脚本命名空间隔离）、`GM_addStyle`、`GM_xmlhttpRequest`（页面 fetch，受 CORS 限制）、`GM_setClipboard`、`GM_openInTab`、`GM_notification`、`GM_log`、`GM_info`、`unsafeWindow`、`GM.info`。
- 注入模式：优先原生 `chrome.userScripts.register`（`userScripts-api`）；浏览器未开放该 API 时自动回退为页面加载完成后经 `chrome.debugger` 在页面上下文执行（`debugger-fallback`），无需用户开启「允许用户脚本」开关。脚本带幂等标记，重复触发不会重复执行。
- 限制：不支持 `GM_cookie`、`GM_download`、`GM_webRequest`、`GM_registerMenuCommand`、`@resource`、`@connect` 跨域特权；脚本在页面 MAIN world 运行，可读取页面数据。
- 协作与安全：安装或启用脚本会改变用户浏览器行为；安装来源不明或用户未明确要求的脚本前，先说明用途并征得确认。不要在用户正在答题、支付或编辑重要内容的页面安装或注入脚本。示例：`tests/sample-userscript.user.js`（匹配 `http://127.0.0.1/*`，仅用于本地测试）。

## 油猴桥（Tampermonkey 通道，v1.4.1）

上一节是**扩展内置**的 Userscript 运行时（要扩展在线）；本节是**外部 Tampermonkey** 承载的桥接脚本，与扩展互不依赖。用户禁用了扩展、只留着 Tampermonkey 时走这条通道。

| 命令 / 选项 | 说明 |
| --- | --- |
| `us-bridge` | 把 `userscript/bridge.user.js` 模板填入本机令牌与版本，写到 `.runtime/userscript/bridge.user.js`，并打印安装提示 |
| `--channel auto`（默认） | 带 `--tab us-…` 且该标签在线 → 油猴桥；否则扩展在线走扩展；扩展离线而油猴桥在线 → 走油猴桥 |
| `--channel us` / `EDGE_CHANNEL=us` | 强制油猴桥 |
| `--channel ext` / `EDGE_CHANNEL=ext` | 强制扩展（离线直接报错） |

- `edge status` 同时列出扩展与油猴桥（连接数、版本、当前通道）。油猴标签 id 形如 `us-86b6a857da8a`，是字符串，直接用于 `--tab`、`claim`、`release`、`watch --tab` 等位置。
- `tabs` 只列出在线的油猴标签并带 `(油猴)` 标记；`windowId`/`index` 为占位 0，`active` 表示最近聚焦的油猴标签，`agentOpened`/`userBusy` 语义与扩展通道一致。
- `.runtime/us-opened.json` 与 `.runtime/us-handles.json` 让 relay 重启后仍记得哪些标签是 Agent `open` 的（写权限自动恢复）、哪些标签有 `GM_openInTab` 句柄可被 `close`。
- 1.4.1 起桥脚本 `@run-at document-start`：页面一开始解析就连 relay，依赖 DOM 的动作自动等 `DOMContentLoaded`。`open` 等待 30 秒，超时后标签仍会在 3 分钟内被自动认领为 Agent 工作标签——遇到 open 超时先 `edge tabs` 看它是否已上线，不要立刻重复打开。

### 与扩展通道的差异（Agent 必须知道）

| 能力 | 油猴桥 | 说明 |
| --- | --- | --- |
| `text` `html` `query` `click` `fill` `type` `key` `scroll` `wait` `eval` `nav` `reload` `back` `forward` `open` `tabs` `active` `ping` `frames`（同源） `page-watch` `page-unwatch` `watchers` `watch` `claim` `release` `leases` | ✅ 与扩展同名同参 | `type` 带 `--selector` 先全选再输入（替换）；不带则在当前光标处插入 |
| `close` | ⚠️ 仅限自己 `open` 且发起标签仍在线的标签 | 经 `GM_openInTab` 句柄关闭；其它标签报错，请用户手动关，不要反复试 |
| `activate` | ⚠️ 仅 `window.focus()` | 可能被浏览器忽略，不要指望它把标签切到前台 |
| `shot` / `cdp` | ❌ 明确报错 | 需要截图或原始 CDP 时告诉用户「这一步需要启用扩展通道」；其余任务用 `eval` / DOM 原语完成 |
| 跨域 iframe | ❌ | `frames` 会列出但标 `accessible:false`；同源 iframe 正常 |
| 键鼠真实性 | 合成事件 `isTrusted=false` | `--real`、`key`、`type` 都不是受信任输入；对 `isTrusted` 有校验的站点可能不响应，改用 `eval` 或请用户操作 |
| 扩展内置 Userscript 运行时（`userscripts` / `us-install` …） | ❌ | 只有扩展通道提供 |
| 事件 | `tab_created` `tab_updated` `tab_activated` `page_*` | 无 `window_*`；`tab_removed` 由 relay 合成，窗口归属字段为空 |

- 协作规则完全相同：用户原有标签写保护、8 秒让行（桥只上报 `isTrusted` 的真实输入）、租约互斥、`--allow-user-tab` 需用户确认。被拒绝时按提示等待或请用户操作。
- 油猴桥拿不到 `chrome.debugger`，`eval` 没有真实用户手势（如 `video.play()` 可能被自动播放策略拦截），也没有顶部调试提示条。
- 实测（Edge 160 + Tampermonkey Beta 5.6.6242，扩展禁用）：读写、`type` 追加、`key`、`scroll`、`wait`、`nav/back/forward/reload`（tabId 不变）、`page-watch` + `watch` 五类页面事件、多 Agent 租约互斥与释放、写保护、`close` 句柄关闭、`shot`/`cdp` 报错，全部符合上表。

## 复杂站点适配（实测记录）

实测对象：哔哩哔哩首页与视频页、超星学习通（chaoxing.com 宣传页 + passport2 登录页）、智慧树（官网 + 登录中心）、网易 163 邮箱首页。结论如下：

| 场景 | 实测结果 | 正确用法 |
| --- | --- | --- |
| 大型 SPA 首页（B 站 1400+ 节点 / 视频页 3000+ 节点、智慧树 2800+ 节点、学习通宣传页 3700+ 节点） | `text/query/eval/click/fill/shot` 均正常；`scroll` 可触发懒加载（B 站首页滚动后视频卡片 30 个、图片 40 张） | 页面加载后等 3–6 秒再读取；懒加载内容先 `scroll` 再 `query` |
| Vue/Element 受控表单（智慧树登录中心） | `fill "input[name=username]" ...`、`fill "input[name=password]" ...` 写入成功并被框架接受（id 是动态的 `el-id-*`，不要用 id 选择器） | 用稳定的 `name`、`placeholder` 或语义选择器 |
| 传统登录表单（学习通 passport2） | 无 iframe，`input#phone`、`input#pwd` 直接可见；浏览器会自动填充账号密码 | 不要读取或覆盖真实密码；测试用占位值且不要点登录 |
| 跨域 iframe 登录框（163 邮箱） | 顶层 `input` 数为 0，登录框在 `dl.reg.163.com` 的跨域 iframe 内，`query/fill` 默认找不到 | 先 `frames` 找 frameId（实测 frameId=80），再 `text/query/click/fill/type/key/scroll/wait --frame 80`；已支持 |
| 自定义元素 + Shadow DOM（B 站评论区 `<bili-comments>`） | 是 open shadow root（`.shadowRoot` 可访问），但 `query/click/fill` 不穿透；评论区懒加载，未滚动到位时 shadow 内只有 spinner | 用 `eval` 访问 `host.shadowRoot.querySelector(...)`；先 `scroll` 到评论区并等待加载；closed shadow root 无解 |
| Canvas / 视频 / 弹幕（B 站视频页） | `video` 为 blob 流、有 canvas 与大量 SVG；`eval` 可控制/读取 video 元素（静音、暂停、currentTime） | 播放器控制用 `eval`；不要指望 `query` 枚举 canvas 内弹幕 |
| 点击后新开标签（B 站视频卡片 `target=_blank`） | `click` 成功，但新页面在新标签页，原标签不变 | 点击后 `tabs` 找新 tabId，后续命令显式 `--tab` |
| 后台标签页懒加载/滚动 | 后台标签的定时器被浏览器节流，滚动与懒加载可能延迟或不生效（实测视频页在后台时 `scroll` 返回 0） | 需要交互/截图的页面先 `activate <tabId>`，或所有命令显式 `--tab` 并等待 |
| 视口与截图 | 默认窗口 1440×960、系统缩放 150% 时 CSS 视口约 979×900，部分站点横向溢出，视口截图会截断右侧 | 需要完整内容用 `shot --full`，或先调大窗口 |
| 登录态相关界面（学习通课程/作业、智慧树课程、163 邮箱收件箱） | 未登录时只能测到登录页；163 登录后页面标题显示未读邮件数，但本 skill 未读取邮件正文 | 涉及真实账号时只做只读检查；不要点发送、提交、发表、删除等按钮 |

通用原则：复杂站点优先“先读后动”——`tabs` → `text/query` →（必要时 `frames` / `eval`）→ 单个可逆动作 → `text/eval/shot` 复核。多标签一律显式 `--tab`，不要依赖全局活动标签。

## 典型工作流

1. `edge status` 确认至少一条通道在线（扩展或油猴桥）；都离线时按「前置」引导用户加载扩展或安装油猴桥。`--channel` 不填即自动选择。
2. `edge tabs` 找到自己的目标标签；需要新页面用 `edge open <url>`（默认后台打开，记下返回的 tabId），后续命令一律 `--tab <id>`；不要操作用户原有标签。
3. 读取：`edge text --max 1500` 快速了解页面；结构复杂时 `edge query "css选择器"` 找可操作元素；必要时 `edge eval "..."` 取结构化数据。
4. 操作：`edge click "#submit"` / `edge fill "input[name=q]" "关键词"` / `edge key Enter`。
5. 验证：操作后重新 `edge text` / `edge eval` / `edge shot` 确认结果，不要假定成功。
6. 需要页面 JS 变量或复杂返回值时用 `eval`，它返回 JSON 可序列化值；`eval` 与 `--real`/`key`/`type`/`shot`/`cdp` 走 `chrome.debugger`，页面顶部会短暂出现调试提示条，命令结束自动分离。

## 规则与限制

- 这是用户自己的日常浏览器：不要关闭用户正在使用的标签页，不要导航离开用户正在阅读的页面，除非任务明确要求。需要新页面用 `open`。
- `edge://`、`chrome://`、扩展商店、内置 PDF 阅读器等受保护页面无法注入脚本，`text/click/eval` 会报错；此时改用 `open` 到普通网页，或请用户手动操作该页。
- 不要用本 skill 读取或回传与任务无关的隐私数据（密码、支付信息、无关聊天记录）。
- 若某标签页已打开 DevTools，`chrome.debugger` 附加会失败；换用不需要调试器的命令（`text/query/click/fill`）或让用户关闭该页 DevTools。
- 页面有跨域 iframe 时，`query/click` 只作用于顶层文档；跨域 iframe 可用 `cdp` 或 `eval` 通过 `frames` 处理，必要时提示用户。
- 文件上传不能用 `fill`，用 `cdp DOM.setFileInputFiles`。
- 油猴通道没有 `shot` / `cdp`、不能读跨域 iframe、`key`/`type`/`--real` 是合成事件；遇到这些需求先判断是否需要扩展通道，需要就如实告诉用户，不要假装截图成功。
- 油猴标签 id 是 `us-…` 字符串，原样传给 `--tab` / `claim` / `release` / `watch --tab`；`close` 只对油猴桥自己 `open` 的标签有效，失败时请用户手动关闭。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `本地 relay 未运行` | 运行 `powershell -ExecutionPolicy Bypass -File <插件目录>\install.ps1` |
| `扩展未连接 Relay` | 确认浏览器已打开；`edge://extensions` 中 「Chrome浏览器通用的Agent操控插件」已启用；点扩展图标看弹窗状态；在扩展页点「重新加载」 |
| 命令超时 | 页面可能卡在弹窗/加载；`edge tabs` 看状态，`edge shot` 截图排查 |
| `chrome.debugger 附加失败` | 该标签页开着 DevTools 或属于受保护页面；用非 debugger 命令或换标签页 |
| 想查看 relay 日志 | `.runtime/relay.log`；健康检查 `http://127.0.0.1:9333/health` |
| `油猴桥未连接` / status 显示油猴桥离线 | 确认 Tampermonkey 已启用并装有桥脚本；`edge us-bridge` 重新生成后打开 `.runtime/userscript/bridge.user.js` 更新；刷新任意普通网页标签；`edge status` 应显示「油猴桥: 在线（N 个标签连接）」 |
| `找不到油猴标签页 [us-…]` | 该标签已关闭、正在跳转或连接断开；`edge tabs` 看在线列表，用 `edge open` 重开一个并记下新 id |
| `油猴通道不支持截图/CDP` | 油猴 API 的固有限制；改用 `eval` / DOM 原语，或请用户启用扩展后加 `--channel ext` |
| `油猴通道无法关闭标签页` | 该标签不是油猴桥 `GM_openInTab` 打开的（或发起标签已关闭/刷新），请用户手动关闭 |

## 文件清单

- `SKILL.md` 本说明
- `extension/manifest.json`、`extension/background.js`、`extension/popup.html`、`extension/popup.js`：Edge 扩展
- `scripts/relay.mjs`：本机中继（手写 WebSocket 服务端，零依赖；`/ext` 扩展、`/us` 油猴桥、`/agent` CLI 三角色）
- `userscript/bridge.user.js`：油猴桥脚本模板（令牌/版本为占位符，不含真实令牌）
- `.runtime/userscript/bridge.user.js`：`edge us-bridge` 生成的带令牌桥脚本（勿外传）
- `.runtime/us-opened.json`、`.runtime/us-handles.json`：油猴通道的 Agent 打开记录与 `GM_openInTab` 句柄映射（自动维护）
- `scripts/relay-hidden.vbs`：隐藏窗口启动 relay
- `scripts/edge.mjs`：控制 CLI
- `edge.cmd`：cmd/PowerShell 包装入口
- `install.ps1`：启动 relay + 注册登录自启 + 输出扩展加载步骤
- `.runtime/token`：relay 与扩展共用的本地随机令牌（勿外传）
- `.runtime/shots/`：默认截图目录
