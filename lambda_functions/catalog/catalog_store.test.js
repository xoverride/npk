'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore, isAtLeastAsComplete } = require('./catalog_store');

function fakeDynamo() {
  const d = { item: null, getParams: null, putParams: null };
  d.getItem = (p) => ({ promise: async () => { d.getParams = p; return d.item ? { Item: d.item } : {}; } });
  d.putItem = (p) => ({ promise: async () => { d.putParams = p; d.item = p.Item; return {}; } });
  return d;
}

test('getCatalog returns null when item missing', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamo();
  const store = createStore(() => d);
  assert.equal(await store.getCatalog(), null);
  assert.deepEqual(d.getParams, { TableName: 'tbl', Key: { pk: { S: 'catalog' } } });
});

test('putCatalog writes pk=catalog, stamps lastRefreshed, and getCatalog round-trips', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamo();
  const store = createStore(() => d);
  const before = Math.floor(Date.now() / 1000);
  const stored = await store.putCatalog({ schemaVersion: 1, families: { a: {} }, regions: {} });
  const after = Math.floor(Date.now() / 1000);

  assert.equal(d.putParams.TableName, 'tbl');
  assert.deepEqual(d.putParams.Item.pk, { S: 'catalog' });
  assert.ok(stored.lastRefreshed >= before && stored.lastRefreshed <= after);
  assert.deepEqual(JSON.parse(d.putParams.Item.value.S), stored);

  assert.deepEqual(await store.getCatalog(), stored);
});

function fakeDynamoMulti() {
  const d = { items: {}, scanParams: null, putCalls: [] };
  d.getItem = (p) => ({ promise: async () => { const it = d.items[p.Key.pk.S]; return it ? { Item: it } : {}; } });
  d.putItem = (p) => ({ promise: async () => { d.putCalls.push(p); d.items[p.Item.pk.S] = p.Item; return {}; } });
  d.scan = (p) => ({ promise: async () => {
    d.scanParams = p;
    return { Items: Object.values(d.items).filter((i) => i.pk.S.startsWith('speeds:')) };
  } });
  return d;
}

test('getSpeeds returns null on miss, putSpeeds writes speeds:<type> and round-trips', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  assert.equal(await store.getSpeeds('g5.xlarge'), null);
  const speeds = { mask: { 0: 1 }, wordlist: { 0: 2 }, benchmarkedAt: 5, hashcatVersion: '7.0.0' };
  const stored = await store.putSpeeds('g5.xlarge', speeds);
  assert.deepEqual(stored, speeds);
  assert.equal(d.putCalls[0].TableName, 'tbl');
  assert.deepEqual(d.putCalls[0].Item.pk, { S: 'speeds:g5.xlarge' });
  assert.deepEqual(JSON.parse(d.putCalls[0].Item.value.S), speeds);
  assert.deepEqual(await store.getSpeeds('g5.xlarge'), speeds);
});

test('listSpeeds returns a {type: obj} map of speeds: items only', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putSpeeds('g5.xlarge', { mask: { 0: 1 } });
  await store.putSpeeds('p4d.24xlarge', { mask: { 0: 2 } });
  await store.putCatalog({ schemaVersion: 1, families: {}, regions: {} });
  assert.deepEqual(await store.listSpeeds(), {
    'g5.xlarge': { mask: { 0: 1 } },
    'p4d.24xlarge': { mask: { 0: 2 } },
  });
  assert.equal(d.scanParams.TableName, 'tbl');
  assert.match(d.scanParams.FilterExpression, /begins_with\(\s*pk\s*,\s*:p\s*\)/);
  assert.equal(d.scanParams.ExpressionAttributeValues[':p'].S, 'speeds:');
});

test('getMisses reads benchmark-miss: items across pages as [{mode,count,lastSeen}]', async () => {
  process.env.catalogTable = 'tbl';
  const calls = [];
  const mk = (mode, c, t) => ({ pk: { S: 'benchmark-miss:' + mode }, count: { N: String(c) }, lastSeen: { N: String(t) } });
  const client = {
    scan: (p) => ({ promise: async () => {
      calls.push(p);
      if (!p.ExclusiveStartKey) return { Items: [mk(1000, 3, 170)], LastEvaluatedKey: { pk: { S: 'benchmark-miss:1000' } } };
      return { Items: [mk(5600, 1, 180)] };
    } }),
  };
  const store = createStore(() => client);
  assert.deepEqual(await store.getMisses(), [
    { mode: 1000, count: 3, lastSeen: 170 },
    { mode: 5600, count: 1, lastSeen: 180 },
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].ExpressionAttributeValues[':p'].S, 'benchmark-miss:');
  assert.match(calls[0].FilterExpression, /begins_with\(\s*pk\s*,\s*:p\s*\)/);
});

