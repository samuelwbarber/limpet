// Renderer: tabbed xterm.js sessions (one PTY each, Ctrl+Shift+T / Ctrl+Shift+W
// / Ctrl+Tab like Windows Terminal; Cmd+T / Cmd+W / Cmd+Shift+] like
// Terminal.app on a Mac), plus drag-drop that "pastes" files into whatever
// session is in front (local or an ssh you started with xssh).
/* global Terminal, FitAddon, ImageAddon, WebLinksAddon */

const termsEl = document.getElementById('terms');
const tabstrip = document.getElementById('tabstrip');
const tabs = new Map(); // id -> { term, fit, pane, tabEl, titleEl }
let activeId = null;

const tabOrder = () => Array.from(tabs.keys());

// place: puts the tab's element in the strip (default: at the end). restoring:
// the tab comes from another window and its screen is still to be replayed.
async function newTab(existingId = null, initialTitle = 'limpet', cwd = undefined, { place = null, restoring = false, dockAgent = null } = {}) {
  const id = existingId ?? await window.limpet.createSession({ cwd, title: initialTitle, dockAgent });
  await terminalFontReady(); // xterm measures its cells once, from the font it opens with

  const pane = document.createElement('div');
  pane.className = 'term-pane';
  termsEl.appendChild(pane);

  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.dataset.sessionId = String(id);
  const titleEl = document.createElement('span');
  titleEl.className = 'title';
  titleEl.textContent = initialTitle || 'limpet';
  const closeEl = document.createElement('button');
  closeEl.className = 'close';
  closeEl.textContent = '×';
  const closeKeys = window.LimpetSettings.get('keybindings', 'closeTab');
  closeEl.title = closeKeys ? `Close tab (${window.LimpetSettings.display(closeKeys)})` : 'Close tab';
  closeEl.addEventListener('click', (e) => { e.stopPropagation(); closeTab(id); });
  tabEl.append(titleEl, closeEl);
  tabEl.addEventListener('mousedown', (e) => { if (e.target !== closeEl) activate(id); });
  // Middle-click closes, like every tabbed thing on earth.
  tabEl.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(id); });
  // Right-click: pick which Claude account this tab's chat runs under.
  tabEl.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); showAccountMenu(id, tabEl); });
  window.LimpetTabDrag.attach(id, tabEl, closeEl);
  if (place) place(tabEl); else tabstrip.appendChild(tabEl);

  const term = new Terminal({
    ...window.LimpetSettings.termOptions(), // font, size, cursor, scrollback (settings-ui.js)
    allowProposedApi: true,
    allowTransparency: true,
    theme: termTheme(),
    // OSC 8 hyperlinks (used by agent login flows) must leave Electron and use
    // the OS default browser.
    linkHandler: { activate: (_event, uri) => window.limpet.openExternal(uri) },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  try {
    term.loadAddon(new WebLinksAddon.WebLinksAddon((_event, uri) => window.limpet.openExternal(uri)));
  } catch (e) { console.error('[limpet] web links addon failed:', e); }
  // Ctrl+C should reliably copy a selection even when a repaint or a burst of
  // fresh output clears it in the split second before the keypress -- which is
  // common in full-screen TUIs and while output streams, and is why Ctrl+C
  // "doesn't always copy". Remember the most recent non-empty selection; Ctrl+C
  // falls back to it for a brief window (see copySelection). Any typed input
  // clears it, so a plain Ctrl+C with nothing freshly selected still interrupts.
  term._selCache = { text: '', at: 0 };
  term.onSelectionChange(() => {
    const s = term.getSelection();
    if (s) term._selCache = { text: s, at: Date.now() };
    window.LimpetSettings.selectionChanged(term);
  });
  let img = null;
  try { img = new ImageAddon.ImageAddon(); term.loadAddon(img); } catch (e) { console.error('[limpet] image addon failed:', e); }

  // Predictive local echo: draw typed characters immediately (in red) and let
  // the server's echo confirm them, so a laggy ssh link stops feeling laggy.
  // Adaptive + self-gating, so on a fast link or a no-echo prompt it does
  // nothing. See predict.js. Off in settings: none. The settings page swaps
  // tab.predict live, so everything reads it from the tab.
  const predict = window.LimpetSettings.makePredictor(term, pane);
  const predictor = () => { const t = tabs.get(id); return t && t.predict; };

  if (window.limpet.platform === 'darwin') {
    let activity = '';
    const report = (next) => {
      if (next !== activity) { activity = next; window.limpet.dockActivity(id, next); }
    };
    const notification = (text) => {
      if (/\b(needs? (?:your )?(?:input|permission|approval)|awaiting (?:your )?(?:input|approval)|approval (?:requested|required)|permission (?:requested|required))\b/i.test(text)) report('Needs input');
    };
    term.parser.registerOscHandler(9, (text) => {
      if (text.startsWith('4;')) {
        const state = text.split(';')[1];
        if (state === '0') report('');
        if (state === '1' || state === '3') report('Working');
      } else notification(text);
      return false;
    });
    term.parser.registerOscHandler(777, (text) => {
      if (text.startsWith('notify;')) notification(text.slice(7));
      return false;
    });
    term.onData(() => { if (activity === 'Needs input') report(''); });
  }
  term.onData((d) => { const p = predictor(); if (p) p.onKey(d); term._selCache = { text: '', at: 0 }; window.limpet.sendInput(id, d); });
  // Server output landed and xterm repainted: confirm/settle predictions.
  term.onRender(() => { const p = predictor(); if (p) p.reconcile(); });
  // Scrolling invalidates the row-based overlay positions; just drop them.
  term.onScroll(() => { const p = predictor(); if (p) p.flush(); });
  term.onTitleChange((t) => { if (t) { titleEl.textContent = t; titleEl.title = t; window.limpet.sessionTitle(id, t); if (id === activeId) updateWindowTitle(); } });
  term.attachCustomKeyEventHandler((e) => handleKeys(e, id, term));
  // Right-click: copy if there's a selection, else paste.
  pane.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (term.hasSelection()) copySelection(term);
    else pasteClipboard(id);
  });

  const tab = {
    term, fit, pane, tabEl, titleEl, img, predict, peeks: [], splitBusy: false,
    restoring, splitPending: [], peekTimer: null, backdropTimer: null, backdropVersion: 0,
  };
  tabs.set(id, tab);
  if (window.LimpetMedia) window.LimpetMedia.attach(tab);
  applyBackground(tab, id);
  // A resize makes ConPTY repaint the viewport and wipe peek images; redraw
  // them once the repaint settles.
  term.onResize(() => schedulePeekRedraw(tab));
  activate(id);
  // PTY output is buffered by the main process until the xterm instance exists.
  // This is especially important while a live session moves between windows.
  const attached = await window.limpet.sessionReady(id);
  if (!attached && tabs.has(id)) removeTab(id);
}

