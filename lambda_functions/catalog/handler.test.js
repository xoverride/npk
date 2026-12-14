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
  const s = { value: initial, puts: [], scoreCache: {} };
  s.getCatalog = async () => s.value;
  s.putCatalog = async (c) => { s.puts.push(c); s.value = { ...c, lastRefreshed: 1000 }; return s.value; };
  s.getSpotScoreCache = async (key) => (key in s.scoreCache ? s.scoreCache[key] : null);
  s.putSpotScoreCache = async (key, value) => { s.scoreCache[key] = value; return value; };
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

// --- Task 1 (revision): score the SELECTION as one configuration, cached ~1h ---------
//
// AWS limits new request configurations to ~10 per 24h (MaxConfigLimitExceeded, NOT
// increasable), and a multi-type call returns ONE blended region score. So the backend
// scores the operator's SELECTION as ONE configuration (one call, one score) and caches
// each configuration keyed by (sorted types | capacity | region), ~1h TTL, non-empty only.

// Fake EC2 modeling the REAL getSpotPlacementScores: scores the WHOLE request and returns
// ONE { Region, Score } entry (no InstanceType). `score` is the blended score it returns;
// `score: null` models AWS returning no score (empty SpotPlacementScores).
function fakeScoreEc2(opts) {
  const o = opts || {};
  return () => (region) => ({
    getSpotPlacementScores: (params) => ({
      promise: async () => {
        if (o.calls) o.calls.push({ region, types: params.InstanceTypes });
        if (o.throws) throw new Error('throttled');
        const score = o.score === undefined ? 7 : o.score;
        if (score === null) return { SpotPlacementScores: [] };
        return { SpotPlacementScores: [{ Region: params.RegionNames[0], Score: score }] };
      },
    }),
  });
}

// Minimal in-memory store with just the spot-score cache helpers.
function fakeScoreStore(seed) {
  const cache = Object.assign({}, seed);
  return {
    putCalls: [],
    async getSpotScoreCache(key) { return key in cache ? cache[key] : null; },
    async putSpotScoreCache(key, value) { this.putCalls.push({ key, value }); cache[key] = value; return value; },
  };
}

test('getSpotScores scores the selected set as ONE call and returns one blended score', async () => {
  const calls = [];
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2({ calls, score: 6 })();
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge', 'g6f.large'], store, now: () => 1000 });
  assert.equal(r.region, 'us-east-1');
  assert.equal(typeof r.fetchedAt, 'number');
  assert.deepEqual(r.types.slice().sort(), ['g5.xlarge', 'g6f.large']);
  assert.equal(r.score, 6, 'one blended score for the whole selection');
  assert.equal(calls.length, 1, 'exactly ONE getSpotPlacementScores call for the set (config-limit safe)');
  assert.equal(calls[0].types.length, 2, 'both types in the single call');
  assert.equal(r.error, undefined);
});

test('getSpotScores serves a cached configuration within TTL without calling EC2', async () => {
  const calls = [];
  // Cache seeded for the sorted-key of this selection, fresh (cachedAt 1000, now 1500, ttl 3600).
  const store = fakeScoreStore({ 'g5.xlarge,g6f.large|1|us-east-1': { score: 4, cachedAt: 1000 } });
  const ec2Factory = fakeScoreEc2({ calls, score: 9 })();
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g6f.large', 'g5.xlarge'], store, now: () => 1500, ttlSeconds: 3600 });
  assert.equal(r.score, 4, 'served from cache');
  assert.equal(calls.length, 0, 'no EC2 call on a cache hit (config-limit safety)');
});

test('getSpotScores refetches once the cached configuration is past TTL', async () => {
  const calls = [];
  const store = fakeScoreStore({ 'g5.xlarge|1|us-east-1': { score: 4, cachedAt: 1000 } });
  const ec2Factory = fakeScoreEc2({ calls, score: 9 })();
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge'], store, now: () => 1000 + 3601, ttlSeconds: 3600 });
  assert.equal(r.score, 9, 'stale cache is refreshed');
  assert.equal(calls.length, 1, 'one fresh call after TTL');
});

test('getSpotScores caches a non-empty result', async () => {
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2({ score: 8 })();
  await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge'], store, now: () => 2000 });
  assert.equal(store.putCalls.length, 1, 'non-empty score is cached');
  assert.equal(store.putCalls[0].key, 'g5.xlarge|1|us-east-1');
  assert.equal(store.putCalls[0].value.score, 8);
});

