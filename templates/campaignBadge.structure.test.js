'use strict';

// Structural assertions over the campaign spot badge. No frontend unit harness, so these
// grep-style checks pin the contract against the source as shipped: selectInstance stores
// { score, region } (from the per-type best), getSpotScore is called with a single type
// (not an array), spotScoreFor reads .score, and the badge renders the best region.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const CTRL = fs.readFileSync(
  path.join(__dirname, '..', 'site-content', 'angular', 'controllers', 'npkMainCtrl.js'),
  'utf8'
);
const HTML = fs.readFileSync(
  path.join(__dirname, '..', 'site-content', 'views', 'new-campaign.html'),
  'utf8'
);

function selectInstanceSource() {
  const start = CTRL.indexOf('$scope.selectInstance = function');
  assert.ok(start !== -1, 'selectInstance is defined');
  return CTRL.slice(start, start + 1200);
}
function spotScoreForSource() {
  const start = CTRL.indexOf('$scope.spotScoreFor = function');
  assert.ok(start !== -1, 'spotScoreFor is defined');
  return CTRL.slice(start, start + 400);
}

test('selectInstance calls getSpotScore with a single type (not an array)', () => {
  const body = selectInstanceSource();
  assert.ok(!/getSpotScore\(\s*\[/.test(body), 'no array argument to getSpotScore');
  assert.ok(/getSpotScore\(\s*instance\.instanceType\s*\)/.test(body), 'passes the single instance type');
});

test('selectInstance stores { score, region } from the per-type best', () => {
  const body = selectInstanceSource();
  // Stores an object carrying region (and score) from r.best, not a bare number.
  assert.ok(/\.best/.test(body), 'reads the best region/score from the response');
  assert.ok(/region/.test(body), 'stores a region alongside the score');
});

test('spotScoreFor reads the .score off the stored object', () => {
  const body = spotScoreForSource();
  assert.ok(/\.score/.test(body), 'reads .score from the stored { score, region } object');
});

test('new-campaign.html badge renders the best region alongside the score', () => {
  // Scope to the spot badge <span> (identified by the "spot placement score" title), and
  // require a region accessor inside it — not an unrelated cost.region elsewhere.
  const badgeMatch = HTML.match(/<span[^>]*spot placement score[^>]*>[\s\S]*?<\/span>/);
  assert.ok(badgeMatch, 'the spot badge span exists');
  const badge = badgeMatch[0];
  assert.ok(/spotScoreRegion\(|\.region\b/.test(badge), 'badge renders a region for the selected instance');
});