function activate(id) {
  if (!tabs.has(id)) return;
  activeId = id;
  for (const [tid, t] of tabs) {
    t.pane.classList.toggle('active', tid === id);
    t.tabEl.classList.toggle('active', tid === id);
  }
  // Fit only once the pane is display:block — a hidden terminal measures 0x0.
  requestAnimationFrame(() => { syncSize(); const t = tabs.get(id); if (t) t.term.focus(); });
}

// A web font (macos.css loads SF Mono from the system) must be loaded before
// a terminal opens with it, or xterm sizes its cells from the fallback font.
let fontLoad = null;
function terminalFontReady() {
  if (!fontLoad) {
    const family = window.LimpetSettings.get('terminal', 'fontFamily') || '';
    fontLoad = (document.fonts && /SF Mono/.test(family)
      ? Promise.all(['', 'bold ', 'italic '].map((w) => document.fonts.load(`${w}12px 'SF Mono'`))) : Promise.resolve())
      .catch(() => {});
  }
  return fontLoad;
}

// macOS: the window's own title (Window menu, Mission Control) reads like
// Terminal.app's, "folder — 80×24", for the front tab.
function updateWindowTitle() {
  if (!IS_MAC) return;
  const t = tabs.get(activeId);
  if (!t) return;
  const text = `${t.titleEl.textContent || 'limpet'} — ${t.term.cols}×${t.term.rows}`;
  if (document.title !== text) document.title = text;
}

// Close from the UI: kill the PTY, then tear down the tab.
async function closeTab(id) {
  const tab = tabs.get(id);
  if (!tab || tab.closePending) return;
  tab.closePending = true;
  try { if (await window.limpet.closeSession(id)) removeTab(id); }
  finally { tab.closePending = false; }
}

// keepWindow: the tab moved to another window, and the main process decides
// what becomes of this one.
function removeTab(id, keepWindow = false) {
  const t = tabs.get(id);
  if (!t) return;
  const order = tabOrder();
  const idx = order.indexOf(id);
  tabs.delete(id);
  window.dispatchEvent(new CustomEvent('limpet:session-removed', { detail: id }));
  t.closed = true;  // late timer / IPC callbacks bail on this
  clearTimeout(t.backdropTimer);
  clearTimeout(t.peekTimer);
  if (t.predict) t.predict.dispose();
  t.term.dispose();
  t.pane.remove();
  t.tabEl.remove();
  if (!tabs.size) { activeId = null; if (!keepWindow) window.close(); return; }
  if (activeId === id) activate(order[idx + 1] ?? order[idx - 1]);
}

window.limpet.onData(({ id, data }) => {
  const t = tabs.get(id);
  if (t) { writeData(t, data); scheduleBackdropCandidate(id, t); }
});
// Keep the terminal buffer after exit so the final error cannot disappear.
window.limpet.onExit(({ id, exitCode, signal }) => {
  const tab = tabs.get(id);
  if (!tab || tab.exited) return;
  tab.exited = true;
  tab.term.options.disableStdin = true;
  if (tab.predict) tab.predict.flush();
  const notice = element('div', 'session-exit');
  notice.setAttribute('role', 'status');
  notice.style.cssText = 'position:absolute;bottom:0;left:0;right:0;z-index:10;padding:10px;background:#313244;color:white;display:flex;gap:12px;align-items:center;flex-wrap:wrap';
  const detail = signal ? `signal ${signal}` : exitCode == null ? 'unknown status' : `code ${exitCode}`;
  notice.append(element('span', '', `Shell stopped (${detail}). Output is kept above.`));
  const restart = element('button', '', 'Restart shell');
  const copy = element('button', '', 'Copy output');
  const close = element('button', '', 'Close');
  restart.addEventListener('click', async () => {
    restart.disabled = true;
    try {
      // Set the state before IPC: an immediate spawn failure may arrive first.
      tab.exited = false;
      if (await window.limpet.restartSession(id)) {
        notice.remove();
        tab.pane.style.paddingBottom = '';
        syncSize();
        if (!tab.exited) tab.term.options.disableStdin = false;
        tab.term.focus();
      } else tab.exited = true;
    } finally { restart.disabled = false; }
  });
  copy.addEventListener('click', () => window.limpet.clipboardCopy(`Shell stopped (${detail})\n${terminalSnapshot(tab.term)}`));
  close.addEventListener('click', () => closeTab(id));
  notice.append(restart, copy, close);
  tab.pane.append(notice);
  tab.pane.style.paddingBottom = `${notice.offsetHeight + 6}px`;
  syncSize();
});

// ---- local conversation backdrops ----
// Once output settles, send only the current xterm text snapshot to the main
// process. It stays local and is reduced to visual topics before generation.
const BACKDROP_IDLE_MS = 12000;
function terminalSnapshot(term) {
  const buf = term.buffer.active;
  const start = Math.max(0, buf.length - 180);
  const lines = [];
  for (let i = start; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  return lines.join('\n').slice(-24000);
}

function scheduleBackdropCandidate(id, tab) {
  if (backgroundPref().mode !== 'generative') return;
  clearTimeout(tab.backdropTimer);
  tab.backdropTimer = setTimeout(async () => {
    tab.backdropTimer = null;
    if (tab.closed) return;
    const result = await window.limpet.considerBackdrop(
      id,
      terminalSnapshot(tab.term),
      tab.titleEl.textContent || '',
    );
    if (tab.closed) return;
    if (result && result.status === 'queued') tab.tabEl.classList.add('generating');
  }, BACKDROP_IDLE_MS);
}

const PIXEL_BACKDROP_WIDTH = 160;
const PIXEL_BACKDROP_HEIGHT = 100;
const PIXEL_COLOR_STEP = 32;

function loadBackdropImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('generated backdrop could not be decoded'));
    image.src = dataUrl;
  });
}

