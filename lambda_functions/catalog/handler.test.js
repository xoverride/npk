'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { refreshIfStale, handler, getSpotScores } = require('./main');

const g5 = {
  InstanceType: 'g5.xlarge',
  GpuInfo: { Gpus: [{ Manufacturer: 'NVIDIA', Name: 'A10G', Count: 1 }] },
  ProcessorInfo: { SupportedArchitectures: ['x86_64'] },
  VCpuInfo: { DefaultVCpus: 4 },
};

function fakeEc2Factory(calls) {
  return (region) => ({
    describeInstanceTypes: (params) => ({
      promise: async () => {
        calls.push({ region, op: 'types', params });
        if (!params.NextToken) return { InstanceTypes: [g5], NextToken: 'page2' };
        return { InstanceTypes: [] };
      },
    }),
    describeInstanceTypeOfferings: (params) => ({
      promise: async () => {
        calls.push({ region, op: 'offerings', params });
        return { InstanceTypeOfferings: [{ InstanceType: 'g5.xlarge', Location: `${region}a`, LocationType: 'availability-zone' }] };
      },
    }),
  });
}

function fakeStore(initial) {
  const s = { value: initial, puts: [] };
  s.getCatalog = async () => s.value;
  s.putCatalog = async (c) => { s.puts.push(c); s.value = { ...c, lastRefreshed: 1000 }; return s.value; };
  return s;
}

const regions = ['us-east-1'];

test('build sends the GPU-family instance-type filter on every page of both describe calls', async () => {
  const calls = [];
  const ec2Factory = (region) => ({
    describeInstanceTypes: (params) => ({
      promise: async () => {
        calls.push({ op: 'types', params });
        return params.NextToken ? { InstanceTypes: [] } : { InstanceTypes: [g5], NextToken: 'p2' };
      },
    }),
    describeInstanceTypeOfferings: (params) => ({
      promise: async () => {
        calls.push({ op: 'offerings', params });
        return params.NextToken
          ? { InstanceTypeOfferings: [] }
          : { InstanceTypeOfferings: [{ InstanceType: 'g5.xlarge', Location: `${region}a` }], NextToken: 'p2' };
      },
    }),
  });
  await refreshIfStale({ ttlSeconds: 100, ec2Factory, store: fakeStore(null), regions });
  const expected = [{ Name: 'instance-type', Values: ['g*', 'p*'] }];
  for (const op of ['types', 'offerings']) {
    const opCalls = calls.filter((c) => c.op === op);
    assert.equal(opCalls.length, 2, `${op} paginated twice`);
    for (const c of opCalls) assert.deepEqual(c.params.Filters, expected, `${op} page filter`);
    assert.equal(opCalls[1].params.NextToken, 'p2');
  }
});

test('refreshIfStale builds and stores when cache empty', async () => {
  const store = fakeStore(null);
  const calls = [];
  const cat = await refreshIfStale({ ttlSeconds: 100, ec2Factory: fakeEc2Factory(calls), store, regions });
  assert.equal(store.puts.length, 1);
  assert.ok(Object.keys(cat.families).length > 0);
  assert.deepEqual(cat.regions['us-east-1']['g5.xlarge'], ['us-east-1a']);
  assert.ok(calls.some((c) => c.op === 'offerings' && c.params.LocationType === 'availability-zone'));
  assert.ok(calls.some((c) => c.op === 'types' && c.params.NextToken === 'page2'));
});

test('refreshIfStale returns cache when fresh and not forced', async () => {
  const cached = { schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: 1000 };
  const store = fakeStore(cached);
  const ec2Factory = () => { throw new Error('ec2 must not be called'); };
  const cat = await refreshIfStale({ ttlSeconds: 100, ec2Factory, store, regions, now: 1050 });
  assert.equal(cat, cached);
  assert.equal(store.puts.length, 0);
});

test('refreshIfStale rebuilds when stale', async () => {
  const store = fakeStore({ schemaVersion: 1, families: {}, regions: {}, lastRefreshed: 1000 });
  const calls = [];
  await refreshIfStale({ ttlSeconds: 100, ec2Factory: fakeEc2Factory(calls), store, regions, now: 2000 });
  assert.equal(store.puts.length, 1);
  assert.ok(calls.length > 0);
});

