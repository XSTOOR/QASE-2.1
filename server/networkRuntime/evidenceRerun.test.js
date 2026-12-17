import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	isVisuallyRelevant,
	captureIssueEvidence,
	sanitizeRerunUrl,
	normalizeRerunRequest,
	recordRerunCycle,
} from './evidenceRerun.js';

const issue = (category, extra = {}) => ({ id: 'nr-1', category, fingerprint: 'abc123', severity: 'medium', ...extra });

test('#24359: isVisuallyRelevant — only user-visible categories get screenshots', () => {
	assert.equal(isVisuallyRelevant(issue('http-5xx-response')), true);
	assert.equal(isVisuallyRelevant(issue('image-resource-failure')), true);
	assert.equal(isVisuallyRelevant(issue('uncaught-js-exception')), true);
	assert.equal(isVisuallyRelevant(issue('mixed-content')), true);
	// Background-only failures gain nothing from a page screenshot.
	assert.equal(isVisuallyRelevant(issue('websocket-connection-failure')), false);
	assert.equal(isVisuallyRelevant(issue('streaming-failure')), false);
	assert.equal(isVisuallyRelevant(issue('api-response-failure')), false);
	assert.equal(isVisuallyRelevant(issue('duplicate-network-request')), false);
	assert.equal(isVisuallyRelevant(issue('slow-resource-loading')), false);
	assert.equal(isVisuallyRelevant(null), false);
});

test('#24359: no live page → honest not-captured notes, never fabricated refs', async () => {
	const issues = [issue('http-5xx-response'), issue('image-resource-failure')];
	const result = await captureIssueEvidence(issues, {});
	assert.equal(result.captured, 0);
	assert.equal(result.skipped, 2);
	assert.match(result.reason, /no live page/);
	for (const i of issues) {
		assert.equal(i.screenshotRef, undefined);
		assert.ok(i.evidenceNote.includes('not captured'));
	}
});

test('#24359: capture stores artifacts via the artifact store and links refs', async () => {
	const saved = [];
	const artifactStore = {
		save: async (session, spec) => {
			const artifactId = `ART-${String(saved.length + 1).padStart(8, '0')}`;
			saved.push(spec);
			return { artifactId, bytes: spec.bytes.length, fileName: spec.fileName };
		},
	};
	const page = { screenshot: async () => Buffer.alloc(10) };
	const session = { id: 'run-1' };
	const issues = [issue('http-5xx-response'), issue('websocket-connection-failure')];
	const result = await captureIssueEvidence(issues, { page, artifactStore, session });
	assert.equal(result.captured, 1); // only the visually relevant one
	assert.equal(saved.length, 1);   // background WS issue never captured
	assert.match(saved[0].fileName, /^network-runtime-issue-/);
	assert.match(saved[0].label, /Network & Runtime issue evidence/);
	assert.ok(issues[0].screenshotRef.startsWith('ART-'));
	assert.equal(issues[1].screenshotRef, undefined); // honest absence
	assert.match(issues[1].evidenceNote, /not visually relevant/);
});

test('#24359: capture failure → honest not-captured, cycle unaffected', async () => {
	const artifactStore = { save: async () => { throw new Error('disk full'); } };
	const page = { screenshot: async () => Buffer.alloc(10) };
	const issues = [issue('http-5xx-response')];
	const result = await captureIssueEvidence(issues, { page, artifactStore, session: { id: 'r' } });
	assert.equal(result.captured, 0);
	assert.equal(issues[0].screenshotRef, undefined);
	assert.match(issues[0].evidenceNote, /not captured/);
});

test('#24359: sanitizeRerunUrl always strips the query — rerun never replays params', () => {
	const clean = sanitizeRerunUrl('https://x.test/api/users');
	assert.equal(clean.ok, true);
	assert.equal(clean.url, 'https://x.test/api/users');
	assert.equal(clean.sanitized, false);

	const withParams = sanitizeRerunUrl('https://x.test/api/users?page=2');
	assert.equal(withParams.ok, true);
	assert.equal(withParams.sanitized, true);
	assert.equal(withParams.url, 'https://x.test/api/users');

	const dirty = sanitizeRerunUrl('https://x.test/api/users?token=abc123&page=1');
	assert.equal(dirty.ok, true);
	assert.equal(dirty.sanitized, true);
	assert.equal(dirty.url, 'https://x.test/api/users'); // sensitive params never replayed

	const junk = sanitizeRerunUrl('not a url');
	assert.equal(junk.ok, false);
	assert.ok(junk.reason);
});

test('#24359: normalizeRerunRequest — subcategory and request modes', () => {
	const sub = normalizeRerunRequest({ mode: 'subcategory', subcategory: 'websocket-monitoring', targetUrl: 'https://x.test/' });
	assert.equal(sub.valid, true);
	assert.equal(sub.mode, 'subcategory');
	assert.equal(sub.subcategory, 'websocket-monitoring');

	assert.equal(normalizeRerunRequest({ mode: 'subcategory', subcategory: 'evil/../id', targetUrl: 'https://x/' }).valid, false);
	assert.equal(normalizeRerunRequest({ mode: 'subcategory', subcategory: 'x', targetUrl: 'nope' }).valid, false);

	const req = normalizeRerunRequest({ mode: 'request', method: 'GET', requestUrl: 'https://x.test/api/users?token=1' });
	assert.equal(req.valid, true);
	assert.equal(req.method, 'GET');
	assert.equal(req.sanitized, true);
	assert.equal(req.requestUrl, 'https://x.test/api/users');

	// POST never allowed — payload replay refused.
	assert.equal(normalizeRerunRequest({ mode: 'request', method: 'POST', requestUrl: 'https://x.test/api' }).valid, false);
	assert.match(normalizeRerunRequest({ mode: 'request', method: 'POST', requestUrl: 'https://x.test/api' }).error, /GET\/HEAD only/);
	assert.equal(normalizeRerunRequest({}).valid, false);
});

test('#24359: recordRerunCycle appends a NEW cycle with rerunOf linkage', () => {
	const session = { id: 'run-1', domIntelPhaseReports: { networkRuntime: [{ steps: [{ step: 1 }] }] } };
	const cycle = recordRerunCycle(session, {
		request: { mode: 'subcategory', subcategory: 'websocket-monitoring', targetUrl: 'https://x.test/' },
		report: { status: 'completed', steps: [{ step: 1, status: 'completed' }], summary: { findings: 2 } },
	});
	assert.ok(cycle.rerunId);
	assert.equal(cycle.rerunOf.mode, 'subcategory');
	assert.equal(cycle.rerunOf.subcategory, 'websocket-monitoring');
	assert.equal(session.domIntelPhaseReports.networkRuntime.length, 2); // appended, never overwrote
	assert.equal(session.domIntelPhaseReports.networkRuntime[0].rerunId, undefined); // original untouched

	// Missing session structure is created honestly.
	const fresh = recordRerunCycle({}, { request: { mode: 'request', method: 'GET', requestUrl: 'https://x/a' }, report: { status: 'completed' } });
	assert.ok(fresh.rerunOf.requestUrl);
});
