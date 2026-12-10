'use strict';

// Structural assertions over the benchmark userdata template text. There is no
// shell unit harness for the .tpl, so these grep-style checks pin the contract
// that the instance self-reports a terminal status marker and (Task 4) provisions
// wordlist inputs from the correct bucket prefixes. They assert on the template
// source as shipped (terraform template_file), so `$$` is a literal `$` and bare
// `$VAR` is a runtime shell var.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const TPL = fs.readFileSync(path.join(__dirname, 'benchmark_userdata.tpl'), 'utf8');

test('a run-status writer helper exists and targets run-status.json', () => {
  assert.match(TPL, /write_run_status\s*\(\)/, 'expected a write_run_status() helper');
  assert.match(TPL, /run-status\.json/, 'expected the helper to target run-status.json');
  // Uploaded to the results prefix the parser triggers on.
  assert.match(TPL, /s3:\/\/\$USERDATA\/\$S3PFX\/run-status\.json/,
    'run-status.json must go to s3://$USERDATA/$S3PFX/');
});

test('run-status writer is guarded so it cannot trip the ERR trap', () => {
  // Anchor on the helper DEFINITION (write_run_status() { ... }), not a call site.
  const defStart = TPL.indexOf('write_run_status() {');
  assert.ok(defStart >= 0, 'could not locate the write_run_status() definition');
  const body = TPL.slice(defStart, defStart + 700);
  assert.match(body, /run-status\.json/, 'the helper body must target run-status.json');
  assert.match(body, /\|\|\s*true/, 'the run-status upload must be || true guarded');
});

test('clean self-exit reports initiatedShutdown true before poweroff', () => {
  // Isolate the clean-exit region: from "Final S3 Sync" to poweroff.
  const region = TPL.slice(TPL.indexOf('Final S3 Sync'), TPL.indexOf('poweroff') + 'poweroff'.length);
  assert.ok(region.length > 0 && region.includes('poweroff'), 'clean-exit region not found');
  assert.match(region, /write_run_status\s+true/, 'clean exit must call write_run_status true');
});

test('shutdown trap reports initiatedShutdown false before exit', () => {
  // Isolate the trap body.
  const start = TPL.indexOf('cleanup_and_sync_logs()');
  const end = TPL.indexOf('trap cleanup_and_sync_logs');
  const trap = TPL.slice(start, end);
  assert.ok(start >= 0 && end > start, 'trap body not found');
  assert.match(trap, /write_run_status\s+false/, 'trap must call write_run_status false');
});

test('mask-only (wordlist skipped) self-reports needs-investigation', () => {
  // The verdict must flip to needs-investigation when WORDLIST_OK is 0.
  assert.match(TPL, /needs-investigation/, 'expected a needs-investigation verdict');
  // The verdict decision must be keyed on the wordlist outcome.
  assert.match(TPL, /WORDLIST_OK/, 'verdict must consider WORDLIST_OK');
  assert.match(TPL, /\bok\b/, 'expected an ok verdict value');
});
