// The local Dock panel (DockDoor) asks Limpet over a Unix socket which tabs are
// open, what each one is running and whether it needs the user; it can also
// select, close or start a tab.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

// Output that keeps arriving for this long counts as work, not a prompt redraw.
const WORK_MIN_MS = 1500;
// Quiet for this long ends a burst of output.
const QUIET_MS = 3000;
// A burst at least this long, from an agent, leaves the tab waiting for the user.
const TURN_MIN_MS = 4000;
// Output this soon after a key press is the terminal echoing it.
const ECHO_MS = 600;

const AGENTS = [
  [/^claude$/, 'claude', 'Claude Code'],
  [/^codex$/, 'codex', 'Codex'],
  [/^gemini$/, 'gemini', 'Gemini'],
  [/^(agy|antigravity)$/, 'agy', 'Antigravity'],
  [/^ollama$/, 'ollama', 'Ollama'],
  [/^opencode$/, 'opencode', 'OpenCode'],
  [/^copilot$/, 'copilot', 'Copilot'],
  [/^(ssh|xssh|mosh)$/, 'ssh', 'SSH'],
];
const SHELLS = new Set(['zsh', '-zsh', 'bash', '-bash', 'sh', 'fish', 'login', 'pwsh', 'powershell']);

// ---- activity ----------------------------------------------------------------

function stripControls(data) {
  return String(data)
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1bP[\s\S]*?(?:\x1b\\|$)/g, '');
}

function noteInput(sess, now = Date.now()) {
  sess.dockInputAt = now;
  // Typing in a tab that was waiting answers it.
  sess.dockBellAt = 0;
}

function noteOutput(sess, data, now = Date.now()) {
  const text = stripControls(data);
  // A bare BEL outside an OSC is how agents (Claude's terminal_bell, Codex) ask for attention.
  if (text.includes('\x07') && now - (sess.dockInputAt || 0) > ECHO_MS) sess.dockBellAt = now;
  if (now - (sess.dockInputAt || 0) < ECHO_MS) return;
  const last = sess.dockOutputAt || 0;
  if (now - last > QUIET_MS) {
    closeBurst(sess);
    sess.dockBurstAt = now;
  }
  sess.dockOutputAt = now;
}

function closeBurst(sess) {
  const start = sess.dockBurstAt || 0;
  const end = sess.dockOutputAt || 0;
  if (start && end - start >= TURN_MIN_MS) sess.dockWorkEndAt = end;
  sess.dockBurstAt = 0;
}

// working | turn (finished, not looked at) | input (asked for attention) | idle | exited
// An agent showing a question or an approval menu at the bottom of its screen.
const ASKS = /(Do you want to|Would you like to|Allow (this|command|edit)|\[y\/n\]|\(y\/n\)|Yes, (I trust|proceed|allow|and don)|Press Enter to continue|requires? (your )?approval|waiting for (your )?(input|approval))/i;
function asksUser(lines = []) {
  return lines.slice(-15).some((l) => ASKS.test(l));
}

function activity(sess, seenAt = 0, now = Date.now(), isAgent = true, asking = false) {
  if (sess.exited) return { state: 'exited', since: sess.dockExitedAt || 0 };
  const out = sess.dockOutputAt || 0;
  if (out && now - out > QUIET_MS) closeBurst(sess);
  if (sess.dockActivity === 'Needs input') return { state: 'input', since: out };
  if (sess.dockActivity === 'Working') return { state: 'working', since: sess.dockBurstAt || out };
  if (sess.dockBurstAt && now - out <= QUIET_MS && out - sess.dockBurstAt >= WORK_MIN_MS) {
    return { state: 'working', since: sess.dockBurstAt };
  }
  if (isAgent && asking) return { state: 'input', since: out || sess.createdAt || 0 };
  if (isAgent && sess.dockBellAt && sess.dockBellAt > seenAt) return { state: 'input', since: sess.dockBellAt };
  if (isAgent && sess.dockWorkEndAt && sess.dockWorkEndAt > seenAt) return { state: 'turn', since: sess.dockWorkEndAt };
  return { state: 'idle', since: Math.max(out, sess.dockInputAt || 0, sess.createdAt || 0) };
}

// ---- what each tab is running ------------------------------------------------

