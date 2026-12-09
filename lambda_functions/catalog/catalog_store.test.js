'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('./catalog_store');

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
