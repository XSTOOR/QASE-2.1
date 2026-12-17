/**
 * #24596 — Phase 5 · RCA engine REAL browser tests: the full workflow
 * (reproduce → inspect → diagnose → fix → retest) runs against the live QA
 * Lab fixtures with real Chromium, real screenshots and real artifact
 * sidecars. Navigation: /navlab seeded Contact→/about mismatch (NAV-001
 * lineage). Scrolling: /scroll-lab seeded broken back-to-top.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';
import { createArtifactStore } from '../artifactStore.js';
import { runRcaWorkflow, storeRcaRecord, rcaFinding, RETEST_RESULTS } from './rcaEngine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const SESSION = { id: 'rca-browser-test', targetUrl: 'http://127.0.0.1/', engine: 'chromium', projectId: '3542' };
const STORE_ROOT = join(ROOT, '..', 'test-results', '.qase-test-artifacts-rca');

async function withLab(fn) {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { ...SESSION, targetUrl: lab.url }, env: ENV });
	try {
		return await fn(lab, browser);
	} finally {
		await browser.close().catch(() => {});
		await lab.close();
	}
}

test('NAV RCA: reproduce /navlab Contact→/about, patch href, retest resolves, real evidence pair', { timeout: 180_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-nav' });
		rmSync(STORE_ROOT + '-nav', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'navlab', log);
		try {
			const finding = { id: 'f-nav-001', severity: 'high', detector: 'navigation.destination_mismatch', checkId: 'NAV-001' };
			const check = { checkId: 'NAV-001', module: 'navigation', label: 'Contact', expectedDestination: '/navlab-contact', url: lab.url + 'navlab', engine: 'chromium', viewport: VIEWPORTS.desktop.name };
			const fix = { kind: 'selector-patch', selector: 'a[href="/about"]', setAttribute: { href: '/navlab-contact' } };

			const rca = await runRcaWorkflow({ finding, check, deps: { browser, page, log }, fix, artifactStore, session });

			// Stage 1: reproduction CONFIRMED — the seeded defect fails again.
			assert.equal(rca.reproduction.status, 'FAILED', 'seeded defect reproduces');
			assert.equal(rca.workflow[0].stage, 'reproduced');
			assert.equal(rca.workflow[0].status, 'CONFIRMED');

			// Stage 3: structured root cause identifies the href, not the click.
			assert.equal(rca.rootCause.category, 'broken-href');
			assert.ok(rca.rootCause.domDetail?.found, 'DOM detail captured');
			assert.ok(rca.rootCause.domDetail.href?.includes('/about'), 'the offending href is in the evidence');

			// Stage 5: fix applied + retest resolves — the REAL outcome.
			assert.ok(rca.fixApplied, 'fix applied');
			assert.equal(rca.retestResult, RETEST_RESULTS.RESOLVED);

			// Evidence pair: two REAL PNGs with checkId sidecars.
			assert.ok(rca.beforeEvidence?.artifactId, 'before artifact stored');
			assert.ok(rca.afterEvidence?.artifactId, 'after artifact stored');
			assert.notEqual(rca.beforeEvidence.artifactId, rca.afterEvidence.artifactId);
			const { meta: beforeMeta, bytes: beforeBytes } = artifactStore.get(session.id, rca.beforeEvidence.artifactId);
			const { meta: afterMeta, bytes: afterBytes } = artifactStore.get(session.id, rca.afterEvidence.artifactId);
			assert.equal(beforeMeta.checkId, 'NAV-001');
			assert.equal(afterMeta.checkId, 'NAV-001');
			assert.ok(beforeMeta.fileName.endsWith('-before.png'));
			assert.ok(afterMeta.fileName.endsWith('-after.png'));
			assert.equal(beforeMeta.contentType, 'image/png');
			assert.equal(afterMeta.contentType, 'image/png');
			assert.ok(beforeBytes[0] === 0x89 && beforeBytes.length > 500, 'real before PNG');
			assert.ok(afterBytes[0] === 0x89 && afterBytes.length > 500, 'real after PNG');

			// Dedupe: storing the same rcaId+checkId twice does not duplicate.
			const records = [];
			storeRcaRecord(null, records, rca);
			storeRcaRecord(null, records, { ...rca, retestResult: 'still_failing' });
			assert.equal(records.length, 1);

			// Findings: reproduction CONFIRMED files an RCA finding with traceability.
			const finding2 = rcaFinding(rca, { url: lab.url + 'navlab' });
			assert.ok(finding2);
			assert.equal(finding2.data.checkId, 'NAV-001');
			assert.equal(finding2.data.retestResult, 'resolved');
			assert.ok(finding2.data.beforeArtifactId && finding2.data.afterArtifactId);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV RCA without a fix reports honest not_retested and no fabricated AFTER evidence', { timeout: 180_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-nofix' });
		rmSync(STORE_ROOT + '-nofix', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'navlab', log);
		try {
			const finding = { id: 'f-nav-002', severity: 'high', detector: 'navigation.destination_mismatch', checkId: 'NAV-002' };
			const check = { checkId: 'NAV-002', module: 'navigation', label: 'Contact', expectedDestination: '/navlab-contact', url: lab.url + 'navlab', engine: 'chromium', viewport: VIEWPORTS.desktop.name };

			const rca = await runRcaWorkflow({ finding, check, deps: { browser, page, log }, fix: null, artifactStore, session });

			assert.equal(rca.retestResult, RETEST_RESULTS.NOT_RETESTED);
			assert.equal(rca.fixApplied, false);
			const fixStage = rca.workflow.find(s => s.stage === 'fixed');
			assert.equal(fixStage.status, 'SKIPPED');
			const retestStage = rca.workflow.find(s => s.stage === 'retested');
			assert.equal(retestStage.status, 'SKIPPED');
			// No AFTER artifact claimed as verification; the reproduction
			// evidence is a single real screenshot.
			assert.equal(rca.afterEvidence, null);
			assert.ok(rca.beforeEvidence?.artifactId, 'reproduction evidence still captured');
			const { meta, bytes } = artifactStore.get(session.id, rca.beforeEvidence.artifactId);
			assert.equal(meta.checkId, 'NAV-002');
			assert.equal(meta.contentType, 'image/png');
			assert.ok(bytes[0] === 0x89, 'real PNG');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV RCA with an INEFFECTIVE fix reports still_failing honestly', { timeout: 180_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-ineff' });
		rmSync(STORE_ROOT + '-ineff', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'navlab', log);
		try {
			const finding = { id: 'f-nav-003', severity: 'high', detector: 'navigation.destination_mismatch', checkId: 'NAV-003' };
			const check = { checkId: 'NAV-003', module: 'navigation', label: 'Contact', expectedDestination: '/navlab-contact', url: lab.url + 'navlab', engine: 'chromium', viewport: VIEWPORTS.desktop.name };
			// The fix touches an element unrelated to the failing behavior —
			// a patch that does not survive contact with the defect.
			const fix = { kind: 'selector-patch', selector: 'a[href="/about"]', setAttribute: { href: '/about' } };

			const rca = await runRcaWorkflow({ finding, check, deps: { browser, page, log }, fix, artifactStore, session });

			assert.ok(rca.fixApplied, 'fix descriptor was applied');
			assert.equal(rca.retestResult, RETEST_RESULTS.STILL_FAILING, 'honest still_failing');
			const retestStage = rca.workflow.find(s => s.stage === 'retested');
			assert.equal(retestStage.status, 'STILL_FAILING');
			// Before/after evidence still captured for the audit trail.
			assert.ok(rca.beforeEvidence?.artifactId);
			assert.ok(rca.afterEvidence?.artifactId);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR RCA: /scroll-lab back-to-top defect reproduces through the scrolling module', { timeout: 180_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-scr' });
		rmSync(STORE_ROOT + '-scr', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab', log);
		try {
			const finding = { id: 'f-scr-001', severity: 'medium', detector: 'scrolling.broken_back_to_top', checkId: 'SCR-001' };
			const check = { checkId: 'SCR-001', module: 'scrolling', type: 'back_to_top', url: lab.url + 'scroll-lab', engine: 'chromium', viewport: VIEWPORTS.desktop.name };

			const rca = await runRcaWorkflow({ finding, check, deps: { browser, page, log }, fix: null, artifactStore, session });

			assert.equal(rca.module, 'scrolling');
			assert.equal(rca.reproduction.status, 'FAILED', 'back-to-top defect reproduces');
			assert.equal(rca.workflow[0].status, 'CONFIRMED');
			assert.equal(rca.rootCause.category, 'stuck-scroll');
			assert.equal(rca.retestResult, RETEST_RESULTS.NOT_RETESTED);
			assert.ok(rca.beforeEvidence?.artifactId, 'reproduction evidence captured');
			const { meta } = artifactStore.get(session.id, rca.beforeEvidence.artifactId);
			assert.equal(meta.checkId, 'SCR-001');
			// Severity ladder derived from the finding's own severity.
			assert.equal(rca.severity, 'Medium');
		} finally {
			await page.close().catch(() => {});
		}
	});
});
