// The local Dock panel can list tabs, select one, or start the fixed project launcher.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

function describeTab(s) {
  const name = s.exited ? '' : (s.proc?.foregroundName?.() || '').split('/').pop();
  const agent = /^(codex|claude|opencode|copilot)(?:\d+)?$/i.exec(name)?.[1]?.toLowerCase();
  const remote = !!s.remote || name === 'ssh';
  const subtitle = remote ? 'SSH' : ({ codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', copilot: 'Copilot' })[agent] || (s.dockCodex && !s.exited ? 'Codex' : 'Terminal');
  const status = s.exited ? 'Exited' : s.dockActivity || (remote ? 'Remote shell' : subtitle === 'Terminal' ? 'Local session' : 'Open');
  const title = s.title && s.title !== 'limpet' ? s.title : path.basename(s.localCwd || '') || 'Terminal';
  return { id: s.id, title, subtitle, status };
}

function serve(directory, handler) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const socketPath = path.join(directory, 'dockdoor-' + process.pid + '.sock');
  // A reused PID can leave a stale socket after an unclean shutdown.
  try {
    if (!fs.lstatSync(socketPath).isSocket()) throw new Error('Dock socket path is in use');
    fs.unlinkSync(socketPath);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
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
  return () => server.close();
}

module.exports = { describeTab, serve };
