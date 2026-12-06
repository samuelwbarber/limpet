const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describeTab, noteInput, noteOutput, previewLines, program } = require('../src/dock-tabs');

const T0 = 1_000_000;

test('Dock rows name the agent, folder and a clean title', () => {
  const tab = { id: 8, title: '✳ Fix the toggle', localCwd: '/projects/Website', proc: {} };
  const row = describeTab(tab, { fg: '/Users/x/.local/share/claude/versions/2.1.4', now: T0 });
  assert.equal(row.agent, 'claude');
  assert.equal(row.label, 'Claude Code');
  assert.equal(row.title, 'Fix the toggle');
  assert.equal(row.state, 'idle');
  assert.equal(describeTab({ ...tab, title: 'limpet' }, { fg: 'codex', now: T0 }).title, 'Website');
  assert.equal(describeTab(tab, { fg: '-zsh', now: T0 }).label, 'Shell');
  assert.equal(describeTab({ ...tab, title: '✳ Claude Code' }, { fg: 'claude', now: T0 }).title, 'Website');
  assert.equal(describeTab(tab, { fg: 'ssh build-box', now: T0 }).folder, 'build-box');
  assert.equal(describeTab({ ...tab, exited: true }, { now: T0 }).state, 'exited');
});

test('a long burst of agent output is work, then the user’s turn until they look', () => {
  const s = { id: 1, title: 'x', localCwd: '/p', proc: {} };
  noteInput(s, T0);
  for (let t = T0 + 1000; t <= T0 + 9000; t += 200) noteOutput(s, 'x', t);
  assert.equal(describeTab(s, { fg: 'codex', now: T0 + 9500 }).state, 'working');
  assert.equal(describeTab(s, { fg: 'codex', now: T0 + 20000 }).state, 'turn');
  assert.equal(describeTab(s, { fg: 'codex', seenAt: T0 + 15000, now: T0 + 20000 }).state, 'idle');
  // A shell finishing a command is not waiting for anyone.
  const sh = { id: 2, title: 'x', localCwd: '/p', proc: {} };
  for (let t = T0; t <= T0 + 9000; t += 200) noteOutput(sh, 'x', t);
  assert.equal(describeTab(sh, { fg: 'zsh', now: T0 + 20000 }).state, 'idle');
});

test('typing echo and short prompt redraws are not work; a bell asks for input', () => {
  const s = { id: 1, title: 'x', localCwd: '/p', proc: {} };
  noteInput(s, T0);
  noteOutput(s, 'l', T0 + 50);
  noteOutput(s, 'prompt', T0 + 2000);
  assert.equal(describeTab(s, { fg: 'claude', now: T0 + 2100 }).state, 'idle');
  noteOutput(s, '\x07', T0 + 5000);
  assert.equal(describeTab(s, { fg: 'claude', now: T0 + 9000 }).state, 'input');
  noteInput(s, T0 + 9500);
  assert.equal(describeTab(s, { fg: 'claude', now: T0 + 15000 }).state, 'idle');
});

test('the preview is the agent’s latest message without the input box and hints', () => {
  assert.deepEqual(previewLines([
    '⏺ I fixed the toggle.', '  Both builds are pushed.', '', '╭────╮', '│ > try it │', '╰────╯', '  ? for shortcuts',
  ], 'claude'), ['I fixed the toggle.', 'Both builds are pushed.']);
  assert.deepEqual(previewLines(['• Ran tests', '  └ 12 passed', '• Working (12s • esc to interrupt)', '› Ask', '  100% context left'], 'codex'),
    ['Ran tests', '12 passed', '⋯ Working… 12s']);
  assert.deepEqual(previewLines(['me@mac ~ % ls', 'a b', 'me@mac ~ %'], 'shell'), ['me@mac ~ % ls', 'a b']);
  assert.deepEqual(previewLines(['▎ Your plan includes credits', '◐ medium · /effort'], 'claude'), []);
  assert.equal(program('node /opt/bin/codex.js').name, 'codex');
});

test('an agent showing a question or approval menu needs input', () => {
  const s = { id: 1, title: 'x', localCwd: '/p', proc: {} };
  const lines = ['⏺ Bash(npm test)', 'Do you want to proceed?', '❯ 1. Yes', '  2. No'];
  assert.equal(describeTab(s, { fg: 'claude', lines, now: T0 }).state, 'input');
  assert.equal(describeTab(s, { fg: 'zsh', lines, now: T0 }).state, 'idle');
});

