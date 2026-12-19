'use strict';
const extEl = document.getElementById('ext');
const relayEl = document.getElementById('relay');
const tabEl = document.getElementById('tab');
chrome.runtime.sendMessage({ type: 'status' }, function (st) {
  if (st && st.wsState === 1) { extEl.textContent = '已连接 Relay'; extEl.className = 'ok'; }
  else { extEl.textContent = '未连接（后台重连中）'; extEl.className = 'bad'; }
});
fetch('http://127.0.0.1:9333/health').then(function (r) { return r.json(); }).then(function (j) {
  if (j && j.ok) { relayEl.textContent = j.ext ? '运行中 · 扩展在线' : '运行中 · 等待扩展'; relayEl.className = j.ext ? 'ok' : 'bad'; }
  else { relayEl.textContent = '异常'; relayEl.className = 'bad'; }
}).catch(function () { relayEl.textContent = '未运行（请执行 install.ps1）'; relayEl.className = 'bad'; });
chrome.tabs.query({ active: true, currentWindow: true }).then(function (tabs) { if (tabs[0]) tabEl.textContent = tabs[0].title || tabs[0].url || '-'; });