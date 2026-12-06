// What the e2e drivers need to know about the shell under the tab, per
// platform: on Windows the app runs PowerShell, on macOS/Linux the login shell
// (pinned to LIMPET_SHELL by the tests: zsh on the macOS runner, bash on
// Linux). Every command the tests type, every prompt they wait for and every
// stand-in agent they start comes from here, so the drivers themselves carry
// no shell-specific text.
const fs = require('fs');
const path = require('path');
const os = require('os');

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const shell = isWin ? 'powershell.exe' : (process.env.LIMPET_SHELL || (isMac ? '/bin/zsh' : '/bin/bash'));

// POSIX single-quote a string for a command line typed into sh/bash/zsh.
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Each driver gets a scratch home/profile by default. Never discover real
// accounts, mutate real shell history, or restore a user's saved workspace.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'limpet-e2e-'));
const testHome = path.join(testRoot, 'home');
const userData = path.join(testRoot, 'userData');
for (const dir of [testHome, userData, path.join(testHome, 'AppData', 'Roaming'), path.join(testHome, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
let signedStandInShell;
function standInShell() {
  if (!isMac) return '/bin/sh';
  if (!signedStandInShell) {
    // Recent macOS versions kill renamed copies of Apple's signed /bin/sh.
    // Sign a scratch copy once; account fixtures can safely copy and rename it
    // without altering the system shell or requiring a signing certificate.
    const file = path.join(testRoot, 'sh');
    fs.copyFileSync('/bin/sh', file);
    require('child_process').execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', file], { stdio: 'pipe' });
    signedStandInShell = file;
  }
  return signedStandInShell;
}
function launchArgs(appDir) {
  return [appDir, `--user-data-dir=${userData}`];
}
function launchEnv(extra = {}) {
  const env = {
    ...process.env, HOME: testHome, USERPROFILE: testHome, ZDOTDIR: testHome,
    APPDATA: path.join(testHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(testHome, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(testHome, '.config'), XDG_DATA_HOME: path.join(testHome, '.local', 'share'),
    LIMPET_CLAUDE_HOME: testHome, LIMPET_DISABLE_BACKDROPS: '1',
    CLAUDE_CONFIG_DIR: path.join(testHome, '.claude'), CODEX_HOME: path.join(testHome, '.codex'),
    ...extra,
  };
  if (!isWin) env.LIMPET_SHELL = shell;
  return env;
}
async function closeApp(app) {
  // This is teardown only. Actual close/cancel behaviour is covered separately.
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); }).catch(() => {});
  await app.close();
}
// Windows: the real mouse. The OS keeps reporting where it is and that no
// button is down, which ends a drag pressed with made-up events.
function realMouse() {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace W -Name M -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, System.UIntPtr e);'
[Console]::Out.WriteLine('ready')
while ($null -ne ($l = [Console]::In.ReadLine())) {
  $a = $l.Split(' ')
  if ($a[0] -eq 'm') { [void][W.M]::SetCursorPos([int]$a[1], [int]$a[2]) }
  if ($a[0] -eq 'd') { [W.M]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero) }
  if ($a[0] -eq 'u') { [W.M]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero) }
  [Console]::Out.WriteLine('ok')
}`;
  const child = require('child_process').spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) { buf = buf.slice(i + 1); const done = waiting.shift(); if (done) done(); }
  });
  child.unref();
  const reply = () => new Promise((resolve) => waiting.push(resolve));
  const ready = reply();
  return async (line) => { await ready; const done = reply(); child.stdin.write(`${line}\n`); await done; };
}

// Drag tabs the way a hand does. On Windows that is the real mouse; elsewhere
// real pointer events in the page the drag starts in, with the OS cursor (which
// the main process follows) stood in for.
async function makeDragger(app) {
  const mouse = isWin ? realMouse() : null;
  if (!mouse) {
    await app.evaluate(({ screen }) => {
      global.__cursor = { x: 0, y: 0 };
      screen.getCursorScreenPoint = () => ({ ...global.__cursor });
    });
  }
  const cursor = async (pt) => {
    const at = { x: Math.round(pt.x), y: Math.round(pt.y) };
    if (!mouse) { await app.evaluate((_e, v) => { global.__cursor = v; }, at); return; }
    const px = await app.evaluate(({ screen }, v) => screen.dipToScreenPoint(v), at);
    await mouse(`m ${Math.round(px.x)} ${Math.round(px.y)}`);
  };
  // A point in a page's own coordinates -> on screen.
  const toScreen = async (page, x, y) => {
    const win = await app.browserWindow(page);
    const o = await win.evaluate((w) => w.getContentBounds());
    return { x: o.x + x, y: o.y + y };
  };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    cursor, toScreen,
    // Press on the tab and move just enough to start the drag.
    async pick(page, index) {
      const box = await page.locator('.tab').nth(index).boundingBox();
      const x = box.x + Math.min(20, box.width / 3); const y = box.y + box.height / 2;
      const at = await toScreen(page, x, y);
      await cursor(at);
      if (mouse) {
        await pause(80);
        await mouse('d');
        await pause(80);
        await cursor({ x: at.x + 7, y: at.y });
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 7, y);
      }
      await pause(80);
      return { x, y };
    },
    async glide(from, to, steps = 12) {
      for (let i = 1; i <= steps; i++) {
        await cursor({ x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps });
        await pause(16);
      }
    },
    async drop(page) { await pause(50); if (mouse) await mouse('u'); else await page.mouse.up(); await pause(mouse ? 80 : 0); },
  };
}
// The windows on show (not the hidden one kept ready for a torn-off tab).
async function shownPages(app) {
  const out = [];
  for (const page of app.windows()) {
    const win = await app.browserWindow(page).catch(() => null);
    if (win && await win.evaluate((w) => w.isVisible() && w.getOpacity() > 0).catch(() => false)) out.push(page);
  }
  return out;
}
function cleanup() { fs.rmSync(testRoot, { recursive: true, force: true }); }

const win = {
  isWin, isMac, shell,
  // A prompt is on screen (anywhere in the visible text).
  promptRe: /PS [A-Z]:/,
  // The visible text ends with a prompt (the shell is idle).
  promptEndRe: /PS [A-Z]:\\[^\n]*>\s*$/,
  // The screen holds nothing but a prompt (after a clear).
  promptOnly: (t) => /^PS [A-Z]:[^\n]*>$/.test(t.trim()),
  echo: (text) => `Write-Output ${text}`,
  echoQuoted: (text) => `Write-Output '${text.replace(/'/g, "''")}'`,
  sleep: (seconds) => `Start-Sleep -Seconds ${seconds}`,
  clear: 'Clear-Host',
  shellPid: 'Write-Output "SHELLPID_$PID"',
  // Set a shell variable and say so; then a line that prints `yes` if it is
  // still set (the same shell) or `no` (a new one).
  setVar: (name, value, ready) => `$global:${name} = '${value}'; Write-Output ${ready}`,
  testVar: (name, value, yes, no) => `if ($global:${name} -eq '${value}') { Write-Output ${yes} } else { Write-Output ${no} }`,
  // Set the window title (OSC 2), hold it for a moment, then say so.
  setTitle: (title, ready) => `[Console]::Write([char]27); [Console]::Write(']2;${title}'); [Console]::Write([char]7); Start-Sleep -Milliseconds 1500; Write-Output ${ready}`,
  // A streamed download over the private OSC channel: header, one chunk, finish.
  // `token` is `true` for the app's own token, else a literal (bad) one.
  rawDownload: (name64, data64, token) => {
    const E = '$([char]27)'; const B = '$([char]7)';
    const tok = token === true ? '" + $env:LIMPET_TOKEN + "' : token;
    return `Write-Host -NoNewline ("${E}]5379;dl;h;${name64};file;${tok}${B}${E}]5379;dl;d;${data64}${B}${E}]5379;dl;f${B}")`;
  },
  // Keys: the settings page and copy/paste.
  openSettingsKey: 'Control+Comma',
  copyKey: 'Control+c',
  pasteKeys: ['Control+v', 'Control+Shift+v'],
  symlinkType: 'junction',
  // Stand-in agents: a copy of the shell under the agent's name, run so the
  // process tree looks like the real agent under the tab's shell.
  standIn: {
    exe: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    name: (kind) => `${kind}.exe`,
    // Typed into the tab: prints SESSPID_<pid>, holds `lock` open (as Codex
    // holds its thread, agy its conversation) and drops Copilot's in-use mark
    // in `markDir`, then sleeps.
    run: (exe, lock = '', markDir = '') => {
      const hold = lock ? `$l=[IO.File]::Open(''${lock}'',''OpenOrCreate'',''ReadWrite'',''None''); ` : '';
      const mark = markDir ? `Set-Content -LiteralPath (Join-Path ''${markDir}'' (''inuse.'' + $PID + ''.lock'')) -Value $PID; ` : '';
      return `& '${exe}' -NoProfile -Command '${hold}${mark}Write-Output SESSPID_$PID; Start-Sleep 120'`;
    },
    // A detached process (another tab's agent) holding `lock` open.
    holdLock: (lock) => require('child_process').spawn('powershell.exe', ['-NoProfile', '-Command',
      `$l=[IO.File]::Open('${lock}','OpenOrCreate','ReadWrite','None'); Start-Sleep 120`], { windowsHide: true }),
  },
  // The stand-in for the backdrop setup script, installing into a scratch
  // folder: the first run fails, the second hangs mid-download (to be
  // cancelled), the third finishes. Returns its path.
  fakeSetup: (home) => {
    const file = path.join(home, 'fake-setup.ps1');
    fs.writeFileSync(file, [
      'param([switch]$Force, [string]$LocalRoot)',
      '$ErrorActionPreference = "Stop"',
      '$home_ = Split-Path $LocalRoot',
      '$runs = Join-Path $home_ "setup-runs"',
      '$n = 1 + [int](Get-Content $runs -ErrorAction SilentlyContinue)',
      'Set-Content $runs $n',
      'Set-Content (Join-Path $home_ "setup-pid") $PID',
      'if ($n -eq 1) { $host.UI.WriteErrorLine("Simulated: no network"); exit 1 }',
      'New-Item -ItemType Directory -Force (Join-Path $LocalRoot "bin"), (Join-Path $LocalRoot "models") | Out-Null',
      'Set-Content (Join-Path $LocalRoot "bin\\sd-cli.exe") "stand-in"',
      '$model = Join-Path $LocalRoot "models\\sdxs-512-tinySDdistilled_Q8_0.gguf"',
      '[IO.File]::WriteAllBytes("$model.partial", (New-Object byte[] 3145728))',
      'Start-Sleep -Seconds $(if ($n -eq 2) { 120 } else { 2 })',
      'Move-Item "$model.partial" $model -Force',
    ].join('\r\n'));
    return file;
  },
};

