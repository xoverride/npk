'use strict';

// Admin-triggered benchmark launcher. Admin enforcement is IAM at the route level;
// there is intentionally no code-level admin check here.
//
// Run lifecycle: this lambda writes the run record at launch (state 'launched', with
// runId + types + logPrefix). The benchmark_parser lambda advances it. The intended
// 'results-in' criterion is: every type in `types` has BOTH mask and wordlist speeds
// freshly written for THIS run. v2 is coarse (the parser checks only that each type
// has speeds of any age), so a mask-only result can complete a run early. To avoid a
// stuck run blocking future launches, an active run older than the max run time is
// marked 'stale' (terminal) and a new launch proceeds; a launch that fails partway
// marks the run 'failed'.

const fs = require('fs');
const zlib = require('zlib');
const { DEFAULT_BENCHMARK_MODES, parseModeList } = require('./benchmark_config');

// Tunable: the WORDLIST sweep is the long pole. Env benchmarkMaxRunSeconds overrides.
const DEFAULT_MAX_RUN_SECONDS = 6 * 3600;
// Floor on a budget-clamped fleet lifetime: a benchmark needs time to boot, install, and run at
// least the mask sweep. A tiny per-instance cap divided by a high spot rate must not expire the
// instance before it can produce any result. 20 min; env benchmarkMinRunSeconds overrides.
const DEFAULT_MIN_RUN_SECONDS = 20 * 60;
// Boot/setup buffer added to a budget-clamped lifetime. The budget assumes the measured rate, but
// an instance admitted near the per-instance cap boundary gets a lifetime ~= its run estimate, with
// no slack for boot + driver/hashcat install before the benchmark even starts. Without this, a
// near-boundary instance can be expiration-terminated mid-run, costing money for no result. Still
// capped by the watchdog. 10 min; env benchmarkBootBufferSeconds overrides.
const DEFAULT_BOOT_BUFFER_SECONDS = 10 * 60;
// Hard per-fleet SpotPrice ceiling (USD/hr); env benchmarkMaxSpotPrice overrides. This is the
// upper bound only — the actual bid is estimate-derived (see BID_MULTIPLIER). A GPU-appropriate
// ceiling so a bid is never silently clamped below a reasonable spike allowance.
const DEFAULT_MAX_SPOT_PRICE = '50.00';
// Per-fleet spot bid = measured spot price x this multiplier, floored, then capped at the ceiling.
// Mirrors execute_campaign's `rate x 2` bid: rides out normal price fluctuation without bidding
// 200x the rate. Spot still bills the market price, not the bid; this bounds spike exposure.
const BID_MULTIPLIER = 2;
const BID_FLOOR = '0.05'; // never bid below this (tiny-price types / thin history)
const LOG_PREFIX = 'benchmarks/';

