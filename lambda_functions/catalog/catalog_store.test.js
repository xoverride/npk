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
