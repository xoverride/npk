'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { handler: rawHandler, sanityCheck } = require('./main');
// fleet_reconciler is staged beside the parser's main.js at build; in tests, inject it from
// its real source so the parser never loads the (absent-from-source) staged copy.
const { TERMINAL_FLEET_STATES } = require('../catalog/fleet_reconciler');

// Inject the fleet deps on every call (a no-op reconciler by default — the fakeStore's
// getActiveRun ignores it and returns the active run with any `fleets` already set).
function handler(event, deps = {}) {
  return rawHandler(event, {
    fleetReconciler: () => null,
    terminalFleetStates: TERMINAL_FLEET_STATES,
    ...deps,
  });
}

const FIX = path.join(__dirname, '../../tools/benchmarking');
const maskText = fs.readFileSync(path.join(FIX, 'g5-benchmarks-7.0.0.txt'), 'utf8');
const wordText = fs.readFileSync(path.join(FIX, 'w-g5-benchmarks-7.0.0.txt'), 'utf8');

const catalog = {
  families: { 'NVIDIA A10G': { gpu: 'A10G', instances: { 'g5.xlarge': { gpuCount: 1 } } } },
};

function event(key = 'benchmarks/g5.xlarge/benchmark-results.txt') {
  return { Records: [{ s3: { bucket: { name: 'ud' }, object: { key } } }] };
}

function fakeS3(files) {
  return {
    getObject: ({ Key }) => ({
      promise: async () => {
        if (!(Key in files)) { const e = new Error('nope'); e.code = 'NoSuchKey'; throw e; }
        return { Body: Buffer.from(files[Key]) };
      },
    }),
  };
}

function fakeStore({ active = { runId: 'r1', types: ['g5.xlarge'] } } = {}) {
  const s = { speeds: [], statuses: [], provenance: [] };
  s.getCatalog = async () => catalog;
  s.putSpeeds = async (t, v) => { s.speeds.push([t, v]); };
  // The parser writes via putSpeedsVersion; capture speeds + provenance.
  s.putSpeedsVersion = async (t, v, prov) => { s.speeds.push([t, v]); s.provenance.push([t, prov]); };
  s.getSpeeds = async (t) => (s.speeds.find((x) => x[0] === t) || [])[1] || null;
  s.getActiveRun = async () => active;
  s.putRunStatus = async (id, rec) => { s.statuses.push([id, rec]); };
  return s;
}

const FILES = {
  'benchmarks/g5.xlarge/benchmark-results.txt': maskText,
  'benchmarks/g5.xlarge/wordlist-benchmark-results.txt': wordText,
};

