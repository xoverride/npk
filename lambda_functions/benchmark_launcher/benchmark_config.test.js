'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_BENCHMARK_MODES, parseModeList } = require('./benchmark_config');

test('default mode list is a non-empty array of non-negative integers', () => {
  assert.ok(Array.isArray(DEFAULT_BENCHMARK_MODES) && DEFAULT_BENCHMARK_MODES.length > 10);
  assert.ok(DEFAULT_BENCHMARK_MODES.every((m) => Number.isInteger(m) && m >= 0));
});

test('default mode list matches the curated list exactly', () => {
  assert.deepStrictEqual(
    [...DEFAULT_BENCHMARK_MODES],
    [
      0, 100, 1000, 1100, 1400, 1700, 1800, 2100, 3200, 5500, 5600, 7400,
      13100, 18200, 19600, 19700, 300, 400, 500, 900, 1450, 1710, 2500, 3000,
      7500, 11600, 13400, 9400, 9600, 10500, 22000, 16800,
    ],
  );
});

test('parses a JSON array string and de-duplicates', () => {
  assert.deepStrictEqual(parseModeList('[1000, 5600, 5600]'), [1000, 5600]);
});

test('parses a JS array with string entries', () => {
  assert.deepStrictEqual(parseModeList([1000, '5600']), [1000, 5600]);
});

test('parses a CSV string preserving order', () => {
  assert.deepStrictEqual(parseModeList('1000, 5600 , 100'), [1000, 5600, 100]);
});

test('empty and missing input returns null', () => {
  assert.strictEqual(parseModeList(''), null);
  assert.strictEqual(parseModeList('   '), null);
  assert.strictEqual(parseModeList(null), null);
  assert.strictEqual(parseModeList(undefined), null);
});

test('malformed input returns null without throwing', () => {
  assert.strictEqual(parseModeList('not json, {}'), null);
  assert.strictEqual(parseModeList('[]'), null);
  assert.strictEqual(parseModeList([-1, 'x']), null);
  assert.strictEqual(parseModeList({}), null);
});

test('malformed JSON falls through to CSV split', () => {
  assert.deepStrictEqual(parseModeList('[1000, 5600'), [5600]);
});

test('rejects non-integers, negatives and empty CSV segments', () => {
  assert.deepStrictEqual(parseModeList('1000,,5600,-3,1.5,abc'), [1000, 5600]);
});

test('zero is a valid mode', () => {
  assert.deepStrictEqual(parseModeList('0, 100'), [0, 100]);
});