test('listSpeeds follows LastEvaluatedKey across pages and returns the union', async () => {
  process.env.catalogTable = 'tbl';
  const calls = [];
  const mk = (type, n) => ({ pk: { S: 'speeds:' + type }, value: { S: JSON.stringify({ mask: { 0: n } }) } });
  const client = {
    scan: (p) => ({ promise: async () => {
      calls.push(p);
      if (!p.ExclusiveStartKey) return { Items: [mk('g5.xlarge', 1)], LastEvaluatedKey: { pk: { S: 'speeds:g5.xlarge' } } };
      return { Items: [mk('p4d.24xlarge', 2)] };
    } }),
  };
  const store = createStore(() => client);
  assert.deepEqual(await store.listSpeeds(), {
    'g5.xlarge': { mask: { 0: 1 } },
    'p4d.24xlarge': { mask: { 0: 2 } },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].ExclusiveStartKey, undefined);
  assert.deepEqual(calls[1].ExclusiveStartKey, { pk: { S: 'speeds:g5.xlarge' } });
  assert.equal(calls[1].ExpressionAttributeValues[':p'].S, 'speeds:');
});

test('isAtLeastAsComplete: candidate must have mask; may not drop existing wordlist', () => {
  const full = { mask: { 0: 1 }, wordlist: { 0: 2 } };
  const maskOnly = { mask: { 0: 1 }, wordlist: {} };
  const empty = { mask: {}, wordlist: {} };
  assert.equal(isAtLeastAsComplete(full, null), true);        // first-ever
  assert.equal(isAtLeastAsComplete(maskOnly, null), true);    // first-ever, mask-only still current
  assert.equal(isAtLeastAsComplete(empty, null), false);      // no mask -> not a candidate
  assert.equal(isAtLeastAsComplete(full, maskOnly), true);    // full over mask-only: advance
  assert.equal(isAtLeastAsComplete(maskOnly, full), false);   // mask-only over full: do NOT regress
  assert.equal(isAtLeastAsComplete(full, full), true);        // equal completeness: advance
});

test('putSpeedsVersion: first benchmark writes a version and becomes current', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  const speeds = { mask: { 0: 10 }, wordlist: { 0: 20 }, benchmarkedAt: 5, hashcatVersion: '7.1.2' };
  await store.putSpeedsVersion('g5.xlarge', speeds, { runId: 'r1', region: 'us-east-1' });
  // An immutable speedver item exists.
  const verKeys = Object.keys(d.items).filter((k) => k.startsWith('speedver:g5.xlarge:'));
  assert.equal(verKeys.length, 1);
  const ver = JSON.parse(d.items[verKeys[0]].value.S);
  assert.deepEqual(ver.mask, { 0: 10 });
  assert.equal(ver.runId, 'r1');
  assert.ok(ver.versionId);
  // speeds:<type> pointer resolves inline to the current version's speeds + metadata.
  const cur = await store.getSpeeds('g5.xlarge');
  assert.deepEqual(cur.mask, { 0: 10 });
  assert.deepEqual(cur.wordlist, { 0: 20 });
  assert.equal(cur.current, ver.versionId);
});

test('putSpeedsVersion: full run after mask-only advances the pointer', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putSpeedsVersion('g5.xlarge', { mask: { 0: 1 }, wordlist: {} }, { runId: 'r1' });
  await store.putSpeedsVersion('g5.xlarge', { mask: { 0: 1 }, wordlist: { 0: 9 } }, { runId: 'r2' });
  const cur = await store.getSpeeds('g5.xlarge');
  assert.deepEqual(cur.wordlist, { 0: 9 }); // pointer advanced to the full version
  const verKeys = Object.keys(d.items).filter((k) => k.startsWith('speedver:g5.xlarge:'));
  assert.equal(verKeys.length, 2); // both versions recorded immutably
});

test('putSpeedsVersion: mask-only after full records a version but does NOT regress', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putSpeedsVersion('g5.xlarge', { mask: { 0: 1 }, wordlist: { 0: 9 } }, { runId: 'r1' });
  const fullCur = await store.getSpeeds('g5.xlarge');
  await store.putSpeedsVersion('g5.xlarge', { mask: { 0: 2 }, wordlist: {} }, { runId: 'r2' });
  const cur = await store.getSpeeds('g5.xlarge');
  // Pointer still resolves to the full (wordlist-bearing) version — not clobbered.
  assert.deepEqual(cur.wordlist, { 0: 9 });
  assert.equal(cur.current, fullCur.current);
  // But the mask-only run is still recorded as an immutable version (history preserved).
  const verKeys = Object.keys(d.items).filter((k) => k.startsWith('speedver:g5.xlarge:'));
  assert.equal(verKeys.length, 2);
});

test('putRunStatus writes benchrun:<id>; launched sets active pointer', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  const rec = { state: 'launched', manifestPath: 'm', logPrefix: 'l', types: ['g5.xlarge'], startedAt: 1 };
  assert.deepEqual(await store.putRunStatus('r1', rec), rec);
  assert.deepEqual(JSON.parse(d.items['benchrun:r1'].value.S), rec);
  assert.deepEqual(JSON.parse(d.items['benchrun:active'].value.S), { runId: 'r1' });
  assert.deepEqual(await store.getRunStatus('r1'), rec);
  assert.deepEqual(await store.getActiveRun(), rec);
});

