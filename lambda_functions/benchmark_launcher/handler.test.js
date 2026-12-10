'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { handler, statusHandler, stopHandler, admit, decodeSettingValue, makeFleetReconciler, DEFAULT_MAX_SPOT_PRICE, DEFAULT_BENCHMARK_MODES } = require('./main');

// UserData ships gzip-then-base64 (EC2 16KB limit; cloud-init decompresses on boot).
// Decode it the inverse way to read the rendered script back out in assertions.
const decodeUserData = (ud) => zlib.gunzipSync(Buffer.from(ud, 'base64')).toString('utf8');

test('decodeSettingValue: numeric list {L:[{N}]} decodes to comma string, and drives {{MODES}}', async () => {
  const raw = decodeSettingValue({ L: [{ N: '1000' }, { N: '5600' }] });
  assert.equal(raw, '1000,5600');
  assert.equal(decodeSettingValue({ L: [{ S: '0' }, { N: '1000' }] }), '0,1000');
  assert.equal(decodeSettingValue({ S: '1,2' }), '1,2');
  assert.equal(decodeSettingValue(undefined), null);
});
const { validateInstanceAndRegion } = require('../create_campaign/validate');

const catalog = {
  families: {
    'NVIDIA A10G': { gpu: 'A10G', architecture: 'x86_64', instances: { 'g5.xlarge': { gpuCount: 1, vcpu: 4 }, 'g5.2xlarge': { gpuCount: 1, vcpu: 8 } } },
    'NVIDIA H100': { gpu: 'H100', architecture: 'x86_64', instances: { 'p5.48xlarge': { gpuCount: 8, vcpu: 192 } } },
  },
  regions: {
    'us-east-1': { 'g5.xlarge': ['a'], 'g5.2xlarge': ['a'], 'p5.48xlarge': ['a'] },
    'us-west-2': { 'g5.xlarge': ['a'], 'g5.2xlarge': ['a'], 'p5.48xlarge': ['a'] },
  },
};

function makeDeps(over = {}) {
  const fleets = [];
  const runs = {};
  let active = null;
  const store = {
    getActiveRun: async () => active,
    putRunStatus: async (id, rec) => {
      runs[id] = rec;
      if (rec.state === 'launched') active = rec;
      else if (active && active.runId === id) active = null;
      return rec;
    },
    getRunStatus: async (id) => runs[id] || null,
  };
  const cancels = [];
  const ec2 = {
    describeImages: () => ({ promise: async () => ({ Images: [{ ImageId: 'ami-old', CreationDate: '2020-01-01' }, { ImageId: 'ami-new', CreationDate: '2024-01-01' }] }) }),
    requestSpotFleet: (p) => ({ promise: async () => { fleets.push(p); return { SpotFleetRequestId: 'sfr-' + fleets.length }; } }),
    cancelSpotFleetRequests: (p) => ({ promise: async () => { cancels.push(p); return { SuccessfulFleetRequests: (p.SpotFleetRequestIds || []).map((id) => ({ SpotFleetRequestId: id })) }; } }),
  };
  return {
    fleets, cancels, runs, store, ec2, setActive: (a) => { active = a; },
    deps: {
      store,
      refreshIfStale: async () => catalog,
      validateInstanceAndRegion,
      amiNameFor: (arch) => 'ami-name-' + arch,
      ec2Factory: () => ec2,
      spotPriceFor: async () => 0.5, // $/hr; x 0.75h = $0.375 per type
      readUserdata: () => 'type={{INSTANCE_TYPE}} prefix={{S3_PREFIX}} region={{REGION}} bucket={{BUCKET}}',
      readSetting: async () => null,
      env: { subnets: JSON.stringify({ 'us-east-1a': 'subnet-a', 'us-east-1b': 'subnet-b' }), iamFleetRole: 'role', instanceProfile: 'arn:profile', gQuota: 100, pQuota: 100, userdata_bucket: 'ud', useRegions: '["us-east-1"]' },
      now: () => 1000000,
      newRunId: () => 'run1',
      ...over,
    },
  };
}

const ev = (body) => ({ body: JSON.stringify(body), headers: {} });

