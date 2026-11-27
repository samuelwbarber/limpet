// Agent media in the terminal (the renderer side of show_media; main side in
// media.js, the agent's MCP server in shell/limpet-media-mcp.js). Three ways to
// show what an agent sent, picked per tab by LIMPET_MEDIA_MODE:
//   chip   — a 2-row thumbnail chip drawn over a "[media <key>]" token in the
//            transcript; moves with the text; click opens a lightbox.
//   inline — the media itself, drawn over a token + block of empty lines.
//   panel  — a docked side panel with the latest media and a history strip.
// Where the token comes from: Claude Code's default view collapses MCP calls
// to one "Called limpet" line and never shows the tool result, so the result
// asks the model to put the token (chip) or a fenced block of the token plus
// N empty lines (inline) into its reply, which is always rendered in full.
// Claude Code's fullscreen TUI runs on the alternate screen and redraws the
// whole viewport when it scrolls, so nothing stays put for an xterm marker:
// after every write we re-find each token on screen (cheap: the alternate
// buffer is one screen) and move or drop its decoration. An inline block whose
// token scrolled off the top is still drawn, clipped, by locating the text
// line that followed the block.
/* global tabs, activeId, syncSize */
(() => {
  const SCAN_MS = 60;
  const FULL_SCAN_EVERY_MS = 1500;
  const MAX_ENTRIES = 40;
  const BLANK = /[\s\u2800`]/g; // empty, braille-blank filler, or a code fence
  const dock = document.getElementById('media-dock');
  const panels = new Map(); // tab id -> { history: [{ item, caption }], current }

  const lineText = (buf, y) => { const l = buf.getLine(y); return l ? l.translateToString(true) : null; };
  const isBlank = (text) => text !== null && text.replace(BLANK, '') === '';
  const isChrome = (text) => !text || /^\s*[─━❯>]/.test(text) || /^\s*$/.test(text);

  function state(t) {
    if (!t.media) t.media = { entries: [], timer: null, lastFull: 0 };
    return t.media;
  }

  // ---- attach to a tab's terminal (renderer.js calls this per new tab) ----
  function attach(t) {
    state(t);
    t.term.onWriteParsed(() => schedule(t));
    t.term.onResize(() => { state(t).lastFull = 0; schedule(t, 250); });
  }

  function schedule(t, ms = SCAN_MS) {
    const m = state(t);
    if (!m.entries.some((e) => e.mode !== 'panel')) return;
    if (m.timer && ms === SCAN_MS) return; // throttle, don't starve during streaming output
    clearTimeout(m.timer);
    m.timer = setTimeout(() => { m.timer = null; scan(t); }, ms);
  }

  // Line index (absolute, in the active buffer) whose text contains `text`,
  // searching bottom-up from `from` down to `to`.
  function findLine(buf, text, from, to, exact = false) {
    for (let y = from; y >= to; y--) {
      const l = lineText(buf, y);
      if (l !== null && (exact ? l.trim() === text : l.includes(text))) return y;
    }
    return -1;
  }

  function countBlank(buf, y, max = 80) {
    let n = 0;
    while (n < max && y + 1 + n < buf.length && isBlank(lineText(buf, y + 1 + n))) n++;
    return n;
  }

  // Where entry e should be drawn right now, or null.
  function locate(t, e, buf, from, to) {
    const y = findLine(buf, e.marker, from, to);
    if (e.mode === 'chip') {
      if (y !== -1) {
        const x = Math.max(0, lineText(buf, y).indexOf(e.marker));
        return { y, x, rows: 2, full: 2, clip: 0 };
      }
      // Not in the reply (yet): sit on the collapsed "Called limpet" line.
      if (e === latest(t) && !e.seen) {
        const c = findLine(buf, 'alled limpet', from, to);
        if (c !== -1) return { y: c, x: lineText(buf, c).trimEnd().length + 2, rows: 1, full: 1, clip: 0 };
      }
      return null;
    }
    // inline
    if (y !== -1) {
      const blank = countBlank(buf, y);
      const after = lineText(buf, y + 1 + blank);
      const done = blank >= 2 && !isChrome(after);
      if (done) { e.after = after.trim(); e.full = blank; }
      if (blank < 2 && !e.full) return { y, x: 0, rows: 1, full: 1, clip: 0, pending: true };
      return { y, x: 0, rows: 1 + blank, full: 1 + Math.max(blank, e.full || 0), clip: 0 };
    }
    if (e.after && e.full) {
      // token scrolled off the top: find the line after the block
      const y2 = findLine(buf, e.after, Math.min(from, buf.baseY + e.full + 1), to, true);
      const startY = y2 - e.full - 1;
      if (y2 > to && startY < to) {
        const visible = y2 - to;
        for (let i = 0; i < visible; i++) if (!isBlank(lineText(buf, to + i))) return null;
        return { y: startY, x: 0, rows: e.full + 1, full: e.full + 1, clip: 0 }; // the layer clips it
      }
    }
    // Never saw the whole block (it streamed past while off screen): the
    // filler lines at the top of the screen are the tail of the newest block
    // whose token isn't on screen; its size is what the tool asked for.
    if (e === latestUnseen(t, buf, from, to)) {
      let k = 0;
      let filler = false;
      while (to + k <= from && isBlank(lineText(buf, to + k))) { if (lineText(buf, to + k).includes('\u2800')) filler = true; k++; }
      const full = (e.full || e.reserve || 0) + 1;
      if (filler && k > 0 && k < full) return { y: to + k - full, x: 0, rows: full, full, clip: 0 };
    }
    return null;
  }

  function latestUnseen(t, buf, from, to) {
    const es = state(t).entries.filter((x) => x.mode === 'inline');
    for (let i = es.length - 1; i >= 0; i--) {
      if (findLine(buf, es[i].marker, from, to) === -1) return es[i];
    }
    return null;
  }

  function latest(t) {
    const es = state(t).entries.filter((e) => e.mode !== 'panel');
    return es[es.length - 1];
  }

  function scan(t) {
    if (t.closed) return;
    const m = state(t);
    const buf = t.term.buffer.active;
    const alt = buf.type === 'alternate';
    const bottom = buf.length - 1;
    // the screen (all there is on the alternate buffer), or a few screens of
    // scrollback; the whole scrollback only now and then
    const now = Date.now();
    const full = !alt && now - m.lastFull > FULL_SCAN_EVERY_MS;
    const near = alt ? buf.baseY : Math.max(0, bottom - t.term.rows * 3);
    for (const e of m.entries) {
      if (e.mode === 'panel') continue;
      let want = locate(t, e, buf, bottom, near);
      if (!want && full) want = locate(t, e, buf, bottom, 0);
      if (want && e.mode === 'chip' && want.rows === 2) e.seen = true;
      if (!want) { unplace(e); continue; }
      const key = `${want.y}:${want.x}:${want.rows}:${want.full}:${want.clip}:${t.term.cols}:${alt}`;
      const same = e.placed && e.placed.key === key && (alt ? !e.anchor : (e.anchor && !e.anchor.isDisposed && e.anchor.line === want.y));
      if (!same) place(t, e, want, key, alt);
    }
    if (full) m.lastFull = now;
    positionAll(t);
  }

  // ---- overlay ----
  // xterm hides its own decorations while the alternate screen is active
  // (where Claude Code's fullscreen TUI lives), so media boxes go in a layer
  // of our own over the terminal's screen, positioned by cell metrics.
  function layer(t) {
    if (t.mediaLayer && t.mediaLayer.isConnected) return t.mediaLayer;
    const screen = t.term.element && t.term.element.querySelector('.xterm-screen');
    if (!screen) return null;
    const el = document.createElement('div');
    el.className = 'lm-layer';
    screen.appendChild(el);
    t.mediaLayer = el;
    t.term.onRender(() => positionAll(t)); // scrolling the normal buffer moves rows
    return el;
  }

  function cell(t) {
    const d = t.term._core && t.term._core._renderService && t.term._core._renderService.dimensions;
    if (d && d.css && d.css.cell && d.css.cell.height) return d.css.cell;
    const screen = t.term.element.querySelector('.xterm-screen');
    return { width: screen.clientWidth / t.term.cols, height: screen.clientHeight / t.term.rows };
  }

  function unplace(e) {
    if (e.anchor) { e.anchor.dispose(); e.anchor = null; }
    if (e.box) e.box.style.display = 'none';
    e.placed = null;
  }

  function place(t, e, want, key, alt) {
    if (e.anchor) { e.anchor.dispose(); e.anchor = null; }
    const buf = t.term.buffer.active;
    // the normal buffer scrolls under us: track the line with a marker
    if (!alt) e.anchor = t.term.registerMarker(want.y - (buf.baseY + buf.cursorY)) || null;
    const cols = t.term.cols;
    let x = want.x;
    let width = cols;
    if (e.mode === 'chip') {
      width = Math.min(52, cols);
      if (x + 24 > cols) x = Math.max(0, cols - width);
      width = Math.min(width, cols - x);
    } else {
      x = 0;
    }
    e.placed = { ...want, x, width, key };
    const lay = layer(t);
    if (!lay) return;
    if (!e.box) {
      e.box = document.createElement('div');
      e.box.className = `lm-box lm-mode-${e.mode}`;
      e.box.appendChild(content(e));
      e.box.addEventListener('mousedown', (ev) => ev.stopPropagation()); // no xterm selection
    }
    if (e.box.parentNode !== lay) lay.appendChild(e.box);
    e.box.style.display = '';
  }

  function positionAll(t) {
    const m = t.media;
    if (!m || !t.mediaLayer) return;
    const buf = t.term.buffer.active;
    const c = cell(t);
    for (const e of m.entries) {
      const p = e.placed;
      if (!p || !e.box) continue;
      const line = e.anchor ? e.anchor.line : p.y;
      const row = line - buf.viewportY;
      if (row + p.rows <= 0 || row >= t.term.rows) { e.box.style.display = 'none'; continue; }
      e.box.style.display = '';
      e.box.style.left = `${p.x * c.width}px`;
      e.box.style.top = `${row * c.height}px`;
      e.box.style.width = `${p.width * c.width}px`;
      e.box.style.height = `${p.rows * c.height}px`;
      if (e.mode === 'inline') {
        e.content.style.height = `${p.full * c.height}px`;
        e.content.style.top = `${-p.clip * c.height}px`;
      }
    }
  }

  // ---- DOM ----
  function mediaEl(item, { thumb = false, controls = false } = {}) {
    let el;
    if (item.kind === 'video') {
      el = document.createElement('video');
      el.src = thumb ? `${item.url}#t=0.5` : item.url;
      el.muted = true; el.playsInline = true; el.preload = 'metadata';
      if (!thumb) { el.autoplay = true; el.loop = true; }
      if (controls) { el.controls = true; el.muted = false; el.loop = true; el.autoplay = true; el.preload = 'auto'; }
    } else {
      el = document.createElement('img');
      el.src = item.url; el.decoding = 'async';
    }
    el.draggable = false;
    el.title = item.path || item.name;
    return el;
  }

  // The content is built once per entry and moved between decorations, so a
  // playing video keeps playing while the transcript scrolls.
  function content(e) {
    if (e.content) return e.content;
    const root = document.createElement('div');
    root.className = e.mode === 'chip' ? 'lm-chip' : 'lm-inline';
    const per = Math.min(e.items.length, 3);
    root.style.setProperty('--per', per);
    root.style.setProperty('--lines', Math.ceil(e.items.length / per));
    if (e.mode === 'chip') {
      e.items.slice(0, 6).forEach((item, i) => {
        const th = document.createElement('div');
        th.className = `lm-thumb ${item.kind}`;
        th.appendChild(mediaEl(item, { thumb: true }));
        th.addEventListener('click', () => openLightbox(e.items, i, e.caption));
        root.appendChild(th);
      });
      const label = document.createElement('div');
      label.className = 'lm-chip-label';
      const n = e.items.length;
      label.textContent = (e.caption || e.items.map((i) => i.name).join(', ')) + (n > 6 ? ` (+${n - 6})` : '');
      label.title = e.items.map((i) => i.path).join('\n');
      label.addEventListener('click', () => openLightbox(e.items, 0, e.caption));
      root.appendChild(label);
    } else {
      e.items.forEach((item, i) => {
        const cell = document.createElement('div');
        cell.className = `lm-cell ${item.kind}`;
        cell.appendChild(mediaEl(item));
        const cap = document.createElement('span');
        cap.className = 'lm-name';
        cap.textContent = item.name;
        cell.appendChild(cap);
        cell.addEventListener('click', () => openLightbox(e.items, i, e.caption));
        root.appendChild(cell);
      });
    }
    root.addEventListener('mousedown', (ev) => ev.stopPropagation()); // xterm would start a selection
    e.content = root;
    return root;
  }

  // ---- lightbox ----
  let lb = null;
  function openLightbox(items, index, caption) {
    closeLightbox();
    lb = { items, index, caption, el: document.createElement('div') };
    lb.el.id = 'media-lightbox';
    lb.el.addEventListener('click', (ev) => { if (ev.target === lb.el) closeLightbox(); });
    document.body.appendChild(lb.el);
    renderLightbox();
  }
  function renderLightbox() {
    if (!lb) return;
    const item = lb.items[lb.index];
    lb.el.textContent = '';
    const stage = document.createElement('div');
    stage.className = 'lm-stage';
    stage.appendChild(mediaEl(item, { controls: item.kind === 'video' }));
    lb.el.appendChild(stage);
    const bar = document.createElement('div');
    bar.className = 'lm-bar';
    bar.textContent = `${lb.items.length > 1 ? `${lb.index + 1}/${lb.items.length}  ` : ''}${item.name}${lb.caption ? `  —  ${lb.caption}` : ''}`;
    bar.title = item.path || '';
    lb.el.appendChild(bar);
    if (lb.items.length > 1) {
      for (const [cls, d, sym] of [['lm-prev', -1, '‹'], ['lm-next', 1, '›']]) {
        const b = document.createElement('button');
        b.className = cls; b.textContent = sym;
        b.addEventListener('click', () => step(d));
        lb.el.appendChild(b);
      }
    }
    const x = document.createElement('button');
    x.className = 'lm-close'; x.textContent = '×';
    x.addEventListener('click', closeLightbox);
    lb.el.appendChild(x);
  }
  function step(d) { if (lb) { lb.index = (lb.index + d + lb.items.length) % lb.items.length; renderLightbox(); } }
  function closeLightbox() {
    if (!lb) return;
    lb.el.remove(); lb = null;
    const t = tabs.get(activeId); if (t) t.term.focus();
  }
  window.addEventListener('keydown', (ev) => {
    if (!lb) return;
    if (ev.key === 'Escape') closeLightbox();
    else if (ev.key === 'ArrowLeft') step(-1);
    else if (ev.key === 'ArrowRight') step(1);
    else return;
    ev.preventDefault(); ev.stopPropagation();
  }, true);

  // ---- panel ----
  function panelFor(id) {
    if (!panels.has(id)) panels.set(id, { history: [], current: -1, open: false });
    return panels.get(id);
  }
  function renderPanel() {
    const p = panels.get(activeId);
    const show = !!(p && p.open && p.history.length);
    const was = dock.classList.contains('show');
    dock.classList.toggle('show', show);
    if (show) {
      dock.textContent = '';
      const cur = p.history[p.current];
      const head = document.createElement('div');
      head.className = 'lm-dock-head';
      const title = document.createElement('span');
      title.textContent = `${cur.item.name}${cur.caption ? `  —  ${cur.caption}` : ''}`;
      title.title = cur.item.path;
      const close = document.createElement('button');
      close.textContent = '×'; close.title = 'Hide panel';
      close.addEventListener('click', () => { p.open = false; renderPanel(); });
      head.append(title, close);
      const view = document.createElement('div');
      view.className = 'lm-dock-view';
      const m = mediaEl(cur.item, { controls: cur.item.kind === 'video' });
      if (cur.item.kind === 'video') { m.autoplay = true; m.muted = true; m.loop = true; }
      m.addEventListener('dblclick', () => openLightbox(p.history.map((h) => h.item), p.current, cur.caption));
      view.appendChild(m);
      const strip = document.createElement('div');
      strip.className = 'lm-dock-strip';
      p.history.forEach((h, i) => {
        const th = document.createElement('div');
        th.className = `lm-thumb ${h.item.kind}${i === p.current ? ' current' : ''}`;
        th.appendChild(mediaEl(h.item, { thumb: true }));
        th.addEventListener('click', () => { p.current = i; renderPanel(); });
        strip.appendChild(th);
      });
      dock.append(head, view, strip);
      requestAnimationFrame(() => { const c = strip.querySelector('.current'); if (c) c.scrollIntoView({ inline: 'nearest' }); });
    }
    if (was !== show) setTimeout(() => { syncSize(); const t = tabs.get(activeId); if (t) t.term.focus(); }, 60);
  }

  // ---- incoming ----
  window.limpet.onMedia((payload) => {
    const t = tabs.get(payload.id);
    if (!t) return;
    if (payload.mode === 'panel') {
      const p = panelFor(payload.id);
      for (const item of payload.items) p.history.push({ item, caption: payload.caption });
      p.current = p.history.length - payload.items.length;
      p.open = true;
      if (payload.id === activeId) renderPanel();
      return;
    }
    const m = state(t);
    m.entries.push({ ...payload, anchor: null, deco: null });
    while (m.entries.length > MAX_ENTRIES) { const old = m.entries.shift(); unplace(old); if (old.box) old.box.remove(); }
    schedule(t);
  });

  window.addEventListener('limpet:session-removed', (ev) => { panels.delete(ev.detail); renderPanel(); });
  // tab switches: the panel follows the front tab
  let panelTab = null;
  new MutationObserver(() => { if (panelTab !== activeId) { panelTab = activeId; renderPanel(); } }).observe(document.getElementById('tabstrip'), { subtree: true, attributes: true, attributeFilter: ['class'] });

  for (const t of tabs.values()) if (!t.media) attach(t); // tabs made before this script ran
  window.LimpetMedia = { attach, scan, panels };
})();