async function pixelateBackdrop(dataUrl) {
  const image = await loadBackdropImage(dataUrl);
  const canvas = document.createElement('canvas');
  canvas.width = PIXEL_BACKDROP_WIDTH;
  canvas.height = PIXEL_BACKDROP_HEIGHT;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return dataUrl;

  // Center-crop into the terminal's 16:10 aspect ratio, then reduce both the
  // spatial resolution and palette. The browser enlarges these real source
  // pixels with nearest-neighbour rendering; this is not a blur/filter effect.
  const sourceAspect = image.naturalWidth / image.naturalHeight;
  const targetAspect = PIXEL_BACKDROP_WIDTH / PIXEL_BACKDROP_HEIGHT;
  let sourceX = 0;
  let sourceY = 0;
  let sourceWidth = image.naturalWidth;
  let sourceHeight = image.naturalHeight;
  if (sourceAspect > targetAspect) {
    sourceWidth = image.naturalHeight * targetAspect;
    sourceX = (image.naturalWidth - sourceWidth) / 2;
  } else if (sourceAspect < targetAspect) {
    sourceHeight = image.naturalWidth / targetAspect;
    sourceY = (image.naturalHeight - sourceHeight) / 2;
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(
    image, sourceX, sourceY, sourceWidth, sourceHeight,
    0, 0, PIXEL_BACKDROP_WIDTH, PIXEL_BACKDROP_HEIGHT,
  );
  const pixels = context.getImageData(0, 0, PIXEL_BACKDROP_WIDTH, PIXEL_BACKDROP_HEIGHT);
  for (let i = 0; i < pixels.data.length; i += 4) {
    for (let channel = 0; channel < 3; channel++) {
      pixels.data[i + channel] = Math.min(
        255,
        Math.round(pixels.data[i + channel] / PIXEL_COLOR_STEP) * PIXEL_COLOR_STEP,
      );
    }
  }
  context.putImageData(pixels, 0, 0);
  return canvas.toDataURL('image/png');
}

window.limpet.onBackdrop(async ({ id, dataUrl }) => {
  const tab = tabs.get(id);
  if (!tab || !dataUrl) return;
  const version = ++tab.backdropVersion;
  let displayedDataUrl = dataUrl;
  try { displayedDataUrl = await pixelateBackdrop(dataUrl); } catch (_) { /* raw image fallback */ }
  if (!tabs.has(id) || tab.backdropVersion !== version) return;
  tab.tabEl.classList.remove('generating');
  tab.backdropUrl = displayedDataUrl;
  if (backgroundPref().mode === 'generative') {
    tab.pane.style.backgroundImage = `url("${displayedDataUrl}")`;
    tab.pane.classList.add('has-backdrop');
  }
  tab.tabEl.title = tab.titleEl.textContent || '';
});

window.limpet.onBackdropStatus(({ id, state, message }) => {
  const tab = tabs.get(id);
  if (!tab) return;
  tab.tabEl.classList.toggle('generating', state === 'generating');
  if (state === 'error') tab.tabEl.title = `Local backdrop failed: ${message}`;
});

// ---- peek images vs. window resize ----
// Resizing makes ConPTY repaint the viewport from its own buffer, which holds
// only the blank rows peek reserved -- the repaint blanks the image cells and
// the addon drops the image. So remember each peek sequence with a marker at
// the row it was drawn on, and once a resize's repaint settles, redraw any
// image whose reserved rows are back to blank.
const PEEK_PREFIX = '\x1b]1337;File=inline=1;size=';
const MAX_PEEKS = 8;

function writeData(t, data) {
  if (t.splitBusy) { t.splitPending.push(data); return; }
  if (t.peekTimer) schedulePeekRedraw(t); // repaint still streaming: re-arm the timer
  const i = data.indexOf(PEEK_PREFIX);
  const end = i === -1 ? -1 : data.indexOf('\x07', i);
  if (end === -1) { t.term.write(data); return; }
  // main.js emits a peek sequence whole, so BEL is always in the same chunk.
  const seq = data.slice(i, end + 1);
  t.splitBusy = true;
  t.term.write(data.slice(0, i), () => {
    const marker = t.term.registerMarker(0);
    if (marker) {
      t.peeks.push({ marker, seq, rows: parseInt((/;height=(\d+)/.exec(seq) || [])[1], 10) || 1 });
      while (t.peeks.length > MAX_PEEKS) t.peeks.shift().marker.dispose();
    }
    t.term.write(seq, () => {
      t.splitBusy = false;
      const q = t.splitPending.splice(0);
      const rest = data.slice(end + 1);
      if (rest) q.unshift(rest);
      for (const d of q) writeData(t, d);
    });
  });
}

function schedulePeekRedraw(t) {
  clearTimeout(t.peekTimer);
  t.peekTimer = setTimeout(() => { t.peekTimer = null; redrawPeeks(t); }, 350);
}

function redrawPeeks(t) {
  if (t.closed) return;
  t.peeks = t.peeks.filter((p) => !p.marker.isDisposed);
  if (!t.peeks.length || !t.img || t.term.buffer.active.type === 'alternate') return;
  const buf = t.term.buffer.active;
  let out = '';
  for (const p of t.peeks) {
    const row = p.marker.line - buf.baseY; // 0-based row on the addressable screen
    if (row < 0 || row + p.rows > t.term.rows) continue; // in scrollback (survived) or no room
    if (t.img.getImageAtBufferCell(0, p.marker.line) &&
        t.img.getImageAtBufferCell(0, p.marker.line + p.rows - 1)) continue; // still intact
    if (!rowsBlank(buf, p.marker.line, p.rows)) continue; // something else drew there
    out += `\x1b[${row + 1};1H${p.seq}`;
  }
  if (out) t.term.write(`\x1b[?25l${out}\x1b[${buf.cursorY + 1};${buf.cursorX + 1}H\x1b[?25h`);
}

function rowsBlank(buf, line, rows) {
  for (let i = 0; i < rows; i++) {
    const l = buf.getLine(line + i);
    if (!l || l.translateToString(true).trim() !== '') return false;
  }
  return true;
}

function syncSize() {
  const t = tabs.get(activeId);
  if (!t || t.restoring) return; // a moved tab keeps its old size until its screen is back
  if (t.predict) t.predict.flush();  // reflow moves cells -> drop stale overlay glyphs
  t.fit.fit();
  window.limpet.resize(activeId, t.term.cols, t.term.rows);
  updateWindowTitle();
}
window.addEventListener('resize', syncSize);
// Status messages and toolbar changes resize the terminal without resizing its window.
new ResizeObserver(syncSize).observe(document.getElementById('terms'));

// ---- reels: dock a webpage (default: Instagram reels, see settings) on the right ----
const reelsView = document.getElementById('reels-view');

// The page is tidied by the main process (see REELS_TIDY in main.js), injected
// via executeJavaScript on the webview after each load.

window.limpet.onReels((url) => {
  const panel = document.getElementById('reels');
  const view = reelsView;
  if (url) {
    // explicit `reels <url>` -> always show and navigate there; web pages only
    let ok = false;
    try { ok = ['http:', 'https:'].includes(new URL(url).protocol); } catch (_) { /* not a URL */ }
    if (!ok) return;
    if (view.getAttribute('src') !== url) view.setAttribute('src', url);
    panel.classList.add('show');
  } else {
    // bare `reels` -> toggle; lazy-load the default feed the first time
    panel.classList.toggle('show');
    if (panel.classList.contains('show') && !view.getAttribute('src')) {
      view.setAttribute('src', window.LimpetSettings.get('reels', 'defaultUrl'));
    }
  }
  // the terminal's width just changed; re-fit so nothing gets clipped
  setTimeout(() => { syncSize(); const t = tabs.get(activeId); if (t) t.term.focus(); }, 60);
});

// ---- copy / paste ----
// Copy the current selection, or -- if it was just cleared by a repaint/output
// in the moment before the keypress -- the cached one (nobody selects text a
// fraction of a second before deliberately hitting Ctrl+C to interrupt, so this
// window is short enough not to swallow a real SIGINT). Returns whether it
// copied, so Ctrl+C knows whether to still send the interrupt.
const SEL_FALLBACK_MS = 500;
function copySelection(term) {
  let sel = term.getSelection();
  const cache = term._selCache;
  if (!sel && cache && cache.text && Date.now() - cache.at < SEL_FALLBACK_MS) sel = cache.text;
  if (sel) {
    window.limpet.clipboardCopy(sel);
    term.clearSelection();
    term._selCache = { text: '', at: 0 };
    return true;
  }
  return false;
}
function pasteClipboard(id) {
  const tab = tabs.get(id);
  if (!tab || tab.clipboardPending) return;
  tab.clipboardPending = true;
  return window.limpet.clipboardPaste(id).then((result) => {
    if (tabs.get(id) !== tab) return;
    if (result.kind === 'error') {
      window.LimpetTerminalUI?.announce(`Paste failed: ${result.message}`, id);
      return;
    }
    // Let xterm normalize newlines and apply bracketed-paste mode. term.paste()
    // emits exactly one onData event, which is the sole path into the PTY.
    if (result.text) tab.term.paste(result.text);
    window.LimpetTerminalUI?.announce(result.kind === 'image' ? 'Image pasted. Add your message and press Enter when ready.' : '', id);
  }).catch((e) => {
    console.error('[limpet] paste failed:', e);
    window.LimpetTerminalUI?.announce(`Paste failed: ${e.message}`, id);
  }).finally(() => { tab.clipboardPending = false; });
}

function consumeKey(e) {
  // attachCustomKeyEventHandler's `false` only tells xterm not to handle the
  // key; it does not cancel Chromium's native copy/paste action.
  e.preventDefault();
  e.stopPropagation();
  return false;
}

// Ctrl+Shift+C / Ctrl+Shift+V, Ctrl+C copies when there's a selection
// (otherwise it falls through as the usual interrupt), and the tab and
// settings shortcuts, whose keys come from the settings page.
//
// On a Mac the command key does what Terminal.app users expect: Cmd+C copies
// the selection (and is swallowed even with nothing selected, since Cmd+C is
// never a control character) and Cmd+V pastes, each through exactly one path
// into the PTY (there is no Edit menu to race them). Ctrl+C is then always the
// interrupt, selection or not, so a Mac user never loses a SIGINT to a stray
// selection; Ctrl+Shift+C/V keep working for Windows muscle memory.
const IS_MAC = window.limpet.platform === 'darwin';
document.body.classList.toggle('macos', IS_MAC);

// macOS window tiling (Window > Move & Resize) is Fn+Ctrl+arrow, with Shift
// and Option for the Arrange variants. Fn turns the arrows into Home, End,
// PageUp and PageDown, so those chords arrive here as Ctrl+Home and friends.
// Chromium hands them to the page before the menu (it only short-circuits Fn
// shortcuts on ordinary keys, such as Fn+Ctrl+F for Fill), so xterm would send
// an escape sequence to the shell and the menu item would never fire. Leaving
// the key unhandled, and unconsumed, lets Electron pass it on to the app menu.
// A key event does not say whether Fn was held, so a real Ctrl+Home on an
// external keyboard is handed over as well and no longer reaches the shell.
const MAC_TILING_KEYS = new Set(['Home', 'End', 'PageUp', 'PageDown']);
const isMacTilingChord = (e) => IS_MAC && e.ctrlKey && !e.metaKey && MAC_TILING_KEYS.has(e.key);

function handleKeys(e, id, term) {
  if (e.type !== 'keydown') return true;
  const k = e.key.toLowerCase();
  if (window.LimpetSettings.runAction(e, id)) return consumeKey(e);
  if (isMacTilingChord(e)) return false;
  if (macShortcut(e)) return consumeKey(e);
  if (IS_MAC && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    if (k === 'c') { copySelection(term); return consumeKey(e); }
    if (k === 'v') { pasteClipboard(id); return consumeKey(e); }
  }
  if (e.ctrlKey && e.shiftKey && k === 'c') { copySelection(term); return consumeKey(e); }
  if (e.ctrlKey && k === 'v') { pasteClipboard(id); return consumeKey(e); }
  // Ctrl+C: copy if something is (or was just) selected, otherwise let it through
  // as the usual interrupt. Not on a Mac, where Cmd+C is the copy.
  if (!IS_MAC && e.ctrlKey && !e.shiftKey && k === 'c') { if (copySelection(term)) return consumeKey(e); }
  return true;
}

// Terminal.app's fixed command-key shortcuts (macOS only; the rebindable ones
// live in Settings): Cmd+1..9 pick a tab, Cmd+K clears to start, Cmd+Plus /
// Cmd+Minus / Cmd+0 change the font size. Returns whether it handled the key.
function macShortcut(e) {
  if (!IS_MAC || !e.metaKey || e.ctrlKey || e.altKey || e.type !== 'keydown') return false;
  const code = e.code || '';
  if (!e.shiftKey && /^Digit[1-9]$/.test(code)) { selectTab(Number(code.slice(5))); return true; }
  if (!e.shiftKey && code === 'KeyK') { clearToStart(); return true; }
  if (code === 'Equal' || e.key === '+') { zoomFont(1); return true; }
  if (!e.shiftKey && code === 'Minus') { zoomFont(-1); return true; }
  if (!e.shiftKey && code === 'Digit0') { zoomFont(0); return true; }
  return false;
}

function selectTab(n) {
  const order = tabOrder();
  if (order[n - 1] !== undefined) activate(order[n - 1]);
}

// Clear the screen and the scrollback, keeping the line the cursor is on
// (Terminal's Shell > Clear to Start).
function clearToStart() {
  const t = tabs.get(activeId);
  if (!t) return;
  if (t.predict) t.predict.flush();
  t.term.clear();
}

// Font size steps through the setting, so every window and the next launch
// keep it; 0 puts the default back.
function zoomFont(step) {
  const S = window.LimpetSettings;
  const current = Number(S.get('terminal', 'fontSize')) || 12;
  const next = step === 0 ? S.defaultOf('terminal', 'fontSize') : Math.min(32, Math.max(8, current + step));
  if (next && next !== current) window.limpet.setSettings({ terminal: { fontSize: next } });
}

// Keys pressed while the terminal does not have focus (the tab bar, say).
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || window.LimpetSettings.isOpen() || document.querySelector('dialog[open]')) return;
  if (macShortcut(e)) { e.preventDefault(); e.stopPropagation(); }
});