test('valid 2-type request launches 2 fleets and writes launched status', async () => {
  const m = makeDeps();
  const res = await handler(ev({ types: ['g5.xlarge', 'g5.2xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.runId, 'run1');
  assert.deepEqual(body.summary.types, ['g5.xlarge', 'g5.2xlarge']);
  assert.equal(body.summary.count, 2);
  assert.equal(body.summary.region, 'us-east-1');
  assert.equal(m.fleets.length, 2);
  const cfg = m.fleets[0].SpotFleetRequestConfig;
  assert.equal(cfg.TargetCapacity, 1);
  assert.equal(cfg.InstanceInterruptionBehavior, 'terminate');
  assert.equal(cfg.TerminateInstancesWithExpiration, true);
  assert.equal(cfg.LaunchSpecifications.length, 2);
  assert.equal(cfg.LaunchSpecifications[0].ImageId, 'ami-new');
  assert.equal(cfg.LaunchSpecifications[0].InstanceType, 'g5.xlarge');
  const ud = decodeUserData(cfg.LaunchSpecifications[0].UserData);
  assert.equal(ud, 'type=g5.xlarge prefix=benchmarks/g5.xlarge/ region=us-east-1 bucket=ud');
  const tags = cfg.LaunchSpecifications[0].TagSpecifications[0].Tags;
  assert.ok(tags.find((t) => t.Key === 'ManifestPath' && t.Value === 'benchmarks/g5.xlarge'));
  assert.ok(cfg.ValidUntil > 1000000 + 3600);
  const rec = m.runs.run1;
  assert.equal(rec.state, 'launched');
  assert.equal(rec.runId, 'run1');
  assert.deepEqual(rec.types, ['g5.xlarge', 'g5.2xlarge']);
  assert.equal(rec.region, 'us-east-1');
  assert.equal(rec.logPrefix, 'benchmarks/');
  assert.equal(rec.startedAt, 1000000);
});

test('type absent from catalog -> 400, no launch', async () => {
  const m = makeDeps();
  const res = await handler(ev({ types: ['g5.xlarge', 'g9.nope'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 400);
  assert.equal(m.fleets.length, 0);
  assert.equal(m.runs.run1, undefined);
});

test('summed vCPUs over quota -> 400, no launch', async () => {
  const m = makeDeps();
  m.deps.env.gQuota = 10; // 4 + 8 = 12 > 10
  const res = await handler(ev({ types: ['g5.xlarge', 'g5.2xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /quota/i);
  assert.equal(m.fleets.length, 0);
});

test('active run exists -> 409, no launch', async () => {
  const m = makeDeps();
  m.setActive({ runId: 'old', state: 'launched', types: ['g5.xlarge'], startedAt: 999000 });
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 409);
  assert.equal(m.fleets.length, 0);
});

test('active run older than max run time is marked stale and does not block', async () => {
  const m = makeDeps();
  m.setActive({ runId: 'old', state: 'launched', types: ['g5.xlarge'], startedAt: 1 });
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 200);
  assert.equal(m.runs.old.state, 'stale');
  assert.equal(m.fleets.length, 1);
});

test('fleet launch failure marks the run failed so it does not block', async () => {
  const m = makeDeps();
  m.ec2.requestSpotFleet = () => ({ promise: async () => { throw new Error('boom'); } });
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 500);
  assert.equal(m.runs.run1.state, 'failed');
});

test('fleet bid is estimate-derived (price x 2), not the flat ceiling', async () => {
  // Mock spotPriceFor = 0.5/hr => bid = 0.5 * 2 = 1.0000, well under the $50 ceiling.
  const m = makeDeps();
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(m.fleets[0].SpotFleetRequestConfig.SpotPrice, '1.0000');
  assert.equal(typeof m.fleets[0].SpotFleetRequestConfig.SpotPrice, 'string');
  assert.notEqual(m.fleets[0].SpotFleetRequestConfig.SpotPrice, DEFAULT_MAX_SPOT_PRICE);
});

test('fleet bid is capped at the hard ceiling and floored', async () => {
  // Admitted but bids above the ceiling: rate 9 -> bid 18, clamped to ceiling 10.
  // estCost 9*0.75=6.75, so raise perInstanceCap to admit it.
  const hi = makeDeps({ spotPriceFor: async () => 9 });
  hi.deps.env.benchmarkDefaultPerInstanceCap = '7';
  hi.deps.env.benchmarkMaxSpotPrice = '10';
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), hi.deps);
  assert.equal(hi.fleets[0].SpotFleetRequestConfig.SpotPrice, '10.0000'); // min(18, ceiling 10)

  // Tiny price floored: rate 0.01 -> bid 0.02 -> floored to 0.05.
  const lo = makeDeps({ spotPriceFor: async () => 0.01 });
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), lo.deps);
  assert.equal(lo.fleets[0].SpotFleetRequestConfig.SpotPrice, '0.0500'); // max(0.02, floor 0.05)
});

test('fleet ValidUntil is budget-clamped to perInstanceCap / rate, under the watchdog, above the floor', async () => {
  // Default rate 0.5/hr, cap 5 => budget allows 10h, but the 6h watchdog wins.
  const m = makeDeps();
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(m.fleets[0].SpotFleetRequestConfig.ValidUntil, 1000000 + 6 * 3600);

  // High rate makes the budget bind before the watchdog: cap 5 / rate 5 = 1h = 3600s, + 600s boot buffer.
  const m2 = makeDeps({ spotPriceFor: async () => 5 });
  m2.deps.env.benchmarkDefaultPerInstanceCap = '5'; // estCost 5*0.75=3.75 <= 5 -> admitted
  m2.deps.env.benchmarkMaxSpotPrice = '20';
  m2.deps.env.benchmarkBootBufferSeconds = '600';
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m2.deps);
  assert.equal(m2.fleets[0].SpotFleetRequestConfig.ValidUntil, 1000000 + 3600 + 600);

  // Budget (3600 + 600 buffer = 4200) below the MIN_RUN floor is floored: floor 5400 wins.
  const m3 = makeDeps({ spotPriceFor: async () => 1 });
  m3.deps.env.benchmarkDefaultPerInstanceCap = '1'; // estCost 0.75 <= 1 -> admitted
  m3.deps.env.benchmarkMinRunSeconds = '5400';
  m3.deps.env.benchmarkBootBufferSeconds = '600';
  m3.deps.env.benchmarkMaxSpotPrice = '20';
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m3.deps);
  assert.equal(m3.fleets[0].SpotFleetRequestConfig.ValidUntil, 1000000 + 5400);
});

test('throw during AMI/family resolution does not strand an active run', async () => {
  const m = makeDeps({ amiNameFor: () => { throw new Error('no ami name'); } });
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 500);
  assert.equal(m.fleets.length, 0);
  assert.equal(await m.store.getActiveRun(), null);
  const ok = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), makeDeps({ store: m.store }).deps);
  assert.equal(ok.statusCode, 200);
});

