'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeFleetReconciler, TERMINAL_FLEET_STATES } = require('./fleet_reconciler');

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

test('TERMINAL_FLEET_STATES is the exact shared set', () => {
  assert.deepEqual([...TERMINAL_FLEET_STATES].sort(), ['cancelled', 'cancelled_terminating', 'deleted']);
});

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

// The capacity-starved case from run 3440bb2b: active fleet, 0 instances, activityStatus:error.
// Must count as NOT terminal (still trying), so the parser gate treats it as "still running".
test('makeFleetReconciler: active fleet with activityStatus error → allTerminal false', async () => {
  const ec2 = fakeFleetEc2({ 'sfr-1': { state: 'active', activityStatus: 'error' } });
  const reconcile = makeFleetReconciler(() => ec2);
  const r = await reconcile([{ type: 'g6e.xlarge', region: 'us-east-2', fleetId: 'sfr-1' }]);
  assert.equal(r.allTerminal, false);
  assert.equal(r.fleets[0].state, 'active');
  assert.equal(r.fleets[0].activityStatus, 'error');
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
