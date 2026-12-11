'use strict';

// S3-triggered: benchmarks/<instanceType>/{benchmark-results,wordlist-benchmark-results}.txt
// -> parse -> sanity-check -> putSpeeds(instanceType) -> advance run status.
// Speeds from parseBenchmark are already per-GPU; never divide by gpuCount here.

const { parseBenchmark } = require('./parser');

const MASK_FILE = 'benchmark-results.txt';
const WORDLIST_FILE = 'wordlist-benchmark-results.txt';
const MAX_RATIO = 10; // ~1 order of magnitude either side of the static reference

// ./fleet_reconciler is staged beside this file at build (cp from catalog/); require it
// lazily so tests that import ./main (and inject store + fleetReconciler) don't need the
// staged copy present from source — mirrors defaultStore()/defaultS3().
function defaultFleetReconciler(ec2Factory) {
  const factory = ec2Factory || ((region) => new (require('aws-sdk').EC2)({ region }));
  return require('./fleet_reconciler').makeFleetReconciler(factory);
}

// Is a run winding down with no usable output? True only when it has fleets AND every one
// is in a terminal state. A run with no fleets detail (reconcile failed open) or any
// still-active fleet is NOT winding down → the parser treats empty speeds as "still
// running" (no-op). `terminalStates` defaults to the shared set from ./fleet_reconciler.
function allFleetsTerminal(run, terminalStates) {
  const terminal = terminalStates || require('./fleet_reconciler').TERMINAL_FLEET_STATES;
  return !!(run && Array.isArray(run.fleets) && run.fleets.length &&
    run.fleets.every((f) => f && terminal.has(f.state)));
}

function defaultS3() {
  const aws = require('aws-sdk');
  return new aws.S3();
}

function defaultStore() {
  return require('./catalog_store');
}

// No static tables ship inside the lambda by default; callers/tests inject one.
// Signature: (familyKey, family) -> { mask: {hashmode: hps}, wordlist: {...} } | null
function defaultStaticReference() {
  return null;
}

function sanityCheck(speedMap, reference) {
  const out = {};
  for (const [mode, v] of Object.entries(speedMap || {})) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    const ref = reference && reference[mode];
    if (typeof ref === 'number' && Number.isFinite(ref) && ref > 0) {
      if (v > ref * MAX_RATIO || v < ref / MAX_RATIO) continue;
    }
    out[mode] = v;
  }
  return out;
}

async function fetchText(s3, Bucket, Key) {
  try {
    const res = await s3.getObject({ Bucket, Key }).promise();
    return res.Body.toString('utf8');
  } catch (e) {
    // A missing key reads as NoSuchKey/NotFound WITH s3:ListBucket, but as AccessDenied
    // WITHOUT it (S3 hides existence). Treat all three as "absent" so a not-yet-written
    // wordlist file (mask-only run) doesn't fail the whole parse.
    if (e && (e.code === 'NoSuchKey' || e.code === 'NotFound' || e.code === 'AccessDenied')) return null;
    throw e;
  }
}

// Returns { bucket, instanceType } for a result-file key, { bucket, instanceType,
// statusMarker:true } for a run-status.json key, else null.
function parseRecord(record) {
  const bucket = record && record.s3 && record.s3.bucket && record.s3.bucket.name;
  const rawKey = record && record.s3 && record.s3.object && record.s3.object.key;
  if (!bucket || !rawKey) return null;
  const key = decodeURIComponent(String(rawKey).replace(/\+/g, ' '));
  const m = /^benchmarks\/([^/]+)\/(benchmark-results\.txt|wordlist-benchmark-results\.txt)$/.exec(key);
  if (m) return { bucket, instanceType: m[1] };
  const sm = /^benchmarks\/([^/]+)\/run-status\.json$/.exec(key);
  if (sm) return { bucket, instanceType: sm[1], statusMarker: true };
  return null;
}

async function advance(store, run, state, extra) {
  if (!run || !run.runId) {
    console.log('benchmark_parser: no active run; status not advanced');
    return;
  }
  try {
    await store.putRunStatus(run.runId, Object.assign({}, run, { state }, extra));
  } catch (e) {
    console.error('benchmark_parser: putRunStatus failed', e && e.message);
  }
}

