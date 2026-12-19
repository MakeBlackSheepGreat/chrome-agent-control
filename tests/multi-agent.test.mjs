import fs from 'node:fs';
import http from 'node:http';
const TOKEN = fs.readFileSync(new URL('../.runtime/token', import.meta.url), 'utf8').trim();
const BASE = 'ws://127.0.0.1:9333';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 本地测试页，避免依赖外网
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><html><head><title>edge-control test</title></head><body><h1>test</h1></body></html>'); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const PORT = server.address().port;
const results = [];
function check(name, ok, detail) { results.push({ name, ok: !!ok }); console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail !== undefined ? '   [' + detail + ']' : '')); }

function makeAgent(name) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(BASE + '/agent?token=' + encodeURIComponent(TOKEN) + '&agent=' + encodeURIComponent(name));
        let seq = 0; const pending = new Map(); const events = []; const agent = { name, events, ws };
        ws.addEventListener('message', (ev) => {
            const m = JSON.parse(ev.data);
            if (m.id !== undefined && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error || 'failed')); }
            else if (m.type === 'event') events.push(m);
        });
        ws.addEventListener('open', () => {
            agent.call = (action, params) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id, action, params: params || {}, timeout: 60000 })); });
            agent.subscribe = (evs, tabs) => ws.send(JSON.stringify({ type: 'subscribe', events: evs, tabs }));
            resolve(agent);
        });
        ws.addEventListener('error', () => reject(new Error('ws error ' + name)));
    });
}
async function waitComplete(agent, tabId) {
    for (let i = 0; i < 40; i++) { const r = await agent.call('tabs', {}); const t = r.tabs.find((x) => x.id === tabId); if (t && t.status === 'complete' && t.url && t.url.indexOf('127.0.0.1:' + PORT) >= 0) return t; await sleep(250); }
    throw new Error('tab not loaded ' + tabId);
}
function setupCode(tag) {
    return "(function(){ document.body.innerHTML=''; var h=document.createElement('h1'); h.id='title'; h.textContent='" + tag + "'; document.body.appendChild(h); var i=document.createElement('input'); i.id='box'; i.placeholder='" + tag + "'; document.body.appendChild(i); var b=document.createElement('button'); b.id='go'; b.textContent='GO'; b.addEventListener('click', function(){ var d=document.createElement('div'); d.id='out'; d.textContent='" + tag + "-clicked'; document.body.appendChild(d); }); document.body.appendChild(b); return '" + tag + "-ready'; })()";
}

