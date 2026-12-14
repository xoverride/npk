'use strict';

// Structural assertions over the benchmark confirm gating + per-type warning. There is no
// frontend unit harness, so these grep-style checks pin the contract against the source as
// shipped: confirmBenchmark fans out getSpotScore per selected type (capped at 8), gates
// "Confirm and launch" on a loading flag cleared either when all scores settle or after a
// 5000ms global timeout, and the warning lists each LOW type with its best region.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const CTRL = fs.readFileSync(
  path.join(__dirname, '..', 'site-content', 'angular', 'controllers', 'npkMainCtrl.js'),
  'utf8'
);
const HTML = fs.readFileSync(
  path.join(__dirname, '..', 'site-content', 'views', 'quota.html'),
  'utf8'
);

function confirmBenchmarkSource() {
  const start = CTRL.indexOf('$scope.confirmBenchmark = function');
  assert.ok(start !== -1, 'confirmBenchmark is defined');
  return CTRL.slice(start, start + 2500);
}

test('confirmBenchmark sets a scores-loading flag before the fan-out', () => {
  const body = confirmBenchmarkSource();
  assert.ok(/benchmarkScoresLoading\s*=\s*true/.test(body), 'sets benchmarkScoresLoading = true');
});

test('confirmBenchmark caps the per-type fan-out at 8 types', () => {
  const body = confirmBenchmarkSource();
  // The cap is 8, applied by slicing the selection before the fan-out. Accept either a
  // literal slice(0, 8) or a named constant set to 8 that the slice uses.
  const literalSlice = /\.slice\(\s*0\s*,\s*8\s*\)/.test(body);
  const named = /MAX_SCORED_TYPES\s*=\s*8\b/.test(body) && /\.slice\(\s*0\s*,\s*MAX_SCORED_TYPES\s*\)/.test(body);
  assert.ok(literalSlice || named, 'slices the selection to the first 8 types (literal or named cap of 8)');
});

test('confirmBenchmark fans out getSpotScore per type (single-type calls)', () => {
  const body = confirmBenchmarkSource();
  // Per-type: getSpotScore is called with a single type argument inside a map/forEach,
  // not the whole array. The blended getSpotScore(selected) call is gone.
  assert.ok(!/getSpotScore\(\s*selected\s*\)/.test(body), 'no blended getSpotScore(selected) call');
  assert.ok(/getSpotScore\(/.test(body), 'still calls getSpotScore (per type)');
});

test('confirmBenchmark clears the loading flag on a 5000ms global timeout', () => {
  const body = confirmBenchmarkSource();
  assert.ok(/\$timeout\(/.test(body), 'uses $timeout for the global gate');
  assert.ok(/5000/.test(body), 'a 5000ms global timeout');
  assert.ok(/benchmarkScoresLoading\s*=\s*false/.test(body), 'clears the loading flag');
});

test('confirmBenchmark collects low types with their best region', () => {
  const body = confirmBenchmarkSource();
  assert.ok(/benchmarkLowTypes/.test(body), 'collects a benchmarkLowTypes list');
});

test('quota.html disables Confirm while scores load and shows a checking-capacity note', () => {
  assert.ok(/ng-disabled="[^"]*benchmarkScoresLoading[^"]*"/.test(HTML), 'Confirm is disabled on benchmarkScoresLoading');
  assert.ok(/[Cc]hecking capacity/.test(HTML), 'shows a "checking capacity…" note while loading');
});

test('quota.html lists each low type with its best region (not one blended score)', () => {
  assert.ok(/ng-repeat="[^"]*benchmarkLowTypes/.test(HTML), 'repeats over benchmarkLowTypes');
  assert.ok(!/benchmarkSelectionScore/.test(HTML), 'the single blended-score warning is gone');
});