test('getSpotScores does NOT cache an empty result (a throttle must not poison the TTL)', async () => {
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2({ score: null })(); // AWS returned no score
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge'], store, now: () => 2000 });
  assert.equal(r.score, null);
  assert.equal(store.putCalls.length, 0, 'empty result is not cached');
});

test('getSpotScores on EC2 error returns score null + error string, never throws, not cached', async () => {
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2({ throws: true })();
  const r = await getSpotScores({ ec2Factory, region: 'us-east-1', instanceTypes: ['g5.xlarge'], store, now: () => 2000 });
  assert.equal(r.score, null);
  assert.equal(typeof r.error, 'string');
  assert.equal(store.putCalls.length, 0, 'errors are not cached');
});

test('handler GET /catalog/spot-scores?types=a,b scores that selection', async () => {
  const store = fakeStore(null);
  const res = await handler(
    { path: '/v1/catalog/spot-scores', httpMethod: 'GET', queryStringParameters: { types: 'g5.xlarge,g6f.large' }, headers: {} },
    { store, ec2Factory: fakeEc2Factory([]), scoreEc2Factory: fakeScoreEc2({ score: 5 })(), regions }
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.region, 'us-east-1');
  assert.equal(body.score, 5, 'the selection gets one blended score');
  assert.deepEqual(body.types.slice().sort(), ['g5.xlarge', 'g6f.large']);
});

test('handler GET /catalog/spot-scores with no types returns score null and calls no EC2', async () => {
  const store = fakeStore(null);
  const calls = [];
  const res = await handler(
    { path: '/v1/catalog/spot-scores', httpMethod: 'GET', queryStringParameters: null, headers: {} },
    { store, ec2Factory: fakeEc2Factory([]), scoreEc2Factory: fakeScoreEc2({ calls, score: 5 })(), regions }
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.score, null, 'nothing selected → no score');
  assert.equal(calls.length, 0, 'no selection → no EC2 call');
});

test('handler GET /catalog (no /spot-scores) still returns the catalog', async () => {
  const store = fakeStore(null);
  const res = await handler({ path: '/v1/catalog', httpMethod: 'GET', queryStringParameters: null }, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.statusCode, 200);
  assert.ok(Object.keys(JSON.parse(res.body).families).length > 0);
});

// --- Task 1: per-type, multi-region scoring (best region) --------------------------
// Fake EC2 modeling getSpotPlacementScores scored for ONE type across MANY regions:
// AWS returns one { Region, Score } entry per RegionNames entry. `perRegion` maps a
// region to its score; a region absent from the map (or mapped to null) is omitted,
// modeling AWS returning no score for that region.
function fakeScoreEc2Multi(opts) {
  const o = opts || {};
  return () => (region) => ({
    getSpotPlacementScores: (params) => ({
      promise: async () => {
        if (o.calls) o.calls.push({ region, types: params.InstanceTypes, regionNames: params.RegionNames });
        if (o.throws) throw new Error('throttled');
        const perRegion = o.perRegion || {};
        const scores = (params.RegionNames || [])
          .map((r) => ({ Region: r, Score: perRegion[r] }))
          .filter((e) => typeof e.Score === 'number');
        return { SpotPlacementScores: scores };
      },
    }),
  });
}

test('getSpotScores (per-type) scores ONE type across N regions in ONE call and returns best region', async () => {
  const calls = [];
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2Multi({ calls, perRegion: { 'us-east-1': 3, 'us-west-2': 8, 'eu-central-1': 5 } })();
  const r = await getSpotScores({
    ec2Factory, regions: ['us-east-1', 'us-west-2', 'eu-central-1'], instanceType: 'g6e.xlarge', store, now: () => 1000,
  });
  assert.equal(r.instanceType, 'g6e.xlarge');
  assert.equal(typeof r.fetchedAt, 'number');
  assert.equal(calls.length, 1, 'exactly ONE call for one type across all regions (config-limit safe)');
  assert.deepEqual(calls[0].types, ['g6e.xlarge'], 'single type in the call');
  assert.equal(calls[0].regionNames.length, 3, 'all regions in the single call');
  assert.equal(r.scores.length, 3);
  assert.deepEqual(r.best, { region: 'us-west-2', score: 8 }, 'best = max-scoring region');
  assert.equal(r.error, undefined);
});