test('handler dispatches GET to statusHandler and keeps POST on the launch path', async () => {
  const m = makeDeps();
  m.setActive({ runId: 'r7', state: 'launched', types: ['g5.xlarge'], region: 'us-east-1', logPrefix: 'benchmarks/', startedAt: 5 });
  const get = await handler({ httpMethod: 'GET', headers: {} }, m.deps);
  assert.equal(get.statusCode, 200);
  assert.equal(JSON.parse(get.body).runId, 'r7');
  assert.equal(m.fleets.length, 0);
  // POST with an invalid body must hit the launch validation, not the status shape.
  const post = await handler({ httpMethod: 'POST', body: JSON.stringify({}), headers: {} }, m.deps);
  assert.equal(post.statusCode, 400);
  assert.match(post.body, /types must be a non-empty array/);
});

test('GET /benchmark/misses returns misses sorted by count descending', async () => {
  const m = makeDeps();
  m.store.getMisses = async () => [
    { mode: 1000, count: 1, lastSeen: 5 },
    { mode: 5600, count: 3, lastSeen: 9 },
    { mode: 0, count: 2, lastSeen: 7 },
  ];
  const res = await handler({ httpMethod: 'GET', path: '/benchmark/misses', headers: {} }, m.deps);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), [
    { mode: 5600, count: 3, lastSeen: 9 },
    { mode: 0, count: 2, lastSeen: 7 },
    { mode: 1000, count: 1, lastSeen: 5 },
  ]);
});

test('GET /benchmark/misses with no items returns []', async () => {
  const m = makeDeps();
  m.store.getMisses = async () => [];
  const res = await handler({ httpMethod: 'GET', path: '/benchmark/misses', headers: {} }, m.deps);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), []);
});

test('GET /benchmark/config returns effective and default mode lists', async () => {
  const settings = { benchmarkHashModes: '1000, 5600', benchmarkWordlistModes: '0,100' };
  const m = makeDeps({ readSetting: async (k) => settings[k] || null });
  const res = await handler({ httpMethod: 'GET', path: '/benchmark/config', headers: {} }, m.deps);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), {
    modes: [1000, 5600], wordlistModes: [0, 100], defaultModes: DEFAULT_BENCHMARK_MODES,
  });
});

test('GET /benchmark/config falls back to defaults when settings are absent or fail', async () => {
  const m = makeDeps({ readSetting: async () => { throw new Error('boom'); } });
  const res = await handler({ httpMethod: 'GET', path: '/benchmark/config', headers: {} }, m.deps);
  assert.deepEqual(JSON.parse(res.body), {
    modes: DEFAULT_BENCHMARK_MODES, wordlistModes: [], defaultModes: DEFAULT_BENCHMARK_MODES,
  });
});

