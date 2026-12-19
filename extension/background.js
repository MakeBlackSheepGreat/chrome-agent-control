'use strict';
// Chrome/Edge Agent Control - MV3 service worker
// 常驻后台：主动连接本机 relay(127.0.0.1:9333)，接收 Agent 指令并在浏览器内执行。
const RELAY = 'ws://127.0.0.1:9333';
try { importScripts('token.js'); } catch (e) {}
const TOKEN = (typeof self !== 'undefined' && self.EDGE_CONTROL_TOKEN) ? self.EDGE_CONTROL_TOKEN : '__RELAY_TOKEN__';
const VERSION = '1.3.0';
let ws = null;
let connectedAt = 0;
let lastError = '';
let reconnectDelay = 800;
let eventQueue = [];
// —— 与用户协作：用户活动检测 + Agent 自己打开的标签记录 ——
const USER_GRACE_MS = 8000;
let lastUserActivity = 0;          // 用户最近一次真实输入的时间戳
let lastUserActivityTabId = null;  // 发生输入的标签页
let selfActingUntil = 0;           // Agent 自己通过调试器派发真实输入的时间窗口（窗口内的活动不算用户操作）
let agentTabs = new Set();         // 本扩展 open 出来的标签页（Agent 自己的工作区）
chrome.storage.session.get('agentTabs').then(function (r) { if (r && Array.isArray(r.agentTabs)) { r.agentTabs.forEach(function (id) { agentTabs.add(Number(id)); }); } }).catch(function () {});
function markAgentTab(tabId, isAgent) { if (isAgent) agentTabs.add(Number(tabId)); else agentTabs.delete(Number(tabId)); try { chrome.storage.session.set({ agentTabs: Array.from(agentTabs) }); } catch (e) {} }
function userBusyOn(tabId) { return lastUserActivityTabId === Number(tabId) && (Date.now() - lastUserActivity) < USER_GRACE_MS; }

function log() { try { console.log.apply(console, arguments); } catch (e) {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    try { ws = new WebSocket(RELAY + '/ext?token=' + TOKEN); } catch (e) { lastError = String(e); scheduleReconnect(); return; }
    ws.onopen = function () { connectedAt = Date.now(); lastError = ''; reconnectDelay = 800; log('[edge-control] relay connected'); while (eventQueue.length) { try { ws.send(JSON.stringify(eventQueue.shift())); } catch (e) { break; } } };
    ws.onmessage = function (ev) {
        let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.type === 'ping') { send({ type: 'pong', t: msg.t }); return; }
        if (msg.type === 'cmd') { handleCommand(msg); return; }
    };
    ws.onclose = function () { ws = null; scheduleReconnect(); };
    ws.onerror = function () { lastError = 'websocket error'; };
}
function scheduleReconnect() { setTimeout(connect, reconnectDelay); reconnectDelay = Math.min(reconnectDelay * 1.5, 5000); }
function send(obj) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); return true; } catch (e) {} } return false; }
// 扩展主动向 relay 推送事件（全双工方向：扩展 -> Agent）；WS 未就绪时入队，连接恢复后补发。
function sendEvent(name, data) {
    const evt = { type: 'event', event: name, data: data, ts: Date.now() };
    if (!send(evt)) { eventQueue.push(evt); if (eventQueue.length > 300) eventQueue.shift(); }
}

// 多 Agent 并发：同一标签页的命令串行排队，不同标签页互不阻塞；无 tabId 的只读命令直通。
const tabQueues = new Map();
function enqueue(key, fn) {
    const prev = tabQueues.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(function () {}, function () {});
    tabQueues.set(key, tail);
    tail.then(function () { if (tabQueues.get(key) === tail) tabQueues.delete(key); });
    return run;
}
const NO_QUEUE = { ping: 1, tabs: 1, active: 1, watchers: 1, lease_status: 1 };
async function handleCommand(msg) {
    const params = msg.params || {};
    const agent = msg.agent || 'default';
    try {
        const hasTab = params.tabId !== undefined && params.tabId !== null && params.tabId !== '';
        const key = hasTab ? ('tab:' + params.tabId) : (NO_QUEUE[msg.action] ? null : 'global');
        const result = key ? await enqueue(key, function () { return dispatch(msg.action, params, agent); }) : await dispatch(msg.action, params, agent);
        send({ id: msg.id, ok: true, result: result === undefined ? null : result });
    } catch (e) {
        send({ id: msg.id, ok: false, error: String(e && e.message ? e.message : e) });
    }
}

async function getTab(tabId) {
    if (tabId !== undefined && tabId !== null && tabId !== '') {
        try { return await chrome.tabs.get(Number(tabId)); } catch (e) { throw new Error('找不到标签页 ' + tabId); }
    }
    let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tabs.length) tabs = await chrome.tabs.query({ active: true });
    if (!tabs.length) throw new Error('没有活动标签页');
    return tabs[0];
}
function tabInfo(t) {
    return { id: t.id, windowId: t.windowId, index: t.index, active: t.active, pinned: t.pinned, title: t.title, url: t.url, status: t.status, audible: t.audible, incognito: t.incognito };
}
async function exec(tabId, func, args, frameId) {
    let res;
    const target = { tabId: Number(tabId), allFrames: false };
    if (frameId !== undefined && frameId !== null && frameId !== '') target.frameIds = [Number(frameId)];
    try {
        res = await chrome.scripting.executeScript({ target: target, func: func, args: args || [] });
    } catch (e) {
        throw new Error('页面脚本注入失败（可能是 edge:// 等受保护页面、错误页、已消失的 iframe，或页面尚未加载）: ' + (e && e.message ? e.message : e));
    }
    if (!res || !res.length) return undefined;
    return res[0].result;
}
async function withDebugger(tabId, fn) {
    const target = { tabId: Number(tabId) };
    let attached = false;
    try {
        await chrome.debugger.attach(target, '1.3');
        attached = true;
    } catch (e) {
        throw new Error('chrome.debugger 附加失败（标签页可能已打开 DevTools 或属于受保护页面）: ' + (e && e.message ? e.message : e));
    }
    try {
        return await fn(function (method, params) {
            // Agent 自己派发的真实输入会触发页面的 trusted 事件，这里打标避免误判为用户操作
            selfActingUntil = Math.max(selfActingUntil, Date.now() + 1500);
            return chrome.debugger.sendCommand(target, method, params || {});
        });
    } finally {
        if (attached) { try { await chrome.debugger.detach(target); } catch (e) {} }
    }
}

