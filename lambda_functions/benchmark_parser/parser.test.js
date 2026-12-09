const t = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const FIX = path.join(__dirname, '../../tools/benchmarking');
const { parseMask, parseWordlist, parseBenchmark } = require('./parser');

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

t.test('multi-device chunk is the average of per-device lines only (no #* total, no double-division)', () => {
  const dev = 'Speed.#1.........:  10.0 GH/s (1ms) @ Accel:1\nSpeed.#2.........:  20.0 GH/s (1ms) @ Accel:1\n';
  const total = 'Speed.#*.........:  30.0 GH/s (1ms)\n';
  const mask = '* Hash-Mode 0 (MD5)\n-------------------\n\n' + dev + total;
  const wl = 'Hash.Mode........: 0 (MD5)\n' + dev + total;
  assert.equal(parseMask(mask)['0'], 15e9);
  assert.equal(parseWordlist(wl)['0'], 15e9);
  assert.equal(parseBenchmark(mask, wl).mask['0'], 15e9);
  assert.equal(parseBenchmark(mask, wl).wordlist['0'], 15e9);
});

t.test('Speed.#* total line that WOULD match the speed regex (trailing space) is excluded', () => {
  const wl = 'Hash.Mode........: 0 (MD5)\nSpeed.#1.........: 10.0 GH/s (1ms)\nSpeed.#2.........: 20.0 GH/s (1ms)\nSpeed.#*.........: 30.0 GH/s \n';
  assert.equal(parseWordlist(wl)['0'], 15e9);
});

t.test('real multi-device fixture: parseWordlist averages Speed.#1 and #2 (excludes #*)', () => {
  const out = parseWordlist(fs.readFileSync(path.join(FIX, 'w-g4ad-benchmarks-6.2.4.txt'), 'utf8'));
  assert.ok(rel(out['0'], (5493.7e6 + 5549.6e6) / 2) < 0.01);
});

t.test('parseBenchmark extracts hashcatVersion from the mask header', () => {
  const out = parseBenchmark('hashcat (v7.0.0) starting\n-------------------\n* Hash-Mode 0 (MD5)\nSpeed.#01........: 100 H/s \n', '');
  assert.equal(out.hashcatVersion, '7.0.0');
  assert.equal(out.mask['0'], 100);
  assert.deepEqual(out.wordlist, {});
});

t.test('parseBenchmark returns null hashcatVersion when absent', () => {
  const out = parseBenchmark('', 'Hash.Mode........: 0 (MD5)\nSpeed.#01........: 8 GH/s (1ms)\n');
  assert.equal(out.hashcatVersion, null);
  assert.equal(out.wordlist['0'], 8e9);
});

t.test('parseMask handles single-mode "Hashmode: N - Name" headers (hashcat -b -m N)', () => {
  const text = [
    'hashcat (v7.0.0) starting',
    '',
    'Hashmode: 1000 - NTLM',
    '',
    'Speed.#01........:  1000.0 MH/s (1ms) @ Accel:1',
    'Speed.#02........:  3000.0 MH/s (1ms) @ Accel:1',
    'Speed.#*.........:  4000.0 MH/s',
    '',
    'Hashmode: 0 - MD5',
    '',
    'Speed.#01........:   2.0 GH/s (1ms) @ Accel:1',
    '',
  ].join('\n');
  const out = parseMask(text);
  assert.equal(out['1000'], 2e9);
  assert.equal(out['0'], 2e9);
});

t.test('parseMask still handles "* Hash-Mode N (Name)" after normalization', () => {
  const out = parseMask('* Hash-Mode 0 (MD5)\n-------------\n\nSpeed.#01........: 100 H/s \n');
  assert.equal(out['0'], 100);
});
