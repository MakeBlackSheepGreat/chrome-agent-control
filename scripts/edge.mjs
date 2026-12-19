#!/usr/bin/env node
// Edge Control CLI —— 通过本机 relay 向 Edge 扩展发送控制指令。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RUNTIME = path.join(ROOT, '.runtime');
const TOKEN_FILE = path.join(RUNTIME, 'token');
const SHOT_DIR = path.join(RUNTIME, 'shots');
const RELAY = process.env.EDGE_CONTROL_RELAY || 'ws://127.0.0.1:9333';
const HTTP_BASE = RELAY.replace(/^ws/, 'http');
// tabId 双通道：扩展通道是数字，油猴桥通道是字符串（如 us-86b6a857da8a），这里只把纯数字转成 Number。
function normTabId(v) { if (v === undefined || v === null || v === '') return undefined; const s = String(v).trim(); return /^\d+$/.test(s) ? Number(s) : s; }

const HELP = [
    'Chrome浏览器通用的Agent操控插件 —— 持久化控制当前正在运行的 Chrome / Edge（扩展 + 本机 relay）',
    '',
    '用法: edge <命令> [参数] [选项]',
    '',
    '与用户协作（最高优先级）：',
    '  - 默认只操作自己 open 出来的后台工作标签，所有命令显式带 --tab <id>，不依赖全局活动标签。',
    '  - 用户原有的标签页：写操作默认被拒绝；确需操作用户当前页面时，先向用户说明并得到确认，再加 --allow-user-tab。',
    '  - 用户正在某标签上输入（8 秒内）时自动让行；不抢焦点、不切用户正在看的标签、不在用户页面上滚动或注入调试器。',
    '  - 登录、扫码、短信/邮箱验证码、滑块、二次验证、授权弹窗、文件选择、支付/发送/提交等不可逆动作：停下来请用户操作或确认，不要死磕。',
    '',
    '标签页:',
    '  status                          relay 状态、扩展连接、当前活动标签',
    '  tabs                            列出所有标签页（含 tabId）',
    '  active                          当前活动标签',
    '  open <url> [--active]           新建 Agent 工作标签页（默认后台打开、不抢用户焦点；--active 才切前台）',
    '  nav <url> [--tab ID]            导航并等待加载完成',
    '  reload [--tab ID]               刷新',
    '  back | forward [--tab ID]       后退 / 前进',
    '  activate <tabId>                激活标签页并聚焦其窗口',
    '  close <tabId>                   关闭标签页',
    '',
    '页面读取:',
    '  text [selector] [--max N]       可见文本（默认最多 4000 字，--max 0 不限）',
    '  html [selector] [--max N]       outerHTML（默认最多 8000 字）',
    '  query <selector> [--index N]    列出匹配元素：标签、文本、值、链接、位置、可见性',
    '  eval <js表达式 | -> [--tab ID]  在页面执行任意 JS（走 chrome.debugger，- 表示从 stdin 读）',
    '  cdp <Domain.method> [json] [--tab ID]  原始 CDP 调用（走 chrome.debugger）',
    '  frames [--tab ID]               列出页面内所有框架（frameId、URL、是否顶层、节点/输入框/文本量）',
    '                                  跨域 iframe：text/html/query/click/fill/type/key/scroll/wait 加 --frame <frameId> 即可操作',
    '',
    '页面操作:',
    '  click <selector> [--index N] [--real]   点击元素；--real 用 CDP 派发真实鼠标事件',
    '  fill <selector> <text> [--index N]      聚焦并写入值（原生 setter + input/change 事件）',
    '  type <text> [--selector sel]            向焦点/指定元素输入文本（真实插入）',
    '  key <Enter|Tab|Escape|Backspace|Delete|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F5> [--selector sel]',
    '  scroll [--by N] [--selector sel] [--to-y N]',
    '  wait <selector> [--timeout ms]          等待元素出现',
    '  shot [out.png] [--full] [--format png|jpeg] [--tab ID]  截图（默认存到 .runtime/shots/）',
    '',
    '全双工事件流（扩展主动推送 -> Agent 长连接）：',
    '  watch [--events tab,page] [--timeout ms] [--json]      订阅事件流并实时打印（默认 30 秒，--timeout 0 不限）',
    '  page-watch [selector] [--events dom,click,input,submit,keydown] [--tab ID]  在页面注入常驻监听器',
    '  page-unwatch [--tab ID]                                移除页面监听器',
    '  watchers                                               列出正在监听的标签页',
    '',
    '  事件名：tab_created / tab_removed / tab_activated / tab_updated / window_focus（浏览器级）',
    '          page_watch_ready / page_dom / page_click / page_input / page_submit / page_key / page_heartbeat（页面级）',
    '  订阅值：tab=全部 tab_*，page=全部 page_*，window=window_*，也可写完整事件名或前缀*',
    '',
    '多 Agent 协作:',
    '  --agent <id>（或环境变量 EDGE_AGENT_ID，默认 default）标识调用方，写操作自动携带身份',
    '  claim <tabId> [--timeout ms]    以当前 Agent 身份独占租用标签页（默认 60 秒；重复调用即续期）',
    '  release <tabId>                 释放自己持有的租约',
    '  leases                          查看所有活跃租约（持有者、剩余时间）',
    '  watch --tab id1,id2             只接收指定标签页的事件（多 Agent 各自订阅自己的页面）',
    '  不同标签页的命令并行执行；同一标签页的命令自动串行排队；租约冲突时写操作会被拒绝并说明持有者',
    '',
    '油猴脚本（Userscript）:',
    '  userscripts                     查看 userScripts API 状态、已注册与已保存脚本列表',
    '  us-install <file.user.js | URL | ->   安装油猴脚本（自动解析元数据、@require 抓取、注册注入）',
    '  us-enable <id> / us-disable <id>      启用 / 禁用脚本',
    '  us-remove <id>                  移除脚本',
    '  us-code <id>                    输出已安装脚本源码',
    '',
    '双通道（扩展 / 油猴桥）:',
    '  --channel auto|ext|us（或环境变量 EDGE_CHANNEL，默认 auto）：auto 优先扩展，扩展离线时自动走油猴桥；',
    '  us 强制油猴通道；ext 强制扩展通道。状态见 edge status。',
    '',
    '通用选项: --tab <tabId>  --index <n>  --timeout <ms>  --json  --events <列表>  --agent <id>  --channel <auto|ext|us>',
    '环境变量: EDGE_CONTROL_RELAY 覆盖默认 ws://127.0.0.1:9333',
].join('\n');

