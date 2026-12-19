# Chrome浏览器通用的Agent操控插件

**让 AI Agent 直接在你的真实 Chrome / Edge 里工作——不是另开一个自动化浏览器，而是接管你此刻正在用的这一个。**

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)
![Chrome](https://img.shields.io/badge/Chrome-supported-34A853?logo=googlechrome&logoColor=white)
![Edge](https://img.shields.io/badge/Edge-supported-0078D7?logo=microsoftedge&logoColor=white)
![Node](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Local only](https://img.shields.io/badge/relay-127.0.0.1%3A9333-blue)
![License MIT](https://img.shields.io/badge/license-MIT-yellow)

> **English summary**: A local-first Chrome/Edge (Chromium) Agent control plugin + DSH Skill. A Manifest V3 extension lives inside your real browser profile (no relaunch, no cloned cookies, no separate automation browser), connects outbound to a zero-dependency loopback relay, and exposes a CLI with full-duplex event streaming, per-tab multi-Agent leases, cross-origin iframe support, a built-in Userscript runtime (standard .user.js + GM_* APIs, native userScripts API or automatic debugger fallback), and built-in user-cooperation guards.

一个 **MV3 扩展 + 本机零依赖 relay + 命令行工具 + DSH Skill** 的组合。一次加载扩展，长期在线：Agent 可以读页面、点按钮、填表、按真实键鼠、执行 JS、截图、导航、跨域 iframe 操作；扩展也会主动把标签页与页面事件推回 Agent；多个 Agent 可以同时操作不同标签页；内置轻量 **Userscript（油猴脚本）运行时**，可直接安装、启停标准 `.user.js`；需要你登录、扫码、过验证码或做不可逆决定时，它会停下来请你操作。

## 为什么不是又一个浏览器自动化工具

市面上大多数 Chrome 操控方案解决的是「让程序驱动一个浏览器」，本项目解决的是「让 Agent 在用户自己的浏览器里干活，同时不打扰用户」。两者目标不同，能力取舍也不同：

| 维度 | Playwright / Puppeteer（含 MCP 封装） | Chrome DevTools MCP 类 | 云端 Browser Agent | 传统 RPA / 录制扩展 | **本插件 + Skill** |
| --- | --- | --- | --- | --- | --- |
| 操作对象 | 独立自动化浏览器或新 profile | 调试用浏览器实例 | 云端隔离浏览器 | 桌面应用/浏览器录制 | **用户当前真实 Chrome/Edge** |
| 登录态、扩展、书签、当前标签 | 需重新登录或导入会话 | 取决于实例 | 需上传凭据或重新登录 | 可复用但流程僵化 | **原样复用，不复制 Cookie、不迁移配置** |
| 是否重启/新开浏览器 | 通常需要 | 通常需要 | 云端新开 | 通常需要 | **不需要；安装扩展即可** |
| 交互模型 | 请求-响应 | 请求-响应 | 任务下发/轮询 | 录制回放 | **命令通道 + 全双工事件流（扩展主动推送）** |
| 多 Agent 并发 | 需外部协调，通常串行 | 无内建 | 云端会话隔离 | 基本没有 | **按标签页并行、同页串行、租约互斥、事件按标签过滤** |
| 跨域 iframe | 需切换 frame 上下文 | 部分支持 | 视产品而定 | 弱 | **`frames` + `--frame <frameId>` 原生原语** |
| 与用户协作 | 不感知用户是否在操作，易抢焦点 | 调试工具，非协作 | 无本机用户概念 | 可设定但通常独占 | **后台打开、用户原有标签写保护、活动检测、8 秒让行、不可逆动作交还用户** |
| 数据与依赖 | 浏览器/驱动/运行库，体积大 | Node/Python 依赖 | 云账号、API Key、数据出本机 | 商业客户端 | **仅 Node ≥ 22，零第三方依赖；回环 relay + 随机令牌，无云、无遥测** |
| 最适合 | CI 测试、爬虫、可重复脚本 | 页面调试 | 托管云任务 | 固定流程 | **个人真实浏览器里的日常任务、需要登录态与人工协作的场景** |

> 表中为基于各方案公开定位的定性比较，具体能力以各自最新文档为准；本项目并不试图替代 Playwright 做 CI 测试。

## 六个真正不同的地方

### 1. 不迁移、不重启、不克隆：直接住在你的真实浏览器里

Chromium 136+ 已限制在默认用户数据目录上开启 `--remote-debugging-port`，所以「CDP 直连日常浏览器」通常要重启、换 profile，甚至复制整份配置——登录态可能失效，扩展与当前标签也要重新恢复。

本插件反过来：**由扩展在浏览器内部执行**。扩展只需要在 Chrome/Edge 加载一次，之后常驻后台、自动重连本机 relay。它使用 `chrome.tabs`、`chrome.scripting`，需要时用 `chrome.debugger` 执行单条命令（任意 JS、真实键鼠、截图）并在命令结束后立即分离，不长期占用调试端口。

### 2. 全双工：不仅 Agent 下命令，浏览器也主动上报

- `page-watch` 在页面注入常驻监听器：`MutationObserver` 捕获 DOM 变化，捕获阶段监听点击、输入、提交、按键；页面刷新后自动重注入。
- `watch` 长连接实时接收 `tab_created / tab_updated / tab_activated / tab_removed` 与 `page_dom / page_click / page_input / page_submit / page_key` 等事件。
- `trusted` 字段区分真实用户操作与脚本合成事件；扩展断线期间事件进入内存队列，重连后补发。

### 3. 多 Agent 并发，有队列也有租约

- 不同标签页完全并行；同一标签页命令自动串行，避免调试器冲突与操作乱序。
- `claim / release / leases`：Agent 可独占租约（TTL、可续期、关闭标签自动释放）；其他 Agent 对该页写操作被拒绝并提示持有者；读操作不受限。
- `watch --tab id1,id2` 按标签过滤事件；relay 为每条请求分配内部 ID 并精确回传。

### 4. 跨域 iframe 不是黑盒

`frames` 列出页面全部框架（frameId、URL、节点数、输入框数），`--frame <frameId>` 让 `text / html / query / click / fill / type / key / scroll / wait` 直接作用于指定 iframe。实测网易 163 邮箱登录框位于 `dl.reg.163.com` 跨域 iframe 中，顶层 0 个 input，用 `--frame` 可正常读取与操作。

### 5. 用户协作是一等公民，不是事后补丁

这是与「最大化自动化」工具最根本的差异。扩展内置：

- **后台打开**：`open` 默认 `active:false`，不抢用户当前视野；显式 `--active` 才前台。
- **用户原有标签写保护**：对不是 Agent 打开的标签，`click / fill / type / key / scroll / nav / reload / back / forward / activate / close / page-watch` 默认被拒绝；确需操作用户当前页面，先说明并确认，再加 `--allow-user-tab`。
- **让行**：内容脚本只上报用户真实输入的时间戳（不读取按键内容）；用户在某标签输入后 8 秒内，该标签写操作被拒绝；用户刚操作浏览器时，不抢焦点、不切前台。Agent 自己经调试器派发的真实输入会被打标，不会误判为用户。
- **该用户做的就交给用户**：登录、扫码、短信/邮箱验证码、滑块、二次验证、授权弹窗、文件选择、支付/发送/提交等不可逆动作，Skill 规则要求停下来用一句话请用户操作，不反复重试、不绕过验证码。

### 6. 零第三方依赖、纯本地、无遥测

- relay 是手写的最小 WebSocket 服务端（Node 内置 `http/crypto`），CLI 使用 Node 内置 `WebSocket/fetch`，**没有 npm/pip 依赖**。
- 只监听 `127.0.0.1:9333`，连接需要 `.runtime/token` 中的本地随机令牌；没有云端账号、没有 API Key、没有遥测上报。
- 令牌由 `install.ps1` 生成并写入被 `.gitignore` 忽略的 `extension/token.js`，**仓库源码不含任何真实令牌或个人路径**。

## 架构

```text
┌──────────────────────┐   cmd {id, action, params}   ┌───────────────────┐   cmd    ┌────────────────────────────┐
│ Agent / DSH Skill /  │ ───────────────────────────▶ │   relay.mjs       │ ───────▶ │ MV3 扩展 background.js     │
│ CLI (edge.mjs)       │ ◀─────────────────────────── │ 127.0.0.1:9333    │ ◀─────── │ 常驻于 Chrome / Edge 内    │
└──────────────────────┘   event {name, data, ts}     └───────────────────┘  event   └─────────────┬──────────────┘
                                                                                                  │ chrome.tabs / scripting / debugger
                                                                                        ┌─────────▼──────────┐
                                                                                        │ 用户真实浏览器标签页 │
                                                                                        └────────────────────┘
```

## 功能一览

| 类别 | 能力 |
| --- | --- |
| 标签页 | `tabs`、`active`、`open`（默认后台）、`nav`、`reload`、`back/forward`、`activate`、`close` |
| 读取 | `text`、`html`、`query`、`eval`（自动 await Promise）、`cdp`（原始 CDP）、`shot`（视口/整页） |
| 操作 | `click`（合成 / `--real` 真实鼠标）、`fill`、`type`、`key`、`scroll`、`wait` |
| 跨域 iframe | `frames`、`--frame <frameId>` |
| 全双工事件 | `page-watch`、`page-unwatch`、`watchers`、`watch`；`tab_*`、`page_*`、`window_*` 事件 |
| 多 Agent | `--agent <id>`、`claim`、`release`、`leases`、按标签订阅过滤 |
| 用户协作 | `agentOpened` / `userBusy` 状态、写保护、让行、`--allow-user-tab`、`--active` |
| 油猴脚本 | `userscripts`、`us-install`、`us-enable` / `us-disable`、`us-remove`、`us-code`；标准 `.user.js` 元数据与 `GM_*` API；原生 `userScripts` API 不可用时自动 debugger 回退 |

## 油猴脚本（Userscript）支持

内置轻量 Userscript 运行时：不用另装 Tampermonkey，Agent 也能安装、启停、移除标准 `.user.js`，并在匹配页面自动注入执行。

### 使用

```powershell
.\edge.cmd us-install .\tests\sample-userscript.user.js   # 文件、URL 或 stdin(-)
.\edge.cmd userscripts                                    # 查看注入模式、已保存/已注册脚本
.\edge.cmd us-disable <id>
.\edge.cmd us-enable <id>
.\edge.cmd us-remove <id>
.\edge.cmd us-code <id>
```

### 支持的元数据

`@name`、`@namespace`、`@version`、`@description`、`@match`、`@include`、`@exclude` / `@exclude-match`、`@run-at`、`@grant`、`@require`（安装时抓取并拼接进脚本）。

### GM_* API

`GM_getValue` / `GM_setValue` / `GM_deleteValue` / `GM_listValues`（按脚本命名空间存于页面 localStorage）、`GM_addStyle`、`GM_xmlhttpRequest`（页面 fetch，受 CORS 限制）、`GM_setClipboard`、`GM_openInTab`、`GM_notification`、`GM_log`、`GM_info`、`unsafeWindow`，并兼容 `GM.info`。

### 两种注入模式

| 模式 | 触发条件 | 行为 |
| --- | --- | --- |
| `userScripts-api` | 浏览器开放 `chrome.userScripts` | 原生注册，按 `@run-at` 精确时机注入，无调试提示条 |
| `debugger-fallback` | 浏览器未开放该 API（本机 Edge 160 实测） | 页面加载完成后经 `chrome.debugger` 在页面上下文执行，无需用户开启「允许用户脚本」开关；脚本带幂等标记防重复注入 |

### 限制

- 不支持 Tampermonkey 专有特权 API：`GM_cookie`、`GM_download`、`GM_webRequest`、`GM_registerMenuCommand`、`@resource`、`@connect` 跨域特权；`GM_xmlhttpRequest` 走页面 fetch。
- 脚本在页面 MAIN world 执行，可读取页面数据，只安装可信脚本；安装来源不明的脚本前请先让用户确认。
- 禁用、启用、移除或更新脚本后，刷新匹配页面生效；`@include` 仅支持 `*://host/path` 通配形式，不支持正则字面量。
- 已实测：`tests/sample-userscript.user.js` 安装后打开本地测试页即注入并执行 `GM_setValue` / `GM_addStyle` / `GM_info`；禁用刷新不注入；启用刷新后 `runs` 递增（GM 存储持久）；移除刷新后不再注入。

## 安装

**环境要求**：Windows 10/11、Chrome 或 Edge（Chromium 内核）、Node.js ≥ 22。无需安装任何 npm 包。

### 1. 启动本机 relay

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会：生成 `.runtime/token` 与 `extension/token.js`（首次运行）；通过 WMI 启动隐藏常驻的 relay；注册当前用户登录自启；输出扩展加载步骤。若缺少令牌，会自动生成并写回扩展。

### 2. 加载扩展（每个浏览器一次）

- **Chrome**：打开 `chrome://extensions` → 打开「开发者模式」→ 点「加载已解压的扩展程序」→ 选择本目录的 `extension` 文件夹。
- **Edge**：打开 `edge://extensions` → 打开「开发人员模式」→ 点「加载解压缩的扩展」→ 选择同一个 `extension` 文件夹。

扩展显示名为 **Chrome浏览器通用的Agent操控插件**。点击工具栏图标可查看 relay 与扩展连接状态。

### 3. 验证

```powershell
.\edge.cmd status
.\edge.cmd ping --json
```

`status` 应显示「扩展: 在线」与版本 1.3.0；`ping --json` 返回扩展名称与标签页数量。

## 快速上手

```powershell
$edge = ".\edge.cmd"

& $edge status
& $edge open "https://example.com/"                  # 默认后台打开，记下返回的 tabId
& $edge tabs
& $edge text --tab 123 --max 1500
& $edge query "a[href]" --tab 123
& $edge click "#submit" --tab 123
& $edge fill "input[name=q]" "关键词" --tab 123
& $edge eval "document.title" --tab 123
& $edge shot "C:\temp\page.png" --tab 123
& $edge frames --tab 123
& $edge text --tab 123 --frame 80
& $edge page-watch "body" --events dom,click,input --tab 123
& $edge watch --events tab,page --tab 123 --timeout 30000 --json
& $edge --agent worker1 claim 123 --timeout 120000
& $edge --agent worker1 release 123
& $edge leases
```

完整命令、事件字段、复杂站点适配与故障排查见 [SKILL.md](SKILL.md)。

## 与用户协作（Skill 约束）

1. 默认只操作自己 `open` 出来的后台工作标签，所有命令显式 `--tab <id>`，不依赖全局活动标签。
2. 用户原有标签写操作默认被拒绝；确需操作用户当前页面，先向用户说明并得到确认，再加 `--allow-user-tab`。
3. 用户正在输入或操作时自动让行；不抢焦点、不切用户正在看的标签。
4. 登录、扫码、短信/邮箱验证码、滑块、二次验证、授权弹窗、文件选择、支付/发送/提交等不可逆动作：停下来请用户操作或确认，然后等待。
5. 同一障碍失败两次就停止汇报：做到哪、卡在哪、需要用户做哪一步、做完后 Agent 继续什么。
6. 不读取、不回显密码框、验证码、无关邮件正文等敏感内容，不覆盖浏览器自动填充的凭据。

## 复杂站点实测记录

| 站点 / 场景 | 结果 |
| --- | --- |
| 哔哩哔哩首页与视频页（1400–3000+ 节点、视频 blob、SVG、自定义元素） | 读取、查询、搜索框填写、滚动懒加载、点击卡片新开标签、`eval` 控制 video 均正常；评论区 `<bili-comments>` 为 open Shadow DOM，可用 `eval` 访问 `shadowRoot` |
| 学习通登录页 `passport2.chaoxing.com` | 标准表单 `input#phone`、`input#pwd` 直接可见；浏览器自动填充的凭据不读取、不覆盖 |
| 智慧树官网与登录中心 | 官网搜索框填写成功；Vue/Element 动态 `el-id-*` 输入框用 `name=username/password` 稳定写入 |
| 网易 163 邮箱 | 顶层 0 个 input，登录框位于跨域 iframe；`frames` 定位后 `--frame` 可读取与操作 |
| 通用限制 | `edge://`、`chrome://`、扩展商店、内置 PDF 阅读器不可注入；closed Shadow DOM 不可访问；后台标签滚动/懒加载可能被浏览器节流，需先 `activate` 自己的标签 |

## 安全模型与已知限制

- relay 仅绑定回环地址，扩展主动外连；令牌只存在本地 `.runtime/token` 与被忽略的 `extension/token.js`。
- `eval`、真实按键/鼠标、截图通过 `chrome.debugger` 执行，会在页面顶部短暂出现调试提示条，命令结束自动分离；标签页已打开 DevTools 时附加会失败。
- 受保护页面（`edge://`、`chrome://`、扩展商店、内置 PDF 阅读器）不能注入脚本。
- closed Shadow DOM 不能访问；open Shadow DOM 可用 `eval` 操作。
- 登录、验证码、扫码、二次验证由用户完成；本项目不尝试绕过反自动化或验证码机制。
- 当前 `install.ps1` 与登录自启面向 Windows；relay、CLI 与扩展本身为跨平台 Node/Chromium 实现，其他系统可手动运行 `node scripts/relay.mjs`。

## 目录结构

```text
Chrome浏览器通用的Agent操控插件/
├─ SKILL.md                  DSH Skill：协作规则、命令参考、全双工、多 Agent、站点适配
├─ README.md
├─ edge.cmd                  CLI 包装入口（命令名保持兼容）
├─ install.ps1               启动常驻 relay、注册登录自启、生成 token.js 与隐藏启动包装
├─ .gitignore                忽略 .runtime/、extension/token.js、生成的 relay-hidden.vbs
├─ extension/
│  ├─ manifest.json          MV3 清单（v1.3.0，含 userScripts 权限）
│  ├─ background.js          service worker：命令执行、事件推送、队列与租约、协作保护、油猴脚本运行时
│  ├─ user-activity.js       仅上报用户真实输入时间戳的内容脚本
│  ├─ popup.html / popup.js  连接状态弹窗
│  └─ token.js               本地生成，不入库
├─ scripts/
│  ├─ relay.mjs              手写 WebSocket 中继（零依赖）
│  ├─ edge.mjs               控制 CLI
│  └─ relay-hidden.vbs       安装时生成，不入库
└─ tests/
   ├─ multi-agent.test.mjs   多 Agent / 租约 / 事件隔离回归测试（本地测试页，不依赖外网）
   ├─ probe-expr.js          复杂页面结构探针
   └─ sample-userscript.user.js  油猴脚本示例与回退注入验证脚本
```

## 测试

```powershell
node .\tests\multi-agent.test.mjs
```

测试通过本目录 `.runtime/token` 连接正在运行的 relay，需要浏览器已加载扩展并在线。当前覆盖 17 项断言：两 Agent 独立标签、不同标签并行、同标签串行、租约互斥、读放行、释放后可写、各自页面事件接收、事件不串台、关闭自动清理租约等，全部通过。

## License

[MIT](LICENSE) © 2026 MakeBlackSheepGreat