const unix = {
  isWin, isMac, shell,
  // zsh ends its default prompt with %, bash with $ (# as root).
  promptRe: /[%$#][ \t]*$/m,
  promptEndRe: /[%$#][ \t]*$/,
  promptOnly: (t) => { const lines = t.trim().split('\n'); return lines.length === 1 && /[%$#]\s*$/.test(lines[0]); },
  echo: (text) => `echo ${text}`,
  echoQuoted: (text) => `echo ${q(text)}`,
  sleep: (seconds) => `sleep ${seconds}`,
  clear: 'clear',
  shellPid: 'echo "SHELLPID_$$"',
  setVar: (name, value, ready) => `${name}='${value}'; echo ${ready}`,
  testVar: (name, value, yes, no) => `if [ "$${name}" = '${value}' ]; then echo ${yes}; else echo ${no}; fi`,
  setTitle: (title, ready) => `printf '\\033]2;%s\\007' ${q(title)}; sleep 1.5; echo ${ready}`,
  rawDownload: (name64, data64, token) => {
    const tok = token === true ? '"$LIMPET_TOKEN"' : q(token);
    return `printf '\\033]5379;dl;h;%s;file;%s\\007\\033]5379;dl;d;%s\\007\\033]5379;dl;f\\007' ${q(name64)} ${tok} ${q(data64)}`;
  },
  openSettingsKey: isMac ? 'Meta+Comma' : 'Control+Comma',
  copyKey: isMac ? 'Meta+c' : 'Control+c',
  pasteKeys: isMac ? ['Meta+v', 'Control+Shift+v'] : ['Control+v', 'Control+Shift+v'],
  symlinkType: 'dir',
  standIn: {
    get exe() { return standInShell(); },
    name: (kind) => kind,
    // The lock and mark dir travel as $1 and $2 (quoted once, by the outer
    // shell) rather than being spliced into the -c script.
    run: (exe, lock = '', markDir = '') => {
      const hold = lock ? 'exec 3<>"$1"; ' : '';
      const mark = markDir ? 'echo $$ > "$2/inuse.$$.lock"; ' : '';
      return `${q(exe)} -c '${hold}${mark}echo SESSPID_$$; sleep 120' sh ${q(lock)} ${q(markDir)}`;
    },
    holdLock: (lock) => require('child_process').spawn('/bin/sh', ['-c', `exec 3<>${q(lock)}; sleep 120`], { stdio: 'ignore' }),
  },
  fakeSetup: (home) => {
    const file = path.join(home, 'fake-setup.sh');
    fs.writeFileSync(file, [
      '#!/bin/bash',
      'localRoot=""',
      'while [ $# -gt 0 ]; do case "$1" in --local-root|-LocalRoot) shift; localRoot=$1;; esac; shift; done',
      'home_=$(dirname "$localRoot"); runs="$home_/setup-runs"',
      'n=$(( $(cat "$runs" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$runs"',
      'echo $$ > "$home_/setup-pid"',
      'if [ "$n" = 1 ]; then echo "Simulated: no network" >&2; exit 1; fi',
      'mkdir -p "$localRoot/bin" "$localRoot/models"',
      'echo stand-in > "$localRoot/bin/sd-cli"; chmod +x "$localRoot/bin/sd-cli"',
      'model="$localRoot/models/sdxs-512-tinySDdistilled_Q8_0.gguf"',
      'dd if=/dev/zero of="$model.partial" bs=1048576 count=3 2>/dev/null',
      'if [ "$n" = 2 ]; then sleep 120; else sleep 2; fi',
      'mv -f "$model.partial" "$model"',
    ].join('\n') + '\n', { mode: 0o755 });
    return file;
  },
};

module.exports = { ...(isWin ? win : unix), launchArgs, launchEnv, closeApp, cleanup, makeDragger, shownPages, testHome, userData, q };