async function processRecord(record, deps) {
  const parsed = parseRecord(record);
  if (!parsed) return;
  const { bucket, instanceType } = parsed;
  const s3 = deps.s3 || defaultS3();
  const store = deps.store || defaultStore();
  const parse = deps.parseBenchmark || parseBenchmark;
  const staticReference = deps.staticReference || defaultStaticReference;
  const now = deps.now || (() => Math.floor(Date.now() / 1000));
  // Reconciler lets getActiveRun check live spot-fleet state: null when all fleets are
  // terminal (it marks the run stale), else the run with per-fleet `fleets` folded on.
  // Default is built from ./fleet_reconciler (staged beside this file at build); tests
  // inject `fleetReconciler` so they never load the staged-at-build copy — mirrors how
  // every test injects `store` so defaultStore()'s require never fires.
  const fleetReconciler = deps.fleetReconciler || defaultFleetReconciler(deps.ec2Factory);

  let run = null;
  try {
    run = await store.getActiveRun(fleetReconciler);
  } catch (e) {
    console.error('benchmark_parser: getActiveRun failed', e && e.message);
  }

  // Status-marker branch: the instance self-reported its terminal outcome. Fold the
  // marker fields onto the run record, preserving whatever state the result parse set.
  // Never touch speeds here, and the result-file regex cannot reach this branch.
  if (parsed.statusMarker) {
    if (!run || !run.runId) {
      console.log('benchmark_parser: run-status marker with no active run; ignored');
      return;
    }
    const text = await fetchText(s3, bucket, `benchmarks/${instanceType}/run-status.json`);
    if (text == null) return;
    let marker;
    try { marker = JSON.parse(text); } catch (e) {
      console.error('benchmark_parser: run-status.json parse failed', e && e.message);
      return;
    }
    const { initiatedShutdown, outcome, reason, finishedAt } = marker || {};
    await advance(store, run, run.state, { initiatedShutdown, outcome, reason, finishedAt });
    return;
  }

  try {
    const prefix = `benchmarks/${instanceType}/`;
    const [maskText, wordText] = await Promise.all([
      fetchText(s3, bucket, prefix + MASK_FILE),
      fetchText(s3, bucket, prefix + WORDLIST_FILE),
    ]);
    const result = parse(maskText || '', wordText || '');

    const catalog = await store.getCatalog();
    let ref = null;
    for (const [key, fam] of Object.entries((catalog && catalog.families) || {})) {
      if (fam && fam.instances && fam.instances[instanceType]) {
        ref = staticReference(key, fam);
        break;
      }
    }
    const mask = sanityCheck(result.mask, ref && ref.mask);
    const wordlist = sanityCheck(result.wordlist, ref && ref.wordlist);

    if (Object.keys(mask).length === 0 && Object.keys(wordlist).length === 0) {
      // Fleet-health gate: an empty parse is the EXPECTED state of a partial file mid-run
      // (a mode header written, its Speed line not yet). Only conclude 'failed' once the run
      // is genuinely done — every fleet terminal. While any fleet is still active (even a
      // capacity-starved one retrying), or the fleet state is unknown (reconcile failed open
      // → no `fleets` on the record), or getActiveRun already marked it stale (run === null),
      // this is a quiet no-op; the next per-minute upload re-parses.
      if (allFleetsTerminal(run, deps.terminalFleetStates)) {
        console.error(`benchmark_parser: no sane speeds for ${instanceType}; fleets terminal, marking failed`);
        await advance(store, run, 'failed', { error: `no sane speeds for ${instanceType}` });
      } else {
        console.log(`benchmark_parser: no sane speeds yet for ${instanceType}; fleet still active (or state unknown), no-op`);
      }
      return;
    }

    // Immutable, dated version + never-regress current pointer: a mask-only run is
    // recorded but cannot clobber a prior full record's wordlist data. Provenance ties
    // the version back to the run that produced it. (instanceId is not in the S3 event;
    // the run-status marker carries it separately.)
    await store.putSpeedsVersion(instanceType, {
      mask,
      wordlist,
      benchmarkedAt: now(),
      hashcatVersion: result.hashcatVersion || null,
    }, { runId: run && run.runId });
    console.log(`benchmark_parser: wrote speeds version for ${instanceType}`);

    if (run && Array.isArray(run.types)) {
      const have = await Promise.all(run.types.map((t) => store.getSpeeds(t)));
      if (have.every(Boolean)) await advance(store, run, 'results-in');
    } else {
      await advance(store, run, 'results-in');
    }
  } catch (e) {
    console.error(`benchmark_parser: failed for ${instanceType}`, e && e.message);
    await advance(store, run, 'failed', { error: String(e && e.message) });
  }
}

async function handler(event, deps = {}) {
  try {
    for (const record of (event && event.Records) || []) {
      await processRecord(record, deps);
    }
  } catch (e) {
    console.error('benchmark_parser: unexpected error', e && e.message);
  }
  return { ok: true };
}

module.exports = { handler, sanityCheck, parseRecord };