// One `ps` call maps every terminal to the command in its foreground process group.
function foregroundByTty() {
  return new Promise((resolve) => {
    execFile('ps', ['-axo', 'pid=,pgid=,tpgid=,tty=,args='], { timeout: 1500, maxBuffer: 4 << 20 }, (err, stdout) => {
      const map = new Map();
      if (err) return resolve(map);
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!m || m[4] === '??') continue;
        const [, pid, pgid, tpgid, tty, args] = m;
        if (pgid !== tpgid) continue;
        // The group leader names the job; otherwise keep the first member.
        if (pid === pgid || !map.has(tty)) map.set(tty, args);
      }
      resolve(map);
    });
  });
}

function program(args, fallbackName) {
  const words = String(args || '').split(/\s+/).filter(Boolean);
  let name = path.basename(words[0] || fallbackName || '');
  // Agents started through node/npx/uv show up as the interpreter.
  if (/^(node|bun|deno|npx|python3?(\.\d+)?|uvx?)$/.test(name)) {
    const hit = words.slice(1).map((w) => path.basename(w)).find((w) => AGENTS.some(([re]) => re.test(w.replace(/\.(m?js|py)$/, ''))));
    if (hit) name = hit.replace(/\.(m?js|py)$/, '');
  }
  // Claude's native binary is named after its version (…/claude/versions/2.1.4).
  if (/^\d+\.\d+\.\d+/.test(name) && /claude/i.test(words[0] || '')) name = 'claude';
  return { name: name.replace(/^-/, ''), words };
}

function home(p) {
  const h = os.homedir();
  return p && (p === h || p.startsWith(h + '/')) ? '~' + p.slice(h.length) : p || '';
}

