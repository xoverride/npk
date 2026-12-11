'use strict';

// DynamoDB-backed cache: a single item with pk = "catalog". The aws-sdk is
// required lazily so unit tests that inject a fake store/client never load it.

const PK = 'catalog';

const SPEEDS_PREFIX = 'speeds:';
const SPEEDVER_PREFIX = 'speedver:';
const MISS_PREFIX = 'benchmark-miss:';
const RUN_PREFIX = 'benchrun:';
const ACTIVE_PK = 'benchrun:active';
const SPOT_SCORE_PREFIX = 'spot-scores:';
const TERMINAL_STATES = new Set(['results-in', 'failed', 'stale', 'stopped']);

const hasData = (m) => m && typeof m === 'object' && Object.keys(m).length > 0;

// Pure completeness rule for the never-regress pointer. A candidate may become the
// current version only if it has mask data AND does not drop wordlist data the current
// version already has. First-ever (no current) accepts any candidate that has mask data.
function isAtLeastAsComplete(candidate, current) {
  if (!hasData(candidate && candidate.mask)) return false; // no mask -> never current
  if (!current) return true;                                // first real benchmark
  if (hasData(current.wordlist) && !hasData(candidate.wordlist)) return false; // would regress
  return true;
}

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
  const api = {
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

    // Spot placement score cache: pk = "spot-scores:<key>" where key encodes the
    // scored configuration (sorted types | capacity | region). Value is a small
    // { score, cachedAt } object. TTL freshness is enforced by the caller, not here.
    async getSpotScoreCache(key) {
      return getValue(getClient, SPOT_SCORE_PREFIX + key);
    },

    async putSpotScoreCache(key, value) {
      await putValue(getClient, SPOT_SCORE_PREFIX + key, value);
      return value;
    },

    // Immutable, dated benchmark versions + a never-regress current pointer.
    // Writes an immutable speedver:<type>:<versionId> snapshot (never overwritten),
    // then advances speeds:<type> ONLY if the candidate is at least as complete as the
    // current version (see isAtLeastAsComplete). speeds:<type> resolves inline — it
    // holds the current version's full speeds PLUS { versionId, current, updatedAt } so
    // getSpeeds/listSpeeds/mergeSpeeds keep reading it as a plain speeds object.
    // provenance is folded onto the version item (e.g. { runId, region }).
    async putSpeedsVersion(instanceType, speeds, provenance = {}) {
      const nowSec = Math.floor(Date.now() / 1000); // one clock read: versionId + updatedAt agree
      const versionId = `${nowSec}-${require('crypto').randomBytes(3).toString('hex')}`;
      const version = Object.assign({}, speeds, provenance, { versionId });
      await putValue(getClient, `${SPEEDVER_PREFIX}${instanceType}:${versionId}`, version);

      const current = await getValue(getClient, SPEEDS_PREFIX + instanceType);
      if (isAtLeastAsComplete(speeds, current)) {
        const pointer = Object.assign({}, speeds, { versionId, current: versionId, updatedAt: nowSec });
        await putValue(getClient, SPEEDS_PREFIX + instanceType, pointer);
        return pointer;
      }
      return current; // pointer unchanged — did not regress completeness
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

    // Optional reconcile(fleetIds) -> { allTerminal, fleets } | null lets a caller check
    // live spot-fleet state. If every tracked fleet is terminal, the run is marked 'stale'
    // (clearing the active pointer via putRunStatus' terminal branch) and null is returned,
    // so a run whose fleets died without a self-report no longer blocks future launches.
    // Otherwise the run is returned with the per-fleet `fleets` detail folded on. Best-effort:
    // a null result (reconcile's own fail-open) or a run with no fleetIds leaves today's
    // behavior intact (TTL backstop still applies upstream).
    async getActiveRun(reconcile) {
      const ptr = await getValue(getClient, ACTIVE_PK);
      if (!ptr || !ptr.runId) return null;
      const record = await getValue(getClient, RUN_PREFIX + ptr.runId);
      if (!record || TERMINAL_STATES.has(record.state)) return null;
      if (typeof reconcile === 'function' && Array.isArray(record.fleetIds) && record.fleetIds.length) {
        const result = await reconcile(record.fleetIds);
        if (result && result.allTerminal === true) {
          await api.putRunStatus(record.runId, Object.assign({}, record, {
            state: 'stale',
            reason: 'all spot fleets terminal (cancelled/terminated) without self-report',
            endedAt: Math.floor(Date.now() / 1000),
          }));
          return null;
        }
        if (result && result.fleets) return Object.assign({}, record, { fleets: result.fleets });
      }
      return record;
    },
  };
  return api;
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
  putSpeedsVersion: defaultStore.putSpeedsVersion,
  listSpeeds: defaultStore.listSpeeds,
  getMisses: defaultStore.getMisses,
  putRunStatus: defaultStore.putRunStatus,
  getRunStatus: defaultStore.getRunStatus,
  setActiveRun: defaultStore.setActiveRun,
  getActiveRun: defaultStore.getActiveRun,
  createStore,
  isAtLeastAsComplete,
};
