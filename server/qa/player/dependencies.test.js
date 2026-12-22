import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewDependencies } from './dependencies.js';

const origin = 'https://shop.test';
const affected = { package: { ecosystem: 'npm', name: 'fixture-package' }, versions: ['1.1.0'], ranges: [{ type: 'SEMVER', events: [{ introduced: '1.0.0' }, { fixed: '1.2.0' }] }] };
const advisory = { id: 'CVE-2099-12345', affected: [affected] };
const bundle = version => ({ origin, advisories: [advisory, advisory], lockfile: { packages: {
	'node_modules/fixture-package': { version }, 'node_modules/test/node_modules/fixture-package': { version }, 'node_modules/dev': { name: 'fixture-package', version: '1.1.0', dev: true }
} } });

test('dependency evidence deduplicates exact runtime versions and identifies the published fix', () => {
	const { candidates } = reviewDependencies(bundle('1.1.0'), origin);
	assert.equal(candidates.length, 1);
	assert.match(candidates[0].title, /fixture-package@1.1.0.*CVE-2099-12345/);
	assert.match(candidates[0].fix, /1\.2\.0/);
	assert.equal(reviewDependencies(bundle('1.2.0'), origin).candidates.length, 0);
});

test('a missing version, range alone, withdrawn record or unrelated origin cannot substantiate a finding', () => {
	const unknown = reviewDependencies(bundle('latest'), origin);
	assert.equal(unknown.candidates.length, 0);
	assert.ok(unknown.unknown);
	const input = bundle('1.1.0');
	input.advisories = [{ ...advisory, withdrawn: '2099-01-01' }, { ...advisory, affected: [{ ...affected, versions: [] }] }];
	assert.equal(reviewDependencies(input, origin).candidates.length, 0);
	assert.throws(() => reviewDependencies(input, 'https://other.test'));
});
