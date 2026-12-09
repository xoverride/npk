'use strict';

// Validate the requested instance type and region against the runtime GPU catalog.
function validateInstanceAndRegion(catalog, instanceType, region) {
	const vcpus = {};
	Object.values(catalog.families || {}).forEach((family) => {
		Object.entries(family.instances || {}).forEach(([type, info]) => {
			vcpus[type] = info.vcpu;
		});
	});

	if (Object.keys(vcpus).indexOf(instanceType) < 0) {
		return { ok: false, status: 400, msg: instanceType + " is not a valid or allowed instance type." };
	}

	const allowedRegions = Object.keys(catalog.regions || {}).filter((r) => catalog.regions[r] && catalog.regions[r][instanceType]);
	if (allowedRegions.indexOf(region) < 0) {
		return { ok: false, status: 400, msg: region + " is not a valid or allowed region" };
	}

	return { ok: true, vcpu: vcpus[instanceType] };
}

module.exports = { validateInstanceAndRegion };
