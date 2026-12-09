'use strict';

const t = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const Module = require('module');

// main.js reads a terraform-generated accountDetails.json and requires aws-sdk
// at load time; neither exists in a bare checkout, so stub both for the import.
const realRead = fs.readFileSync;
fs.readFileSync = (p, ...rest) => p === './accountDetails.json'
  ? JSON.stringify({ primaryRegion: 'us-east-1', families: {} })
  : realRead(p, ...rest);
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  // staged into this dir only at terraform build time
  if (request === './catalog_core') return { amiNameFor: () => 'stub-ami' };
  if (request === './catalog_store') return { getCatalog: async () => null };
  if (request === 'aws-sdk') return new Proxy({}, { get: () => function () {} });
  return realLoad.call(this, request, ...rest);
};
const { assertTypeOffered } = require('./main');
fs.readFileSync = realRead;
Module._load = realLoad;

t.test('assertTypeOffered rejects a withdrawn type', async () => {
  const ec2 = { describeInstanceTypeOfferings: () => ({ promise: async () => ({ InstanceTypeOfferings: [] }) }) };
  await assert.rejects(() => assertTypeOffered(ec2, 'g4ad.xlarge', 'us-east-1'), /UNAVAILABLE|not available/);
});
t.test('assertTypeOffered passes an offered type', async () => {
  const ec2 = { describeInstanceTypeOfferings: () => ({ promise: async () => ({ InstanceTypeOfferings: [{Location:'us-east-1a'}] }) }) };
  await assert.doesNotReject(() => assertTypeOffered(ec2, 'g5.xlarge', 'us-east-1'));
});