test('GET /benchmark/status still returns run or idle', async () => {
  const m = makeDeps();
  const idle = await handler({ httpMethod: 'GET', path: '/benchmark/status', headers: {} }, m.deps);
  assert.deepEqual(JSON.parse(idle.body), { state: 'idle' });
  m.setActive({ runId: 'r1', state: 'launched', types: ['g5.xlarge'], region: 'us-east-1', logPrefix: 'benchmarks/', startedAt: 5 });
  const run = await handler({ httpMethod: 'GET', path: '/benchmark/status', headers: {} }, m.deps);
  assert.equal(JSON.parse(run.body).runId, 'r1');
});

test('statusHandler returns active run state and logPrefix', async () => {
  const m = makeDeps();
  m.setActive({ runId: 'r9', state: 'launched', types: ['g5.xlarge'], region: 'us-east-1', logPrefix: 'benchmarks/', startedAt: 5 });
  const res = await statusHandler({ headers: {} }, m.deps);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'launched');
  assert.equal(body.logPrefix, 'benchmarks/');
  assert.equal(body.runId, 'r9');
});

// ---- admit(): pure cheapest-first admission ----
const item = (type, region, estCost, vcpu = 4) => ({ type, region, estCost, vcpu });
const G = (region, n) => ({ [`${region}|g`]: n });

test('admit: all fit under totalCap -> all launched', () => {
  const r = admit([item('g5.xlarge', 'us-east-1', 1), item('g5.2xlarge', 'us-east-1', 2)],
    { totalCap: 30, perInstanceCap: 5, quotaRemaining: G('us-east-1', 100) });
  assert.equal(r.launched.length, 2);
  assert.equal(r.skipped.length, 0);
});

test('admit: over totalCap -> cheapest-first subset, rest skipped total-cap', () => {
  const items = [item('a1.x', 'r', 4), item('g5.xlarge', 'r', 3), item('g5.2xlarge', 'r', 2), item('g4dn.xlarge', 'r', 5)];
  const r = admit(items, { totalCap: 6, perInstanceCap: 5, quotaRemaining: G('r', 1000) });
  assert.deepEqual(r.launched.map((x) => x.type), ['g5.2xlarge', 'g5.xlarge']);
  assert.ok(r.launched.reduce((s, x) => s + x.estCost, 0) <= 6);
  assert.deepEqual(r.skipped.map((x) => x.type).sort(), ['a1.x', 'g4dn.xlarge']);
  assert.ok(r.skipped.every((x) => x.reason === 'total-cap'));
});

test('admit: estCost over perInstanceCap skipped, others unaffected', () => {
  const r = admit([item('g5.xlarge', 'r', 1), item('p5.48xlarge', 'r', 9)],
    { totalCap: 30, perInstanceCap: 5, quotaRemaining: { 'r|g': 100, 'r|p': 1000 } });
  assert.deepEqual(r.launched.map((x) => x.type), ['g5.xlarge']);
  assert.deepEqual(r.skipped, [{ type: 'p5.48xlarge', reason: 'per-instance-cap' }]);
});

test('admit: quota exhaustion mid-fill skips remaining with reason quota', () => {
  const r = admit([item('g5.xlarge', 'r', 1, 4), item('g5.2xlarge', 'r', 2, 8), item('g4dn.xlarge', 'r', 3, 4)],
    { totalCap: 30, perInstanceCap: 5, quotaRemaining: G('r', 8) });
  assert.deepEqual(r.launched.map((x) => x.type), ['g5.xlarge', 'g4dn.xlarge']);
  assert.deepEqual(r.skipped, [{ type: 'g5.2xlarge', reason: 'quota' }]);
});

test('admit: quota is per (region, class) and does not mutate input', () => {
  const q = { 'a|g': 4, 'b|g': 4 };
  const r = admit([item('g5.xlarge', 'a', 1), item('g5.xlarge', 'b', 1), item('g5.2xlarge', 'a', 2)],
    { totalCap: 30, perInstanceCap: 5, quotaRemaining: q });
  assert.equal(r.launched.length, 2);
  assert.deepEqual(r.skipped, [{ type: 'g5.2xlarge', reason: 'quota' }]);
  assert.deepEqual(q, { 'a|g': 4, 'b|g': 4 });
});

// ---- handler: regions, caps, admission ----
const caps = (body) => JSON.parse(body).summary;

