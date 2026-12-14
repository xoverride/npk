'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { allocationStrategy, ALLOCATION_STRATEGIES, DEFAULT_ALLOCATION_STRATEGY } = require('./allocation_strategy');

test('operator-friendly hyphenated input maps to the Spot Fleet camelCase API enum', () => {
  // requestSpotFleet (legacy Spot Fleet API, which NPK uses) accepts ONLY camelCase:
  // [priceCapacityOptimized, capacityOptimized, diversified, lowestPrice, capacityOptimizedPrioritized].
  // Operators may set the AWS-doc hyphenated form; the resolver must translate it.
  assert.equal(allocationStrategy({ campaignAllocationStrategy: 'price-capacity-optimized' }, 'campaignAllocationStrategy'), 'priceCapacityOptimized');
  assert.equal(allocationStrategy({ benchmarkAllocationStrategy: 'capacity-optimized' }, 'benchmarkAllocationStrategy'), 'capacityOptimized');
});

test('camelCase API values pass through unchanged', () => {
  assert.equal(allocationStrategy({ k: 'priceCapacityOptimized' }, 'k'), 'priceCapacityOptimized');
  assert.equal(allocationStrategy({ k: 'capacityOptimized' }, 'k'), 'capacityOptimized');
  assert.equal(allocationStrategy({ k: 'lowestPrice' }, 'k'), 'lowestPrice');
});

test('unset key -> default lowestPrice', () => {
  assert.equal(allocationStrategy({}, 'campaignAllocationStrategy'), 'lowestPrice');
  assert.equal(allocationStrategy(undefined, 'campaignAllocationStrategy'), 'lowestPrice');
});

test('invalid or wrong-case -> default lowestPrice', () => {
  assert.equal(allocationStrategy({ k: 'cheapest' }, 'k'), 'lowestPrice');
  assert.equal(allocationStrategy({ k: 'lowest-price' }, 'k'), 'lowestPrice');
  assert.equal(allocationStrategy({ k: '' }, 'k'), 'lowestPrice');
});

test('key independence: reads only the named key', () => {
  const env = { benchmarkAllocationStrategy: 'capacity-optimized', campaignAllocationStrategy: 'price-capacity-optimized' };
  assert.equal(allocationStrategy(env, 'benchmarkAllocationStrategy'), 'capacityOptimized');
  assert.equal(allocationStrategy(env, 'campaignAllocationStrategy'), 'priceCapacityOptimized');
});

test('exports the resolved (API-valid) allowlist and default', () => {
  // The allowlist holds the camelCase values actually sent to requestSpotFleet.
  assert.ok(ALLOCATION_STRATEGIES.has('lowestPrice') && ALLOCATION_STRATEGIES.has('priceCapacityOptimized') && ALLOCATION_STRATEGIES.has('capacityOptimized'));
  assert.equal(DEFAULT_ALLOCATION_STRATEGY, 'lowestPrice');
});