const rawArgs = process.argv.slice(2);
const opts = { json: false, full: false, real: false, inactive: false, tab: undefined, index: 0, timeout: undefined, max: undefined, selector: undefined, by: undefined, toY: undefined, format: 'png', events: undefined, agent: undefined, frame: undefined, active: false, allowUserTab: false, channel: undefined };
const pos = [];
for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '--json') opts.json = true;
    else if (a === '--full') opts.full = true;
    else if (a === '--real') opts.real = true;
    else if (a === '--inactive') opts.inactive = true;
    else if (a === '--tab') opts.tab = rawArgs[++i];
    else if (a === '--index') opts.index = Number(rawArgs[++i]);
    else if (a === '--timeout') opts.timeout = Number(rawArgs[++i]);
    else if (a === '--max') opts.max = Number(rawArgs[++i]);
    else if (a === '--selector') opts.selector = rawArgs[++i];
    else if (a === '--by') opts.by = Number(rawArgs[++i]);
    else if (a === '--to-y') opts.toY = Number(rawArgs[++i]);
    else if (a === '--format') opts.format = rawArgs[++i];
    else if (a === '--events') opts.events = rawArgs[++i];
    else if (a === '--agent') opts.agent = rawArgs[++i];
    else if (a === '--frame') opts.frame = rawArgs[++i];
    else if (a === '--active') opts.active = true;
    else if (a === '--allow-user-tab') opts.allowUserTab = true;
    else if (a === '--channel') opts.channel = rawArgs[++i];
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('--') && a.length > 2) throw new Error('未知选项: ' + a);
    else pos.push(a);
}
const cmd = pos.shift();

