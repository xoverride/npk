'use strict';

// Curated default hashcat mask mode list for the benchmark feature.
// Admins override this via settings; parseModeList() is the tolerant parser
// used for both the admin-provided value and the fallback.
// Note: WPA modes 2500 and 16800 are deprecated in hashcat and replaced by 22000
// (https://hashcat.net/forum/thread-10253.html); 22000 is the single curated WPA mode.
const DEFAULT_BENCHMARK_MODES = [
  0, 100, 1000, 1100, 1400, 1700, 1800, 2100, 3200, 5500, 5600, 7400,
  13100, 18200, 19600, 19700, 300, 400, 500, 900, 1450, 1710, 3000,
  7500, 11600, 13400, 9400, 9600, 10500, 22000,
];

// Coerce one raw entry to a non-negative integer, or null if it is not one.
function toModeInt(entry) {
  let n;
  if (typeof entry === 'number') {
    n = entry;
  } else if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (trimmed === '') return null;
    n = Number(trimmed);
  } else {
    return null;
  }
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Tolerant parse of a mode list. Never throws. Returns a de-duplicated array of
// non-negative integers in first-seen order, or null when no valid modes result.
function parseModeList(raw) {
  let entries;
  try {
    if (Array.isArray(raw)) {
      entries = raw;
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed === '') return null;
      entries = null;
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) entries = parsed;
        } catch (_err) {
          // Not valid JSON: fall through to CSV split below.
        }
      }
      if (entries === null) entries = trimmed.split(',');
    } else {
      return null;
    }

    const seen = new Set();
    const modes = [];
    for (const entry of entries) {
      const mode = toModeInt(entry);
      if (mode === null || seen.has(mode)) continue;
      seen.add(mode);
      modes.push(mode);
    }
    return modes.length > 0 ? modes : null;
  } catch (_err) {
    return null;
  }
}

module.exports = { DEFAULT_BENCHMARK_MODES, parseModeList };
