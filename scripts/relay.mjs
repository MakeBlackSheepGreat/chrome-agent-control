#!/usr/bin/env node
// Chrome浏览器通用的Agent操控插件 Relay —— 本机常驻中继（零依赖，手写最小 WebSocket 服务端）
// 三种角色：/ext 浏览器扩展、/us 油猴桥（Tampermonkey）、/agent Agent CLI。
// 中继按 id 转发命令与结果；油猴通道的标签目录、租约、串行队列与用户协作保护由中继维护。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RUNTIME = path.join(ROOT, '.runtime');
const TOKEN_FILE = path.join(RUNTIME, 'token');
const LOG_FILE = path.join(RUNTIME, 'relay.log');
const PORT = Number(process.env.EDGE_CONTROL_PORT || 9333);
const STARTED = Date.now();
const VERSION = '1.4.1';

fs.mkdirSync(RUNTIME, { recursive: true });
if (!fs.existsSync(TOKEN_FILE)) { console.error('缺少 .runtime/token，请先运行 install.ps1'); process.exit(1); }
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();

function log() {
    const line = new Date().toISOString() + ' ' + Array.prototype.slice.call(arguments).join(' ');
    try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
}
try { if (fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.writeFileSync(LOG_FILE, ''); } catch (e) {}

class WsConn {
    constructor(socket, role) {
        this.socket = socket;
        this.role = role;
        this.buf = Buffer.alloc(0);
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.closed = false;
        this.connectedAt = Date.now();
        socket.on('data', (chunk) => { this.buf = Buffer.concat([this.buf, chunk]); try { this.parse(); } catch (e) { log('parse error', String(e)); this.close(); } });
        socket.on('close', () => this.onClose());
        socket.on('error', () => this.onClose());
        socket.setNoDelay(true);
    }
    onClose() { if (this.closed) return; this.closed = true; if (this.onclose) { try { this.onclose(this); } catch (e) {} } }
    close() { if (this.closed) return; try { this.sendFrame(0x8, Buffer.alloc(0)); } catch (e) {} try { this.socket.end(); } catch (e) {} this.onClose(); }
    send(obj) { if (this.closed) return false; try { this.sendFrame(0x1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8')); return true; } catch (e) { return false; } }
    sendFrame(opcode, payload) {
        const len = payload.length;
        let header;
        if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
        else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
        else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
        header[0] = 0x80 | opcode;
        this.socket.write(Buffer.concat([header, payload]));
    }
    parse() {
        for (;;) {
            if (this.buf.length < 2) return;
            const b0 = this.buf[0], b1 = this.buf[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let offset = 2;
            if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); offset = 4; }
            else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); offset = 10; }
            let mask = null;
            if (masked) { if (this.buf.length < offset + 4) return; mask = this.buf.subarray(offset, offset + 4); offset += 4; }
            if (this.buf.length < offset + len) return;
            const payload = Buffer.from(this.buf.subarray(offset, offset + len));
            if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
            this.buf = this.buf.subarray(offset + len);
            this.handleFrame(fin, opcode, payload);
            if (this.closed) return;
        }
    }
    handleFrame(fin, opcode, payload) {
        if (opcode === 0x8) { try { this.sendFrame(0x8, Buffer.alloc(0)); } catch (e) {} try { this.socket.end(); } catch (e) {} this.onClose(); return; }
        if (opcode === 0x9) { this.sendFrame(0xA, payload); return; }
        if (opcode === 0xA) return;
        if (opcode === 0x1 || opcode === 0x2) { this.fragmentOpcode = opcode; this.fragments = [payload]; }
        else if (opcode === 0x0) { this.fragments.push(payload); }
        else return;
        if (!fin) return;
        const data = Buffer.concat(this.fragments);
        this.fragments = [];
        if (this.fragmentOpcode === 0x1) {
            let msg; try { msg = JSON.parse(data.toString('utf8')); } catch (e) { return; }
            if (this.onmessage) { try { this.onmessage(msg, this); } catch (e) { log('handler error', String(e)); } }
        }
    }
}

let ext = null;
const agents = new Set();
const pending = new Map();
let seq = 0;

// ---------- 油猴桥状态（relay 侧维护） ----------
const usTabs = new Map();          // tabId(string) -> conn
const usInfo = new Map();          // tabId(string) -> brief
const usLeases = new Map();        // tabId(string) -> {agent, expires}
const usQueues = new Map();        // tabId(string) -> promise chain tail
const usActivity = new Map();      // tabId(string) -> ts
const usWatchers = new Map();      // tabId(string) -> {selector, events, channel, startedAt}（桥在页面内维护监听，relay 记账供 watch_status 查询）
const usAgentOpened = new Set();   // tabId(string)
// 持久化「哪些标签是 Agent 用 open 打开的」：tabId 是桥存在 sessionStorage 里的随机串，标签会话存续期间不变、关闭后不复用，
// 所以 relay 重启后可以按 tabId 恢复写权限，而不必让 Agent 重新 open 或把用户标签误判成工作标签。
const US_OPENED_FILE = path.join(RUNTIME, 'us-opened.json');
try { const arr = JSON.parse(fs.readFileSync(US_OPENED_FILE, 'utf8')); if (Array.isArray(arr)) for (const id of arr) usAgentOpened.add(String(id)); } catch (e) {}
function saveUsOpened() { try { fs.writeFileSync(US_OPENED_FILE, JSON.stringify(Array.from(usAgentOpened).slice(-500))); } catch (e) {} }
// Agent 用 GM_openInTab 打开的标签 -> 发起标签里的 handleId：close 时由源标签调用 handle.close() 才能真正关闭标签（页面自身 window.close() 会被浏览器拒绝）
const US_HANDLES_FILE = path.join(RUNTIME, 'us-handles.json');
const usHandles = new Map();
try { const o = JSON.parse(fs.readFileSync(US_HANDLES_FILE, 'utf8')); if (o && typeof o === 'object') for (const k of Object.keys(o)) usHandles.set(k, o[k]); } catch (e) {}
function saveUsHandles() { try { fs.writeFileSync(US_HANDLES_FILE, JSON.stringify(Object.fromEntries(usHandles))); } catch (e) {} }
const usOpenTokens = new Map();    // token -> {handleId, agent, createdAt}
const usOpenWaiters = new Map();   // token -> {resolve}
const usWaiters = new Map();       // tabId(string) -> {resolve, timer}
let lastFocusedUs = null;
const USER_GRACE_MS = 8000;
const US_WRITE_ACTIONS = new Set(['click', 'fill', 'type', 'key', 'scroll', 'nav', 'reload', 'back', 'forward', 'activate', 'close', 'watch_start', 'watch_stop']);
const US_FORWARD_ACTIONS = new Set(['text', 'html', 'query', 'click', 'fill', 'type', 'key', 'scroll', 'wait', 'eval', 'frames', 'watch_start', 'watch_stop', 'nav', 'reload', 'back', 'forward', 'activate', 'close', 'shot', 'cdp']);
const NAV_ACTIONS = new Set(['nav', 'reload', 'back', 'forward']);

function isUserBusy(tabId) { const ts = usActivity.get(String(tabId)) || 0; return (Date.now() - ts) < USER_GRACE_MS; }
function usVersion() { let best = null; for (const c of usTabs.values()) { if (c.version && (!best || c.version > best)) best = c.version; } return best || VERSION; }   // 取在线标签里最高的桥版本：便于判断新脚本是否已生效
function usTabList() {
    const now = Date.now();
    const list = [];
    for (const info of usInfo.values()) {
        // 只列出当前真正连着的标签：断开的（已关闭/跳转中/被浏览器休眠）不再展示，避免 Agent 误选
        if (!usTabs.has(info.tabId)) continue;
        list.push({ id: info.tabId, windowId: 0, index: 0, active: info.tabId === lastFocusedUs, pinned: false, title: info.title, url: info.url, status: info.status, audible: false, incognito: false, agentOpened: usAgentOpened.has(info.tabId), userBusy: isUserBusy(info.tabId), channel: 'userscript' });
    }
    list.sort(function (a, b) { return (usInfo.get(a.id).connectedAt || 0) - (usInfo.get(b.id).connectedAt || 0); });
    return list;
}
function usReply(conn, msg, result) { conn.send({ id: msg.id, ok: true, result: result === undefined ? null : result }); }
function usFail(conn, msg, error) { conn.send({ id: msg.id, ok: false, error: String(error && error.message ? error.message : error) }); }

function usSend(conn, action, params, agent, timeout) {
    return new Promise((resolve, reject) => {
        if (!conn || conn.closed) { reject(new Error('油猴标签连接已断开')); return; }
        const rid = ++seq;
        const timer = setTimeout(() => { if (pending.has(rid)) { pending.delete(rid); reject(new Error('命令执行超时（' + timeout + ' ms）')); } }, timeout);
        pending.set(rid, { kind: 'us', resolve, reject, timer });
        conn.send({ type: 'cmd', id: rid, action, params: params || {}, agent });
    });
}
function waitUsComplete(tabKey, timeout) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => { usWaiters.delete(tabKey); resolve(false); }, timeout);
        usWaiters.set(tabKey, { resolve: () => { clearTimeout(timer); usWaiters.delete(tabKey); resolve(true); }, timer });
    });
}
function triggerUsComplete(tabKey, info) {
    if (info && info.status === 'complete' && usWaiters.has(tabKey)) usWaiters.get(tabKey).resolve();
}

