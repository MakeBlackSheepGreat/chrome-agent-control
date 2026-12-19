(() => {
  const all = Array.from(document.querySelectorAll('*'));
  const shadowHosts = all.filter(e => e.shadowRoot);
  const shadowDetails = shadowHosts.slice(0, 10).map(e => ({ tag: e.tagName.toLowerCase(), id: e.id || '', cls: String(e.className).slice(0, 50), shadowChildren: e.shadowRoot.querySelectorAll('*').length }));
  const iframes = Array.from(document.querySelectorAll('iframe')).map(f => {
    let sameOrigin = false, innerNodes = null, innerTextLen = null, innerTitle = null;
    try { const d = f.contentDocument; if (d) { sameOrigin = true; innerNodes = d.querySelectorAll('*').length; innerTextLen = d.body ? (d.body.innerText || '').length : 0; innerTitle = d.title || null; } } catch (e) {}
    return { id: f.id || '', name: f.name || '', cls: String(f.className).slice(0, 50), src: (f.src || '').slice(0, 120), sameOrigin, innerNodes, innerTextLen, innerTitle };
  });
  const inputs = Array.from(document.querySelectorAll('input,textarea,select')).slice(0, 60).map(e => ({ tag: e.tagName.toLowerCase(), type: e.type || '', id: e.id || '', name: e.name || '', placeholder: (e.placeholder || '').slice(0, 40), visible: !!(e.offsetWidth || e.offsetHeight), inShadow: !!e.getRootNode().host }));
  const editables = Array.from(document.querySelectorAll('[contenteditable=true]')).slice(0, 10).map(e => ({ tag: e.tagName.toLowerCase(), id: e.id || '', cls: String(e.className).slice(0, 60), textLen: (e.innerText || '').length }));
  const fixed = all.filter(e => { const s = getComputedStyle(e); return (s.position === 'fixed' || s.position === 'sticky') && e.offsetWidth > 0; }).length;
  const customTags = {};
  all.forEach(e => { if (e.tagName.includes('-')) customTags[e.tagName.toLowerCase()] = (customTags[e.tagName.toLowerCase()] || 0) + 1; });
  return {
    title: document.title, url: location.href, ready: document.readyState,
    textLen: document.body ? document.body.innerText.length : 0,
    htmlLen: document.documentElement.outerHTML.length,
    nodes: all.length, scripts: document.scripts.length, links: document.querySelectorAll('a').length, imgs: document.querySelectorAll('img').length, buttons: document.querySelectorAll('button').length, inputsCount: document.querySelectorAll('input').length, textareas: document.querySelectorAll('textarea').length, selects: document.querySelectorAll('select').length, contentEditables: editables.length, canvases: document.querySelectorAll('canvas').length, svgs: document.querySelectorAll('svg').length, videos: document.querySelectorAll('video').length, fixedOrSticky: fixed,
    shadowHosts: shadowHosts.length, shadowDetails, iframeCount: iframes.length, iframes: iframes.slice(0, 12),
    customTags: Object.entries(customTags).sort((a, b) => b[1] - a[1]).slice(0, 12),
    visibleInputs: inputs.filter(x => x.visible).slice(0, 12), editables,
    bodyClass: (document.body && document.body.className || '').slice(0, 120)
  };
})()