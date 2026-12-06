// limpet - Electron main process.
// A terminal running local PowerShell (with the Limpet Linux-shim module). You
// connect to remote hosts however you like (e.g. `xssh user@host`) right in the
// shell. Dropping files onto the window "pastes" them into whatever shell is in
// front, reconstructing each file in the current directory from base64 — so it
// works inside your SSH session with nothing installed on the remote but
// coreutils (base64). Real ConPTY via node-pty; pipe fallback if unavailable.

const { app, BrowserWindow, ipcMain, clipboard, nativeImage, dialog, screen, shell, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');
const accounts = require('./accounts');
const agentScan = require('./agent-scan');
const handoff = require('./handoff');
const codexImport = require('./codex-import');
const usage = require('./usage');
const settings = require('./settings');
const failover = require('./failover');
const agentSwitch = require('./agent-switch');
const remoteCopy = require('./remote-copy');
const clipboardPaste = require('./clipboard-paste');
const updater = require('./updater');
const platform = require('./platform');
const workspace = require('./workspace');
const media = require('./media');

media.registerScheme(); // privileged schemes must be declared before 'ready'
const dockTabs = require('./dock-tabs');
const { createTabDrag } = require('./tab-drag');
const { installAppMenu, onActivate } = require('./menu');
const {
  MIN_SCENE_CHANGE_CONFIDENCE,
  createTopicProfile, updateTopicProfile, buildBackdropPlan,
  backendStatus, outputPath, generateLocalImage, setupProgress, runSetup, LOCAL_AI_DIR,
} = require('./backdrop');

let ptyLib = null;
try {
  // Installed, node-pty loads from app.asar.unpacked: its ConPTY worker script
  // and forked helper have to be real files, not asar entries.
  const ptyPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'node-pty')
    : 'node-pty';
  ptyLib = require(ptyPath);
  // Unpackaged (npm start, the e2e): make sure node-pty's spawn-helper is
  // executable, or every pty spawn fails on macOS/Linux. A packaged bundle is
  // left alone (it may be signed); the build sets the bit before packaging.
  if (!app.isPackaged) {
    const fixed = platform.fixSpawnHelpers(path.dirname(require.resolve('node-pty/package.json')));
    if (fixed.length) console.error('[limpet] made node-pty\'s spawn helper executable:', fixed.join(', '));
  }
} catch (e) {
  console.error('[limpet] node-pty unavailable, using pipe fallback:', e.message);
}

// Started from the Dock/Finder on macOS the app gets launchd's bare PATH, so
// agent CLIs (opencode, codex, ...) wouldn't be found; add the usual install
// folders and the login shell's PATH (platform.fixGuiPath; no-op elsewhere).
platform.fixGuiPath().catch(() => {});

// The installer ships shell/ as resources/shell (extraResources in
// package.json): the PowerShell module on Windows, limpet.sh and the rc files
// the tab's zsh or bash loads on macOS/Linux (platform.shellSpawn).
const SHELL_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'shell')
  : path.join(__dirname, '..', '..', 'shell');

// Injected into the docked reels page to make the reel float on a
// terminal-matching background with no scrollbars or nav/chat chrome. Instagram's
// class names are randomized, so we hide by shape/position: a wide, short,
// fixed/sticky strip of links at the top/bottom edge is the nav bar; a small
// fixed box in the bottom-right corner is the chat bubble. A centered vertical
// reel matches neither. A MutationObserver re-applies it across SPA re-renders.
const REELS_TIDY = `(function () {
  if (!document.getElementById('limpet-tidy')) {
    var s = document.createElement('style'); s.id = 'limpet-tidy';
    s.textContent =
      // Make EVERYTHING transparent so the host page's #reels div (same CSS
      // context as the terminal) provides the background — guarantees match.
      '*{background:transparent !important;background-color:transparent !important;' +
        'scrollbar-width:none !important}' +
      '::-webkit-scrollbar{width:0 !important;height:0 !important;background:transparent !important}' +
      'nav,[role="navigation"],header[role="banner"]{display:none !important}' +
      'main,[role="main"]{width:100% !important;max-width:100% !important;' +
        'min-width:0 !important;margin:0 auto !important;padding:0 !important;flex:1 1 100% !important}';
    (document.head || document.documentElement).appendChild(s);
  }
  var NAV = { '/': 1, '/explore/': 1, '/reels/': 1, '/direct/inbox/': 1 };
  var mainEl = null;
  function getMain() {
    if (!mainEl || !mainEl.isConnected) mainEl = document.querySelector('main,[role="main"]');
    return mainEl;
  }
  function hideNav() {
    var m = getMain();
    document.querySelectorAll('a[href="/reels/"],a[href="/explore/"]').forEach(function (a) {
      var p = a;
      for (var i = 0; i < 7 && p; i++) {
        p = p.parentElement; if (!p) break;
        var links = p.querySelectorAll('a[href]'), n = 0;
        for (var j = 0; j < links.length; j++) if (NAV[links[j].getAttribute('href')]) n++;
        if (n >= 3) {
          p.style.setProperty('display', 'none', 'important');
          if (m) {
            var up = p.parentElement;
            while (up && up !== document.body && up !== document.documentElement) {
              if (up.contains(m)) {
                up.style.setProperty('width', '100%', 'important');
                up.style.setProperty('max-width', '100%', 'important');
                break;
              }
              up.style.setProperty('display', 'none', 'important');
              up = up.parentElement;
            }
          }
          break;
        }
      }
    });
    if (m) {
      var el = m;
      while (el && el !== document.body) {
        el.style.setProperty('width', '100%', 'important');
        el.style.setProperty('max-width', '100%', 'important');
        el.style.setProperty('min-width', '0', 'important');
        el.style.setProperty('flex', '1 1 100%', 'important');
        el.style.setProperty('padding-left', '0', 'important');
        el.style.setProperty('padding-right', '0', 'important');
        el = el.parentElement;
      }
    }
  }
  // Strip any inline backgrounds Instagram sets so the transparent stylesheet wins.
  function fixBg() {
    document.querySelectorAll('*').forEach(function (el) {
      var tag = el.tagName;
      if (tag === 'VIDEO' || tag === 'IMG' || tag === 'CANVAS' || tag === 'SVG' ||
          tag === 'STYLE' || tag === 'SCRIPT' || tag === 'LINK' || tag === 'META') return;
      if (el.style.background || el.style.backgroundColor || el.style.backgroundImage) {
        el.style.setProperty('background', 'transparent', 'important');
        el.style.setProperty('background-color', 'transparent', 'important');
      }
    });
  }
  function hideBubble() {
    var vw = window.innerWidth, vh = window.innerHeight;
    document.querySelectorAll('div,section').forEach(function (el) {
      if (el.dataset.limpetHid) return;
      var st = getComputedStyle(el);
      if (st.position !== 'fixed' && st.position !== 'sticky') return;
      var r = el.getBoundingClientRect();
      if (r.width > 8 && r.width < vw * 0.5 && r.height > 8 && r.height < 260 &&
          r.bottom >= vh - 160 && r.right >= vw - 160) {
        el.style.setProperty('display', 'none', 'important'); el.dataset.limpetHid = '1';
      }
    });
  }
  // Instagram's reels feed is a vertical scroll-snap list, but each snap item is
  // only as tall as the reel (~462px) while the panel is taller (~625px) — so the
  // current reel sits high and the next one's top peeks in at the bottom. Make
  // each snap item fill the viewport and center its contents, and scale the reel's
  // media up to use that height so it reads as one full-screen reel at a time.
  function centerReel() {
    var vh = window.innerHeight;
    if (!vh) return;
    var snaps = [];
    document.querySelectorAll('div,section,article').forEach(function (el) {
      var a = getComputedStyle(el).scrollSnapAlign;
      if (a && a !== 'none') snaps.push(el);
    });
    if (!snaps.length) return;
    var vw = window.innerWidth;
    snaps.forEach(function (el) {
      el.style.setProperty('height', vh + 'px', 'important');
      el.style.setProperty('min-height', vh + 'px', 'important');
      el.style.setProperty('scroll-snap-align', 'center', 'important');
      el.style.setProperty('display', 'flex', 'important');
      el.style.setProperty('flex-direction', 'column', 'important');
      el.style.setProperty('align-items', 'center', 'important');
      el.style.setProperty('justify-content', 'center', 'important');
      // Scale the whole reel as one unit (video AND its overlays: follow button,
      // creator icon, captions, comment box) so everything stays proportional at
      // any window size. Scaling just the video clip box left the overlays at
      // Instagram's native size, which only looked right at one window size.
      var content = el.firstElementChild;
      if (!content) return;
      // offsetWidth/Height are the layout box (unaffected by our own transform),
      // so the scale stays stable across the MutationObserver's re-runs.
      var natH = content.offsetHeight, natW = content.offsetWidth;
      if (natH < 8 || natW < 8) return;
      // Fit within the panel: fill ~96% of the height, capped so it never spills
      // past the sides.
      var scale = Math.min((vh * 0.96) / natH, (vw * 0.99) / natW);
      if (Math.abs(scale - 1) < 0.01) { content.style.removeProperty('transform'); return; }
      content.style.setProperty('transform', 'scale(' + scale.toFixed(3) + ')', 'important');
      content.style.setProperty('transform-origin', 'center center', 'important');
    });
    var sc = snaps[0].parentElement;
    if (sc) {
      sc.style.setProperty('height', vh + 'px', 'important');
      sc.style.setProperty('scroll-snap-type', 'y mandatory', 'important');
      sc.style.setProperty('overflow-y', 'scroll', 'important');
    }
  }
  function tidy() { hideNav(); fixBg(); hideBubble(); centerReel(); }
  tidy();
  if (!window.__limpetObs) {
    window.__limpetObs = new MutationObserver(function () {
      clearTimeout(window.__limpetT); window.__limpetT = setTimeout(tidy, 80);
    });
    window.__limpetObs.observe(document.documentElement, { childList: true, subtree: true });
  }
})();`;
const MAX_DROP_BYTES = 20 * 1024 * 1024; // pasting more than this through a PTY is impractical
// A held OSC waiting for its BEL is given up on (shown as text) once it grows
// past this or the stream goes quiet this long: real limpet sequences stream
// back-to-back, a stray marker in `cat`-ed binary never gets its BEL.
const MAX_HELD_OSC = 48 * 1024 * 1024;
const HELD_OSC_IDLE_MS = 15000;
const MAX_PEEK_BYTES = 64 * 1024 * 1024;

