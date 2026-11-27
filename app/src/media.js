// Agent media: the app side of the `show_media` MCP tool (shell/limpet-media-mcp.js).
// A unix socket takes show requests from the MCP server running inside a tab
// (authenticated with the app's OSC token), registers the files under random
// ids and serves them to the renderer over the limpet-media: scheme (with
// Range support, so videos seek). The renderer decides how to show them
// (chip / inline / panel, see media-ui.js).

const { protocol, nativeImage } = require('electron');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const SCHEME = 'limpet-media';
const MODES = ['chip', 'inline', 'panel'];
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
};
const MAX_FILES = 2000;

const files = new Map(); // id -> absolute path
let socketPath = null;

// Must run before app 'ready'.
function registerScheme() {
  if (!protocol) return; // unit tests load main.js with a stubbed electron
  protocol.registerSchemesAsPrivileged([{
    scheme: SCHEME,
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, bypassCSP: true },
  }]);
}

function serveFile(request) {
  const id = new URL(request.url).hostname;
  const file = files.get(id);
  if (!file) return new Response('not found', { status: 404 });
  let st;
  try { st = fs.statSync(file); } catch (_) { return new Response('gone', { status: 404 }); }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = /bytes=(\d*)-(\d*)/.exec(request.headers.get('range') || '');
  let start = 0;
  let end = st.size - 1;
  if (range) {
    if (range[1]) start = parseInt(range[1], 10);
    if (range[2]) end = Math.min(end, parseInt(range[2], 10));
    if (!range[1] && range[2]) { start = Math.max(0, st.size - parseInt(range[2], 10)); end = st.size - 1; }
    if (start > end || start >= st.size) {
      return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${st.size}` } });
    }
  }
  const body = Readable.toWeb(fs.createReadStream(file, { start, end }));
  const headers = { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  return new Response(body, { status: range ? 206 : 200, headers });
}

function register(file) {
  const id = crypto.randomBytes(9).toString('hex');
  files.set(id, file);
  while (files.size > MAX_FILES) files.delete(files.keys().next().value);
  return `${SCHEME}://${id}/${encodeURIComponent(path.basename(file))}`;
}

// Width/height of a video from its first video track header (mp4/mov 'tkhd'),
// looked for in the first and last 4 MB (moov sits at either end). null if not found.
function videoAspect(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const span = Math.min(size, 4 << 20);
    for (const start of [0, Math.max(0, size - span)]) {
      const b = Buffer.alloc(span);
      fs.readSync(fd, b, 0, span, start);
      for (let i = b.indexOf('tkhd'); i !== -1; i = b.indexOf('tkhd', i + 4)) {
        const v = b[i + 4];
        const off = i + 4 + 4 + (v === 1 ? 32 : 20) + 8 + 8 + 36;
        if (off + 8 > b.length) continue;
        const w = b.readUInt32BE(off) / 65536;
        const h = b.readUInt32BE(off + 4) / 65536;
        if (w > 0 && h > 0) return w / h;
      }
      if (span === size) break;
    }
  } catch (_) { /* unreadable */ } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
  return null;
}

function aspectOf(item) {
  if (item.kind === 'video') return videoAspect(item.path) || 16 / 9;
  try {
    const { width, height } = nativeImage.createFromPath(item.path).getSize();
    if (width && height) return width / height;
  } catch (_) { /* not decodable here */ }
  return 4 / 3;
}

// Rows the inline block needs: up to 3 items side by side across the tab,
// each scaled to its cell's width, the tallest setting the row height (a
// cell is about twice as tall as it is wide). The media-ui.js grid matches.
const CELL_ASPECT = 0.5;
function reserveRows(mode, sess, items) {
  if (mode !== 'inline') return 0;
  const cols = (sess.cols || 80) - 4;
  const per = Math.min(items.length, 3);
  const lines = Math.ceil(items.length / per);
  const minAspect = Math.min(...items.map(aspectOf));
  const rows = Math.ceil(lines * (cols / per) * CELL_ASPECT / minAspect) + 1;
  return Math.max(6, Math.min(rows, Math.round((sess.rows || 24) * 0.7)));
}

// start({ token check, findSession(tabId), deliver(sess, payload) })
function start({ tokenOk, findSession, deliver }) {
  protocol.handle(SCHEME, serveFile);
  socketPath = path.join(os.tmpdir(), `limpet-media-${process.pid}.sock`);
  try { fs.unlinkSync(socketPath); } catch (_) { /* none */ }
  let counter = 0;
  const server = net.createServer((c) => {
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', (d) => {
      buf += d;
      if (buf.length > 1 << 20) { c.destroy(); return; }
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      let req;
      const answer = (o) => { try { c.end(JSON.stringify(o) + '\n'); } catch (_) { /* gone */ } };
      try { req = JSON.parse(buf.slice(0, nl)); } catch (_) { answer({ ok: false, error: 'bad request' }); return; }
      if (!tokenOk(String(req.token || ''))) { answer({ ok: false, error: 'bad token' }); return; }
      const sess = findSession(Number(req.tab));
      if (!sess) { answer({ ok: false, error: 'no such tab' }); return; }
      const mode = MODES.includes(req.mode) ? req.mode : 'chip';
      const items = [];
      for (const it of Array.isArray(req.items) ? req.items : []) {
        if (!it || typeof it.path !== 'string' || !path.isAbsolute(it.path)) continue;
        const ext = path.extname(it.path).toLowerCase();
        if (!MIME[ext]) continue;
        try { if (!fs.statSync(it.path).isFile()) continue; } catch (_) { continue; }
        items.push({ url: register(it.path), kind: MIME[ext].startsWith('video/') ? 'video' : 'image', name: path.basename(it.path), path: it.path });
      }
      if (!items.length) { answer({ ok: false, error: 'no showable files' }); return; }
      counter += 1;
      const key = `${counter.toString(36)}${crypto.randomBytes(2).toString('hex')}`;
      const marker = `[media ${key}]`;
      const reserve = reserveRows(mode, sess, items);
      deliver(sess, { key, marker, mode, reserve, caption: String(req.caption || '').slice(0, 300), items, at: Date.now() });
      answer({ ok: true, marker, reserve, filler: '⠀' });
    });
    c.on('error', () => {});
  });
  server.on('error', (e) => console.error('[limpet] media socket:', e.message));
  server.listen(socketPath, () => { try { fs.chmodSync(socketPath, 0o600); } catch (_) { /* ignore */ } });
  process.on('exit', () => { try { fs.unlinkSync(socketPath); } catch (_) { /* ignore */ } });
  return socketPath;
}

module.exports = { registerScheme, start, socket: () => socketPath, SCHEME };
