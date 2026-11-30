// Dragging tabs, the page half (see tab-drag.js for the main-process half).
// The page turns a press-and-move on a tab into a drag, draws the tab sliding
// along the strip while the others make room, and hands a tab's terminal
// (screen, scrollback, modes) over when it moves to another window.
/* global tabs, tabstrip, newTab, removeTab, activate, activeId, syncSize, closeAccountMenu, redrawPeeks, writeData, SerializeAddon */
(() => {
  const SLOP = 4;
  const SLIDE = { duration: 160, easing: 'cubic-bezier(0.2, 0, 0, 1)' };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const bar = document.getElementById('tabbar');
  const tabEls = () => [...tabstrip.querySelectorAll('.tab')];

  // Change the strip, then slide every tab from where it was to where it is.
  function flip(change) {
    const before = new Map(tabEls().map((el) => [el, el.getBoundingClientRect().left]));
    const result = change();
    if (!reduced.matches) {
      for (const el of tabEls()) {
        if (!before.has(el) || el.classList.contains('dragging')) continue;
        const dx = before.get(el) - el.getBoundingClientRect().left;
        if (Math.abs(dx) > 0.5) el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], SLIDE);
      }
    }
    return result;
  }

  // The Map's order is the tab order (Ctrl+Tab, Ctrl+1...); keep it as shown.
  function syncOrder() {
    const ids = tabEls().map((el) => Number(el.dataset.sessionId)).filter((id) => tabs.has(id));
    const entries = ids.map((id) => [id, tabs.get(id)]);
    for (const id of ids) tabs.delete(id);
    for (const [id, t] of entries) tabs.set(id, t);
    window.limpet.tabOrder(ids);
  }

  // ---- sliding along the strip ----
  let slide = null; // { id, el, offX, boxes, index, home }
  function beginSlide(id, offX) {
    endSlide(false);
    const el = tabEls().find((x) => Number(x.dataset.sessionId) === id);
    if (!el) return;
    for (const a of tabEls().flatMap((x) => x.getAnimations())) a.cancel();
    const boxes = tabEls().map((x) => { const r = x.getBoundingClientRect(); return { el: x, left: r.left, width: r.width }; });
    const home = boxes.findIndex((b) => b.el === el);
    slide = { id, el, offX: Math.min(offX, boxes[home].width - 8), boxes, home, index: home };
    el.classList.add('dragging');
    document.body.classList.add('tab-dragging');
  }

  function slideTo(x) {
    if (!slide) return;
    const { el, boxes, home, offX } = slide;
    const me = boxes[home];
    const last = boxes[boxes.length - 1];
    const left = Math.max(boxes[0].left, Math.min(x - offX, last.left + last.width - me.width));
    el.style.transform = `translateX(${left - me.left}px)`;
    const gap = boxes.length > 1 ? Math.max(0, boxes[1].left - boxes[0].left - boxes[0].width) : 0;
    let index = home;
    boxes.forEach((b, i) => {
      if (i === home) return;
      const middle = b.left + b.width / 2;
      let shift = 0;
      if (i < home && left < middle) { shift = me.width + gap; index -= 1; }
      if (i > home && left + me.width > middle) { shift = -(me.width + gap); index += 1; }
      b.el.style.transform = shift ? `translateX(${shift}px)` : '';
    });
    slide.index = index;
  }

  function endSlide(keep) {
    if (!slide) return;
    const { el, boxes, home, index } = slide;
    slide = null;
    const clear = () => {
      el.classList.remove('dragging');
      document.body.classList.remove('tab-dragging');
      for (const b of boxes) { b.el.style.transition = 'none'; b.el.style.transform = ''; }
    };
    if (!el.isConnected) { clear(); for (const b of boxes) b.el.style.transition = ''; return; }
    flip(() => {
      clear();
      if (keep && index !== home) insertAt(el, index);
    });
    for (const b of boxes) b.el.style.transition = '';
    if (keep) syncOrder();
  }

  function insertAt(el, index) {
    const rest = tabEls().filter((x) => x !== el);
    tabstrip.insertBefore(el, rest[index] || null);
  }

  // ---- press and move ----
  let press = null; // { id, pointerId, x, y, started }
  function attach(id, tabEl, closeEl) {
    tabEl.addEventListener('pointerenter', () => window.limpet.tabWarm());
    tabEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || closeEl.contains(e.target) || press || !e.isPrimary) return;
      const r = tabEl.getBoundingClientRect();
      press = { id, tabEl, pointerId: e.pointerId, x: e.clientX, y: e.clientY, offX: e.clientX - r.left, offY: e.clientY - r.top, started: false };
    });
  }
  window.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.pointerId) return;
    if (!(e.buttons & 1)) { stop('drop'); return; } // the release was missed
    if (press.started || Math.hypot(e.clientX - press.x, e.clientY - press.y) < SLOP) return;
    if (!tabs.has(press.id)) { press = null; return; }
    press.started = true;
    closeAccountMenu();
    // The strip, not the tab: the tab's element goes when it changes window.
    try { tabstrip.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
    const first = tabEls()[0].getBoundingClientRect();
    const { id, offX, offY } = press;
    if (tabs.size > 1) beginSlide(id, offX);
    window.limpet.tabDragStart({
      id, offX, offY, stripLeft: first.left, tabTop: first.top,
      barHeight: bar.getBoundingClientRect().bottom, index: tabEls().indexOf(press.tabEl),
    }).then((ok) => { if (!ok) endSlide(false); }).catch(() => endSlide(false));
  });
  function stop(how) {
    if (!press) return;
    const { started } = press;
    press = null;
    if (started) window.limpet.tabDragStop(how);
  }
  window.addEventListener('pointerup', (e) => { if (press && e.pointerId === press.pointerId) stop('drop'); });
  window.addEventListener('pointercancel', (e) => { if (press && e.pointerId === press.pointerId) stop('drop'); });
  tabstrip.addEventListener('lostpointercapture', () => stop('drop'));
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !press || !press.started) return;
    e.preventDefault(); e.stopImmediatePropagation();
    stop('cancel');
  }, true);

  window.limpet.onTabDragOver(({ id, x }) => {
    if (!slide || slide.id !== id) beginSlide(id, 0);
    slideTo(x);
  });
  window.limpet.onTabDragEnd(({ id, cancel }) => { if (slide && slide.id === id) endSlide(!cancel); });
  window.limpet.onTabDragDone(() => { press = null; });

  // ---- handing a terminal over ----
  const MOUSE_ENCODING = { SGR: '\x1b[?1006h', SGR_PIXELS: '\x1b[?1016h' };

  function snapshot(t) {
    const { term } = t;
    const addon = new SerializeAddon.SerializeAddon();
    term.loadAddon(addon);
    let data = addon.serialize();
    addon.dispose();
    // What the addon leaves out, from xterm's own state.
    const core = term._core || {};
    const buf = term.buffer.active;
    const b = core.buffer;
    if (b && (b.scrollTop !== 0 || b.scrollBottom !== term.rows - 1)) {
      data += `\x1b[${b.scrollTop + 1};${b.scrollBottom + 1}r\x1b[${buf.cursorY + 1};${buf.cursorX + 1}H`;
    }
    const mouse = core.coreMouseService && MOUSE_ENCODING[core.coreMouseService.activeEncoding];
    if (mouse) data += mouse;
    if (core.coreService && core.coreService.isCursorHidden) data += '\x1b[?25l';
    return {
      cols: term.cols, rows: term.rows, data, scrolledBack: buf.baseY - buf.viewportY,
      peeks: t.peeks.filter((p) => !p.marker.isDisposed).map((p) => ({ line: p.marker.line, seq: p.seq, rows: p.rows })),
    };
  }

  window.limpet.onTabHold((id) => {
    const t = tabs.get(id);
    if (!t) { window.limpet.tabSnapshot(id, null); return; }
    const take = () => {
      if (t.closed) { window.limpet.tabSnapshot(id, null); return; }
      if (t.splitBusy) { setTimeout(take, 5); return; } // mid-image write
      t.term.write('', () => {
        if (t.splitBusy) { setTimeout(take, 5); return; }
        let snap = null;
        try { if (!t.closed) snap = snapshot(t); } catch (e) { console.error('[limpet] tab snapshot failed:', e); }
        window.limpet.tabSnapshot(id, snap);
      });
    };
    take();
  });

  window.limpet.onTabRelease((id) => {
    if (slide && slide.id === id) {
      const { boxes, el } = slide;
      slide = null;
      document.body.classList.remove('tab-dragging');
      flip(() => {
        for (const b of boxes) { b.el.style.transition = 'none'; b.el.style.transform = ''; }
        el.classList.remove('dragging');
        removeTab(id, true);
      });
      for (const b of boxes) b.el.style.transition = '';
    } else flip(() => removeTab(id, true));
    syncOrder();
  });

  window.limpet.onTabAdopt(async ({ id, title, index, drag }) => {
    let at = Number.isInteger(index) ? index : tabs.size;
    if (drag) {
      at = tabEls().filter((el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2 < drag.x; }).length;
    }
    await newTab(id, title, undefined, {
      restoring: true,
      place: (el) => flip(() => insertAt(el, at)),
    });
    if (!tabs.has(id)) return;
    syncOrder();
    if (drag) { beginSlide(id, drag.offX); slideTo(drag.x); }
  });

  // The first thing a moved session sends its new page, ahead of any output.
  window.limpet.onTermRestore(({ id, snapshot: snap }) => {
    const t = tabs.get(id);
    if (!t) return;
    const ready = () => {
      t.restoring = false;
      if (t.closed) return;
      if (id === activeId) syncSize();
      window.limpet.tabAdopted(id);
    };
    if (!snap) { ready(); return; }
    t.term.resize(snap.cols, snap.rows);
    t.term.write(snap.data, () => {
      const buf = t.term.buffer.active;
      for (const p of snap.peeks || []) {
        const marker = t.term.registerMarker(p.line - (buf.baseY + buf.cursorY));
        if (marker) t.peeks.push({ marker, seq: p.seq, rows: p.rows });
      }
      redrawPeeks(t);
      if (snap.scrolledBack > 0) t.term.scrollLines(-snap.scrolledBack);
      ready();
    });
  });

  window.LimpetTabDrag = { attach };
})();
