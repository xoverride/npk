'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldCountMiss, recordMiss, recordMissSafe, readModeList } = require('./benchmark_miss');
const { DEFAULT_BENCHMARK_MODES } = require('../benchmark_launcher/benchmark_config');

function fakeDdb({ reject } = {}) {
  const calls = [];
  return {
    calls,
    updateItem(params) {
      calls.push(params);
      return { promise: () => (reject ? Promise.reject(new Error('ddb down')) : Promise.resolve({})) };
    },
    getItem(params) {
      calls.push(params);
      return { promise: () => (reject ? Promise.reject(new Error('ddb down')) : Promise.resolve({ Item: reject === false ? undefined : undefined })) };
    },
  };
}

test('shouldCountMiss: unlisted valid mode counts', () => {
  assert.equal(shouldCountMiss(99999, [0, 1000]), true);
});

test('shouldCountMiss: listed mode does not count', () => {
  assert.equal(shouldCountMiss(1000, [0, 1000]), false);
});

test('shouldCountMiss: NaN / non-integer does not count', () => {
  assert.equal(shouldCountMiss(NaN, [0, 1000]), false);
  assert.equal(shouldCountMiss(1.5, [0, 1000]), false);
});

test('recordMiss issues atomic ADD against per-mode item', async () => {
  const ddb = fakeDdb();
  await recordMiss(ddb, 'cat-table', 99999, 1700000000);
  assert.equal(ddb.calls.length, 1);
  assert.deepEqual(ddb.calls[0], {
    TableName: 'cat-table',
    Key: { pk: { S: 'benchmark-miss:99999' } },
    UpdateExpression: 'ADD #c :one SET lastSeen = :now',
    ExpressionAttributeNames: { '#c': 'count' },
    ExpressionAttributeValues: { ':one': { N: '1' }, ':now': { N: '1700000000' } },
  });
});

test('recordMissSafe swallows ddb rejection', async () => {
  const ddb = fakeDdb({ reject: true });
  await assert.doesNotReject(recordMissSafe(ddb, 'cat-table', 99999, 1));
});

test('recordMissSafe swallows synchronous throws and missing table', async () => {
  const ddb = { updateItem() { throw new Error('boom'); } };
  await assert.doesNotReject(recordMissSafe(ddb, 'cat-table', 99999, 1));
  await assert.doesNotReject(recordMissSafe(ddb, undefined, 99999, 1));
});

test('countMissIfUnlisted: records unlisted, skips listed, fail-open on errors', async () => {
  const { countMissIfUnlisted } = require('./benchmark_miss');
  const ddb = fakeDdb();
  await countMissIfUnlisted(ddb, { catalogTable: 'cat' }, '99999');
  assert.equal(ddb.calls.length, 1);
  assert.equal(ddb.calls[0].Key.pk.S, 'benchmark-miss:99999');
  const ddb2 = fakeDdb();
  await countMissIfUnlisted(ddb2, { catalogTable: 'cat' }, '1000');
  assert.equal(ddb2.calls.length, 0);
  await assert.doesNotReject(countMissIfUnlisted(fakeDdb({ reject: true }), { catalogTable: 'cat', settingsTable: 's' }, 99999));
  await assert.doesNotReject(countMissIfUnlisted(null, {}, 99999));
});

test('I-1: hung ddb does not delay caller past the bound and does not throw', async () => {
  const { countMissIfUnlisted } = require('./benchmark_miss');
  const hang = () => ({ promise: () => new Promise(() => {}) });
  const hungGet = { getItem: hang, updateItem: hang };
  const t0 = Date.now();
  await assert.doesNotReject(countMissIfUnlisted(hungGet, { catalogTable: 'cat', settingsTable: 's' }, 99999, { timeoutMs: 100 }));
  assert.ok(Date.now() - t0 < 1000, 'returned within bound');
  // Settings read fine, write hangs.
  const hungWrite = {
    getItem: () => ({ promise: () => Promise.resolve({}) }),
    updateItem: hang,
  };
  const t1 = Date.now();
  await countMissIfUnlisted(hungWrite, { catalogTable: 'cat', settingsTable: 's' }, 99999, { timeoutMs: 100 });
  assert.ok(Date.now() - t1 < 1000);
});

test('I-2: config module unavailable -> resolves, records nothing', async () => {
  const { countMissIfUnlisted } = require('./benchmark_miss');
  const ddb = fakeDdb();
  await assert.doesNotReject(countMissIfUnlisted(ddb, { catalogTable: 'cat', settingsTable: 's' }, 99999, { loadConfig: () => null }));
  assert.equal(ddb.calls.length, 0);
  assert.equal(await require('./benchmark_miss').readModeList(ddb, 's', null), null);
});

test('readModeList: falls back to default when settingsTable unset', async () => {
  const ddb = fakeDdb();
  assert.deepEqual(await readModeList(ddb, undefined), DEFAULT_BENCHMARK_MODES);
  assert.equal(ddb.calls.length, 0);
});

test('readModeList: falls back to default when read fails', async () => {
  assert.deepEqual(await readModeList(fakeDdb({ reject: true }), 'settings'), DEFAULT_BENCHMARK_MODES);
});

test('readModeList: parses admin setting', async () => {
  const ddb = {
    getItem(p) {
      assert.deepEqual(p.Key, { userid: { S: 'admin' }, keyid: { S: 'setting:benchmarkHashModes' } });
      assert.equal(p.TableName, 'settings');
      return { promise: () => Promise.resolve({ Item: { value: { S: '1000, 5600' } } }) };
    },
  };
  assert.deepEqual(await readModeList(ddb, 'settings'), [1000, 5600]);
});

test('readModeList: numeric list {L:[{N}]} (SPA JSON array) decodes, not default', async () => {
  const ddb = {
    getItem() {
      return { promise: () => Promise.resolve({ Item: { value: { L: [{ N: '1000' }, { N: '5600' }] } } }) };
    },
  };
  assert.deepEqual(await readModeList(ddb, 'settings'), [1000, 5600]);
});
