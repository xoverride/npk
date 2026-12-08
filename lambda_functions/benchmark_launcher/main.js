'use strict';

// Admin-triggered benchmark launcher. Admin enforcement is IAM at the route level;
// there is intentionally no code-level admin check here.
//
// Run lifecycle: this lambda writes the run record at launch (state 'launched', with
// runId + types + logPrefix). The benchmark_parser lambda advances it. The intended
// 'results-in' criterion is: every type in `types` has BOTH mask and wordlist speeds
// freshly written for THIS run. v2 is coarse (the parser checks only that each type
// has speeds of any age), so a mask-only result can complete a run early. To avoid a
// stuck run blocking future launches, an active run older than the max run time is
// marked 'stale' (terminal) and a new launch proceeds; a launch that fails partway
// marks the run 'failed'.

const fs = require('fs');

// Tunable: the WORDLIST sweep is the long pole. Env benchmarkMaxRunSeconds overrides.
const DEFAULT_MAX_RUN_SECONDS = 6 * 3600;
// Per-hour SpotPrice cap (USD) on every benchmark fleet; env benchmarkMaxSpotPrice overrides.
// No clean per-type on-demand price source in the catalog, so one GPU-appropriate ceiling.
const DEFAULT_MAX_SPOT_PRICE = '50.00';
const LOG_PREFIX = 'benchmarks/';

