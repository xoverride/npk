const t = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const FIX = path.join(__dirname, '../../tools/benchmarking');
const { parseMask, parseWordlist, toPerGpu, parseBenchmark } = require('./parser');

const rel = (a, b) => Math.abs(a - b) / b;

t.test('parseMask matches the static A10G mask table for a single-GPU g5 fixture', () => {
  const out = parseMask(fs.readFileSync(path.join(FIX, 'g5-benchmarks-7.0.0.txt'), 'utf8'));
  assert.ok(rel(out['0'], 62709000000) < 0.01);
});

t.test('parseWordlist matches the static A10G wordlist table for w-g5 fixture', () => {
  const out = parseWordlist(fs.readFileSync(path.join(FIX, 'w-g5-benchmarks-7.0.0.txt'), 'utf8'));
  assert.ok(rel(out['0'], 19020500000) < 0.01);
});

t.test('parseWordlist converts kH/s units', () => {
  const out = parseWordlist(fs.readFileSync(path.join(FIX, 'w-g5-benchmarks-7.0.0.txt'), 'utf8'));
  assert.ok(rel(out['10000'], 174800) < 0.01);
});

t.test('toPerGpu divides a summed multi-GPU result by gpuCount', () => {
  assert.equal(toPerGpu({ '0': 8e9 }, 8)['0'], 1e9);
});

t.test('parseMask drops a truncated entry with no parseable Speed line', () => {
  const out = parseMask('hashcat (v7.0.0)\n\n-------------------\n* Hash-Mode 0 (MD5)\n* Hash-Mode 100 (SHA1)\nSpeed.#01........: 11830.2 MH/s (68ms)\n');
  assert.equal(out['0'], undefined);
  assert.ok(out['100'] > 0);
});

t.test('parseWordlist drops a truncated entry with no parseable Speed line', () => {
  const out = parseWordlist('Hash.Mode........: 0 (MD5)\nHash.Mode........: 100 (SHA1)\nSpeed.#01........: 5 GH/s (1ms)\n');
  assert.equal(out['0'], undefined);
  assert.equal(out['100'], 5e9);
});

t.test('multi-device chunk averages all Speed lines, then toPerGpu halves it', () => {
  const mask = '* Hash-Mode 0 (MD5)\n-------------------\n\nSpeed.#01........: 10.0 GH/s (1ms)\nSpeed.#02........: 20.0 GH/s (1ms)\n';
  const wl = 'Hash.Mode........: 0 (MD5)\nSpeed.#01........: 10.0 GH/s (1ms)\nSpeed.#02........: 20.0 GH/s (1ms)\n';
  assert.equal(parseMask(mask)['0'], 15e9);
  assert.equal(parseWordlist(wl)['0'], 15e9);
  assert.equal(toPerGpu(parseMask(mask), 2)['0'], 7.5e9);
});

t.test('parseBenchmark extracts hashcatVersion from the mask header', () => {
  const out = parseBenchmark('hashcat (v7.0.0) starting\n-------------------\n* Hash-Mode 0 (MD5)\nSpeed.#01........: 100 H/s \n', '', 1);
  assert.equal(out.hashcatVersion, '7.0.0');
  assert.equal(out.mask['0'], 100);
  assert.deepEqual(out.wordlist, {});
});

t.test('parseBenchmark returns null hashcatVersion when absent and applies toPerGpu', () => {
  const out = parseBenchmark('', 'Hash.Mode........: 0 (MD5)\nSpeed.#01........: 8 GH/s (1ms)\n', 4);
  assert.equal(out.hashcatVersion, null);
  assert.equal(out.wordlist['0'], 2e9);
});
