'use strict';

// Structural assertions over pricingSvc.getSpotScore. There is no frontend unit harness,
// so these grep-style checks pin the per-type/best-region contract against the source as
// shipped: getSpotScore takes a single type, calls the per-type endpoint (?type=, raw —
// no encodeURIComponent, which would break the SigV4 signature), reads data.best/data.scores
// (not data.score), and fails SOFT to an object (best: null), never a bare null.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'site-content', 'angular', 'services', 'pricingSvc.js'),
  'utf8'
);

// Isolate the getSpotScore function body so assertions don't match elsewhere in the file.
function getSpotScoreSource() {
  const start = SRC.indexOf('getSpotScore:');
  assert.ok(start !== -1, 'getSpotScore is defined');
  // The function is a service member; take a generous window to its next member.
  return SRC.slice(start, start + 2000);
}

test('getSpotScore calls the per-type endpoint with ?type= (not ?types=)', () => {
  const body = getSpotScoreSource();
  assert.ok(/spot-scores\?type=/.test(body), 'uses the ?type= (single-type) endpoint');
  assert.ok(!/spot-scores\?types=/.test(body), 'no longer uses the blended ?types= endpoint');
});

test('getSpotScore appends the type RAW (no encodeURIComponent call — SigV4 safety)', () => {
  const body = getSpotScoreSource();
  // Guard against an actual call, not the word in an explanatory comment.
  assert.ok(!/encodeURIComponent\s*\(/.test(body), 'does not call encodeURIComponent on the query value');
});

test('getSpotScore reads data.best / data.scores, not data.score', () => {
  const body = getSpotScoreSource();
  assert.ok(/data\.best/.test(body), 'reads data.best from the response');
  assert.ok(/data\.scores/.test(body), 'reads data.scores from the response');
  assert.ok(!/data\.score\b/.test(body), 'no longer reads the blended data.score');
});

test('getSpotScore fails SOFT to an object with best: null (not a bare null)', () => {
  const body = getSpotScoreSource();
  // The .fail() / error path resolves an object carrying best: null, so callers can always
  // read .best without a type check.
  assert.ok(/best:\s*null/.test(body), 'soft-fail resolves { best: null, ... }');
});