function respond(env, event, statusCode, body) {
  const headers = { 'Content-Type': 'application/json' };
  const origin = event && event.headers && (event.headers.origin || event.headers.Origin);
  // www_dns_names is a bare host (no scheme) but the browser Origin carries one,
  // so normalize both sides by stripping the scheme before comparing. Matches the
  // catalog lambda's corsHeaders(); without this the 200 is blocked by the browser.
  const allowedHosts = [env.www_dns_names, 'https://localhost', 'localhost']
    .filter(Boolean)
    .map((o) => o.replace(/^https?:\/\//, ''));
  const originHost = origin ? origin.replace(/^https?:\/\//, '') : '';
  if (origin && allowedHosts.indexOf(originHost) >= 0) headers['Access-Control-Allow-Origin'] = origin;
  return { statusCode, headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

function resolveDeps(deps) {
  const env = deps.env || JSON.parse(JSON.stringify(process.env));
  return {
    env,
    store: deps.store || require('./catalog_store'),
    refreshIfStale: deps.refreshIfStale || require('./catalog').refreshIfStale,
    validateInstanceAndRegion: deps.validateInstanceAndRegion || require('./validate').validateInstanceAndRegion,
    amiNameFor: deps.amiNameFor || require('./catalog_core').amiNameFor,
    ec2Factory: deps.ec2Factory || ((region) => new (require('aws-sdk').EC2)({ region })),
    // Reads the rendered templates/benchmark_userdata.tpl (shipped as benchmark_userdata.sh).
    readUserdata: deps.readUserdata || (() => fs.readFileSync(__dirname + '/benchmark_userdata.sh', 'utf-8')),
    now: deps.now || (() => Math.floor(Date.now() / 1000)),
    newRunId: deps.newRunId || (() => require('crypto').randomBytes(8).toString('hex')),
  };
}

function familyFor(catalog, type) {
  return Object.values((catalog && catalog.families) || {}).find((f) => f.instances && f.instances[type]) || null;
}

function renderUserdata(template, { type, region, bucket }) {
  return template
    .split('{{INSTANCE_TYPE}}').join(type)
    .split('{{S3_PREFIX}}').join(`${LOG_PREFIX}${type}/`)
    .split('{{REGION}}').join(region)
    .split('{{BUCKET}}').join(bucket);
}

// variables.subnets: per-AZ map { az: subnetId }, or keyed by region first.
function subnetsFor(env, region) {
  const raw = typeof env.subnets === 'string' ? JSON.parse(env.subnets) : (env.subnets || {});
  const first = Object.values(raw)[0];
  return first && typeof first === 'object' ? (raw[region] || {}) : raw;
}

async function findImage(ec2, amiName, architecture) {
  const res = await ec2.describeImages({
    Owners: ['amazon'],
    Filters: [{ Name: 'architecture', Values: [architecture] }, { Name: 'name', Values: [amiName] }],
  }).promise();
  return (res.Images || []).reduce((newest, e) => (e.CreationDate > newest.CreationDate ? e : newest),
    { CreationDate: '1980-01-01T00:00:00.000Z' });
}

async function handler(event, deps = {}) {
  // One Lambda serves both routes (the API Gateway helper maps one lambda per integration):
  // GET /benchmark/status is dispatched to statusHandler here.
  if (event && event.httpMethod === 'GET') return statusHandler(event, deps);
  const d = resolveDeps(deps);
  const { env } = d;
  const reply = (code, body) => respond(env, event, code, body);

  let req;
  try {
    req = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
  } catch (e) {
    return reply(400, 'Invalid JSON body.');
  }
  const types = Array.isArray(req.types) ? [...new Set(req.types)] : [];
  if (types.length === 0 || types.some((t) => typeof t !== 'string')) {
    return reply(400, 'types must be a non-empty array of instance types.');
  }
  let region = req.region;
  if (!region) {
    try { region = JSON.parse(env.useRegions || '[]')[0]; } catch (e) { /* fall through */ }
  }
  if (!region) return reply(400, 'region is required.');

  let catalog;
  try {
    catalog = await d.refreshIfStale({ force: false, ttlSeconds: Number(env.catalogTtl) || 86400 });
  } catch (e) {
    console.log('catalog refresh failed', e);
    return reply(500, 'Unable to load GPU catalog for validation.');
  }

  // Guardrails mirror create_campaign: validate each type, then g/p quota on summed vCPUs.
  const needed = { g: 0, p: 0 };
  for (const type of types) {
    const v = d.validateInstanceAndRegion(catalog, type, region);
    if (!v.ok) return reply(v.status, v.msg);
    const klass = type[0];
    if (klass !== 'g' && klass !== 'p') return reply(400, 'Unable to determine applicable quota for ' + type);
    needed[klass] += v.vcpu * 1;
  }
  const quotas = { g: Number(env.gQuota), p: Number(env.pQuota) };
  for (const klass of ['g', 'p']) {
    if (quotas[klass] < needed[klass]) {
      return reply(400, `Order exceeds account quota limits. Needs ${needed[klass]} but account is limited to ${quotas[klass]}`);
    }
  }

  // In-flight guard. Terminal runs never come back from getActiveRun; a 'launched' run
  // older than the max run time is marked stale so it cannot block launches forever.
  const now = d.now();
  const maxRun = Number(env.benchmarkMaxRunSeconds) || DEFAULT_MAX_RUN_SECONDS;
  const active = await d.store.getActiveRun();
  if (active) {
    if (active.startedAt && now - active.startedAt > maxRun) {
      await d.store.putRunStatus(active.runId, Object.assign({}, active, { state: 'stale' }));
    } else {
      return reply(409, 'A benchmark run is already in progress.');
    }
  }

  // Resolve everything launch needs (arch, AMI, userdata, specs) BEFORE writing the
  // run record, so a throw here can never strand the active pointer.
  const maxSpotPrice = String(env.benchmarkMaxSpotPrice || DEFAULT_MAX_SPOT_PRICE);
  let ec2;
  const plans = [];
  try {
    const template = d.readUserdata();
    ec2 = d.ec2Factory(region);
    const subnets = subnetsFor(env, region);
    for (const type of types) {
      const architecture = familyFor(catalog, type).architecture || 'x86_64';
      const image = await findImage(ec2, d.amiNameFor(architecture), architecture);
      if (!image.ImageId) return reply(500, 'Unable to find a suitable AMI.');
      plans.push({ type, launchSpecifications: buildSpecs({ type, imageId: image.ImageId, template, subnets, env, region }) });
    }
  } catch (e) {
    console.log('launch preparation failed', e);
    return reply(500, 'Failed to prepare benchmark launch.');
  }

  const runId = d.newRunId();
  const record = { runId, state: 'launched', types, region, logPrefix: LOG_PREFIX, startedAt: now };

  // Write the run record before launching so concurrent requests hit the 409 guard
  // and results arriving early can find the run. Any throw below marks it 'failed'.
  await d.store.putRunStatus(runId, record);
  try {
    for (const { type, launchSpecifications } of plans) {
      try {
        await ec2.requestSpotFleet({
          SpotFleetRequestConfig: {
            AllocationStrategy: 'lowestPrice',
            IamFleetRole: env.iamFleetRole,
            InstanceInterruptionBehavior: 'terminate',
            LaunchSpecifications: launchSpecifications,
            SpotPrice: maxSpotPrice,
            TargetCapacity: 1,
            ReplaceUnhealthyInstances: false,
            TerminateInstancesWithExpiration: true,
            Type: 'request',
            ValidFrom: now,
            ValidUntil: now + maxRun,
          },
        }).promise();
      } catch (e) {
        console.log(`requestSpotFleet failed for ${type}`, e);
        throw new Error(`Failed to launch ${type}.`);
      }
    }
  } catch (e) {
    try { await d.store.putRunStatus(runId, Object.assign({}, record, { state: 'failed', error: e.message })); }
    catch (e2) { console.log('failed to mark run failed', e2); }
    return reply(500, e.message);
  }

  return reply(200, { runId, summary: { types, region, count: types.length } });
}

async function statusHandler(event, deps = {}) {
  const d = resolveDeps(deps);
  const run = await d.store.getActiveRun();
  if (!run) return respond(d.env, event, 200, { state: 'idle' });
  return respond(d.env, event, 200, run);
}

module.exports = { handler, statusHandler, DEFAULT_MAX_RUN_SECONDS, DEFAULT_MAX_SPOT_PRICE };

// One LaunchSpecification per AZ subnet for this instance type.
function buildSpecs({ type, imageId, template, subnets, env, region }) {
  const userData = Buffer.from(renderUserdata(template, { type, region, bucket: env.userdata_bucket })).toString('base64');
  const specTemplate = {
    ImageId: imageId,
    KeyName: 'npk-key',
    InstanceType: type,
    NetworkInterfaces: [{ DeviceIndex: 0, DeleteOnTermination: true, AssociatePublicIpAddress: true }],
    IamInstanceProfile: { Arn: env.instanceProfile },
    TagSpecifications: [{
      ResourceType: 'instance',
      Tags: [{ Key: 'ManifestPath', Value: `${LOG_PREFIX}${type}` }, { Key: 'instanceType', Value: type }],
    }],
    UserData: userData,
  };
  return Object.keys(subnets).map((az) => {
    const spec = JSON.parse(JSON.stringify(specTemplate));
    spec.NetworkInterfaces[0].SubnetId = subnets[az];
    return spec;
  });
}