async function realClick(tabId, selector, index) {
    return await withDebugger(tabId, async function (sendCmd) {
        const expr = '(() => { const els = document.querySelectorAll(' + JSON.stringify(selector) + '); const el = els[' + Number(index || 0) + ']; if (!el) return null; el.scrollIntoView({block:"center", inline:"center", behavior:"instant"}); const r = el.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2, w: r.width, h: r.height, tag: el.tagName, text: (el.innerText || el.value || "").trim().slice(0,60) }; })()';
        const ev = await sendCmd('Runtime.evaluate', { expression: expr, returnByValue: true });
        const rect = ev.result && ev.result.value;
        if (!rect) throw new Error('找不到元素: ' + selector);
        if (!rect.w || !rect.h) throw new Error('元素不可见（宽高为 0）: ' + selector);
        const base = { x: rect.x, y: rect.y, button: 'left', clickCount: 1 };
        await sendCmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
        await sendCmd('Input.dispatchMouseEvent', Object.assign({ type: 'mousePressed' }, base));
        await sendCmd('Input.dispatchMouseEvent', Object.assign({ type: 'mouseReleased' }, base));
        return { ok: true, real: true, tag: String(rect.tag).toLowerCase(), text: rect.text };
    });
}

const KEY_DEFS = {
    Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', vk: 9 },
    Escape: { key: 'Escape', code: 'Escape', vk: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    Delete: { key: 'Delete', code: 'Delete', vk: 46 },
    Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    Home: { key: 'Home', code: 'Home', vk: 36 },
    End: { key: 'End', code: 'End', vk: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
    F5: { key: 'F5', code: 'F5', vk: 116 }
};

// 页面内常驻监听器：在隔离世界运行，把 DOM 变化与用户交互通过 chrome.runtime.sendMessage 主动推回扩展。
function pageWatcher(opts) {
    const KEY = '__edgeControlWatcher__';
    if (window[KEY] && typeof window[KEY].stop === 'function') { try { window[KEY].stop(); } catch (e) {} }
    const tabId = opts.tabId;
    const events = opts.events || ['dom', 'click', 'input', 'submit'];
    let stopped = false;
    const cleaners = [];
    function emit(name, data) {
        if (stopped) return;
        try { chrome.runtime.sendMessage({ source: 'edge-control-page', event: name, tabId: tabId, data: data }); } catch (e) {}
    }
    function describe(el) {
        if (!el || !el.tagName) return '';
        let s = el.tagName.toLowerCase();
        if (el.id) s += '#' + el.id;
        if (el.className && typeof el.className === 'string' && el.className.trim()) s += '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.');
        const txt = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
        return txt ? s + ' "' + txt + '"' : s;
    }
    if (events.indexOf('click') >= 0) {
        const onClick = function (e) { emit('page_click', { target: describe(e.target), x: e.clientX, y: e.clientY, trusted: e.isTrusted, url: location.href }); };
        document.addEventListener('click', onClick, true);
        cleaners.push(function () { document.removeEventListener('click', onClick, true); });
    }
    if (events.indexOf('input') >= 0) {
        let inputTimer = null; let lastEl = null;
        const onInput = function (e) { lastEl = e.target; if (inputTimer) return; inputTimer = setTimeout(function () { inputTimer = null; emit('page_input', { target: describe(lastEl), value: String(lastEl && lastEl.value !== undefined ? lastEl.value : '').slice(0, 300), url: location.href }); }, 250); };
        document.addEventListener('input', onInput, true);
        cleaners.push(function () { document.removeEventListener('input', onInput, true); if (inputTimer) clearTimeout(inputTimer); });
    }
    if (events.indexOf('submit') >= 0) {
        const onSubmit = function (e) { emit('page_submit', { target: describe(e.target), url: location.href }); };
        document.addEventListener('submit', onSubmit, true);
        cleaners.push(function () { document.removeEventListener('submit', onSubmit, true); });
    }
    if (events.indexOf('keydown') >= 0) {
        const onKey = function (e) { emit('page_key', { key: e.key, target: describe(e.target), trusted: e.isTrusted }); };
        document.addEventListener('keydown', onKey, true);
        cleaners.push(function () { document.removeEventListener('keydown', onKey, true); });
    }
    let mo = null;
    if (events.indexOf('dom') >= 0) {
        const startObserve = function () {
            if (stopped) return;
            const root = opts.selector ? document.querySelector(opts.selector) : document.documentElement;
            if (!root) { setTimeout(startObserve, 300); return; }
            // 每批 MutationObserver 回调即时推送（不再用 setTimeout 聚合：后台标签页的定时器会被浏览器节流到 1 秒以上）
            mo = new MutationObserver(function (muts) {
                if (stopped) return;
                let added = 0, removed = 0, changed = 0;
                for (const m of muts) { if (m.type === 'childList') { added += m.addedNodes.length; removed += m.removedNodes.length; } else { changed++; } }
                if (added + removed + changed === 0) return;
                emit('page_dom', { added: added, removed: removed, changed: changed, title: document.title, url: location.href, textLength: document.body ? (document.body.innerText || '').length : 0 });
            });
            mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
            emit('page_watch_ready', { selector: opts.selector || null, url: location.href, title: document.title, events: events });
        };
        startObserve();
    } else {
        emit('page_watch_ready', { selector: opts.selector || null, url: location.href, title: document.title, events: events });
    }
    const hb = setInterval(function () { emit('page_heartbeat', { url: location.href, title: document.title }); }, 15000);
    window[KEY] = { stop: function () { stopped = true; if (mo) { try { mo.disconnect(); } catch (e) {} } clearInterval(hb); cleaners.forEach(function (f) { try { f(); } catch (e) {} }); } };
}

async function injectWatcher(tabId, cfg) {
    const opts = { tabId: Number(tabId), selector: cfg.selector || null, events: (cfg.events && cfg.events.length) ? cfg.events : ['dom', 'click', 'input', 'submit'] };
    try { await chrome.scripting.executeScript({ target: { tabId: Number(tabId), allFrames: false }, func: pageWatcher, args: [opts] }); }
    catch (e) { throw new Error('注入页面监听失败（受保护页面或页面未加载）: ' + (e && e.message ? e.message : e)); }
}
async function getWatchers() { try { const r = await chrome.storage.session.get('watchers'); return (r && r.watchers) || {}; } catch (e) { return {}; } }
async function setWatchers(list) { try { await chrome.storage.session.set({ watchers: list }); } catch (e) {} }

// 多 Agent 协作：每个标签页可被某个 Agent 独占租用（lease）。未租用的标签页保持原有行为。
const leases = new Map();
const WRITE_ACTIONS = { click: 1, fill: 1, type: 1, key: 1, scroll: 1, nav: 1, reload: 1, back: 1, forward: 1, activate: 1, close: 1, watch_start: 1, watch_stop: 1 };
function leaseHolder(tabId) {
    const l = leases.get(Number(tabId));
    if (!l) return null;
    if (l.expires <= Date.now()) { leases.delete(Number(tabId)); return null; }
    return l;
}

// ===== 油猴脚本（Userscript）支持 =====
const US_KEY = 'userscripts';
const US_NAME = 'Chrome浏览器通用的Agent操控插件';
async function usLoad() { try { const r = await chrome.storage.local.get(US_KEY); return Array.isArray(r[US_KEY]) ? r[US_KEY] : []; } catch (e) { return []; } }
async function usSave(list) { await chrome.storage.local.set({ [US_KEY]: list }); }
let usApiBroken = false;
function usAvailable() { return !!(chrome.userScripts && chrome.userScripts.register); }
function usEsc(s) { return String(s).replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'); }
function usPatternToRegex(p) {
    const m = String(p).match(/^(\*|https?|file|ftp):\/\/([^/]+)(\/.*)$/);
    if (!m) return null;
    const scheme = m[1] === '*' ? 'https?' : usEsc(m[1]);
    let host;
    if (m[2] === '*') host = '[^/]+';
    else if (m[2].indexOf('*.') === 0) host = '(?:[^/]+\\.)?' + usEsc(m[2].slice(2));
    else host = usEsc(m[2]);
    const path = m[3].split('*').map(usEsc).join('.*');
    try { return new RegExp('^' + scheme + '://' + host + '(?::\\d+)?' + path + '$'); } catch (e) { return null; }
}
function usUrlMatches(s, url) {
    const inc = usPatterns((s.matches || []).concat(s.includes || []));
    const exc = usPatterns(s.excludes || []);
    let ok = false;
    for (const p of inc) { const re = usPatternToRegex(p); if (re && re.test(url)) { ok = true; break; } }
    if (!ok) return false;
    for (const p of exc) { const re = usPatternToRegex(p); if (re && re.test(url)) return false; }
    return true;
}
function usRunAt(v) {
    if (v === 'document-start') return 'document_start';
    if (v === 'document-end') return 'document_end';
    return 'document_idle';
}
function usPatterns(list) {
    const out = [];
    for (const p of list || []) {
        if (typeof p !== 'string') continue;
        if (/^(\*|https?|file|ftp):\/\/[^/\s]+\//.test(p)) out.push(p);
    }
    return Array.from(new Set(out));
}
function parseUserscript(code) {
    const m = code.match(/\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/);
    if (!m) throw new Error('不是有效的油猴脚本：缺少 ==UserScript== 元数据块');
    const meta = { name: '', namespace: '', version: '', description: '', matches: [], includes: [], excludes: [], runAt: 'document-idle', grants: [], requires: [] };
    for (const raw of m[1].split(/\r?\n/)) {
        const line = raw.replace(/^\s*\/\/\s?/, '').trim();
        const mm = line.match(/^@(\S+)\s+(.+)$/);
        if (!mm) continue;
        const key = mm[1], val = mm[2].trim();
        if (key === 'name') meta.name = meta.name || val;
        else if (key === 'namespace') meta.namespace = val;
        else if (key === 'version') meta.version = val;
        else if (key === 'description') meta.description = meta.description || val;
        else if (key === 'match') meta.matches.push(val);
        else if (key === 'include') meta.includes.push(val);
        else if (key === 'exclude' || key === 'exclude-match') meta.excludes.push(val);
        else if (key === 'run-at') meta.runAt = val;
        else if (key === 'grant') meta.grants.push(val);
        else if (key === 'require') meta.requires.push(val);
    }
    if (!meta.name) throw new Error('油猴脚本缺少 @name');
    return meta;
}
async function usId(meta) {
    const data = new TextEncoder().encode((meta.namespace || '') + '|' + meta.name);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash)).slice(0, 8).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}
function usBrief(s) {
    return { id: s.id, name: s.name, namespace: s.namespace || '', version: s.version || '', description: s.description || '', matches: s.matches || [], includes: s.includes || [], excludes: s.excludes || [], runAt: s.runAt || 'document-idle', grants: s.grants || [], requires: s.requires || [], enabled: s.enabled !== false, codeLength: (s.code || '').length, installedAt: s.installedAt || null, updatedAt: s.updatedAt || null };
}
function usBuildCode(script) {
    const info = JSON.stringify({ script: { name: script.name, namespace: script.namespace || '', version: script.version || '', description: script.description || '', matches: script.matches || [], grant: script.grants || [], runAt: script.runAt || 'document-idle' }, scriptHandler: US_NAME, version: '1.3.0' });
    const lines = [
        '(function () {',
        '  if (window.__ec_us_' + script.id + '__) return;',
        '  window.__ec_us_' + script.id + '__ = true;',
        '  var __ecPrefix = "__ec_us_' + script.id + '__";',
        '  var unsafeWindow = window;',
        '  function GM_getValue(k, d) { try { var v = localStorage.getItem(__ecPrefix + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } }',
        '  function GM_setValue(k, v) { try { localStorage.setItem(__ecPrefix + k, JSON.stringify(v)); } catch (e) {} }',
        '  function GM_deleteValue(k) { try { localStorage.removeItem(__ecPrefix + k); } catch (e) {} }',
        '  function GM_listValues() { var out = []; for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(__ecPrefix) === 0) out.push(k.slice(__ecPrefix.length)); } return out; }',
        '  function GM_addStyle(css) { var s = document.createElement("style"); s.textContent = css; (document.head || document.documentElement).appendChild(s); return s; }',
        '  function GM_log() { try { console.log.apply(console, arguments); } catch (e) {} }',
        '  function GM_xmlhttpRequest(d) { var init = { method: d.method || "GET", headers: d.headers || {} }; if (d.data !== undefined) init.body = d.data; fetch(d.url, init).then(function (r) { return r.text().then(function (t) { if (d.onload) d.onload({ status: r.status, statusText: r.statusText, responseText: t, response: t, finalUrl: r.url }); }); }).catch(function (e) { if (d.onerror) d.onerror(e); }); }',
        '  function GM_setClipboard(t) { try { if (navigator.clipboard) navigator.clipboard.writeText(t); } catch (e) {} }',
        '  function GM_openInTab(url) { return window.open(url, "_blank"); }',
        '  function GM_notification(o) { try { if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification(o.title || "", { body: o.text || "" }); } catch (e) {} }',
        '  var GM_info = ' + info + ';',
        '  var GM = { info: GM_info };',
        '  try {',
    ];
    return lines.join('\n') + '\n' + (script.requiresCode || '') + '\n' + script.code + '\n  } catch (e) { console.error("[userscript]", ' + JSON.stringify(script.name) + ', e); }\n})();';
}
async function usSync() {
    const total = (await usLoad()).length;
    if (!usAvailable()) { usApiBroken = true; return { ok: false, mode: 'debugger-fallback', registered: 0, total: total, note: 'chrome.userScripts 不可用，改用页面加载完成时经 chrome.debugger 注入（无需开启「允许用户脚本」开关）' }; }
    let existing = [];
    try { existing = await chrome.userScripts.getScripts(); } catch (e) { usApiBroken = true; return { ok: false, mode: 'debugger-fallback', registered: 0, total: total, note: 'userScripts API 调用失败，改用 debugger 回退注入: ' + (e && e.message ? e.message : e) }; }
    usApiBroken = false;
    const ids = existing.map(function (s) { return s.id; }).filter(function (id) { return id.indexOf('ec_') === 0; });
    if (ids.length) { try { await chrome.userScripts.unregister({ ids: ids }); } catch (e) {} }
    const list = await usLoad();
    const regs = [];
    for (const s of list) {
        if (!s.enabled) continue;
        const matches = usPatterns(s.matches.concat(s.includes || []));
        if (!matches.length) continue;
        const excludes = usPatterns(s.excludes);
        const reg = { id: 'ec_' + s.id, matches: matches, js: [{ code: usBuildCode(s) }], runAt: usRunAt(s.runAt), world: 'MAIN', allFrames: false };
        if (excludes.length) reg.excludeMatches = excludes;
        regs.push(reg);
    }
    try { if (regs.length) await chrome.userScripts.register(regs); }
    catch (e) { usApiBroken = true; return { ok: false, mode: 'debugger-fallback', registered: 0, total: total, note: 'userScripts.register 失败，改用 debugger 回退注入: ' + (e && e.message ? e.message : e) }; }
    return { ok: true, mode: 'userScripts-api', registered: regs.length, total: list.length };
}

// 回退注入：当浏览器未开放 userScripts API 时，在页面加载完成后经 chrome.debugger 在页面上下文执行匹配脚本。
async function usFallbackInject(tabId, url) {
    if (!url || !/^https?:\/\//.test(url)) return;
    if (usAvailable() && !usApiBroken) return;
    const list = await usLoad();
    const codes = [];
    for (const s of list) {
        if (!s.enabled) continue;
        if (!usUrlMatches(s, url)) continue;
        codes.push(usBuildCode(s));
    }
    if (!codes.length) return;
    try {
        await withDebugger(tabId, async function (sendCmd) {
            await sendCmd('Runtime.evaluate', { expression: codes.join(';\n'), awaitPromise: false, returnByValue: false });
        });
        log('userscript fallback injected into tab ' + tabId + ' (' + codes.length + ' scripts)');
    } catch (e) { log('userscript fallback inject failed: ' + (e && e.message ? e.message : e)); }
}

async function dispatch(action, p, agent) {
    agent = agent || 'default';
    if (WRITE_ACTIONS[action]) {
        const t = await getTab(p.tabId);
        // —— 与用户协作：默认不碰用户原有标签；用户正在操作的标签一律让行 ——
        if (!agentTabs.has(Number(t.id)) && p.allowUserTab !== true) {
            throw new Error('协作保护：标签页 [' + t.id + '] 是用户原有的标签，不是 Agent 用 open 打开的工作标签，默认不执行写操作。请改用自己 open 的标签；若任务确实需要操作用户当前页面，请先向用户说明将要做什么并得到确认，再加 --allow-user-tab。需要用户亲自完成的步骤（登录/验证码/确认等）请直接请用户操作。');
        }
        if (userBusyOn(t.id)) {
            throw new Error('协作让行：用户刚刚（' + Math.max(1, Math.round((Date.now() - lastUserActivity) / 1000)) + ' 秒前）在标签页 [' + t.id + '] 上操作，Agent 暂不写入。请等待几秒后再试，或直接请用户完成当前操作。');
        }
        if (action === 'activate' && (Date.now() - lastUserActivity) < 2500) {
            throw new Error('协作让行：用户正在操作浏览器，暂不切换标签/抢占焦点。请稍后再试，或请用户自行切换。');
        }
        const holder = leaseHolder(t.id);
        if (holder && holder.agent !== agent) {
            throw new Error('标签页 [' + t.id + '] 已被 Agent "' + holder.agent + '" 租用（剩余 ' + Math.ceil((holder.expires - Date.now()) / 1000) + ' 秒）；请操作自己的标签页，或等待租约释放/过期');
        }
        p = Object.assign({}, p, { tabId: t.id });
    }
    switch (action) {
        case 'ping':
            return { name: 'Chrome浏览器通用的Agent操控插件', version: VERSION, now: Date.now(), tabs: (await chrome.tabs.query({})).length };
        case 'tabs': {
            const tabs = await chrome.tabs.query({});
            const now = Date.now();
            return { tabs: tabs.map(function (t) { return Object.assign(tabInfo(t), { agentOpened: agentTabs.has(Number(t.id)), userBusy: userBusyOn(t.id) }); }), lastUserActivityAgoMs: lastUserActivity ? now - lastUserActivity : null };
        }
        case 'active': {
            const t = await getTab();
            return { tab: tabInfo(t) };
        }
        case 'open': {
            if (!p.url) throw new Error('缺少 url');
            // 协作原则：默认后台打开，不抢用户当前视野与焦点；只有显式 active:true 才切到前台。
            const foreground = p.active === true;
            if (foreground && (Date.now() - lastUserActivity) < 3000) throw new Error('协作让行：用户正在操作浏览器，暂不抢占前台。请先后台打开（默认），或等用户停手后再用 activate。');
            let t;
            if (p.newWindow) { const w = await chrome.windows.create({ url: p.url, focused: foreground }); t = w.tabs[0]; }
            else { t = await chrome.tabs.create({ url: p.url, active: foreground, windowId: p.windowId }); }
            markAgentTab(t.id, true);
            return { tab: tabInfo(t), foreground: foreground };
        }
        case 'nav': {
            const t = await getTab(p.tabId);
            const oldUrl = t.url;
            await chrome.tabs.update(t.id, { url: p.url });
            if (p.wait === false) return { tabId: t.id, url: p.url };
            const start = Date.now(); const timeout = p.timeout || 30000; let cur = t;
            await sleep(300);
            while (Date.now() - start < timeout) {
                try { cur = await chrome.tabs.get(t.id); } catch (e) { throw new Error('标签页已关闭'); }
                if (cur.status === 'complete' && (cur.url !== oldUrl || cur.url === p.url)) break;
                await sleep(250);
            }
            return tabInfo(cur);
        }
        case 'reload': {
            const t = await getTab(p.tabId);
            await chrome.tabs.reload(t.id, p.bypassCache ? { bypassCache: true } : {});
            const start = Date.now(); let cur = t; await sleep(400);
            while (Date.now() - start < (p.timeout || 30000)) {
                try { cur = await chrome.tabs.get(t.id); } catch (e) { throw new Error('标签页已关闭'); }
                if (cur.status === 'complete') break;
                await sleep(250);
            }
            return tabInfo(cur);
        }
        case 'back': { const t = await getTab(p.tabId); await chrome.tabs.goBack(t.id); await sleep(500); return tabInfo(await chrome.tabs.get(t.id)); }
        case 'forward': { const t = await getTab(p.tabId); await chrome.tabs.goForward(t.id); await sleep(500); return tabInfo(await chrome.tabs.get(t.id)); }
        case 'activate': {
            const t = await getTab(p.tabId);
            await chrome.tabs.update(t.id, { active: true });
            await chrome.windows.update(t.windowId, { focused: true });
            return tabInfo(await chrome.tabs.get(t.id));
        }
        case 'close': {
            const t = await getTab(p.tabId);
            await chrome.tabs.remove(t.id);
            leases.delete(t.id);
            markAgentTab(t.id, false);
            return { closed: t.id, title: t.title, url: t.url };
        }
        case 'text': {
            const t = await getTab(p.tabId);
            const txt = await exec(t.id, function (sel) { const el = sel ? document.querySelector(sel) : document.body; return el ? (el.innerText || el.textContent || '') : null; }, [p.selector || null], p.frameId);
            if (txt === null) throw new Error('找不到元素: ' + p.selector);
            return { text: txt, tabId: t.id, title: t.title, url: t.url };
        }
        case 'html': {
            const t = await getTab(p.tabId);
            const h = await exec(t.id, function (sel) { const el = sel ? document.querySelector(sel) : document.documentElement; return el ? el.outerHTML : null; }, [p.selector || null], p.frameId);
            if (h === null) throw new Error('找不到元素: ' + p.selector);
            return { html: h, tabId: t.id };
        }
        case 'query': {
            const t = await getTab(p.tabId);
            const items = await exec(t.id, function (sel, idx) {
                const els = Array.from(document.querySelectorAll(sel));
                const start = idx || 0;
                return els.slice(start, start + 60).map(function (el, i) {
                    const r = el.getBoundingClientRect();
                    return { index: start + i, tag: el.tagName.toLowerCase(), id: el.id || '', className: typeof el.className === 'string' ? el.className.slice(0, 120) : '', text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 120), value: el.value !== undefined ? String(el.value).slice(0, 120) : undefined, href: el.href || undefined, rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }, visible: r.width > 0 && r.height > 0 };
                });
            }, [p.selector, p.index || 0], p.frameId);
            return { count: items.length, items: items, tabId: t.id };
        }
        case 'click': {
            const t = await getTab(p.tabId);
            if (p.real) return await realClick(t.id, p.selector, p.index || 0);
            return await exec(t.id, function (sel, idx) {
                const els = document.querySelectorAll(sel); const el = els[idx];
                if (!el) return { ok: false, error: '找不到元素: ' + sel + (idx ? '（序号 ' + idx + '）' : '') };
                el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                if (el.disabled) return { ok: false, error: '元素处于 disabled 状态' };
                el.click();
                return { ok: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 80) };
            }, [p.selector, p.index || 0], p.frameId);
        }
        case 'fill': {
            const t = await getTab(p.tabId);
            return await exec(t.id, function (sel, idx, text) {
                const els = document.querySelectorAll(sel); const el = els[idx];
                if (!el) return { ok: false, error: '找不到元素: ' + sel };
                el.scrollIntoView({ block: 'center', behavior: 'instant' });
                el.focus();
                const tag = el.tagName.toLowerCase();
                if (tag === 'input' || tag === 'textarea') {
                    if (el.type === 'checkbox' || el.type === 'radio') { el.checked = text !== 'false' && text !== '' && text !== '0'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return { ok: true, value: String(el.checked) }; }
                    if (el.type === 'file') return { ok: false, error: '文件上传输入框不能用 fill，请用 CDP DOM.setFileInputFiles' };
                    const proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
                    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                    desc.set.call(el, text);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    return { ok: true, value: el.value };
                }
                if (el.isContentEditable) { el.innerText = text; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })); return { ok: true, value: el.innerText }; }
                return { ok: false, error: '元素不支持 fill: ' + tag };
            }, [p.selector, p.index || 0, p.text === undefined ? '' : String(p.text)], p.frameId);
        }
        case 'type': {
            const t = await getTab(p.tabId);
            if (p.selector) {
                const ok = await exec(t.id, function (sel) { const el = document.querySelector(sel); if (!el) return false; el.focus(); if (el.select) el.select(); return true; }, [p.selector], p.frameId);
                if (!ok) throw new Error('找不到元素: ' + p.selector);
            }
            return await withDebugger(t.id, async function (sendCmd) { await sendCmd('Input.insertText', { text: String(p.text === undefined ? '' : p.text) }); return { ok: true, typed: String(p.text || '').length }; });
        }
        case 'key': {
            const t = await getTab(p.tabId);
            const k = KEY_DEFS[p.key]; if (!k) throw new Error('不支持的按键: ' + p.key + '，可用: ' + Object.keys(KEY_DEFS).join('/'));
            if (p.selector) {
                const ok = await exec(t.id, function (sel) { const el = document.querySelector(sel); if (!el) return false; el.focus(); return true; }, [p.selector], p.frameId);
                if (!ok) throw new Error('找不到元素: ' + p.selector);
            }
            return await withDebugger(t.id, async function (sendCmd) {
                const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
                const down = Object.assign({ type: k.text ? 'keyDown' : 'rawKeyDown' }, base); if (k.text) down.text = k.text;
                await sendCmd('Input.dispatchKeyEvent', down);
                await sendCmd('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
                return { ok: true, key: p.key };
            });
        }
        case 'scroll': {
            const t = await getTab(p.tabId);
            return await exec(t.id, function (sel, by, x, y) {
                if (sel) { const el = document.querySelector(sel); if (!el) return { ok: false, error: '找不到元素: ' + sel }; el.scrollIntoView({ block: 'center', behavior: 'instant' }); return { ok: true, y: window.scrollY }; }
                if (x !== null || y !== null) window.scrollTo(x === null ? window.scrollX : x, y === null ? window.scrollY : y); else window.scrollBy(0, by);
                return { ok: true, x: window.scrollX, y: window.scrollY };
            }, [p.selector || null, p.by === undefined ? 600 : p.by, p.x === undefined ? null : p.x, p.y === undefined ? null : p.y], p.frameId);
        }
        case 'wait': {
            const t = await getTab(p.tabId);
            const start = Date.now(); const timeout = p.timeout || 15000;
            for (;;) {
                let found = false;
                try { found = await exec(t.id, function (sel) { return !!document.querySelector(sel); }, [p.selector], p.frameId); } catch (e) { if (Date.now() - start > timeout) throw e; }
                if (found) return { ok: true, ms: Date.now() - start, selector: p.selector };
                if (Date.now() - start > timeout) throw new Error('等待超时（' + timeout + ' ms）: ' + p.selector);
                await sleep(200);
            }
        }
        case 'shot': {
            const t = await getTab(p.tabId);
            const format = p.format === 'jpeg' ? 'jpeg' : 'png';
            try {
                return await withDebugger(t.id, async function (sendCmd) {
                    const params = { format: format, fromSurface: true };
                    if (p.full) {
                        const m = await sendCmd('Page.getLayoutMetrics', {});
                        const cs = m.cssContentSize || m.contentSize;
                        params.captureBeyondViewport = true;
                        params.clip = { x: 0, y: 0, width: cs.width, height: cs.height, scale: 1 };
                    }
                    const r = await sendCmd('Page.captureScreenshot', params);
                    return { dataUrl: 'data:image/' + format + ';base64,' + r.data, tabId: t.id, full: !!p.full, title: t.title, url: t.url };
                });
            } catch (e) {
                if (p.full) throw e;
                const dataUrl = await chrome.tabs.captureVisibleTab(t.windowId, { format: format });
                return { dataUrl: dataUrl, tabId: t.id, full: false, title: t.title, url: t.url, fallback: true };
            }
        }
        case 'eval': {
            if (typeof p.code !== 'string') throw new Error('缺少 code');
            const t = await getTab(p.tabId);
            return await withDebugger(t.id, async function (sendCmd) {
                const r = await sendCmd('Runtime.evaluate', { expression: p.code, awaitPromise: true, returnByValue: true, userGesture: true });
                if (r.exceptionDetails) { const ex = r.exceptionDetails; throw new Error('页面 JS 异常: ' + (ex.exception && ex.exception.description ? ex.exception.description : ex.text)); }
                const ro = r.result || {};
                if (ro.type === 'undefined') return { type: 'undefined', value: null };
                if ('value' in ro) return { type: ro.type, value: ro.value };
                return { type: ro.type, value: null, description: ro.description || null, unserializableValue: ro.unserializableValue || null };
            });
        }
        case 'cdp': {
            if (!p.method) throw new Error('缺少 method');
            const t = await getTab(p.tabId);
            return await withDebugger(t.id, async function (sendCmd) { return await sendCmd(p.method, p.params || {}); });
        }
        case 'watch_start': {
            const t = await getTab(p.tabId);
            const events = Array.isArray(p.events) && p.events.length ? p.events : ['dom', 'click', 'input', 'submit'];
            const cfg = { selector: p.selector || null, events: events };
            const list = await getWatchers();
            list[t.id] = cfg;
            await setWatchers(list);
            await injectWatcher(t.id, cfg);
            return { ok: true, tabId: t.id, selector: cfg.selector, events: cfg.events, title: t.title, url: t.url };
        }
        case 'watch_stop': {
            const t = await getTab(p.tabId);
            const list = await getWatchers();
            delete list[t.id];
            await setWatchers(list);
            try { await exec(t.id, function () { if (window.__edgeControlWatcher__) { window.__edgeControlWatcher__.stop(); delete window.__edgeControlWatcher__; } return true; }, []); } catch (e) {}
            return { ok: true, tabId: t.id, stopped: true };
        }
        case 'watch_status': {
            return { watchers: await getWatchers() };
        }
        case 'lease_claim': {
            const t = await getTab(p.tabId);
            const ttl = Math.min(Math.max(Number(p.ttl) || 60000, 5000), 3600000);
            const cur = leaseHolder(t.id);
            if (cur && cur.agent !== agent) throw new Error('标签页 [' + t.id + '] 已被 Agent "' + cur.agent + '" 租用（剩余 ' + Math.ceil((cur.expires - Date.now()) / 1000) + ' 秒）');
            const expires = Date.now() + ttl;
            leases.set(t.id, { agent: agent, expires: expires });
            return { ok: true, tabId: t.id, agent: agent, ttl: ttl, expiresAt: expires, title: t.title, url: t.url };
        }
        case 'lease_release': {
            const t = await getTab(p.tabId);
            const cur = leaseHolder(t.id);
            if (cur && cur.agent !== agent) throw new Error('标签页 [' + t.id + '] 的租约属于 Agent "' + cur.agent + '"，不能由 "' + agent + '" 释放');
            leases.delete(t.id);
            return { ok: true, tabId: t.id, released: true };
        }
        case 'lease_status': {
            const now = Date.now(); const list = [];
            for (const [tabId, l] of leases) { if (l.expires <= now) { leases.delete(tabId); continue; } list.push({ tabId: Number(tabId), agent: l.agent, expiresAt: l.expires, remainingMs: l.expires - now }); }
            return { leases: list };
        }
        case 'userscript_status': {
            const list = await usLoad();
            let registered = [];
            let apiError = null;
            const apiAvailable = usAvailable();
            if (apiAvailable) { try { registered = (await chrome.userScripts.getScripts()).map(function (s) { return s.id; }); } catch (e) { apiError = e && e.message ? e.message : String(e); } }
            return { apiAvailable: apiAvailable, apiError: apiError, apiBroken: usApiBroken, mode: (apiAvailable && !apiError && !usApiBroken) ? 'userScripts-api' : 'debugger-fallback', registered: registered, total: list.length, scripts: list.map(usBrief) };
        }
        case 'userscript_list': {
            const list = await usLoad();
            return { scripts: list.map(usBrief) };
        }
        case 'userscript_get': {
            const list = await usLoad();
            const item = list.find(function (x) { return x.id === p.id; });
            if (!item) throw new Error('找不到油猴脚本: ' + p.id);
            return { id: item.id, name: item.name, version: item.version || '', code: item.code };
        }
        case 'userscript_install': {
            if (typeof p.code !== 'string' || !p.code.trim()) throw new Error('缺少脚本代码');
            const meta = parseUserscript(p.code);
            const allMatches = usPatterns(meta.matches.concat(meta.includes));
            if (!allMatches.length) throw new Error('脚本没有可用的 @match 或 @include 规则（支持 *://host/path 形式）');
            let requiresCode = '';
            for (const url of meta.requires) {
                if (!/^https?:\/\//.test(url)) continue;
                try {
                    const res = await fetch(url);
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    requiresCode += '\n// @require ' + url + '\n' + (await res.text()) + '\n';
                } catch (e) { throw new Error('@require 加载失败（' + url + '）: ' + (e && e.message ? e.message : e)); }
            }
            const id = await usId(meta);
            const list = await usLoad();
            const idx = list.findIndex(function (x) { return x.id === id; });
            const now = Date.now();
            const item = { id: id, name: meta.name, namespace: meta.namespace || '', version: meta.version || '', description: meta.description || '', matches: meta.matches, includes: meta.includes, excludes: meta.excludes, runAt: meta.runAt, grants: meta.grants, requires: meta.requires, requiresCode: requiresCode, code: p.code, enabled: p.enabled !== false, installedAt: idx >= 0 ? list[idx].installedAt : now, updatedAt: now };
            if (idx >= 0) list[idx] = item; else list.push(item);
            await usSave(list);
            let sync = null; let syncError = null;
            try { sync = await usSync(); } catch (e) { syncError = e && e.message ? e.message : String(e); }
            return { ok: true, id: id, name: item.name, version: item.version, matches: allMatches, runAt: usRunAt(item.runAt), enabled: item.enabled, requires: item.requires, sync: sync, syncError: syncError };
        }
        case 'userscript_remove': {
            if (!p.id) throw new Error('缺少脚本 id');
            const list = await usLoad();
            if (!list.some(function (x) { return x.id === p.id; })) throw new Error('找不到油猴脚本: ' + p.id);
            await usSave(list.filter(function (x) { return x.id !== p.id; }));
            let sync = null; let syncError = null;
            try { sync = await usSync(); } catch (e) { syncError = e && e.message ? e.message : String(e); }
            return { ok: true, removed: p.id, sync: sync, syncError: syncError };
        }
        case 'userscript_enable': {
            const list = await usLoad();
            const item = list.find(function (x) { return x.id === p.id; });
            if (!item) throw new Error('找不到油猴脚本: ' + p.id);
            item.enabled = p.enabled !== false;
            await usSave(list);
            let sync = null; let syncError = null;
            try { sync = await usSync(); } catch (e) { syncError = e && e.message ? e.message : String(e); }
            return { ok: true, id: item.id, enabled: item.enabled, sync: sync, syncError: syncError };
        }
        case 'frames': {
            const t = await getTab(p.tabId);
            let res;
            try {
                res = await chrome.scripting.executeScript({
                    target: { tabId: Number(t.id), allFrames: true },
                    func: function () {
                        return { url: location.href, title: document.title, isTop: window === window.top, nodes: document.querySelectorAll('*').length, inputs: document.querySelectorAll('input,textarea,select').length, buttons: document.querySelectorAll('button').length, textLen: document.body ? (document.body.innerText || '').length : 0 };
                    }
                });
            } catch (e) { throw new Error('枚举框架失败: ' + (e && e.message ? e.message : e)); }
            return { tabId: t.id, title: t.title, url: t.url, frames: res.map(function (r) { return Object.assign({ frameId: r.frameId }, r.result || {}); }) };
        }
        default:
            throw new Error('未知 action: ' + action);
    }
}

