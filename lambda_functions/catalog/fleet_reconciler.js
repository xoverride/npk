'use strict';

// Shared spot-fleet reconciler, used by both benchmark_launcher and benchmark_parser
// (each lambda stages a copy of this file beside its own code at build time). The
// catalog store's getActiveRun(reconcile) calls it to check live spot-fleet state.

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

module.exports = { makeFleetReconciler, TERMINAL_FLEET_STATES };
