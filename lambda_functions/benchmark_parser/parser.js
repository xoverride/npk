'use strict';

// Pure port of tools/benchmarking/read_benchmark.php (mask) and
// w-read-benchmark.php (wordlist). No fs / aws-sdk / network.

const SPEED_RE = /:\s*?([\d.]+)\s(.?H\/s)\s/;
const UNIT = { 'H/s': 1, 'kH/s': 1e3, 'MH/s': 1e6, 'GH/s': 1e9 };

function parseChunks(text, separator, skipDashLine) {
  const out = {};
  const chunks = String(text).split(separator);
  chunks.shift(); // text before the first separator is the header
  for (const chunk of chunks) {
    const space = chunk.indexOf(' ');
    if (space < 0) continue;
    const id = chunk.slice(0, space);
    const lines = chunk.slice(space + 1).split('\n');
    lines.shift(); // remainder of the name line, e.g. "(MD5)"
    // PHP mask parser unconditionally drops the next line (the "-----" rule
    // under the name). Only drop it when it really is that rule, so a chunk
    // whose first line is a Speed line is not lost.
    if (skipDashLine && lines.length && /^-+\s*$/.test(lines[0])) lines.shift();

    const speeds = [];
    for (const line of lines) {
      const m = SPEED_RE.exec(line);
      if (!m) continue;
      const mult = UNIT[m[2]];
      if (mult === undefined) continue; // PHP logs "Unknown unit" and keeps the raw value; skip instead
      speeds.push(parseFloat(m[1]) * mult);
    }
    if (speeds.length === 0) continue;
    out[id] = speeds.reduce((a, b) => a + b, 0) / speeds.length;
  }
  return out;
}

function parseMask(text) {
  return parseChunks(text, 'Hash-Mode ', true);
}

function parseWordlist(text) {
  return parseChunks(text, 'Hash.Mode........: ', false);
}

function toPerGpu(speedMap, gpuCount) {
  const out = {};
  for (const k of Object.keys(speedMap)) out[k] = speedMap[k] / gpuCount;
  return out;
}

function parseBenchmark(maskText, wordlistText, gpuCount) {
  const header = /hashcat \(v([\d.]+)\)/.exec(String(maskText));
  return {
    mask: toPerGpu(parseMask(maskText), gpuCount),
    wordlist: toPerGpu(parseWordlist(wordlistText), gpuCount),
    hashcatVersion: header ? header[1] : null,
  };
}

module.exports = { parseMask, parseWordlist, toPerGpu, parseBenchmark };
