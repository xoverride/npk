'use strict';

const { materialize, isStale, mergeSpeeds } = require('./catalog_core');

const DEFAULT_TTL_SECONDS = 86400;
// Minimum spacing between forced (?force=1) rebuilds; a cache younger than this
// is served even when force is requested, so repeated force=1 cannot stampede
// the multi-region EC2 build.
const FORCE_COOLDOWN_SECONDS = 60;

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

// Cheap server-side pre-narrowing; the GPU gate itself stays client-side in materialize.
// Only g* and p* families: these are the GPU types create_campaign's quota map handles.
// (vt* are video-transcoding FPGA accelerators, not hashcat GPUs — excluded so the
// catalog never surfaces a type create_campaign would reject.)
const GPU_FAMILY_FILTER = [{ Name: 'instance-type', Values: ['g*', 'p*'] }];

async function describeAllTypes(ec2) {
  const items = [];
  let NextToken;
  do {
    const params = { Filters: GPU_FAMILY_FILTER };
    if (NextToken) params.NextToken = NextToken;
    const res = await ec2.describeInstanceTypes(params).promise();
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
    const params = { LocationType: 'availability-zone', Filters: GPU_FAMILY_FILTER };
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
  if (!regions || regions.length === 0) {
    throw new Error('No regions configured (useRegions is empty)');
  }
  const typesByRegion = {};
  const offeringsByRegion = {};
  const results = await Promise.allSettled(regions.map(async (region) => {
    const ec2 = ec2Factory(region);
    const [types, offerings] = await Promise.all([describeAllTypes(ec2), describeAllOfferings(ec2)]);
    typesByRegion[region] = types;
    offeringsByRegion[region] = offerings;
  }));
  let failed = 0;
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      failed++;
      console.error(`catalog: skipping region ${regions[i]}`, r.reason);
    }
  });
  if (failed === regions.length) {
    throw new Error('Catalog build failed: every region failed');
  }
  return materialize(typesByRegion, offeringsByRegion);
}