const A = await makeAgent('agent-A');
const B = await makeAgent('agent-B');
let tabA, tabB;
try {
    const ts = Date.now();
    const openA = await A.call('open', { url: 'http://127.0.0.1:' + PORT + '/agent-a?t=' + ts, active: false });
    const openB = await B.call('open', { url: 'http://127.0.0.1:' + PORT + '/agent-b?t=' + ts, active: false });
    tabA = openA.tab.id; tabB = openB.tab.id;
    await waitComplete(A, tabA); await waitComplete(B, tabB);
    check('两个 Agent 各自打开独立标签页', tabA !== tabB, 'tabA=' + tabA + ', tabB=' + tabB);

    const [sa, sb] = await Promise.all([
        A.call('eval', { tabId: tabA, code: setupCode('A') }),
        B.call('eval', { tabId: tabB, code: setupCode('B') })
    ]);
    check('两个标签页各自初始化 DOM', sa.value === 'A-ready' && sb.value === 'B-ready', sa.value + ' / ' + sb.value);

    // 1) 不同标签页并行：各 1.5s 的异步 eval，总耗时应接近 1.5s 而不是 3s
    const t0 = Date.now();
    const [pa, pb] = await Promise.all([
        A.call('eval', { tabId: tabA, code: "new Promise(function(r){ setTimeout(function(){ r('A-slow-done'); }, 1500); })" }),
        B.call('eval', { tabId: tabB, code: "new Promise(function(r){ setTimeout(function(){ r('B-slow-done'); }, 1500); })" })
    ]);
    const parallelMs = Date.now() - t0;
    check('不同标签页的命令并行执行', pa.value === 'A-slow-done' && pb.value === 'B-slow-done' && parallelMs < 2600, '两个 1.5s 任务总耗时 ' + parallelMs + ' ms');

    // 2) 同一标签页串行：第二个 eval 必须等第一个完成后执行
    const t1 = Date.now();
    const p1 = A.call('eval', { tabId: tabA, code: "new Promise(function(r){ setTimeout(function(){ window.__order = (window.__order || []).concat('first'); r('first'); }, 900); })" });
    const p2 = A.call('eval', { tabId: tabA, code: "(window.__order || []).join(',')" });
    const [o1, o2] = await Promise.all([p1, p2]);
    const serialMs = Date.now() - t1;
    check('同一标签页的命令串行排队', o1.value === 'first' && o2.value === 'first' && serialMs >= 850, '第二个命令读到 "' + o2.value + '"，总耗时 ' + serialMs + ' ms');

    // 3) 租约：A 独占 tabA
    const claimA = await A.call('lease_claim', { tabId: tabA, ttl: 60000 });
    check('Agent A 租用 tabA', claimA.ok === true && claimA.agent === 'agent-A', 'ttl=' + claimA.ttl + 'ms');
    let bClaimErr = ''; try { await B.call('lease_claim', { tabId: tabA }); } catch (e) { bClaimErr = e.message; }
    check('Agent B 抢租 tabA 被拒绝', bClaimErr.indexOf('agent-A') >= 0, bClaimErr);
    let bWriteErr = ''; try { await B.call('fill', { tabId: tabA, selector: '#box', text: 'intrusion' }); } catch (e) { bWriteErr = e.message; }
    check('Agent B 对 tabA 的写操作被拒绝', bWriteErr.indexOf('agent-A') >= 0, bWriteErr);
    const readByB = await B.call('eval', { tabId: tabA, code: "document.getElementById('title').textContent" });
    check('Agent B 仍可读取 tabA（读不锁）', readByB.value === 'A', 'title=' + readByB.value);
    const claimB = await B.call('lease_claim', { tabId: tabB, ttl: 60000 });
    const fillB = await B.call('fill', { tabId: tabB, selector: '#box', text: 'B-owns-this' });
    const fillA = await A.call('fill', { tabId: tabA, selector: '#box', text: 'A-owns-this' });
    check('各自在自己的租约内写入成功', claimB.ok && fillB.value === 'B-owns-this' && fillA.value === 'A-owns-this', 'tabA=' + fillA.value + ', tabB=' + fillB.value);
    const ls = await A.call('lease_status', {});
    check('租约列表显示两个持有者', ls.leases.length === 2 && ls.leases.some((l) => l.tabId === tabA && l.agent === 'agent-A') && ls.leases.some((l) => l.tabId === tabB && l.agent === 'agent-B'), ls.leases.map((l) => l.tabId + ':' + l.agent).join(', '));
    await A.call('lease_release', { tabId: tabA });
    const fillAfter = await B.call('fill', { tabId: tabA, selector: '#box', text: 'after-release' });
    check('A 释放后 B 可写 tabA', fillAfter.value === 'after-release', 'value=' + fillAfter.value);

    // 4) 事件按标签过滤
    A.subscribe(['tab', 'page'], [tabA]);
    B.subscribe(['tab', 'page'], [tabB]);
    await sleep(300);
    await A.call('watch_start', { tabId: tabA, selector: 'body', events: ['dom', 'click', 'input'] });
    await B.call('watch_start', { tabId: tabB, selector: 'body', events: ['dom', 'click', 'input'] });
    await sleep(900);
    A.events.length = 0; B.events.length = 0;
    await Promise.all([
        A.call('fill', { tabId: tabA, selector: '#box', text: 'event-A' }),
        B.call('fill', { tabId: tabB, selector: '#box', text: 'event-B' })
    ]);
    await sleep(500);
    await Promise.all([
        A.call('click', { tabId: tabA, selector: '#go' }),
        B.call('click', { tabId: tabB, selector: '#go' })
    ]);
    await sleep(1200);
    const hasEvent = (agent, name, tid) => agent.events.some((e) => e.event === name && e.data && Number(e.data.tabId) === tid);
    check('Agent A 收到 tabA 的 input/click/dom 事件', hasEvent(A, 'page_input', tabA) && hasEvent(A, 'page_click', tabA) && hasEvent(A, 'page_dom', tabA), A.events.map((e) => e.event).join(', '));
    check('Agent B 收到 tabB 的 input/click/dom 事件', hasEvent(B, 'page_input', tabB) && hasEvent(B, 'page_click', tabB) && hasEvent(B, 'page_dom', tabB), B.events.map((e) => e.event).join(', '));
    const aLeak = A.events.filter((e) => e.event.indexOf('window_') !== 0 && Number(e.data && e.data.tabId) !== tabA);
    const bLeak = B.events.filter((e) => e.event.indexOf('window_') !== 0 && Number(e.data && e.data.tabId) !== tabB);
    check('事件不串台：A 只收到 tabA，B 只收到 tabB', aLeak.length === 0 && bLeak.length === 0, 'A 越界 ' + aLeak.length + ' 条，B 越界 ' + bLeak.length + ' 条');
    const aInput = A.events.find((e) => e.event === 'page_input');
    const bInput = B.events.find((e) => e.event === 'page_input');
    check('事件内容归属正确', aInput && aInput.data.value === 'event-A' && bInput && bInput.data.value === 'event-B', 'A=' + (aInput && aInput.data.value) + ', B=' + (bInput && bInput.data.value));

    // 清理：停止监听、释放租约、关闭测试标签
    try { await A.call('watch_stop', { tabId: tabA }); } catch (e) {}
    try { await B.call('watch_stop', { tabId: tabB }); } catch (e) {}
    try { await B.call('lease_release', { tabId: tabB }); } catch (e) {}
    try { await A.call('close', { tabId: tabA }); } catch (e) {}
    try { await B.call('close', { tabId: tabB }); } catch (e) {}
    const after = await A.call('tabs', {});
    check('测试标签已清理，租约随关闭释放', !after.tabs.some((t) => t.id === tabA || t.id === tabB), '剩余标签 ' + after.tabs.length + ' 个');
    const ls2 = await A.call('lease_status', {});
    check('关闭后无残留租约', ls2.leases.length === 0, JSON.stringify(ls2.leases));
} catch (e) {
    console.log('TEST ERROR: ' + (e && e.stack ? e.stack : e));
    results.push({ name: 'unexpected error', ok: false });
    try { if (tabA) await A.call('close', { tabId: tabA }); } catch (x) {}
    try { if (tabB) await B.call('close', { tabId: tabB }); } catch (x) {}
}
A.ws.close(); B.ws.close();
try { server.close(); } catch (e) {}
const failed = results.filter((r) => !r.ok).length;
console.log('SUMMARY: ' + (results.length - failed) + '/' + results.length + ' passed');
process.exit(failed ? 1 : 0);