// The application menu (macOS) picked something.
if (typeof window.limpet.onMenuAction === 'function') {
  window.limpet.onMenuAction((action) => {
    if (action === 'new-tab') newTab();
    else if (action === 'close-tab') { if (activeId !== null) closeTab(activeId); }
    else if (action === 'next-tab') cycleTabs(1);
    else if (action === 'prev-tab') cycleTabs(-1);
    else if (action === 'clear') clearToStart();
    else if (action === 'font-bigger') zoomFont(1);
    else if (action === 'font-smaller') zoomFont(-1);
    else if (action === 'font-reset') zoomFont(0);
    else if (action === 'settings') window.LimpetSettings.open();
    else if (action === 'find') window.LimpetTerminalUI?.openSearch();
    else if (action === 'accounts') document.getElementById('accounts-button').click();
    else if (action === 'help') document.getElementById('limpet-help')?.click();
  });
}

// macOS dims the title bar of a window that isn't the key window.
if (IS_MAC && typeof window.limpet.onWindowKey === 'function') {
  window.limpet.onWindowKey((key) => document.body.classList.toggle('window-inactive', !key));
}

// macOS hides the title bar while a window is full screen and the close,
// minimise and zoom buttons go with it (they only slide back in while the
// pointer rests at the top of the screen). The tab bar shows its own for as
// long as full screen lasts. mousedown is cancelled so a click on one leaves
// keyboard focus in the terminal.
const windowControls = document.getElementById('window-controls');
if (IS_MAC && windowControls && typeof window.limpet.onFullScreen === 'function') {
  const setFullScreen = (on) => document.body.classList.toggle('fullscreen', !!on);
  window.limpet.onFullScreen(setFullScreen);
  window.limpet.isFullScreen().then(setFullScreen).catch(() => {});
  windowControls.addEventListener('mousedown', (e) => e.preventDefault());
  windowControls.addEventListener('click', (e) => {
    const button = e.target.closest('button[data-action]');
    if (button) window.limpet.windowControl(button.dataset.action);
  });
}

