// e2e: tabs drag like a browser's. Reorder, tear off, dock into another window,
// cancel with Esc, and in every move the terminal arrives with its screen,
// scrollback and modes, losing none of the output printed on the way.
const { _electron } = require('playwright-core');
const path = require('path');
const p = require('./platform');

const APP = path.join(__dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(name, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${!condition && detail !== undefined ? ` (${JSON.stringify(detail)})` : ''}`);
  if (!condition) failures++;
}
async function waitFor(fn, timeout, every = 50) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}
/* global tabs, activeId */
const screenText = (page) => page.evaluate(() => {
  const el = document.querySelector('.term-pane.active .xterm-rows');
  return el ? el.innerText : '';
});
const allText = (page) => page.evaluate(() => {
  const t = tabs.get(activeId); if (!t) return '';
  const b = t.term.buffer.active; let out = '';
  for (let i = 0; i < b.length; i++) { const l = b.getLine(i); out += (l.isWrapped ? '' : '\n') + l.translateToString(true); }
  return out;
});
const ids = (page) => page.evaluate(() => [...document.querySelectorAll('.tab')].map((t) => Number(t.dataset.sessionId)));
const mapIds = (page) => page.evaluate(() => [...tabs.keys()]);
// Straight to the shell: these windows are on a real desktop, where someone
// else's keys could land in between.
const type = (page, text) => page.evaluate((d) => window.limpet.sendInput(activeId, d), `${text}\r`);

(async () => {
  const app = await _electron.launch({
    executablePath: require(path.join(APP, 'node_modules', 'electron')), args: p.launchArgs(APP), timeout: 60000, env: p.launchEnv(),
  });
  const errors = [];
  app.on('window', (w) => w.on('pageerror', (e) => errors.push(e.message)));
  const first = await app.firstWindow();
  first.on('pageerror', (e) => errors.push(e.message));
  const shown = () => p.shownPages(app);
  const other = (page) => waitFor(async () => (await shown()).find((w) => w !== page), 8000, 10);
  check('first prompt appears', !!(await waitFor(async () => p.promptRe.test(await screenText(first)), 30000)));
  for (let n = 2; n <= 3; n++) {
    await first.click('#newtab');
    await waitFor(async () => (await first.locator('.tab').count()) === n, 8000);
    await waitFor(async () => p.promptRe.test(await screenText(first)), 8000);
  }
  const hand = await p.makeDragger(app);

  // --- reorder ---
  const before = await ids(first);
  let grip = await hand.pick(first, 2);
  let from = await hand.toScreen(first, grip.x, grip.y);
  const box0 = await first.locator('.tab').nth(0).boundingBox();
  await hand.glide(from, await hand.toScreen(first, box0.x + 2, grip.y));
  const shifted = await first.locator('.tab').nth(0).evaluate((e) => e.style.transform);
  await hand.drop(first);
  const want = [before[2], before[0], before[1]];
  await waitFor(async () => String(await ids(first)) === String(want), 3000);
  check('neighbours make room during the drag', /translateX/.test(shifted), shifted);
  check('dropping reorders the strip', String(await ids(first)) === String(want), await ids(first));
  check('keyboard tab order follows', String(await mapIds(first)) === String(want), await mapIds(first));
  check('no transform is left behind', await first.evaluate(() => [...document.querySelectorAll('.tab')].every((t) => !t.style.transform && !t.classList.contains('dragging'))));
  check('reordering opens no window', (await shown()).length === 1);

  // --- tear off an idle shell: the reported blank terminal ---
  const moving = (await ids(first))[1];
  await first.locator('.tab').nth(1).click();
  const loop = p.isWin ? '1..200 | % { "row-$_" }; "IDLE_DONE"' : 'for i in $(seq 1 200); do echo row-$i; done; echo IDLE_DONE';
  await type(first, loop);
  await waitFor(async () => /row-200\s+IDLE_DONE/.test(await screenText(first)), 8000);
  await sleep(400);
  const textBefore = (await allText(first)).trimEnd();
  grip = await hand.pick(first, 1);
  from = await hand.toScreen(first, grip.x, grip.y);
  const out = { x: from.x + 80, y: from.y + 160 };
  await hand.glide(from, out);
  const t0 = Date.now();
  const second = await other(first);
  check('a window appears before the button is released', !!second);
  console.log(`      (window found ${Date.now() - t0} ms after the cursor stopped)`);
  const win2 = await app.browserWindow(second);
  const at = await win2.evaluate((w) => w.getBounds());
  await hand.glide(out, { x: out.x + 50, y: out.y + 30 });
  await sleep(60);
  const at2 = await win2.evaluate((w) => w.getBounds());
  check('the window follows the cursor', at2.x - at.x === 50 && at2.y - at.y === 30, { at, at2 });
  const tabBox = await second.locator('.tab').first().boundingBox();
  const tip = await hand.toScreen(second, tabBox.x, tabBox.y);
  const pt = { x: out.x + 50, y: out.y + 30 };
  check('the cursor is still on the tab', pt.x >= tip.x && pt.x <= tip.x + tabBox.width && pt.y >= tip.y && pt.y <= tip.y + tabBox.height, { pt, tip, tabBox });
  await hand.drop(first);
  check('the idle terminal shows its output', /IDLE_DONE/.test(await screenText(second)), (await screenText(second)).slice(-200));
  check('scrollback came along intact', (await allText(second)).trimEnd() === textBefore);
  check('it is the same tab', String(await ids(second)) === String([moving]));
  check('the others stayed', !(await ids(first)).includes(moving) && (await ids(first)).length === 2);
  await type(second, p.echo('TYPED_AFTER_MOVE'));
  check('input reaches the shell from the new window', !!(await waitFor(async () => /TYPED_AFTER_MOVE\s+[\s\S]*TYPED_AFTER_MOVE/.test(await screenText(second)), 6000)));

  // --- dock it back between the two tabs, with output streaming ---
  const stream = p.isWin ? '1..1500 | % { "seq-$_" }; "STREAM_DONE"' : 'i=0; while [ $i -lt 1500 ]; do i=$((i+1)); echo seq-$i; [ $((i % 10)) = 0 ] && sleep 0.01; done; echo STREAM_DONE';
  await type(second, stream);
  grip = await hand.pick(second, 0);
  from = await hand.toScreen(second, grip.x, grip.y);
  const left = await first.locator('.tab').nth(0).boundingBox();
  const right = await first.locator('.tab').nth(1).boundingBox();
  const slot = await hand.toScreen(first, right.x + 4, left.y + left.height / 2);
  const start2 = await (await app.browserWindow(second)).evaluate((w) => w.getBounds());
  await hand.glide(from, { x: from.x + 10, y: from.y + 10 }, 3);
  const moved2 = await (await app.browserWindow(second)).evaluate((w) => w.getBounds());
  check('a lone tab drags its whole window', moved2.x !== start2.x || moved2.y !== start2.y);
  await hand.glide({ x: from.x + 10, y: from.y + 10 }, slot);
  check('it docks while the button is still down', !!(await waitFor(async () => (await ids(first)).includes(moving), 4000)));
  await hand.drop(second).catch(() => {});
  check('its old window is gone', !!(await waitFor(async () => (await shown()).length === 1, 4000)));
  check('it landed where it was dropped', (await ids(first)).indexOf(moving) === 1, await ids(first));
  await waitFor(async () => /STREAM_DONE\s/.test((await allText(first)).split('seq-1500').pop()), 20000);
  const seqs = [...(await allText(first)).matchAll(/^seq-(\d+)$/gm)].map((m) => Number(m[1]));
  check('no streamed line is lost or repeated', seqs.length === 1500 && seqs.every((n, i) => n === i + 1), { n: seqs.length, first: seqs[0] });

  // --- tear off and redock in one drag, then Esc ---
  const orderBefore = await ids(first);
  grip = await hand.pick(first, 1);
  from = await hand.toScreen(first, grip.x, grip.y);
  await hand.glide(from, { x: from.x, y: from.y + 200 });
  await other(first);
  await hand.glide({ x: from.x, y: from.y + 200 }, from);
  check('the same drag can dock again', !!(await waitFor(async () => (await ids(first)).length === 3 && (await shown()).length === 1, 4000)));
  await hand.glide(from, { x: from.x, y: from.y + 200 });
  await other(first);
  await first.keyboard.press('Escape');
  check('Esc puts the tab back', !!(await waitFor(async () => String(await ids(first)) === String(orderBefore) && (await shown()).length === 1, 4000)), await ids(first));
  await first.mouse.up();

  // --- a full-screen program keeps its screen and modes ---
  if (!p.isWin) {
    await first.locator('.tab').nth(1).click();
    await type(first, "printf '\\033[?1049h\\033[2J\\033[5;7HALT_SCREEN\\033[?1002h\\033[?1006h\\033[?25l'; sleep 300");
    await waitFor(async () => (await first.evaluate(() => tabs.get(activeId).term.buffer.active.type)) === 'alternate', 6000);
    grip = await hand.pick(first, 1);
    from = await hand.toScreen(first, grip.x, grip.y);
    await hand.glide(from, { x: from.x + 40, y: from.y + 220 });
    const third = await other(first);
    await hand.drop(first);
    const st = await third.evaluate(() => {
      const { term } = tabs.get(activeId);
      return {
        type: term.buffer.active.type, line: term.buffer.active.getLine(4).translateToString(true), mouse: term.modes.mouseTrackingMode,
        enc: term._core.coreMouseService.activeEncoding, hidden: term._core.coreService.isCursorHidden,
      };
    });
    check('full-screen program keeps its screen', st.type === 'alternate' && st.line === '      ALT_SCREEN', st);
    check('and its mouse and cursor modes', st.mouse === 'drag' && st.enc === 'SGR' && st.hidden, st);
    await third.keyboard.press('Control+c');
  }

  check('no page errors', !errors.length, errors);
  // --- the hidden spare never outlives the real windows ---
  await app.evaluate(({ dialog, BrowserWindow }) => {
    dialog.showMessageBox = async () => ({ response: 1 });
    for (const w of BrowserWindow.getAllWindows()) if (w.isVisible()) w.close();
  }).catch(() => {});
  const left2 = await waitFor(async () => {
    try { return (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 0; } catch (_) { return true; }
  }, 5000);
  check('closing every window leaves none hidden', !!left2);
  await p.closeApp(app).catch(() => {});
  p.cleanup();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('DRIVER ERROR:', e); process.exit(1); });
