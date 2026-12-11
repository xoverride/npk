'use strict';
// Structure test: execute_campaign's Spot Fleet must resolve its AllocationStrategy via the
// shared resolver keyed by 'campaignAllocationStrategy', not a hard-coded literal. The resolver's
// own behavior (valid/invalid/unset/key-independence) is proven in catalog/allocation_strategy.test.js;
// this pins the WIRING, since the fleet build sits deep inside exports.main behind heavy setup
// (manifest + pricing + DynamoDB) that a behavioral capture test would have to reconstruct wholesale.
// Follows the repo's existing .structure.test.js precedent (templates/benchmark_userdata.structure.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');

test('execute_campaign resolves AllocationStrategy via the shared resolver with the campaign key', () => {
  // Calls the shared module with the campaign-specific env key.
  assert.match(SRC, /allocation_strategy'\)\.allocationStrategy\([^)]*,\s*'campaignAllocationStrategy'\)/,
    "must call allocationStrategy(variables, 'campaignAllocationStrategy') from the shared module");
});

test('execute_campaign no longer hard-codes AllocationStrategy to a string literal', () => {
  // The fleet's AllocationStrategy must be a variable, not a quoted literal like "lowestPrice".
  assert.doesNotMatch(SRC, /AllocationStrategy:\s*["'][^"']+["']/,
    'AllocationStrategy must be the resolved variable, not a hard-coded string');
  // And it must reference the resolved strategy variable.
  assert.match(SRC, /AllocationStrategy:\s*campaignStrategy\b/,
    'the fleet must use the resolved campaignStrategy variable');
});