function cycleTabs(dir) {
  const order = tabOrder();
  if (order.length < 2) return;
  const i = order.indexOf(activeId);
  activate(order[(i + dir + order.length) % order.length]);
}

document.getElementById('newtab').addEventListener('click', () => newTab());

// ---- terminal background ----
// A plain colour (the standard limpet one by default) or the generative
// backdrop drawn from what each tab is working on. Picked from the tab menu,
// applied to every tab, remembered across launches.
const BACKGROUNDS = [
  { name: 'Limpet', color: '#1e1e2e' },
  { name: 'Blue', color: '#16294d' },
  { name: 'Black', color: '#000000' },
  { name: 'Slate', color: '#2a2d3a' },
  { name: 'Forest', color: '#14291f' },
  { name: 'Plum', color: '#2b1b36' },
  { name: 'Ocean', color: '#0f2a33' },
];
// macOS also offers Terminal's Basic profile: black on white in Light Mode,
// white on black in Dark Mode, following the system as it changes.
if (IS_MAC) BACKGROUNDS.push({ name: 'Basic (follows Light or Dark Mode)', color: 'system' });
const DEFAULT_BACKGROUND = { mode: 'color', color: BACKGROUNDS[0].color };
const darkMode = window.matchMedia('(prefers-color-scheme: dark)');
const basicLight = () => IS_MAC && backgroundPref().mode === 'color' && backgroundPref().color === 'system' && !darkMode.matches;

// xterm colours. Windows and Linux keep the original palette. On a Mac the
// cursor, text and selection follow Terminal.app: a grey block cursor, soft
// white text and the system's selection blue; Basic in Light Mode also takes
// Terminal's own ANSI palette, which is made for a white background.
function termTheme() {
  if (!IS_MAC) return { background: 'rgba(30,30,46,0.25)', foreground: '#ffffff', cursor: '#f5e0dc', selectionBackground: '#585b70' };
  if (basicLight()) {
    return {
      background: 'rgba(255,255,255,0)', foreground: '#000000', cursor: '#7f7f7f', cursorAccent: '#ffffff',
      selectionBackground: 'rgba(0,110,255,0.24)', selectionInactiveBackground: 'rgba(0,0,0,0.12)',
      black: '#000000', red: '#990000', green: '#00a600', yellow: '#999900', blue: '#0000b2', magenta: '#b200b2', cyan: '#00a6b2', white: '#bfbfbf',
      brightBlack: '#666666', brightRed: '#e50000', brightGreen: '#00d900', brightYellow: '#e5e500', brightBlue: '#0000ff', brightMagenta: '#e500e5', brightCyan: '#00e5e5', brightWhite: '#e5e5e5',
    };
  }
  return {
    background: backgroundPref().color === 'system' ? 'rgba(0,0,0,0)' : 'rgba(30,30,46,0.25)',
    foreground: '#e6e6e6', cursor: '#9a9a9a', cursorAccent: '#1e1e1e',
    selectionBackground: 'rgba(100,150,225,0.42)', selectionInactiveBackground: 'rgba(255,255,255,0.16)',
  };
}
darkMode.addEventListener('change', () => { for (const [id, t] of tabs) applyBackground(t, id); });
let backgroundCache = null;

function backgroundPref() {
  if (backgroundCache) return backgroundCache;
  try {
    const saved = JSON.parse(localStorage.getItem('limpet.background') || 'null');
    if (saved && saved.mode === 'generative') backgroundCache = { mode: 'generative' };
    else if (saved && saved.mode === 'color' && BACKGROUNDS.some((b) => b.color === saved.color)) backgroundCache = { mode: 'color', color: saved.color };
  } catch (_) { /* storage unavailable: use the default */ }
  if (!backgroundCache) backgroundCache = { ...DEFAULT_BACKGROUND };
  return backgroundCache;
}

function setBackground(pref) {
  backgroundCache = pref;
  try { localStorage.setItem('limpet.background', JSON.stringify(pref)); } catch (_) { /* not remembered, still applied */ }
  for (const [id, t] of tabs) applyBackground(t, id);
}

function applyBackground(tab, id) {
  const pref = backgroundPref();
  if (IS_MAC) tab.term.options.theme = termTheme();
  if (pref.mode === 'color') {
    clearTimeout(tab.backdropTimer);
    tab.backdropTimer = null;
    tab.pane.style.backgroundImage = '';
    tab.pane.style.backgroundColor = pref.color === 'system' ? (basicLight() ? '#ffffff' : '#1e1e1e') : pref.color;
    tab.pane.classList.toggle('basic-light', basicLight());
    tab.pane.classList.remove('has-backdrop');
    tab.tabEl.classList.remove('generating');
    return;
  }
  tab.pane.style.backgroundColor = '';
  tab.pane.classList.remove('basic-light');
  if (tab.backdropUrl) {
    tab.pane.style.backgroundImage = `url("${tab.backdropUrl}")`;
    tab.pane.classList.add('has-backdrop');
  } else if (id !== undefined) {
    scheduleBackdropCandidate(id, tab);
  }
}

