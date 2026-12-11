'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { allocationStrategy, ALLOCATION_STRATEGIES, DEFAULT_ALLOCATION_STRATEGY } = require('./allocation_strategy');

test('valid value passes through for the given key', () => {
  assert.equal(allocationStrategy({ campaignAllocationStrategy: 'price-capacity-optimized' }, 'campaignAllocationStrategy'), 'price-capacity-optimized');
  assert.equal(allocationStrategy({ benchmarkAllocationStrategy: 'capacity-optimized' }, 'benchmarkAllocationStrategy'), 'capacity-optimized');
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
  assert.equal(allocationStrategy(env, 'benchmarkAllocationStrategy'), 'capacity-optimized');
  assert.equal(allocationStrategy(env, 'campaignAllocationStrategy'), 'price-capacity-optimized');
});

test('exports the allowlist and default', () => {
  assert.ok(ALLOCATION_STRATEGIES.has('lowestPrice') && ALLOCATION_STRATEGIES.has('price-capacity-optimized') && ALLOCATION_STRATEGIES.has('capacity-optimized'));
  assert.equal(DEFAULT_ALLOCATION_STRATEGY, 'lowestPrice');
});
