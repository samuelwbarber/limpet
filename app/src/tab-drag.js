// Dragging tabs between windows, the main-process half (tab-drag-ui.js is the
// page half). The page the drag started in (the holder) keeps the pointer
// captured for the whole drag and only reports start / end / cancel; from there
// the main process follows the real cursor, because only it knows where every
// window is. A drag is always in one of two modes:
//   strip  - the tab is in `host`'s tab strip and slides along it
//   window - the tab is the only one in `host`, and that window follows the cursor
// Leaving a strip tears the tab off into a window; entering another window's
// strip docks it there. Both can happen any number of times in one drag.
//
// Moving a tab moves its live PTY *and* what is on its screen. Output lives in
// the page's xterm, so the old page serialises it (tab:hold -> tab:snapshot),
// output arriving meanwhile queues in the session, and the new page replays
// the snapshot before the queue (term:restore, sent from term:ready).
//
// Tearing off must not wait for a page to load, so a hidden spare window is
// kept ready once the pointer goes near the tabs.

const TICK_MS = 8;
const LEAVE_Y = 22; // how far past the strip the cursor goes before a tab tears off
const LEAVE_X = 40;
const SPARE_IDLE_MS = 60000;

function createTabDrag({ screen, ipcMain, sessions, windows, newWindow, flushSessionUi, saveWorkspace }) {
  let recency = []; // window ids, most recently focused first
  let spare = null; // { win, loaded }
  let spareTimer = null;
  let drag = null;
  const waits = new Map(); // key -> resolve

  const alive = (win) => !!win && !win.isDestroyed();
  const owned = (win) => [...sessions.values()].filter((s) => s.ownerId === win.webContents.id);
  const isSpare = (win) => !!spare && spare.win === win;
  const send = (win, channel, payload) => { if (alive(win)) win.webContents.send(channel, payload); };
  const inset = (win) => {
    const b = win.getBounds(); const c = win.getContentBounds();
    return { x: c.x - b.x, y: c.y - b.y };
  };

  function wait(key, ms) {
    return new Promise((resolve) => {
      const done = (value) => { clearTimeout(timer); waits.delete(key); resolve(value); };
      const timer = setTimeout(() => done(null), ms);
      waits.set(key, done);
    });
  }
  const answer = (key, value) => { const done = waits.get(key); if (done) done(value); };

  // ---- spare window ----
  function warm() {
    if (!spare || !alive(spare.win)) {
      const win = newWindow({ spare: true });
      spare = { win, loaded: new Promise((resolve) => { win.webContents.once('did-finish-load', resolve); win.once('closed', resolve); }) };
    }
    clearTimeout(spareTimer);
    spareTimer = setTimeout(dropSpare, SPARE_IDLE_MS);
    return spare;
  }
  function dropSpare() {
    clearTimeout(spareTimer);
    if (drag) { spareTimer = setTimeout(dropSpare, SPARE_IDLE_MS); return; }
    const win = spare && spare.win;
    spare = null;
    if (alive(win)) win.destroy();
  }
  async function takeSpare() {
    const { win, loaded } = warm();
    await loaded;
    if (!alive(win)) return null;
    clearTimeout(spareTimer);
    spare = null;
    return win;
  }
  // A window whose only tab was docked elsewhere. The holder has to stay (it
  // has the pointer), so it just turns invisible until the drag ends.
  function retire(d, win) {
    if (!alive(win) || owned(win).length) return;
    if (win === d.holder) { win.setOpacity(0); return; }
    win.hide();
    if (spare && alive(spare.win)) { win.destroy(); return; }
    spare = { win, loaded: Promise.resolve() };
    clearTimeout(spareTimer);
    spareTimer = setTimeout(dropSpare, SPARE_IDLE_MS);
  }

  // ---- moving one session to another window ----
  async function transfer(sess, target, adopt) {
    const from = windows.get(sess.ownerId);
    if (!alive(from) || !alive(target) || from === target) return false;
    sess.ready = false; // output queues from here on
    const gotSnapshot = wait(`snap:${sess.id}:${from.webContents.id}`, 1500);
    send(from, 'tab:hold', sess.id);
    const snapshot = await gotSnapshot;
    if (!sessions.has(sess.id) || !alive(target)) {
      if (sessions.has(sess.id) && alive(from)) { sess.ready = true; flushSessionUi(sess); }
      return false;
    }
    const targetId = target.webContents.id;
    sess.ownerId = targetId;
    sess.restore = { id: sess.id, snapshot };
    const gotAdopted = wait(`adopted:${sess.id}:${targetId}`, 2500);
    send(target, 'tab:adopt', { id: sess.id, title: sess.title || 'limpet', ...adopt });
    await gotAdopted;
    send(from, 'tab:release', sess.id);
    return sessions.has(sess.id) && alive(target);
  }

  // ---- the drag ----
  function follow(win, d, p) {
    win.setBounds({ x: Math.round(p.x - d.grab.x), y: Math.round(p.y - d.grab.y), width: d.size.width, height: d.size.height });
  }

  // The window whose tab strip is under the cursor, if nothing of ours covers it.
  function stripAt(p, except) {
    const candidates = [...windows.values()].filter((w) => alive(w) && w !== except && !isSpare(w)
      && w.isVisible() && !w.isMinimized() && w.getOpacity() > 0 && owned(w).length);
    const rank = (w) => { const i = recency.indexOf(w.webContents.id); return i === -1 ? Infinity : i; };
    candidates.sort((a, b) => rank(a) - rank(b));
    for (const w of candidates) {
      const b = w.getBounds();
      if (p.x < b.x || p.x >= b.x + b.width || p.y < b.y || p.y >= b.y + b.height) continue;
      const c = w.getContentBounds();
      return p.y >= c.y && p.y < c.y + drag.barHeight ? w : null;
    }
    return null;
  }

  function nearStrip(win, p) {
    const c = win.getContentBounds();
    return p.x >= c.x - LEAVE_X && p.x < c.x + c.width + LEAVE_X
      && p.y >= c.y - LEAVE_Y && p.y < c.y + drag.barHeight + LEAVE_Y;
  }

  function tick() {
    const d = drag;
    if (!d) return;
    if (!sessions.has(d.sess.id) || !alive(d.host) || !alive(d.holder)) { finish(d); return; }
    const p = screen.getCursorScreenPoint();
    if (d.last && p.x === d.last.x && p.y === d.last.y && !d.changed) return;
    d.last = p;
    d.changed = false;
    if (alive(d.moving)) follow(d.moving, d, p);
    if (d.busy || d.ending) return;
    if (d.mode === 'window') {
      const target = stripAt(p, d.host);
      if (target) run(d, () => dock(d, target, p));
    } else if (nearStrip(d.host, p)) {
      send(d.host, 'tab:drag-over', { id: d.sess.id, x: p.x - d.host.getContentBounds().x });
    } else {
      run(d, () => tearOff(d, p));
    }
  }

  // Window changes are asynchronous: one at a time, and an end or cancel that
  // arrives during one waits for it.
  function run(d, change) {
    d.busy = true;
    Promise.resolve().then(change)
      .catch((e) => console.error('[limpet] tab drag:', e.message))
      .then(() => { d.busy = false; d.changed = true; if (d.ending) conclude(d); });
  }

  async function tearOff(d, p) {
    if (owned(d.host).length <= 1) { // nothing would stay behind: move the window itself
      send(d.host, 'tab:drag-end', { id: d.sess.id });
      beginWindow(d, d.host, p);
      return;
    }
    const from = d.host;
    const size = from.isMaximized() ? from.getNormalBounds() : from.getBounds();
    const work = screen.getDisplayNearestPoint(p).workArea;
    const win = await takeSpare();
    if (!win) return;
    d.size = { width: Math.min(size.width, work.width), height: Math.min(size.height, work.height) };
    const edge = inset(win);
    d.grab = { x: edge.x + d.stripLeft + d.offX, y: edge.y + d.tabTop + d.offY };
    d.moving = win;
    follow(win, d, screen.getCursorScreenPoint());
    const moved = await transfer(d.sess, win, {});
    if (!moved) { d.moving = null; retire(d, win); return; }
    d.host = win;
    d.mode = 'window';
    win.showInactive(); // the holder keeps the keyboard, so Esc still cancels
    win.moveTop();
  }

  function beginWindow(d, win, p) {
    if (win.isMaximized()) win.unmaximize();
    const b = win.getBounds();
    const edge = inset(win);
    d.size = { width: b.width, height: b.height };
    d.grab = { x: edge.x + d.stripLeft + d.offX, y: edge.y + d.tabTop + d.offY };
    d.mode = 'window';
    d.moving = win;
    follow(win, d, p);
  }

  async function dock(d, target, p) {
    const from = d.host;
    target.moveTop();
    touch(target);
    const moved = await transfer(d.sess, target, {
      drag: { x: p.x - target.getContentBounds().x, offX: d.offX },
    });
    if (!moved) return;
    d.moving = null;
    d.host = target;
    d.mode = 'strip';
    retire(d, from);
  }

  async function undo(d) {
    if (d.host === d.origin) {
      if (d.mode === 'window') d.origin.setBounds(d.originBounds);
      return;
    }
    const from = d.host;
    const moved = await transfer(d.sess, d.origin, { index: d.originIndex });
    if (!moved) return;
    d.origin.setOpacity(1);
    d.origin.setBounds(d.originBounds);
    d.host = d.origin;
    d.moving = null;
    retire(d, from);
  }

  function start(event, info) {
    const sess = sessions.get(Number(info && info.id));
    const win = windows.get(event.sender.id);
    const nums = ['offX', 'offY', 'stripLeft', 'tabTop', 'barHeight', 'index'].map((k) => Number(info && info[k]));
    if (drag || !sess || sess.ownerId !== event.sender.id || !alive(win) || !nums.every(Number.isFinite)) return false;
    const [offX, offY, stripLeft, tabTop, barHeight, index] = nums;
    drag = {
      sess, holder: win, host: win, origin: win, originBounds: win.getBounds(), originIndex: index,
      mode: 'strip', moving: null, size: null, grab: null, busy: false, ending: null, last: null, changed: true,
      offX, offY, stripLeft, tabTop, barHeight,
    };
    if (owned(win).length > 1) warm();
    else beginWindow(drag, win, screen.getCursorScreenPoint());
    drag.timer = setInterval(tick, TICK_MS);
    return true;
  }

  function end(event, how) {
    const d = drag;
    if (!d || d.ending || event.sender.id !== d.holder.webContents.id) return;
    if (!d.busy && how === 'drop') tick(); // catch up with where the pointer was let go
    d.ending = how;
    if (!d.busy) conclude(d);
  }

  function conclude(d) {
    if (d.ending === 'cancel' && !d.undone) { d.undone = true; run(d, () => undo(d)); return; }
    finish(d);
  }

  function finish(d) {
    if (drag !== d) return;
    clearInterval(d.timer);
    drag = null;
    send(d.holder, 'tab:drag-done');
    if (alive(d.host)) {
      send(d.host, 'tab:drag-end', { id: d.sess.id, cancel: d.ending === 'cancel' });
      if (owned(d.host).length) { d.host.setOpacity(1); d.host.show(); d.host.focus(); }
    }
    if (alive(d.holder)) {
      // Emptied by the drag: gone. Still has tabs (a failed move): visible again.
      if (owned(d.holder).length) d.holder.setOpacity(1); else d.holder.destroy();
    }
    saveWorkspace();
  }

  function touch(win) {
    const id = win.webContents.id;
    recency = [id, ...recency.filter((x) => x !== id)];
  }

  function track(win, { isSpareWindow = false } = {}) {
    const id = win.webContents.id;
    if (!isSpareWindow) touch(win);
    win.on('focus', () => touch(win));
    win.webContents.on('render-process-gone', () => { if (drag && (drag.holder === win || drag.host === win)) finish(drag); });
    win.on('closed', () => {
      recency = recency.filter((x) => x !== id);
      if (spare && spare.win === win) spare = null;
      if (drag && (drag.holder === win || drag.host === win)) finish(drag);
      // The hidden spare must not keep the app open by itself.
      if (spare && ![...windows.values()].some((w) => alive(w) && w !== spare.win)) dropSpare();
    });
  }

  ipcMain.on('tab:warm', (event) => { const w = windows.get(event.sender.id); if (w && !drag && owned(w).length > 1) warm(); });
  ipcMain.handle('tab:drag-start', start);
  ipcMain.on('tab:drag-stop', (event, how) => end(event, how === 'cancel' ? 'cancel' : 'drop'));
  ipcMain.on('tab:snapshot', (event, { id, snapshot } = {}) => answer(`snap:${id}:${event.sender.id}`, snapshot || null));
  ipcMain.on('tab:adopted', (event, id) => answer(`adopted:${id}:${event.sender.id}`, true));
  ipcMain.on('tab:order', (event, ids) => {
    if (!Array.isArray(ids)) return;
    ids.forEach((id, i) => { const s = sessions.get(id); if (s && s.ownerId === event.sender.id) s.order = i; });
    saveWorkspace();
  });

  return { track };
}

module.exports = { createTabDrag };