test('getRunStatus returns null on miss; getActiveRun null with no pointer', async () => {
  process.env.catalogTable = 'tbl';
  const store = createStore(() => fakeDynamoMulti());
  assert.equal(await store.getRunStatus('nope'), null);
  assert.equal(await store.getActiveRun(), null);
});

test('terminal state clears active pointer; getActiveRun returns null', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putRunStatus('r1', { state: 'launched' });
  await store.putRunStatus('r1', { state: 'results-in' });
  assert.deepEqual(JSON.parse(d.items['benchrun:active'].value.S), { runId: null });
  assert.equal(await store.getActiveRun(), null);
});

test('getActiveRun returns null when pointer targets a terminal record', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putRunStatus('r1', { state: 'failed' });
  await store.setActiveRun('r1');
  assert.equal(await store.getActiveRun(), null);
  await store.setActiveRun(null);
  assert.equal(await store.getActiveRun(), null);
});

test('terminal write for a non-active run does not clear another run pointer', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putRunStatus('r2', { state: 'launched' });
  await store.putRunStatus('r1', { state: 'failed' });
  assert.deepEqual(JSON.parse(d.items['benchrun:active'].value.S), { runId: 'r2' });
});

// --- spot-score cache (revision) ----------------------------------------------------
test('putSpotScoreCache then getSpotScoreCache round-trips under the keyed pk', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  const key = 'g5.xlarge,g6f.large|1|us-east-1';
  await store.putSpotScoreCache(key, { score: 7, cachedAt: 1000 });
  assert.ok(d.items['spot-scores:' + key], 'stored under the spot-scores: prefix');
  assert.deepEqual(await store.getSpotScoreCache(key), { score: 7, cachedAt: 1000 });
});

test('getSpotScoreCache returns null for an unknown key', async () => {
  process.env.catalogTable = 'tbl';
  const store = createStore(() => fakeDynamoMulti());
  assert.equal(await store.getSpotScoreCache('nope|1|us-east-1'), null);
});

const FLEET_IDS = [{ type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' }];

test('getActiveRun with no reconciler returns the active record unchanged (no fleets)', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  const rec = { runId: 'r1', state: 'launched', fleetIds: FLEET_IDS };
  await store.putRunStatus('r1', rec);
  const got = await store.getActiveRun();
  assert.deepEqual(got, rec);
  assert.equal(got.fleets, undefined);
});

test('getActiveRun marks run stale and returns null when reconcile reports allTerminal', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putRunStatus('r1', { runId: 'r1', state: 'launched', fleetIds: FLEET_IDS });
  const reconcile = async () => ({ allTerminal: true, fleets: [{ fleetId: 'sfr-1', state: 'cancelled' }] });
  assert.equal(await store.getActiveRun(reconcile), null);
  assert.deepEqual(JSON.parse(d.items['benchrun:active'].value.S), { runId: null });
  const stored = JSON.parse(d.items['benchrun:r1'].value.S);
  assert.equal(stored.state, 'stale');
  assert.ok(stored.reason, 'stale record should carry a reason');
});

test('getActiveRun folds fleets on and keeps the run when not all terminal', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putRunStatus('r1', { runId: 'r1', state: 'launched', fleetIds: FLEET_IDS });
  const fleets = [{ type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1', state: 'active', activityStatus: 'fulfilled' }];
  const reconcile = async () => ({ allTerminal: false, fleets });
  const got = await store.getActiveRun(reconcile);
  assert.equal(got.state, 'launched');
  assert.deepEqual(got.fleets, fleets);
  assert.deepEqual(JSON.parse(d.items['benchrun:active'].value.S), { runId: 'r1' });
});

test('getActiveRun fails open when reconcile returns null', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  const rec = { runId: 'r1', state: 'launched', fleetIds: FLEET_IDS };
  await store.putRunStatus('r1', rec);
  const got = await store.getActiveRun(async () => null);
  assert.deepEqual(got, rec);
  assert.equal(got.fleets, undefined);
  assert.deepEqual(JSON.parse(d.items['benchrun:active'].value.S), { runId: 'r1' });
});

test('getActiveRun does not call reconcile when the record has no fleetIds', async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  const rec = { runId: 'r1', state: 'launched' };
  await store.putRunStatus('r1', rec);
  const reconcile = async () => { throw new Error('reconcile should not be called'); };
  assert.deepEqual(await store.getActiveRun(reconcile), rec);
});

test("putRunStatus 'stopped' is terminal: clears active pointer, getActiveRun null", async () => {
  process.env.catalogTable = 'tbl';
  const d = fakeDynamoMulti();
  const store = createStore(() => d);
  await store.putRunStatus('r1', { runId: 'r1', state: 'launched' });
  await store.putRunStatus('r1', { runId: 'r1', state: 'stopped' });
  assert.deepEqual(JSON.parse(d.items['benchrun:active'].value.S), { runId: null });
  assert.equal(await store.getActiveRun(), null);
});
