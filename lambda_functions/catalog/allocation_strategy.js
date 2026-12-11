'use strict';
// Shared Spot Fleet allocation-strategy resolver for benchmark + campaign fleets.
// Exact legacy Spot Fleet casing (camelCase lowestPrice, NOT the EC2-Fleet lowest-price).
// Default preserves current behavior; an unknown value falls back + warns, never reaching
// requestSpotFleet. Keyed by env field so callers pick benchmark/campaign independently.
// See docs/superpowers/specs/2026-12-11-spot-allocation-strategy-setting-design.md.
const ALLOCATION_STRATEGIES = new Set(['lowestPrice', 'price-capacity-optimized', 'capacity-optimized']);
const DEFAULT_ALLOCATION_STRATEGY = 'lowestPrice';

function allocationStrategy(env, key) {
  const v = env && env[key];
  if (ALLOCATION_STRATEGIES.has(v)) return v;
  if (v) console.warn(`allocation_strategy: unknown value "${v}" for ${key}; using ${DEFAULT_ALLOCATION_STRATEGY}`);
  return DEFAULT_ALLOCATION_STRATEGY;
}

module.exports = { allocationStrategy, ALLOCATION_STRATEGIES, DEFAULT_ALLOCATION_STRATEGY };