// Anything printed to the terminal can contain an OSC 5379 sequence: a remote
// host, a `cat`-ed file, a log line. So the verbs that act on this PC (dl,
// upload, reels) must carry this secret, which only reaches limpet's own
// helpers: the shell gets it as LIMPET_TOKEN and xssh bakes it into the helper
// script it injects. Kept across restarts so a resumed tmux session's helpers
// stay valid.
let oscTokenValue = null;
function oscToken() {
  if (oscTokenValue) return oscTokenValue;
  const file = path.join(app.getPath('userData'), 'osc-token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{32}$/.test(t)) return (oscTokenValue = t);
  } catch (_) { /* first run */ }
  oscTokenValue = crypto.randomBytes(16).toString('hex');
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, oscTokenValue, { mode: 0o600 }); } catch (_) { /* this run only */ }
  return oscTokenValue;
}
const tokenOk = (t) => typeof t === 'string' && t.length === 32
  && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(oscToken()));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Keep BrowserWindow references alive and route each PTY only to the window
// that currently owns its tab.
const windows = new Map(); // webContents id -> BrowserWindow
// One entry per tab: its PTY plus the OSC-scan state (a marker split across
// PTY chunks must be held back per stream, not globally).
const sessions = new Map(); // id -> { id, proc, ownerId, ready, uiPending, ... }
let nextSessionId = 1;
const backdropQueue = [];
let backdropRunning = false;
let activeBackdropProcess = null;
let backdropSetup = null; // the running one-time install: { child, cancelled, promise }

function sessionWebContents(sess) {
  if (!sess || sess.ownerId == null) return null;
  const wc = webContents.fromId(sess.ownerId);
  return wc && !wc.isDestroyed() ? wc : null;
}

function sendToSession(sess, channel, payload) {
  const wc = sessionWebContents(sess);
  if (sess.ready && wc) {
    wc.send(channel, payload);
  } else {
    // Output and side-channel events can arrive while the new renderer is
    // loading. Preserve ordering and flush them after term:ready.
    sess.uiPending.push({ channel, payload });
  }
}

function flushSessionUi(sess) {
  const wc = sessionWebContents(sess);
  if (!sess.ready || !wc) return;
  const pending = sess.uiPending.splice(0);
  for (const item of pending) wc.send(item.channel, item.payload);
}

const BACKDROP_ANALYSIS_CHUNK = 4000;

function stripTerminalFormatting(data) {
  return String(data)
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '');
}

function recordBackdropOutput(sess, data) {
  const plain = stripTerminalFormatting(data);
  // Count human-readable output, not ANSI redraw traffic or inline image data.
  const visible = plain.replace(/[\u0000-\u001f\u007f]/g, '');
  sess.backdropOutputChars = (sess.backdropOutputChars || 0) + visible.length;

  // Summarize output in small chunks as it arrives. Only the bounded scores in
  // backdropProfile survive; raw output is discarded after each chunk.
  const analysis = plain
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  if (!analysis.trim()) return;
  sess.backdropAnalysisBuffer = `${sess.backdropAnalysisBuffer || ''}${analysis}`;
  while (sess.backdropAnalysisBuffer.length >= BACKDROP_ANALYSIS_CHUNK) {
    let end = sess.backdropAnalysisBuffer.lastIndexOf('\n', BACKDROP_ANALYSIS_CHUNK);
    if (end < BACKDROP_ANALYSIS_CHUNK / 2) end = BACKDROP_ANALYSIS_CHUNK;
    updateTopicProfile(sess.backdropProfile, sess.backdropAnalysisBuffer.slice(0, end));
    sess.backdropAnalysisBuffer = sess.backdropAnalysisBuffer.slice(
      end + (sess.backdropAnalysisBuffer[end] === '\n' ? 1 : 0),
    );
  }
}

function flushBackdropAnalysis(sess) {
  const pending = sess.backdropAnalysisBuffer || '';
  if (pending.trim().length >= 20) updateTopicProfile(sess.backdropProfile, pending);
  sess.backdropAnalysisBuffer = '';
}

function sendData(sess, data) {
  recordBackdropOutput(sess, data);
  dockTabs.noteOutput(sess, data);
  limitFailover.output(sess, data);
  sendToSession(sess, 'term:data', { id: sess.id, data });
}

// --- limpet shell integration (download/upload from inside an ssh session) ---
// The remote helpers (shell/limpet-remote.sh, loaded by xssh) emit private OSC
// sequences: ESC ]5379; <verb> ; <args...> BEL. We catch those here. `peek`
// emits iTerm2 OSC 1337 File sequences tagged with a limpet-private `rows=N`
// field: those are also intercepted, because ConPTY has no idea an inline image
// occupies N screen rows — letting xterm's image addon place it at the cursor
// desyncs ConPTY's model from the screen and later output overdraws the image.
// Instead peek prints N real newlines after the OSC (advancing ConPTY and xterm
// identically) and we hand the image to the renderer to draw over those
// reserved blank rows. Untagged OSC 1337 (e.g. a third-party imgcat) and all
// other output pass through to xterm.js untouched.
const {
  LIMPET_OSC, OSC_MARKERS, BEL, MAX_IIP_HEADER,
  heldPrefixLen, findMarker, looksLikeVerb, classifyIip, b64dec, transformPeekImage, buildPeekOsc,
} = require('./protocol');

// A trailing partial-prefix of a marker is held back so a marker split across
// two PTY chunks isn't leaked to the screen — but it's flushed on a short timer
// if no more output follows, so a held byte (e.g. a lone trailing ESC, which is
// extremely common) can never leave the screen frozen at an idle prompt. A held
// full marker gets a much longer timer (see HELD_OSC_IDLE_MS).
function scheduleFlush(sess, ms = 30) {
  if (sess.flushTimer) clearTimeout(sess.flushTimer);
  sess.flushTimer = setTimeout(() => {
    sess.flushTimer = null;
    if (sess.outPending) {
      const held = sess.outPending + (sess.heldMore || []).join('');
      dropHeldOsc(sess, held.length > 4096 ? '' : held);
    }
  }, ms);
}

// Give up on a held sequence: show `text` in its place (a short stray marker is
// just output) and abandon any transfer it belonged to.
function dropHeldOsc(sess, text) {
  const wasHeld = OSC_MARKERS.some((m) => sess.outPending.startsWith(m)) && (sess.heldScanned || sess.outPending.length) > 4096;
  sess.outPending = '';
  sess.heldMore = [];
  sess.heldScanned = 0;
  if (wasHeld) {
    endDownload(sess);
    sess.peekImg = null;
    text = `${text}\r\n\x1b[33m[limpet] dropped an unfinished escape sequence\x1b[0m\r\n`;
  }
  if (text) sendData(sess, text);
}

function forwardOutput(sess, data) {
  if (sess.flushTimer) { clearTimeout(sess.flushTimer); sess.flushTimer = null; }
  // Still inside a held sequence and no BEL in this chunk: just queue it (joining
  // into one string per chunk would copy the whole held sequence every time).
  if (sess.heldScanned && data.indexOf(BEL) === -1) {
    sess.heldMore.push(data);
    sess.heldScanned += data.length;
    if (sess.heldScanned > MAX_HELD_OSC) dropHeldOsc(sess, '');
    else scheduleFlush(sess, HELD_OSC_IDLE_MS);
    return;
  }
  let buf = sess.outPending + (sess.heldMore || []).join('') + data;
  sess.heldMore = [];
  // A held full marker was already searched for its BEL up to heldScanned, so
  // only the new data needs scanning (a big transfer would otherwise rescan
  // everything held on every chunk).
  let scanFrom = sess.heldScanned || 0;
  sess.outPending = '';
  sess.heldScanned = 0;
  let out = '';
  while (buf.length) {
    const held = scanFrom ? OSC_MARKERS.find((m) => buf.startsWith(m)) : null;
    const { idx: start, marker } = held ? { idx: 0, marker: held } : findMarker(buf);
    if (start === -1) {
      const hold = heldPrefixLen(buf);
      out += buf.slice(0, buf.length - hold);
      sess.outPending = buf.slice(buf.length - hold);
      break;
    }
    out += buf.slice(0, start);
    buf = buf.slice(start);
    const afterMark = marker.length;
    const end = buf.indexOf(BEL, Math.max(afterMark, scanFrom));
    scanFrom = 0;
    if (end === -1) {
      // Real limpet sequence still arriving (a download or image can be large) →
      // wait for BEL. A false marker is dropped back to the screen right away.
      const after = buf.slice(afterMark, afterMark + MAX_IIP_HEADER + 64);
      const wait = marker === LIMPET_OSC ? looksLikeVerb(after) : classifyIip(after) !== 'other';
      if (wait && buf.length > MAX_HELD_OSC) { sess.outPending = buf; dropHeldOsc(sess, ''); break; }
      if (wait) { sess.outPending = buf; sess.heldScanned = buf.length; }
      else { out += buf.slice(0, afterMark); buf = buf.slice(afterMark); continue; }
      break;
    }
    const body = buf.slice(afterMark, end);
    if (marker === LIMPET_OSC) {
      out += handleLimpetOsc(sess, body);
    } else if (classifyIip(body) === 'ours') {
      out += transformPeekImage(body);
    } else {
      out += buf.slice(0, end + 1); // untagged OSC 1337: xterm's business
    }
    buf = buf.slice(end + 1);
  }
  if (out) sendData(sess, out);
  // A held *partial-prefix* (no full marker yet) must never linger — flush it if
  // the stream goes quiet. A held full marker (real download in flight) streams
  // back-to-back, so it only gets a long timer: a stray marker from `cat`-ed
  // binary with no BEL after it must not freeze the tab.
  if (sess.outPending) {
    scheduleFlush(sess, OSC_MARKERS.some((m) => sess.outPending.startsWith(m)) ? HELD_OSC_IDLE_MS : 30);
  }
}

const isWebUrl = (u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch (_) { return false; } };

// A dl/upload/reels request without this app's token came from something other
// than limpet's helpers (or from helpers injected before the token existed).
function untrusted(sess, verb) {
  sendData(sess, `\r\n\x1b[33m[limpet] ignored a ${verb} request that didn't come from limpet's helpers (reconnect with xssh to refresh them)\x1b[0m\r\n`);
}

