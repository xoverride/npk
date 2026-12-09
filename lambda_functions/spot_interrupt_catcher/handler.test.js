'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { main } = require('./main');

function makeHarness(manifestPath, { ssmFails = false } = {}) {
  const calls = { ddb: [], ssm: [] };
  const tags = [{ Key: 'Name', Value: 'x' }];
  if (manifestPath !== undefined) tags.push({ Key: 'ManifestPath', Value: manifestPath });

  const deps = {
    ec2Factory: () => ({
      describeInstances: () => ({ promise: async () => ({ Reservations: [{ Instances: [{ Tags: tags }] }] }) }),
    }),
    ddbFactory: () => ({
      updateItem: (p) => { calls.ddb.push(p); return { promise: async () => ({}) }; },
    }),
    ssmFactory: () => ({
      sendCommand: (p) => {
        calls.ssm.push(p);
        return { promise: async () => { if (ssmFails) throw new Error('ssm down'); return { Command: { CommandId: 'cmd-1' } }; } };
      },
    }),
  };

  const cb = { calls: [] };
  const callback = (...args) => { cb.calls.push(args); return args[0]; };
  const event = {
    'detail-type': 'EC2 Spot Instance Interruption Warning',
    region: 'us-east-1',
    detail: { 'instance-id': 'i-abc', 'instance-action': 'terminate' },
  };
  return { calls, cb, deps, callback, event };
}

test('campaign path intact: marks resumable in DynamoDB and sends SIGUSR1', async () => {
  const h = makeHarness('alice/campaigns/c1');
  await main(h.event, {}, h.callback, h.deps);

  assert.equal(h.calls.ddb.length, 1);
  const upd = h.calls.ddb[0];
  assert.equal(upd.TableName, 'Campaigns');
  assert.deepEqual(upd.Key, { userid: { S: 'alice' }, keyid: { S: 'campaigns:c1' } });
  assert.equal(upd.AttributeUpdates.resumable.Value.BOOL, true);
  assert.equal(upd.AttributeUpdates.interruptedInstance.Value.S, 'i-abc');

  assert.equal(h.calls.ssm.length, 1);
  const cmds = h.calls.ssm[0].Parameters.commands;
  assert.ok(cmds.some((c) => c.includes('pkill -SIGUSR1')));
  assert.ok(!cmds.some((c) => c.includes('flush.sh')));
  assert.deepEqual(h.cb.calls, []);
});

test('benchmark path: sends flush.sh via SSM, no DynamoDB write', async () => {
  const h = makeHarness('benchmarks/g4dn.xlarge');
  await main(h.event, {}, h.callback, h.deps);

  assert.equal(h.calls.ddb.length, 0);
  assert.equal(h.calls.ssm.length, 1);
  const p = h.calls.ssm[0];
  assert.equal(p.DocumentName, 'AWS-RunShellScript');
  assert.deepEqual(p.InstanceIds, ['i-abc']);
  assert.ok(p.Parameters.commands.includes('bash /root/flush.sh'));
  assert.ok(!p.Parameters.commands.some((c) => c.includes('SIGUSR1')));
  assert.equal(p.TimeoutSeconds, 30);
  assert.equal(p.MaxConcurrency, '1');
  assert.equal(p.MaxErrors, '0');
  assert.deepEqual(h.cb.calls, [[null]]);
});

test('benchmark path: SSM failure is swallowed and still succeeds', async () => {
  const h = makeHarness('benchmarks/g4dn.xlarge', { ssmFails: true });
  await main(h.event, {}, h.callback, h.deps);

  assert.equal(h.calls.ddb.length, 0);
  assert.equal(h.calls.ssm.length, 1);
  assert.deepEqual(h.cb.calls, [[null]]);
});

test('invalid ManifestPath: callback with invalid message, no ssm, no ddb', async () => {
  const h = makeHarness('something-else');
  await main(h.event, {}, h.callback, h.deps);

  assert.equal(h.calls.ddb.length, 0);
  assert.equal(h.calls.ssm.length, 0);
  assert.deepEqual(h.cb.calls, [["Instance tag 'ManifestPath' is invalid"]]);
});

test('missing ManifestPath tag: invalid message, no ssm, no ddb', async () => {
  const h = makeHarness(undefined);
  await main(h.event, {}, h.callback, h.deps);

  assert.equal(h.calls.ddb.length, 0);
  assert.equal(h.calls.ssm.length, 0);
  assert.deepEqual(h.cb.calls, [["Instance tag 'ManifestPath' is invalid"]]);
});
