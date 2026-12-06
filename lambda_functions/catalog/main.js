'use strict';

const { materialize, isStale } = require('./catalog_core');

const DEFAULT_TTL_SECONDS = 86400;

function defaultStore() {
  return require('./catalog_store');
}

function defaultEc2Factory(region) {
  const aws = require('aws-sdk');
  return new aws.EC2({ region });
}

function configuredRegions() {
  return JSON.parse(process.env.useRegions || '[]');
}

async function describeAllTypes(ec2) {
  const items = [];
  let NextToken;
  do {
    const res = await ec2.describeInstanceTypes(NextToken ? { NextToken } : {}).promise();
    items.push(...(res.InstanceTypes || []));
    NextToken = res.NextToken;
  } while (NextToken);
  return items;
}

// Returns { instanceType: [az, ...] }
async function describeAllOfferings(ec2) {
  const byType = {};
  let NextToken;
  do {
    const params = { LocationType: 'availability-zone' };
    if (NextToken) params.NextToken = NextToken;
    const res = await ec2.describeInstanceTypeOfferings(params).promise();
    for (const o of res.InstanceTypeOfferings || []) {
      (byType[o.InstanceType] = byType[o.InstanceType] || []).push(o.Location);
    }
    NextToken = res.NextToken;
  } while (NextToken);
  return byType;
}

async function build({ ec2Factory, regions }) {
  const typesByRegion = {};
  const offeringsByRegion = {};
  await Promise.all(regions.map(async (region) => {
    const ec2 = ec2Factory(region);
    const [types, offerings] = await Promise.all([describeAllTypes(ec2), describeAllOfferings(ec2)]);
    typesByRegion[region] = types;
    offeringsByRegion[region] = offerings;
  }));
  return materialize(typesByRegion, offeringsByRegion);
}

async function refreshIfStale({
  force = false,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  ec2Factory = defaultEc2Factory,
  store = defaultStore(),
  regions = configuredRegions(),
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const cached = await store.getCatalog();
  if (cached && !force && !isStale(cached.lastRefreshed, ttlSeconds, now)) return cached;

  const catalog = await build({ ec2Factory, regions });
  await store.putCatalog(catalog);
  return catalog;
}

async function handler(event, deps = {}) {
  try {
    const qs = (event && event.queryStringParameters) || {};
    const catalog = await refreshIfStale({
      force: qs.force === '1',
      ttlSeconds: Number(process.env.catalogTtl) || DEFAULT_TTL_SECONDS,
      ec2Factory: deps.ec2Factory || defaultEc2Factory,
      store: deps.store || defaultStore(),
      regions: deps.regions || configuredRegions(),
    });
    return { statusCode: 200, body: JSON.stringify(catalog) };
  } catch (err) {
    console.error('catalog handler failed', err);
    return { statusCode: 500, body: JSON.stringify({ msg: 'Failed to load catalog' }) };
  }
}

module.exports = { refreshIfStale, handler };