// ---- generative backgrounds: one-time install ----
// The generator and its model aren't in the repo. Picking Generative without
// them asks first, then the main process downloads them while a notice shows
// progress (in every window). If the install fails or is cancelled, the colour
// that was on before comes back.
let setupPrompt = null;
let setupNotice = null;
let setupNoticeTimer = null;
let setupFallback = null;

const currentColour = () => {
  const pref = backgroundPref();
  return pref.mode === 'color' ? pref : { ...DEFAULT_BACKGROUND };
};
const focusActiveTerm = () => { const t = tabs.get(activeId); if (t) t.term.focus(); };

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

async function chooseGenerative() {
  const setup = await window.limpet.backdropSetupState();
  if (setup.state === 'ready') setBackground({ mode: 'generative' });
  else if (setup.state === 'installing') startGenerativeSetup(currentColour());
  else showSetupPrompt(setup, currentColour());
}

function startGenerativeSetup(fallback) {
  setupFallback = fallback;
  setBackground({ mode: 'generative' });
  renderSetupNotice({ state: 'installing', stage: 'generator' });
  window.limpet.installBackdrop().catch(() => {}); // the outcome arrives via onBackdropSetup
}

function closeSetupPrompt() {
  if (!setupPrompt) return;
  setupPrompt.remove();
  setupPrompt = null;
  focusActiveTerm();
}

function showSetupPrompt(setup, fallback) {
  closeSetupPrompt();
  const overlay = element('div', 'setup-overlay');
  const card = element('div', 'setup-prompt');
  card.setAttribute('role', 'dialog');
  card.append(
    element('div', 'title', 'Generative backgrounds'),
    element('p', '', 'Each tab gets a small pixel-art picture of what it is working on, made by an image model that runs on this PC. Nothing from your terminal leaves the machine.'),
    element('p', '', 'Setting it up downloads about 675 MB once (the stable-diffusion.cpp generator and the SDXS image model) and needs 2 GB of free disk space. Install it now?'),
  );
  if (setup.dir) card.append(element('p', 'where', setup.dir));
  const install = element('button', 'install', 'Install');
  const later = element('button', 'later', 'Not now');
  install.addEventListener('click', () => { closeSetupPrompt(); startGenerativeSetup(fallback); });
  later.addEventListener('click', () => { closeSetupPrompt(); setBackground(fallback); });
  const actions = element('div', 'actions');
  actions.append(later, install);
  card.append(actions);
  overlay.append(card);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) later.click(); });
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); later.click(); }
  });
  document.body.appendChild(overlay);
  setupPrompt = overlay;
  install.focus();
}
// Keep the keyboard on the prompt while it is up (a tab activating would
// otherwise hand focus back to its terminal).
document.addEventListener('focusin', (e) => {
  if (setupPrompt && !setupPrompt.contains(e.target)) setupPrompt.querySelector('.install').focus();
});

function closeSetupNotice() {
  clearTimeout(setupNoticeTimer);
  if (setupNotice) setupNotice.remove();
  setupNotice = null;
}

const SETUP_STAGES = {
  generator: () => 'Fetching the image generator…',
  model: (u) => `Downloading the image model: ${Math.round(u.received / 1048576)} of ${Math.round(u.total / 1048576)} MB`,
  verify: () => 'Checking the download…',
};

// Built once per state; progress ticks only update the text and bar, so a
// button is never swapped out from under a click.
function renderSetupNotice(update) {
  clearTimeout(setupNoticeTimer);
  if (!setupNotice || setupNotice.dataset.state !== update.state) {
    closeSetupNotice();
    const notice = element('div', 'setup-notice');
    notice.dataset.state = update.state;
    const body = element('div', 'text');
    const actions = element('div', 'actions');
    const dismiss = element('button', 'dismiss', '×');
    dismiss.title = 'Close';
    dismiss.addEventListener('click', closeSetupNotice);
    if (update.state === 'installing') {
      const bar = element('div', 'bar');
      bar.append(element('div', 'fill'));
      const cancel = element('button', 'cancel', 'Cancel');
      cancel.title = 'The download so far is kept; installing again picks up where it stopped';
      cancel.addEventListener('click', () => window.limpet.cancelBackdropSetup());
      actions.append(cancel);
      notice.append(element('div', 'head', 'Installing generative backgrounds'), body, bar, actions);
    } else if (update.state === 'error') {
      const retry = element('button', 'retry', 'Retry');
      retry.addEventListener('click', () => startGenerativeSetup(currentColour()));
      actions.append(retry, dismiss);
      notice.append(element('div', 'head', "Couldn't install generative backgrounds"), body, actions);
    } else {
      actions.append(dismiss);
      notice.append(element('div', 'head', 'Generative backgrounds are installed'), body, actions);
    }
    document.body.appendChild(notice);
    setupNotice = notice;
  }
  const text = setupNotice.querySelector('.text');
  if (update.state === 'installing') {
    const stage = SETUP_STAGES[update.stage] || SETUP_STAGES.generator;
    text.textContent = stage(update);
    const fill = setupNotice.querySelector('.fill');
    fill.style.width = update.stage === 'model' && update.total ? `${Math.min(100, (100 * update.received) / update.total)}%` : update.stage === 'verify' ? '100%' : '0%';
  } else if (update.state === 'error') {
    text.textContent = update.message || 'The setup stopped without saying why.';
  } else {
    text.textContent = 'A tab gets its picture once it has some output and goes quiet.';
    setupNoticeTimer = setTimeout(closeSetupNotice, 10000);
  }
}

window.limpet.onBackdropSetup((update) => {
  if (update.state === 'installing') { renderSetupNotice(update); return; }
  if (update.state === 'ready') {
    setupFallback = null;
    renderSetupNotice(update);
    // Start each tab's idle timer now that a picture can be made.
    for (const [id, t] of tabs) applyBackground(t, id);
    return;
  }
  if (backgroundPref().mode === 'generative') setBackground(setupFallback || { ...DEFAULT_BACKGROUND });
  setupFallback = null;
  if (update.state === 'error') renderSetupNotice(update);
  else closeSetupNotice();
});

// Generative was picked before it could be installed (or its files were
// removed since): offer the install again, or go back to a colour.
async function offerSetupAtStartup() {
  const setup = await window.limpet.backdropSetupState();
  if (setup.state === 'installing') renderSetupNotice(setup);
  else if (setup.state === 'missing' && !setup.disabled) showSetupPrompt(setup, { ...DEFAULT_BACKGROUND });
}

// ---- Account menu: right-click a tab ----
// Lists every signed-in limpet account (claude, claude1, ..., codex, codex1,
// ...) with how much of its 5-hour and weekly limits is left, marks the one
// whose agent is running under this tab's shell, and on a pick asks the main
// process to move the chat there: exit the running agent and resume the same
// conversation under the pick. Accounts that aren't signed in are left out;
// a footer names the commands to run to sign in to more.
let accountMenu = null;

