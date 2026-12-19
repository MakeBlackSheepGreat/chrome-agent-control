# Chrome浏览器通用的Agent操控插件

**让 AI Agent 直接在你的真实 Chrome / Edge 里工作——不是另开一个自动化浏览器，而是接管你此刻正在用的这一个。**

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)
![Chrome](https://img.shields.io/badge/Chrome-supported-34A853?logo=googlechrome&logoColor=white)
![Edge](https://img.shields.io/badge/Edge-supported-0078D7?logo=microsoftedge&logoColor=white)
![Tampermonkey](https://img.shields.io/badge/Tampermonkey-bridge-00A960?logo=tampermonkey&logoColor=white)
![Node](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Local only](https://img.shields.io/badge/relay-127.0.0.1%3A9333-blue)
![License MIT](https://img.shields.io/badge/license-MIT-yellow)

> **English summary**: A local-first Chrome/Edge (Chromium) Agent control toolkit + DSH Skill. One zero-dependency loopback relay (`127.0.0.1:9333`) serves **two browser-side channels** through the same CLI: **(A)** a Manifest V3 extension living inside your real browser profile — the most capable channel, with screenshot, raw CDP, cross-origin iframes and a built-in Userscript runtime; **(B)** a standalone **Tampermonkey bridge** (`userscript/bridge.user.js`, current v1.4.1) that needs no extension at all. Both provide page read/write primitives, navigation, full-duplex event streaming, per-tab multi-Agent leases and user-cooperation guards. Nothing leaves the machine; the relay is protected by a local random token.

一个 **浏览器侧双通道 + 本机零依赖 relay + 命令行工具 + DSH Skill** 的组合：

- **通道 A · 浏览器插件（MV3 扩展）**：加载一次长期在线，能力最全——读页面、点按钮、填表、真实键鼠、执行 JS、截图、导航、跨域 iframe、内置 Userscript 运行时。
- **通道 B · 油猴脚本（Tampermonkey 油猴桥）**：不加载扩展，只装一个 Tampermonkey 脚本，同样能读写页面、导航、收事件、多 Agent 租约与协作让行。

两条通道可以单独使用，也可以同时在线（`auto` 优先扩展）。需要你登录、扫码、过验证码或做不可逆决定时，Agent 会停下来请你操作。

## 目录

- [为什么不是又一个浏览器自动化工具](#为什么不是又一个浏览器自动化工具)
- [六个真正不同的地方](#六个真正不同的地方)
- [架构](#架构)
- [功能一览](#功能一览)
- [安装（relay + 浏览器插件 / 油猴脚本）](#安装relay--浏览器插件--油猴脚本)
- [快速上手](#快速上手)
- [两条浏览器通道](#两条浏览器通道)
  - [通道 A：MV3 扩展（浏览器插件）](#通道-amv3-扩展浏览器插件)
  - [通道 B：Tampermonkey 油猴桥（油猴脚本）](#通道-btampermonkey-油猴桥油猴脚本)
- [与用户协作（Skill 约束）](#与用户协作skill-约束)
- [复杂站点实测记录](#复杂站点实测记录)
- [安全模型与已知限制](#安全模型与已知限制)
- [目录结构](#目录结构)
- [测试](#测试)
- [License](#license)

## 为什么不是又一个浏览器自动化工具

市面上大多数 Chrome 操控方案解决的是「让程序驱动一个浏览器」，本项目解决的是「让 Agent 在用户自己的浏览器里干活，同时不打扰用户」。两者目标不同，能力取舍也不同：

| 维度 | Playwright / Puppeteer（含 MCP 封装） | Chrome DevTools MCP 类 | 云端 Browser Agent | 传统 RPA / 录制扩展 | **本插件 + Skill** |
| --- | --- | --- | --- | --- | --- |
| 操作对象 | 独立自动化浏览器或新 profile | 调试用浏览器实例 | 云端隔离浏览器 | 桌面应用/浏览器录制 | **用户当前真实 Chrome/Edge** |
| 登录态、扩展、书签、当前标签 | 需重新登录或导入会话 | 取决于实例 | 需上传凭据或重新登录 | 可复用但流程僵化 | **原样复用，不复制 Cookie、不迁移配置** |
| 是否重启/新开浏览器 | 通常需要 | 通常需要 | 云端新开 | 通常需要 | **不需要；加载扩展或装一个油猴脚本即可** |
| 交互模型 | 请求-响应 | 请求-响应 | 任务下发/轮询 | 录制回放 | **命令通道 + 全双工事件流（浏览器侧主动推送）** |
| 多 Agent 并发 | 需外部协调，通常串行 | 无内建 | 云端会话隔离 | 基本没有 | **按标签页并行、同页串行、租约互斥、事件按标签过滤** |
| 跨域 iframe | 需切换 frame 上下文 | 部分支持 | 视产品而定 | 弱 | **扩展通道 `frames` + `--frame <frameId>` 原生原语** |
| 与用户协作 | 不感知用户是否在操作，易抢焦点 | 调试工具，非协作 | 无本机用户概念 | 可设定但通常独占 | **后台打开、用户原有标签写保护、活动检测、8 秒让行、不可逆动作交还用户** |
| 数据与依赖 | 浏览器/驱动/运行库，体积大 | Node/Python 依赖 | 云账号、API Key、数据出本机 | 商业客户端 | **仅 Node ≥ 22，零第三方依赖；回环 relay + 随机令牌，无云、无遥测** |
| 最适合 | CI 测试、爬虫、可重复脚本 | 页面调试 | 托管云任务 | 固定流程 | **个人真实浏览器里的日常任务、需要登录态与人工协作的场景** |

> 表中为基于各方案公开定位的定性比较，具体能力以各自最新文档为准；本项目并不试图替代 Playwright 做 CI 测试。

## 六个真正不同的地方

### 1. 不迁移、不重启、不克隆：直接住在你的真实浏览器里

Chromium 136+ 已限制在默认用户数据目录上开启 `--remote-debugging-port`，所以「CDP 直连日常浏览器」通常要重启、换 profile，甚至复制整份配置——登录态可能失效，扩展与当前标签也要重新恢复。

本插件反过来，由浏览器内部执行：**通道 A** 的 MV3 扩展在 Chrome/Edge 加载一次后常驻后台、自动重连本机 relay，使用 `chrome.tabs`、`chrome.scripting`，需要时用 `chrome.debugger` 执行单条命令并在结束后立即分离；**通道 B** 的油猴桥由你已经装好的 Tampermonkey 承载，连扩展都不用加载。

### 2. 全双工：不仅 Agent 下命令，浏览器也主动上报

- `page-watch` 在页面注入常驻监听器：`MutationObserver` 捕获 DOM 变化，捕获阶段监听点击、输入、提交、按键；页面刷新后自动重注入。
- `watch` 长连接实时接收 `tab_created / tab_updated / tab_activated / tab_removed` 与 `page_dom / page_click / page_input / page_submit / page_key` 等事件。
- `trusted` 字段区分真实用户操作与脚本合成事件；扩展通道断线期间事件进入内存队列，重连后补发。

### 3. 多 Agent 并发，有队列也有租约

- 不同标签页完全并行；同一标签页命令自动串行，避免调试器冲突与操作乱序。
- `claim / release / leases`：Agent 可独占租约（TTL、可续期、关闭标签自动释放）；其他 Agent 对该页写操作被拒绝并提示持有者；读操作不受限。
- `watch --tab id1,id2` 按标签过滤事件；relay 为每条请求分配内部 ID 并精确回传。

### 4. 跨域 iframe 不是黑盒

`frames` 列出页面全部框架（frameId、URL、节点数、输入框数），`--frame <frameId>` 让 `text / html / query / click / fill / type / key / scroll / wait` 直接作用于指定 iframe。实测网易 163 邮箱登录框位于 `dl.reg.163.com` 跨域 iframe 中，顶层 0 个 input，用 `--frame` 可正常读取与操作（**此能力仅扩展通道提供**；油猴桥只能读同源 iframe）。

### 5. 用户协作是一等公民，不是事后补丁

这是与「最大化自动化」工具最根本的差异。两条通道都内置：

- **后台打开**：`open` 默认 `active:false`，不抢用户当前视野；显式 `--active` 才前台。
- **用户原有标签写保护**：对不是 Agent 打开的标签，`click / fill / type / key / scroll / nav / reload / back / forward / activate / close / page-watch / page-unwatch` 默认被拒绝；确需操作用户当前页面，先说明并确认，再加 `--allow-user-tab`。
- **让行**：浏览器侧只上报用户真实输入（`isTrusted`）的时间戳，不读取按键内容；用户在某标签输入后 8 秒内，该标签写操作被拒绝。扩展通道还会在用户刚操作浏览器时不抢焦点、不切前台；Agent 经调试器派发的真实输入会被打标，不会误判为用户。
- **该用户做的就交给用户**：登录、扫码、短信/邮箱验证码、滑块、二次验证、授权弹窗、文件选择、支付/发送/提交等不可逆动作，Skill 规则要求停下来用一句话请用户操作，不反复重试、不绕过验证码。

### 6. 零第三方依赖、纯本地、无遥测

- relay 是手写的最小 WebSocket 服务端（Node 内置 `http/crypto`），CLI 使用 Node 内置 `WebSocket/fetch`，**没有 npm/pip 依赖**。
- 只监听 `127.0.0.1:9333`，连接需要 `.runtime/token` 中的本地随机令牌；没有云端账号、没有 API Key、没有遥测上报。
- 令牌由 `install.ps1` 生成并写入被 `.gitignore` 忽略的 `extension/token.js`；油猴桥的带令牌副本只生成在本机 `.runtime/userscript/`。**仓库源码不含任何真实令牌或个人路径**。

## 架构

```text
                         cmd {id, action, params}  /  event {name, data, ts}
┌──────────────────────┐          ws /agent             ┌──────────────────────────────┐
│ Agent / DSH Skill /  │ ─────────────────────────────▶ │          relay.mjs           │
│ CLI (edge.mjs)       │ ◀───────────────────────────── │       127.0.0.1:9333         │
└──────────────────────┘                                │   标签目录 · 串行队列 · 租约   │
                                                        │   协作保护 · 事件订阅与过滤    │
                                                        └───────┬──────────────┬───────┘
                                                     ws /ext     │              │   ws /us
                                        ┌───────────────────────▼───┐   ┌──────▼─────────────────────────┐
                                        │ 通道 A：MV3 扩展            │   │ 通道 B：Tampermonkey 油猴桥     │
                                        │ extension/background.js    │   │ userscript/bridge.user.js      │
                                        │ 常驻 Chrome / Edge 内       │   │ 运行在普通网页标签的 Tampermonkey │
                                        │ tabs/scripting/debugger    │   │ GM_openInTab · unsafeWindow     │
                                        └─────────────┬─────────────┘   └──────────────┬────────────────┘
                                                      │ chrome.tabs / debugger        │ DOM / WebSocket
                                        ┌─────────────▼───────────────────────────────▼────────────────┐
                                        │                  用户真实浏览器标签页                          │
                                        └──────────────────────────────────────────────────────────────┘
```

两条通道在 relay 里是对等的浏览器侧角色：`/ext` 与 `/us`。Agent 只需和 `/agent` 说话，由 relay 按通道规则路由；同一套租约、事件订阅与协作保护对两条通道同时生效。

## 功能一览

| 类别 | 能力 | 通道 A 扩展 | 通道 B 油猴桥 |
| --- | --- | --- | --- |
| 标签页 | `tabs`、`active`、`open`（默认后台）、`nav`、`reload`、`back/forward`、`activate`、`close` | ✅ | ✅（`close`/`activate` 有条件，见对照表） |
| 读取 | `text`、`html`、`query`、`eval`（自动 await Promise） | ✅ | ✅ |
| 读取（扩展专有） | `shot`（视口/整页截图）、`cdp`（原始 CDP） | ✅ | ❌ 明确报错 |
| 操作 | `click`（合成 / `--real` 真实鼠标）、`fill`、`type`、`key`、`scroll`、`wait` | ✅ 真实输入 | ✅ 合成事件 |
| iframe | `frames`、`--frame <frameId>` | ✅ 含跨域 | ⚠️ 仅同源 |
| 全双工事件 | `page-watch`、`page-unwatch`、`watchers`、`watch`；`tab_*`、`page_*`、`window_*` 事件 | ✅ | ✅（无 `window_*`） |
| 多 Agent | `--agent <id>`、`claim`、`release`、`leases`、按标签订阅过滤 | ✅ | ✅ |
| 用户协作 | `agentOpened` / `userBusy` 状态、写保护、让行、`--allow-user-tab`、`--active` | ✅ | ✅ |
| 扩展内置 Userscript 运行时 | `userscripts`、`us-install`、`us-enable/disable`、`us-remove`、`us-code`；标准 `.user.js` 与 `GM_*` API | ✅ | ❌（由扩展提供） |
| 油猴桥管理 | `us-bridge` 生成带令牌脚本、`--channel auto\|ext\|us` 选通道 | — | ✅ |

## 安装（relay + 浏览器插件 / 油猴脚本）

**环境要求**：Windows 10/11、Chrome 或 Edge（Chromium 内核）、Node.js ≥ 22。无需安装任何 npm 包。

安装分三步：先启动两条通道共用的本机 relay，再按喜好选择浏览器侧接入方式（**A 浏览器插件** 或 **B 油猴脚本**，可同时装），最后验证。

### 1. 启动本机 relay（两条通道共用）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会：生成 `.runtime/token` 与 `extension/token.js`（首次运行）；通过 WMI 启动隐藏常驻的 relay；注册当前用户登录自启；输出扩展加载步骤。若缺少令牌，会自动生成并写回扩展。relay 与浏览器侧都由本机主动外连，无需任何入站端口放行。

### 2. 接入浏览器（二选一，也可同时装）

#### 方式 A：浏览器插件（加载 MV3 扩展，能力最全）

- **Chrome**：打开 `chrome://extensions` → 打开「开发者模式」→ 点「加载已解压的扩展程序」→ 选择本目录的 `extension` 文件夹。
- **Edge**：打开 `edge://extensions` → 打开「开发人员模式」→ 点「加载解压缩的扩展」→ 选择同一个 `extension` 文件夹。

扩展显示名为 **Chrome浏览器通用的Agent操控插件**。点击工具栏图标可查看 relay 与扩展连接状态。

#### 方式 B：油猴脚本（Tampermonkey 油猴桥，不加载扩展）

前提：浏览器已安装 Tampermonkey（本机实测 Tampermonkey Beta 5.6.6242）。

```powershell
.\edge.cmd us-bridge      # 把模板填入本机令牌与版本，生成 .runtime/userscript/bridge.user.js
```

1. 用 Edge / Chrome 打开生成的脚本：地址栏输入 `file:///…/.runtime/userscript/bridge.user.js`，或把该文件拖进浏览器窗口（也可以让本地 HTTP 提供该文件）。
2. Tampermonkey 会弹出安装页，点「安装」。之后**任意普通网页标签**都会自动连回 `ws://127.0.0.1:9333/us?token=…`。
3. 安装前已打开的标签刷新一次才会加载桥；新开的标签自动生效。

说明：

- 生成的脚本内含本机 relay 令牌，等同于 `.runtime/token`，不要外传、不要提交到仓库（`.runtime/` 已在 `.gitignore`）；仓库里的 `userscript/bridge.user.js` 只是含占位符的模板。
- 元数据：`@match *://*/*`、`@run-at document-start`、`@noframes`、`@grant GM_openInTab / GM_xmlhttpRequest / GM_info / unsafeWindow`。`edge://`、`chrome://`、扩展商店、内置 PDF 阅读器等特权页面无法注入。
- 1.4.1 起桥在 `document-start` 就连接 relay（不再等页面 `load`），大站点和后台标签也能立刻上线；需要 DOM 的动作会自动等到 `DOMContentLoaded` 再执行。
- relay 重启后桥会自动重连（800ms 起、上限 5s 退避），标签 id 不变。
- 更新桥脚本：重新 `us-bridge`，再打开脚本地址在 Tampermonkey 中更新；已打开的旧标签需刷新才换用新脚本。

### 3. 验证

```powershell
.\edge.cmd status
.\edge.cmd ping --json
.\edge.cmd tabs
```

`status` 会同时列出扩展与油猴桥：方式 A 应显示「扩展: 在线」，方式 B 应显示「油猴桥: 在线（N 个标签连接）」；当前版本 1.4.1。`ping --json` 返回名称与标签页数量。两条通道同时在线时 `auto` 优先扩展，可用 `--channel us` / `--channel ext` 显式指定。

## 快速上手

```powershell
$edge = ".\edge.cmd"

& $edge status
& $edge open "https://example.com/"                  # 默认后台打开，记下返回的 tabId（扩展为数字，油猴桥为 us-…）
& $edge tabs
& $edge text --tab <tabId> --max 1500
& $edge query "a[href]" --tab <tabId>
& $edge click "#submit" --tab <tabId>
& $edge fill "input[name=q]" "关键词" --tab <tabId>
& $edge eval "document.title" --tab <tabId>
& $edge shot "C:\temp\page.png" --tab <tabId>      # 仅扩展通道
& $edge frames --tab <tabId>
& $edge text --tab <tabId> --frame 80               # 仅扩展通道可跨域
& $edge page-watch "body" --events dom,click,input --tab <tabId>
& $edge watch --events tab,page --tab <tabId> --timeout 30000 --json
& $edge --agent worker1 claim <tabId> --timeout 120000
& $edge --agent worker1 release <tabId>
& $edge leases

# 只用油猴桥时：所有命令原样可用，tabId 直接用 us-… 字符串
& $edge text --tab us-86b6a857da8a --channel us
```

完整命令、事件字段、复杂站点适配与故障排查见 [SKILL.md](SKILL.md)。

## 两条浏览器通道

两条通道共用同一套 CLI、同一个 relay 令牌、同一套租约与协作保护；差别在浏览器侧由谁执行。**能力最全的是通道 A；完全不加载扩展时用通道 B。**

### 通道 A：MV3 扩展（浏览器插件）

`extension/` 是一个 Manifest V3 扩展，service worker 常驻后台并主动外连 `/ext`。它通过 `chrome.tabs` / `chrome.scripting` 操作页面，需要时用 `chrome.debugger` 执行单条命令后立即分离。

- **独有能力**：`shot` 视口/整页截图、`cdp` 原始调试命令、跨域 iframe 访问、真实可信键鼠（`--real`、`key`、`type` 经 CDP `Input.*` 派发，`isTrusted=true`）、`activate` 真正切换并聚焦标签、`close` 任意标签、`window_*` 事件、断线事件补发。
- **代价**：`eval` / `--real` / `key` / `type` / `shot` / `cdp` 走 `chrome.debugger`，页面顶部会短暂出现调试提示条，命令结束自动分离；标签页已打开 DevTools 时附加会失败。
- **内置 Userscript 运行时**也由扩展提供（见下），扩展离线时这些命令会提示需要扩展。

#### 扩展内置 Userscript 运行时（仅通道 A）

> 注意区分：这里是**扩展自己实现**的轻量 `.user.js` 运行时，与 Tampermonkey 无关，也不等同于下一节的「油猴桥」。

不用另装 Tampermonkey，Agent 也能安装、启停、移除标准 `.user.js`，并在匹配页面自动注入执行。

```powershell
.\edge.cmd us-install .\tests\sample-userscript.user.js   # 文件、URL 或 stdin(-)
.\edge.cmd userscripts                                    # 查看注入模式、已保存/已注册脚本
.\edge.cmd us-disable <id>
.\edge.cmd us-enable <id>
.\edge.cmd us-remove <id>
.\edge.cmd us-code <id>
```

**支持的元数据**：`@name`、`@namespace`、`@version`、`@description`、`@match`、`@include`、`@exclude` / `@exclude-match`、`@run-at`、`@grant`、`@require`（安装时抓取并拼接进脚本）。

**GM_* API**：`GM_getValue` / `GM_setValue` / `GM_deleteValue` / `GM_listValues`（按脚本命名空间存于页面 localStorage）、`GM_addStyle`、`GM_xmlhttpRequest`（页面 fetch，受 CORS 限制）、`GM_setClipboard`、`GM_openInTab`、`GM_notification`、`GM_log`、`GM_info`、`unsafeWindow`，并兼容 `GM.info`。

**两种注入模式**：

| 模式 | 触发条件 | 行为 |
| --- | --- | --- |
| `userScripts-api` | 浏览器开放 `chrome.userScripts` | 原生注册，按 `@run-at` 精确时机注入，无调试提示条 |
| `debugger-fallback` | 浏览器未开放该 API（本机 Edge 160 实测） | 页面加载完成后经 `chrome.debugger` 在页面上下文执行，无需用户开启「允许用户脚本」开关；脚本带幂等标记防重复注入 |

**限制**：

- 不支持 Tampermonkey 专有特权 API：`GM_cookie`、`GM_download`、`GM_webRequest`、`GM_registerMenuCommand`、`@resource`、`@connect` 跨域特权；`GM_xmlhttpRequest` 走页面 fetch。
- 脚本在页面 MAIN world 执行，可读取页面数据，只安装可信脚本；安装来源不明的脚本前请先让用户确认。
- 禁用、启用、移除或更新脚本后，刷新匹配页面生效；`@include` 仅支持 `*://host/path` 通配形式，不支持正则字面量。
- 已实测：`tests/sample-userscript.user.js` 安装后打开本地测试页即注入并执行 `GM_setValue` / `GM_addStyle` / `GM_info`；禁用刷新不注入；启用刷新后 `runs` 递增（GM 存储持久）；移除刷新后不再注入。

### 通道 B：Tampermonkey 油猴桥（油猴脚本）

`userscript/bridge.user.js` 是一个标准用户脚本，装在 **Tampermonkey** 里运行。它在每个匹配的普通网页标签里连回 relay 的 `/us`，把 relay 转发的命令翻译成 DOM 操作，并把页面事件、标签状态、用户活动回报给 relay。**不加载本扩展也能使用全部基础操控能力。**

#### 工作原理

- 每个标签一个 WebSocket：`ws://127.0.0.1:9333/us?token=<本机令牌>&tab=us-<随机 12 位十六进制>`。tabId 存在标签的 `sessionStorage`，同标签刷新、跳转、前进后退都保持不变，标签关闭即消失。
- relay 维护油猴侧的标签目录、写保护、租约、同标签串行队列、事件订阅过滤；桥只负责在页面里执行。
- `.runtime/us-opened.json` 记录哪些标签是 Agent `open` 的；`.runtime/us-handles.json` 记录 `GM_openInTab` 句柄，供 `close` 真正关闭标签。relay 重启后两份记录都会恢复。

#### 通道选择

| 方式 | 行为 |
| --- | --- |
| `--channel auto`（默认） | 命令带 `--tab us-…` 且该标签在线 → 油猴桥；否则扩展在线走扩展；扩展离线而油猴桥在线 → 走油猴桥 |
| `--channel us` / 环境变量 `EDGE_CHANNEL=us` | 强制油猴桥 |
| `--channel ext` / `EDGE_CHANNEL=ext` | 强制扩展（扩展离线直接报错） |

`edge status` 同时显示扩展与油猴桥的连接数、版本和当前通道。`tabs` 只列出当前在线的油猴标签并带 `(油猴)` 标记；`windowId` / `index` 为占位 0，`active` 表示最近聚焦的油猴标签，`agentOpened` / `userBusy` 语义与扩展通道一致。

#### 能力对照

| 能力 | 扩展通道 | 油猴桥通道 | 说明 |
| --- | --- | --- | --- |
| `tabs` / `active` / `ping` / `status` | ✅ | ✅ | 油猴侧由 relay 维护标签目录 |
| `open`（默认后台） | ✅ `chrome.tabs.create` | ✅ `GM_openInTab` | 油猴侧由发起 `open` 的在线标签打开新标签；大站点后台加载慢，relay 等待 30 秒，超时后标签仍会在 3 分钟内被自动认领为 Agent 工作标签 |
| `nav` / `reload` / `back` / `forward` | ✅ | ✅ | 油猴侧用 `location.assign` / `reload` / `history`，等待新页面 `complete` 后返回，tabId 不变 |
| `close` | ✅ 任意标签 | ⚠️ 有条件 | 只能关闭**由本桥 `GM_openInTab` 打开、且发起标签仍在线**的标签（经句柄 `handle.close()`）；其它标签浏览器拒绝脚本关闭，返回明确错误，请用户手动关 |
| `text` / `html` / `query` / `wait` | ✅ | ✅ | 选择器语义一致；DOM 未就绪时自动等待 `DOMContentLoaded` |
| `click` | ✅ 合成 / `--real` 真实鼠标 | ✅ 合成 / `--real` 合成鼠标序列 | 油猴通道 `--real` 仍是 `isTrusted=false` 的 `mousedown/mouseup/click` 序列 |
| `fill` | ✅ | ✅ | 原生 value setter + `input`/`change` 事件，兼容 React/Vue 受控输入；支持 checkbox / radio / contenteditable |
| `type` | ✅ CDP `Input.insertText` | ✅ `execCommand('insertText')` + 受控值回退 | 带 `--selector` 时先全选再输入（替换）；不带时在当前光标处插入 |
| `key` | ✅ CDP 真实按键 | ✅ 合成 `keydown/keyup` | 油猴侧 `isTrusted=false`；Enter 提交表单、空格勾选复选框、方向键/PageUp/PageDown/Home/End 滚动为模拟实现 |
| `scroll` | ✅ | ✅ | `--by`、`--to-y`、`--selector` 均可用 |
| `eval` | ✅ 页面 MAIN world，`userGesture` | ✅ `unsafeWindow.eval` | 自动 await Promise、按值返回；不等价于真实用户手势（如 `video.play()` 可能受自动播放策略限制） |
| `frames` / `--frame` | ✅ 含跨域 iframe | ⚠️ 仅同源 iframe | 跨域 iframe 会列出但标记 `accessible:false`，访问其内部会报错 |
| `page-watch` / `page-unwatch` / `watchers` / `watch` | ✅ | ✅ | 事件名与字段一致：`page_dom` `page_click` `page_input` `page_submit` `page_key` `page_watch_ready` `page_heartbeat`；`tab_created/tab_updated/tab_activated` 由 relay 按桥上报合成；油猴侧无 `window_*` 事件，`tab_removed` 的窗口归属信息为空 |
| 多 Agent：`--agent` / `claim` / `release` / `leases` / `watch --tab` | ✅ | ✅ | 同一套 relay 租约、串行队列与事件过滤，`us-…` 字符串 id 直接可用 |
| 用户协作：写保护 / 8 秒让行 / `--allow-user-tab` / `agentOpened` / `userBusy` | ✅ | ✅ | 桥只上报 `isTrusted` 的真实输入时间戳 |
| `activate` | ✅ 切标签并聚焦窗口 | ⚠️ 仅 `window.focus()` | 浏览器可能忽略，不保证切到前台；不要依赖它抢焦点 |
| `shot` 截图 | ✅ | ❌ | 油猴 API 无截屏能力，明确报错并提示改用扩展通道 |
| `cdp` 原始调试命令 | ✅ | ❌ | 油猴拿不到 `chrome.debugger`，明确报错；用 `eval` / DOM 原语替代 |
| 扩展内置 Userscript 运行时（`userscripts` / `us-install` 等） | ✅ | ❌ | 由扩展提供；扩展离线时这些命令会提示需要扩展 |

#### 已知限制

- 页面自身的 CSP 若把 `connect-src` 限制得很死，可能拦住页面上下文里的 `ws://127.0.0.1:9333`（详见实测记录）；此时该标签无法连入，属于浏览器安全策略，不是桥的 bug。
- 后台标签的加载速度由浏览器调度决定；桥在 `document-start` 连接，所以只要脚本开始执行就能上线。
- 油猴通道没有截图与原始 CDP，不能读跨域 iframe，键鼠是合成事件，`eval` 无用户手势。遇到必须依赖这些能力的任务，如实告诉用户「这一步需要启用扩展通道」。
- 带令牌的桥脚本等同于本机令牌，只放在 `.runtime/userscript/`，不要分享或提交。

## 与用户协作（Skill 约束）

1. 默认只操作自己 `open` 出来的后台工作标签，所有命令显式 `--tab <id>`，不依赖全局活动标签。
2. 用户原有标签写操作默认被拒绝；确需操作用户当前页面，先向用户说明并得到确认，再加 `--allow-user-tab`。
3. 用户正在输入或操作时自动让行；不抢焦点、不切用户正在看的标签。
4. 登录、扫码、短信/邮箱验证码、滑块、二次验证、授权弹窗、文件选择、支付/发送/提交等不可逆动作：停下来请用户操作或确认，然后等待。
5. 同一障碍失败两次就停止汇报：做到哪、卡在哪、需要用户做哪一步、做完后 Agent 继续什么。
6. 不读取、不回显密码框、验证码、无关邮件正文等敏感内容，不覆盖浏览器自动填充的凭据。

技术上（两条通道都实现）：`open` 默认后台；记录 `agentOpened`；只上报真实输入时间戳并在 8 秒内让行；写操作按「用户原有标签拒绝 → 用户正在操作则让行 → 租约检查 → 执行」的顺序校验；`--allow-user-tab` 需用户确认后才可加。扩展通道另有 `userBusy` / `lastUserActivityAgoMs` 与前台打开前的用户活动检查。

## 复杂站点实测记录

### 通道 A：扩展通道（v1.2–v1.3 实测）

| 站点 / 场景 | 结果 |
| --- | --- |
| 哔哩哔哩首页与视频页（1400–3000+ 节点、视频 blob、SVG、自定义元素） | 读取、查询、搜索框填写、滚动懒加载、点击卡片新开标签、`eval` 控制 video 均正常；评论区 `<bili-comments>` 为 open Shadow DOM，可用 `eval` 访问 `shadowRoot` |
| 学习通登录页 `passport2.chaoxing.com` | 标准表单 `input#phone`、`input#pwd` 直接可见；浏览器自动填充的凭据不读取、不覆盖 |
| 智慧树官网与登录中心 | 官网搜索框填写成功；Vue/Element 动态 `el-id-*` 输入框用 `name=username/password` 稳定写入 |
| 网易 163 邮箱 | 顶层 0 个 input，登录框位于跨域 iframe；`frames` 定位后 `--frame` 可读取与操作 |
| 通用限制 | `edge://`、`chrome://`、扩展商店、内置 PDF 阅读器不可注入；closed Shadow DOM 不可访问；后台标签滚动/懒加载可能被浏览器节流，需先 `activate` 自己的标签 |

### 通道 B：油猴桥通道（真实站点实测，自研扩展已禁用）

**先看结论：1.4.0 的桥脚本在真实站点上暴露了一个关键问题，1.4.1 已修复。**

- 1.4.0 使用 `@run-at document-idle`，Tampermonkey 要等页面 `load` 才注入；B 站、163 邮箱这类资源多、又在后台打开的标签，`load` 长时间不触发，桥迟迟不上线，`open` 只能超时。
- 1.4.1 改为 `@run-at document-start`：页面一开始解析就连接 relay，需要 DOM 的动作自动等 `DOMContentLoaded`；`open` 等待 30 秒，超时后标签仍保留 3 分钟认领窗口，稍后上线会自动记为 `agentOpened`。

以下是本轮在 Edge 160 + Tampermonkey Beta 5.6.6242、自研扩展禁用条件下对真实站点的观察（只做只读与滚动，不提交表单、不读取用户邮件或考试内容）：

| 站点 | 观察与结果 | 说明 |
| --- | --- | --- |
| 学习通 / 超星首页 `www.chaoxing.com` | ✅ 已连入并可操作：`text` 读到 1304 字正文；`eval` 读回 3822 个节点、40 张图、8 个 `input`、16 个 `script`、`readyState=complete`；`frames` 仅顶层；`query "input"` 列出 8 个（均为隐藏域）；`scroll --by 500` 生效（`scrollY=500`） | 旧版 1.4.0 打开后约 1 分钟才连入，`open` 已超时，标签未被记为 `agentOpened`（写入需 `--allow-user-tab`）；1.4.1 的 `document-start` + 延迟认领正是为此。该标签随后断开（浏览器休眠或关闭），不影响已记录结果 |
| 智慧树 `www.zhihuishu.com` | ✅ 官网首页与 SPA 搜索页：首页 `text` 读到 1666 字；`eval` 读回 2888 节点、101 个链接、59 张图、5 个 `input`、35 个 `script`；`query "input"` 找到可见搜索框 `#searchValue1`（placeholder「请搜索课程/老师/学校」）；`fill "#searchValue1" "人工智能引论"` 写入并读回成功；`scroll --by 400` 生效；`page-watch` + `watch` 收到 `page_input`；`key Enter` 触发 Vue 搜索，标签经 hash 路由跳到 `#/courseSearch?keyword=…`，tabId 保持，新页面重连后 `text` 读到「共278条 智慧树 相关的结果」与课程卡片（2343 节点） | 官网标签是 Agent 打开的公开页面，因 relay 重启丢失 pending 未被记为 `agentOpened`，写入用 `--allow-user-tab`；不加则被写保护拒绝（已实测）。用户已登录的课程页/作业考试页全程只保持在线，未读取其内容 |
| 哔哩哔哩 `www.bilibili.com` | ✅ 首页（旧版 1.4.0 下 `open` 后约 1.5–2 分钟才连入，并被 3 分钟延迟认领窗口记为 `agentOpened:true`）：`eval` 读回 2622 节点、220 链接、47 图、2 个 `video`、1 个 `canvas`、32 个 `script`、48 个 `.bili-video-card`、10 个 `.feed-card`、41 个视频链接、正文 1577 字；`text` 读到 1799 字符；`query "input"` 列出 5 个，可见的是搜索框 `input.nav-search-input`；`fill ".nav-search-input" "Python教程"` 写入并读回成功，`type " 入门"` 追加为 `Python教程 入门`；`scroll --by 1500` 生效（`scrollY=1500`）；`page-watch` + `watch` 收到 `page_dom`（轮播/推荐持续变化）、`page_input`、`page_key`、`page_heartbeat`，`data.tabId` 为 `us-cf81bba72130` | 写操作因 `agentOpened:true` 直接放行，无需 `--allow-user-tab`。真实限制：合成的 `key Enter`（`isTrusted:false`）被页面 `keydown` 收到，但没有触发 B 站搜索跳转（URL 不变、无新标签）；后台标签的 `page_input` 250ms 防抖受定时器节流影响，实测延迟约数秒才推送 |
| 网易 163 邮箱 `mail.163.com` | ⚠️ 标签栏确认标签已打开并加载到登录后的收件箱标题（3 封未读），但旧版 1.4.0 在 10 分钟以上始终未连入 relay，无法执行任何命令；该页响应头带 `Content-Security-Policy`，`connect-src` 只列网易域名、不含 `127.0.0.1`，页面上下文的 `ws://127.0.0.1:9333` 很可能被 CSP 拦截 | 全程未读取任何邮件内容。这是浏览器安全策略层面的限制：需更新到 1.4.1 后复测，若确认被 CSP 拦截则 163 邮箱这类页面只能走扩展通道 |

> 诚实说明：以上实测全部发生在 Tampermonkey 里安装的 **1.4.0** 桥脚本上（脚本更新需要用户在 Tampermonkey 安装页点一次「更新」）。1.4.0 在超星/学习通、智慧树官网、B 站上都要等 1–2 分钟才连入——这正是 1.4.1 改为 `document-start` 的原因；1.4.1 的修复与延迟认领逻辑（B 站标签 `agentOpened:true` 已实证生效）尚待更新脚本后复测。163 邮箱在 1.4.0 下始终未连入，原因可能是 CSP，也需 1.4.1 复测确认。上表只记录已经发生的观察，不把待复测写成已通过。

本地测试页（Node 本地 HTTP 服务）在 1.4.0 上已完整验证（1.4.1 只改了注入时机、DOM 就绪等待与 open 认领窗口，更新后需回归一次）：`fill` → `click` → `eval` 读回、`type` 在光标处追加、`key Enter` 触发 `keydown`（`isTrusted:false`）、`scroll --by/--to-y/--selector`、`wait`、`nav/back/forward/reload`（tabId 保持，bfcache 保留表单值）、`page-watch` + `watch` 收到 `page_dom/page_click/page_input/page_key/page_submit`、多 Agent 租约互斥与释放、写保护与 relay 重启后写权限恢复、经句柄 `close` 标签、`shot`/`cdp` 明确报错。


### 通用原则

复杂站点优先「先读后动」：`tabs` → `text/query` →（必要时 `frames` / `eval`）→ 单个可逆动作 → `text/eval` 复核。多标签一律显式 `--tab`，不要依赖全局活动标签；只在自己的工作标签上做写操作。

## 安全模型与已知限制

- relay 仅绑定回环地址，扩展与油猴桥都主动外连；令牌只存在本地 `.runtime/token`、被忽略的 `extension/token.js` 与 `edge us-bridge` 生成的 `.runtime/userscript/bridge.user.js`。仓库里的 `userscript/bridge.user.js` 只是含占位符的模板。
- 扩展通道：`eval`、真实按键/鼠标、截图通过 `chrome.debugger` 执行，会在页面顶部短暂出现调试提示条，命令结束自动分离；标签页已打开 DevTools 时附加会失败。
- 油猴桥通道：运行在 Tampermonkey 沙箱里、经 `unsafeWindow` 触达页面，权限上限即 Tampermonkey 本身；没有截图与原始 CDP，跨域 iframe 不可读，键鼠是合成事件（`isTrusted=false`），`eval` 无真实用户手势；`close` 只能关闭由桥 `GM_openInTab` 打开的标签；`activate` 仅 `window.focus()`。
- 受保护页面（`edge://`、`chrome://`、扩展商店、内置 PDF 阅读器）两条通道都不能注入脚本。
- closed Shadow DOM 不能访问；open Shadow DOM 可用 `eval` 操作。
- 登录、验证码、扫码、二次验证由用户完成；本项目不尝试绕过反自动化或验证码机制。
- 当前 `install.ps1` 与登录自启面向 Windows；relay、CLI 与扩展本身为跨平台 Node/Chromium 实现，其他系统可手动运行 `node scripts/relay.mjs`。

## 目录结构

```text
Chrome浏览器通用的Agent操控插件/
├─ SKILL.md                  DSH Skill：协作规则、命令参考、双通道对照、全双工、多 Agent、站点适配
├─ README.md
├─ edge.cmd                  CLI 包装入口（命令名保持兼容）
├─ install.ps1               启动常驻 relay、注册登录自启、生成 token.js 与隐藏启动包装
├─ .gitignore                忽略 .runtime/、extension/token.js、生成的 relay-hidden.vbs
├─ extension/                通道 A：浏览器插件（MV3）
│  ├─ manifest.json          MV3 清单（v1.4.1，含 userScripts 权限）
│  ├─ background.js          service worker：命令执行、事件推送、队列与租约、协作保护、内置 Userscript 运行时
│  ├─ user-activity.js       仅上报用户真实输入时间戳的内容脚本
│  ├─ popup.html / popup.js  连接状态弹窗
│  └─ token.js               本地生成，不入库
├─ userscript/               通道 B：油猴脚本（Tampermonkey）
│  └─ bridge.user.js         油猴桥脚本模板：令牌/版本为占位符，由 edge us-bridge 生成运行副本
├─ scripts/
│  ├─ relay.mjs              手写 WebSocket 中继（零依赖）：/agent CLI、/ext 扩展、/us 油猴桥三角色
│  ├─ edge.mjs               控制 CLI（--channel auto|ext|us；us-bridge 生成桥脚本）
│  └─ relay-hidden.vbs       安装时生成，不入库
└─ tests/
   ├─ multi-agent.test.mjs   多 Agent / 租约 / 事件隔离回归测试（扩展通道，本地测试页，不依赖外网）
   ├─ probe-expr.js          复杂页面结构探针
   └─ sample-userscript.user.js  扩展内置 Userscript 运行时的示例与回退注入验证脚本
```

运行期数据都在 `.runtime/`（不入库）：`token`、`relay.log`、`shots/`、`us-opened.json`、`us-handles.json`、`userscript/bridge.user.js`（带令牌）。

## 测试

### 扩展通道回归（自动）

```powershell
node .\tests\multi-agent.test.mjs
```

测试通过本目录 `.runtime/token` 连接正在运行的 relay，需要浏览器已加载扩展并在线。当前覆盖 17 项断言：两 Agent 独立标签、不同标签并行、同标签串行、租约互斥、读放行、释放后可写、各自页面事件接收、事件不串台、关闭自动清理租约等，全部通过。

### 油猴桥通道（手工冒烟）

油猴桥需要真实的 Tampermonkey 环境，不包含在离线自动测试里。先 `edge us-bridge` 安装桥脚本并确认 `edge status` 显示油猴桥在线、`edge tabs` 里有 `(油猴)` 标签；`$T` 为 `edge open` 返回的 `us-…`：

| 步骤 | 命令 | 期望 |
| --- | --- | --- |
| 打开工作标签 | `edge open http://127.0.0.1:9335/test?agent=1` | 返回 `us-…`，`tabs` 中该标签 `agentOpened:true` |
| 填写并点击 | `edge fill "#box" "hello" --tab $T`；`edge click "#go" --tab $T`；`edge eval "document.getElementById('out').textContent" --tab $T` | 读回 `hello` |
| 追加与按键 | `edge eval "var b=document.getElementById('box');b.focus();b.setSelectionRange(b.value.length,b.value.length)" --tab $T`；`edge type " 追加" --tab $T` | 值变为 `hello 追加` |
| 导航 | `edge nav http://127.0.0.1:9335/test?agent=2 --tab $T`；`edge back --tab $T`；`edge reload --tab $T` | 每次返回同一 `us-…`，URL 正确 |
| 事件流 | `edge page-watch body --events dom,click,input,keydown,submit --tab $T`；另一终端 `edge watch --events tab,page --tab $T --json`；再触发 fill/click/key | 收到 `page_input` `page_click` `page_dom` `page_key`，`data.tabId` 为 `us-…` |
| 协作保护 | `edge fill "#box" x --tab <非 agentOpened 的 us-…>` | 被拒并提示 `--allow-user-tab` |
| 多 Agent 租约 | `edge claim $T --agent A`；`edge fill "#box" x --tab $T --agent B` | B 被拒；`edge release $T --agent A` 后 B 可写 |
| 关闭 | `edge close $T` | 由 `GM_openInTab` 打开的标签真正关闭 |

以上八组已在 Edge 160 + Tampermonkey Beta 5.6.6242、扩展禁用的条件下全部通过。

## License

[MIT](LICENSE) © 2026 MakeBlackSheepGreat
