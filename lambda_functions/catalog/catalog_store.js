'use strict';

// DynamoDB-backed cache: a single item with pk = "catalog". The aws-sdk is
// required lazily so unit tests that inject a fake store/client never load it.

const PK = 'catalog';

const SPEEDS_PREFIX = 'speeds:';
const MISS_PREFIX = 'benchmark-miss:';
const RUN_PREFIX = 'benchrun:';
const ACTIVE_PK = 'benchrun:active';
const TERMINAL_STATES = new Set(['results-in', 'failed', 'stale']);

async function getValue(getClient, pk) {
  const res = await getClient().getItem({
    TableName: process.env.catalogTable,
    Key: { pk: { S: pk } },
  }).promise();
  if (!res.Item || !res.Item.value) return null;
  return JSON.parse(res.Item.value.S);
}

async function putValue(getClient, pk, obj) {
  await getClient().putItem({
    TableName: process.env.catalogTable,
    Item: { pk: { S: pk }, value: { S: JSON.stringify(obj) } },
  }).promise();
}

function createStore(getClient) {
  return {
    async getCatalog() {
      const res = await getClient().getItem({
        TableName: process.env.catalogTable,
        Key: { pk: { S: PK } },
      }).promise();
      if (!res.Item || !res.Item.value) return null;
      return JSON.parse(res.Item.value.S);
    },

    // Returns the stored value, including the lastRefreshed stamp.
    async putCatalog(catalog) {
      const value = Object.assign({}, catalog, { lastRefreshed: Math.floor(Date.now() / 1000) });
      await getClient().putItem({
        TableName: process.env.catalogTable,
        Item: { pk: { S: PK }, value: { S: JSON.stringify(value) } },
      }).promise();
      return value;
    },

    // Per-instance benchmark speeds: pk = "speeds:<instanceType>".
    async getSpeeds(instanceType) {
      return getValue(getClient, SPEEDS_PREFIX + instanceType);
    },

    async putSpeeds(instanceType, speeds) {
      await putValue(getClient, SPEEDS_PREFIX + instanceType, speeds);
      return speeds;
    },

    // Returns { [instanceType]: speedsObj } for every "speeds:" item.
    async listSpeeds() {
      const out = {};
      let startKey;
      do {
        const params = {
          TableName: process.env.catalogTable,
          FilterExpression: 'begins_with(pk, :p)',
          ExpressionAttributeValues: { ':p': { S: SPEEDS_PREFIX } },
        };
        if (startKey) params.ExclusiveStartKey = startKey;
        const res = await getClient().scan(params).promise();
        for (const item of res.Items || []) {
          out[item.pk.S.slice(SPEEDS_PREFIX.length)] = JSON.parse(item.value.S);
        }
        startKey = res.LastEvaluatedKey;
      } while (startKey);
      return out;
    },

    // Campaign hash-modes missing from the curated benchmark list: per-mode items
    // { pk: "benchmark-miss:<mode>", count: N, lastSeen: N } (atomic-ADD shape).
    // Returns [{ mode, count, lastSeen }] (unsorted).
    async getMisses() {
      const out = [];
      let startKey;
      do {
        const params = {
          TableName: process.env.catalogTable,
          FilterExpression: 'begins_with(pk, :p)',
          ExpressionAttributeValues: { ':p': { S: MISS_PREFIX } },
        };
        if (startKey) params.ExclusiveStartKey = startKey;
        const res = await getClient().scan(params).promise();
        for (const item of res.Items || []) {
          out.push({
            mode: Number(item.pk.S.slice(MISS_PREFIX.length)),
            count: Number(item.count && item.count.N) || 0,
            lastSeen: Number(item.lastSeen && item.lastSeen.N) || 0,
          });
        }
        startKey = res.LastEvaluatedKey;
      } while (startKey);
      return out;
    },

    // Benchmark run status: pk = "benchrun:<runId>", plus a single
    // "benchrun:active" pointer item holding { runId } (runId null = none).
    // state 'launched' is active; 'results-in' | 'failed' | 'stale' are terminal.
    async putRunStatus(runId, record) {
      await putValue(getClient, RUN_PREFIX + runId, record);
      if (record && record.state === 'launched') {
        await putValue(getClient, ACTIVE_PK, { runId });
      } else if (record && TERMINAL_STATES.has(record.state)) {
        const ptr = await getValue(getClient, ACTIVE_PK);
        if (ptr && ptr.runId === runId) await putValue(getClient, ACTIVE_PK, { runId: null });
      }
      return record;
    },

    async getRunStatus(runId) {
      return getValue(getClient, RUN_PREFIX + runId);
    },

    // Explicitly set (or clear with null) the active-run pointer.
    async setActiveRun(runId) {
      await putValue(getClient, ACTIVE_PK, { runId: runId || null });
    },

    async getActiveRun() {
      const ptr = await getValue(getClient, ACTIVE_PK);
      if (!ptr || !ptr.runId) return null;
      const record = await getValue(getClient, RUN_PREFIX + ptr.runId);
      if (!record || TERMINAL_STATES.has(record.state)) return null;
      return record;
    },
  };
}

let db;
function defaultClient() {
  if (!db) {
    const aws = require('aws-sdk');
    db = new aws.DynamoDB({ apiVersion: '2012-08-10' });
  }
  return db;
}

const defaultStore = createStore(defaultClient);

module.exports = {
  getCatalog: defaultStore.getCatalog,
  putCatalog: defaultStore.putCatalog,
  getSpeeds: defaultStore.getSpeeds,
  putSpeeds: defaultStore.putSpeeds,
  listSpeeds: defaultStore.listSpeeds,
  getMisses: defaultStore.getMisses,
  putRunStatus: defaultStore.putRunStatus,
  getRunStatus: defaultStore.getRunStatus,
  setActiveRun: defaultStore.setActiveRun,
  getActiveRun: defaultStore.getActiveRun,
  createStore,
};
