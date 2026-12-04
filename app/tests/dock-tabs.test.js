const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describeTab } = require('../src/dock-tabs');

test('Dock rows use the tab title, foreground program and explicit progress independently', () => {
  const tab = { id: 8, title: 'limpet', localCwd: '/projects/Website', proc: { foregroundName: () => '/bin/claude' } };
  assert.deepEqual(describeTab(tab), { id: 8, title: 'Website', subtitle: 'Claude Code', status: 'Open' });
  assert.equal(describeTab({ ...tab, dockActivity: 'Working' }).status, 'Working');
  assert.equal(describeTab({ ...tab, title: 'Build', remote: { target: 'server' } }).subtitle, 'SSH');
  assert.equal(describeTab({ ...tab, dockActivity: 'Needs input', exited: true }).status, 'Exited');
});
