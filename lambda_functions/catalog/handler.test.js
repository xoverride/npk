'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { refreshIfStale, handler } = require('./main');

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
  s.putCatalog = async (c) => { s.puts.push(c); s.value = { ...c, lastRefreshed: 1000 }; };
  return s;
}

const regions = ['us-east-1'];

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

test('refreshIfStale rebuilds when force=true even if fresh', async () => {
  const store = fakeStore({ schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: 1000 });
  const calls = [];
  const cat = await refreshIfStale({ force: true, ttlSeconds: 100, ec2Factory: fakeEc2Factory(calls), store, regions, now: 1010 });
  assert.ok(calls.length > 0);
  assert.equal(store.puts.length, 1);
  assert.ok(cat.families['NVIDIA A10G']);
});

test('handler returns 200 with catalog json on empty cache (build-through)', async () => {
  const store = fakeStore(null);
  const res = await handler({ queryStringParameters: null }, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.statusCode, 200);
  assert.ok(Object.keys(JSON.parse(res.body).families).length > 0);
});

test('handler honors ?force=1', async () => {
  const store = fakeStore({ schemaVersion: 1, families: { x: {} }, regions: {}, lastRefreshed: Math.floor(Date.now() / 1000) });
  const calls = [];
  const res = await handler({ queryStringParameters: { force: '1' } }, { store, ec2Factory: fakeEc2Factory(calls), regions });
  assert.equal(res.statusCode, 200);
  assert.ok(calls.length > 0);
});

test('handler returns 500 on failure', async () => {
  const store = { getCatalog: async () => { throw new Error('boom'); }, putCatalog: async () => {} };
  const res = await handler({}, { store, ec2Factory: fakeEc2Factory([]), regions });
  assert.equal(res.statusCode, 500);
});