test('refreshIfStale rebuilds when force=true bypasses the TTL (cooldown disabled)', async () => {
  const store = fakeStore({ schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: 1000 });
  const calls = [];
  // forceCooldownSeconds: 0 isolates the TTL-bypass from the force cooldown.
  const cat = await refreshIfStale({ force: true, ttlSeconds: 100, forceCooldownSeconds: 0, ec2Factory: fakeEc2Factory(calls), store, regions, now: 1010 });
  assert.ok(calls.length > 0);
  assert.equal(store.puts.length, 1);
  assert.ok(cat.families['NVIDIA A10G']);
});

test('refreshIfStale force=true within the cooldown serves cache (no rebuild)', async () => {
  const store = fakeStore({ schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: 1000 });
  const calls = [];
  // now=1010 is 10s after lastRefreshed; cooldown 60s blocks the forced rebuild.
  const cat = await refreshIfStale({ force: true, ttlSeconds: 100, forceCooldownSeconds: 60, ec2Factory: fakeEc2Factory(calls), store, regions, now: 1010 });
  assert.equal(calls.length, 0);
  assert.equal(store.puts.length, 0);
  assert.equal(cat.lastRefreshed, 1000);
});

test('handler returns 200 with catalog json on empty cache (build-through)', async () => {
  const store = fakeStore(null);
  const res = await handler({ queryStringParameters: null }, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.ok(Object.keys(JSON.parse(res.body).families).length > 0);
});

test('handler ?force=1 within the cooldown serves cache without rebuilding', async () => {
  // Cache refreshed just now; force must NOT stampede a rebuild inside the cooldown.
  const store = fakeStore({ schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: Math.floor(Date.now() / 1000) });
  const calls = [];
  const res = await handler({ queryStringParameters: { force: '1' } }, { store, ec2Factory: fakeEc2Factory(calls), regions });
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 0);
});

test('handler ?force=1 rebuilds once the cooldown has elapsed', async () => {
  // Cache older than the cooldown; force rebuilds.
  const store = fakeStore({ schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: Math.floor(Date.now() / 1000) - 120 });
  const calls = [];
  const res = await handler(
    { queryStringParameters: { force: '1' } },
    { store, ec2Factory: fakeEc2Factory(calls), regions, forceCooldownSeconds: 60 }
  );
  assert.equal(res.statusCode, 200);
  assert.ok(calls.length > 0);
});

test('handler returns 500 on failure', async (t) => {
  t.mock.method(console, 'error', () => {});
  const store = { getCatalog: async () => { throw new Error('boom'); }, putCatalog: async () => {} };
  const res = await handler({}, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.statusCode, 500);
});

