/**
 * DAE F6 (#24625): deterministic security policy unit tests.
 * Zero LLM calls — everything here is pure observation evaluation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DEFAULT_SECURITY_POLICY, resolveSecurityPolicy, parsePermissionsPolicy,
	buildPermissionsPolicy, parseHsts, evaluateSecurityPolicy
} from './securityPolicy.js';

test('default policy is frozen and canonical', () => {
	assert.equal(typeof DEFAULT_SECURITY_POLICY, 'object');
	assert.ok(Object.isFrozen(DEFAULT_SECURITY_POLICY));
	assert.deepEqual(buildPermissionsPolicy(DEFAULT_SECURITY_POLICY.permissionsPolicy.disallowedWideOpen),
		['geolocation', 'camera', 'microphone', 'payment', 'usb', 'idle-detection']);
});

test('resolveSecurityPolicy: no env → default, no warnings', () => {
	const { policy, source, warnings } = resolveSecurityPolicy({});
	assert.equal(source, 'default');
	assert.deepEqual(warnings, []);
	assert.equal(policy, DEFAULT_SECURITY_POLICY);
});

test('resolveSecurityPolicy: valid JSON env override is merged', () => {
	const { policy, source } = resolveSecurityPolicy({ QASE_SECURITY_POLICY: JSON.stringify({ hsts: { minMaxAge: 60 } }) });
	assert.equal(source, 'env');
	assert.equal(policy.hsts.minMaxAge, 60);
	assert.equal(policy.hsts.required, DEFAULT_SECURITY_POLICY.hsts.required, 'section deep-merge keeps sibling keys');
	assert.equal(policy.nosniff, DEFAULT_SECURITY_POLICY.nosniff); // untouched keys keep defaults
});

test('resolveSecurityPolicy: partial section override does NOT drop section siblings (deep merge)', () => {
	const { policy } = resolveSecurityPolicy({ QASE_SECURITY_POLICY: JSON.stringify({ permissionsPolicy: { required: true } }) });
	assert.equal(policy.permissionsPolicy.required, true);
	assert.deepEqual(policy.permissionsPolicy.disallowedWideOpen, DEFAULT_SECURITY_POLICY.permissionsPolicy.disallowedWideOpen,
		'disallowedWideOpen survives a partial override (WARN 2 fix)');
});

test('policy candidates carry remediation text (SECURITY_FIX entries)', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'permissions-policy': 'geolocation=*' }, https: true });
	const finding = findings.find(f => f.detector === 'security.policy.permissions_policy_wide_open');
	assert.ok(finding.fix, 'wide_open has a fix');
	assert.match(finding.fix, /Permissions-Policy/);
	const weak = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=100' }, https: true });
	assert.match(weak.find(f => f.detector === 'security.policy.hsts_weak').fix, /max-age=31536000/);
});

test('resolveSecurityPolicy: invalid JSON falls back to default with an honest warning', () => {
	const { policy, source, warnings } = resolveSecurityPolicy({ QASE_SECURITY_POLICY: '{not json' });
	assert.equal(source, 'default');
	assert.equal(policy, DEFAULT_SECURITY_POLICY);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /QASE_SECURITY_POLICY ignored/);
});

test('resolveSecurityPolicy: non-object JSON rejected honestly', () => {
	const { source, warnings } = resolveSecurityPolicy({ QASE_SECURITY_POLICY: '["array"]' });
	assert.equal(source, 'default');
	assert.ok(warnings.length >= 1);
});

test('parsePermissionsPolicy: feature=() disables, feature=(origin) restricts, feature=* wide open', () => {
	const { directives } = parsePermissionsPolicy('geolocation=(), camera=(https://trusted.example), microphone=*');
	const geo = directives.find(d => d.feature === 'geolocation');
	assert.deepEqual(geo.allowlist, []);
	const cam = directives.find(d => d.feature === 'camera');
	assert.deepEqual(cam.allowlist, ['https://trusted.example']);
	const mic = directives.find(d => d.feature === 'microphone');
	assert.deepEqual(mic.allowlist, ['*']);
	assert.ok(directives.every(d => !d.malformed));
});

test('parsePermissionsPolicy: malformed directives are flagged, never guessed', () => {
	const { directives } = parsePermissionsPolicy('camera, geolocation=notparens');
	const cam = directives.find(d => d.raw === 'camera');
	assert.equal(cam.feature, 'camera'); // bare feature = default policy, parseable
	const geo = directives.find(d => d.raw === 'geolocation=notparens');
	assert.ok(geo.malformed, 'unparenthesized allowlist is flagged');
});

test('parsePermissionsPolicy: empty allowlist = valid disable-everywhere', () => {
	const { directives } = parsePermissionsPolicy('camera=()');
	const cam = directives.find(d => d.feature === 'camera');
	assert.deepEqual(cam.allowlist, []);
	assert.ok(!cam.malformed, "'()' disables the feature everywhere — valid syntax");
});

test('parseHsts parses max-age, includeSubDomains, preload', () => {
	const parsed = parseHsts('max-age=31536000; includeSubDomains; preload');
	assert.equal(parsed.maxAge, 31536000);
	assert.ok(parsed.includeSubDomains);
	assert.ok(parsed.preload);
	assert.equal(parsed.error, null);
});

test('parseHsts: unrecognized content → error, maxAge null', () => {
	const parsed = parseHsts('garbage');
	assert.equal(parsed.maxAge, null);
	assert.ok(parsed.error);
});

test('evaluateSecurityPolicy: missing Permissions-Policy → info finding (default: not required... wait, required:false means NO finding)', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: {}, https: true });
	// required:false by default — a missing header is NOT a finding by itself
	assert.ok(!findings.some(f => f.detector === 'security.policy.permissions_policy_missing'));
});

test('evaluateSecurityPolicy: missing Permissions-Policy IS a finding when policy requires it', () => {
	const findings = evaluateSecurityPolicy(
		{ url: 'https://a.example/', headers: {}, https: true },
		{ policy: { ...DEFAULT_SECURITY_POLICY, permissionsPolicy: { required: true } } }
	);
	const finding = findings.find(f => f.detector === 'security.policy.permissions_policy_missing');
	assert.ok(finding, 'missing-header finding present when required');
	assert.equal(finding.severity, 'info');
	// Impact explained, never "missing header" alone
	assert.match(finding.actual, /impact|Nothing is|defense-in-depth/i);
});

test('evaluateSecurityPolicy: wide-open powerful features → low finding', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'permissions-policy': 'geolocation=*, camera=*' }, https: true });
	const finding = findings.find(f => f.detector === 'security.policy.permissions_policy_wide_open');
	assert.ok(finding);
	assert.equal(finding.severity, 'low');
	assert.match(finding.actual, /geolocation/);
	assert.match(finding.expected, /restricted to trusted origins/);
});

test('evaluateSecurityPolicy: restricted features produce no wide-open finding', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'permissions-policy': 'geolocation=(), camera=(self)' }, https: true });
	assert.ok(!findings.some(f => f.detector === 'security.policy.permissions_policy_wide_open'));
});

test('evaluateSecurityPolicy: malformed Permissions-Policy → low finding, browsers-ignore-impact explained', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'permissions-policy': 'geolocation=notparens' }, https: true });
	const finding = findings.find(f => f.detector === 'security.policy.permissions_policy_malformed');
	assert.ok(finding);
	assert.match(finding.actual, /Unparseable directive/);
});

test('evaluateSecurityPolicy: HSTS below policy min → hsts_weak finding', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=100' }, https: true });
	const finding = findings.find(f => f.detector === 'security.policy.hsts_weak');
	assert.ok(finding, `expected hsts_weak, got ${findings.map(f => f.detector)}`);
	assert.match(finding.actual, /max-age=100s/);
	assert.equal(finding.severity, 'low');
});

test('evaluateSecurityPolicy: HSTS above minimum → no finding', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=31536000' }, https: true });
	assert.ok(!findings.some(f => f.detector === 'security.policy.hsts_weak'));
});

test('evaluateSecurityPolicy: malformed HSTS → hsts_missing (malformed variant), deduped against existing keys', () => {
	const existingKeys = new Set();
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'nonsense' }, https: true }, { existingKeys });
	const finding = findings.find(f => f.detector === 'security.policy.hsts_missing');
	assert.ok(finding);
	assert.match(finding.actual, /unparseable/i);
	// And with the key already present (auditOrigin reported it first), suppressed:
	const deduped = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'nonsense' }, https: true }, { existingKeys: new Set(['hsts_missing']) });
	assert.ok(!deduped.some(f => f.detector === 'security.policy.hsts_missing'));
});

test('evaluateSecurityPolicy: findings use the existing candidate shape (id/category/severity/detector)', () => {
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=1' }, https: true });
	for (const finding of findings) {
		assert.ok(finding.id, 'candidate id');
		assert.equal(finding.category, 'security');
		assert.match(finding.detector, /^security\.policy\./);
		assert.ok(finding.title && finding.actual && finding.expected, 'title/actual/expected');
	}
});

test('policy override through env changes the HSTS floor', () => {
	const { policy } = resolveSecurityPolicy({ QASE_SECURITY_POLICY: JSON.stringify({ hsts: { minMaxAge: 60 } }) });
	const findings = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=100' }, https: true }, { policy });
	assert.ok(!findings.some(f => f.detector === 'security.policy.hsts_weak'), '100s >= overridden 60s floor');
	const stricter = evaluateSecurityPolicy({ url: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=100' }, https: true }, { policy: DEFAULT_SECURITY_POLICY });
	assert.ok(stricter.some(f => f.detector === 'security.policy.hsts_weak'), '100s < default 180-day floor');
});
