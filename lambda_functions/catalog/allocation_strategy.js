'use strict';
// Shared Spot Fleet allocation-strategy resolver for benchmark + campaign fleets.
//
// NPK launches via the LEGACY requestSpotFleet API, whose allocationStrategy enum is
// camelCase ONLY: [priceCapacityOptimized, capacityOptimized, diversified, lowestPrice,
// capacityOptimizedPrioritized]. The hyphenated 'price-capacity-optimized' form is the
// EC2-Fleet dialect and requestSpotFleet REJECTS it (InvalidParameterValue).
//
// Operators may set either form in npk-settings.json: the AWS-doc hyphenated wording OR
// the API camelCase. This resolver accepts both and always returns the camelCase value
// that requestSpotFleet accepts. Default preserves current behavior; an unknown value
// falls back + warns, never reaching requestSpotFleet. Keyed by env field so callers pick
// benchmark/campaign independently.
// See docs/superpowers/specs/2026-12-11-spot-allocation-strategy-setting-design.md.
const DEFAULT_ALLOCATION_STRATEGY = 'lowestPrice';

// Maps any accepted operator input (hyphenated or camelCase) to the requestSpotFleet enum.
const STRATEGY_ALIASES = new Map([
  ['lowestprice', 'lowestPrice'],
  ['price-capacity-optimized', 'priceCapacityOptimized'],
  ['pricecapacityoptimized', 'priceCapacityOptimized'],
  ['capacity-optimized', 'capacityOptimized'],
  ['capacityoptimized', 'capacityOptimized'],
]);

// The resolved, API-valid values this resolver can emit.
const ALLOCATION_STRATEGIES = new Set(STRATEGY_ALIASES.values());

function allocationStrategy(env, key) {
  const v = env && env[key];
  const resolved = v && STRATEGY_ALIASES.get(String(v).toLowerCase());
  if (resolved) return resolved;
  if (v) console.warn(`allocation_strategy: unknown value "${v}" for ${key}; using ${DEFAULT_ALLOCATION_STRATEGY}`);
  return DEFAULT_ALLOCATION_STRATEGY;
}

module.exports = { allocationStrategy, ALLOCATION_STRATEGIES, DEFAULT_ALLOCATION_STRATEGY };
