'use strict';

// S3-triggered: benchmarks/<instanceType>/{benchmark-results,wordlist-benchmark-results}.txt
// -> parse -> sanity-check -> putSpeeds(instanceType) -> advance run status.
// Speeds from parseBenchmark are already per-GPU; never divide by gpuCount here.

const { parseBenchmark } = require('./parser');

const MASK_FILE = 'benchmark-results.txt';
const WORDLIST_FILE = 'wordlist-benchmark-results.txt';
const MAX_RATIO = 10; // ~1 order of magnitude either side of the static reference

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

// Returns { bucket, instanceType } for a result-file key, else null.
function parseRecord(record) {
  const bucket = record && record.s3 && record.s3.bucket && record.s3.bucket.name;
  const rawKey = record && record.s3 && record.s3.object && record.s3.object.key;
  if (!bucket || !rawKey) return null;
  const key = decodeURIComponent(String(rawKey).replace(/\+/g, ' '));
  const m = /^benchmarks\/([^/]+)\/(benchmark-results\.txt|wordlist-benchmark-results\.txt)$/.exec(key);
  return m ? { bucket, instanceType: m[1] } : null;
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

  let run = null;
  try {
    run = await store.getActiveRun();
  } catch (e) {
    console.error('benchmark_parser: getActiveRun failed', e && e.message);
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
      console.error(`benchmark_parser: no sane speeds for ${instanceType}; nothing written`);
      await advance(store, run, 'failed', { error: `no sane speeds for ${instanceType}` });
      return;
    }

    await store.putSpeeds(instanceType, {
      mask,
      wordlist,
      benchmarkedAt: now(),
      hashcatVersion: result.hashcatVersion || null,
    });
    console.log(`benchmark_parser: wrote speeds for ${instanceType}`);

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