test('good g5 result writes per-GPU mask+wordlist speeds and version', async () => {
  const store = fakeStore();
  await handler(event(), { s3: fakeS3(FILES), store, staticReference: () => null, now: () => 1234 });
  assert.equal(store.speeds.length, 1);
  const [type, v] = store.speeds[0];
  assert.equal(type, 'g5.xlarge');
  assert.ok(Math.abs(v.mask['0'] - 62709000000) / 62709000000 < 0.01);
  assert.ok(Object.keys(v.wordlist).length > 0);
  assert.equal(v.benchmarkedAt, 1234);
  assert.match(v.hashcatVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(store.statuses.at(-1)[1].state, 'results-in');
});

test('result parse writes a versioned speeds record with run provenance', async () => {
  const store = fakeStore();
  await handler(event(), { s3: fakeS3(FILES), store, staticReference: () => null, now: () => 1234 });
  assert.equal(store.provenance.length, 1);
  const [type, prov] = store.provenance[0];
  assert.equal(type, 'g5.xlarge');
  assert.equal(prov.runId, 'r1'); // from the active run record
});

test('zero/garbage result with all fleets terminal writes nothing and marks run failed', async () => {
  // Post fleet-health gate: garbage is only a terminal failure once the fleet is done.
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'], fleets: [{ state: 'cancelled' }] } });
  const s3 = fakeS3({
    'benchmarks/g5.xlarge/benchmark-results.txt': 'garbage',
    'benchmarks/g5.xlarge/wordlist-benchmark-results.txt': 'garbage',
  });
  await handler(event(), { s3, store, staticReference: () => null });
  assert.equal(store.speeds.length, 0);
  assert.equal(store.statuses.at(-1)[0], 'r1');
  assert.equal(store.statuses.at(-1)[1].state, 'failed');
});

test('value 100x the static reference is dropped, sane siblings still write', async () => {
  const store = fakeStore();
  const ref = { mask: { '0': 62709000000 / 100 }, wordlist: {} };
  await handler(event(), { s3: fakeS3(FILES), store, staticReference: () => ref });
  const v = store.speeds[0][1];
  assert.equal(v.mask['0'], undefined); // 100x off -> dropped
  assert.ok(Object.keys(v.wordlist).length > 0); // siblings survive
});

test('sanityCheck unit behaviour', () => {
  const out = sanityCheck({ a: 0, b: -1, c: NaN, d: Infinity, e: 5, f: 1000, g: 50, h: 'x' }, { e: 4, f: 10, g: 40 });
  assert.deepEqual(out, { e: 5, g: 50 });
  assert.deepEqual(sanityCheck({ a: 3, b: 0 }, null), { a: 3 });
});

test('one missing file is tolerated; unrelated keys and errors never throw', async () => {
  const store = fakeStore();
  await handler(event(), {
    s3: fakeS3({ 'benchmarks/g5.xlarge/benchmark-results.txt': maskText }),
    store,
    staticReference: () => null,
  });
  assert.equal(store.speeds.length, 1);
  assert.deepEqual(store.speeds[0][1].wordlist, {});
  const store2 = fakeStore();
  await handler(event('benchmarks/g5.xlarge/potfiles/x.pot'), { s3: fakeS3(FILES), store: store2 });
  assert.equal(store2.speeds.length, 0);
  const store3 = fakeStore();
  await handler(event(), { s3: { getObject: () => { throw new Error('boom'); } }, store: store3 });
  assert.equal(store3.speeds.length, 0);
  assert.equal(store3.statuses.length, 1);
  assert.equal(store3.statuses[0][0], 'r1');
  assert.equal(store3.statuses[0][1].state, 'failed');
  await handler({}, {});
});

test('missing file that reads as AccessDenied (no ListBucket) is tolerated like NoSuchKey', async () => {
  // Without s3:ListBucket, a getObject on an absent key returns AccessDenied, not
  // NoSuchKey. fetchText must treat it as absent so a mask-only run still writes speeds.
  const s3AccessDenied = {
    getObject: ({ Key }) => ({
      promise: async () => {
        if (Key === 'benchmarks/g5.xlarge/benchmark-results.txt') return { Body: Buffer.from(maskText) };
        const e = new Error('Access Denied'); e.code = 'AccessDenied'; throw e;
      },
    }),
  };
  const store = fakeStore();
  await handler(event(), { s3: s3AccessDenied, store, staticReference: () => null });
  assert.equal(store.speeds.length, 1);
  assert.deepEqual(store.speeds[0][1].wordlist, {});
});

test('missing active run: speeds still written, status update skipped, no throw', async () => {
  const store = fakeStore({ active: null });
  await handler(event(), { s3: fakeS3(FILES), store, staticReference: () => null });
  assert.equal(store.speeds.length, 1);
  assert.equal(store.statuses.length, 0);
});

test('failure isolation: a garbage result for one type leaves other types speeds intact', async () => {
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge', 'g5.2xlarge'], fleets: [{ state: 'cancelled' }] } });
  const prior = { mask: { '0': 1e10 }, wordlist: {}, benchmarkedAt: 1, hashcatVersion: '7.0.0' };
  store.speeds.push(['g5.12xlarge', prior]);
  const s3 = fakeS3({ 'benchmarks/g5.xlarge/benchmark-results.txt': 'garbage' });
  await handler(event(), { s3, store, staticReference: () => null });
  assert.equal(store.speeds.length, 1);
  assert.deepEqual(store.speeds[0], ['g5.12xlarge', prior]);
  assert.equal(store.statuses.at(-1)[1].state, 'failed');
});

test('status marker is recognized, folds onto run record, does not touch speeds', async () => {
  const store = fakeStore();
  const marker = JSON.stringify({
    instanceType: 'g5.xlarge', instanceId: 'i-abc', initiatedShutdown: true,
    outcome: 'needs-investigation', reason: 'mask-only', finishedAt: 42,
  });
  const s3 = fakeS3({ 'benchmarks/g5.xlarge/run-status.json': marker });
  await handler(event('benchmarks/g5.xlarge/run-status.json'), { s3, store, staticReference: () => null });
  // No speeds written on the marker branch.
  assert.equal(store.speeds.length, 0);
  // The run record is augmented with the marker fields, state preserved (not set by marker).
  const rec = store.statuses.at(-1)[1];
  assert.equal(rec.initiatedShutdown, true);
  assert.equal(rec.outcome, 'needs-investigation');
  assert.equal(rec.reason, 'mask-only');
  assert.equal(rec.finishedAt, 42);
});

test('status marker preserves a pre-existing run state (results-in survives the fold)', async () => {
  // If the result parse already advanced the run to results-in, a later marker fold must
  // keep that state, not clobber it to undefined.
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'], state: 'results-in' } });
  const marker = JSON.stringify({ instanceType: 'g5.xlarge', initiatedShutdown: true, outcome: 'ok', reason: 'done', finishedAt: 7 });
  const s3 = fakeS3({ 'benchmarks/g5.xlarge/run-status.json': marker });
  await handler(event('benchmarks/g5.xlarge/run-status.json'), { s3, store, staticReference: () => null });
  const rec = store.statuses.at(-1)[1];
  assert.equal(rec.state, 'results-in'); // preserved
  assert.equal(rec.outcome, 'ok');       // and marker fields folded on
});

test('status marker with no active run is a no-op (no status write, no throw)', async () => {
  const store = fakeStore({ active: null });
  const marker = JSON.stringify({ instanceType: 'g5.xlarge', initiatedShutdown: false, outcome: 'needs-investigation', reason: 'x', finishedAt: 1 });
  const s3 = fakeS3({ 'benchmarks/g5.xlarge/run-status.json': marker });
  await handler(event('benchmarks/g5.xlarge/run-status.json'), { s3, store, staticReference: () => null });
  assert.equal(store.speeds.length, 0);
  assert.equal(store.statuses.length, 0);
});

test('URL-encoded key is decoded to the instanceType', async () => {
  const store = fakeStore();
  await handler(event('benchmarks/g5%2Exlarge/benchmark-results.txt'), {
    s3: fakeS3(FILES),
    store,
    staticReference: () => null,
  });
  assert.equal(store.speeds[0][0], 'g5.xlarge');
});

// --- Layer 2: fleet-health gate on failed-on-empty ------------------------------------
// An empty parse (no sane speeds) must NOT mark the run failed while any fleet is still
// active (the instance may still be benchmarking, or the fleet is capacity-starved and
// retrying). Only once ALL fleets are terminal is empty → failed. getActiveRun(reconcile)
// folds `fleets` onto the run record (or returns null when it already marked the run stale);
// the fakeStore returns `active` directly, so tests set active.fleets to drive the gate.

const EMPTY_S3 = () => fakeS3({
  'benchmarks/g5.xlarge/benchmark-results.txt': 'garbage',
  'benchmarks/g5.xlarge/wordlist-benchmark-results.txt': 'garbage',
});

function lastState(store) {
  return store.statuses.length ? store.statuses.at(-1)[1].state : null;
}

test('empty parse + healthy (active) fleet → no failed, no speeds, no throw', async () => {
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'], fleets: [{ state: 'active', activityStatus: 'error' }] } });
  await handler(event(), { s3: EMPTY_S3(), store, staticReference: () => null });
  assert.equal(store.speeds.length, 0);
  assert.notEqual(lastState(store), 'failed'); // healthy fleet → still running → no-op
});

test('empty parse + all fleets terminal → failed with no-sane-speeds error', async () => {
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'], fleets: [{ state: 'cancelled_terminating' }] } });
  await handler(event(), { s3: EMPTY_S3(), store, staticReference: () => null });
  assert.equal(store.speeds.length, 0);
  assert.equal(lastState(store), 'failed');
  assert.match(store.statuses.at(-1)[1].error, /no sane speeds/);
});

test('empty parse + getActiveRun returns null (already stale) → no-op', async () => {
  const store = fakeStore({ active: null });
  await handler(event(), { s3: EMPTY_S3(), store, staticReference: () => null });
  assert.equal(store.speeds.length, 0);
  assert.equal(store.statuses.length, 0); // stale path owns it; parser writes nothing
});

test('empty parse + run.fleets absent (reconcile failed open) → no-op, never failed', async () => {
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'] } }); // no fleets key
  await handler(event(), { s3: EMPTY_S3(), store, staticReference: () => null });
  assert.equal(store.speeds.length, 0);
  assert.notEqual(lastState(store), 'failed'); // uncertain fleet state → never fail
});

test('empty parse + run.fleets empty array → no-op (not treated as allTerminal)', async () => {
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'], fleets: [] } });
  await handler(event(), { s3: EMPTY_S3(), store, staticReference: () => null });
  assert.equal(store.speeds.length, 0);
  assert.notEqual(lastState(store), 'failed');
});

test('empty parse + one terminal one active fleet → no-op (not all terminal)', async () => {
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'], fleets: [{ state: 'cancelled' }, { state: 'active' }] } });
  await handler(event(), { s3: EMPTY_S3(), store, staticReference: () => null });
  assert.notEqual(lastState(store), 'failed');
});

test('non-empty parse still writes speeds regardless of fleet state (regression)', async () => {
  const store = fakeStore({ active: { runId: 'r1', types: ['g5.xlarge'], fleets: [{ state: 'cancelled_terminating' }] } });
  await handler(event(), { s3: fakeS3(FILES), store, staticReference: () => null });
  assert.equal(store.speeds.length, 1); // real speeds write even though fleet is winding down
});
