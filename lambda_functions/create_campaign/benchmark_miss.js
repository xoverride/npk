'use strict';

// Usage learning: count campaign hashTypes that are not on the curated benchmark
// mode list. One DynamoDB item per mode (pk = benchmark-miss:<mode>) with top-level
// number attrs `count` and `lastSeen`; the benchmark_launcher misses reader scans
// the `benchmark-miss:` prefix. Every failure here is swallowed (fail-open).

// benchmark_config.js is staged next to this file at deploy time (canonical copy:
// lambda_functions/benchmark_launcher/benchmark_config.js). The fallback keeps a
// single source of truth for local runs/tests.
let benchmarkConfig;
try {
  benchmarkConfig = require('./benchmark_config');
} catch (_err) {
  benchmarkConfig = require('../benchmark_launcher/benchmark_config');
}
const { DEFAULT_BENCHMARK_MODES, parseModeList } = benchmarkConfig;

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
async function readModeList(ddb, settingsTable) {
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
      else if (Array.isArray(v.L)) raw = v.L.map((e) => e.S).filter((s) => s !== undefined).join(',');
    }
    return parseModeList(raw) || DEFAULT_BENCHMARK_MODES;
  } catch (e) {
    console.log('benchmark mode list read failed, using default', e);
    return DEFAULT_BENCHMARK_MODES;
  }
}

// Full fail-open step used by create_campaign.
async function countMissIfUnlisted(ddb, env, hashType) {
  try {
    const mode = Number(hashType);
    if (!Number.isInteger(mode)) return;
    const modeList = await readModeList(ddb, env.settingsTable);
    if (shouldCountMiss(mode, modeList)) {
      await recordMissSafe(ddb, env.catalogTable, mode, Math.floor(Date.now() / 1000));
    }
  } catch (e) {
    console.log('benchmark miss-count failed', e);
  }
}

module.exports = { shouldCountMiss, recordMiss, recordMissSafe, readModeList, countMissIfUnlisted };