function readToken() { try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch (e) { throw new Error('缺少 .runtime/token，请先运行 install.ps1'); } }
async function health() { try { const r = await fetch(HTTP_BASE + '/health', { cache: 'no-store' }); return await r.json(); } catch (e) { return null; } }

function currentAgent() { return opts.agent || process.env.EDGE_AGENT_ID || 'default'; }
function currentChannel() { return opts.channel || process.env.EDGE_CHANNEL || 'auto'; }

async function call(action, params, timeoutMs, channelOverride) {
    const h = await health();
    if (!h || !h.ok) throw new Error('本地 relay 未运行：先运行 install.ps1（或 node scripts/relay.mjs）');
    const ch = channelOverride || currentChannel();
    if (ch === 'us') { if (!h.us) throw new Error('油猴桥未连接：确认 Tampermonkey 已安装并启用 userscript/bridge.user.js，且至少打开了一个网页'); }
    else if (ch === 'ext') { if (!h.ext) throw new Error('扩展未连接 Relay：确认 Chrome/Edge 已打开，且扩展管理页中「Chrome浏览器通用的Agent操控插件」已启用'); }
    else if (!h.ext && !h.us) throw new Error('没有可用通道：扩展未连接，油猴桥也未连接（安装 userscript/bridge.user.js 并打开任意网页即可）');
    const token = readToken();
    const wait = timeoutMs || 120000;
    return await new Promise((resolve, reject) => {
        let done = false;
        let ws;
        try { ws = new WebSocket(RELAY + '/agent?token=' + encodeURIComponent(token) + '&agent=' + encodeURIComponent(currentAgent()) + '&channel=' + encodeURIComponent(channelOverride || currentChannel())); } catch (e) { reject(e); return; }
        const timer = setTimeout(() => finish(new Error('等待扩展响应超时（' + wait + ' ms）')), wait + 5000);
        function finish(err, val) { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch (e) {} if (err) reject(err); else resolve(val); }
        ws.addEventListener('open', () => { ws.send(JSON.stringify({ id: 1, action: action, params: params || {}, timeout: wait })); });
        ws.addEventListener('message', (ev) => { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } if (m.id === 1) { if (m.ok) finish(null, m.result); else finish(new Error(m.error || '执行失败')); } });
        ws.addEventListener('error', () => finish(new Error('连接 relay 失败')));
        ws.addEventListener('close', () => finish(new Error('relay 连接已关闭')));
    });
}

// 全双工长连接：订阅后持续接收扩展主动推送的事件，直到超时或连接关闭。
async function watchEvents(events, timeoutMs, tabs) {
    const token = readToken();
    const h = await health();
    if (!h || !h.ok) throw new Error('本地 relay 未运行：先运行 install.ps1');
    await new Promise((resolve, reject) => {
        let done = false;
        let ws;
        try { ws = new WebSocket(RELAY + '/agent?token=' + encodeURIComponent(token) + '&agent=' + encodeURIComponent(currentAgent()) + '&channel=' + encodeURIComponent(currentChannel())); } catch (e) { reject(e); return; }
        let timer = null;
        function finish(err) { if (done) return; done = true; if (timer) clearTimeout(timer); try { ws.close(); } catch (e) {} if (err) reject(err); else resolve(); }
        ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ type: 'subscribe', events: events, tabs: tabs && tabs.length ? tabs : undefined, channel: currentChannel() }));
            console.error('[watch] 已订阅 ' + events.join(',') + (tabs && tabs.length ? '（仅标签 ' + tabs.join(',') + '）' : '') + '；扩展推送的事件将实时输出' + (timeoutMs > 0 ? '（' + timeoutMs + ' ms 后自动结束）' : '（Ctrl+C 结束）'));
            if (timeoutMs > 0) timer = setTimeout(() => finish(null), timeoutMs);
        });
        ws.addEventListener('message', (ev) => {
            let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
            if (m.type === 'event') {
                if (opts.json) { console.log(JSON.stringify({ ts: m.ts, event: m.event, data: m.data })); return; }
                const t = new Date(m.ts || Date.now());
                const hh = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0') + ':' + String(t.getSeconds()).padStart(2, '0') + '.' + String(t.getMilliseconds()).padStart(3, '0');
                console.log('[' + hh + '] ' + m.event + ' ' + JSON.stringify(m.data));
            }
        });
        ws.addEventListener('error', () => finish(new Error('连接 relay 失败')));
        ws.addEventListener('close', () => finish(null));
    });
}

