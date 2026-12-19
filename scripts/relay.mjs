#!/usr/bin/env node
// Edge Control Relay —— 本机常驻中继（零依赖，手写最小 WebSocket 服务端）
// 扩展(service worker)主动连入 /ext；Agent CLI 连入 /agent；中继按 id 转发命令与结果。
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

// 全双工下行：扩展推来的事件按 Agent 的订阅过滤后广播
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
            if (tid === undefined || tid === null || !a.tabFilter.has(Number(tid))) continue;
        }
        a.send({ type: 'event', event: evt.event, data: evt.data, ts: evt.ts || Date.now() });
    }
}

function rejectAllPending(reason) {
    for (const [rid, p] of pending) {
        clearTimeout(p.timer);
        pending.delete(rid);
        try { p.agent.send({ id: p.agentId, ok: false, error: reason }); } catch (e) {}
    }
}

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/health') {
        const body = JSON.stringify({ ok: true, pid: process.pid, startedAt: STARTED, port: PORT, ext: !!(ext && !ext.closed), extConnectedAt: ext ? ext.connectedAt : null, agents: agents.size });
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
    const role = u.pathname === '/ext' ? 'ext' : u.pathname === '/agent' ? 'agent' : null;
    if (!role) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    if (head && head.length) socket.unshift(head);

    if (role === 'ext') {
        const conn = new WsConn(socket, 'ext');
        if (ext && !ext.closed) { try { ext.onclose = null; ext.close(); } catch (e) {} }
        ext = conn;
        log('ext connected from', req.socket.remoteAddress || '');
        conn.onclose = () => { if (ext === conn) { ext = null; log('ext disconnected'); rejectAllPending('扩展连接已断开（浏览器被关闭或扩展被停用/重载）'); } };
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
            conn.tabFilter = Array.isArray(msg.tabs) && msg.tabs.length ? new Set(msg.tabs.map(function (x) { return Number(x); }).filter(function (n) { return !isNaN(n); })) : null;
            conn.send({ type: 'subscribed', events: Array.from(conn.subs), tabs: conn.tabFilter ? Array.from(conn.tabFilter) : null });
            return;
        }
        if (msg.type === 'unsubscribe') { conn.subs = new Set(); conn.send({ type: 'subscribed', events: [] }); return; }
        if (msg.id === undefined || !msg.action) return;
        if (!ext || ext.closed) { conn.send({ id: msg.id, ok: false, error: '扩展未连接 Relay：确认 Chrome/Edge 正在运行且「Chrome浏览器通用的Agent操控插件」扩展已启用' }); return; }
        const rid = ++seq;
        const timeout = Number(msg.timeout) > 0 ? Number(msg.timeout) : 120000;
        const timer = setTimeout(() => { if (pending.has(rid)) { pending.delete(rid); conn.send({ id: msg.id, ok: false, error: '命令执行超时（' + timeout + ' ms）' }); } }, timeout);
        pending.set(rid, { agent: conn, agentId: msg.id, timer: timer });
        ext.send({ type: 'cmd', id: rid, action: msg.action, params: msg.params || {}, agent: conn.agentId || 'default' });
    };
});

setInterval(() => {
    if (ext && !ext.closed) ext.send({ type: 'ping', t: Date.now() });
    for (const a of agents) { if (!a.closed) a.send({ type: 'ping', t: Date.now() }); }
}, 20000);

server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') { log('port in use, exit'); process.exit(0); }
    log('server error', String(e));
    process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => { log('relay listening on 127.0.0.1:' + PORT + ' pid=' + process.pid); });
process.on('SIGTERM', () => { try { server.close(); } catch (e) {} process.exit(0); });