function usEnqueue(tabKey, fn) {
    const prev = usQueues.get(tabKey) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(function () {}, function () {});
    usQueues.set(tabKey, tail);
    tail.then(function () { if (usQueues.get(tabKey) === tail) usQueues.delete(tabKey); });
    return run;
}

function usLeaseHolder(tabId) {
    const l = usLeases.get(String(tabId));
    if (!l) return null;
    if (l.expires <= Date.now()) { usLeases.delete(String(tabId)); return null; }
    return l;
}

function usPickSourceTab() {
    if (lastFocusedUs && usTabs.has(lastFocusedUs)) return lastFocusedUs;
    const first = usTabs.keys().next();
    return first.done ? null : first.value;
}

const usOpenPending = [];   // {url, agent, createdAt, resolve}
async function usOpen(conn, msg) {
    const p = msg.params || {};
    if (!p.url) throw new Error('缺少 url');
    const sourceKey = usPickSourceTab();
    if (!sourceKey) throw new Error('没有可用的油猴标签：请先在浏览器里打开任意网页（桥脚本需已安装并运行）');
    // 先把新标签与本次 open 请求关联（按 URL 匹配），再触发打开，避免新标签先连入而无人认领
    let resolveTab = null;
    const waiter = new Promise((resolve) => { resolveTab = resolve; });
    const pending = { url: String(p.url), agent: conn.agentId || 'default', createdAt: Date.now(), resolve: resolveTab, sourceKey: sourceKey };
    usOpenPending.push(pending);
    // 30 秒内没连入就结束本次 open 的等待；pending 再保留 3 分钟：大站点 / 后台标签加载慢时标签稍后连入，仍会被认领为 Agent 打开的工作标签
    const timer = setTimeout(() => { resolveTab(null); }, 30000);
    const expireTimer = setTimeout(() => { const i = usOpenPending.indexOf(pending); if (i >= 0) usOpenPending.splice(i, 1); }, 180000);
    pending.expireTimer = expireTimer;
    let res;
    try { res = await usSend(usTabs.get(sourceKey), 'us_open', { url: p.url, active: p.active === true }, conn.agentId || 'default', 15000); }
    catch (e) { clearTimeout(timer); clearTimeout(expireTimer); const i = usOpenPending.indexOf(pending); if (i >= 0) usOpenPending.splice(i, 1); throw e; }
    if (!res || !res.handleId) { clearTimeout(timer); clearTimeout(expireTimer); const i = usOpenPending.indexOf(pending); if (i >= 0) usOpenPending.splice(i, 1); throw new Error('油猴打开标签失败'); }
    pending.handleId = res.handleId;
    if (pending.claimedTabId) { usHandles.set(pending.claimedTabId, { sourceKey: sourceKey, handleId: res.handleId }); saveUsHandles(); }
    const tab = await waiter;
    clearTimeout(timer);
    if (!tab) throw new Error('已请求油猴打开标签，但 30 秒内新标签还没连入 relay（大站点或后台标签加载慢时很常见）。标签本身已经打开：稍后用 edge tabs 查看，它连入后会自动记为 Agent 打开的工作标签（3 分钟内有效）；若始终不出现，检查 Tampermonkey 是否已更新到最新桥脚本、目标站点是否被浏览器拦截');
    return { tab: tabInfoUs(tab), foreground: p.active === true };
}
function usClaimPendingOpen(info) {
    // URL 相同（忽略查询串/末尾斜杠差异）或同源且路径一致时认领
    const norm = function (u) { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, ''); } catch (e) { return String(u); } };
    const target = norm(info.url);
    for (let i = 0; i < usOpenPending.length; i++) {
        const o = usOpenPending[i];
        if (norm(o.url) === target) { usOpenPending.splice(i, 1); clearTimeout(o.expireTimer); usAgentOpened.add(info.tabId); saveUsOpened(); o.claimedTabId = info.tabId; if (o.handleId) { usHandles.set(info.tabId, { sourceKey: o.sourceKey, handleId: o.handleId }); saveUsHandles(); } o.resolve(info); return true; }
    }
    return false;
}
function tabInfoUs(info) { return { id: info.tabId, windowId: 0, index: 0, active: info.tabId === lastFocusedUs, pinned: false, title: info.title, url: info.url, status: info.status, audible: false, incognito: false, agentOpened: usAgentOpened.has(info.tabId), userBusy: isUserBusy(info.tabId), channel: 'userscript' }; }

