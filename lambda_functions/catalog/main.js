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

const SPOT_SCORE_CAPACITY = 1; // one instance per type, matching our launch shape
const SPOT_SCORE_TTL_SECONDS = 3600; // AWS refreshes scores ~daily; 1h keeps us well under the limit

// Cache key for a scored configuration: sorted types | capacity | region. The SAME
// selection reuses the SAME key (and the SAME AWS "request configuration"), so repeats
// never mint new configurations — the ~10-config/24h cap (non-increasable) demands this.
function spotScoreKey(types, region) {
  return `${types.slice().sort().join(',')}|${SPOT_SCORE_CAPACITY}|${region}`;
}

// Cache key for a per-type, multi-region configuration: type | capacity | sorted region
// set. One type scored across all its regions is ONE AWS "request configuration"; the
// same type + same region set reuses the SAME key (and the SAME configuration), so
// repeats never mint new ones — the ~10-config/24h cap (non-increasable) demands this.
const SPOT_SCORE_MAX_REGIONS = 10; // GetSpotPlacementScores accepts at most 10 RegionNames
function spotScoreKeyByRegionSet(instanceType, regions) {
  return `${instanceType}|${SPOT_SCORE_CAPACITY}|${regions.slice().sort().join(',')}`;
}

// Score ONE instance type across a set of regions in a single GetSpotPlacementScores call
// (one AWS request configuration). Returns per-region scores plus `best` = the max-scoring
// region (null when AWS returns no score for any region). Cached ~1h in the store under the
// (type, region-set) key (non-empty results only). Fails SOFT: any error → { best: null,
// error } and never throws; scores are advisory.
async function getSpotScoresByType({ ec2Factory, regions, instanceType, store, now, ttlSeconds }) {
  const clock = typeof now === 'function' ? now : () => Math.floor(Date.now() / 1000);
  const ttl = typeof ttlSeconds === 'number' ? ttlSeconds : SPOT_SCORE_TTL_SECONDS;
  const fetchedAt = clock();
  const regionList = Array.from(new Set(regions || [])).filter(Boolean).slice(0, SPOT_SCORE_MAX_REGIONS);
  if (!instanceType || !regionList.length) return { instanceType, fetchedAt, scores: [], best: null };

  const key = spotScoreKeyByRegionSet(instanceType, regionList);
  if (store && typeof store.getSpotScoreCache === 'function') {
    try {
      const cached = await store.getSpotScoreCache(key);
      if (cached && cached.best && (fetchedAt - cached.cachedAt) < ttl) {
        return { instanceType, fetchedAt, scores: cached.scores || [], best: cached.best, cached: true };
      }
    } catch (e) {
      console.error('catalog: spot-score (by-type) cache read failed', e && e.message);
    }
  }

  try {
    const res = await ec2Factory(regionList[0])
      .getSpotPlacementScores({ InstanceTypes: [instanceType], TargetCapacity: SPOT_SCORE_CAPACITY, RegionNames: regionList })
      .promise();
    const scores = ((res && res.SpotPlacementScores) || [])
      .filter((e) => e && typeof e.Score === 'number')
      .map((e) => ({ region: e.Region, score: e.Score }));
    const best = scores.reduce((acc, s) => (acc === null || s.score > acc.score ? s : acc), null);
    // Cache ONLY a non-empty result; an empty/throttled result must not poison the TTL.
    if (best !== null && store && typeof store.putSpotScoreCache === 'function') {
      try {
        await store.putSpotScoreCache(key, { best, scores, cachedAt: fetchedAt });
      } catch (e) {
        console.error('catalog: spot-score (by-type) cache write failed', e && e.message);
      }
    }
    return { instanceType, fetchedAt, scores, best };
  } catch (e) {
    console.error('catalog: getSpotPlacementScores (by-type) failed', e && e.message);
    return { instanceType, fetchedAt, scores: [], best: null, error: String(e && e.message) };
  }
}

// Spot placement score (1..10) for the operator's SELECTION, treated as ONE AWS request
// configuration. AWS scores the whole request and returns a single blended score, which
// is exactly the "will this fleet get capacity" signal we want. Cached ~1h in the store
// (non-empty results only, so a throttle can't blank the score for a whole TTL). Fails
// SOFT: any error → { score: null, error } with HTTP 200 upstream; scores are advisory.
async function getSpotScores({ ec2Factory, region, regions, instanceType, instanceTypes, store, now, ttlSeconds }) {
  // Per-type, multi-region mode: score one type across `regions`, return per-region
  // scores + best. (Task 2 routes the endpoint here; blended mode below is legacy.)
  if (instanceType) {
    return getSpotScoresByType({ ec2Factory, regions, instanceType, store, now, ttlSeconds });
  }
  const clock = typeof now === 'function' ? now : () => Math.floor(Date.now() / 1000);
  const ttl = typeof ttlSeconds === 'number' ? ttlSeconds : SPOT_SCORE_TTL_SECONDS;
  const fetchedAt = clock();
  const types = Array.from(new Set(instanceTypes || [])).filter(Boolean);
  if (!types.length) return { region, fetchedAt, types: [], score: null };

  const key = spotScoreKey(types, region);
  if (store && typeof store.getSpotScoreCache === 'function') {
    try {
      const cached = await store.getSpotScoreCache(key);
      if (cached && typeof cached.score === 'number' && (fetchedAt - cached.cachedAt) < ttl) {
        return { region, fetchedAt, types, score: cached.score, cached: true };
      }
    } catch (e) {
      console.error('catalog: spot-score cache read failed', e && e.message);
    }
  }

  try {
    const res = await ec2Factory(region)
      .getSpotPlacementScores({ InstanceTypes: types, TargetCapacity: SPOT_SCORE_CAPACITY, RegionNames: [region] })
      .promise();
    const entry = ((res && res.SpotPlacementScores) || [])[0];
    const score = entry && typeof entry.Score === 'number' ? entry.Score : null;
    // Cache ONLY a real score; an empty/throttled result must not poison the TTL.
    if (score !== null && store && typeof store.putSpotScoreCache === 'function') {
      try {
        await store.putSpotScoreCache(key, { score, cachedAt: fetchedAt });
      } catch (e) {
        console.error('catalog: spot-score cache write failed', e && e.message);
      }
    }
    return { region, fetchedAt, types, score };
  } catch (e) {
    console.error('catalog: getSpotPlacementScores failed', e && e.message);
    return { region, fetchedAt, types, score: null, error: String(e && e.message) };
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

    // Spot-scores sub-route: ONE blended placement score for the operator's SELECTION,
    // passed as ?types=a,b. Scoring the selection (not the whole catalog) keeps us to one
    // AWS "request configuration" per call — the ~10-config/24h cap is non-increasable.
    const path = String((event && (event.path || event.resource)) || '').replace(/\/+$/, '');
    if (event && event.httpMethod === 'GET' && /\/spot-scores$/.test(path)) {
      const instanceTypes = String(qs.types || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const scoreEc2Factory = deps.scoreEc2Factory || deps.ec2Factory || defaultEc2Factory;
      const region = regions[0];
      const result = await getSpotScores({ ec2Factory: scoreEc2Factory, region, instanceTypes, store });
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
