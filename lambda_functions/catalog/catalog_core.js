'use strict';

// Pure catalog logic. Callers pass already-fetched AWS responses; nothing here
// touches the network.

const G_VT_QUOTA = 'L-3819A6DF';
const P_QUOTA = 'L-7212CCBC';

const AMI_NAME_ARM64 = 'Deep Learning ARM64 Base AMI with Single CUDA (Amazon Linux 2023) ????????';
const AMI_NAME_X86 = 'Deep Learning Base AMI with Single CUDA (Amazon Linux 2023) ????????';

function quotaCodeFor(instanceType) {
  const family = String(instanceType).split('.')[0];
  if (/^(g|vt)/.test(family)) return G_VT_QUOTA;
  if (/^p/.test(family)) return P_QUOTA;
  return undefined;
}

function amiNameFor(architecture) {
  return architecture === 'arm64' ? AMI_NAME_ARM64 : AMI_NAME_X86;
}

function familyKeyFor(gpuInfoGpu) {
  return `${gpuInfoGpu.Manufacturer} ${gpuInfoGpu.Name}`;
}

// lastRefreshed and now are epoch seconds; ttlSeconds is a duration in seconds.
function isStale(lastRefreshed, ttlSeconds, now) {
  return now - lastRefreshed > ttlSeconds;
}

function materialize(describeTypesByRegion, offeringsByRegion) {
  const families = {};
  const regions = {};

  for (const items of Object.values(describeTypesByRegion || {})) {
    for (const item of items || []) {
      const gpus = item.GpuInfo && item.GpuInfo.Gpus;
      if (!gpus || gpus.length === 0) continue;

      const gpu = gpus[0];
      const key = familyKeyFor(gpu);
      if (!families[key]) {
        families[key] = {
          gpu: gpu.Name,
          architecture: item.ProcessorInfo.SupportedArchitectures[0],
          quotaCode: quotaCodeFor(item.InstanceType),
          instances: {},
        };
      }
      families[key].instances[item.InstanceType] = {
        gpuCount: gpu.Count,
        vcpu: item.VCpuInfo.DefaultVCpus,
      };
    }
  }

  for (const [region, byType] of Object.entries(offeringsByRegion || {})) {
    regions[region] = {};
    for (const [instanceType, zones] of Object.entries(byType || {})) {
      if (zones && zones.length > 0) regions[region][instanceType] = zones;
    }
  }

  return { schemaVersion: 1, families, regions };
}

// Pure: returns a new catalog with speedsByType[instanceType] attached at
// families[owner].speeds[instanceType]. Types with no owning family are dropped.
function mergeSpeeds(catalog, speedsByType) {
  const familyOf = {};
  for (const [key, fam] of Object.entries(catalog.families || {})) {
    for (const type of Object.keys((fam && fam.instances) || {})) familyOf[type] = key;
  }

  const families = {};
  for (const [key, fam] of Object.entries(catalog.families || {})) {
    families[key] = Object.assign({}, fam);
  }

  for (const [type, speeds] of Object.entries(speedsByType || {})) {
    const key = familyOf[type];
    if (!key) continue;
    const prior = (catalog.families[key] && catalog.families[key].speeds) || {};
    families[key].speeds = Object.assign({}, prior, families[key].speeds, { [type]: speeds });
  }

  return Object.assign({}, catalog, { families });
}

module.exports = {
  mergeSpeeds,
  quotaCodeFor,
  amiNameFor,
  familyKeyFor,
  isStale,
  materialize,
};