async function handleUsAction(conn, msg) {
    const action = msg.action, p = msg.params || {}, agent = conn.agentId || 'default';
    try {
        switch (action) {
            case 'ping': return usReply(conn, msg, { name: 'Chrome浏览器通用的Agent操控插件（油猴桥）', version: usVersion(), channel: 'userscript', tabs: usTabs.size, now: Date.now() });
            case 'tabs': return usReply(conn, msg, { tabs: usTabList(), lastUserActivityAgoMs: null, channel: 'userscript' });
            case 'active': {
                let info = lastFocusedUs ? usInfo.get(lastFocusedUs) : null;
                if (!info || !usTabs.has(info.tabId)) { const k = usTabs.keys().next(); info = k.done ? null : usInfo.get(k.value); }
                if (!info) throw new Error('没有油猴通道标签页');
                return usReply(conn, msg, { tab: tabInfoUs(info) });
            }
            case 'open': { const r = await usOpen(conn, msg); return usReply(conn, msg, r); }
            case 'lease_claim': {
                const key = String(p.tabId);
                const info = usInfo.get(key); if (!info) throw new Error('找不到油猴标签页 ' + p.tabId);
                const ttl = Math.min(Math.max(Number(p.ttl) || 60000, 5000), 3600000);
                const cur = usLeaseHolder(key);
                if (cur && cur.agent !== agent) throw new Error('标签页 [' + key + '] 已被 Agent "' + cur.agent + '" 租用（剩余 ' + Math.ceil((cur.expires - Date.now()) / 1000) + ' 秒）');
                const expires = Date.now() + ttl;
                usLeases.set(key, { agent, expires });
                return usReply(conn, msg, { ok: true, tabId: key, agent, ttl, expiresAt: expires, title: info.title, url: info.url });
            }
            case 'lease_release': {
                const key = String(p.tabId); const cur = usLeaseHolder(key);
                if (cur && cur.agent !== agent) throw new Error('标签页 [' + key + '] 的租约属于 Agent "' + cur.agent + '"，不能由 "' + agent + '" 释放');
                usLeases.delete(key);
                return usReply(conn, msg, { ok: true, tabId: key, released: true });
            }
            case 'lease_status': {
                const now = Date.now(); const list = [];
                for (const [tabId, l] of usLeases) { if (l.expires <= now) { usLeases.delete(tabId); continue; } list.push({ tabId, agent: l.agent, expiresAt: l.expires, remainingMs: l.expires - now }); }
                return usReply(conn, msg, { leases: list });
            }
            case 'watch_status': { const w = {}; for (const [id, v] of usWatchers) { if (usTabs.has(id)) w[id] = v; } return usReply(conn, msg, { watchers: w }); }
            default: break;
        }
        if (!US_FORWARD_ACTIONS.has(action)) throw new Error('油猴通道不支持该动作: ' + action);
        // 解析目标标签
        let tabKey = (p.tabId !== undefined && p.tabId !== null && p.tabId !== '') ? String(p.tabId) : usPickSourceTab();
        if (!tabKey) throw new Error('没有可用的油猴标签页：请先在浏览器中打开网页并确认桥脚本已运行');
        const info = usInfo.get(tabKey); const targetConn = usTabs.get(tabKey);
        if (!info || !targetConn) throw new Error('找不到油猴标签页 [' + tabKey + ']（可能已关闭或未连接）');
        // 写操作保护
        if (US_WRITE_ACTIONS.has(action)) {
            if (!usAgentOpened.has(tabKey) && p.allowUserTab !== true) throw new Error('协作保护：标签页 [' + tabKey + '] 是用户原有的标签，不是 Agent 用 open 打开的工作标签，默认不执行写操作。请改用自己 open 的标签；若任务确实需要操作用户当前页面，请先向用户说明将要做什么并得到确认，再加 --allow-user-tab。需要用户亲自完成的步骤（登录/验证码/确认等）请直接请用户操作。');
            if (isUserBusy(tabKey)) throw new Error('协作让行：用户刚刚（' + Math.max(1, Math.round((Date.now() - (usActivity.get(tabKey) || 0)) / 1000)) + ' 秒前）在标签页 [' + tabKey + '] 上操作，Agent 暂不写入。请等待几秒后再试，或直接请用户完成当前操作。');
            const holder = usLeaseHolder(tabKey);
            if (holder && holder.agent !== agent) throw new Error('标签页 [' + tabKey + '] 已被 Agent "' + holder.agent + '" 租用（剩余 ' + Math.ceil((holder.expires - Date.now()) / 1000) + ' 秒）；请操作自己的标签页，或等待租约释放/过期');
        }
        if (action === 'close') {
            const target = usTabs.get(tabKey);
            const rec = usHandles.get(tabKey);
            // 方式一：由发起 GM_openInTab 的源标签调用 handle.close()（能真正关闭标签）
            if (rec && rec.sourceKey !== tabKey && usTabs.has(rec.sourceKey)) {
                try { await usSend(usTabs.get(rec.sourceKey), 'us_close_bound', { handleId: rec.handleId }, agent, 5000); } catch (e) { log('us close via handle failed: ' + String(e && e.message ? e.message : e)); }
                for (let i = 0; i < 25 && usTabs.has(tabKey); i++) await new Promise(function (r) { setTimeout(r, 100); });
                if (!usTabs.has(tabKey)) return usReply(conn, msg, { closed: true, tabId: tabKey, title: info.title, url: info.url, via: 'GM_openInTab handle.close()' });
            }
            // 方式二：让标签页自己 window.close()（浏览器只允许脚本关闭自己打开的标签）
            try { await usSend(target, 'close', p, agent, 5000); } catch (e) {}
            for (let i = 0; i < 10 && usTabs.has(tabKey); i++) await new Promise(function (r) { setTimeout(r, 100); });
            if (!usTabs.has(tabKey)) return usReply(conn, msg, { closed: true, tabId: tabKey, title: info.title, url: info.url, via: 'window.close()' });
            throw new Error('油猴通道无法关闭标签页 [' + tabKey + ']：浏览器只允许脚本关闭自己打开的标签，而该标签不是由油猴桥 GM_openInTab 打开的（或发起它的标签已关闭/刷新）。请用户手动关闭，或改用扩展通道。');
        }
        const run = async () => {
            const cur = usTabs.get(tabKey);
            if (!cur || cur.closed) throw new Error('油猴标签页 [' + tabKey + '] 连接已断开');
            const timeout = Number(msg.timeout) > 0 ? Number(msg.timeout) : 120000;
            const isNav = NAV_ACTIONS.has(action);
            let completePromise = null;
            if (isNav) completePromise = waitUsComplete(tabKey, Math.min(timeout, 30000));
            const result = await usSend(cur, action, p, agent, timeout);
            if (isNav) {
                if (completePromise) await completePromise;
                const nowInfo = usInfo.get(tabKey);
                if (nowInfo) return Object.assign({}, result || {}, { id: tabKey, tabId: tabKey, url: nowInfo.url, title: nowInfo.title, status: nowInfo.status });
            }
            return result;
        };
        const result = await usEnqueue(tabKey, run);
        if (action === 'watch_start' && result && result.ok !== false) usWatchers.set(tabKey, { selector: (result && result.selector) || null, events: (result && result.events) || (Array.isArray(p.events) && p.events.length ? p.events : ['dom', 'click', 'input', 'submit']), channel: 'userscript', startedAt: Date.now() });
        else if (action === 'watch_stop') usWatchers.delete(tabKey);
        return usReply(conn, msg, result);
    } catch (e) { return usFail(conn, msg, e); }
}

