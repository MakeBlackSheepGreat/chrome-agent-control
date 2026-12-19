// ==UserScript==
// @name         Edge Control 油猴测试脚本
// @namespace    chrome-agent-control.test
// @version      1.0.0
// @description  验证油猴脚本注入、GM_* API 与样式注入
// @match        http://127.0.0.1/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// ==/UserScript==

(function () {
    'use strict';
    var n = (GM_getValue('runs', 0) || 0) + 1;
    GM_setValue('runs', n);
    GM_addStyle('#ec-userscript-ok { outline: 2px solid #22c55e; padding: 4px; }');
    var box = document.createElement('div');
    box.id = 'ec-userscript-ok';
    box.textContent = 'userscript ok, runs=' + n + ', name=' + GM_info.script.name;
    (document.body || document.documentElement).appendChild(box);
    document.documentElement.setAttribute('data-ec-userscript', 'ok');
})();