test('legacy string types + region still launches one fleet', async () => {
  const m = makeDeps();
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 200);
  assert.equal(m.fleets.length, 1);
  assert.equal(caps(res.body).launched.length, 1);
});

test('object types launch in their own regions and tag MaxCost=perInstanceCap', async () => {
  const regionsSeen = [];
  const m = makeDeps();
  m.deps.ec2Factory = (region) => { regionsSeen.push(region); return m.ec2; };
  m.deps.env.quotas = JSON.stringify({ 'us-east-1': { 'L-3819A6DF': 100 }, 'us-west-2': { 'L-3819A6DF': 100 } });
  const res = await handler(ev({
    types: [{ type: 'g5.xlarge', region: 'us-east-1' }, { type: 'g5.2xlarge', region: 'us-west-2' }],
    totalCap: 30, perInstanceCap: 4,
  }), m.deps);
  assert.equal(res.statusCode, 200);
  const s = caps(res.body);
  assert.equal(s.launched.length, 2);
  assert.equal(m.fleets.length, s.launched.length);
  assert.ok(regionsSeen.includes('us-east-1') && regionsSeen.includes('us-west-2'));
  assert.deepEqual(s.launched.map((x) => x.region).sort(), ['us-east-1', 'us-west-2']);
  for (const f of m.fleets) {
    for (const spec of f.SpotFleetRequestConfig.LaunchSpecifications) {
      const tags = spec.TagSpecifications[0].Tags;
      assert.ok(tags.find((t) => t.Key === 'MaxCost' && t.Value === '4'));
    }
  }
  assert.equal(s.perInstanceCap, 4);
  assert.equal(s.totalCap, 30);
});

test('per-region quota: type in a region with no quota is skipped', async () => {
  const m = makeDeps();
  m.deps.env.quotas = JSON.stringify({ 'us-east-1': { 'L-3819A6DF': 100 }, 'us-west-2': { 'L-3819A6DF': 0 } });
  const res = await handler(ev({ types: [{ type: 'g5.xlarge', region: 'us-east-1' }, { type: 'g5.2xlarge', region: 'us-west-2' }] }), m.deps);
  assert.equal(res.statusCode, 200);
  const s = caps(res.body);
  assert.deepEqual(s.launched.map((x) => x.type), ['g5.xlarge']);
  assert.deepEqual(s.skipped, [{ type: 'g5.2xlarge', reason: 'quota' }]);
  assert.equal(m.fleets.length, 1);
});

test('no caps in request -> defaults $5 per instance / $30 total', async () => {
  const m = makeDeps();
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  const s = caps(res.body);
  assert.equal(s.perInstanceCap, 5);
  assert.equal(s.totalCap, 30);
  const tags = m.fleets[0].SpotFleetRequestConfig.LaunchSpecifications[0].TagSpecifications[0].Tags;
  assert.ok(tags.find((t) => t.Key === 'MaxCost' && t.Value === '5'));
});

test('perInstanceCap cannot exceed benchmarkMaxSpotPrice', async () => {
  const m = makeDeps();
  m.deps.env.benchmarkMaxSpotPrice = '2';
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1', perInstanceCap: 100 }), m.deps);
  assert.equal(caps(res.body).perInstanceCap, 2);
});

test('totalCap cannot exceed benchmarkMaxTotalCap (crafted POST)', async () => {
  const m = makeDeps();
  m.deps.env.benchmarkMaxTotalCap = '50';
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1', totalCap: 1e9 }), m.deps);
  assert.equal(res.statusCode, 200);
  assert.equal(caps(res.body).totalCap, 50);
});

test('totalCap ceiling defaults to 100 when env unset', async () => {
  const m = makeDeps();
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1', totalCap: 1e9 }), m.deps);
  assert.equal(caps(res.body).totalCap, 100);
});

test('env benchmarkDefaultTotalCap / benchmarkDefaultPerInstanceCap overrides apply', async () => {
  const m = makeDeps();
  m.deps.env.benchmarkDefaultTotalCap = '12';
  m.deps.env.benchmarkDefaultPerInstanceCap = '3';
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 200);
  assert.equal(caps(res.body).totalCap, 12);
  assert.equal(caps(res.body).perInstanceCap, 3);
});