// 全双工下行：扩展/油猴桥推来的事件按 Agent 的订阅过滤后广播
function eventMatches(subs, name) {
    if (!subs || !subs.size) return false;
    for (const s of subs) {
        if (s === '*' || s === name) return true;
        if (s === 'tab' && name.indexOf('tab_') === 0) return true;
        if (s === 'page' && name.indexOf('page_') === 0) return true;
        if (s === 'window' && name.indexOf('window_') === 0) return true;
        if (s.endsWith('*') && name.indexOf(s.slice(0, -1)) === 0) return true;
    }
    return false;
}
function broadcast(evt) {
    for (const a of agents) {
        if (a.closed || !eventMatches(a.subs, evt.event)) continue;
        if (a.tabFilter && a.tabFilter.size && evt.event.indexOf('window_') !== 0) {
            const tid = evt.data && evt.data.tabId;
            if (tid === undefined || tid === null) continue;
            if (!a.tabFilter.has(tid) && !a.tabFilter.has(Number(tid))) continue;
        }
        a.send({ type: 'event', event: evt.event, data: evt.data, ts: evt.ts || Date.now() });
    }
}

function rejectAllPending(reason, kind) {
    for (const [rid, p] of pending) {
        if (kind && p.kind !== kind) continue;
        clearTimeout(p.timer);
        pending.delete(rid);
        if (p.kind === 'us') { try { p.reject(new Error(reason)); } catch (e) {} }
        else { try { p.agent.send({ id: p.agentId, ok: false, error: reason }); } catch (e) {} }
    }
}

