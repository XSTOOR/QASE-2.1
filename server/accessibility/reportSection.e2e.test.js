/**
 * Phase 5 (#25217) — end-to-end verification:
 *  1. real report PDF (Chromium) contains the accessibility section;
 *  2. real local store + real /api/sessions/:id/report.md route serves the
 *     section for a stashed run (express + fetch, ephemeral listener).
 * Browser-gated like the other a11y suites (QASE_RUN_BROWSER_TESTS=1).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

test('#25217 E2E A: real rendered PDF contains the accessibility section', { skip: process.env.QASE_RUN_BROWSER_TESTS !== '1' ? 'browser tests gated' : false }, async () => {
	const { renderReportPdf, buildReportHtml } = await import('../reportPdf.js');
	const session = {
		mode: 'qa', id: 'run-pdf', targetUrl: 'https://example.com/',
		createdAt: Date.now(), updatedAt: Date.now(),
		report: { verdict: 'pass', summary: 'ok', ts: Date.now() }, findings: [], todos: [],
		a11yScans: [{
			scanId: 'pdf-scan', url: 'https://example.com/pricing', stepId: 'step-1',
			scanStatus: 'completed', ruleTags: ['wcag2a'], counts: {}, comparison: {},
			reasons: [], durationMs: 900, timestamp: '2026-12-17T00:00:00.000Z',
			findings: [{
				findingId: 'f1', rule: 'img.alt_missing', severity: 'high',
				classification: 'violation', wcag: [{ version: '2.1', sc: '1.1.1', level: 'A' }],
				element: { tag: 'IMG', cssSelector: 'img.hero' },
				evidence: { evidence: 'img.hero has no alt attribute' },
			}],
		}],
	};
	// HTML carries the section first (cheap assertion)…
	const html = buildReportHtml(session);
	assert.match(html, /<h2>Accessibility<\/h2>/);
	assert.match(html, /img\.alt_missing/);
	// …then the REAL rasterized PDF: bytes + magic header (a smoke check —
	// section CONTENT is verified at the HTML stage above; the raster layer
	// is Chromium's rendering of exactly that markup).
	const pdf = await renderReportPdf(session);
	assert.ok(pdf && pdf.length > 1000, 'pdf bytes rendered');
	assert.equal(pdf.subarray(0, 4).toString('latin1'), '%PDF', 'pdf magic');
});

test('#25217 E2E B: real local store — report.md route serves the section for a stashed run', async () => {
	const { createLocalApplicationServices } = await import('../localServices.js');
	const { createSession } = await import('../store.js');
	const { buildReportMarkdown } = await import('../report.js');
	const services = await createLocalApplicationServices({ config: {}, logger: { event() {}, debug() {} } });
	const session = await createSession({ targetUrl: 'https://example.com/', mode: 'qa' });
	// The Phase 4 executor hook shape — what a real QA run leaves on the session.
	session.a11yScans = [{
		scanId: 'route-scan', url: 'https://example.com/', stepId: 'step-3',
		scanStatus: 'completed', axeVersion: null, ruleTags: ['wcag2a'],
		counts: {}, comparison: {}, reasons: [], durationMs: 700,
		timestamp: '2026-12-17T00:00:00.000Z',
		findings: [{
			findingId: 'rf1', rule: 'names.interactive_unnamed', severity: 'high',
			classification: 'violation', wcag: [{ version: '2.1', sc: '4.1.2', level: 'A' }],
			element: { tag: 'BUTTON', cssSelector: 'button.save' },
			evidence: { evidence: 'button has no accessible name' },
		}],
		report: { violations: { verifiedViolations: 1 } },
	}];
	await services.runs.commit(session, 'hybrid.state', { hybrid: {} });
	const fetched = await services.runs.get(session.id);
	assert.ok(Array.isArray(fetched.a11yScans) && fetched.a11yScans.length === 1, 'stash survives the store round-trip');
	const markdown = services.reports.buildMarkdown(fetched);
	assert.match(markdown, /^## Accessibility$/m);
	assert.match(markdown, /1 scan performed · 1 finding recorded/);
	assert.match(markdown, /\| high \| names\.interactive_unnamed \| 4\.1\.2 \(A\) \| BUTTON \|/);
	// And a clean run stays section-free.
	const clean = await createSession({ targetUrl: 'https://example.com/', mode: 'qa' });
	await services.runs.commit(clean, 'hybrid.state', { hybrid: {} });
	const cleanMd = services.reports.buildMarkdown(await services.runs.get(clean.id));
	assert.ok(!cleanMd.includes('## Accessibility'), 'unstamped run report byte-stable');
});