function respond(env, event, statusCode, body) {
  const headers = { 'Content-Type': 'application/json' };
  const origin = event && event.headers && (event.headers.origin || event.headers.Origin);
  // www_dns_names is a bare host (no scheme) but the browser Origin carries one,
  // so normalize both sides by stripping the scheme before comparing. Matches the
  // catalog lambda's corsHeaders(); without this the 200 is blocked by the browser.
  const allowedHosts = [env.www_dns_names, 'https://localhost', 'localhost']
    .filter(Boolean)
    .map((o) => o.replace(/^https?:\/\//, ''));
  const originHost = origin ? origin.replace(/^https?:\/\//, '') : '';
  if (origin && allowedHosts.indexOf(originHost) >= 0) headers['Access-Control-Allow-Origin'] = origin;
  return { statusCode, headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

function resolveDeps(deps) {
  const env = deps.env || JSON.parse(JSON.stringify(process.env));
  const ec2Factory = deps.ec2Factory || ((region) => new (require('aws-sdk').EC2)({ region }));
  return {
    env,
    store: deps.store || require('./catalog_store'),
    refreshIfStale: deps.refreshIfStale || require('./catalog').refreshIfStale,
    validateInstanceAndRegion: deps.validateInstanceAndRegion || require('./validate').validateInstanceAndRegion,
    amiNameFor: deps.amiNameFor || require('./catalog_core').amiNameFor,
    ec2Factory,
    // Fleet-state reconciler for getActiveRun: clears a stuck run whose fleets all died.
    fleetReconciler: deps.fleetReconciler || makeFleetReconciler(ec2Factory),
    // Reads the rendered templates/benchmark_userdata.tpl (shipped as benchmark_userdata.sh).
    readUserdata: deps.readUserdata || (() => fs.readFileSync(__dirname + '/benchmark_userdata.sh', 'utf-8')),
    // (ec2, type) -> $/hr. The backend's OWN price; never taken from the client.
    spotPriceFor: deps.spotPriceFor || spotPriceFor,
    // (settingKey) -> raw admin setting value (string) or null. Reads the Settings table.
    readSetting: deps.readSetting || ((settingKey) => readSettingFromTable(env, settingKey)),
    now: deps.now || (() => Math.floor(Date.now() / 1000)),
    newRunId: deps.newRunId || (() => require('crypto').randomBytes(8).toString('hex')),
  };
}

// Default readSetting: Settings item {userid:'admin', keyid:'setting:<name>'}; value is S, N, or L of S.
async function readSettingFromTable(env, settingKey) {
  const { DynamoDB } = require('aws-sdk');
  const res = await new DynamoDB().getItem({
    TableName: env.settingsTable,
    Key: { userid: { S: 'admin' }, keyid: { S: `setting:${settingKey}` } },
  }).promise();
  return decodeSettingValue(res && res.Item && res.Item.value);
}

// Decode a DynamoDB attribute (S, N, or L of S/N members) to a string.
function decodeSettingValue(v) {
  if (!v) return null;
  if (v.S !== undefined) return v.S;
  if (v.N !== undefined) return v.N;
  if (Array.isArray(v.L)) return v.L.map((e) => (e.S !== undefined ? e.S : e.N)).filter((s) => s !== undefined).join(',');
  return null;
}

const safe = async (fn, label = 'setting') => {
  try { return await fn(); } catch (e) { console.log(`setting read failed (${label})`, e); return null; }
};

const QUOTA_CODES = { g: 'L-3819A6DF', p: 'L-7212CCBC' };
const DEFAULT_PER_INSTANCE_CAP = 5;
const DEFAULT_TOTAL_CAP = 30;
const DEFAULT_MAX_TOTAL_CAP = 100;
const EPS = 1e-9;
const round4 = (n) => Math.round(n * 1e4) / 1e4;

// Highest current spot price across AZs ($/hr) for a type, from the caller's regional EC2 client.
async function spotPriceFor(ec2, type) {
  const res = await ec2.describeSpotPriceHistory({
    InstanceTypes: [type],
    ProductDescriptions: ['Linux/UNIX'],
    StartTime: new Date(),
  }).promise();
  const prices = (res.SpotPriceHistory || []).map((p) => Number(p.SpotPrice)).filter((p) => p > 0);
  if (prices.length === 0) throw new Error('no spot price for ' + type);
  return Math.max(...prices);
}

// [string | {type, region?}] -> [{type, region}], de-duplicated; null on malformed input.
function normalizeTypes(req, defaultRegion) {
  if (!Array.isArray(req.types)) return null;
  const out = [];
  const seen = new Set();
  for (const t of req.types) {
    const type = typeof t === 'string' ? t : (t && typeof t === 'object' ? t.type : undefined);
    if (typeof type !== 'string' || !type) return null;
    const region = (t && typeof t === 'object' && t.region) || req.region || defaultRegion;
    const key = type + '|' + region;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type, region });
  }
  return out;
}

// Pure cheapest-first admission. items: [{type, region, vcpu, estCost}].
// quotaRemaining: { 'region|class': vCPUs } (missing key = 0, fail closed). Input is not mutated.
function admit(items, { totalCap, perInstanceCap, quotaRemaining }) {
  const remaining = Object.assign({}, quotaRemaining);
  const launched = [];
  const skipped = [];
  let total = 0;
  const sorted = items.map((it, i) => ({ it, i })).sort((a, b) => (a.it.estCost - b.it.estCost) || (a.i - b.i));
  for (const { it } of sorted) {
    const key = `${it.region}|${it.type[0]}`;
    if (it.estCost > perInstanceCap + EPS) { skipped.push({ type: it.type, reason: 'per-instance-cap' }); continue; }
    if (total + it.estCost > totalCap + EPS) { skipped.push({ type: it.type, reason: 'total-cap' }); continue; }
    if ((remaining[key] || 0) < it.vcpu) { skipped.push({ type: it.type, reason: 'quota' }); continue; }
    remaining[key] -= it.vcpu;
    total += it.estCost;
    launched.push({ type: it.type, region: it.region, estCost: it.estCost, vcpu: it.vcpu, price: it.price });
  }
  return { launched, skipped };
}

function familyFor(catalog, type) {
  return Object.values((catalog && catalog.families) || {}).find((f) => f.instances && f.instances[type]) || null;
}

function renderUserdata(template, { type, region, bucket, modes, wordlistModes }) {
  return template
    .split('{{MODES}}').join((modes || []).join(' '))
    .split('{{WORDLIST_MODES}}').join((wordlistModes || []).join(' '))
    .split('{{INSTANCE_TYPE}}').join(type)
    .split('{{S3_PREFIX}}').join(`${LOG_PREFIX}${type}/`)
    .split('{{REGION}}').join(region)
    .split('{{BUCKET}}').join(bucket);
}

// Encode the rendered userdata the way EC2's 16384-byte limit is measured: gzip, then
// base64. EC2 counts the transmitted (base64) bytes; cloud-init on the Amazon Linux AMI
// auto-decompresses gzip-compressed user-data on boot, so gzipping keeps a large script
// well under the limit with no on-box shim. This is the single encoder both buildSpecs
// and the size-guard test use, so the guard measures exactly what ships.
function encodeUserData(script) {
  return zlib.gzipSync(Buffer.from(script, 'utf8')).toString('base64');
}

// Terminal spot-fleet states: a fleet in one of these (or absent from the describe
// response → deleted) has no instance that could still produce a result for this run.
// NOTE: cancelled_running is deliberately EXCLUDED — the fleet is cancelled but its
// existing instance keeps running (and may still be benchmarking / about to self-report),
// so counting it terminal could stale the run and let a new launch race the live instance.
const TERMINAL_FLEET_STATES = new Set(['cancelled', 'cancelled_terminating', 'deleted']);

// Build a reconciler the catalog store's getActiveRun can call to check live spot-fleet
// state. reconcile(fleetIds) describes the run's fleets (ONE DescribeSpotFleetRequests per
// region, IDs batched) and returns { allTerminal, fleets } where fleets carries per-fleet
// { type, region, fleetId, state, activityStatus } for the status endpoint. A fleet missing
// from the response is reported as 'deleted' (terminal). Fails open: any describe error
// returns null so a throttle/transient never marks a run stale or blocks a launch.
function makeFleetReconciler(ec2Factory) {
  return async function reconcile(fleetIds) {
    try {
      const byRegion = {};
      for (const f of fleetIds) (byRegion[f.region] = byRegion[f.region] || []).push(f);
      const stateById = {};
      for (const region of Object.keys(byRegion)) {
        const ids = byRegion[region].map((f) => f.fleetId);
        const res = await ec2Factory(region).describeSpotFleetRequests({ SpotFleetRequestIds: ids }).promise();
        for (const cfg of (res && res.SpotFleetRequestConfigs) || []) {
          stateById[cfg.SpotFleetRequestId] = { state: cfg.SpotFleetRequestState, activityStatus: cfg.ActivityStatus == null ? null : cfg.ActivityStatus };
        }
      }
      const fleets = fleetIds.map((f) => {
        const s = stateById[f.fleetId] || { state: 'deleted', activityStatus: null };
        return { type: f.type, region: f.region, fleetId: f.fleetId, state: s.state, activityStatus: s.activityStatus };
      });
      const allTerminal = fleets.every((f) => TERMINAL_FLEET_STATES.has(f.state));
      return { allTerminal, fleets };
    } catch (e) {
      console.log('fleet reconcile failed (fail-open)', e);
      return null;
    }
  };
}

// variables.subnets: per-AZ map { az: subnetId }, or keyed by region first.
function subnetsFor(env, region) {
  const raw = typeof env.subnets === 'string' ? JSON.parse(env.subnets) : (env.subnets || {});
  const first = Object.values(raw)[0];
  return first && typeof first === 'object' ? (raw[region] || {}) : raw;
}

async function findImage(ec2, amiName, architecture) {
  const res = await ec2.describeImages({
    Owners: ['amazon'],
    Filters: [{ Name: 'architecture', Values: [architecture] }, { Name: 'name', Values: [amiName] }],
  }).promise();
  return (res.Images || []).reduce((newest, e) => (e.CreationDate > newest.CreationDate ? e : newest),
    { CreationDate: '1980-01-01T00:00:00.000Z' });
}

// Effective admin-curated mode lists; a read failure falls back to defaults.
async function effectiveModes(d) {
  const read = (key) => safe(() => d.readSetting(key), key);
  return {
    modes: parseModeList(await read('benchmarkHashModes')) || DEFAULT_BENCHMARK_MODES,
    wordlistModes: parseModeList(await read('benchmarkWordlistModes')) || [],
  };
}

async function configHandler(event, deps = {}) {
  const d = resolveDeps(deps);
  const { modes, wordlistModes } = await effectiveModes(d);
  return respond(d.env, event, 200, { modes, wordlistModes, defaultModes: DEFAULT_BENCHMARK_MODES });
}

async function missesHandler(event, deps = {}) {
  const d = resolveDeps(deps);
  const misses = (await d.store.getMisses()) || [];
  return respond(d.env, event, 200, misses.slice().sort((a, b) => b.count - a.count));
}

// GET sub-route from the path suffix; anything unrecognised is status (the original behavior).
function getRoute(event) {
  const p = String((event && (event.path || event.resource)) || '').replace(/\/+$/, '');
  if (/\/config$/.test(p)) return 'config';
  if (/\/misses$/.test(p)) return 'misses';
  return 'status';
}

async function handler(event, deps = {}) {
  // One Lambda serves all routes (the API Gateway helper maps one lambda per integration):
  // GETs are routed by path suffix to status | config | misses.
  if (event && event.httpMethod === 'GET') {
    const route = getRoute(event);
    if (route === 'config') return configHandler(event, deps);
    if (route === 'misses') return missesHandler(event, deps);
    return statusHandler(event, deps);
  }
  // POST /benchmark/stop stops the active run; any other POST is a launch.
  const postPath = String((event && (event.path || event.resource)) || '').replace(/\/+$/, '');
  if (event && event.httpMethod === 'POST' && /\/stop$/.test(postPath)) {
    return stopHandler(event, deps);
  }
  const d = resolveDeps(deps);
  const { env } = d;
  const reply = (code, body) => respond(env, event, code, body);

  let req;
  try {
    req = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
  } catch (e) {
    return reply(400, 'Invalid JSON body.');
  }
  let defaultRegion;
  try { defaultRegion = JSON.parse(env.useRegions || '[]')[0]; } catch (e) { /* fall through */ }
  const selected = normalizeTypes(req, defaultRegion);
  if (!selected || selected.length === 0) {
    return reply(400, 'types must be a non-empty array of instance types.');
  }
  if (selected.some((s) => !s.region)) return reply(400, 'region is required.');

  // Caps are resolved server-side. perInstanceCap can never exceed the SpotPrice ceiling.
  const maxSpotPrice = String(env.benchmarkMaxSpotPrice || DEFAULT_MAX_SPOT_PRICE);
  const perInstanceCap = Math.min(
    Number(req.perInstanceCap) || Number(env.benchmarkDefaultPerInstanceCap) || DEFAULT_PER_INSTANCE_CAP,
    Number(maxSpotPrice) || Number(DEFAULT_MAX_SPOT_PRICE));
  // totalCap is clamped to a server-side ceiling so a crafted POST cannot raise the whole-run budget.
  const totalCap = Math.min(
    Number(req.totalCap) || Number(env.benchmarkDefaultTotalCap) || DEFAULT_TOTAL_CAP,
    Number(env.benchmarkMaxTotalCap) || DEFAULT_MAX_TOTAL_CAP);
  const runHours = (Number(env.benchmarkTypicalRunMinutes) || 45) / 60;

  // Admin-curated mode lists (read once). A read failure never fails the launch.
  const { modes, wordlistModes } = await effectiveModes(d);

  let catalog;
  try {
    catalog = await d.refreshIfStale({ force: false, ttlSeconds: Number(env.catalogTtl) || 86400 });
  } catch (e) {
    console.log('catalog refresh failed', e);
    return reply(500, 'Unable to load GPU catalog for validation.');
  }

  // Guardrails mirror create_campaign: validate each type, then g/p quota on summed vCPUs.
  const items = [];
  for (const { type, region } of selected) {
    const v = d.validateInstanceAndRegion(catalog, type, region);
    if (!v.ok) return reply(v.status, v.msg);
    const klass = type[0];
    if (klass !== 'g' && klass !== 'p') return reply(400, 'Unable to determine applicable quota for ' + type);
    items.push({ type, region, vcpu: v.vcpu * 1 });
  }

  // Per-(region,class) quota. env.quotas = JSON {region:{quotaCode:value}} (absent until wired);
  // without it, fall back to the account-wide gQuota/pQuota with the legacy all-or-nothing check.
  let quotaMap = null;
  try { quotaMap = env.quotas ? (typeof env.quotas === 'string' ? JSON.parse(env.quotas) : env.quotas) : null; }
  catch (e) { return reply(500, 'Invalid quota configuration.'); }
  const quotaRemaining = {};
  const regions = [...new Set(items.map((i) => i.region))];
  if (quotaMap) {
    for (const r of regions) {
      for (const k of ['g', 'p']) quotaRemaining[`${r}|${k}`] = Number((quotaMap[r] || {})[QUOTA_CODES[k]]) || 0;
    }
  } else {
    const account = { g: Number(env.gQuota), p: Number(env.pQuota) };
    const needed = { g: 0, p: 0 };
    for (const i of items) needed[i.type[0]] += i.vcpu;
    for (const k of ['g', 'p']) {
      if (account[k] < needed[k]) {
        return reply(400, `Order exceeds account quota limits. Needs ${needed[k]} but account is limited to ${account[k]}`);
      }
    }
    for (const r of regions) for (const k of ['g', 'p']) quotaRemaining[`${r}|${k}`] = account[k];
  }

  // In-flight guard. Terminal runs never come back from getActiveRun; a 'launched' run
  // older than the max run time is marked stale so it cannot block launches forever.
  const now = d.now();
  const maxRun = Number(env.benchmarkMaxRunSeconds) || DEFAULT_MAX_RUN_SECONDS;
  const MIN_RUN_SECONDS = Number(env.benchmarkMinRunSeconds) || DEFAULT_MIN_RUN_SECONDS;
  const BOOT_BUFFER_SECONDS = env.benchmarkBootBufferSeconds !== undefined
    ? Number(env.benchmarkBootBufferSeconds) : DEFAULT_BOOT_BUFFER_SECONDS;
  const active = await d.store.getActiveRun(d.fleetReconciler);
  if (active) {
    if (active.startedAt && now - active.startedAt > maxRun) {
      await d.store.putRunStatus(active.runId, Object.assign({}, active, { state: 'stale' }));
    } else {
      return reply(409, 'A benchmark run is already in progress.');
    }
  }

  // Resolve everything launch needs (arch, AMI, userdata, specs) BEFORE writing the
  // run record, so a throw here can never strand the active pointer.
  const plans = [];
  let admission;
  try {
    const template = d.readUserdata();
    const ec2ByRegion = {};
    const ec2For = (r) => (ec2ByRegion[r] = ec2ByRegion[r] || d.ec2Factory(r));

    // Estimate each type's cost from the backend's OWN spot price; fail closed on lookup errors.
    const priced = [];
    const unpriced = [];
    for (const it of items) {
      try {
        const price = Number(await d.spotPriceFor(ec2For(it.region), it.type));
        if (!(price > 0)) throw new Error('bad price');
        priced.push(Object.assign({}, it, { price, estCost: round4(price * runHours) }));
      } catch (e) {
        console.log(`spot price lookup failed for ${it.type} in ${it.region}`, e);
        unpriced.push({ type: it.type, reason: 'price-unavailable' });
      }
    }
    admission = admit(priced, { totalCap, perInstanceCap, quotaRemaining });
    admission.skipped.push(...unpriced);
    if (admission.launched.length === 0) {
      return reply(400, { error: 'No instance types can be admitted under the caps and quota.', skipped: admission.skipped, totalCap, perInstanceCap });
    }

    const subnetsByRegion = {};
    for (const { type, region, price } of admission.launched) {
      const ec2 = ec2For(region);
      subnetsByRegion[region] = subnetsByRegion[region] || subnetsFor(env, region);
      const architecture = familyFor(catalog, type).architecture || 'x86_64';
      const image = await findImage(ec2, d.amiNameFor(architecture), architecture);
      if (!image.ImageId) return reply(500, 'Unable to find a suitable AMI.');
      const launchSpecifications = buildSpecs({ type, imageId: image.ImageId, template, subnets: subnetsByRegion[region], env, region, maxCost: perInstanceCap, modes, wordlistModes });
      // Estimate-derived bid (price x multiplier), floored, and capped at the hard ceiling.
      const bid = Math.min(
        Math.max(price * BID_MULTIPLIER, Number(BID_FLOOR)),
        Number(maxSpotPrice) || Number(DEFAULT_MAX_SPOT_PRICE));
      // Budget-clamped lifetime: stop no later than when this instance would spend perInstanceCap
      // at the measured rate, and never beyond the absolute watchdog (maxRun). Mirrors
      // execute_campaign's duration clamp; makes the per-instance cap a live time bound, not
      // monitor-only. Floor so a thin-price lookup can't produce a near-zero lifetime.
      // Add a boot/setup buffer so a near-boundary instance isn't expiration-killed before its
      // run completes (the budget assumes pure run time at the measured rate). Watchdog still caps.
      const budgetSeconds = Math.floor((perInstanceCap / price) * 3600) + BOOT_BUFFER_SECONDS;
      const fleetSeconds = Math.max(Math.min(maxRun, budgetSeconds), MIN_RUN_SECONDS);
      plans.push({ type, region, ec2, launchSpecifications, bid: bid.toFixed(4), fleetSeconds });
    }
  } catch (e) {
    console.log('launch preparation failed', e);
    return reply(500, 'Failed to prepare benchmark launch.');
  }

  const launched = admission.launched.map(({ type, region, estCost }) => ({ type, region, estCost }));
  const estimatedTotal = round4(launched.reduce((s, x) => s + x.estCost, 0));
  const types = launched.map((x) => x.type);
  const region = launched[0].region;
  const runId = d.newRunId();
  const record = { runId, state: 'launched', types, region, launched, totalCap, perInstanceCap, estimatedTotal, logPrefix: LOG_PREFIX, startedAt: now };

  // Write the run record before launching so concurrent requests hit the 409 guard
  // and results arriving early can find the run. Any throw below marks it 'failed'.
  await d.store.putRunStatus(runId, record);
  const fleetIds = [];
  try {
    for (const { type, region: fleetRegion, ec2, launchSpecifications, bid, fleetSeconds } of plans) {
      try {
        const res = await ec2.requestSpotFleet({
          SpotFleetRequestConfig: {
            AllocationStrategy: 'lowestPrice',
            IamFleetRole: env.iamFleetRole,
            InstanceInterruptionBehavior: 'terminate',
            LaunchSpecifications: launchSpecifications,
            SpotPrice: bid,
            TargetCapacity: 1,
            ReplaceUnhealthyInstances: false,
            TerminateInstancesWithExpiration: true,
            Type: 'request',
            ValidFrom: now,
            ValidUntil: now + fleetSeconds,
          },
        }).promise();
        fleetIds.push({ type, region: fleetRegion, fleetId: res && res.SpotFleetRequestId });
      } catch (e) {
        console.log(`requestSpotFleet failed for ${type}`, e);
        throw new Error(`Failed to launch ${type}.`);
      }
    }
    // Persist the fleet IDs now that they're known, so getActiveRun can reconcile this run
    // against live fleet state (a run whose fleets all die no longer blocks future launches).
    await d.store.putRunStatus(runId, Object.assign({}, record, { fleetIds }));
  } catch (e) {
    try { await d.store.putRunStatus(runId, Object.assign({}, record, { state: 'failed', error: e.message })); }
    catch (e2) { console.log('failed to mark run failed', e2); }
    return reply(500, e.message);
  }

  return reply(200, {
    runId,
    summary: {
      launched, skipped: admission.skipped, totalCap, perInstanceCap, estimatedTotal,
      // Legacy fields.
      types, region, count: types.length,
    },
  });
}

async function statusHandler(event, deps = {}) {
  const d = resolveDeps(deps);
  const run = await d.store.getActiveRun(d.fleetReconciler);
  if (!run) return respond(d.env, event, 200, { state: 'idle' });
  return respond(d.env, event, 200, run);
}

// Admin-triggered stop: cancel the active run's spot fleets and mark it terminal ('stopped').
// Fails toward terminal — even if a fleet cancel errors, the run is marked stopped and the
// active pointer clears (never leave a stuck pointer); the response lists which fleets could
// not be cancelled. A run with no fleetIds (legacy/stuck) is force-cleared (cancels nothing).
// Only ever stops the CURRENTLY-ACTIVE run; a client-posted runId is not trusted to target.
async function stopHandler(event, deps = {}) {
  const d = resolveDeps(deps);
  const run = await d.store.getActiveRun(d.fleetReconciler);
  if (!run) return respond(d.env, event, 200, { state: 'idle', stopped: false });

  const cancelled = [];
  const failed = [];
  const byRegion = {};
  for (const f of (run.fleetIds || [])) (byRegion[f.region] = byRegion[f.region] || []).push(f.fleetId);
  for (const region of Object.keys(byRegion)) {
    const ids = byRegion[region];
    try {
      await d.ec2Factory(region).cancelSpotFleetRequests({ SpotFleetRequestIds: ids, TerminateInstances: true }).promise();
      cancelled.push(...ids);
    } catch (e) {
      console.log(`cancelSpotFleetRequests failed for ${region}`, e);
      failed.push(...ids);
    }
  }

  await d.store.putRunStatus(run.runId, Object.assign({}, run, {
    state: 'stopped',
    reason: 'stopped by admin',
    endedAt: Math.floor(Date.now() / 1000),
  }));
  return respond(d.env, event, 200, { state: 'stopped', runId: run.runId, stopped: true, cancelled, failed });
}

module.exports = { decodeSettingValue, handler, statusHandler, stopHandler, admit, normalizeTypes, spotPriceFor, renderUserdata, encodeUserData, makeFleetReconciler, DEFAULT_MAX_RUN_SECONDS, DEFAULT_MAX_SPOT_PRICE, DEFAULT_BENCHMARK_MODES };

// One LaunchSpecification per AZ subnet for this instance type.
function buildSpecs({ type, imageId, template, subnets, env, region, maxCost, modes, wordlistModes }) {
  const userData = encodeUserData(renderUserdata(template, { type, region, bucket: env.userdata_bucket, modes, wordlistModes }));
  const specTemplate = {
    ImageId: imageId,
    KeyName: 'npk-key',
    InstanceType: type,
    NetworkInterfaces: [{ DeviceIndex: 0, DeleteOnTermination: true, AssociatePublicIpAddress: true }],
    IamInstanceProfile: { Arn: env.instanceProfile },
    TagSpecifications: [{
      ResourceType: 'instance',
      Tags: [{ Key: 'ManifestPath', Value: `${LOG_PREFIX}${type}` }, { Key: 'instanceType', Value: type }, { Key: 'MaxCost', Value: String(maxCost) }],
    }],
    UserData: userData,
  };
  return Object.keys(subnets).map((az) => {
    const spec = JSON.parse(JSON.stringify(specTemplate));
    spec.NetworkInterfaces[0].SubnetId = subnets[az];
    return spec;
  });
}

