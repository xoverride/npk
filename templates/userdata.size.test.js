'use strict';

// Size guard for the CAMPAIGN userdata. EC2 rejects a launch spec whose UserData exceeds
// 16384 bytes, counting the exact bytes transmitted. Both campaign launchers
// (execute_campaign, compression_pipe) now gzip-then-base64 the rendered userdata.sh
// (cloud-init auto-decompresses gzipped user-data on boot), so this guard measures that
// same encoding against a worst-case render. A future edit that bloats userdata.tpl past
// the limit fails the suite instead of silently blacklisting every campaign spot fleet.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TPL = fs.readFileSync(path.join(__dirname, 'userdata.tpl'), 'utf8');

const EC2_USERDATA_LIMIT = 16384;
const SAFETY_MARGIN = 15500;

// The exact encoding the campaign launchers use. Kept in lockstep with the gzip+base64
// in execute_campaign/main.js and compression_pipe/main.js so this guard measures what ships.
const encodeUserData = (script) => zlib.gzipSync(Buffer.from(script, 'utf8')).toString('base64');

// Render with worst-case token values. Terraform injects the ${...} values before the
// launcher ever sees the template; the launchers then replace the {{...}} tokens. A long
// value for every injected token models the largest plausible on-wire payload.
function renderWorst(tpl) {
  const LONG = 'npk-really-long-realistic-value-abcdef0123456789-us-east-1';
  // terraform ${...} injections (bucket names, region) — the runtime shell vars like
  // $INSTANCEID / $TIMESTAMP are set on-box and are NOT substituted here.
  let out = tpl
    .split('${dictionaryBucket}').join(LONG)
    .split('${logsBucket}').join(LONG)
    .split('${userdataRegion}').join('us-east-1');
  // launcher {{...}} tokens across BOTH campaign launchers (superset: whichever ships, the
  // worst case is the longest substitution for each).
  out = out
    .split('{{APIGATEWAY}}').join('abcdef1234567890.execute-api.us-east-1.amazonaws.com')
    .split('{{targetfile}}').join(`s3://${LONG}/${LONG}/uploads/a-fairly-long-target-file-name.txt`)
    .split('{{targetfiletype}}').join('OneRuleToRuleThemAll')
    .split('{{dictionarybucket}}').join(LONG);
  return out;
}

test('campaign rendered+encoded userdata stays under the EC2 16384-byte hard limit', () => {
  const bytes = Buffer.byteLength(encodeUserData(renderWorst(TPL)), 'utf8');
  assert.ok(bytes <= EC2_USERDATA_LIMIT,
    `campaign userdata is ${bytes} bytes, over the EC2 hard limit of ${EC2_USERDATA_LIMIT}`);
});

test('campaign rendered+encoded userdata stays under the safety margin', () => {
  const bytes = Buffer.byteLength(encodeUserData(renderWorst(TPL)), 'utf8');
  assert.ok(bytes <= SAFETY_MARGIN,
    `campaign userdata is ${bytes} bytes, over the ${SAFETY_MARGIN}-byte safety margin`);
});
