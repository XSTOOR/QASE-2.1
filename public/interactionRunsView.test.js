/**
 * Unified DOM Interaction Testing — Phase 3 frontend card tests (#25136).
 * Covers: appendInteractionRunsCard honesty contract (absence, step
 * timeline, evidence link URL, sanitization, fan-out/safari rows).
 * Run: node --test public/interactionRunsView.test.js
 */
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendInteractionRunsCard } from './interactionRunsView.js';

// Minimal DOM stub: the module uses document.createElement only.
function stubDocument() {
	const element = (tag) => ({
		tagName: tag,
		className: '',
		textContent: '',
		href: '',
		target: '',
		rel: '',
		children: [],
		dataset: {},
		appendChild(child) { this.children.push(child); return child; },
		append(...nodes) { for (const n of nodes) this.children.push(n); }
	});
	globalThis.document = { createElement: tag => element(tag) };
	return globalThis.document;
}

function freshRoot() {
	return { children: [], appendChild(child) { this.children.push(child); return child; }, append(...n) { this.children.push(...n); } };
}

const CYCLES = [
	{
		interactionRunId: 'interaction-chromium-run-1-1700000000000',
		engine: 'chromium',
		status: 'partially completed',
		summary: { stepsExecuted: 12, stepsTotal: 12, passed: 7, failed: 2, refused: 2 },
		steps: [
			{ verb: 'click', locator: '#save', status: 'Passed', timings: { durationMs: 120 }, evidenceReferences: [{ artifactId: 'ART-ABCD1234', kind: 'screenshot' }] },
			{ verb: 'fill', locator: '#name', status: 'Refused', reason: 'Duplicate-submission prevention' },
			{ verb: 'click', locator: 'x'.repeat(200), status: 'Passed' }
		],
		crossEngine: [{ engine: 'firefox', status: 'environment_not_available', reason: 'No action router registered.' }],
		safariWebDriver: { available: false, status: 'environment_not_available', reason: 'requires macOS' }
	}
];

test('card renders nothing without cycles (honest absence)', () => {
	stubDocument();
	for (const cycles of [undefined, [], [null, null]]) {
		const root = freshRoot();
		appendInteractionRunsCard(root, null, cycles, { sessionId: 'run-1' });
		assert.equal(root.children.length, 0);
	}
});

test('card renders cycle header, step timeline and per-engine rows', () => {
	stubDocument();
	const root = freshRoot();
	appendInteractionRunsCard(root, null, CYCLES, { sessionId: 'run-1' });
	assert.ok(root.children.length > 0, 'card content');
	const html = JSON.stringify(collectText(root));
	assert.ok(html.includes('Unified DOM Interaction Testing (steps)'), 'title');
	assert.ok(html.includes('12 step(s)'), 'summary count');
	assert.ok(html.includes('click · #save · Passed'), 'step line');
	assert.ok(html.includes('120ms'), 'timing');
	assert.ok(html.includes('Refused — Duplicate-submission prevention'), 'refused reason');
	assert.ok(html.includes('Fan-out firefox: environment_not_available'), 'fan-out row');
	assert.ok(html.includes('Safari WebDriver: environment_not_available'), 'safari row');
});

test('long locator is truncated (sanitized display)', () => {
	stubDocument();
	const root = freshRoot();
	appendInteractionRunsCard(root, null, CYCLES, { sessionId: 'run-1' });
	const html = JSON.stringify(collectText(root));
	assert.ok(!html.includes('x'.repeat(130)), 'locator truncated at 120 + ellipsis');
});

test('evidence link uses the artifact URL pattern and opens in a new tab', () => {
	stubDocument();
	const root = freshRoot();
	appendInteractionRunsCard(root, null, CYCLES, { sessionId: 'run 1' });
	const links = collectElements(root).filter(el => el.tagName === 'a');
	assert.equal(links.length, 1, 'one evidence link');
	assert.equal(links[0].href, '/api/sessions/run%201/artifacts/ART-ABCD1234');
	assert.equal(links[0].target, '_blank');
	assert.equal(links[0].rel, 'noopener');
});

test('more-steps note appears when the timeline is truncated to 10', () => {
	stubDocument();
	const cycle = { ...CYCLES[0], steps: Array.from({ length: 15 }, (_, i) => ({ verb: 'click', locator: `#el${i}`, status: 'Passed' })) };
	const root = freshRoot();
	appendInteractionRunsCard(root, null, [cycle], { sessionId: 'run-1' });
	const html = JSON.stringify(collectText(root));
	assert.ok(html.includes('5 more step(s) not shown'), 'truncation note');
});

function collectText(el, out = []) {
	if (el.textContent) out.push(el.textContent);
	for (const kid of el.children ?? []) collectText(kid, out);
	return out;
}

function collectElements(el, out = []) {
	out.push(el);
	for (const kid of el.children ?? []) collectElements(kid, out);
	return out;
}
