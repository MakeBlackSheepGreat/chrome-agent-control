// ==UserScript==
// @name         Chrome浏览器通用的Agent操控插件 · 油猴桥
// @namespace    chrome-agent-control.bridge
// @version      1.4.1
// @description  Tampermonkey 桥接脚本：连接本机 relay 127.0.0.1:9333，让油猴通道拥有与 MV3 扩展对齐的页面控制能力（读页面/点击/填写/按键/执行JS/事件推送/多标签/多Agent租约/用户协作）。
// @match        *://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_info
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @noframes
// ==/UserScript==

(function () {
    'use strict';
    var UW = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    var RELAY = 'ws://127.0.0.1:9333';
    var TOKEN = '__RELAY_TOKEN__';
    var VERSION = '__VERSION__';
    var TAB_KEY = '__ec_us_tabid__';
    var WS = (typeof WebSocket !== 'undefined') ? WebSocket : UW.WebSocket;

    function randomHex(n) { var a = new Uint8Array(n); (window.crypto || UW.crypto).getRandomValues(a); var s = ''; for (var i = 0; i < a.length; i++) s += a[i].toString(16).padStart(2, '0'); return s; }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    // 桥在 document-start 就连接 relay（大站点 / 后台标签的 load 可能很晚），依赖 DOM 的动作先等到 DOMContentLoaded
    function domReady(timeout) { return new Promise(function (resolve) { if (document.readyState !== 'loading') { resolve(true); return; } var done = false; function fin() { if (done) return; done = true; try { document.removeEventListener('DOMContentLoaded', fin); } catch (e) {} resolve(true); } document.addEventListener('DOMContentLoaded', fin); setTimeout(fin, timeout || 15000); }); }

    var tabId = null;
    try { tabId = sessionStorage.getItem(TAB_KEY); } catch (e) {}
    if (!tabId) { tabId = 'us-' + randomHex(6); try { sessionStorage.setItem(TAB_KEY, tabId); } catch (e) {} }

    var ws = null, reconnectDelay = 800, lastError = '';
    var handles = new Map();   // handleId -> GM_openInTab handle
    var bound = new Map();     // openedTabId -> handleId

    function send(obj) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); return true; } catch (e) {} } return false; }
    function sendEvent(name, data) { send({ type: 'event', event: name, data: Object.assign({ tabId: tabId }, data || {}), ts: Date.now() }); }

    function helloMsg() {
        var openToken = null; try { openToken = sessionStorage.getItem('__ec_us_opentoken__'); if (openToken) sessionStorage.removeItem('__ec_us_opentoken__'); } catch (e) {}
        return { type: 'hello', tabId: tabId, url: location.href, title: document.title, status: document.readyState === 'complete' ? 'complete' : 'loading', visibility: document.visibilityState, hasFocus: (typeof document.hasFocus === 'function') ? document.hasFocus() : false, version: VERSION, ua: navigator.userAgent, openToken: openToken };
    }
    function connect() {
        if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
        try { ws = new WS(RELAY + '/us?token=' + encodeURIComponent(TOKEN) + '&tab=' + encodeURIComponent(tabId)); }
        catch (e) { lastError = String(e); scheduleReconnect(); return; }
        ws.onopen = function () { reconnectDelay = 800; lastError = ''; send(helloMsg()); };
        ws.onmessage = function (ev) { var m; try { m = JSON.parse(ev.data); } catch (e) { return; } if (m.type === 'cmd') handleCmd(m); else if (m.type === 'ping') send({ type: 'pong', t: m.t }); };
        ws.onclose = function () { ws = null; scheduleReconnect(); };
        ws.onerror = function () { lastError = 'websocket error'; };
    }
    function scheduleReconnect() { setTimeout(connect, reconnectDelay); reconnectDelay = Math.min(reconnectDelay * 1.5, 5000); }

    // ---------- 标签状态与用户活动 ----------
    var lastReported = { url: location.href, title: document.title, status: document.readyState === 'complete' ? 'complete' : 'loading' };
    function reportTab(force) {
        var cur = { url: location.href, title: document.title, status: document.readyState === 'complete' ? 'complete' : 'loading' };
        var changed = [];
        if (cur.url !== lastReported.url) changed.push('url');
        if (cur.title !== lastReported.title) changed.push('title');
        if (cur.status !== lastReported.status) changed.push('status');
        if (!changed.length && !force) return;
        lastReported = cur;
        send({ type: 'tab_update', tabId: tabId, url: cur.url, title: cur.title, status: cur.status, changed: changed });
    }
    setInterval(function () { reportTab(false); }, 800);
    window.addEventListener('load', function () { reportTab(true); });
    window.addEventListener('focus', function () { send({ type: 'focus', tabId: tabId }); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') send({ type: 'focus', tabId: tabId }); });
    var lastActivity = 0;
    function activity(e) {
        if (e && e.isTrusted === false) return;
        var now = Date.now();
        if (now - lastActivity < 400) return;
        lastActivity = now;
        send({ type: 'activity', tabId: tabId, ts: now });
    }
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (t) { window.addEventListener(t, activity, { capture: true, passive: true }); });

    // ---------- 工具 ----------
    function frameDocs() { var out = [document]; var fs = document.querySelectorAll('iframe'); for (var i = 0; i < fs.length; i++) { var d = null; try { d = fs[i].contentDocument; } catch (e) { d = null; } out.push(d || null); } return out; }
    function getDoc(frameId) {
        if (frameId === undefined || frameId === null || frameId === '' || Number(frameId) === 0) return document;
        var docs = frameDocs(); var d = docs[Number(frameId)];
        if (d === undefined) throw new Error('找不到 frameId ' + frameId);
        if (d === null) throw new Error('frame ' + frameId + ' 是跨域 iframe，油猴通道无法访问其内部（仅支持同源 iframe）');
        return d;
    }
    function frameInfo(doc, frameId, isTop) {
        var nodes = doc.querySelectorAll('*').length;
        return { frameId: frameId, url: doc.location ? doc.location.href : '', title: doc.title || '', isTop: isTop, nodes: nodes, inputs: doc.querySelectorAll('input,textarea,select').length, buttons: doc.querySelectorAll('button').length, textLen: doc.body ? (doc.body.innerText || '').length : 0, accessible: true };
    }

    var watcher = null;
    function stopWatcher() { if (watcher) { try { watcher.stop(); } catch (e) {} watcher = null; } }
    function startWatcher(opts) {
        stopWatcher();
        var events = opts.events && opts.events.length ? opts.events : ['dom', 'click', 'input', 'submit'];
        var stopped = false; var cleaners = [];
        function emit(name, data) { if (stopped) return; sendEvent(name, data); }
        function describe(el) {
            if (!el || !el.tagName) return '';
            var s = el.tagName.toLowerCase();
            if (el.id) s += '#' + el.id;
            if (el.className && typeof el.className === 'string' && el.className.trim()) s += '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.');
            var txt = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
            return txt ? s + ' "' + txt + '"' : s;
        }
        if (events.indexOf('click') >= 0) { var onClick = function (e) { emit('page_click', { target: describe(e.target), x: e.clientX, y: e.clientY, trusted: e.isTrusted, url: location.href }); }; document.addEventListener('click', onClick, true); cleaners.push(function () { document.removeEventListener('click', onClick, true); }); }
        if (events.indexOf('input') >= 0) { var inputTimer = null, lastEl = null; var onInput = function (e) { lastEl = e.target; if (inputTimer) return; inputTimer = setTimeout(function () { inputTimer = null; emit('page_input', { target: describe(lastEl), value: String(lastEl && lastEl.value !== undefined ? lastEl.value : '').slice(0, 300), url: location.href }); }, 250); }; document.addEventListener('input', onInput, true); cleaners.push(function () { document.removeEventListener('input', onInput, true); if (inputTimer) clearTimeout(inputTimer); }); }
        if (events.indexOf('submit') >= 0) { var onSubmit = function (e) { emit('page_submit', { target: describe(e.target), url: location.href }); }; document.addEventListener('submit', onSubmit, true); cleaners.push(function () { document.removeEventListener('submit', onSubmit, true); }); }
        if (events.indexOf('keydown') >= 0) { var onKey = function (e) { emit('page_key', { key: e.key, target: describe(e.target), trusted: e.isTrusted }); }; document.addEventListener('keydown', onKey, true); cleaners.push(function () { document.removeEventListener('keydown', onKey, true); }); }
        var mo = null;
        if (events.indexOf('dom') >= 0) {
            var startObserve = function () {
                if (stopped) return;
                var root = opts.selector ? document.querySelector(opts.selector) : document.documentElement;
                if (!root) { setTimeout(startObserve, 300); return; }
                mo = new MutationObserver(function (muts) {
                    if (stopped) return;
                    var added = 0, removed = 0, changed = 0;
                    for (var i = 0; i < muts.length; i++) { var m = muts[i]; if (m.type === 'childList') { added += m.addedNodes.length; removed += m.removedNodes.length; } else changed++; }
                    if (added + removed + changed === 0) return;
                    emit('page_dom', { added: added, removed: removed, changed: changed, title: document.title, url: location.href, textLength: document.body ? (document.body.innerText || '').length : 0 });
                });
                mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
                emit('page_watch_ready', { selector: opts.selector || null, url: location.href, title: document.title, events: events });
            };
            startObserve();
        } else { emit('page_watch_ready', { selector: opts.selector || null, url: location.href, title: document.title, events: events }); }
        var hb = setInterval(function () { emit('page_heartbeat', { url: location.href, title: document.title }); }, 15000);
        watcher = { stop: function () { stopped = true; if (mo) { try { mo.disconnect(); } catch (e) {} } clearInterval(hb); cleaners.forEach(function (f) { try { f(); } catch (e) {} }); } };
    }

    // ---------- 动作分发（与扩展 background.js 同名同参） ----------
    async function pageEval(code, frameId) {
        var doc = getDoc(frameId);
        var win = doc.defaultView || UW;
        var r;
        try { r = win.eval(code); }
        catch (e) { try { r = eval(code); } catch (e2) { throw e; } }
        if (r && typeof r.then === 'function') r = await r;
        if (r === undefined) return { type: 'undefined', value: null };
        if (r === null) return { type: 'object', value: null };
        var t = typeof r;
        if (t === 'string' || t === 'number' || t === 'boolean') return { type: t, value: r };
        try { return { type: 'object', value: JSON.parse(JSON.stringify(r)) }; } catch (e) { return { type: 'object', value: null, description: String(r) }; }
    }

    async function dispatch(action, p) {
        // us_open / us_bind / us_close_bound 只操作 GM 句柄，不依赖 DOM；其余动作等 DOM 可查询后再执行
        if (action !== 'us_open' && action !== 'us_bind' && action !== 'us_close_bound') await domReady(15000);
        switch (action) {
            case 'text': { var d = getDoc(p.frameId); var el = p.selector ? d.querySelector(p.selector) : d.body; if (!el) throw new Error('找不到元素: ' + p.selector); return { text: el.innerText || el.textContent || '', tabId: tabId, title: document.title, url: location.href }; }
            case 'html': { var dh = getDoc(p.frameId); var eh = p.selector ? dh.querySelector(p.selector) : dh.documentElement; if (!eh) throw new Error('找不到元素: ' + p.selector); return { html: eh.outerHTML, tabId: tabId }; }
            case 'query': {
                var dq = getDoc(p.frameId); var els = Array.from(dq.querySelectorAll(p.selector)); var start = p.index || 0;
                var items = els.slice(start, start + 60).map(function (el, i) { var r = el.getBoundingClientRect(); return { index: start + i, tag: el.tagName.toLowerCase(), id: el.id || '', className: typeof el.className === 'string' ? el.className.slice(0, 120) : '', text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 120), value: el.value !== undefined ? String(el.value).slice(0, 120) : undefined, href: el.href || undefined, rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }, visible: r.width > 0 && r.height > 0 }; });
                return { count: els.length, items: items, tabId: tabId };
            }
            case 'click': {
                var dc = getDoc(p.frameId); var list = dc.querySelectorAll(p.selector); var el = list[p.index || 0];
                if (!el) return { ok: false, error: '找不到元素: ' + p.selector + (p.index ? '（序号 ' + p.index + '）' : '') };
                el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                if (el.disabled) return { ok: false, error: '元素处于 disabled 状态' };
                if (p.real) {
                    var r = el.getBoundingClientRect(); var x = r.left + r.width / 2, y = r.top + r.height / 2; var win = dc.defaultView || window;
                    var base = { bubbles: true, cancelable: true, view: win, clientX: x, clientY: y, button: 0 };
                    el.dispatchEvent(new win.MouseEvent('mousedown', base)); el.dispatchEvent(new win.MouseEvent('mouseup', base)); el.dispatchEvent(new win.MouseEvent('click', base));
                    return { ok: true, real: true, trusted: false, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 80), note: '油猴通道只能派发合成事件（isTrusted=false）' };
                }
                el.click();
                return { ok: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 80) };
            }
            case 'fill': {
                var df = getDoc(p.frameId); var el = df.querySelectorAll(p.selector)[p.index || 0];
                if (!el) return { ok: false, error: '找不到元素: ' + p.selector };
                el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.focus();
                var tag = el.tagName.toLowerCase(); var text = p.text === undefined ? '' : String(p.text); var win = df.defaultView || window;
                if (tag === 'input' || tag === 'textarea') {
                    if (el.type === 'checkbox' || el.type === 'radio') { el.checked = text !== 'false' && text !== '' && text !== '0'; el.dispatchEvent(new win.Event('input', { bubbles: true })); el.dispatchEvent(new win.Event('change', { bubbles: true })); return { ok: true, value: String(el.checked) }; }
                    if (el.type === 'file') return { ok: false, error: '文件上传输入框不能用 fill' };
                    var proto = tag === 'input' ? win.HTMLInputElement.prototype : win.HTMLTextAreaElement.prototype;
                    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
                    desc.set.call(el, text);
                    el.dispatchEvent(new win.Event('input', { bubbles: true })); el.dispatchEvent(new win.Event('change', { bubbles: true }));
                    return { ok: true, value: el.value };
                }
                if (el.isContentEditable) { el.innerText = text; el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })); return { ok: true, value: el.innerText }; }
                return { ok: false, error: '元素不支持 fill: ' + tag };
            }
            case 'type': {
                var dt = getDoc(p.frameId); var text = String(p.text === undefined ? '' : p.text);
                if (p.selector) { var et = dt.querySelector(p.selector); if (!et) throw new Error('找不到元素: ' + p.selector); et.focus(); if (et.select) et.select(); }
                var ok = false;
                try { ok = dt.execCommand('insertText', false, text); } catch (e) { ok = false; }
                if (!ok) {
                    var ae = dt.activeElement;
                    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
                        var win2 = dt.defaultView || window; var proto2 = ae.tagName === 'INPUT' ? win2.HTMLInputElement.prototype : win2.HTMLTextAreaElement.prototype; var desc2 = Object.getOwnPropertyDescriptor(proto2, 'value');
                        var cur = ae.value || ''; var s = ae.selectionStart === undefined ? cur.length : ae.selectionStart; var e2 = ae.selectionEnd === undefined ? cur.length : ae.selectionEnd;
                        desc2.set.call(ae, cur.slice(0, s) + text + cur.slice(e2)); ae.dispatchEvent(new win2.Event('input', { bubbles: true }));
                    } else if (ae && ae.isContentEditable) { dt.execCommand('insertText', false, text); }
                    else throw new Error('没有可输入的元素：请先 focus 或使用 --selector');
                }
                return { ok: true, typed: text.length };
            }
            case 'key': {
                var dk = getDoc(p.frameId); var win3 = dk.defaultView || window;
                var KEYS = { Enter: { key: 'Enter', code: 'Enter', vk: 13 }, Tab: { key: 'Tab', code: 'Tab', vk: 9 }, Escape: { key: 'Escape', code: 'Escape', vk: 27 }, Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 }, Delete: { key: 'Delete', code: 'Delete', vk: 46 }, Space: { key: ' ', code: 'Space', vk: 32 }, ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }, ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 }, ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }, ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 }, Home: { key: 'Home', code: 'Home', vk: 36 }, End: { key: 'End', code: 'End', vk: 35 }, PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 }, PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 }, F5: { key: 'F5', code: 'F5', vk: 116 } };
                var k = KEYS[p.key]; if (!k) throw new Error('不支持的按键: ' + p.key);
                if (p.selector) { var ek = dk.querySelector(p.selector); if (!ek) throw new Error('找不到元素: ' + p.selector); ek.focus(); }
                var target = dk.activeElement || dk.body || dk.documentElement;
                var base = { key: k.key, code: k.code, keyCode: k.vk, which: k.vk, bubbles: true, cancelable: true, view: win3 };
                var downOk = target.dispatchEvent(new win3.KeyboardEvent('keydown', base));
                var upOk = target.dispatchEvent(new win3.KeyboardEvent('keyup', base));
                var emulated = [];
                if (downOk && p.key === 'Enter') {
                    if (target && target.tagName === 'INPUT' && target.form) { try { if (target.form.requestSubmit) { target.form.requestSubmit(); emulated.push('form.requestSubmit'); } } catch (e) {} }
                    else if (target && target.isContentEditable) { try { dk.execCommand('insertParagraph'); emulated.push('insertParagraph'); } catch (e) {} }
                }
                if (downOk && p.key === 'Space' && target && (target.type === 'checkbox' || target.type === 'radio')) { target.click(); emulated.push('click'); }
                if (downOk) { var win4 = dk.defaultView || window; if (p.key === 'PageDown' || p.key === 'Space') { win4.scrollBy(0, win4.innerHeight * 0.9); emulated.push('scroll'); } else if (p.key === 'PageUp') { win4.scrollBy(0, -win4.innerHeight * 0.9); emulated.push('scroll'); } else if (p.key === 'ArrowDown') { win4.scrollBy(0, 60); emulated.push('scroll'); } else if (p.key === 'ArrowUp') { win4.scrollBy(0, -60); emulated.push('scroll'); } else if (p.key === 'Home') { win4.scrollTo(0, 0); emulated.push('scroll'); } else if (p.key === 'End') { win4.scrollTo(0, dk.documentElement.scrollHeight); emulated.push('scroll'); } }
                return { ok: true, key: p.key, synthetic: true, emulated: emulated };
            }
            case 'scroll': {
                var ds = getDoc(p.frameId); var win5 = ds.defaultView || window;
                if (p.selector) { var es = ds.querySelector(p.selector); if (!es) return { ok: false, error: '找不到元素: ' + p.selector }; es.scrollIntoView({ block: 'center', behavior: 'instant' }); return { ok: true, y: win5.scrollY }; }
                if (p.x !== undefined && p.x !== null || p.y !== undefined && p.y !== null) win5.scrollTo(p.x === undefined || p.x === null ? win5.scrollX : p.x, p.y === undefined || p.y === null ? win5.scrollY : p.y); else win5.scrollBy(0, p.by === undefined ? 600 : p.by);
                return { ok: true, x: win5.scrollX, y: win5.scrollY };
            }
            case 'wait': {
                var dw = getDoc(p.frameId); var timeout = p.timeout || 15000; var start = Date.now();
                for (;;) { if (dw.querySelector(p.selector)) return { ok: true, ms: Date.now() - start, selector: p.selector }; if (Date.now() - start > timeout) throw new Error('等待超时（' + timeout + ' ms）: ' + p.selector); await sleep(200); }
            }
            case 'eval': { if (typeof p.code !== 'string') throw new Error('缺少 code'); return await pageEval(p.code, p.frameId); }
            case 'frames': {
                var list = [frameInfo(document, 0, true)]; var fs = document.querySelectorAll('iframe');
                for (var i = 0; i < fs.length; i++) { var d = null; try { d = fs[i].contentDocument; } catch (e) { d = null; } if (d) list.push(frameInfo(d, i + 1, false)); else list.push({ frameId: i + 1, url: fs[i].src || '', title: '', isTop: false, nodes: 0, inputs: 0, buttons: 0, textLen: 0, accessible: false, note: '跨域 iframe，油猴通道无法访问' }); }
                return { tabId: tabId, title: document.title, url: location.href, frames: list };
            }
            case 'watch_start': { var evs = Array.isArray(p.events) && p.events.length ? p.events : ['dom', 'click', 'input', 'submit']; startWatcher({ selector: p.selector || null, events: evs }); return { ok: true, tabId: tabId, selector: p.selector || null, events: evs, title: document.title, url: location.href }; }
            case 'watch_stop': { stopWatcher(); return { ok: true, tabId: tabId, stopped: true }; }
            case 'nav': { if (!p.url) throw new Error('缺少 url'); return { __navigate: { type: 'assign', url: p.url }, navigating: true, tabId: tabId, url: p.url }; }
            case 'reload': return { __navigate: { type: 'reload' }, navigating: true, tabId: tabId };
            case 'back': return { __navigate: { type: 'back' }, navigating: true, tabId: tabId };
            case 'forward': return { __navigate: { type: 'forward' }, navigating: true, tabId: tabId };
            case 'close': { setTimeout(function () { try { window.close(); } catch (e) {} }, 30); return { closed: true, tabId: tabId }; }
            case 'activate': { try { window.focus(); } catch (e) {} return { ok: true, tabId: tabId, focused: true, note: '油猴通道只能请求页面获得焦点，浏览器可能忽略跨标签切换' }; }
            case 'us_open': {
                var active = p.active === true; var handle = null;
                if (typeof GM_openInTab === 'function') handle = GM_openInTab(p.url, { active: active, insert: true, setParent: true });
                else handle = window.open(p.url, '_blank');
                var hid = 'h' + randomHex(5); handles.set(hid, handle);
                if (p.token) { try { sessionStorage.setItem('__ec_us_opentoken__', p.token); } catch (e) {} }
                return { handleId: hid };
            }
            case 'us_bind': { bound.set(String(p.tabId), p.handleId); return { ok: true }; }
            case 'us_close_bound': { var h = handles.get(p.handleId); if (!h) throw new Error('找不到打开的标签句柄: ' + p.handleId); if (typeof h.close === 'function') h.close(); handles.delete(p.handleId); return { ok: true }; }
            case 'cdp': throw new Error('油猴通道不支持原始 CDP（chrome.debugger 不可用）；请改用 eval / DOM 原语，或启用扩展通道');
            case 'shot': throw new Error('油猴通道不支持截图（油猴 API 无截屏能力）；请启用扩展通道');
            default: throw new Error('油猴通道不支持该动作: ' + action);
        }
    }

    async function handleCmd(msg) {
        try {
            var result = await dispatch(msg.action, msg.params || {});
            var nav = null;
            if (result && result.__navigate) { nav = result.__navigate; delete result.__navigate; }
            send({ type: 'result', id: msg.id, ok: true, result: result === undefined ? null : result });
            if (nav) setTimeout(function () { try { if (nav.type === 'assign') location.assign(nav.url); else if (nav.type === 'reload') location.reload(); else if (nav.type === 'back') history.back(); else if (nav.type === 'forward') history.forward(); } catch (e) {} }, 30);
        } catch (e) { send({ type: 'result', id: msg.id, ok: false, error: String(e && e.message ? e.message : e) }); }
    }

    connect();
})();