test('getSpotScores (per-type) all-null result → best null, no throw', async () => {
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2Multi({ perRegion: {} })(); // AWS returned no scores
  const r = await getSpotScores({ ec2Factory, regions: ['us-east-1', 'us-west-2'], instanceType: 'g6e.xlarge', store, now: () => 1000 });
  assert.deepEqual(r.scores, []);
  assert.equal(r.best, null);
  assert.equal(store.putCalls.length, 0, 'an empty result is not cached');
});

test('getSpotScores (per-type) on EC2 error returns best null + error string, never throws, not cached', async () => {
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2Multi({ throws: true })();
  const r = await getSpotScores({ ec2Factory, regions: ['us-east-1', 'us-west-2'], instanceType: 'g6e.xlarge', store, now: () => 2000 });
  assert.equal(r.best, null);
  assert.equal(typeof r.error, 'string');
  assert.equal(store.putCalls.length, 0, 'errors are not cached');
});

test('getSpotScores (per-type) serves a cached (type, regionSet) result within TTL without calling EC2', async () => {
  const calls = [];
  // Key = type | capacity | sorted-region-set.
  const store = fakeScoreStore({
    'g6e.xlarge|1|eu-central-1,us-east-1,us-west-2': { best: { region: 'us-west-2', score: 8 }, scores: [{ region: 'us-west-2', score: 8 }], cachedAt: 1000 },
  });
  const ec2Factory = fakeScoreEc2Multi({ calls, perRegion: { 'us-east-1': 1 } })();
  const r = await getSpotScores({
    ec2Factory, regions: ['us-west-2', 'us-east-1', 'eu-central-1'], instanceType: 'g6e.xlarge', store, now: () => 1500, ttlSeconds: 3600,
  });
  assert.deepEqual(r.best, { region: 'us-west-2', score: 8 }, 'served from cache');
  assert.equal(calls.length, 0, 'no EC2 call on a cache hit (config-limit safety)');
});

test('getSpotScores (per-type) refetches once the cached (type, regionSet) result is past TTL', async () => {
  const calls = [];
  const store = fakeScoreStore({
    'g6e.xlarge|1|us-east-1': { best: { region: 'us-east-1', score: 2 }, scores: [{ region: 'us-east-1', score: 2 }], cachedAt: 1000 },
  });
  const ec2Factory = fakeScoreEc2Multi({ calls, perRegion: { 'us-east-1': 9 } })();
  const r = await getSpotScores({ ec2Factory, regions: ['us-east-1'], instanceType: 'g6e.xlarge', store, now: () => 1000 + 3601, ttlSeconds: 3600 });
  assert.deepEqual(r.best, { region: 'us-east-1', score: 9 }, 'stale cache refreshed');
  assert.equal(calls.length, 1, 'one fresh call after TTL');
});

test('getSpotScores (per-type) caches a non-empty result under the (type, regionSet) key', async () => {
  const store = fakeScoreStore();
  const ec2Factory = fakeScoreEc2Multi({ perRegion: { 'us-east-1': 4, 'us-west-2': 7 } })();
  await getSpotScores({ ec2Factory, regions: ['us-west-2', 'us-east-1'], instanceType: 'g6e.xlarge', store, now: () => 2000 });
  assert.equal(store.putCalls.length, 1, 'non-empty result is cached');
  assert.equal(store.putCalls[0].key, 'g6e.xlarge|1|us-east-1,us-west-2', 'key = type | capacity | sorted region set');
  assert.deepEqual(store.putCalls[0].value.best, { region: 'us-west-2', score: 7 });
});

test('getSpotScores (per-type) caps RegionNames at 10 (AWS limit)', async () => {
  const calls = [];
  const many = Array.from({ length: 14 }, (_, i) => `r${i}`);
  const ec2Factory = fakeScoreEc2Multi({ calls, perRegion: { r0: 5 } })();
  await getSpotScores({ ec2Factory, regions: many, instanceType: 'g6e.xlarge', store: fakeScoreStore(), now: () => 1000 });
  assert.equal(calls.length, 1, 'still one call');
  assert.ok(calls[0].regionNames.length <= 10, 'no more than 10 regions in the request');
});

