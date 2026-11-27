#!/usr/bin/env node
// limpet media MCP server (stdio). Gives an agent running inside a limpet tab a
// `show_media` tool: images and videos it passes are shown in that tab by the
// limpet app. Agents' TUIs (Claude Code, Codex) capture tool stdout and redraw
// over anything written to the tty, so inline-image escape codes can't work
// from inside them; this side channel can.
//
// Runs under the app's own Electron binary with ELECTRON_RUN_AS_NODE=1 (node
// need not be on PATH). Talks to the app over a local unix socket:
//   LIMPET_MEDIA_SOCK  socket path (set by limpet for every tab)
//   LIMPET_TOKEN       the app's secret, proves the request came from a limpet tab
//   LIMPET_TAB_ID      which tab the media belongs in
//   LIMPET_MEDIA_MODE  chip | inline | panel (how the tab shows it; default chip)
// No dependencies: newline-delimited JSON-RPC 2.0 on stdin/stdout.

const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PROTOCOL = '2025-06-18';
const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
const VIDEO_EXT = ['.mp4', '.webm', '.mov', '.m4v'];

const TOOL = {
  name: 'show_media',
  description:
    'Show images or videos to the user, inside their terminal (limpet). Use this WHENEVER you want the user to ' +
    'see an image, render, still, screenshot, contact sheet, plot or video: it is the only way they can see ' +
    'pixels in this terminal. Prefer it to describing a picture in words or telling them to open a file. ' +
    'Pass local file paths (absolute, or relative to the working directory). Images: png, jpg, gif, webp. ' +
    'Videos: mp4, webm, mov. Several files in one call are shown together; give a short caption. The tool ' +
    'only displays the files: it does not read, change or upload them, and you cannot see the pixels yourself ' +
    '(read an image file separately if you need to look at it).',
  inputSchema: {
    type: 'object',
    properties: {
      paths: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Local image/video file paths' },
      caption: { type: 'string', description: 'Optional one-line caption shown with the media' },
    },
    required: ['paths'],
  },
};

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

function expand(p) {
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  return path.resolve(process.cwd(), p);
}

function classify(p) {
  const ext = path.extname(p).toLowerCase();
  if (IMAGE_EXT.includes(ext)) return 'image';
  if (VIDEO_EXT.includes(ext)) return 'video';
  return null;
}

// One request/response over the app's socket.
function askApp(payload) {
  return new Promise((resolve, reject) => {
    const sock = process.env.LIMPET_MEDIA_SOCK;
    if (!sock) { reject(new Error('not running inside a limpet tab (LIMPET_MEDIA_SOCK unset)')); return; }
    const c = net.createConnection(sock);
    let buf = '';
    const timer = setTimeout(() => { c.destroy(); reject(new Error('limpet did not answer')); }, 5000);
    c.on('connect', () => c.write(JSON.stringify(payload) + '\n'));
    c.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      clearTimeout(timer);
      c.end();
      try { resolve(JSON.parse(buf.slice(0, nl))); } catch (e) { reject(e); }
    });
    c.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function showMedia(args) {
  const paths = Array.isArray(args && args.paths) ? args.paths.filter((p) => typeof p === 'string') : [];
  const caption = typeof (args && args.caption) === 'string' ? args.caption.slice(0, 300) : '';
  const items = [];
  const problems = [];
  for (const raw of paths.slice(0, 24)) {
    const abs = expand(raw);
    const kind = classify(abs);
    let st = null;
    try { st = fs.statSync(abs); } catch (_) { /* missing */ }
    if (!st || !st.isFile()) { problems.push(`not found: ${raw}`); continue; }
    if (!kind) { problems.push(`not an image or video: ${raw}`); continue; }
    items.push({ path: abs, kind, name: path.basename(abs), size: st.size });
  }
  if (!items.length) return { text: `Nothing shown. ${problems.join('; ')}`, isError: true };
  const mode = process.env.LIMPET_MEDIA_MODE || 'chip';
  const res = await askApp({
    token: process.env.LIMPET_TOKEN || '', tab: Number(process.env.LIMPET_TAB_ID) || 0, mode, caption, items,
  });
  if (!res || !res.ok) return { text: `limpet refused: ${(res && res.error) || 'unknown error'}`, isError: true };
  const n = (k) => items.filter((i) => i.kind === k).length;
  const what = [n('image') && `${n('image')} image${n('image') > 1 ? 's' : ''}`, n('video') && `${n('video')} video${n('video') > 1 ? 's' : ''}`]
    .filter(Boolean).join(' + ');
  // Claude Code's default view collapses an MCP call to "Called limpet" and
  // never prints this result, but the model's reply is always shown in full.
  // So the chip/inline modes ask the model to put an anchor token (inline: a
  // token plus a block of empty lines, the space to draw in) into its reply;
  // the tab finds the token on screen and draws over it.
  const m = res.marker;
  let text;
  if (mode === 'chip') {
    text = `Shown to the user in limpet as a clickable thumbnail (${what}). In your reply, where you talk about ` +
      `this media, put the token ${m} on a line of its own with an empty line after it: limpet draws the ` +
      'thumbnail over the token. Use the token exactly once, and do not mention or explain it.';
  } else if (mode === 'inline') {
    const rows = Math.max(4, res.reserve || 16);
    text = `Shown to the user in limpet (${what}). IMPORTANT: your reply must include the fenced code block below, ` +
      `copied exactly, all ${rows + 1} lines, where you talk about this media (limpet draws the picture over ` +
      'it; the blank-looking lines are the picture frame, so never shorten or drop them). Include it exactly ' +
      `once and do not mention or explain it.\n\n\`\`\`\n${m}\n${'\u2800\n'.repeat(rows)}\`\`\``;
  } else {
    text = `Shown to the user in limpet's side panel (${what}). Nothing else to do.`;
  }
  if (problems.length) text += `\nSkipped: ${problems.join('; ')}`;
  return { text };
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notification
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: 'limpet', version: '0.1.0' },
      instructions: 'You are running inside limpet, a terminal that can show pictures. Call show_media whenever the user should see an image, render or video.',
    });
  } else if (method === 'tools/list') {
    reply(id, { tools: [TOOL] });
  } else if (method === 'tools/call') {
    if (!params || params.name !== TOOL.name) { fail(id, -32602, `unknown tool ${params && params.name}`); return; }
    try {
      const r = await showMedia(params.arguments || {});
      reply(id, { content: [{ type: 'text', text: r.text }], isError: !!r.isError });
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: `limpet could not show it: ${e.message}` }], isError: true });
    }
  } else if (method === 'ping') {
    reply(id, {});
  } else {
    fail(id, -32601, `method not found: ${method}`);
  }
}

let inbuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  inbuf += d;
  let nl;
  while ((nl = inbuf.indexOf('\n')) !== -1) {
    const line = inbuf.slice(0, nl).trim();
    inbuf = inbuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { continue; }
    pending += 1;
    Promise.resolve(handle(msg)).finally(() => { pending -= 1; if (ended && !pending) process.exit(0); });
  }
});
let pending = 0;
let ended = false;
process.stdin.on('end', () => { ended = true; if (!pending) process.exit(0); });
