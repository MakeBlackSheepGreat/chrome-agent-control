'use strict';
// 仅上报“用户真实输入活动”的时间戳，不读取、不传输任何按键内容或输入值。
(function () {
    let last = 0;
    function report(e) {
        if (e && e.isTrusted === false) return;   // 忽略页面脚本合成的假事件
        const now = Date.now();
        if (now - last < 400) return;
        last = now;
        try { chrome.runtime.sendMessage({ source: 'edge-control-user-activity', ts: now }); } catch (e) {}
    }
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (t) {
        window.addEventListener(t, report, { capture: true, passive: true });
    });
})();