function closeAccountMenu() {
  if (!accountMenu) return;
  const restoreFocus = accountMenu.contains(document.activeElement);
  accountMenu.remove();
  accountMenu = null;
  if (restoreFocus) document.getElementById(IS_MAC ? 'newtab' : 'accounts-button').focus();
}
document.addEventListener('mousedown', (e) => { if (accountMenu && !accountMenu.contains(e.target)) closeAccountMenu(); });
// Escape closes the menu and goes no further: the terminal keeps the keyboard
// while the menu is up, and an ESC byte reaching the shell makes zsh read the
// next key as a Meta chord (ESC ' is quote-line, ESC e a word command).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !accountMenu) return;
  e.preventDefault();
  e.stopPropagation();
  closeAccountMenu();
}, true);
window.addEventListener('blur', closeAccountMenu);

// "resets in 2h 10m" for an ISO time; '' if unknown.
function resetText(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return '';
  if (ms <= 0) return ', reset due';
  const mins = Math.round(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h >= 48) return `, resets in ${Math.round(h / 24)}d`;
  return h ? `, resets in ${h}h ${m}m` : `, resets in ${m}m`;
}

// Fill an item's usage cell from a usage.js result: "5h 88% · wk 70%" (percent
// left), coloured by the tighter of the two, reset times in the tooltip.
function renderUsage(el, usage) {
  if (!usage || usage.error) {
    el.textContent = usage && usage.error ? (/sign.in expired|not signed in/i.test(usage.error) ? 'Sign in required' : /no way to read|no limits/i.test(usage.error) ? 'Usage not supported' : 'Usage unavailable') : 'Usage unavailable';
    el.title = usage && usage.error ? usage.error : '';
    el.className = 'usage na';
    return;
  }
  const pct = (w) => (w ? `${w.left}%` : '–');
  el.textContent = `5h ${pct(usage.fiveHour)} · wk ${pct(usage.weekly)}`;
  const lowest = Math.min(...[usage.fiveHour, usage.weekly].filter(Boolean).map((w) => w.left));
  el.className = `usage ${lowest <= 10 ? 'low' : lowest <= 30 ? 'mid' : 'ok'}`;
  el.title = [
    usage.fiveHour ? `5-hour window: ${usage.fiveHour.left}% left${resetText(usage.fiveHour.resetsAt)}` : '5-hour window: no data',
    usage.weekly ? `Weekly: ${usage.weekly.left}% left${resetText(usage.weekly.resetsAt)}` : 'Weekly: no data',
    usage.plan ? `Plan: ${usage.plan}` : '',
  ].filter(Boolean).join('\n');
}

async function showAccountMenu(id, tabEl) {
  closeAccountMenu();
  const menu = document.createElement('div');
  menu.className = 'account-menu';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', 'Agent accounts and appearance');
  menu.tabIndex = -1;
  menu.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const choices = [...menu.querySelectorAll('button, [role=button]')];
    if (!choices.length) return;
    e.preventDefault();
    const i = choices.indexOf(document.activeElement);
    const n = e.key === 'Home' ? 0 : e.key === 'End' ? choices.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
    choices[n].focus();
  });
  menu.dataset.sessionId = String(id);
  const r = tabEl.getBoundingClientRect();
  menu.style.left = `${Math.round(r.left)}px`;
  menu.style.top = `${Math.round(r.bottom + 2)}px`;
  const head = document.createElement('div');
  head.className = 'head';
  head.textContent = 'Accounts · looking for a session…';
  menu.appendChild(head);
  document.body.appendChild(menu);
  accountMenu = menu;
  menu.focus();
  const placeMenu = () => { menu.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - menu.offsetWidth - 4))}px`; };
  placeMenu();
  menu.classList.add('pending');  // picks wait until the current session is known

  let listed;
  try { listed = await window.limpet.claudeAccounts(id); } catch (e) {
    if (accountMenu === menu) head.textContent = `Accounts · could not list them: ${(e && e.message) || e}`;
    return;
  }
  if (accountMenu !== menu) return;
  const { accounts: all = [], more = [] } = listed || {};
  const items = new Map();
  const footer = document.createElement('div');
  footer.className = 'more';
  footer.textContent = `Future requests use the selected account and provider.${more.length ? ` Sign in to more: ${more.join(', ')}` : ''}`;
  footer.title = 'Run one of these in a tab and /login; it appears here once signed in';
  const none = document.createElement('div');
  none.className = 'none';
  none.textContent = 'No accounts signed in';
  const addItem = (a) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'item';
    item.dataset.cmd = a.cmd;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = a.cmd;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = a.email || (a.loggedIn ? 'signed in' : 'not signed in');
    const use = document.createElement('span');
    use.className = 'usage';
    use.textContent = a.loggedIn ? '…' : '';
    item.append(name, who, use);
    item.addEventListener('click', () => pickAccount(id, a.cmd, menu));
    menu.insertBefore(item, footer);
    items.set(a.cmd, item);
    if (none.parentNode) none.remove();
    return item;
  };
  menu.appendChild(footer);
  for (const a of all) if (a.loggedIn) addItem(a);
  if (!items.size) menu.insertBefore(none, footer);

  // Usage limits come from the network; fill them in as they land.
  window.limpet.claudeUsage(id).then((rows) => {
    if (accountMenu !== menu) return;
    for (const { cmd, usage } of rows || []) {
      const item = items.get(cmd);
      if (item) renderUsage(item.querySelector('.usage'), usage);
    }
  }).catch(() => {
    if (accountMenu === menu) for (const item of items.values()) renderUsage(item.querySelector('.usage'), { error: 'Could not fetch usage; reopen Accounts to retry' });
  });

  // Background: colour swatches, or the generative backdrop.
  const bg = document.createElement('div');
  bg.className = 'bg';
  const bgLabel = document.createElement('span');
  bgLabel.className = 'label';
  bgLabel.textContent = 'Background';
  bg.appendChild(bgLabel);
  const pref = backgroundPref();
  for (const b of BACKGROUNDS) {
    const swatch = document.createElement('button');
    swatch.className = 'swatch';
    if (b.color === 'system') swatch.style.background = 'linear-gradient(135deg, #ffffff 50%, #1e1e1e 50%)';
    else swatch.style.backgroundColor = b.color;
    swatch.title = b.name;
    swatch.setAttribute('aria-label', `${b.name} background`);
    swatch.dataset.color = b.color;
    if (pref.mode === 'color' && pref.color === b.color) swatch.classList.add('selected');
    swatch.addEventListener('click', () => { setBackground({ mode: 'color', color: b.color }); closeAccountMenu(); });
    bg.appendChild(swatch);
  }
  const gen = document.createElement('button');
  gen.className = 'gen';
  gen.textContent = 'Generative';
  gen.title = 'A local AI image of whatever each tab is working on';
  if (pref.mode === 'generative') gen.classList.add('selected');
  gen.addEventListener('click', () => { closeAccountMenu(); chooseGenerative(); });
  bg.appendChild(gen);
  menu.appendChild(bg);
  menu.appendChild(window.LimpetSettings.menuItem(closeAccountMenu));

  // Finding the session walks the process tree (about a second); the list is
  // usable meanwhile.
  let current;
  try { current = await window.limpet.claudeSession(id); } catch (e) {
    if (accountMenu === menu) head.textContent = `Could not find this tab's session: ${(e && e.message) || e}`;
    return;  // still unknown -> picks stay disabled
  }
  if (accountMenu !== menu) return;
  menu.classList.remove('pending');
  menu.dataset.current = current ? current.cmd : '';
  if (current) {
    head.textContent = `Chat is on ${current.cmd}${current.status ? ` (${current.status})` : ''} · pick another to move it`;
    // The account the chat is on is always listed, signed in or not.
    const item = items.get(current.cmd) || addItem(all.find((a) => a.cmd === current.cmd) || { cmd: current.cmd, kind: current.kind, email: '', loggedIn: false });
    item.classList.add('current');
    item.setAttribute('aria-current', 'true');
  } else {
    head.textContent = 'No agent session in this tab · pick an account to start one';
  }
}