// 保活与重连
chrome.alarms.create('edge-control-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(function () { connect(); if (ws && ws.readyState === 1) send({ type: 'ping-ext', t: Date.now() }); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg && msg.type === 'status') { sendResponse({ version: VERSION, wsState: ws ? ws.readyState : -1, connectedAt: connectedAt, lastError: lastError, relay: RELAY, queuedEvents: eventQueue.length }); return true; }
    if (msg && msg.source === 'edge-control-user-activity') {
        if (Date.now() > selfActingUntil) {
            lastUserActivity = Date.now();
            if (sender && sender.tab) lastUserActivityTabId = sender.tab.id;
        }
        sendResponse({ ok: true });
        return true;
    }
    if (msg && msg.source === 'edge-control-page') {
        sendEvent(msg.event, Object.assign({ tabId: msg.tabId }, msg.data || {}));
        sendResponse({ ok: true });
        return true;
    }
});

// ---------- 全双工：扩展主动推送浏览器事件（Agent -> 扩展 走 cmd，扩展 -> Agent 走 event） ----------
function tabBrief(t) { return { tabId: t.id, windowId: t.windowId, title: t.title, url: t.url, active: t.active, status: t.status, pinned: t.pinned }; }
chrome.tabs.onCreated.addListener(function (t) { sendEvent('tab_created', tabBrief(t)); });
chrome.tabs.onRemoved.addListener(function (tabId, info) { markAgentTab(tabId, false); sendEvent('tab_removed', { tabId: tabId, windowId: info.windowId, isWindowClosing: info.isWindowClosing }); });
chrome.tabs.onActivated.addListener(function (info) { sendEvent('tab_activated', { tabId: info.tabId, windowId: info.windowId }); });
chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
    const keys = Object.keys(changeInfo).filter(function (k) { return k === 'status' || k === 'title' || k === 'url' || k === 'audible' || k === 'pinned'; });
    if (!keys.length) return;
    sendEvent('tab_updated', Object.assign({}, tabBrief(tab), { tabId: tabId, changed: keys }));
    if (changeInfo.status === 'complete') {
        getWatchers().then(function (list) {
            if (list && list[tabId]) injectWatcher(tabId, list[tabId]).catch(function () {});
        }).catch(function () {});
        usFallbackInject(tabId, tab.url || changeInfo.url || '').catch(function () {});
    }
});
chrome.windows.onFocusChanged.addListener(function (windowId) { sendEvent('window_focus', { windowId: windowId }); });
usSync().then(function (r) { log('userscripts synced: ' + JSON.stringify(r)); }).catch(function (e) { log('userscript sync skipped: ' + (e && e.message ? e.message : e)); });
connect();
