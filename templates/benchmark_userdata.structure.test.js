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

test('hashstash is generated on-box from hashcat machine-readable JSON (--hash-info)', () => {
  // Robust-by-construction: parse hashcat's OWN machine-readable JSON (a maintained interface)
  // keyed on the named field .example_hash, instead of scraping human-formatted console text
  // that silently changes across versions. jq is installed earlier in the template.
  assert.match(TPL, /--hash-info --machine-readable|--machine-readable --hash-info/,
    'hashstash must be generated from hashcat --hash-info --machine-readable JSON');
  assert.match(TPL, /example_hash/, 'must read the named .example_hash field from the JSON');
  assert.match(TPL, /\bjq\b/, 'must parse the JSON with jq, not a text regex');
  assert.match(TPL, /hashstash/, 'generation must populate the hashstash dir the sweep reads');
  // And must NOT fall back to the brittle console-text scrape.
  assert.doesNotMatch(TPL, /grep -m1 -E '\^\[\[:space:\]\]\*Example/,
    'must not scrape the human-formatted Example.Hash console text');
});

test('hashstash extraction keys the JSON object by the mode number', () => {
  // The JSON is { "<mode>": { ..., "example_hash": "..." } }; selecting the mode KEY
  // (not an array index) is what makes it stable and correct.
  // Anchor on the actual jq command (the pipeline), not the first textual mention in a comment.
  const cmdAt = TPL.indexOf('jq -r --arg m');
  assert.ok(cmdAt >= 0, 'could not find the jq extraction command');
  const region = TPL.slice(cmdAt, cmdAt + 80);
  assert.match(region, /\.\[\$m\]\.example_hash/,
    'jq must select the mode-keyed object (.[$m].example_hash)');
});

test('wordlist provisioning happens before the resume pull of the wordlist results', () => {
  // The fetch/extract/generate must run BEFORE the resume cp of
  // $S3PFX/wordlist-benchmark-results.txt so the sweep has its inputs ready.
  const genAt = TPL.indexOf('jq -r --arg m');
  // The resume pull copies the S3 wordlist results back down to /potfiles/.
  const resumeAt = TPL.indexOf('/potfiles/wordlist-benchmark-results.txt 2>/dev/null');
  assert.ok(genAt >= 0, 'hashstash generation (jq) not found');
  assert.ok(resumeAt >= 0, 'wordlist resume pull not found');
  assert.ok(genAt < resumeAt, 'hashstash generation must precede the wordlist resume pull');
});

test('mask-only (wordlist skipped) self-reports needs-investigation', () => {
  // The verdict must flip to needs-investigation when WORDLIST_OK is 0.
  assert.match(TPL, /needs-investigation/, 'expected a needs-investigation verdict');
  // The verdict decision must be keyed on the wordlist outcome.
  assert.match(TPL, /WORDLIST_OK/, 'verdict must consider WORDLIST_OK');
  assert.match(TPL, /\bok\b/, 'expected an ok verdict value');
});

// --- Layer 1: whole-mode-chunk atomicity (parser race fix) ---------------
// flush.sh must never upload a results file ending mid-mode-chunk (a header
// written, its Speed.# line not yet). It trims the UPLOADED copy to the last
// complete mode chunk, keyed on the last Speed.# line, via a temp file — the
// live /potfiles file is left whole so the resume greps still read every mode.

function flushBody() {
  const start = TPL.indexOf('cat > /root/flush.sh');
  assert.ok(start >= 0, 'flush.sh heredoc not found');
  // The first FLUSHEOF is the opening delimiter on the `cat ... <<FLUSHEOF` line;
  // the heredoc body ends at the SECOND (closing) FLUSHEOF.
  const openEnd = TPL.indexOf('FLUSHEOF', start) + 'FLUSHEOF'.length;
  const end = TPL.indexOf('FLUSHEOF', openEnd);
  assert.ok(end > openEnd, 'flush.sh closing heredoc delimiter not found');
  return TPL.slice(openEnd, end);
}

test('flush.sh trims each results file to the last complete mode chunk before upload', () => {
  const body = flushBody();
  // Trim is keyed on the Speed.# completion marker (last speed line = last complete mode).
  // (The marker appears inside an awk regex in the template, so the dot may be escaped.)
  assert.match(body, /Speed\\?\.#/, 'flush must key the trim on the Speed.# completion marker');
  assert.match(body, /awk\b[^\n]*Speed/, 'flush must trim via awk keyed on the Speed marker');
  // A trimmed temp copy is uploaded (….flush), not the live file verbatim.
  assert.match(body, /\.flush\b/, 'flush must upload a trimmed temp copy (….flush), not the live file');
  // Both result files are still handled.
  assert.match(body, /benchmark-results\.txt/, 'mask results file still handled');
  assert.match(body, /wordlist-benchmark-results\.txt/, 'wordlist results file still handled');
});

test('flush.sh never truncates the live /potfiles results file in place', () => {
  const body = flushBody();
  // The live results file is read (for the trim) but not overwritten/truncated in place;
  // any redirect target that writes a results file must be the .flush temp, not the live one.
  assert.doesNotMatch(body, /> *"\/potfiles\/\$f"(?!\.flush)/,
    'must not overwrite the live /potfiles/$f in place (resume greps read it whole)');
});