function cleanTitle(title) {
  // Agents put a spinner or status glyph in front of the title.
  return String(title || '').replace(/^[^\p{L}\p{N}~/.(\[]+/u, '').trim();
}

function describeTab(s, { fg, seenAt = 0, lines = [], now = Date.now() } = {}) {
  const { name, words } = program(fg, s.exited ? '' : s.proc?.foregroundName?.());
  const hit = AGENTS.find(([re]) => re.test(name));
  let kind = hit ? hit[1] : s.dockAgent || 'shell';
  let label = hit ? hit[2] : ({ codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity', ollama: 'Ollama' })[s.dockAgent] || '';
  if (s.remote && kind !== 'ssh') { kind = 'ssh'; label = 'SSH'; }
  if (!label) label = !name || SHELLS.has(name) ? 'Shell' : name;
  if (s.exited) label = label === 'Shell' ? 'Exited' : label;
  const isAgent = !['shell', 'ssh'].includes(kind);

  let folder = home(s.remoteCwd || s.localCwd);
  if (kind === 'ssh') {
    const host = s.remote?.target || words.slice(1).find((w) => !w.startsWith('-')) || '';
    folder = host ? host + (s.remoteCwd ? ':' + s.remoteCwd : '') : folder;
  }
  const base = path.basename(s.localCwd || '') || 'Terminal';
  let title = cleanTitle(s.title);
  // Agents' default titles ("Claude Code", "codex") say nothing the badge doesn't.
  if (!title || /^limpet$/i.test(title) || title === name || title.toLowerCase() === label.toLowerCase()) title = kind === 'ssh' && folder ? folder : base;

  const { state, since } = activity(s, seenAt, now, isAgent || kind === 'ssh', isAgent && asksUser(lines));
  const status = { working: 'Working', turn: 'Your turn', input: 'Needs input', exited: 'Exited', idle: '' }[state];
  return {
    id: s.id, window: s.ownerId, title, agent: kind, label, folder, state, since,
    preview: previewLines(lines, kind),
    // Read by DockDoor builds from before the richer fields.
    subtitle: label, status: status || (isAgent ? 'Open' : 'Idle'),
  };
}

// ---- preview -----------------------------------------------------------------

const BOX = /^[\s─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═║╔╗╚╝▔▁▏▕▎▍▌▐█▀▄—–=_·.~-]*$/;
const CHROME = /(for shortcuts|esc to (interrupt|cancel)|ctrl\+\w to |context left|tokens? used|\? for help|bypass permissions|auto-accept|accept edits|plan mode|shift\+tab|⏎ send|send ⏎|\/model to|\bTip:|press enter|to send)/i;
const PROMPT = /^\s*([>›❯▌»]|\$|%|#)(\s|$)/;
const MARK = /^\s*([⏺●•◦✔✓✗✘⎿■□▶▸]|\d+\.)\s+/;
const SPINNER = /^\s*[^\p{L}\p{N}\s]{1,2}\s+(\S.*?)(?:…|\.\.\.)\s*(?:\((.*?)\))?\s*$/u;

function tidy(line) {
  return String(line).replace(/^[\s│┃║▏▕]+|[\s│┃║▏▕]+$/g, '').replace(/^[└⎿]\s*/, '').replace(/\s{2,}/g, ' ');
}

// The few lines of a tab's screen worth showing in the panel: for an agent, its
// latest message (or what it is doing right now); for a shell, the last output.
function previewLines(rows, agent = 'shell') {
  const lines = rows.map(tidy).filter((l) => l && !BOX.test(l));
  if (!lines.length) return [];
  const content = lines.filter((l) => !CHROME.test(l) && !PROMPT.test(l));
  if (['shell', 'ssh'].includes(agent)) return content.filter((l) => !/[%$#❯>]\s*$/.test(l)).slice(-2).map((l) => l.slice(0, 160));
  // "✻ Reticulating… (12s · ↑ 1.2k tokens · esc to interrupt)" while it works.
  let doing = '';
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12) && !doing; i--) {
    if (!/esc to (interrupt|cancel)/i.test(lines[i])) continue;
    const t = lines[i].replace(/^[^\p{L}\p{N}]+/u, '');
    const m = /^(.*?)\s*\((.*)$/.exec(t);
    const what = (m ? m[1] : t).replace(/(…|\.\.\.)$/, '').trim();
    const time = m && /^\s*(\d+[hms](?:\s*\d+[ms])*)/.exec(m[2])?.[1];
    if (what && !/esc to/i.test(what)) doing = what + '…' + (time ? ' ' + time : '');
  }
  // The newest message block: a marked line and the lines that continue it.
  let start = -1;
  for (let i = content.length - 1; i >= 0; i--) if (MARK.test(content[i]) && !/esc to/i.test(content[i])) { start = i; break; }
  let message = [];
  if (start >= 0) {
    message = [content[start].replace(MARK, '')];
    for (let i = start + 1; i < content.length && message.length < 3 && !MARK.test(content[i]); i++) message.push(content[i]);
  }
  message = message.map((l) => l.slice(0, 160)).filter(Boolean);
  return doing ? [...message.slice(0, 2), '⋯ ' + doing] : message.slice(0, 3);
}

// ---- socket ------------------------------------------------------------------

function serve(directory, handler) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const socketPath = path.join(directory, 'dockdoor-' + process.pid + '.sock');
  // A reused PID can leave a stale socket after an unclean shutdown.
  try {
    if (!fs.lstatSync(socketPath).isSocket()) throw new Error('Dock socket path is in use');
    fs.unlinkSync(socketPath);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  // Sockets of Limpet processes that have gone away.
  for (const f of fs.readdirSync(directory)) {
    const pid = /^dockdoor-(\d+)\.sock$/.exec(f)?.[1];
    if (!pid || +pid === process.pid) continue;
    try { process.kill(+pid, 0); } catch (e) { if (e.code === 'ESRCH') try { fs.unlinkSync(path.join(directory, f)); } catch (_) {} }
  }
  const server = net.createServer((socket) => {
    let line = '';
    socket.on('error', () => {});
    socket.setTimeout(3000, () => socket.destroy());
    socket.setEncoding('utf8');
    socket.on('data', function read(chunk) {
      line += chunk;
      if (line.length > 1024) return socket.destroy();
      if (!line.includes('\n')) return;
      socket.removeListener('data', read);
      Promise.resolve().then(() => handler(JSON.parse(line))).then(
        (result) => socket.end(JSON.stringify({ ok: true, ...result })),
        () => socket.end(JSON.stringify({ ok: false })),
      );
    });
  });
  server.on('error', (e) => console.error('[limpet] Dock panel:', e.message));
  server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
  return () => { server.close(); try { fs.unlinkSync(socketPath); } catch (_) {} };
}

module.exports = { previewLines, describeTab, serve, noteInput, noteOutput, activity, foregroundByTty, program, cleanTitle };