test('cheapest-first partial admission under totalCap; fleets == launched', async () => {
  const prices = { 'g5.xlarge': 1, 'g5.2xlarge': 2, 'p5.48xlarge': 4 }; // x0.75h
  const m = makeDeps({ spotPriceFor: async (ec2, type) => prices[type] });
  m.deps.env.quotas = JSON.stringify({ 'us-east-1': { 'L-3819A6DF': 1000, 'L-7212CCBC': 1000 } });
  const res = await handler(ev({ types: ['p5.48xlarge', 'g5.2xlarge', 'g5.xlarge'], region: 'us-east-1', totalCap: 3, perInstanceCap: 5 }), m.deps);
  assert.equal(res.statusCode, 200);
  const s = caps(res.body);
  assert.deepEqual(s.launched.map((x) => x.type), ['g5.xlarge', 'g5.2xlarge']);
  assert.deepEqual(s.skipped, [{ type: 'p5.48xlarge', reason: 'total-cap' }]);
  assert.equal(s.estimatedTotal, 2.25);
  assert.equal(m.fleets.length, s.launched.length);
});

test('backend uses its OWN spot price, ignoring client-supplied price', async () => {
  const m = makeDeps({ spotPriceFor: async () => 100 }); // real price: $75 per run
  const res = await handler(ev({
    types: [{ type: 'g5.xlarge', region: 'us-east-1', price: 0.01, spotPrice: 0.01, estCost: 0.01 }],
    price: 0.01, estCost: 0.01,
  }), m.deps);
  assert.equal(res.statusCode, 400); // nothing admissible
  assert.equal(m.fleets.length, 0);
  assert.equal(m.runs.run1, undefined);
});

test('nothing admitted -> 400 with skipped reasons, no run record', async () => {
  const m = makeDeps();
  m.deps.env.quotas = JSON.stringify({ 'us-east-1': { 'L-3819A6DF': 0 } });
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /quota/);
  assert.equal(m.fleets.length, 0);
});