// `upload` sends a file off this PC, so the user confirms every one, whatever
// asked: the token proves limpet's helpers sent it, not that the remote end is
// friendly. UNC and device paths are refused outright; even stat-ing
// \\host\share makes Windows authenticate to that host.
async function confirmUpload(sess, p) {
  if (/^[\\/]{2}/.test(p)) {
    sendData(sess, `\r\n\x1b[31m[limpet] upload: network paths aren't allowed: ${p}\x1b[0m\r\n`);
    return;
  }
  const wc = sessionWebContents(sess);
  const win = wc && BrowserWindow.fromWebContents(wc);
  const opts = {
    type: 'question', buttons: ['Upload', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
    title: 'limpet', message: 'Send this file from your PC into the terminal session?', detail: path.resolve(p),
  };
  try {
    const { response } = await (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
    if (response !== 0) { sendData(sess, '\r\n\x1b[33m[limpet] upload cancelled\x1b[0m\r\n'); return; }
    await injectFiles(sess, [p]);
  } catch (e) {
    sendData(sess, `\r\n\x1b[31m[limpet] upload failed: ${e.message}\x1b[0m\r\n`);
  }
}

// Returns text to emit to the terminal ('' for side-effect-only verbs). `peek`
// streams an image as many small OSC chunks so no single escape sequence is big
// enough to overflow ConPTY's OSC buffer when a slow/lossy link delivers it in
// fragments (a large one-shot OSC gets silently dropped whole). We reassemble
// the chunks here and hand the complete image to the renderer over IPC, which
// never passes back through ConPTY.
function handleLimpetOsc(sess, seq) {
  const parts = seq.split(';');
  // dl;d/dl;f only feed a download a tokened dl;h started.
  if (parts[0] === 'dl') {
    const sub = parts[1];
    if (sub === 'h') {
      if (tokenOk(parts[4])) startDownload(sess, b64dec(parts[2]).toString('utf8'), parts[3]);
      else untrusted(sess, 'download');
    } else if (sub === 'd') writeDownloadChunk(sess, parts[2]);
    else if (sub === 'f') finishDownload(sess);
  } else if (parts[0] === 'upload') {
    if (tokenOk(parts[3])) confirmUpload(sess, b64dec(parts[1]).toString('utf8'));
    else untrusted(sess, 'upload');
  } else if (parts[0] === 'reels') {
    const url = b64dec(parts[1]).toString('utf8');
    if (!tokenOk(parts[2])) untrusted(sess, 'reels');
    else if (url && !isWebUrl(url)) sendData(sess, '\r\n\x1b[31m[limpet] reels: only http(s) URLs\x1b[0m\r\n');
    else sendToSession(sess, 'reels:toggle', url);
  } else if (parts[0] === 'xssh') {
    // xssh (the PowerShell function) connecting / done: where scp can reach.
    // Silently ignored without the token: nothing here is worth a warning.
    if (tokenOk(parts[3])) { sess.remote = remoteCopy.parseXssh(parts.slice(1)); sess.remoteCwd = null; }
  } else if (parts[0] === 'local-cwd') {
    if (tokenOk(parts[2]) && !sess.remote) {
      sess.localCwd = workspace.directory(b64dec(parts[1]).toString('utf8'), sess.localCwd || os.homedir());
      saveWorkspace();
    }
  } else if (parts[0] === 'cwd') {
    // Every remote prompt reports its directory; sent once per prompt, so an
    // untokened one is dropped quietly rather than warned about each time.
    if (tokenOk(parts[3])) sess.remoteCwd = remoteCopy.parseCwd(parts.slice(1));
  } else if (parts[0] === 'peek') {
    const sub = parts[1];
    if (sub === 'h') {
      sess.peekImg = { name: b64dec(parts[2]).toString('utf8'), size: parts[3], rows: parts[4], chunks: [], bytes: 0 };
    } else if (sub === 'd') {
      const p = sess.peekImg;
      if (p) {
        p.bytes += (parts[2] || '').length;
        if (p.bytes > MAX_PEEK_BYTES) sess.peekImg = null; // never finishes; don't grow forever
        else p.chunks.push(parts[2] || '');
      }
    } else if (sub === 'f') {
      const p = sess.peekImg;
      sess.peekImg = null;
      if (p) return buildPeekOsc({ size: p.size, rows: p.rows, name: p.name, b64: p.chunks.join('') });
    }
  }
  return '';
}

// A download arrives as many small base64 OSC chunks (dl;h header, dl;d data,
// dl;f finish) so a large file or folder never builds one giant OSC in memory or
// overflows ConPTY's buffer. Bytes are written straight to disk as they stream:
// a file lands in Downloads; a folder arrives as a tar we pipe through `tar -x`,
// so a 10 GB download costs a couple of buffers of memory, not 10 GB.
function downloadsDir() {
  const dir = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function uniqueDest(dir, name) {
  let dest = path.join(dir, name);
  if (!fs.existsSync(dest)) return dest;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let n = 1;
  do { dest = path.join(dir, `${stem} (${n})${ext}`); n++; } while (fs.existsSync(dest));
  return dest;
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${u[i]}`;
}

function startDownload(sess, name, kind) {
  endDownload(sess);
  try {
    const dir = downloadsDir();
    // Strip both platforms' separators and Windows device/alternate-stream names.
    const base = path.win32.basename(path.posix.basename(name)).replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
    const safe = !base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(base) ? 'download' : base;
    let dest, fd;
    for (;;) {
      dest = uniqueDest(dir, safe);
      try {
        if (kind === 'dir') fs.mkdirSync(dest);
        else fd = fs.openSync(dest, 'wx'); // reserve synchronously across tabs
        break;
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const dl = { kind: kind === 'dir' ? 'dir' : 'file', name: path.basename(dest), dest, bytes: 0, failed: false };
    sess.dl = dl;
    const fail = (message) => {
      if (dl.failed || dl.cancelled) return;
      dl.failed = true;
      unpause(sess, dl);
      sendData(sess, `\r\n\x1b[31m[limpet] download failed: ${message}\x1b[0m\r\n`);
      if (dl.closed) { try { fs.rmSync(dl.dest, { recursive: true, force: true }); } catch (_) {} }
    };
    const closed = () => {
      dl.closed = true;
      unpause(sess, dl);
      if (dl.failed || dl.cancelled) { try { fs.rmSync(dl.dest, { recursive: true, force: true }); } catch (_) {} }
    };
    if (dl.kind === 'dir') {
      dl.proc = spawn('tar', ['-xf', '-', '--strip-components=1', '-C', dest], { windowsHide: true });
      dl.proc.stdout.resume();
      dl.proc.stderr.resume(); // never let diagnostics fill the pipe and stall extraction
      dl.proc.on('error', (e) => fail(e.message));
      dl.proc.stdin.on('error', (e) => fail(e.message));
      dl.proc.on('close', (code) => {
        if (!dl.cancelled) {
          if (code !== 0 || !dl.finished) fail(`tar exited ${code === null ? 'without an exit code' : code}${!dl.finished ? ' before the download finished' : ''}`);
          else if (!dl.failed) sendData(sess, `\r\n\x1b[32m[limpet] extracted ${dl.name} (${fmtBytes(dl.bytes)}) to Downloads\x1b[0m\r\n`);
        }
        closed();
      });
    } else {
      dl.ws = fs.createWriteStream(dest, { fd });
      dl.ws.on('error', (e) => fail(e.message));
      dl.ws.on('close', closed);
    }
  } catch (e) {
    endDownload(sess);
    sendData(sess, `\r\n\x1b[31m[limpet] download failed: ${e.message}\x1b[0m\r\n`);
  }
}

function writeDownloadChunk(sess, b64) {
  const dl = sess.dl;
  if (!dl || dl.failed) return;
  const buf = Buffer.from(b64 || '', 'base64');
  dl.bytes += buf.length;
  const sink = dl.ws || (dl.proc && dl.proc.stdin);
  if (!sink || !sink.writable) return;
  let ok = true;
  try { ok = sink.write(buf); } catch (_) { return; /* sink gone */ }
  // The disk (or tar) is slower than the link: stop reading the shell until it
  // catches up, so the backlog never piles up in memory.
  if (!ok && sess.proc && sess.proc.pause && !dl.paused) {
    dl.paused = true;
    sess.proc.pause();
    sink.once('drain', () => unpause(sess, dl));
  }
}

function unpause(sess, dl) {
  if (!dl.paused) return;
  dl.paused = false;
  if (sess.proc && sess.proc.resume) sess.proc.resume();
}

function finishDownload(sess) {
  const dl = sess.dl;
  if (!dl) return;
  if (dl.failed) { endDownload(sess); return; }
  sess.dl = null;
  dl.finished = true;
  // The finish marker can share a chunk with the final write: there may be no
  // drain event after end(), so release PTY backpressure explicitly.
  unpause(sess, dl);
  if (dl.ws) {
    dl.ws.end(() => {
      if (!dl.failed) sendData(sess, `\r\n\x1b[32m[limpet] saved ${dl.name} (${fmtBytes(dl.bytes)}) to Downloads\x1b[0m\r\n`);
    });
  } else if (dl.proc) {
    try { dl.proc.stdin.end(); } catch (_) { /* error listener reports it */ }
  }
}

// Abort a partially-received download (a new one starting, or the session
// ended) and remove what it wrote, so no truncated copy passes for the real one.
function endDownload(sess) {
  const dl = sess && sess.dl;
  if (!dl) return;
  sess.dl = null;
  dl.cancelled = true;
  unpause(sess, dl);
  const cleanup = () => { try { fs.rmSync(dl.dest, { recursive: true, force: true }); } catch (_) { /* ignore */ } };
  if (dl.closed) { cleanup(); return; }
  try { if (dl.ws) { dl.ws.on('close', cleanup); dl.ws.destroy(); } } catch (_) { /* ignore */ }
  try { if (dl.proc) { dl.proc.on('close', cleanup); dl.proc.kill(); } } catch (_) { /* ignore */ }
}

// Preserve stopped sessions until explicitly closed: errors and output remain readable.
function sessionExited(sess, result = {}) {
  if (!sessions.has(sess.id) || sess.exited) return;
  endDownload(sess);
  for (const job of sess.transfers?.values() || []) job.controller?.abort();
  sess.proc = null;
  sess.exited = true;
  sess.dockExitedAt = Date.now();
  sess.exitInfo = { id: sess.id, exitCode: result.exitCode ?? null, signal: result.signal ?? null };
  if (sess.ready) sendToSession(sess, 'term:exit', sess.exitInfo);
}

function startShell(sess) {
  // PowerShell with the Limpet module on Windows; the user's login shell with
  // limpet.sh loaded on macOS/Linux.
  const { file, args, env: shellEnv, cwd: defaultCwd } = platform.shellSpawn({ shellDir: SHELL_DIR, token: oscToken() });
  // show_media (agent images/video): the MCP server in this tab finds the app
  // through these, and runs under this very Electron binary as node.
  const env = { ...shellEnv, LIMPET_TAB_ID: String(sess.id), LIMPET_ELECTRON: process.execPath };
  if (media.socket()) env.LIMPET_MEDIA_SOCK = media.socket();
  const cwd = workspace.directory(sess.localCwd, defaultCwd);
  sess.localCwd = cwd;
  // A tab started from the Dock panel runs its agent in place of the interactive shell.
  if (sess.dockAgent) args.push('-c', 'exec ' + sess.dockAgent);

  if (ptyLib) {
    try {
      const p = ptyLib.spawn(file, args, {
        name: 'xterm-256color', cols: sess.cols, rows: sess.rows, cwd, env,
      });
      p.onData((d) => forwardOutput(sess, d));
      p.onExit((result) => sessionExited(sess, result));
      return {
        pid: p.pid,
        tty: path.basename(p._pty || ''),
        foregroundName: () => p.process,
        write: (d) => { try { p.write(d); } catch (_) { /* ignore */ } },
        resize: (c, r) => { try { p.resize(c, r); } catch (_) { /* ignore */ } },
        pause: () => { try { p.pause(); } catch (_) { /* ignore */ } },
        resume: () => { try { p.resume(); } catch (_) { /* ignore */ } },
        kill: () => { try { p.kill(); } catch (_) { /* ignore */ } },
      };
    } catch (e) {
      console.error('[limpet] pty spawn failed, pipe fallback:', e.message);
    }
  }

  const cp = spawn(file, args, { windowsHide: true, env, cwd });
  cp.stdout.on('data', (d) => forwardOutput(sess, d.toString()));
  cp.stderr.on('data', (d) => forwardOutput(sess, d.toString()));
  cp.on('close', (exitCode, signal) => sessionExited(sess, { exitCode, signal }));
  cp.on('error', (error) => {
    sendData(sess, `\r\n[limpet] Shell could not start: ${error.message}\r\n`);
    sessionExited(sess, { exitCode: 1 });
  });
  cp.stdin.on('error', () => {}); // a shell can close its input before its exit event
  return {
    pid: cp.pid,
    write: (d) => { try { cp.stdin.write(d); } catch (_) { /* ignore */ } },
    resize: () => { /* pipes can't resize */ },
    pause: () => { cp.stdout.pause(); cp.stderr.pause(); },
    resume: () => { cp.stdout.resume(); cp.stderr.resume(); },
    kill: () => { try { cp.kill(); } catch (_) { /* ignore */ } },
  };
}

// Decode base64 into a file in the shell's *current* directory. We feed the
// data straight into `base64 -d` reading stdin and end it with EOT (Ctrl+D, the
// \x04). No here-doc means bash prints no "> " continuation prompts, so with
// echo off nothing scrolls past — just the confirmation line at the end.
function buildDropPayload(localPath) {
  const buf = fs.readFileSync(localPath);
  const name = path.basename(localPath).replace(/'/g, `'\\''`);
  const b64 = buf.toString('base64').replace(/(.{120})/g, '$1\n');
  return `base64 -d > '${name}'\n${b64}\n\x04printf '[limpet] received %s\\n' '${name}'\n`;
}

// "Paste" one or more PC files into the current session by base64-streaming them
// into the live prompt. Used by drag-drop (dropFiles, which sends folders and
// oversized files over scp instead) and by the in-session `upload` command
// (whose prompt is already in the target remote directory). Folders and
// oversized files that reach here are skipped with a note.
async function injectFiles(sess, paths) {
  if (!sess || !sess.proc) return { ok: false };
  const files = [];
  for (const p of paths) {
    let st;
    try { st = fs.statSync(p); } catch (_) {
      sendData(sess, `\r\n\x1b[31m[limpet] not found: ${p}\x1b[0m\r\n`);
      continue;
    }
    const base = path.basename(p);
    if (st.isDirectory()) {
      sendData(sess, `\r\n\x1b[33m[limpet] skipping folder (files only): ${base}\x1b[0m\r\n`);
      continue;
    }
    if (st.size > MAX_DROP_BYTES) {
      sendData(sess, `\r\n\x1b[31m[limpet] ${base} is ${(st.size / 1048576).toFixed(0)} MB — too big to paste; use scp/wput.\x1b[0m\r\n`);
      continue;
    }
    files.push(p);
  }
  if (!files.length) return { ok: true, sent: [] };

  // Silence the remote terminal's echo so the base64 doesn't flood the screen,
  // and erase the command line it was typed on. stty echo is restored after.
  // The base64 echo is done by the remote tty, so wait for stty to take effect
  // before streaming the data.
  sess.proc.write("stty -echo 2>/dev/null; printf '\\033[1A\\r\\033[2K'\n");
  await sleep(250);
  const sent = [];
  try {
    for (const p of files) {
      let payload;
      // Locked, unreadable or deleted since the stat: skip it, keep going.
      try { payload = buildDropPayload(p); } catch (e) {
        sendData(sess, `\r\n\x1b[31m[limpet] couldn't read ${path.basename(p)}: ${e.code || e.message}\x1b[0m\r\n`);
        continue;
      }
      if (!sess.proc) break;
      sess.proc.write(payload);
      sent.push(path.basename(p));
    }
  } finally {
    // Echo must come back whatever happened above.
    if (sess.proc) sess.proc.write('stty echo 2>/dev/null\n');
  }
  return { ok: true, sent };
}

// ---- Settings (settings.js; the page itself is settings-ui.js) ----
// One store for all windows, in userData/settings.json. Every window hears a
// change so its terminals pick it up live.
let settingsStore = null;
function appSettings() {
  if (!settingsStore) {
    settingsStore = settings.createStore(path.join(app.getPath('userData'), 'settings.json'));
    settingsStore.load();
    settingsStore.subscribe((values) => broadcast('settings:changed', values));
  }
  return settingsStore;
}

// Backdrop thresholds, read at each decision so a change applies at once.
function backdropLimits() {
  const b = appSettings().get().backdrop;
  return { firstChars: b.firstChars, updateChars: b.updateChars, minMs: b.minIntervalMinutes * 60 * 1000 };
}

// Drag-and-drop: small files are pasted through the shell as before; folders
// and files over MAX_DROP_BYTES go over scp to the directory of the remote
// prompt, when xssh told us the host and that prompt is on it (see
// remote-copy.js). Otherwise they're refused with the reason.
async function dropFiles(sess, paths, { isCurrent = () => true, quiet = false, retryable = true } = {}) {
  if (!sess || !sess.proc || sess.exited) return { ok: false, reason: 'The terminal has exited.' };
  const say = (color, msg) => { if (!quiet) sendData(sess, `\r\n\x1b[${color}m[limpet] ${msg}\x1b[0m\r\n`); };
  const refuse = (reason) => { say(33, reason); return { ok: false, reason }; };
  if (!Array.isArray(paths) || !paths.length || paths.length > 200 || paths.some((p) => typeof p !== 'string' || !path.isAbsolute(p))) {
    return refuse('Drop up to 200 local files or folders.');
  }
  const plan = remoteCopy.planDrop(sess.remote, sess.remoteCwd);
  if (!plan.ok) return refuse(`Can't send files: ${plan.reason}. Use wput instead.`);
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile() && !st.isDirectory()) return refuse(`Not a regular file or folder: ${p}`);
    } catch (e) { return refuse(`Can't read ${p}: ${e.code || e.message}`); }
  }
  const destination = `${plan.target}:${plan.dir}`;
  const wc = sessionWebContents(sess);
  const win = wc && BrowserWindow.fromWebContents(wc);
  const opts = {
    type: 'question', buttons: ['Send files', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
    title: 'Send files', message: `Send ${paths.length} item(s) to ${destination}?`,
    detail: `${paths.map((p) => path.basename(p)).join('\n')}\n\nExisting files with the same names will be replaced. A cancelled copy may leave partial files. Uses SSH key or agent authentication.`,
  };
  const { response } = await (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
  if (response !== 0) return { ok: false, cancelled: true };
  // The destination is frozen at confirmation. Never silently follow a later cd/hop.
  if (!sess.proc || sess.exited) return refuse('The terminal exited before the transfer started.');
  if (!isCurrent()) return refuse('The terminal destination changed. Paste the image again.');
  if (!sess.transfers) sess.transfers = new Map();
  // Bound retained history, but never evict a running operation.
  for (const [id, old] of sess.transfers) if (sess.transfers.size >= 30 && old.state !== 'running') sess.transfers.delete(id);
  if (sess.transfers.size >= 30) return refuse('Too many transfers are running. Wait for one to finish.');
  const id = crypto.randomUUID();
  const job = { id, paths: [...paths], destination, state: 'running', controller: new AbortController(), retryable };
  sess.transfers.set(id, job);
  const update = (message) => {
    if (sessions.get(sess.id) !== sess) return; // no late card after a deliberate close
    sendToSession(sess, 'transfer:status', {
      sessionId: sess.id, id, destination, names: paths.map((p) => path.basename(p)), state: job.state, message, retryable,
    });
  };
  update('Copying over SSH. Byte progress is unavailable.');
  job.completion = remoteCopy.runScp({ ...plan, paths, key: remoteCopy.defaultKey(), signal: job.controller.signal }, (color, msg) => {
    job.message = msg; say(color, msg);
  }).then((ok) => {
    job.state = job.controller.signal.aborted ? 'cancelled' : ok ? 'done' : 'failed';
    update(job.message);
    return job.state === 'done';
  }).catch((e) => {
    job.state = 'failed'; update(e.message);
    return false;
  });
  return { ok: true, copying: true, id };
}

function backdropStatus(sess, state, message = '') {
  sendToSession(sess, 'term:backdrop-status', { id: sess.id, state, message });
}

function considerBackdrop(sess, snapshot, conversationTitle = '') {
  if (process.env.LIMPET_DISABLE_BACKDROPS === '1') return { status: 'disabled' };
  const backend = backendStatus();
  if (!backend.ready) return { status: 'not-installed' };
  if (sess.backdropQueued) return { status: 'busy' };
  const now = Date.now();
  const limits = backdropLimits();
  const nextAt = sess.backdropNextAt || limits.firstChars;
  if ((sess.backdropOutputChars || 0) < nextAt) return { status: 'waiting' };
  if (sess.backdropLastAt && now - sess.backdropLastAt < limits.minMs) return { status: 'cooldown' };
  flushBackdropAnalysis(sess);
  const plan = buildBackdropPlan(snapshot, sess.backdropProfile, conversationTitle);
  if (!plan) return { status: 'not-enough-context' };
  if (sess.backdropSceneKey && plan.sceneKey !== sess.backdropSceneKey &&
      plan.confidence < MIN_SCENE_CHANGE_CONFIDENCE) {
    return { status: 'low-confidence' };
  }

  sess.backdropQueued = true;
  // Reserve the next interval as soon as the job enters the queue, preventing
  // repeated idle snapshots from adding duplicate jobs.
  sess.backdropNextAt = (sess.backdropOutputChars || 0) + limits.updateChars;
  backdropQueue.push({ sessionId: sess.id, prompt: plan.prompt, sceneKey: plan.sceneKey });
  backdropStatus(sess, 'generating');
  runBackdropQueue();
  return { status: 'queued' };
}

async function runBackdropQueue() {
  if (backdropRunning) return;
  const job = backdropQueue.shift();
  if (!job) return;
  const initialSession = sessions.get(job.sessionId);
  if (!initialSession) { runBackdropQueue(); return; }
  backdropRunning = true;
  const destination = outputPath(job.sessionId);
  try {
    await generateLocalImage({
      prompt: job.prompt, destination,
      onSpawn: (child) => { activeBackdropProcess = child; },
    });
    const sess = sessions.get(job.sessionId);
    if (!sess) {
      fs.unlink(destination, () => {});
    } else {
      const image = fs.readFileSync(destination);
      if (image.length > 12 * 1024 * 1024) throw new Error('generated background is unexpectedly large');
      const previous = sess.backdropPath;
      sess.backdropPath = destination;
      sess.backdropDataUrl = `data:image/png;base64,${image.toString('base64')}`;
      sess.backdropSceneKey = job.sceneKey;
      sess.backdropLastAt = Date.now();
      sess.backdropQueued = false;
      sendToSession(sess, 'term:backdrop', { id: sess.id, dataUrl: sess.backdropDataUrl });
      backdropStatus(sess, 'ready');
      if (previous && previous !== destination) fs.unlink(previous, () => {});
    }
  } catch (error) {
    fs.unlink(destination, () => {});
    const sess = sessions.get(job.sessionId);
    if (sess) {
      sess.backdropQueued = false;
      // Wait for some more activity before retrying a failed local generation.
      sess.backdropNextAt = (sess.backdropOutputChars || 0) + 1500;
      backdropStatus(sess, 'error', error.message);
      console.error('[limpet] local backdrop failed:', error.message);
    }
  } finally {
    activeBackdropProcess = null;
    backdropRunning = false;
    runBackdropQueue();
  }
}

// ---- One-time install of the local generator and model ----
// Offered the first time Generative is picked. Every window hears the
// progress, since the install serves all of them.
function broadcast(channel, payload) {
  for (const win of windows.values()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function backdropSetupState() {
  if (backdropSetup) return { state: 'installing', ...setupProgress() };
  const backend = backendStatus();
  if (!backend.ready && backend.unsupported) return { state: 'unsupported', reason: backend.unsupported, dir: LOCAL_AI_DIR };
  return {
    state: backend.ready ? 'ready' : 'missing',
    dir: LOCAL_AI_DIR,
    disabled: process.env.LIMPET_DISABLE_BACKDROPS === '1',
  };
}

function installBackdrop() {
  if (backdropSetup) return backdropSetup.promise;
  if (backendStatus().ready) return Promise.resolve({ state: 'ready' });
  const job = { child: null, cancelled: false };
  const ticker = setInterval(() => broadcast('backdrop:setup', backdropSetupState()), 500);
  job.promise = runSetup({ onSpawn: (child) => { job.child = child; } })
    .then(() => ({ state: 'ready' }))
    .catch((error) => (job.cancelled ? { state: 'cancelled' } : { state: 'error', message: error.message }))
    .then((result) => {
      clearInterval(ticker);
      backdropSetup = null;
      if (result.state === 'error') console.error('[limpet] backdrop setup failed:', result.message);
      broadcast('backdrop:setup', result);
      return result;
    });
  backdropSetup = job;
  broadcast('backdrop:setup', backdropSetupState());
  return job.promise;
}

// Stop the install and the curl under it. What has downloaded so far is kept;
// the next install resumes it.
function cancelBackdropSetup() {
  const job = backdropSetup;
  if (!job || !job.child) return false;
  job.cancelled = true;
  platform.killTree(job.child.pid).catch(() => {});
  return true;
}

// ---- Agent switching (right-click a tab) ----
// Which agent/account is this tab's chat on, and move it to another. Between
// accounts of one agent it is resuming the same chat by id in the same shell:
// Claude's projects/ folders are one shared store (Sync-LimpetClaudeHistory),
// Codex, Copilot and agy accounts share plain codex's / copilot's / agy's
// chats (Sync-LimpetCodexHistory, Sync-LimpetCopilotHistory; agy has one
// store anyway), and a Codex home not wired up yet gets the rollout copied in
// first. Claude -> Codex goes through Codex's own importer (codex-import.js);
// anything -> Claude writes a Claude transcript from the other agent's
// (handoff.js) and resumes it. Any other pair, or a conversion that fails,
// renders the chat to a Markdown handoff file and starts the new agent with a
// one-line prompt to continue from it.
//
// Accounts (claude, claude1, ..., codex1, ..., agy1, ..., copilot1, ...) are
// whatever config directories exist under the home (accounts.listAccounts);
// nothing is fixed.
const claudeHome = () => process.env.LIMPET_CLAUDE_HOME || os.homedir();
const accountIo = {
  exists: (p) => { try { return fs.existsSync(p); } catch (_) { return false; } },
  readJson: (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } },
  listDir: (p) => { try { return fs.readdirSync(p); } catch (_) { return []; } },
  commandExists: (name) => process.env.LIMPET_OPENCODE_AVAILABLE !== '0' && require('./setup-info').setupInfo().tools.some((tool) => tool.name === name && tool.present),
  // Claude Code's login where there is no .credentials.json: the macOS Keychain.
  claudeCredentials: (configDir, plain) => platform.readClaudeCredentials(configDir, { plain }),
};
const knownAccounts = () => accounts.listAccounts(claudeHome(), accountIo);
const claudeAccounts = () => knownAccounts().filter((a) => a.kind === 'claude');
const agentHomes = (kind) => knownAccounts().filter((a) => a.kind === kind).map(({ cmd, dir }) => ({ cmd, home: path.join(claudeHome(), dir) }));

// The session file Claude Code keeps for every live process, tagged by account.
function readClaudeSessionFiles() {
  const out = [];
  for (const { cmd, dir } of claudeAccounts()) {
    const sessionsDir = path.join(claudeHome(), dir, 'sessions');
    let names = [];
    try { names = fs.readdirSync(sessionsDir); } catch (_) { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const info = accountIo.readJson(path.join(sessionsDir, name));
      if (info) out.push({ cmd, info });
    }
  }
  return out;
}

// Where the shell's codexN wrapper notes which account it launched (see
// agent-scan.js): %APPDATA%\limpet\agents on Windows, ~/Library/Application
// Support/limpet/agents on macOS, ~/.config/limpet/agents on Linux (what
// Electron's appData is on each, and what limpet.sh / Limpet.psm1 write to).
// LIMPET_AGENT_RUN moves the folder (tests).
const agentRunDir = () => process.env.LIMPET_AGENT_RUN || path.join(app.getPath('appData'), 'limpet', 'agents');

async function detectAgentSession(sess) {
  const shellPid = sess && sess.proc && sess.proc.pid;
  if (!shellPid) return null;
  const { procs, input } = await agentScan.scanAgents({
    shellPid,
    claudeSessionFiles: readClaudeSessionFiles(),
    codexHomes: agentHomes('codex'),
    copilotHomes: agentHomes('copilot'),
    geminiDir: path.join(claudeHome(), '.gemini'),
    agyActiveFile: path.join(claudeHome(), '.agy', 'active'),
    runDir: agentRunDir(),
  });
  return accounts.findSession(input, procs, shellPid);
}

// The transcript file behind a Claude session id, wherever its project folder is.
function findClaudeTranscript(sessionId) {
  for (const { dir } of claudeAccounts()) {
    const root = path.join(claudeHome(), dir, 'projects');
    let projects = [];
    try { projects = fs.readdirSync(root); } catch (_) { continue; }
    for (const project of projects) {
      const file = path.join(root, project, `${sessionId}.jsonl`);
      if (accountIo.exists(file)) return file;
    }
  }
  return null;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Leave the agent the way a person would: Ctrl+C (interrupts a reply, then
// "press again to exit", then exit), with a beat between presses. If it is
// still there after that, kill the process tree.
async function stopAgent(sess, pid) {
  for (let i = 0; i < 20 && pidAlive(pid); i++) {
    if (i < 6 && sess.proc) sess.proc.write('\x03');
    await sleep(250);
  }
  if (pidAlive(pid)) {
    await platform.killTree(pid).catch(() => {});
    for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(100);
  }
  return !pidAlive(pid);
}

const handoffDir = () => path.join(app.getPath('userData'), 'handoff');

const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', copilot: 'Copilot', opencode: 'OpenCode' };
const { exportOpenCodeSession } = require('./opencode');

// Carry the stopped agent's chat over to another account (of another agent,
// or of Codex, Copilot or agy). Returns the launch options for
// accounts.launchCommand and how it was done.
async function carryAcross(current, target, note) {
  const source = `${AGENT_NAMES[current.kind] || current.kind} (${current.cmd})`;
  // Copilot and agy accounts share one chat store (agy only has one), so the
  // chat is already where the other account looks.
  if (current.kind === target.kind && (target.kind === 'copilot' || target.kind === 'agy')) {
    note(36, `resuming ${current.sessionId} under ${target.cmd} (shared history).`);
    return { launch: { resume: current.sessionId }, how: 'resume' };
  }
  const transcript = current.kind === 'claude' ? findClaudeTranscript(current.sessionId) : current.rolloutPath;
  if (!transcript && current.kind !== 'opencode') {
    throw new Error(`Could not find the ${current.cmd} transcript. Wait for it to be saved, then retry.`);
  }
  // Native where there's a way in: Codex resumes its own threads and imports
  // Claude transcripts; Claude resumes a transcript we write in its format
  // from any agent's. The rest go by handoff file.
  const native = target.kind === 'claude' || (target.kind === 'codex' && (current.kind === 'codex' || current.kind === 'claude'));
  if (native) try {
    if (target.kind === 'codex') {
      const codexHome = path.join(claudeHome(), target.dir);
      if (current.kind === 'codex') {
        // Same agent, other login: the rollout file is the thread. Homes that
        // share plain codex's sessions folder already have it, so just resume.
        const targetSessions = agentScan.realPath(path.join(codexHome, 'sessions'));
        const rollout = agentScan.realPath(transcript);
        if (targetSessions && rollout && rollout.toLowerCase().startsWith(`${targetSessions.toLowerCase()}${path.sep}`)) {
          note(36, `resuming thread ${current.sessionId} under ${target.cmd} (shared history).`);
          return { launch: { resume: current.sessionId }, how: 'resume' };
        }
        // Otherwise copy it into the other home at the same dated path.
        const at = transcript.toLowerCase().lastIndexOf(`${path.sep}sessions${path.sep}`);
        let rel = at === -1 ? '' : transcript.slice(at + 1);
        if (!rel) {
          const d = new Date();
          rel = path.join('sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'), path.basename(transcript));
        }
        const dest = path.join(codexHome, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(transcript, dest);
        note(36, `chat copied to ${target.cmd} as thread ${current.sessionId}.`);
        return { launch: { resume: current.sessionId }, how: 'copy', copiedTranscript: dest };
      }
      const importer = global.__limpetCodexImport || codexImport.importClaudeSession;
      const threadId = await importer(transcript, { codexHome });
      if (!accounts.UUID_RE.test(String(threadId))) throw new Error('codex returned no thread id');
      note(36, `chat imported into Codex as thread ${threadId}.`);
      return { launch: { resume: threadId }, how: 'import' };
    }
    const turns = handoff.parseTranscript(current.kind, (current.kind === 'opencode' ? current.transcriptText : fs.readFileSync(transcript, 'utf8')));
    if (!turns.length) throw new Error('The transcript contains no readable conversation turns.');
    const cwd = current.cwd || os.homedir();
    const built = handoff.buildClaudeTranscript(turns, { cwd, title: handoff.titleFromTurns(turns), version: '2.1.0' });
    const dir = path.join(claudeHome(), target.dir, 'projects', handoff.claudeProjectDirName(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${built.sessionId}.jsonl`), built.jsonl);
    note(36, `chat carried over from ${AGENT_NAMES[current.kind]} as Claude session ${built.sessionId}.`);
    return { launch: { resume: built.sessionId }, how: 'transcript' };
  } catch (e) {
    note(33, `native handover failed (${e.message}); using a handoff file instead.`);
  }
  // Otherwise: the chat as Markdown plus a one-line prompt to continue from it.
  try {
    const turns = handoff.parseTranscript(current.kind, (current.kind === 'opencode' ? current.transcriptText : fs.readFileSync(transcript, 'utf8')));
    if (!turns.length) throw new Error('The transcript contains no readable conversation turns.');
    const dir = handoffDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${current.cmd}-to-${target.cmd}.md`);
    fs.writeFileSync(file, handoff.renderMarkdown(turns, { source, cwd: current.cwd }));
    return { launch: { prompt: handoff.continuePrompt(file, source), addDir: dir }, how: 'handoff' };
  } catch (e) {
    throw new Error(`Could not prepare the handoff: ${e.message}`);
  }
}

// Usage left per signed-in account (usage.js), fetched in parallel and kept for
// a minute so repeated right-clicks don't hammer the endpoints. Tests and demo
// recordings point LIMPET_USAGE_FIXTURE at a JSON file of { cmd: result } to
// stay offline. `fresh` names one account to re-read regardless (the one that
// just hit its limit).
const usageCache = new Map(); // cmd -> { at, result }
const USAGE_TTL_MS = 60 * 1000;
function readAllUsage(fresh = null) {
  const signedIn = accounts.describeAccounts(claudeHome(), accountIo).filter((a) => a.loggedIn);
  const fixture = process.env.LIMPET_USAGE_FIXTURE ? accountIo.readJson(process.env.LIMPET_USAGE_FIXTURE) : null;
  const now = Date.now();
  return Promise.all(signedIn.map(async (a) => {
    if (fixture) return { cmd: a.cmd, usage: fixture[a.cmd] || { error: 'no fixture' } };
    const hit = usageCache.get(a.cmd);
    if (hit && now - hit.at < USAGE_TTL_MS && a.cmd !== fresh) return { cmd: a.cmd, usage: hit.result };
    const result = await usage.readUsage(a, accountIo);
    usageCache.set(a.cmd, { at: Date.now(), result });
    return { cmd: a.cmd, usage: result };
  }));
}

// Demo recordings (tools/demo) show stand-in addresses instead of real ones:
// LIMPET_DEMO_EMAILS="claude=you@home.example,claude1=you@work.example".
function demoEmails() {
  const out = {};
  for (const pair of String(process.env.LIMPET_DEMO_EMAILS || '').split(',')) {
    const [cmd, email] = pair.split('=');
    if (cmd && email) out[cmd.trim()] = email.trim();
  }
  return out;
}

// Move the tab's chat to `cmd`. With nothing running, just start that agent.
async function switchAgent(sess, cmd) {
  const note = (color, msg) => sendData(sess, `\r\n\x1b[${color}m[limpet] ${msg}\x1b[0m\r\n`);
  return agentSwitch.switchAgent(sess, cmd, {
    accountFor: accounts.accountFor,
    detect: detectAgentSession,
    signedIn: (name) => accounts.describeAccounts(claudeHome(), accountIo).some((a) => a.cmd === name && a.loggedIn),
    confirmCrossProvider: async (current, target) => {
      const provider = { claude: 'Anthropic', codex: 'OpenAI', copilot: 'GitHub Copilot', agy: 'Antigravity', opencode: 'the provider configured in OpenCode' }[target.kind] || target.kind;
      const method = target.kind === 'codex' && current.kind === 'claude'
        ? 'Import the saved conversation into Codex. If native import is unavailable, provide a Markdown handoff.'
        : target.kind === 'claude'
          ? 'Convert the saved conversation to a Claude transcript. If conversion is unavailable, provide a Markdown handoff.'
          : 'Provide the saved conversation as a Markdown handoff for the destination agent to read.';
      const sourceCheck = current.kind === 'opencode'
        ? `OpenCode session to export: ${current.sessionId}\nThis is the session requested when OpenCode launched. Limpet cannot detect chat changes inside its TUI. Confirm that this is the conversation you want; otherwise cancel, exit OpenCode and resume the desired session explicitly.\n\n`
        : '';
      const wc = sessionWebContents(sess);
      const win = wc && BrowserWindow.fromWebContents(wc);
      if (!win) return false;
      const result = await dialog.showMessageBox(win, {
        type: 'question', title: 'Move conversation to another provider?',
        message: `Move ${current.cmd} to ${target.cmd} (${provider})?`,
        detail: `${sourceCheck}${method}\n\nConversation contents may be sent to ${provider}; future requests will use that provider. The current agent keeps running until the handoff is prepared.`,
        buttons: [current.kind === 'opencode' ? 'Move this session' : 'Move conversation', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
      });
      return result.response === 0;
    },
    prepare: async (current, target) => {
      if (current.kind !== target.kind) note(33, `Preparing a conversation transfer to ${AGENT_NAMES[target.kind] || target.kind}; future requests will use that provider.`);
      if (current.kind === 'claude' && target.kind === 'claude') {
        if (!findClaudeTranscript(current.sessionId)) throw new Error('Could not find the saved Claude conversation. Wait for it to be saved, then retry.');
        return { launch: { resume: current.sessionId }, how: 'resume' };
      }
      if (current.kind === 'opencode') {
        current.transcriptText = await exportOpenCodeSession(current.sessionId);
        const info = JSON.parse(current.transcriptText).info;
        if (info && typeof info.directory === 'string') current.cwd = info.directory;
      }
      const sourcePath = current.kind === 'claude' ? findClaudeTranscript(current.sessionId) : current.rolloutPath;
      const sourceStat = sourcePath ? fs.statSync(sourcePath) : null;
      const prepared = await carryAcross(current, target, note);
      return { ...prepared, sourcePath, sourceStat };
    },
    refresh: async (current, target, prepared) => {
      if (current.kind === 'opencode') {
        current.transcriptText = await exportOpenCodeSession(current.sessionId);
        return carryAcross(current, target, note);
      }
      if (!prepared.sourcePath || !prepared.sourceStat) return prepared;
      const latest = fs.statSync(prepared.sourcePath);
      if (latest.size === prepared.sourceStat.size && latest.mtimeMs === prepared.sourceStat.mtimeMs) return prepared;
      note(36, 'Including the final conversation updates saved while the previous agent stopped.');
      return carryAcross(current, target, note);
    },
    launch: (name, options) => (global.__limpetClaudeLaunch || accounts.launchCommand)(name, options, platform.shellKind),
    stop: stopAgent,
    pause: () => sleep(450),
    verify: (session, target, launch) => global.__limpetClaudeLaunch ? null : agentSwitch.verifyLaunch(session, target, launch, { detect: detectAgentSession, pause: () => sleep(500) }),
    note: (message) => note(31, message),
  });
}

// ---- Failover: the tab's agent hit its usage limit (failover.js) ----
// 'offer' puts up a banner over the tab offering the best other account,
// 'auto' moves the chat there straight away with a note in the terminal,
// 'off' does neither. Chosen on the settings page (agents.failoverMode);
// LIMPET_FAILOVER overrides it (tests).
function failoverMode() {
  const env = process.env.LIMPET_FAILOVER;
  if (failover.MODES.includes(env)) return env;
  const mode = appSettings().get().agents.failoverMode;
  return failover.MODES.includes(mode) ? mode : 'offer';
}
module.exports.failoverMode = failoverMode;

const limitFailover = failover.createFailover({
  mode: failoverMode,
  policy: () => {
    const settings = appSettings().get().agents;
    return { sameProviderOnly: settings.failoverSameProvider, allowedAccounts: settings.failoverAllowedAccounts.split(',').map((s) => s.trim()).filter(Boolean) };
  },
  detect: detectAgentSession,
  accounts: () => accounts.describeAccounts(claudeHome(), accountIo),
  usage: readAllUsage,
  offer: (sess, payload) => sendToSession(sess, 'failover:offer', { id: sess.id, ...payload }),
  note: (sess, text) => sendData(sess, `\r\n\x1b[33m[limpet] ${text}\x1b[0m\r\n`),
  switchTo: switchAgent,
});

let startupWorkspace = [];
let quitApproved = false;
let quitPending = false;
function workspaceFile() { return path.join(app.getPath('userData'), 'workspace.json'); }
function saveWorkspace() {
  try {
    workspace.write(workspaceFile(), [...sessions.values()].sort((a, b) => a.ownerId - b.ownerId || (a.order ?? a.id) - (b.order ?? b.id)).map((sess) => ({ cwd: sess.localCwd || os.homedir(), title: sess.title || 'limpet' })));
  } catch (error) { console.error('[limpet] workspace could not be saved:', error.message); }
}

function stopSession(sess) {
  if (!sess || !sessions.has(sess.id)) return;
  sess.exited = true;
  for (const job of sess.transfers?.values() || []) job.controller?.abort();
  sessions.delete(sess.id); // deliberate close: keep sessionExited() quiet
  endDownload(sess);
  if (sess.flushTimer) clearTimeout(sess.flushTimer);
  if (sess.proc) sess.proc.kill();
  sess.proc = null;
  if (sess.backdropPath) fs.unlink(sess.backdropPath, () => {});
}

function openExternalUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    Promise.resolve(shell.openExternal(url.toString())).catch((error) => {
      console.error('[limpet] failed to open external URL:', error.message);
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function confirmSessionClose(browserWin, owned) {
  // Mac closes (tabs, windows and Quit) are immediate, including live shells.
  if (platform.isMac) return true;
  const live = owned.filter((sess) => !sess.exited || [...(sess.transfers?.values() || [])].some((job) => job.state === 'running'));
  if (!live.length) return true;
  const { response } = await dialog.showMessageBox(browserWin, {
    type: 'warning', buttons: ['Keep working', 'Close sessions'], defaultId: 0, cancelId: 0,
    title: 'Close running sessions?', message: `Close ${live.length} running session${live.length === 1 ? '' : 's'}?`,
    detail: 'Local shells, agents and transfers will stop. Unsaved work may be lost. Remote work survives only if protected by a remote session manager such as tmux.',
  });
  return response === 1;
}

// Where the native window buttons sit: centred in the 38px tab bar (macOS).
const MAC_TRAFFIC_LIGHTS = { x: 14, y: 12 };

// spare: a hidden, empty window, loaded ahead for a tab to be torn off into.
// empty: a visible window that opens no tab of its own (the caller adds one).
function createWindow({ spare = false, empty = false } = {}) {
  // macOS: a unified title bar. The page's tab bar (macos.css) is the title
  // bar, with the native close/minimise/zoom buttons moved down to sit in the
  // middle of it.
  // fullscreenable: false makes the green button (and Window > Zoom) fill the
  // screen instead of moving the window into its own full-screen Space, where
  // it vanishes from the desktop and is easy to lose on another monitor.
  const macChrome = platform.isMac
    ? { titleBarStyle: 'hidden', trafficLightPosition: MAC_TRAFFIC_LIGHTS, fullscreenable: false } : {};
  const browserWin = new BrowserWindow({
    width: 1000, height: 660, show: !spare, ...macChrome, backgroundColor: '#1e1e2e', title: 'limpet',
    icon: path.join(__dirname, '..', 'build', 'limpet.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, webviewTag: true },
  });
  const windowId = browserWin.webContents.id;
  windows.set(windowId, browserWin);
  tabDrag.track(browserWin, { isSpareWindow: spare });

  // Hiding the stock menu leaves its Ctrl+C/Ctrl+V accelerators active. Those
  // race xterm's handlers and were the source of intermittent copy and double
  // paste, so remove the menu rather than merely hiding it. macOS keeps an
  // application menu (menu.js), built without Edit roles for the same reason.
  if (!platform.isMac) browserWin.removeMenu();

  browserWin.loadFile(path.join(__dirname, 'index.html'), { query: spare ? { spare: '1' } : empty ? { empty: '1' } : {} });

  // Any renderer-created popup or navigation belongs in the user's normal
  // browser. The app itself remains a terminal, not a second web browser.
  browserWin.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });

  // Inject our preload into the reels <webview> so we can tidy the page from the
  // inside (the reliable injection point — runs in the guest at document-start).
  // Tidy the docked page (background, scrollbars, nav/chat chrome) by injecting
  // from the main process — webview `preload` set via will-attach-webview does
  // not run reliably here, but executeJavaScript on the guest does. Re-injected
  // on every load and SPA navigation; a MutationObserver inside keeps it applied.
  browserWin.webContents.on('did-attach-webview', (_e, wc) => {
    // Paint the webview's native backing store the exact terminal background.
    // (Going transparent and letting the host div show through composites the
    // color slightly lighter, so set it solid here instead.)
    try { wc.setBackgroundColor('#1e1e2e'); } catch (_) {}
    const tidy = () => wc.executeJavaScript(REELS_TIDY).catch(() => {});
    wc.on('dom-ready', tidy);
    wc.on('did-finish-load', tidy);
    wc.on('did-navigate-in-page', tidy);
    wc.setWindowOpenHandler(({ url }) => {
      openExternalUrl(url);
      return { action: 'deny' };
    });
    // The docked page is the web; keep it there (no file:, no app pages).
    wc.on('will-navigate', (e, url) => { if (!isWebUrl(url)) e.preventDefault(); });
  });
  // Pin the reels webview's settings whatever the page asked for: no preload,
  // no Node, isolated, and only ever pointed at an http(s) page.
  browserWin.webContents.on('will-attach-webview', (e, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    if (params.src && !isWebUrl(params.src)) e.preventDefault();
  });

  // macOS hides the title bar while a window is full screen, and the close,
  // minimise and zoom buttons go with it. The renderer draws its own in the
  // tab bar for as long as full screen lasts, so tell it when that changes.
  const sendFullScreen = (on) => { if (!browserWin.isDestroyed()) browserWin.webContents.send('window:fullscreen', on); };
  browserWin.on('enter-full-screen', () => sendFullScreen(true));
  browserWin.on('leave-full-screen', () => sendFullScreen(false));
  // macOS greys the title bar of a window that isn't the key window; the
  // page-drawn tab bar follows (the page's own focus events miss app switches).
  if (platform.isMac) {
    const sendKey = () => { if (!browserWin.isDestroyed()) browserWin.webContents.send('window:key', browserWin.isFocused()); };
    browserWin.on('focus', sendKey);
    browserWin.on('blur', sendKey);
    browserWin.webContents.on('did-finish-load', sendKey);
  }

  let closeApproved = false;
  let closePending = false;
  browserWin.on('close', (event) => {
    if (closeApproved || quitApproved) return;
    const owned = [...sessions.values()].filter((sess) => sess.ownerId === windowId);
    if (!owned.some((sess) => !sess.exited || [...(sess.transfers?.values() || [])].some((job) => job.state === 'running'))) { if (owned.length) saveWorkspace(); return; }
    event.preventDefault();
    if (closePending) return;
    closePending = true;
    confirmSessionClose(browserWin, owned).then((approved) => {
      closePending = false;
      if (approved && !browserWin.isDestroyed()) { saveWorkspace(); closeApproved = true; browserWin.close(); }
    }).catch(() => { closePending = false; });
  });
  browserWin.on('closed', () => {
    windows.delete(windowId);
    // Closing one window closes only its tabs. Sessions already handed to a
    // detached window have a different ownerId and stay alive.
    for (const sess of [...sessions.values()]) {
      if (sess.ownerId === windowId) stopSession(sess);
    }
  });
  return browserWin;
}

function ownedSession(event, id) {
  const sess = sessions.get(id);
  return sess && sess.ownerId === event.sender.id ? sess : null;
}

async function readSessionClipboard(event, id) {
  const sess = ownedSession(event, id);
  if (!sess || !sess.proc || sess.exited) return { kind: 'error', message: 'The terminal has exited.' };
  const proc = sess.proc;
  const remote = sess.remote;
  const remoteCwd = sess.remoteCwd;
  const isCurrent = () => ownedSession(event, id) === sess && sess.proc === proc && !sess.exited
    && sess.remote === remote && sess.remoteCwd === remoteCwd;
  const ensureCurrent = () => {
    if (!isCurrent()) throw new Error('The terminal or SSH destination changed. Paste again in the intended session.');
  };
  try {
    const result = await clipboardPaste.preparePaste({
      clipboard, nativeImage, directory: path.join(app.getPath('userData'), 'clipboard-images'),
      remote, remoteCwd, ensureCurrent,
      checkLocal: async () => {
        // A local filename is meaningless inside plain ssh/WSL/containers.
        // xssh provides the destination metadata needed for a separate upload.
        const procs = await platform.listProcesses();
        const under = accounts.descendants(procs, proc.pid);
        if (procs.some((p) => under.has(p.pid) && /^(ssh|mosh|wsl|docker|podman)(\.exe)?$/i.test(p.name))) {
          throw new Error('Image paste needs a local session or an xssh connection. Use xssh for remote image uploads.');
        }
      },
      copyImage: async (file) => {
        ensureCurrent();
        const result = await dropFiles(sess, [file], { isCurrent, quiet: true, retryable: false });
        if (!result.ok) return result;
        const job = sess.transfers.get(result.id);
        const ok = await job.completion;
        return { ok, cancelled: job.state === 'cancelled', reason: `${job.message || 'Image upload failed.'} Paste again to retry.` };
      },
    });
    ensureCurrent();
    return result;
  } catch (error) {
    return { kind: 'error', message: error.message };
  }
}

function registerIpc() {
  // Both return Promises from Electron 44 on; handle() waits for them.
  ipcMain.handle('clip:write', (_e, text) => clipboard.writeText(String(text || '')));
  ipcMain.handle('clip:read', readSessionClipboard);
  ipcMain.handle('external:open', (_e, url) => openExternalUrl(url));
  ipcMain.handle('setup:info', () => require('./setup-info').setupInfo());

  // The tab bar's own window buttons, shown while the window is full screen.
  ipcMain.handle('window:is-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return !!win && !win.isDestroyed() && win.isFullScreen();
  });
  ipcMain.on('window:control', (event, action) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    if (action === 'close') win.close();
    else if (action === 'exit-fullscreen') win.setFullScreen(false);
    else if (action === 'minimize') {
      // macOS cannot minimise a full-screen window: leave full screen first.
      // A minimise from inside the leave event is dropped (the transition is
      // not quite over), so it waits for the next turn of the loop.
      if (win.isFullScreen()) {
        win.once('leave-full-screen', () => setImmediate(() => { if (!win.isDestroyed()) win.minimize(); }));
        win.setFullScreen(false);
      } else win.minimize();
    }
  });

  ipcMain.handle('workspace:restore', async (event) => {
    const saved = startupWorkspace;
    startupWorkspace = [];
    if (!saved.length) return [];
    const { response } = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
      type: 'question', buttons: ['Restore tabs', 'Start fresh'], defaultId: 0, cancelId: 1,
      message: `Restore ${saved.length} previous tab${saved.length === 1 ? '' : 's'}?`,
      detail: 'Opens fresh local shells in saved directories. Running programs, SSH connections and terminal output are not restored. Missing directories open in your home folder.',
    });
    return response === 0 ? saved : [];
  });
  ipcMain.on('dock:activity', (event, id, activity) => {
    const sess = ownedSession(event, id);
    if (sess && ['', 'Needs input', 'Working'].includes(activity)) sess.dockActivity = activity;
  });
  ipcMain.on('term:title', (event, { id, title }) => {
    const sess = ownedSession(event, id);
    if (sess && typeof title === 'string') sess.title = title.slice(0, 200);
  });
  ipcMain.handle('term:create', (event, options = {}) => {
    const sess = {
      id: nextSessionId++, proc: null, ownerId: event.sender.id, ready: false,
      localCwd: workspace.directory(options && options.cwd, os.homedir()), title: options && options.title || 'limpet',
      uiPending: [], cols: 80, rows: 24, outPending: '', flushTimer: null, exited: false,
      backdropOutputChars: 0, backdropNextAt: 0 /* 0: the first-picture setting */, backdropLastAt: 0,
      backdropQueued: false, backdropPath: null, backdropDataUrl: null,
      backdropProfile: createTopicProfile(), backdropAnalysisBuffer: '', backdropSceneKey: null,
    };
    sess.createdAt = Date.now();
    if (platform.isMac && options?.dockAgent) {
      if (!DOCK_AGENTS.includes(options.dockAgent)) throw new Error('Unknown agent');
      sess.dockAgent = options.dockAgent;
    }
    sessions.set(sess.id, sess);
    sess.proc = startShell(sess);
    saveWorkspace();
    return sess.id;
  });
  ipcMain.handle('term:ready', (event, id) => {
    const sess = ownedSession(event, id);
    if (!sess) return false;
    sess.ready = true;
    if (sess.restore) { // moved here from another window: its screen first
      const restore = sess.restore;
      sess.restore = null;
      sendToSession(sess, 'term:restore', restore);
    }
    flushSessionUi(sess);
    for (const job of sess.transfers?.values() || []) sendToSession(sess, 'transfer:status', {
      sessionId: sess.id, id: job.id, destination: job.destination, names: job.paths.map((p) => path.basename(p)),
      retryable: job.retryable,
      state: job.state, message: job.message || 'Copying over SSH. Byte progress is unavailable.',
    });
    if (sess.backdropDataUrl) {
      sendToSession(sess, 'term:backdrop', { id: sess.id, dataUrl: sess.backdropDataUrl });
    }
    if (sess.exited) {
      sendToSession(sess, 'term:exit', sess.exitInfo);
    }
    return true;
  });
  ipcMain.handle('term:close', async (event, id) => {
    const sess = ownedSession(event, id);
    if (!sess) return true;
    if (!await confirmSessionClose(BrowserWindow.fromWebContents(event.sender), [sess])) return false;
    stopSession(sess);
    saveWorkspace();
    return true;
  });
  ipcMain.handle('term:restart', (event, id) => {
    const sess = ownedSession(event, id);
    if (!sess || !sess.exited) return false;
    sess.exited = false;
    sess.dockActivity = '';
    sess.exitInfo = null;
    sess.remote = null;
    sess.remoteCwd = null;
    sess.proc = startShell(sess);
    return true;
  });
  ipcMain.on('term:input', (event, { id, data }) => {
    const sess = ownedSession(event, id);
    if (sess && sess.proc) { dockTabs.noteInput(sess); sess.proc.write(data); }
  });
  ipcMain.on('term:resize', (event, { id, cols, rows }) => {
    const sess = ownedSession(event, id);
    if (sess && sess.proc) { sess.cols = cols; sess.rows = rows; sess.proc.resize(cols, rows); }
  });
  ipcMain.handle('term:drop-files', (event, { id, paths }) => {
    const sess = ownedSession(event, id);
    return sess ? dropFiles(sess, paths) : { ok: false };
  });
  ipcMain.handle('transfer:cancel', (event, { sessionId, id } = {}) => {
    const job = ownedSession(event, sessionId)?.transfers?.get(id);
    if (!job || job.state !== 'running') return false;
    job.controller.abort();
    return true;
  });
  ipcMain.handle('term:status', (event, id) => {
    const sess = ownedSession(event, id);
    return sess ? { remote: sess.remote || null, remoteCwd: sess.remoteCwd || null, exited: !!sess.exited } : null;
  });
  ipcMain.handle('transfer:retry', (event, { sessionId, id } = {}) => {
    const sess = ownedSession(event, sessionId);
    const job = sess?.transfers?.get(id);
    if (!job || job.state === 'running' || job.retryable === false) return { ok: false };
    // Re-plan and confirm the current destination, which might have changed.
    return dropFiles(sess, job.paths);
  });
  ipcMain.handle('claude:accounts', (event, id) => {
    if (!ownedSession(event, id)) return { accounts: [], more: [] };
    const demo = demoEmails();
    const described = accounts.describeAccounts(claudeHome(), accountIo);
    return {
      accounts: described.map(({ cmd, kind, email, loggedIn }) => ({ cmd, kind, email: demo[cmd] || email, loggedIn })),
      more: accounts.signInHints(described),
    };
  });
  ipcMain.handle('claude:usage', async (event, id) => {
    const sess = ownedSession(event, id);
    if (!sess) return [];
    const rows = await readAllUsage();
    limitFailover.usageSeen(sess, rows); // the tab's account at 0%?
    return rows;
  });
  ipcMain.handle('claude:session', async (event, id) => {
    const sess = ownedSession(event, id);
    const found = sess ? await detectAgentSession(sess) : null;
    if (sess) limitFailover.sessionSeen(sess, found);
    return found ? { cmd: found.cmd, kind: found.kind, sessionId: found.sessionId, status: found.status } : null;
  });
  ipcMain.handle('claude:switch', async (event, { id, cmd } = {}) => {
    const sess = ownedSession(event, id);
    const result = await switchAgent(sess, String(cmd || ''));
    if (result.ok) limitFailover.completed(sess, result);
    return result;
  });
  ipcMain.handle('term:backdrop-candidate', (event, { id, snapshot, title } = {}) => {
    const sess = ownedSession(event, id);
    if (!sess || typeof snapshot !== 'string') return { status: 'invalid' };
    return considerBackdrop(sess, snapshot.slice(-24000), String(title || '').slice(0, 240));
  });
  ipcMain.handle('backdrop:setup-state', () => backdropSetupState());
  ipcMain.handle('backdrop:install', () => installBackdrop());
  ipcMain.handle('backdrop:cancel', () => cancelBackdropSetup());
  ipcMain.handle('settings:get', () => ({ values: appSettings().get(), schema: appSettings().schema() }));
  // Sync twin for the renderer's first paint, so a new tab opens at the
  // chosen font rather than flicking over to it.
  ipcMain.on('settings:get-sync', (event) => { event.returnValue = { values: appSettings().get(), schema: appSettings().schema() }; });
  ipcMain.handle('settings:set', (_e, partial) => {
    try {
      const { ok, errors } = appSettings().set(partial);
      return { ok, errors };
    } catch (e) {
      console.error('[limpet] saving settings failed:', e.message);
      return { ok: false, errors: { '': `couldn't save: ${e.message}` } };
    }
  });
}

registerIpc();
const tabDrag = createTabDrag({ screen, ipcMain, sessions, windows, newWindow: createWindow, flushSessionUi, saveWorkspace });
// The Mac menu shows the current shortcuts, so it is rebuilt when they change.
function refreshAppMenu() {
  installAppMenu({ keybindings: appSettings().get().keybindings, newWindow: () => createWindow() });
}
let stopDockPanel;
const DOCK_AGENTS = ['codex', 'claude', 'agy', 'ollama'];
// What each window's page reports for the Dock panel: when each tab was last
// looked at, and the last screenful of its terminal.
async function dockSnapshots() {
  const out = new Map();
  await Promise.all([...windows.values()].map(async (win) => {
    if (!win || win.isDestroyed() || win.webContents.isLoadingMainFrame()) return;
    try {
      const snap = await win.webContents.executeJavaScript('typeof dockSnapshot === "function" ? dockSnapshot() : null');
      if (snap) out.set(win.webContents.id, { ...snap, focused: win.isFocused() });
    } catch (_) { /* a window that is closing */ }
  }));
  return out;
}
async function dockRequest(request) {
  if (request?.action === 'list') {
    const [snaps, fgByTty] = await Promise.all([dockSnapshots(), dockTabs.foregroundByTty()]);
    const now = Date.now();
    const owners = [...new Set([...sessions.values()].map((s) => s.ownerId))];
    const tabs = [...sessions.values()].filter((s) => s.ready && sessionWebContents(s))
      .map((s) => ({ s, snap: snaps.get(s.ownerId) }))
      .sort((a, b) => owners.indexOf(a.s.ownerId) - owners.indexOf(b.s.ownerId)
        || (a.snap?.order?.indexOf(a.s.id) ?? a.s.id) - (b.snap?.order?.indexOf(b.s.id) ?? b.s.id))
      .map(({ s, snap }) => {
        const fg = s.proc?.tty ? fgByTty.get(s.proc.tty) : undefined;
        const row = dockTabs.describeTab(s, { fg, seenAt: snap?.seen?.[s.id] || 0, lines: snap?.lines?.[s.id] || [], now });
        row.selected = snap?.active === s.id;
        row.front = row.selected && !!snap?.focused;
        return row;
      });
    return { tabs, windows: new Set(tabs.map((t) => t.window)).size, now };
  }
  if (request?.action === 'close') {
    const sess = sessions.get(request.id);
    const owner = sess && windows.get(sess.ownerId);
    if (!sess || !owner || owner.isDestroyed()) throw new Error('Tab closed');
    // The page's own close path, so the tab strip and window update as for a click on its ×.
    await owner.webContents.executeJavaScript(`closeTab(${sess.id})`);
    return {};
  }
  let win;
  if (request?.action === 'focus') {
    const sess = sessions.get(request.id);
    if (!sess?.ready || !sessionWebContents(sess)) throw new Error('Tab closed');
    win = windows.get(sess.ownerId);
    if (!win || win.isDestroyed()) throw new Error('Window closed');
    const focused = await win.webContents.executeJavaScript(`activateDockTab(${sess.id})`);
    if (!focused) throw new Error('Tab moved');
  } else if (request?.action === 'new' || request?.action === 'codex') {
    const agent = request.action === 'codex' ? 'codex' : request.agent || null;
    if (agent && !DOCK_AGENTS.includes(agent)) throw new Error('Unknown agent');
    let cwd;
    if (request.folder) {
      cwd = path.resolve(String(request.folder).replace(/^~(?=\/|$)/, os.homedir()));
      if (!fs.statSync(cwd).isDirectory()) throw new Error('Missing folder');
    } else if (request.action === 'codex') cwd = path.join(os.homedir(), 'DockDoor');
    win = BrowserWindow.getFocusedWindow() || [...windows.values()].find((w) => w.isVisible() || w.isMinimized()) || createWindow({ empty: true });
    if (win.webContents.isLoadingMainFrame()) {
      await new Promise((resolve, reject) => {
        const closed = () => reject(new Error('Window closed'));
        win.once('closed', closed);
        win.webContents.once('did-finish-load', () => { win.removeListener('closed', closed); resolve(); });
      });
    }
    const title = cwd ? path.basename(cwd) : 'limpet';
    await win.webContents.executeJavaScript(`newTab(null, ${JSON.stringify(title)}, ${JSON.stringify(cwd)}, { dockAgent: ${JSON.stringify(agent)} })`);
  } else {
    throw new Error('Unknown Dock action');
  }
  if (win.isMinimized()) win.restore();
  app.show();
  win.show();
  win.focus();
  return {};
}
app.whenReady().then(() => {
  media.start({
    tokenOk,
    findSession: (id) => sessions.get(id),
    deliver: (sess, payload) => sendToSession(sess, 'media:show', { id: sess.id, ...payload }),
  });
  startupWorkspace = workspace.read(workspaceFile());
  refreshAppMenu();
  if (platform.isMac) appSettings().subscribe(refreshAppMenu);
  createWindow(); updater.start();
  if (platform.isMac) stopDockPanel = dockTabs.serve(app.getPath('userData'), dockRequest);
});
// macOS keeps the app alive with no window (Cmd+Q quits); a dock click opens one.
onActivate(() => createWindow());
app.on('before-quit', (event) => {
  if (quitApproved || !sessions.size) return;
  event.preventDefault();
  if (quitPending) return;
  quitPending = true;
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows().find((w) => w.isVisible());
  confirmSessionClose(win, [...sessions.values()]).then((approved) => {
    quitPending = false;
    if (!approved) return;
    saveWorkspace();
    // The original quit was cancelled while awaiting approval. Explicitly
    // resume it, especially on macOS where closing every window is not Quit.
    quitApproved = true;
    app.quit();
  }).catch(() => { quitPending = false; });
});
app.on('will-quit', () => {
  stopDockPanel?.();
  if (activeBackdropProcess) { try { activeBackdropProcess.kill(); } catch (_) {} }
  cancelBackdropSetup();
});
app.on('window-all-closed', () => { if (!platform.isMac) app.quit(); });
