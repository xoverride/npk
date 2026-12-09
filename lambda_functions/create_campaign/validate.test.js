'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { validateInstanceAndRegion } = require('./validate');

const catalog = {
	families: {
		g5: {
			gpu: 'A10G', architecture: 'x86_64', quotaCode: 'L-DB2E81BA',
			instances: { 'g5.xlarge': { gpuCount: 1, vcpu: 4 } }
		}
	},
	regions: {
		'us-east-1': { 'g5.xlarge': ['us-east-1a'] },
		'us-west-2': {}
	}
};

test('type offered in region passes and returns vcpu', () => {
	const r = validateInstanceAndRegion(catalog, 'g5.xlarge', 'us-east-1');
	assert.deepStrictEqual(r, { ok: true, vcpu: 4 });
});

test('type absent from catalog is rejected', () => {
	const r = validateInstanceAndRegion(catalog, 'p9.fake', 'us-east-1');
	assert.strictEqual(r.ok, false);
	assert.strictEqual(r.status, 400);
	assert.match(r.msg, /p9\.fake is not a valid or allowed instance type\./);
});

test('region that does not offer the type is rejected', () => {
	const r = validateInstanceAndRegion(catalog, 'g5.xlarge', 'us-west-2');
	assert.strictEqual(r.ok, false);
	assert.strictEqual(r.status, 400);
	assert.match(r.msg, /us-west-2 is not a valid or allowed region/);
});
