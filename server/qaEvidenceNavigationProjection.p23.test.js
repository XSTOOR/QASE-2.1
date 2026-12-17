/**
 * Phase 2.3 (#24825/#24826) — qa-evidence navigation projection regression.
 *
 * The DEV navigation engine publishes findings with data {checkId, module,
 * failureType, expectedDestination, actualDestination, observedHeading,
 * evidenceRefs} (navigationEngine.js navigationFinding). The /qa-evidence
 * projection must forward the full check record so the Results module can
 * render link label / expected + actual destination / observed heading /
 * test status / plain-language description / screenshot, linked by the same
 * NAV-XXX check id the Activity feed and state.navigationChecks carry.
 *
 * Backward compatibility: a Phase-1.3 style finding (data.link) and a
 * legacy finding (no structured data) keep their prior projected shape.
 */
import './testWorkingDirectory.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApplication } from './app.js';
import { createInstanceAccess } from './instanceAccess.js';
import { createQaState } from './qa/engine.js';
import { createMemoryServices, TEST_TENANT } from './app.test.js';

// TEST_TENANT is imported; a local redeclaration shadowed it before.

function createSession(options = {}) {
	const now = Date.now();
	return {
		id: randomUUID(), mode: 'qa', title: 'nav projection run', createdAt: now, updatedAt: now,
		status: 'done', targetUrl: 'https://site.test/', messages: [], activities: [], todos: [],
		report: { verdict: 'fail', summary: 'x', notCovered: [] },
		...options
	};
}
void createSession;

async function startFixture() {
	const memory = createMemoryServices();
	const session = memory.services.runs.create('nav projection run');
	session.mode = 'qa';
	session.hybrid = createQaState({});
	session.hybrid.status = 'done';
	session.hybrid.phases.publish = { status: 'done' };
	const application = createApplication({ services: memory.services, access: createInstanceAccess({ tenantContext: TEST_TENANT }) });
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const close = async () => { await application.whenIdle?.(); await new Promise(resolve => server.close(resolve)); };
	return { session, origin, close };
}

test('qa-evidence projects the navigation engine check record with check id, destinations, heading and evidence (#24825)', async t => {
	const finding = {
		id: 'f-nav-1', ts: 1000, expected: 'Reach Contact', severity: 'high', status: 'open', category: 'navigation', detector: 'navigation.destination_mismatch',
		title: '"Contact" link navigates to the wrong destination', actual: 'The "Contact" link navigated to /about.',
		url: 'https://site.test/', artifactId: 'ART-NAV-1',
		scenarioIds: ['navigation_checks:/|/'],
		data: {
			checkId: 'NAV-003', module: 'Navigation Testing', failureType: 'Incorrect Navigation / Destination Mismatch',
			expectedDestination: 'https://site.test/contact', actualDestination: 'https://site.test/about',
			observedHeading: 'About us', comparison: { destinationMatch: false },
			evidenceRefs: [{ ref: 'NAV-003-failure.png', id: 'nav-fail-1' }]
		}
	};
	const fixture = await startFixture();
	t.after(() => fixture.close());
	fixture.session.findings = [finding];

	const response = await fetch(`${fixture.origin}/api/sessions/${fixture.session.id}/qa-evidence`);
	assert.equal(response.status, 200);
	const payload = await response.json();
	const projected = payload.findings[0];

	assert.equal(projected.checkId, 'NAV-003', 'NAV check id projected');
	assert.deepEqual(projected.checkIds, ['NAV-003', 'navigation_checks:/|/'], 'check id leads the check id list');
	assert.equal(projected.expectedDestination, 'https://site.test/contact');
	assert.equal(projected.actualDestination, 'https://site.test/about');
	assert.equal(projected.observedHeading, 'About us');
	assert.equal(projected.failureType, 'Incorrect Navigation / Destination Mismatch');
	assert.equal(projected.module, 'Navigation Testing');
	assert.equal(projected.heading, 'About us', 'heading falls through observedHeading');
	assert.deepEqual(projected.evidenceRefs, [{ ref: 'NAV-003-failure.png', id: 'nav-fail-1' }], 'screenshot evidence refs projected');
});

test('qa-evidence keeps the Phase 1.3 data.link projection and the legacy shape unchanged (#24825)', async t => {
	const p13 = {
		id: 'f-p13', ts: 1001, detector: 'navigation.link', expected: 'Reach Contact', actual: 'Reached About', severity: 'high', status: 'open', category: 'navigation', title: 'Contact link lands on About',
		url: 'https://site.test/about', artifactId: 'ART-NAV-1', scenarioIds: ['scen-contact-link'],
		data: { link: { source: 'https://site.test/', href: '/contact', destination: 'https://site.test/about', status: 200, heading: 'About Us' }, linkLabel: 'Contact Us' }
	};
	const legacy = { id: 'f-old', ts: 1002, detector: 'layout.overlap', expected: 'No overlap', actual: 'Text overlaps', severity: 'medium', status: 'open', category: 'layout', title: 'Text overlaps', url: 'https://site.test/x' };
	const fixture = await startFixture();
	t.after(() => fixture.close());
	fixture.session.findings = [p13, legacy];

	const response = await fetch(`${fixture.origin}/api/sessions/${fixture.session.id}/qa-evidence`);
	const payload = await response.json();
	const projectedP13 = payload.findings.find(f => f.id === 'f-p13');
	const projectedLegacy = payload.findings.find(f => f.id === 'f-old');

	assert.deepEqual(projectedP13.navigation, { source: 'https://site.test/', href: '/contact', destination: 'https://site.test/about', status: 200, heading: 'About Us', label: 'Contact Us' }, 'Phase 1.3 triple intact');
	assert.equal(projectedP13.heading, 'About Us');
	assert.equal(projectedP13.checkId, undefined, 'no NAV check id invented for a Phase 1.3 record');
	assert.deepEqual(projectedP13.checkIds, ['scen-contact-link']);
	assert.equal(projectedLegacy.navigation, undefined);
	assert.equal(projectedLegacy.checkId, undefined);
	assert.equal(projectedLegacy.checkIds, undefined);
	assert.equal(projectedLegacy.heading, undefined);
});