test('price lookup failure fails closed (skipped price-unavailable)', async () => {
  const m = makeDeps({ spotPriceFor: async (ec2, type) => { if (type === 'g5.2xlarge') throw new Error('x'); return 1; } });
  const res = await handler(ev({ types: ['g5.xlarge', 'g5.2xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(caps(res.body).skipped, [{ type: 'g5.2xlarge', reason: 'price-unavailable' }]);
  assert.equal(m.fleets.length, 1);
});

// --- curated mode lists injected into userdata ---
const MODES_TPL = 'MODES="{{MODES}}" WORDLIST_MODES="{{WORDLIST_MODES}}"';
function settingsFake(map) {
  return async (key) => {
    const v = map[key];
    if (v instanceof Error) throw v;
    return v === undefined ? null : v;
  };
}
async function launchUserdata(readSetting) {
  const m = makeDeps({ readUserdata: () => MODES_TPL, readSetting });
  const res = await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 200);
  return decodeUserData(m.fleets[0].SpotFleetRequestConfig.LaunchSpecifications[0].UserData);
}
const DEFAULT_JOINED = DEFAULT_BENCHMARK_MODES.join(' ');

test('valid admin mask list is injected into {{MODES}}', async () => {
  const ud = await launchUserdata(settingsFake({ benchmarkHashModes: '[1000, 5600]' }));
  assert.equal(ud, 'MODES="1000 5600" WORDLIST_MODES=""');
});

test('empty or malformed mask setting falls back to DEFAULT_BENCHMARK_MODES', async () => {
  for (const raw of ['', 'not a list', '[]', null]) {
    const ud = await launchUserdata(settingsFake({ benchmarkHashModes: raw }));
    assert.equal(ud, `MODES="${DEFAULT_JOINED}" WORDLIST_MODES=""`, 'raw=' + JSON.stringify(raw));
  }
});

test('wordlist override is injected into {{WORDLIST_MODES}}', async () => {
  const ud = await launchUserdata(settingsFake({ benchmarkWordlistModes: '[1000]' }));
  assert.equal(ud, `MODES="${DEFAULT_JOINED}" WORDLIST_MODES="1000"`);
});

test('unset wordlist setting yields empty WORDLIST_MODES', async () => {
  const ud = await launchUserdata(settingsFake({ benchmarkHashModes: '[1000]' }));
  assert.match(ud, /WORDLIST_MODES=""$/);
});

test('readSetting throwing does not fail the launch (default list, empty wordlist)', async () => {
  const ud = await launchUserdata(async () => { throw new Error('ddb down'); });
  assert.equal(ud, `MODES="${DEFAULT_JOINED}" WORDLIST_MODES=""`);
});

// --- Task 2: makeFleetReconciler ------------------------------------------------------

// Build a fake ec2 whose describeSpotFleetRequests returns configs for the given state map
// { fleetId: { state, activityStatus } }. Records each call's SpotFleetRequestIds.
function fakeFleetEc2(stateMap, { throws = false } = {}) {
  const calls = [];
  return {
    calls,
    describeSpotFleetRequests: (p) => ({ promise: async () => {
      calls.push(p.SpotFleetRequestIds);
      if (throws) throw new Error('throttled');
      const configs = (p.SpotFleetRequestIds || [])
        .filter((id) => stateMap[id])
        .map((id) => ({ SpotFleetRequestId: id, SpotFleetRequestState: stateMap[id].state, ActivityStatus: stateMap[id].activityStatus }));
      return { SpotFleetRequestConfigs: configs };
    } }),
  };
}

test('makeFleetReconciler: all fleets cancelled → allTerminal true', async () => {
  const ec2 = fakeFleetEc2({ 'sfr-1': { state: 'cancelled' }, 'sfr-2': { state: 'cancelled_terminating' } });
  const reconcile = makeFleetReconciler(() => ec2);
  const r = await reconcile([
    { type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' },
    { type: 'g4dn.xlarge', region: 'us-east-1', fleetId: 'sfr-2' },
  ]);
  assert.equal(r.allTerminal, true);
  assert.equal(r.fleets.length, 2);
  assert.equal(r.fleets[0].state, 'cancelled');
});

test('makeFleetReconciler: one active one cancelled → allTerminal false, fleets reflect both', async () => {
  const ec2 = fakeFleetEc2({ 'sfr-1': { state: 'active', activityStatus: 'fulfilled' }, 'sfr-2': { state: 'cancelled' } });
  const reconcile = makeFleetReconciler(() => ec2);
  const r = await reconcile([
    { type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' },
    { type: 'g4dn.xlarge', region: 'us-east-1', fleetId: 'sfr-2' },
  ]);
  assert.equal(r.allTerminal, false);
  assert.equal(r.fleets[0].state, 'active');
  assert.equal(r.fleets[0].activityStatus, 'fulfilled');
});

test('makeFleetReconciler: fleet absent from response → treated terminal (deleted)', async () => {
  const ec2 = fakeFleetEc2({ 'sfr-1': { state: 'cancelled' } }); // sfr-2 absent
  const reconcile = makeFleetReconciler(() => ec2);
  const r = await reconcile([
    { type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' },
    { type: 'g4dn.xlarge', region: 'us-east-1', fleetId: 'sfr-2' },
  ]);
  const sfr2 = r.fleets.find((f) => f.fleetId === 'sfr-2');
  assert.equal(sfr2.state, 'deleted');
  assert.equal(sfr2.activityStatus, null);
  assert.equal(r.allTerminal, true); // both terminal (cancelled + deleted)
});

test('makeFleetReconciler: cancelled_running is NOT terminal (its instance may still run)', async () => {
  // A fleet in cancelled_running is cancelled but its existing instance keeps running — it
  // may still be benchmarking and about to self-report. Treating it terminal would stale the
  // run and let a new launch race the still-live instance (double spend). It must keep the
  // run active (allTerminal false) while still appearing in the fleets detail.
  const ec2 = fakeFleetEc2({ 'sfr-1': { state: 'cancelled_running', activityStatus: 'fulfilled' } });
  const reconcile = makeFleetReconciler(() => ec2);
  const r = await reconcile([{ type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' }]);
  assert.equal(r.allTerminal, false);
  assert.equal(r.fleets[0].state, 'cancelled_running');
});

test('makeFleetReconciler: describe throws → returns null (fail open)', async () => {
  const ec2 = fakeFleetEc2({}, { throws: true });
  const reconcile = makeFleetReconciler(() => ec2);
  const r = await reconcile([{ type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' }]);
  assert.equal(r, null);
});

test('makeFleetReconciler: batches fleet IDs by region into one describe per region', async () => {
  const ec2 = fakeFleetEc2({ 'sfr-1': { state: 'active' }, 'sfr-2': { state: 'active' } });
  const reconcile = makeFleetReconciler(() => ec2);
  await reconcile([
    { type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' },
    { type: 'g4dn.xlarge', region: 'us-east-1', fleetId: 'sfr-2' },
  ]);
  assert.equal(ec2.calls.length, 1);
  assert.deepEqual(ec2.calls[0], ['sfr-1', 'sfr-2']);
});

// --- Task 3: fleetIds capture + reconciler wiring -------------------------------------

test('launch captures fleetIds on the run record', async () => {
  const m = makeDeps();
  const res = await handler(ev({ types: ['g5.xlarge', 'g5.2xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(m.runs['run1'].fleetIds, [
    { type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' },
    { type: 'g5.2xlarge', region: 'us-east-1', fleetId: 'sfr-2' },
  ]);
});

test('launch guard passes the reconciler to getActiveRun', async () => {
  const m = makeDeps();
  let passed = 'NOT_CALLED';
  m.store.getActiveRun = async (r) => { passed = r; return null; };
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(typeof passed, 'function', 'handler must pass the fleetReconciler fn to getActiveRun');
});

test('statusHandler passes the reconciler and returns what the store yields', async () => {
  const m = makeDeps();
  let passed = 'NOT_CALLED';
  const enriched = { runId: 'run1', state: 'launched', fleets: [{ fleetId: 'sfr-1', state: 'active' }] };
  m.store.getActiveRun = async (r) => { passed = r; return enriched; };
  const res = await statusHandler({ headers: {} }, m.deps);
  assert.equal(typeof passed, 'function', 'statusHandler must pass the fleetReconciler fn to getActiveRun');
  assert.deepEqual(JSON.parse(res.body).fleets, enriched.fleets);
});

// --- Task 2: stopHandler --------------------------------------------------------------

test('stop cancels the active run fleets and marks it stopped', async () => {
  const m = makeDeps();
  m.setActive({ runId: 'run1', state: 'launched', fleetIds: [{ type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' }] });
  const res = await stopHandler({ headers: {} }, m.deps);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'stopped');
  assert.equal(body.stopped, true);
  assert.deepEqual(body.cancelled, ['sfr-1']);
  assert.deepEqual(body.failed, []);
  assert.equal(m.runs['run1'].state, 'stopped');
  assert.equal(m.cancels.length, 1);
  assert.deepEqual(m.cancels[0], { SpotFleetRequestIds: ['sfr-1'], TerminateInstances: true });
});

test('partial cancel failure still marks stopped and reports failed', async () => {
  const m = makeDeps();
  // Two fleets in DIFFERENT regions so each gets its own cancel call; fail us-east-2.
  m.deps.ec2Factory = (region) => ({
    cancelSpotFleetRequests: (p) => ({ promise: async () => {
      if (region === 'us-east-2') throw new Error('throttled');
      m.cancels.push(p); return {};
    } }),
  });
  m.setActive({ runId: 'run1', state: 'launched', fleetIds: [
    { type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' },
    { type: 'g4dn.xlarge', region: 'us-east-2', fleetId: 'sfr-2' },
  ] });
  const res = await stopHandler({ headers: {} }, m.deps);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'stopped');
  assert.deepEqual(body.cancelled, ['sfr-1']);
  assert.deepEqual(body.failed, ['sfr-2']);
  assert.equal(m.runs['run1'].state, 'stopped', 'run must still be marked stopped despite a failed cancel');
});

test('stop with no active run returns idle no-op', async () => {
  const m = makeDeps();
  m.setActive(null);
  const res = await stopHandler({ headers: {} }, m.deps);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'idle');
  assert.equal(body.stopped, false);
  assert.equal(m.cancels.length, 0);
  assert.equal(m.runs['run1'], undefined, 'no run should be written');
});

test('stop with no fleetIds marks stopped without any cancel call (force clear)', async () => {
  const m = makeDeps();
  m.setActive({ runId: 'run1', state: 'launched' }); // legacy/stuck run, no fleetIds
  const res = await stopHandler({ headers: {} }, m.deps);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'stopped');
  assert.equal(m.cancels.length, 0, 'no fleetIds means nothing to cancel');
  assert.equal(m.runs['run1'].state, 'stopped');
});

// --- Task 3: POST /benchmark/stop dispatch --------------------------------------------

test('POST /benchmark/stop routes to stopHandler', async () => {
  const m = makeDeps();
  m.setActive({ runId: 'run1', state: 'launched', fleetIds: [{ type: 'g5.xlarge', region: 'us-east-1', fleetId: 'sfr-1' }] });
  const res = await handler({ httpMethod: 'POST', path: '/v1/benchmark/stop', body: JSON.stringify({ runId: 'run1' }), headers: {} }, m.deps);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'stopped', 'a POST to /stop must stop, not launch');
  assert.equal(body.stopped, true);
});

test('POST /benchmark (no /stop) still launches', async () => {
  const m = makeDeps();
  const res = await handler({ httpMethod: 'POST', path: '/v1/benchmark', body: JSON.stringify({ types: ['g5.xlarge'], region: 'us-east-1' }), headers: {} }, m.deps);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.runId, 'run1');
  assert.ok(body.summary, 'a plain POST /benchmark must still launch');
});
