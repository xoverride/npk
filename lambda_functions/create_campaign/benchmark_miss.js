'use strict';

// Usage learning: count campaign hashTypes that are not on the curated benchmark
// mode list. One DynamoDB item per mode (pk = benchmark-miss:<mode>) with top-level
// number attrs `count` and `lastSeen`; the benchmark_launcher misses reader scans
// the `benchmark-miss:` prefix. Every failure here is swallowed (fail-open).

// benchmark_config.js is staged next to this file at deploy time (canonical copy:
// lambda_functions/benchmark_launcher/benchmark_config.js). The fallback keeps a
// single source of truth for local runs/tests.
// Loaded lazily and non-throwing: if neither copy is present (staging regression)
// this returns null and the miss counter silently does nothing.
function loadConfig() {
  for (const p of ['./benchmark_config', '../benchmark_launcher/benchmark_config']) {
    try {
      return require(p);
    } catch (_err) { /* try next */ }
  }
  console.log('benchmark_config unavailable; miss counting disabled');
  return null;
}

const DEFAULT_TIMEOUT_MS = 1500;

const MISS_PREFIX = 'benchmark-miss:';

function shouldCountMiss(mode, modeList) {
  return Number.isInteger(mode) && !(modeList || []).includes(mode);
}

function recordMiss(ddb, table, mode, nowSeconds) {
  return ddb.updateItem({
    TableName: table,
    Key: { pk: { S: MISS_PREFIX + mode } },
    UpdateExpression: 'ADD #c :one SET lastSeen = :now',
    ExpressionAttributeNames: { '#c': 'count' },
    ExpressionAttributeValues: { ':one': { N: '1' }, ':now': { N: String(nowSeconds) } },
  }).promise();
}

// Never throws or rejects.
async function recordMissSafe(ddb, table, mode, nowSeconds) {
  try {
    await recordMiss(ddb, table, mode, nowSeconds);
  } catch (e) {
    console.log('benchmark miss-count failed', e);
  }
}

// Current mask mode list from the Settings table; default on any problem.
// Returns null when the config module is unavailable.
async function readModeList(ddb, settingsTable, cfg = loadConfig()) {
  if (!cfg) return null;
  const { DEFAULT_BENCHMARK_MODES, parseModeList } = cfg;
  try {
    if (!settingsTable) return DEFAULT_BENCHMARK_MODES;
    const res = await ddb.getItem({
      TableName: settingsTable,
      Key: { userid: { S: 'admin' }, keyid: { S: 'setting:benchmarkHashModes' } },
    }).promise();
    const v = res && res.Item && res.Item.value;
    let raw = null;
    if (v) {
      if (v.S !== undefined) raw = v.S;
      else if (v.N !== undefined) raw = v.N;
      else if (Array.isArray(v.L)) raw = v.L.map((e) => (e.S !== undefined ? e.S : e.N)).filter((s) => s !== undefined).join(',');
    }
    return parseModeList(raw) || DEFAULT_BENCHMARK_MODES;
  } catch (e) {
    console.log('benchmark mode list read failed, using default', e);
    return DEFAULT_BENCHMARK_MODES;
  }
}

async function countMiss(ddb, env, hashType, cfg) {
  const mode = Number(hashType);
  if (!Number.isInteger(mode)) return;
  const modeList = await readModeList(ddb, env.settingsTable, cfg);
  if (modeList && shouldCountMiss(mode, modeList)) {
    await recordMissSafe(ddb, env.catalogTable, mode, Math.floor(Date.now() / 1000));
  }
}

// Full fail-open, latency-bounded step used by create_campaign. Never throws and
// never takes longer than opts.timeoutMs (default 1500ms); a timeout just skips the miss.
async function countMissIfUnlisted(ddb, env, hashType, opts = {}) {
  const timeoutMs = opts.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : opts.timeoutMs;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.log('benchmark miss-count timed out; skipping');
      resolve();
    }, timeoutMs);
  });
  try {
    const cfg = opts.loadConfig ? opts.loadConfig() : loadConfig();
    await Promise.race([countMiss(ddb, env || {}, hashType, cfg).catch((e) => {
      console.log('benchmark miss-count failed', e);
    }), timeout]);
  } catch (e) {
    console.log('benchmark miss-count failed', e);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { shouldCountMiss, recordMiss, recordMissSafe, readModeList, countMissIfUnlisted, loadConfig };