test('handler echoes an allowed Origin as Access-Control-Allow-Origin', async () => {
  process.env.www_dns_names = 'npk.example.com';
  const store = fakeStore(null);
  const event = { queryStringParameters: null, headers: { origin: 'https://npk.example.com' } };
  const res = await handler(event, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://npk.example.com');
  delete process.env.www_dns_names;
});

test('handler omits CORS header for a disallowed Origin', async (t) => {
  t.mock.method(console, 'log', () => {});
  process.env.www_dns_names = 'npk.example.com';
  const store = fakeStore(null);
  const event = { queryStringParameters: null, headers: { origin: 'https://evil.example.com' } };
  const res = await handler(event, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  delete process.env.www_dns_names;
});

test('handler sets no CORS header when there is no Origin (keeps Content-Type)', async () => {
  const store = fakeStore(null);
  const res = await handler({ queryStringParameters: null }, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
});

test('refreshIfStale returns stored value including lastRefreshed on build', async () => {
  const store = fakeStore(null);
  const cat = await refreshIfStale({ ec2Factory: fakeEc2Factory([]), store, regions });
  assert.equal(cat.lastRefreshed, 1000);
});

test('build skips a failing region and uses the good one', async (t) => {
  t.mock.method(console, 'error', () => {});
  const good = fakeEc2Factory([]);
  const ec2Factory = (r) => (r === 'bad-1' ? {
    describeInstanceTypes: () => ({ promise: async () => { throw new Error('throttled'); } }),
    describeInstanceTypeOfferings: () => ({ promise: async () => ({ InstanceTypeOfferings: [] }) }),
  } : good(r));
  const store = fakeStore(null);
  const cat = await refreshIfStale({ ec2Factory, store, regions: ['bad-1', 'us-east-1'] });
  assert.ok(cat.families['NVIDIA A10G']);
  assert.ok(cat.regions['us-east-1']);
  assert.equal(cat.regions['bad-1'], undefined);
});

test('stale cache is served when the rebuild throws', async (t) => {
  t.mock.method(console, 'error', () => {});
  const stale = { schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: 1 };
  const store = fakeStore(stale);
  const ec2Factory = () => { throw new Error('ec2 down'); };
  const cat = await refreshIfStale({ ttlSeconds: 100, ec2Factory, store, regions, now: 5000 });
  assert.equal(cat, stale);
  assert.equal(store.puts.length, 0);
});

test('build failure with no cache propagates', async (t) => {
  t.mock.method(console, 'error', () => {});
  const ec2Factory = () => { throw new Error('ec2 down'); };
  await assert.rejects(refreshIfStale({ ec2Factory, store: fakeStore(null), regions }));
});

test('empty region list throws (no cache) and falls back to stale cache', async () => {
  await assert.rejects(refreshIfStale({ ec2Factory: fakeEc2Factory([]), store: fakeStore(null), regions: [] }), /No regions/);
  const stale = { schemaVersion: 1, families: {}, regions: {}, lastRefreshed: 1 };
  const prev = console.error;
  console.error = () => {};
  try {
    const cat = await refreshIfStale({ ttlSeconds: 1, ec2Factory: fakeEc2Factory([]), store: fakeStore(stale), regions: [], now: 9999 });
    assert.equal(cat, stale);
  } finally {
    console.error = prev;
  }
});

test('handler catalogTtl unset or NaN falls back to 86400', async () => {
  const saved = process.env.catalogTtl;
  try {
    for (const v of [undefined, 'abc']) {
      if (v === undefined) delete process.env.catalogTtl; else process.env.catalogTtl = v;
      // 50000s old: fresh under 86400, stale under any tiny/NaN-derived ttl
      const lastRefreshed = Math.floor(Date.now() / 1000) - 50000;
      const store = fakeStore({ schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed });
      const calls = [];
      const res = await handler({}, { store, ec2Factory: fakeEc2Factory(calls), regions });
      assert.equal(res.statusCode, 200);
      assert.equal(calls.length, 0, `no rebuild for catalogTtl=${v}`);
    }
  } finally {
    if (saved === undefined) delete process.env.catalogTtl; else process.env.catalogTtl = saved;
  }
});

test('handler merges per-instance speeds into the 200 body', async () => {
  const store = fakeStore(null);
  const speeds = { 'g5.xlarge': { '1000': 12345 } };
  const res = await handler({ queryStringParameters: null }, {
    store, ec2Factory: fakeEc2Factory([]), regions, listSpeeds: async () => speeds,
  });
  assert.equal(res.statusCode, 200);
  const families = JSON.parse(res.body).families;
  const withSpeeds = Object.values(families).filter((f) => f.speeds);
  assert.equal(withSpeeds.length, 1);
  assert.deepEqual(withSpeeds[0].speeds, speeds);
});

test('handler still returns 200 with the hardware catalog when listSpeeds throws', async (t) => {
  t.mock.method(console, 'error', () => {});
  const store = fakeStore(null);
  const res = await handler({ queryStringParameters: null }, {
    store, ec2Factory: fakeEc2Factory([]), regions,
    listSpeeds: async () => { throw new Error('AccessDeniedException: dynamodb:Scan'); },
  });
  assert.equal(res.statusCode, 200);
  const families = JSON.parse(res.body).families;
  assert.ok(Object.keys(families).length > 0);
  assert.ok(Object.values(families).every((f) => f.speeds === undefined));
});

// --- Task 1: spot placement scores ---------------------------------------------------

// Fake EC2 modeling the REAL getSpotPlacementScores: the API scores the request as a
// whole and returns ONE region/AZ entry with NO InstanceType field. To get a per-type
// score the caller must issue one call per instance type. This fake enforces that —
// it asserts a single-type request and returns one { Region, Score } entry (no
// InstanceType), exactly as AWS does. `scoreByType` sets each type's score; a type
// mapped to null returns an empty SpotPlacementScores (AWS gave no score).
function fakeScoreEc2(opts) {
  const o = opts || {};
  return () => (region) => ({
    getSpotPlacementScores: (params) => ({
      promise: async () => {
        const types = params.InstanceTypes || [];
        if (o.calls) o.calls.push({ region, types });
        if (o.throws) throw new Error('throttled');
        assert.equal(types.length, 1, 'real getSpotPlacementScores must be called one type at a time');
        const t = types[0];
        const score = o.scoreByType ? o.scoreByType[t] : 7;
        if (score === undefined || score === null) return { SpotPlacementScores: [] };
        // NOTE: real response entries have NO InstanceType field.
        return { SpotPlacementScores: [{ Region: params.RegionNames[0], Score: score }] };
      },
    }),
  });
}

test('getSpotScores returns a distinct per-type score (one EC2 call per type)', async () => {
  const calls = [];
  const ec2Factory = fakeScoreEc2({ calls, scoreByType: { 'g5.xlarge': 9, 'g6f.large': 1 } })();
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge', 'g6f.large'] });
  assert.equal(r.region, 'us-east-1');
  assert.equal(typeof r.fetchedAt, 'number');
  assert.equal(r.scores['g5.xlarge'], 9);
  assert.equal(r.scores['g6f.large'], 1, 'g6f.large must keep its OWN low score, not a blended one');
  assert.equal(calls.length, 2, 'one call per type');
  assert.equal(r.error, undefined);
});

test('getSpotScores on EC2 error leaves scores empty and never throws', async () => {
  // Per-type errors are isolated: every type's call throwing → every type unscored,
  // empty map, no rejection. (No top-level `error` — that is only for a catastrophic
  // non-per-type failure.)
  const ec2Factory = fakeScoreEc2({ throws: true })();
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge'] });
  assert.deepEqual(r.scores, {});
  assert.equal(r.region, 'us-east-1');
  assert.equal(typeof r.fetchedAt, 'number');
});

test('getSpotScores leaves an unscored type absent (UI renders —, not 0/NaN)', async () => {
  const ec2Factory = fakeScoreEc2({ scoreByType: { 'g5.xlarge': 8, 'g6f.large': null } })(); // g6f returns no score
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge', 'g6f.large'] });
  assert.equal(r.scores['g5.xlarge'], 8);
  assert.ok(!('g6f.large' in r.scores), 'unscored type must be absent, not 0/NaN');
});

test('getSpotScores tolerates one type failing without losing the others', async () => {
  // One type's call throws; the others still resolve. (Per-type isolation.)
  const ec2Factory = (region) => ({
    getSpotPlacementScores: (params) => ({
      promise: async () => {
        const t = params.InstanceTypes[0];
        if (t === 'bad.type') throw new Error('throttled');
        return { SpotPlacementScores: [{ Region: params.RegionNames[0], Score: 5 }] };
      },
    }),
  });
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['good.type', 'bad.type'] });
  assert.equal(r.scores['good.type'], 5);
  assert.ok(!('bad.type' in r.scores), 'a failed per-type call drops only that type');
});

test('handler GET /catalog/spot-scores returns the scores shape', async () => {
  const store = fakeStore(null);
  const res = await handler(
    { path: '/v1/catalog/spot-scores', httpMethod: 'GET', queryStringParameters: null, headers: {} },
    { store, ec2Factory: fakeEc2Factory([]), scoreEc2Factory: fakeScoreEc2({})(), regions }
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.ok(body.scores, 'body has scores');
  assert.equal(body.region, 'us-east-1');
  // g5.xlarge comes from the catalog build fake; it should be scored.
  assert.equal(body.scores['g5.xlarge'], 7);
});

test('handler GET /catalog (no /spot-scores) still returns the catalog', async () => {
  const store = fakeStore(null);
  const res = await handler({ path: '/v1/catalog', httpMethod: 'GET', queryStringParameters: null }, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.statusCode, 200);
  assert.ok(Object.keys(JSON.parse(res.body).families).length > 0);
});