function show(v) { console.log(JSON.stringify(v, null, 2)); }
function truncate(s, max) { if (!max || s.length <= max) return s; return s.slice(0, max) + '\n...（已截断，共 ' + s.length + ' 字符；--max 0 查看全部）'; }
function printTab(t) { if (!t) return; console.log('[' + t.id + '] ' + (t.title || '(无标题)') + '\n    ' + t.url); }

async function main() {
    if (opts.help || !cmd || cmd === 'help') { console.log(HELP); return; }
    // 扩展通道的 tabId 是数字；油猴通道的 tabId 形如 us-xxxxxxxxxxxx，必须原样透传
    const tabParam = opts.tab === undefined ? undefined : (/^\d+$/.test(String(opts.tab)) ? Number(opts.tab) : String(opts.tab));
    const frameParam = opts.frame === undefined ? undefined : Number(opts.frame);

    switch (cmd) {
        case 'ping': { const r = await call('ping', {}); show(r); return; }
        case 'status': {
            const h = await health();
            if (!h || !h.ok) { console.log('relay: 未运行'); console.log('请先运行 install.ps1 启动 relay 并在浏览器加载扩展或油猴桥'); return; }
            console.log('relay: 运行中 (pid ' + h.pid + ', ' + HTTP_BASE + ')');
            console.log('扩展: ' + (h.ext ? '在线（已连接 relay）' : '未连接'));
            console.log('油猴桥: ' + (h.us > 0 ? '在线（' + h.us + ' 个标签连接）' : '未连接'));
            const chan = currentChannel();
            console.log('通道: ' + chan + ' → ' + ((chan === 'us' || (!h.ext && h.us > 0 && chan === 'auto')) ? '油猴桥' : (h.ext ? '扩展' : (h.us > 0 ? '油猴桥' : '无可用通道'))));
            if (h.ext) {
                try {
                    const p = await call('ping', {}, undefined, 'ext');
                    const a = await call('active', {}, undefined, 'ext');
                    console.log('扩展版本: ' + p.version + '，扩展标签页总数: ' + p.tabs);
                    console.log('当前标签: [' + a.tab.id + '] ' + (a.tab.title || '(无标题)'));
                    console.log('          ' + a.tab.url);
                } catch (e) { console.log('扩展通信失败: ' + e.message); }
            }
            if (h.us > 0) {
                try {
                    const p = await call('ping', {}, undefined, 'us');
                    console.log('油猴桥版本: ' + p.version + '，油猴标签页: ' + p.tabs + ' 个（id 以 us- 开头）');
                } catch (e) { console.log('油猴桥通信失败: ' + e.message); }
            }
            return;
        }
        case 'tabs': {
            const h = await health();
            let r;
            const chan = currentChannel();
            if (chan === 'ext') r = await call('tabs', {}, undefined, 'ext');
            else if (chan === 'us' || !(h && h.ext)) r = await call('tabs', {}, undefined, 'us');
            else {
                r = await call('tabs', {}, undefined, 'ext');
                if (h && h.us > 0) { try { const u = await call('tabs', {}, undefined, 'us'); r.tabs = r.tabs.concat(u.tabs || []); } catch (e) {} }
            }
            if (opts.json) { show(r); return; }
            for (const t of r.tabs) console.log((t.active ? '* ' : '  ') + '[' + t.id + ']' + (t.channel === 'userscript' ? ' (油猴)' : '') + ' ' + (t.title || '(无标题)') + '\n      ' + t.url);
            return;
        }
        case 'active': { const r = await call('active', {}); if (opts.json) show(r); else printTab(r.tab); return; }
        case 'open': {
            if (!pos[0]) throw new Error('用法: open <url> [--active]');
            const r = await call('open', { url: pos[0], active: opts.active === true });
            if (opts.json) show(r); else { console.log(r.foreground ? '已在前台打开:' : '已在后台打开（不抢焦点；后续命令请带 --tab ' + r.tab.id + '）:'); printTab(r.tab); }
            return;
        }
        case 'nav': {
            if (!pos[0]) throw new Error('用法: nav <url> [--tab ID]');
            const r = await call('nav', { url: pos[0], tabId: tabParam, timeout: opts.timeout || 30000, allowUserTab: opts.allowUserTab }, (opts.timeout || 30000) + 15000);
            if (opts.json) show(r); else { console.log('加载完成:'); printTab(r); }
            return;
        }
        case 'reload': { const r = await call('reload', { tabId: tabParam, timeout: opts.timeout || 30000, allowUserTab: opts.allowUserTab }, (opts.timeout || 30000) + 15000); if (opts.json) show(r); else { console.log('已刷新:'); printTab(r); } return; }
        case 'back': { const r = await call('back', { tabId: tabParam, allowUserTab: opts.allowUserTab }); if (opts.json) show(r); else printTab(r); return; }
        case 'forward': { const r = await call('forward', { tabId: tabParam, allowUserTab: opts.allowUserTab }); if (opts.json) show(r); else printTab(r); return; }
        case 'activate': { const r = await call('activate', { tabId: normTabId(pos[0] || tabParam), allowUserTab: opts.allowUserTab }); if (opts.json) show(r); else { console.log('已激活:'); printTab(r); } return; }
        case 'close': {
            const r = await call('close', { tabId: normTabId(pos[0] || tabParam), allowUserTab: opts.allowUserTab });
            if (opts.json) show(r); else console.log('已关闭 [' + r.closed + '] ' + (r.title || r.url));
            return;
        }
        case 'text': {
            const r = await call('text', { tabId: tabParam, selector: pos[0] || undefined, frameId: frameParam });
            if (opts.json) { show(r); return; }
            const max = opts.max === undefined ? 4000 : opts.max;
            console.log(truncate(r.text, max));
            return;
        }
        case 'html': {
            const r = await call('html', { tabId: tabParam, selector: pos[0] || undefined, frameId: frameParam });
            if (opts.json) { show(r); return; }
            const max = opts.max === undefined ? 8000 : opts.max;
            console.log(truncate(r.html, max));
            return;
        }
        case 'query': {
            if (!pos[0]) throw new Error('用法: query <selector>');
            const r = await call('query', { tabId: tabParam, selector: pos[0], index: opts.index || 0, frameId: frameParam });
            if (opts.json) { show(r); return; }
            console.log('匹配 ' + r.count + ' 个（最多显示 60 个）');
            for (const it of r.items) console.log('  #' + it.index + ' <' + it.tag + '>' + (it.id ? ' #' + it.id : '') + (it.visible ? '' : ' [不可见]') + ' "' + it.text.replace(/\s+/g, ' ').slice(0, 70) + '"' + (it.href ? ' -> ' + it.href : ''));
            return;
        }
        case 'click': {
            if (!pos[0]) throw new Error('用法: click <selector> [--index N] [--real]');
            const r = await call('click', { tabId: tabParam, selector: pos[0], index: opts.index || 0, real: opts.real, frameId: frameParam, allowUserTab: opts.allowUserTab });
            if (!r || r.ok === false) throw new Error((r && r.error) || '点击失败');
            if (opts.json) show(r); else console.log('已点击 <' + r.tag + '> ' + r.text);
            return;
        }
        case 'fill': {
            if (!pos[0] || pos.length < 2) throw new Error('用法: fill <selector> <text>');
            const r = await call('fill', { tabId: tabParam, selector: pos[0], index: opts.index || 0, text: pos.slice(1).join(' '), frameId: frameParam, allowUserTab: opts.allowUserTab });
            if (!r || r.ok === false) throw new Error((r && r.error) || '填写失败');
            if (opts.json) show(r); else console.log('已填写，当前值: ' + String(r.value).slice(0, 200));
            return;
        }
        case 'type': {
            const text = pos.join(' ');
            const r = await call('type', { tabId: tabParam, selector: opts.selector, text: text, frameId: frameParam, allowUserTab: opts.allowUserTab });
            if (opts.json) show(r); else console.log('已输入 ' + r.typed + ' 个字符');
            return;
        }
        case 'key': {
            if (!pos[0]) throw new Error('用法: key <按键名> [--selector sel]');
            const r = await call('key', { tabId: tabParam, selector: opts.selector, key: pos[0], frameId: frameParam, allowUserTab: opts.allowUserTab });
            if (opts.json) show(r); else console.log('已发送按键 ' + r.key);
            return;
        }
        case 'scroll': {
            const r = await call('scroll', { tabId: tabParam, selector: opts.selector, by: opts.by, x: undefined, y: opts.toY, frameId: frameParam, allowUserTab: opts.allowUserTab });
            if (!r || r.ok === false) throw new Error((r && r.error) || '滚动失败');
            if (opts.json) show(r); else console.log('已滚动，当前 scrollY=' + r.y);
            return;
        }
        case 'wait': {
            if (!pos[0]) throw new Error('用法: wait <selector> [--timeout ms]');
            const t = opts.timeout || 15000;
            const r = await call('wait', { tabId: tabParam, selector: pos[0], timeout: t, frameId: frameParam }, t + 15000);
            if (opts.json) show(r); else console.log('元素已出现（' + r.ms + ' ms）: ' + r.selector);
            return;
        }
        case 'shot': {
            const fmt = opts.format === 'jpeg' || opts.format === 'jpg' ? 'jpeg' : 'png';
            const r = await call('shot', { tabId: tabParam, full: opts.full, format: fmt }, 90000);
            const b64 = String(r.dataUrl || '').split(',')[1] || '';
            if (!b64) throw new Error('扩展未返回截图数据');
            const ext = fmt === 'jpeg' ? '.jpg' : '.png';
            const out = path.resolve(process.cwd(), pos[0] || path.join(SHOT_DIR, 'shot-' + new Date().toISOString().replace(/[:.]/g, '-') + ext));
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, Buffer.from(b64, 'base64'));
            if (opts.json) { show({ path: out, bytes: Buffer.byteLength(b64, 'base64'), tabId: r.tabId, title: r.title, url: r.url }); return; }
            console.log(out);
            return;
        }
        case 'eval': {
            let code = pos.join(' ');
            if (code === '-') code = fs.readFileSync(0, 'utf8');
            if (!code) throw new Error('用法: eval <js表达式 | ->');
            const r = await call('eval', { tabId: tabParam, code: code }, opts.timeout || 120000);
            if (opts.json) { show(r); return; }
            if (r.type === 'undefined') { console.log('undefined'); return; }
            if (r.value !== null && r.value !== undefined) { console.log(typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2)); return; }
            console.log(r.description || r.unserializableValue || 'null');
            return;
        }
        case 'cdp': {
            if (!pos[0]) throw new Error('用法: cdp <Domain.method> [json参数]');
            const params = pos[1] ? JSON.parse(pos[1]) : {};
            const r = await call('cdp', { tabId: tabParam, method: pos[0], params: params }, opts.timeout || 120000);
            show(r);
            return;
        }
        case 'watch': {
            const evs = opts.events ? opts.events.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : ['tab', 'page'];
            const ms = opts.timeout === undefined ? 30000 : opts.timeout;
            const tabs = opts.tab ? String(opts.tab).split(',').map(function (s) { return normTabId(s); }).filter(function (n) { return n !== undefined && !(typeof n === 'number' && isNaN(n)); }) : undefined;
            await watchEvents(evs, ms, tabs);
            return;
        }
        case 'page-watch': {
            const evs = opts.events ? opts.events.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : undefined;
            const r = await call('watch_start', { tabId: tabParam, selector: pos[0] || undefined, events: evs, allowUserTab: opts.allowUserTab });
            if (opts.json) { show(r); return; }
            console.log('已在标签 [' + r.tabId + '] 注入常驻监听：' + r.events.join(',') + (r.selector ? '，范围 ' + r.selector : '，范围整页'));
            console.log('页面：' + (r.title || '') + ' — ' + r.url);
            console.log('用 edge watch --events page 接收 page_* 事件。');
            return;
        }
        case 'page-unwatch': {
            const r = await call('watch_stop', { tabId: tabParam, allowUserTab: opts.allowUserTab });
            if (opts.json) show(r); else console.log('已移除标签 [' + r.tabId + '] 的页面监听');
            return;
        }
        case 'watchers': {
            const r = await call('watch_status', {});
            if (opts.json) { show(r); return; }
            const ids = Object.keys(r.watchers || {});
            if (!ids.length) { console.log('(没有页面监听)'); return; }
            for (const id of ids) console.log('[' + id + '] ' + JSON.stringify(r.watchers[id]));
            return;
        }
        case 'claim': {
            if (!pos[0]) throw new Error('用法: claim <tabId> [--timeout ms]');
            const r = await call('lease_claim', { tabId: normTabId(pos[0]), ttl: opts.timeout || 60000 });
            if (opts.json) { show(r); return; }
            console.log('Agent "' + r.agent + '" 已租用标签 [' + r.tabId + '] ' + (r.title || '') + '，有效期 ' + Math.round(r.ttl / 1000) + ' 秒');
            return;
        }
        case 'release': {
            if (!pos[0]) throw new Error('用法: release <tabId>');
            const r = await call('lease_release', { tabId: normTabId(pos[0]) });
            if (opts.json) show(r); else console.log('已释放标签 [' + r.tabId + '] 的租约');
            return;
        }
        case 'leases': {
            const r = await call('lease_status', {});
            if (opts.json) { show(r); return; }
            if (!r.leases.length) { console.log('(没有活跃租约)'); return; }
            for (const l of r.leases) console.log('[' + l.tabId + '] 持有者 ' + l.agent + '，剩余 ' + Math.ceil(l.remainingMs / 1000) + ' 秒');
            return;
        }
        case 'frames': {
            const r = await call('frames', { tabId: tabParam });
            if (opts.json) { show(r); return; }
            console.log('标签 [' + r.tabId + '] ' + (r.title || '') + ' — ' + r.url);
            for (const f of r.frames) console.log('  frameId=' + f.frameId + (f.isTop ? ' (顶层)' : '') + '  nodes=' + f.nodes + '  inputs=' + f.inputs + '  textLen=' + f.textLen + '\n      ' + f.url);
            return;
        }
        case 'userscripts': {
            const h = await health();
            if (!(h && h.ext)) {
                console.log('扩展通道离线（' + (h && h.us > 0 ? '油猴桥在线：' + h.us + ' 个标签' : '油猴桥也未连接') + '）；内置 Userscript 运行时由扩展提供，油猴桥本身由 Tampermonkey 运行 userscript/bridge.user.js。');
                return;
            }
            const r = await call('userscript_status', {}, undefined, 'ext');
            if (opts.json) { show(r); return; }
            console.log('userScripts API: ' + (r.apiAvailable ? '可用' : '不可用'));
            console.log('注入模式: ' + (r.mode === 'userScripts-api' ? '原生 userScripts API' : 'debugger 回退注入（页面加载完成时自动执行）'));
            if (r.apiError) console.log('API 提示: ' + r.apiError);
            console.log('已保存 ' + r.total + ' 个脚本，已向浏览器注册 ' + r.registered.length + ' 个');
            for (const s of r.scripts) {
                const reg = r.registered.indexOf('ec_' + s.id) >= 0 ? '已注册' : '未注册';
                console.log('  [' + s.id + '] ' + s.name + (s.version ? ' v' + s.version : '') + '  ' + (s.enabled ? '已启用' : '已禁用') + ' / ' + reg);
                console.log('      匹配: ' + (s.matches.concat(s.includes || [])).join(', ') + (s.runAt ? '  run-at: ' + s.runAt : ''));
            }
            return;
        }
        case 'us-bridge': {
            // 生成带本机令牌的 Tampermonkey 桥脚本到 .runtime/userscript/bridge.user.js
            const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
            const tplPath = path.join(root, 'userscript', 'bridge.user.js');
            const token = readToken();
            let tpl = fs.readFileSync(tplPath, 'utf8');
            tpl = tpl.replace("'__RELAY_TOKEN__'", "'" + token + "'").replace("'__VERSION__'", "'1.4.1'");
            const outDir = path.join(root, '.runtime', 'userscript');
            fs.mkdirSync(outDir, { recursive: true });
            const outFile = path.join(outDir, 'bridge.user.js');
            fs.writeFileSync(outFile, tpl, 'utf8');
            if (opts.json) { show({ path: outFile, template: tplPath }); return; }
            console.log('已生成带本机令牌的油猴桥脚本：' + outFile);
            console.log('安装到 Tampermonkey：在浏览器地址栏打开 file:///' + outFile.replace(/\\/g, '/') + ' ，或把该文件拖进 Edge 窗口，然后点「安装」。');
            return;
        }
        case 'us-install': {
            const src = pos[0];
            if (!src) throw new Error('用法: us-install <file.user.js | URL | ->');
            let code;
            if (src === '-') code = fs.readFileSync(0, 'utf8');
            else if (/^https?:\/\//.test(src)) { const res = await fetch(src); if (!res.ok) throw new Error('下载脚本失败: HTTP ' + res.status); code = await res.text(); }
            else code = fs.readFileSync(path.resolve(process.cwd(), src), 'utf8');
            const r = await call('userscript_install', { code: code }, 90000);
            if (opts.json) { show(r); return; }
            console.log('已安装油猴脚本: ' + r.name + (r.version ? ' v' + r.version : '') + '  id=' + r.id);
            console.log('匹配: ' + r.matches.join(', ') + '  run-at: ' + r.runAt);
            if (r.syncError) console.log('已保存但注册失败: ' + r.syncError);
            else if (r.sync && r.sync.mode === 'debugger-fallback') console.log('已保存；当前浏览器未开放 userScripts API，改用 debugger 回退注入：刷新匹配页面后生效（无需额外开关）。');
            else if (r.sync) console.log('已通过 userScripts API 注册 ' + r.sync.registered + ' 个脚本，刷新匹配的页面后生效。');
            return;
        }
        case 'us-enable':
        case 'us-disable': {
            if (!pos[0]) throw new Error('用法: ' + cmd + ' <id>');
            const r = await call('userscript_enable', { id: pos[0], enabled: cmd === 'us-enable' });
            if (opts.json) { show(r); return; }
            console.log('脚本 [' + r.id + '] 已' + (r.enabled ? '启用' : '禁用') + (r.syncError ? '；注册提示: ' + r.syncError : '；刷新页面后生效'));
            return;
        }
        case 'us-remove': {
            if (!pos[0]) throw new Error('用法: us-remove <id>');
            const r = await call('userscript_remove', { id: pos[0] });
            if (opts.json) show(r); else console.log('已移除油猴脚本 [' + r.removed + ']' + (r.syncError ? '；注册提示: ' + r.syncError : ''));
            return;
        }
        case 'us-code': {
            if (!pos[0]) throw new Error('用法: us-code <id>');
            const r = await call('userscript_get', { id: pos[0] });
            if (opts.json) { show(r); return; }
            console.log(r.code);
            return;
        }
        default:
            throw new Error('未知命令: ' + cmd + '\n\n' + HELP);
    }
}

main().then(() => process.exit(0)).catch((e) => { console.error('错误: ' + (e && e.message ? e.message : String(e))); process.exit(1); });