function handleUsConnection(conn, u) {
    const tabId = String(u.searchParams.get('tab') || '');
    conn.tabId = tabId;
    if (!tabId) { conn.close(); return; }
    log('us connected tab=' + tabId);
    conn.onclose = () => {
        if (usTabs.get(tabId) === conn) {
            usTabs.delete(tabId); usWatchers.delete(tabId); if (usHandles.delete(tabId)) saveUsHandles(); log('us disconnected tab=' + tabId); rejectAllPending('油猴标签连接已断开（标签被关闭或页面跳转）', 'us');
            // 焦点标签断开后把 lastFocusedUs 交给仍在线的标签，避免 active / 通道探测指向死连接
            if (lastFocusedUs === tabId) { lastFocusedUs = null; const k = usTabs.keys().next(); if (!k.done) lastFocusedUs = k.value; }
        }
        const info = usInfo.get(tabId); if (info) info.status = 'disconnected';
    };
    conn.onmessage = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'pong' || msg.type === 'ping-ext' || msg.type === 'welcome') return;
        if (msg.type === 'hello') {
            const prev = usInfo.get(tabId);
            const info = { tabId, title: msg.title || '', url: msg.url || '', status: msg.status || 'loading', connectedAt: prev ? prev.connectedAt : Date.now(), version: msg.version || VERSION, ua: msg.ua || '' };
            usTabs.set(tabId, conn); usInfo.set(tabId, info); conn.version = info.version;
            if (msg.hasFocus || !lastFocusedUs || !usInfo.has(lastFocusedUs)) lastFocusedUs = tabId;
            if (!prev) usClaimPendingOpen(info);
            triggerUsComplete(tabId, info);
            broadcast({ event: prev ? 'tab_updated' : 'tab_created', data: Object.assign({ tabId }, info, { changed: prev ? ['status'] : [] }), ts: Date.now() });
            return;
        }
        if (msg.type === 'tab_update') {
            const info = usInfo.get(tabId);
            if (info) { info.title = msg.title || info.title; info.url = msg.url || info.url; info.status = msg.status || info.status; triggerUsComplete(tabId, info); }
            broadcast({ event: 'tab_updated', data: { tabId, title: msg.title, url: msg.url, status: msg.status, changed: msg.changed || [] }, ts: Date.now() });
            return;
        }
        if (msg.type === 'focus') { lastFocusedUs = tabId; broadcast({ event: 'tab_activated', data: { tabId }, ts: Date.now() }); return; }
        if (msg.type === 'activity') { usActivity.set(tabId, msg.ts || Date.now()); return; }
        if (msg.type === 'event') { broadcast(msg); return; }
        if (msg.type === 'result' && pending.has(msg.id)) {
            const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
            if (msg.ok) { try { p.resolve(msg.result); } catch (e) {} } else { try { p.reject(new Error(msg.error || '油猴脚本执行失败')); } catch (e) {} }
            return;
        }
    };
}

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/health') {
        const body = JSON.stringify({ ok: true, pid: process.pid, startedAt: STARTED, port: PORT, version: VERSION, ext: !!(ext && !ext.closed), extConnectedAt: ext ? ext.connectedAt : null, us: usTabs.size, usConnectedAt: usTabs.size ? Math.min.apply(null, Array.from(usTabs.values()).map(function (c) { return c.connectedAt; })) : null, agents: agents.size });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        res.end(body);
        return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('edge-control relay');
});

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
server.on('upgrade', (req, socket, head) => {
    let u;
    try { u = new URL(req.url, 'http://127.0.0.1'); } catch (e) { socket.destroy(); return; }
    if (u.searchParams.get('token') !== TOKEN) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    const role = u.pathname === '/ext' ? 'ext' : u.pathname === '/agent' ? 'agent' : u.pathname === '/us' ? 'us' : null;
    if (!role) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    if (head && head.length) socket.unshift(head);

    if (role === 'us') { const c = new WsConn(socket, 'us'); handleUsConnection(c, u); return; }

    if (role === 'ext') {
        const conn = new WsConn(socket, 'ext');
        if (ext && !ext.closed) { try { ext.onclose = null; ext.close(); } catch (e) {} }
        ext = conn;
        log('ext connected from', req.socket.remoteAddress || '');
        conn.onclose = () => { if (ext === conn) { ext = null; log('ext disconnected'); rejectAllPending('扩展连接已断开（浏览器被关闭或扩展被停用/重载）', 'ext'); } };
        conn.onmessage = (msg) => {
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'pong' || msg.type === 'ping-ext' || msg.type === 'welcome') return;
            if (msg.type === 'event') { broadcast(msg); return; }
            if (msg.id !== undefined && pending.has(msg.id)) {
                const p = pending.get(msg.id);
                pending.delete(msg.id);
                clearTimeout(p.timer);
                p.agent.send(msg.ok ? { id: p.agentId, ok: true, result: msg.result } : { id: p.agentId, ok: false, error: msg.error || '扩展执行失败' });
            }
        };
        conn.send({ type: 'welcome', ts: Date.now() });
        return;
    }

    const conn = new WsConn(socket, 'agent');
    conn.subs = new Set();
    conn.tabFilter = null;
    conn.channel = 'auto';
    conn.agentId = String(u.searchParams.get('agent') || 'default').slice(0, 64) || 'default';
    agents.add(conn);
    conn.onclose = () => {
        agents.delete(conn);
        for (const [rid, p] of pending) { if (p.agent === conn) { clearTimeout(p.timer); pending.delete(rid); } }
    };
    conn.onmessage = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ping') { conn.send({ type: 'pong', t: msg.t }); return; }
        if (msg.type === 'subscribe') {
            conn.subs = new Set(Array.isArray(msg.events) ? msg.events : ['*']);
            conn.tabFilter = Array.isArray(msg.tabs) && msg.tabs.length ? new Set(msg.tabs.map(function (x) { return typeof x === 'number' ? x : String(x); })) : null;
            if (msg.channel) conn.channel = msg.channel;
            conn.send({ type: 'subscribed', events: Array.from(conn.subs), tabs: conn.tabFilter ? Array.from(conn.tabFilter) : null });
            return;
        }
        if (msg.type === 'unsubscribe') { conn.subs = new Set(); conn.send({ type: 'subscribed', events: [] }); return; }
        if (msg.id === undefined || !msg.action) return;
        if (msg.channel) conn.channel = msg.channel;
        // —— 通道选择：auto 优先扩展，其次油猴桥；显式 us 强制油猴通道 ——
        const params = msg.params || {};
        const hasTab = params.tabId !== undefined && params.tabId !== null && params.tabId !== '';
        let useUs = false;
        if (conn.channel === 'us') useUs = true;
        else if (conn.channel === 'ext') useUs = false;
        else if (hasTab && usTabs.has(String(params.tabId))) useUs = true;
        else useUs = !(ext && !ext.closed) && usTabs.size > 0;
        if (useUs) {
            if (!usTabs.size && !['tabs', 'active', 'ping', 'leases'].includes(msg.action)) { conn.send({ id: msg.id, ok: false, error: '油猴桥未连接：确认已安装 userscript/bridge.user.js 且至少有一个网页标签在运行它' }); return; }
            handleUsAction(conn, msg);
            return;
        }
        if (!ext || ext.closed) {
            const noUs = !usTabs.size;
            const hint = (conn.channel === 'auto' && noUs) ? '扩展未连接 Relay：确认 Chrome/Edge 正在运行且「Chrome浏览器通用的Agent操控插件」扩展已启用；油猴桥也未连接（安装 userscript/bridge.user.js 并打开任意网页即可）。' : '扩展未连接 Relay：确认 Chrome/Edge 正在运行且「Chrome浏览器通用的Agent操控插件」扩展已启用。';
            conn.send({ id: msg.id, ok: false, error: hint });
            return;
        }
        const rid = ++seq;
        const timeout = Number(msg.timeout) > 0 ? Number(msg.timeout) : 120000;
        const timer = setTimeout(() => { if (pending.has(rid)) { pending.delete(rid); conn.send({ id: msg.id, ok: false, error: '命令执行超时（' + timeout + ' ms）' }); } }, timeout);
        pending.set(rid, { kind: 'ext', agent: conn, agentId: msg.id, timer: timer });
        ext.send({ type: 'cmd', id: rid, action: msg.action, params: params, agent: conn.agentId || 'default' });
    };
});

setInterval(() => {
    if (ext && !ext.closed) ext.send({ type: 'ping', t: Date.now() });
    for (const c of usTabs.values()) { if (!c.closed) c.send({ type: 'ping', t: Date.now() }); }
    for (const a of agents) { if (!a.closed) a.send({ type: 'ping', t: Date.now() }); }
}, 20000);

server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') { log('port in use, exit'); process.exit(0); }
    log('server error', String(e));
    process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => { log('relay listening on 127.0.0.1:' + PORT + ' pid=' + process.pid); });
process.on('SIGTERM', () => { try { server.close(); } catch (e) {} process.exit(0); });
