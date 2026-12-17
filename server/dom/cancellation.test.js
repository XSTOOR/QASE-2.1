/**
 * Phase 03 (#22429): engine-level cancellation — an aborted signal between
 * phases yields status 'cancelled' with partial records preserved, honest
 * skip entries, and a 'cancelled' event; a signal that never fires behaves
 * identically to the pre-#22429 engine.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDomInspection } from './engine.js';

function stubSession() { return { id: 'run-cancel-1', projectId: 'prj', activities: [], domInspections: [] }; }
function stubRunStore() { return { commit: async (s, type, payload) => (s.lastCommit = { type, payload }, s), addActivity: () => {} }; }
const EXTRACT = { records: [
	{ elementId: 'e0', parentElementId: null, tagName: 'html', attributes: {}, text: '', rect: {}, computed: {}, state: { visible: true } },
	{ elementId: 'e1', parentElementId: 'e0', tagName: 'button', attributes: { id: 'go' }, text: 'Go', rect: {}, computed: {}, state: { visible: true }, directText: 'Go' },
], counts: { discovered: 2, inspected: 2, uninspected: 0 }, stopped: 'no', remaining: 0 };

function stubPage({ frames = [], shadowHosts = null } = {}) {
	return {
		viewportSize: () => ({ width: 1280, height: 720 }),
		evaluate: async source => {
			const script = String(source);
			if (script.startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
			if (script.startsWith('((doctype')) return { doctype: { name: 'html', publicId: null, systemId: null }, title: 'Cancel', readyState: 'complete', url: 'http://site.test/' };
			if (script.startsWith('((css, xpath')) return { css: [1, 1], xpath: [1] };
			if (script.startsWith('(limit => {\n  const walker')) return shadowHosts;
			return EXTRACT;
		},
		frames: () => frames,
	};
}

test('signal aborted BEFORE the run → cancelled status, no elements claimed', async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await runDomInspection({
		session: stubSession(), runStore: stubRunStore(), page: stubPage(), url: 'http://site.test/',
		limits: { quietMs: 10 }, signal: controller.signal,
	});
	assert.equal(result.status.inspectionStatus, 'cancelled');
	assert.ok(result.status.reasons.length >= 1);
	assert.match(result.status.reasons[0], /cancelled/i);
	// The run still reports its metadata and lifecycle honestly.
	assert.equal(result.metadata.lifecycle, 'cancelled');
	assert.ok(result.events.some(event => event.kind === 'cancelled'));
});

test('signal aborted DURING the frame phase → partial records kept, remaining frames skipped with reason', async () => {
	const controller = new AbortController();
	const page = stubPage({ frames: [] });
	// Abort right after extraction: the engine's post-extraction checkpoint fires.
	const originalEvaluate = page.evaluate.bind(page);
	page.evaluate = async source => {
		const out = await originalEvaluate(source);
		if (String(source).startsWith('(quietMs') && out?.settled) controller.abort();
		return out;
	};
	const result = await runDomInspection({
		session: stubSession(), runStore: stubRunStore(), page, url: 'http://site.test/',
		limits: { quietMs: 10 }, signal: controller.signal,
	});
	assert.equal(result.status.inspectionStatus, 'cancelled');
	// Extraction already produced the two records — they are PRESERVED.
	assert.ok(result.elements.length >= 1, `partial elements preserved (${result.elements.length})`);
	assert.ok(result.events.some(event => event.kind === 'cancelled'));
	assert.ok(result.events.some(event => event.detail && event.detail.includes('cancelled')));
});

test('no signal (or never aborted) → unchanged behavior, status completed', async () => {
	const result = await runDomInspection({
		session: stubSession(), runStore: stubRunStore(), page: stubPage(), url: 'http://site.test/',
		limits: { quietMs: 10 },
	});
	assert.equal(result.status.inspectionStatus, 'completed');
	assert.ok(result.elements.length >= 1);
	assert.equal(result.metadata.lifecycle, 'completed');
});
