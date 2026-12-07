'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { handler, statusHandler, DEFAULT_MAX_SPOT_PRICE } = require('./main');
const { validateInstanceAndRegion } = require('../create_campaign/validate');

const catalog = {
  families: {
    'NVIDIA A10G': { gpu: 'A10G', architecture: 'x86_64', instances: { 'g5.xlarge': { gpuCount: 1, vcpu: 4 }, 'g5.2xlarge': { gpuCount: 1, vcpu: 8 } } },
    'NVIDIA H100': { gpu: 'H100', architecture: 'x86_64', instances: { 'p5.48xlarge': { gpuCount: 8, vcpu: 192 } } },
  },
  regions: { 'us-east-1': { 'g5.xlarge': ['a'], 'g5.2xlarge': ['a'], 'p5.48xlarge': ['a'] } },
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
  const ec2 = {
    describeImages: () => ({ promise: async () => ({ Images: [{ ImageId: 'ami-old', CreationDate: '2020-01-01' }, { ImageId: 'ami-new', CreationDate: '2024-01-01' }] }) }),
    requestSpotFleet: (p) => ({ promise: async () => { fleets.push(p); return { SpotFleetRequestId: 'sfr-' + fleets.length }; } }),
  };
  return {
    fleets, runs, store, ec2, setActive: (a) => { active = a; },
    deps: {
      store,
      refreshIfStale: async () => catalog,
      validateInstanceAndRegion,
      amiNameFor: (arch) => 'ami-name-' + arch,
      ec2Factory: () => ec2,
      readUserdata: () => 'type={{INSTANCE_TYPE}} prefix={{S3_PREFIX}} region={{REGION}} bucket={{BUCKET}}',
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
  const ud = Buffer.from(cfg.LaunchSpecifications[0].UserData, 'base64').toString();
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

test('fleet request carries a SpotPrice cap, env-overridable', async () => {
  const m = makeDeps();
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m.deps);
  assert.equal(m.fleets[0].SpotFleetRequestConfig.SpotPrice, DEFAULT_MAX_SPOT_PRICE);
  assert.equal(typeof m.fleets[0].SpotFleetRequestConfig.SpotPrice, 'string');
  const m2 = makeDeps();
  m2.deps.env.benchmarkMaxSpotPrice = '7.5';
  await handler(ev({ types: ['g5.xlarge'], region: 'us-east-1' }), m2.deps);
  assert.equal(m2.fleets[0].SpotFleetRequestConfig.SpotPrice, '7.5');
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