async function refreshIfStale({
  force = false,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  // Even a forced refresh will not rebuild if the cache was refreshed within
  // this window. GET /catalog?force=1 is reachable by every authenticated user,
  // so this caps how often anyone can trigger the (multi-region EC2) rebuild,
  // bounding cost/rate abuse without serving meaningfully stale data.
  forceCooldownSeconds = FORCE_COOLDOWN_SECONDS,
  ec2Factory = defaultEc2Factory,
  store = defaultStore(),
  regions = configuredRegions(),
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const cached = await store.getCatalog();
  if (cached && !force && !isStale(cached.lastRefreshed, ttlSeconds, now)) return cached;
  // Honor the cooldown on forced refreshes: a very recent cache is served as-is.
  if (cached && force && !isStale(cached.lastRefreshed, forceCooldownSeconds, now)) return cached;

  try {
    const catalog = await build({ ec2Factory, regions });
    return await store.putCatalog(catalog);
  } catch (err) {
    if (!cached) throw err;
    console.error('catalog: refresh failed, serving stale cache', err);
    return cached;
  }
}

// Build response headers, echoing the request Origin as Access-Control-Allow-Origin
// when it is an allowed NPK web origin. The SPA fetches this cross-origin from the
// CloudFront domain, so the GET response itself must carry the CORS header (the
// OPTIONS preflight alone is not enough). www_dns_names is the configured web
// endpoint (host, with or without scheme); localhost is allowed for local dev.
function corsHeaders(event) {
  const headers = { 'Content-Type': 'application/json' };
  const origin = event && event.headers && (event.headers.origin || event.headers.Origin);
  if (!origin) return headers;

  const www = process.env.www_dns_names || '';
  const allowedHosts = [www, 'https://localhost', 'localhost']
    .filter(Boolean)
    .map((o) => o.replace(/^https?:\/\//, ''));
  const originHost = origin.replace(/^https?:\/\//, '');
  if (allowedHosts.indexOf(originHost) !== -1) {
    headers['Access-Control-Allow-Origin'] = origin;
  } else {
    console.log('catalog: origin not in allow-list', origin);
  }
  return headers;
}

// How many per-type getSpotPlacementScores calls to run at once. AWS scores a request
// as a whole and returns ONE region/AZ score with no InstanceType — so a multi-type call
// yields a single blended number, useless for a per-type badge. To get a distinct score
// per type we MUST call once per type. This bounds the concurrency of those calls.
const SPOT_SCORE_CONCURRENCY = 8;

// Per-type spot placement scores (1..10) for the given instance types. Fails SOFT: a
// type whose call errors (or that AWS gives no score for) is simply absent from the map
// (the UI renders "—", never 0/NaN), and the others still resolve. A catastrophic error
// resolves to empty scores with an `error` string. Scores are advisory and must never
// break the catalog or a launch page.
async function getSpotScores({ ec2Factory, region, instanceTypes }) {
  const fetchedAt = Math.floor(Date.now() / 1000);
  const scores = {};
  try {
    const types = Array.from(new Set(instanceTypes || []));
    // One call per type; AWS returns a single region-level score per request. Isolate
    // each call so one throttled/failed type never drops the rest.
    for (let i = 0; i < types.length; i += SPOT_SCORE_CONCURRENCY) {
      const batch = types.slice(i, i + SPOT_SCORE_CONCURRENCY);
      await Promise.all(batch.map(async (type) => {
        try {
          const res = await ec2Factory(region)
            .getSpotPlacementScores({ InstanceTypes: [type], TargetCapacity: 1, RegionNames: [region] })
            .promise();
          const entry = ((res && res.SpotPlacementScores) || [])[0];
          if (entry && typeof entry.Score === 'number') scores[type] = entry.Score;
        } catch (e) {
          // Advisory: a single type's failure just leaves it unscored ("—").
          console.error(`catalog: getSpotPlacementScores failed for ${type}`, e && e.message);
        }
      }));
    }
    return { region, fetchedAt, scores };
  } catch (e) {
    console.error('catalog: getSpotPlacementScores failed', e && e.message);
    return { region, fetchedAt, scores: {}, error: String(e && e.message) };
  }
}

async function handler(event, deps = {}) {
  const headers = corsHeaders(event);
  try {
    const qs = (event && event.queryStringParameters) || {};
    const store = deps.store || defaultStore();
    const regions = deps.regions || configuredRegions();
    const catalog = await refreshIfStale({
      force: qs.force === '1',
      ttlSeconds: Number(process.env.catalogTtl) || DEFAULT_TTL_SECONDS,
      forceCooldownSeconds: deps.forceCooldownSeconds,
      ec2Factory: deps.ec2Factory || defaultEc2Factory,
      store,
      regions,
    });

    // Spot-scores sub-route: region-wide placement scores for the catalog's types.
    const path = String((event && (event.path || event.resource)) || '').replace(/\/+$/, '');
    if (event && event.httpMethod === 'GET' && /\/spot-scores$/.test(path)) {
      const instanceTypes = [];
      for (const fam of Object.values((catalog && catalog.families) || {})) {
        for (const t of Object.keys((fam && fam.instances) || {})) instanceTypes.push(t);
      }
      const scoreEc2Factory = deps.scoreEc2Factory || deps.ec2Factory || defaultEc2Factory;
      const region = regions[0];
      const result = await getSpotScores({ ec2Factory: scoreEc2Factory, region, instanceTypes });
      return { statusCode: 200, headers, body: JSON.stringify(result) };
    }
    let body = catalog;
    try {
      // NOTE: listSpeeds is a DynamoDB Scan; the catalog lambda IAM needs dynamodb:Scan.
      const listSpeeds = deps.listSpeeds || (() => store.listSpeeds());
      const merge = deps.mergeSpeeds || mergeSpeeds;
      body = merge(catalog, await listSpeeds());
    } catch (err) {
      // Speeds are additive: never fail the catalog over them.
      console.error('catalog: speeds unavailable, serving hardware catalog only', err);
    }
    return { statusCode: 200, headers, body: JSON.stringify(body) };
  } catch (err) {
    console.error('catalog handler failed', err);
    return { statusCode: 500, headers, body: JSON.stringify({ msg: 'Failed to load catalog' }) };
  }
}

module.exports = { refreshIfStale, handler, getSpotScores };
