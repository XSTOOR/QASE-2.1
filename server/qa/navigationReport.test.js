import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, verdictFor } from './report.js';
import { buildNavigationDiagnostics, navigationFailureHeadline } from './navigationDiagnostics.js';

const models = { reasonerAvailable: () => false, state: { reasoner: { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, enabled: false, lastError: null }, jev: { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, enabled: false, lastError: null } } };
const coverage = { pages: 1, viewports: ['desktop'], interactions: 0, forms: 0, securityChecks: 0 };

test('blocked run WITH diagnostics renders the structured summary, not the generic sentence', () => {
	const navigationFailure = buildNavigationDiagnostics({
		targetUrl: 'https://drytis.com/', browser: 'Safari', browserVersion: '26.5', engine: 'webkit',
		executionHost: 'the QASE host', attemptCount: 3, category: 'browser_launch',
		originalError: 'browserType.launch: Target page, context or browser has been closed',
		stage: 'Navigation', navigationTimeoutMs: 30000
	});
	const report = buildReport({ session: { targetUrl: 'https://drytis.com/' }, findings: [], dismissed: [], coverage, limitations: [{ message: 'Observe did not complete: ...' }], models, triageStats: {}, loaded: false, navigationFailure });
	assert.equal(report.verdict, 'blocked');
	assert.match(report.summary, /browser_launch/);
	assert.match(report.summary, /Target page, context or browser has been closed/);
	assert.match(report.summary, /Recommended action:/);
	assert.doesNotMatch(report.summary, /See the limitations for the exact error\.$/);
	// the record itself is exposed for the frontend / md / pdf renderers
	assert.equal(report.navigationFailure.category, 'browser_launch');
	assert.equal(report.navigationFailure.attemptCount, 3);
	assert.ok(report.navigationFailure.reportText.includes('Error category: browser_launch'));
	assert.ok(report.navigationFailure.headline.includes('browser_launch'));
});

test('blocked run WITHOUT diagnostics renders the legacy generic sentence (byte-identical)', () => {
	const report = buildReport({ session: { targetUrl: 'https://x.test/' }, findings: [], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: false });
	assert.equal(report.verdict, 'blocked');
	assert.equal(report.summary, 'QASE could not load https://x.test/, so no testing was possible. See the limitations for the exact error.');
	assert.equal(report.navigationFailure, undefined);
});

test('loaded run never carries a navigationFailure record', () => {
	const report = buildReport({ session: { targetUrl: 'https://x.test/' }, findings: [{ title: 'A', severity: 'low' }], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: true });
	assert.notEqual(report.verdict, 'blocked');
	assert.equal(report.navigationFailure, undefined);
});

test('dns_failure diagnostics render the DNS recommended action and attempts detail', () => {
	const navigationFailure = buildNavigationDiagnostics({ targetUrl: 'http://nope.invalid/', category: 'dns_failure', originalError: 'net::ERR_NAME_NOT_RESOLVED', attemptCount: 2 });
	const report = buildReport({ session: { targetUrl: 'http://nope.invalid/' }, findings: [], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: false, navigationFailure });
	assert.match(report.summary, /dns_failure/);
	assert.match(report.navigationFailure.reportText, /Retry attempts: 2/);
	assert.match(report.navigationFailure.reportText, /verify DNS/i);
});

test('headline is category-specific and bounded', () => {
	const line = navigationFailureHeadline(buildNavigationDiagnostics({ targetUrl: 'https://a.test/', browser: 'Safari', category: 'ssl_certificate', originalError: 'net::ERR_CERT_AUTHORITY_INVALID', attemptCount: 1 }));
	assert.match(line, /ssl_certificate/);
	assert.match(line, /does not bypass certificate validation/);
	assert.ok(line.length < 600);
});

/**
 * #24510 — report carries the navigation Check ID, destinations and observed
 * heading on the finding, the evidence reference names the screenshot, and
 * the qaEngine block carries the navigation check records. A run without
 * navigation checks keeps the exact legacy report shape.
 */

const navFinding = () => ({
	id: 'f1', title: '"Contact" link navigates to the wrong destination (/about instead of /contact)',
	severity: 'high', category: 'navigation', detector: 'navigation.destination_mismatch', source: 'detector',
	url: 'https://lab.test/navlab', actual: 'The application navigated to /about instead of the expected /contact destination.',
	data: {
		checkId: 'NAV-001',
		failureType: 'Incorrect Navigation / Destination Mismatch',
		expectedDestination: '/contact',
		actualDestination: 'https://lab.test/about',
		observedHeading: 'About us'
	},
	evidenceRefs: [{ type: 'screenshot', id: 'ART-00000001', ref: 'NAV-001-failure.png' }]
});

const adaptiveStub = () => ({ gate: { status: 'complete', checks: [] }, plan: { scenarios: [], revisions: [] }, graph: { pages: {}, transitions: [], roles: [], auth: {}, features: {} }, observation: null, coverageRows: [], routing: { decisions: [] }, routingSummary: { decisions: 0, byModel: {}, escalations: 0, fallbacks: 0 }, authEvents: [], signedIn: false, blocked: {} });

test('report carries the Check ID, destinations and observed heading on the finding', () => {
	const report = buildReport({ session: { targetUrl: 'https://lab.test/' }, findings: [navFinding()], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: true, adaptive: adaptiveStub() });
	const line = JSON.stringify(report);
	assert.match(line, /Check ID: NAV-001/);
	assert.match(line, /expected destination: \/contact/);
	assert.match(line, /actual destination: \/about/);
	assert.match(line, /About us/);
});

test('report evidence reference names the NAV-001-failure.png screenshot', () => {
	const report = buildReport({ session: { targetUrl: 'https://lab.test/' }, findings: [navFinding()], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: true, adaptive: adaptiveStub() });
	assert.match(JSON.stringify(report), /NAV-001-failure\.png/);
});

test('report qaEngine block carries the navigation check records with their Check IDs', () => {
	const report = buildReport({
		session: { targetUrl: 'https://lab.test/', hybrid: { plan: { scenarios: [] }, navigationChecks: [{ checkId: 'NAV-001', label: 'contact', status: 'FAILED', outcome: 'destination_mismatch', expected: '/contact', actual: 'https://lab.test/about', observedHeading: 'About us', screenshot: 'NAV-001-failure.png' }] } },
		findings: [navFinding()], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: true, adaptive: adaptiveStub()
	});
	assert.equal(report.qaEngine.navigationChecks[0].checkId, 'NAV-001');
	assert.equal(report.qaEngine.navigationChecks[0].status, 'FAILED');
	assert.equal(report.qaEngine.navigationChecks[0].observedHeading, 'About us');
});

test('a run without navigation checks keeps the exact legacy report shape', () => {
	const report = buildReport({ session: { targetUrl: 'https://x.test/' }, findings: [{ title: 'A', severity: 'low', category: 'layout', detector: 'page.text_overlap' }], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: true });
	assert.equal(report.qaEngine.navigationChecks, undefined);
});