// Keep switch outcomes beside their terminal, including when the account picker
// was dismissed while the backend was still preparing or verifying the launch.
function showAgentSwitchResult(id, cmd, result) {
  const tab = tabs.get(id);
  if (!tab) return;
  tab.pane.querySelector('.agent-switch-result')?.remove();
  const card = document.createElement('section');
  card.className = 'failover-banner agent-switch-result';
  card.style.cssText = 'max-height:calc(100% - 28px);overflow:auto;';
  card.setAttribute('aria-label', 'Agent switch result');
  const message = document.createElement('div');
  message.className = 'text';
  message.setAttribute('role', 'status');
  const method = { resume: 'Native conversation resume', import: 'Imported conversation', handoff: 'Conversation handoff', fresh: 'New conversation' }[result?.how] || 'Agent launch';
  if (!result || result.ok === false || result.error) {
    message.textContent = `Could not switch to ${cmd}: ${result?.reason || result?.error || 'No result was received.'}`;
  } else if (result.verified && result.verification === 'session') {
    message.textContent = `${method}: ${cmd} resumed the requested saved conversation.`;
  } else {
    const observed = result.verification === 'process' ? 'The new agent process was detected; conversation continuity is not verified.' : 'The new conversation could not be verified yet. Check the terminal for login prompts or startup errors before trying again.';
    message.textContent = `${method} to ${cmd}. ${observed}`;
  }
  if (result?.crossProvider) message.textContent += ' Future requests use the destination provider.';
  card.append(message);
  const actions = document.createElement('div');
  actions.className = 'actions';
  if (result?.recovery) {
    const guidance = document.createElement('p');
    guidance.textContent = 'To resume the previous conversation, first check whether the new agent is still running. Copy this command and run it at a shell prompt.';
    const command = document.createElement('textarea');
    command.readOnly = true;
    command.value = String(result.recovery);
    command.setAttribute('aria-label', 'Previous conversation recovery command');
    command.style.cssText = 'box-sizing:border-box;width:100%;resize:vertical;background:#313244;color:#cdd6f4;border:1px solid #6c7086;';
    const copy = document.createElement('button');
    copy.textContent = 'Copy recovery command';
    copy.onclick = async () => {
      try { await window.limpet.clipboardCopy(command.value); copy.textContent = 'Copied'; }
      catch { copy.textContent = 'Copy failed; select the command above'; }
    };
    card.append(guidance, command);
    actions.append(copy);
  }
  const dismiss = document.createElement('button');
  dismiss.textContent = 'Dismiss';
  dismiss.onclick = () => { card.remove(); tab.term.focus(); };
  actions.append(dismiss); card.append(actions); tab.pane.append(card);
  window.LimpetTerminalUI?.announce(message.textContent, id);
}

async function pickAccount(id, cmd, menu) {
  if (menu.classList.contains('busy') || menu.classList.contains('pending')) return;
  if (menu.dataset.current === cmd) { closeAccountMenu(); return; }
  menu.classList.add('busy');
  menu.querySelector('.head').textContent = `Preparing ${cmd} and checking the conversation...`;
  let result;
  try {
    result = await window.limpet.claudeSwitch(id, cmd);
  } catch (error) {
    result = { ok: false, reason: error.message || String(error) };
  }
  showAgentSwitchResult(id, cmd, result);
  if (accountMenu === menu) closeAccountMenu();
  const t = tabs.get(id);
  if (t) t.term.focus();
}

// ---- drag-drop: paste files into the current session ----
const dropEl = document.getElementById('drop');
let dragDepth = 0;
const isFileDrag = (e) => Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); dragDepth++; dropEl.classList.add('show');
});
window.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; dropEl.classList.remove('show'); }
});
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropEl.classList.remove('show');
  // File.path is gone (Electron 32); the preload asks webUtils for the path.
  const paths = Array.from(e.dataTransfer.files).map((f) => window.limpet.pathForFile(f)).filter(Boolean);
  if (paths.length && activeId !== null) await window.limpet.dropFiles(activeId, paths);
  const t = tabs.get(activeId);
  if (t) t.term.focus();
});

function activateDockTab(id) {
  if (!tabs.has(id)) return false;
  activate(id);
  dockSeen[id] = Date.now();
  return true;
}

// For the Dock panel: when each tab was last in front of the user, and the end
// of its screen (the main process picks the lines worth showing).
const dockSeen = {};
function markDockSeen() {
  if (activeId != null && document.hasFocus() && !document.hidden) dockSeen[activeId] = Date.now();
}
window.addEventListener('focus', markDockSeen);
setInterval(markDockSeen, 1000);
function dockSnapshot() {
  markDockSeen();
  const lines = {};
  for (const [id, t] of tabs) {
    const buf = t.term.buffer.active;
    const rows = [];
    for (let y = Math.max(0, buf.length - 80); y < buf.length; y++) {
      const line = buf.getLine(y);
      if (line) rows.push(line.translateToString(true));
    }
    lines[id] = rows;
  }
  return { active: activeId, order: tabOrder(), seen: { ...dockSeen }, lines };
}

const launchParams = new URLSearchParams(window.location.search);
// A spare window waits for a tab to be dragged into it; an empty one for the Dock panel's tab.
if (launchParams.get('spare') !== '1' && launchParams.get('empty') !== '1') {
  window.limpet.restoreWorkspace().then(async (saved) => {
    if (saved.length) { for (const entry of saved) await newTab(null, entry.title, entry.cwd); }
    else await newTab();
    if (backgroundPref().mode === 'generative') offerSetupAtStartup();
  }).catch((error) => { console.error('[limpet] workspace restore failed:', error); if (!tabs.size) newTab(); });
}
setTimeout(syncSize, 120);
