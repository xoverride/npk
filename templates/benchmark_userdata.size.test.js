'use strict';

// Size guard for the benchmark userdata. EC2 rejects a launch spec whose UserData
// exceeds 16384 bytes ("User data is limited to 16384 bytes") — and that limit is on
// the exact bytes the launcher transmits (gzip-then-base64). This test renders the
// template with a WORST-CASE token set and runs it through the launcher's OWN encoder
// (encodeUserData), so any future edit that bloats the script past the hard limit fails
// the suite instead of silently blacklisting every spot fleet at launch.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { renderUserdata, encodeUserData } = require('../lambda_functions/benchmark_launcher/main');

const TPL = fs.readFileSync(path.join(__dirname, 'benchmark_userdata.tpl'), 'utf8');

// EC2 hard limit, and a safety margin below it to absorb token-length variance the
// worst-case set below may not fully capture.
const EC2_USERDATA_LIMIT = 16384;
const SAFETY_MARGIN = 15500;

// Longest plausible token values: a long bucket name, the full mode list in BOTH the
// mask and wordlist slots, and a long instance-type string.
const ALL_MODES = ['0','100','1000','1400','1700','1800','3200','5500','5600','7500',
  '11300','13100','13400','13600','16800','18200','22000','22100','99999'];
const WORST = {
  type: 'g4dn.12xlarge',
  region: 'us-east-1',
  bucket: 'npk-userdata-bucket-abcdef0123456789',
  modes: ALL_MODES,
  wordlistModes: ALL_MODES,
};

// terraform injects the ${...} values before the launcher ever sees the template; the
// test stands in for that so the measured bytes match what EC2 actually receives.
function terraformInject(tpl) {
  return tpl
    .split('${userdataRegion}').join('us-east-1')
    .split('${dictionaryBucket}').join('npk-dictionary-bucket-abcdef0123456789')
    .split('${logsBucket}').join('npk-logs-bucket-abcdef0123456789');
}

test('rendered+encoded userdata stays under the EC2 16384-byte hard limit', () => {
  const rendered = renderUserdata(terraformInject(TPL), WORST);
  const encoded = encodeUserData(rendered);
  const bytes = Buffer.byteLength(encoded, 'utf8');
  assert.ok(bytes <= EC2_USERDATA_LIMIT,
    `encoded userdata is ${bytes} bytes, over the EC2 hard limit of ${EC2_USERDATA_LIMIT}`);
});

test('rendered+encoded userdata stays under the safety margin', () => {
  const rendered = renderUserdata(terraformInject(TPL), WORST);
  const bytes = Buffer.byteLength(encodeUserData(rendered), 'utf8');
  assert.ok(bytes <= SAFETY_MARGIN,
    `encoded userdata is ${bytes} bytes, over the ${SAFETY_MARGIN}-byte safety margin`);
});

test('encodeUserData is gzip-then-base64 and round-trips to the original script', () => {
  // cloud-init auto-decompresses gzipped user-data on boot; this pins that the launcher
  // actually gzips (not just base64) and that the bytes decode back to the exact script.
  const script = '#!/bin/bash\necho hello world\n';
  const encoded = encodeUserData(script);
  const gunzipped = zlib.gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8');
  assert.strictEqual(gunzipped, script);
});
