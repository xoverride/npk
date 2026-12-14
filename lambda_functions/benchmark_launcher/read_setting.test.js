'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readSettingFromTable, ALLOWED_SETTING_KEYS } = require('./main');

// A fake DynamoDB that records calls and returns a canned item.
function fakeDdb(item) {
  const calls = [];
  return {
    calls,
    getItem(params) {
      calls.push(params);
      return { promise: async () => ({ Item: item }) };
    },
  };
}

test('allowlist contains exactly the two benchmark mode keys', () => {
  assert.deepEqual([...ALLOWED_SETTING_KEYS].sort(), ['benchmarkHashModes', 'benchmarkWordlistModes']);
});

test('an allowed key issues a GetItem on the admin partition and decodes the value', async () => {
  const ddb = fakeDdb({ value: { S: '1000,5600' } });
  const out = await readSettingFromTable({ settingsTable: 'Settings' }, 'benchmarkHashModes', ddb);
  assert.equal(out, '1000,5600');
  assert.equal(ddb.calls.length, 1);
  assert.deepEqual(ddb.calls[0].Key, { userid: { S: 'admin' }, keyid: { S: 'setting:benchmarkHashModes' } });
});

test('a key outside the allowlist is refused BEFORE any DynamoDB call', async () => {
  const ddb = fakeDdb({ value: { S: 'secret' } });
  await assert.rejects(
    () => readSettingFromTable({ settingsTable: 'Settings' }, 'adminEmail', ddb),
    /not in the launcher allowlist/,
  );
  assert.equal(ddb.calls.length, 0, 'no GetItem should be issued for a disallowed key');
});

test('attempts to escape the admin partition via the key name are refused', async () => {
  const ddb = fakeDdb({});
  for (const bad of ['campaign_max_price', 'favoriteHashTypes', '../other', 'users']) {
    await assert.rejects(() => readSettingFromTable({ settingsTable: 'Settings' }, bad, ddb), /allowlist/);
  }
  assert.equal(ddb.calls.length, 0);
});
