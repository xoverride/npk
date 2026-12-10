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
  const body = TPL.slice(defStart, defStart + 900);
  assert.match(body, /run-status\.json/, 'the helper body must target run-status.json');
  assert.match(body, /\|\|\s*true/, 'the run-status upload must be || true guarded');
});

test('run-status writer resolves aws binary itself (trap may fire before AWS_BIN is set)', () => {
  // On an early spot interruption (before Crontab Setup assigns AWS_BIN), the trap still
  // calls write_run_status. The helper must resolve the aws binary on its own and guard on
  // it, or the marker is silently dropped in the exact interrupted-early window the feature
  // is meant to catch.
  const defStart = TPL.indexOf('write_run_status() {');
  const body = TPL.slice(defStart, defStart + 900);
  // The helper must not depend solely on a possibly-empty $AWS_BIN: it resolves/falls back.
  assert.match(body, /command -v aws|AWS_BIN:-|which aws/,
    'helper must resolve the aws binary itself, not assume AWS_BIN is set');
  // And it must guard that the resolved binary is usable before piping into it.
  assert.match(body, /-x "\$awsbin"|-x "\$\{?awsbin/,
    'helper must verify the resolved aws binary is executable before use');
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

test('wordlist inputs fetched from real bucket prefixes (wordlist/ + rules/), not components-v3', () => {
  // rockyou + OneRule live under wordlist/ and rules/ as .7z (the campaign dictionary layout),
  // NOT as flat components-v3/{rockyou.txt,OneRuleToRuleThemAll.rule}.
  assert.match(TPL, /wordlist\/rockyou\.7z/, 'must fetch wordlist/rockyou.7z');
  assert.match(TPL, /rules\/OneRuleToRuleThemAll\.7z/, 'must fetch rules/OneRuleToRuleThemAll.7z');
  assert.doesNotMatch(TPL, /components-v3\/rockyou\.txt/, 'must NOT fetch components-v3/rockyou.txt');
  assert.doesNotMatch(TPL, /components-v3\/OneRuleToRuleThemAll\.rule/, 'must NOT fetch components-v3/OneRuleToRuleThemAll.rule');
  assert.doesNotMatch(TPL, /components-v3\/hashstash\.7z/, 'hashstash is generated on-box, not fetched');
});

test('hashstash is generated on-box via hashcat --example-hashes', () => {
  assert.match(TPL, /--example-hashes/, 'hashstash must be generated from hashcat --example-hashes');
  assert.match(TPL, /hashstash/, 'generation must populate the hashstash dir the sweep reads');
});

test('example-hash extraction anchors on the dotted hash line, not the .Format descriptor', () => {
  // hashcat prints both "Example.Hash.Format.....: plain" and "Example.Hash........: <hash>".
  // A regex like ^Example\.Hash[^:]*: grabs whichever comes first, which can be the .Format
  // descriptor word for salted modes -> a garbage "hash". Anchor on the dotted-padding hash
  // line so the actual hash is extracted and .Format is excluded.
  // Anchor on the actual extraction command line (the one that pipes to grep + sed),
  // not the first textual mention of --example-hashes (which is in a comment).
  const cmdAt = TPL.indexOf("hashcat.bin -m \"$m\" --example-hashes");
  assert.ok(cmdAt >= 0, 'could not find the --example-hashes extraction command');
  const region = TPL.slice(cmdAt, cmdAt + 200);
  assert.doesNotMatch(region, /\^Example\\\.Hash\[\^:\]\*:/,
    'must NOT use the loose ^Example\\.Hash[^:]*: pattern (matches the .Format line)');
  assert.match(region, /Example\\\.Hash\\\.\{2,\}:/,
    'must anchor on the dotted-padding hash line (Example.Hash..:)');
  assert.match(region, /grep -v -E '\^Example\\\.Hash\\\.Format/,
    'must explicitly exclude the .Format descriptor line');
});

test('wordlist provisioning happens before the resume pull of the wordlist results', () => {
  // The fetch/extract/generate must run BEFORE the resume cp of
  // $S3PFX/wordlist-benchmark-results.txt so the sweep has its inputs ready.
  const exampleAt = TPL.indexOf('--example-hashes');
  // The resume pull copies the S3 wordlist results back down to /potfiles/.
  const resumeAt = TPL.indexOf('/potfiles/wordlist-benchmark-results.txt 2>/dev/null');
  assert.ok(exampleAt >= 0, 'hashstash generation not found');
  assert.ok(resumeAt >= 0, 'wordlist resume pull not found');
  assert.ok(exampleAt < resumeAt, 'hashstash generation must precede the wordlist resume pull');
});

test('mask-only (wordlist skipped) self-reports needs-investigation', () => {
  // The verdict must flip to needs-investigation when WORDLIST_OK is 0.
  assert.match(TPL, /needs-investigation/, 'expected a needs-investigation verdict');
  // The verdict decision must be keyed on the wordlist outcome.
  assert.match(TPL, /WORDLIST_OK/, 'verdict must consider WORDLIST_OK');
  assert.match(TPL, /\bok\b/, 'expected an ok verdict value');
});
