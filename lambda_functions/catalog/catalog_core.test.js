const t = require('node:test'); const assert = require('node:assert');
const c = require('./catalog_core');

t.test('quotaCodeFor maps by family prefix', () => {
  assert.equal(c.quotaCodeFor('g5.xlarge'), 'L-3819A6DF');
  assert.equal(c.quotaCodeFor('vt1.3xlarge'), 'L-3819A6DF');
  assert.equal(c.quotaCodeFor('p4d.24xlarge'), 'L-7212CCBC');
  assert.equal(c.quotaCodeFor('m5.large'), undefined);
});

t.test('amiNameFor selects arm64 vs x86 DLAMI', () => {
  assert.match(c.amiNameFor('arm64'), /Deep Learning ARM64 Base AMI with Single CUDA \(Amazon Linux 2023\) \?{8}/);
  assert.match(c.amiNameFor('x86_64'), /^Deep Learning Base AMI with Single CUDA \(Amazon Linux 2023\) \?{8}/);
});

t.test('familyKeyFor joins manufacturer and name', () => {
  assert.equal(c.familyKeyFor({ Manufacturer: 'NVIDIA', Name: 'A10G' }), 'NVIDIA A10G');
});

t.test('isStale compares against ttl', () => {
  assert.equal(c.isStale(1000, 86400, 1000 + 86401), true);
  assert.equal(c.isStale(1000, 86400, 1000 + 10), false);
});

t.test('materialize derives families, counts, arch from DescribeInstanceTypes', () => {
  const types = { 'us-east-1': [{
    InstanceType: 'g5.xlarge',
    ProcessorInfo: { SupportedArchitectures: ['x86_64'] },
    VCpuInfo: { DefaultVCpus: 4 },
    GpuInfo: { Gpus: [{ Manufacturer: 'NVIDIA', Name: 'A10G', Count: 1 }] }
  }]};
  const offerings = { 'us-east-1': { 'g5.xlarge': ['us-east-1a', 'us-east-1b'] } };
  const out = c.materialize(types, offerings);
  assert.equal(out.families['NVIDIA A10G'].architecture, 'x86_64');
  assert.equal(out.families['NVIDIA A10G'].quotaCode, 'L-3819A6DF');
  assert.deepEqual(out.families['NVIDIA A10G'].instances['g5.xlarge'], { gpuCount: 1, vcpu: 4 });
  assert.deepEqual(out.regions['us-east-1']['g5.xlarge'], ['us-east-1a', 'us-east-1b']);
});

t.test('materialize excludes a type with quota but no offerings from regions', () => {
  const types = { 'us-east-1': [{ InstanceType: 'g4ad.xlarge', ProcessorInfo:{SupportedArchitectures:['x86_64']}, VCpuInfo:{DefaultVCpus:4}, GpuInfo:{Gpus:[{Manufacturer:'AMD',Name:'Radeon Pro V520',Count:1}]} }] };
  const offerings = { 'us-east-1': {} }; // not offered anywhere
  const out = c.materialize(types, offerings);
  assert.equal(out.regions['us-east-1']['g4ad.xlarge'], undefined);
});

t.test('materialize keeps a never-seen NVIDIA x86 type', () => {
  const types = { 'us-east-1': [{ InstanceType: 'g9.xlarge', ProcessorInfo:{SupportedArchitectures:['x86_64']}, VCpuInfo:{DefaultVCpus:8}, GpuInfo:{Gpus:[{Manufacturer:'NVIDIA',Name:'B40',Count:1}]} }] };
  const offerings = { 'us-east-1': { 'g9.xlarge': ['us-east-1a'] } };
  const out = c.materialize(types, offerings);
  assert.equal(out.families['NVIDIA B40'].instances['g9.xlarge'].vcpu, 8);
});

t.test('mergeSpeeds attaches per-instance speeds to the owning family', () => {
  const catalog = { schemaVersion: 1, families: {
    'NVIDIA A10G': { gpu: 'A10G', instances: { 'g5.xlarge': { gpuCount: 1, vcpu: 4 } } },
  }, regions: {} };
  const speedsByType = { 'g5.xlarge': { mask: { '0': 6.27e10 }, wordlist: { '0': 1.9e10 }, benchmarkedAt: 1000, hashcatVersion: '7.0.0' } };
  const out = c.mergeSpeeds(catalog, speedsByType);
  assert.deepEqual(out.families['NVIDIA A10G'].speeds['g5.xlarge'].mask['0'], 6.27e10);
  assert.equal(catalog.families['NVIDIA A10G'].speeds, undefined);
});

t.test('mergeSpeeds ignores a speeds item whose instance type is absent from the catalog', () => {
  const catalog = { schemaVersion: 1, families: { 'NVIDIA A10G': { instances: { 'g5.xlarge': { gpuCount: 1, vcpu: 4 } } } }, regions: {} };
  const out = c.mergeSpeeds(catalog, { 'p4d.24xlarge': { mask: { '0': 1 } } });
  assert.equal(out.families['NVIDIA A10G'].speeds, undefined);
});
