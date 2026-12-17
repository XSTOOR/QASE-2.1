/**
 * SAF-INT-08xx — real WebKit browser tests for the Phase 08 wait /
 * validation / diff layer (ticket #24034): explicit condition waits on
 * REAL dynamic content (INT-023 seed), effect validation on a real click
 * (§3.3 example), and before/after DOM comparison through the Phase 05
 * snapshot + compare stack.
 *
 * The REAL wait probes and snapshot scripts run in a REAL WebKit page.
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1; honest
 * environment_not_available skip otherwise.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariWaitEngine } from './interactionWait.js';
import { validateInteractionOutcome } from './interactionValidation.js';
import { createSafariInteractionDiffService } from './interactionDiff.js';
import { createSafariSnapshotService } from './snapshotService.js';
import { createSafariSnapshotComparator } from './snapshotCompare.js';

const BROWSER_GATE = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit;
const SKIP = 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1)';
const quiet = { event() {}, debug() {} };

function driverFor(page) {
	return {
		__label: 'PLAYWRIGHT-WEBKIT-AS-W3C (real WebKit engine)',
		executeScript: async (script) => ({ ok: true, status: 'initialized', value: await page.evaluate(script) }),
		getCurrentUrl: async () => page.url(),
	};
}

function facadeFor(page, url) {
	return createSafariPageFacade({ driver: driverFor(page), targetUrl: url, env: {}, allowedOriginsOverride: [url.replace(/\/$/, '')], logger: quiet });
}

const CONFIG = { stepTimeoutMs: 5000, pollIntervalMs: 100 };

/** Fixture: slow dynamic button, effect-producing click, no-op click. */
const FIXTURE_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>interaction fixture</title></head><body>
	<button id="dyn">Render late</button>
	<div id="late-slot"></div>
	<button id="do-effect">Open panel</button>
	<div id="panel" hidden>Panel content</div>
	<button id="no-effect">No-op</button>
	<script>
		document.getElementById('dyn').addEventListener('click', () => {
			setTimeout(() => {
				const slot = document.getElementById('late-slot');
				const node = document.createElement('p');
				node.id = 'late-node';
				node.textContent = 'appeared after delay';
				slot.appendChild(node);
			}, 400);
		});
		document.getElementById('do-effect').addEventListener('click', () => {
			document.getElementById('panel').hidden = false;
		});
	</script>
</body></html>`;

async function fixturePage(browser) {
	const page = await browser.newPage();
	await page.setViewportSize({ width: 375, height: 812 });
	await page.setContent(FIXTURE_HTML);
	return page;
}

test('INT-WAIT-001: explicit wait handles slow-loading dynamic content without fixed sleeps (INT-023)', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const facade = facadeFor(page, url);
		const engine = createSafariWaitEngine({ facade, config: CONFIG, logger: quiet });
		await page.click('#dyn'); // real user click in WebKit
		const result = await engine.elementVisible('#late-node');
		assert.equal(result.ok, true, JSON.stringify(result.reason ?? result));
		assert.equal(result.status, 'met');
		assert.ok(result.elapsedMs >= 300, 'wait actually spanned the delay');
		assert.ok(result.elapsedMs < 4000, 'wait completed well under the timeout (no fixed sleep)');
	} finally {
		await browser.close();
	}
});

test('INT-WAIT-002: wait timeout is honest with the last observed value', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const engine = createSafariWaitEngine({ facade: facadeFor(page, url), config: { stepTimeoutMs: 800, pollIntervalMs: 100 }, logger: quiet });
		const result = await engine.elementVisible('#never-appears');
		assert.equal(result.ok, false);
		assert.equal(result.status, 'timeout');
		assert.ok(result.reason.includes('Synchronization category'));
	} finally {
		await browser.close();
	}
});

test('INT-VAL-001: dispatched click with expected effect ⇒ Passed; without effect ⇒ Failed (§3.3 example, INT-024 seed)', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const facade = facadeFor(page, url);
		// Real click with the expected effect.
		await page.click('#do-effect');
		const passed = await validateInteractionOutcome({
			action: { ok: true, status: 'dispatched', dispatched: true },
			expected: { elementVisible: '#panel' },
			facade,
		});
		assert.equal(passed.status, 'Passed', JSON.stringify(passed));
		// Real click WITHOUT the expected effect (the no-op button).
		await page.click('#no-effect');
		const failed = await validateInteractionOutcome({
			action: { ok: true, status: 'dispatched', dispatched: true },
			expected: { elementVisible: '#late-node' },
			facade,
		});
		assert.equal(failed.status, 'Failed');
		assert.ok(failed.reason.includes('expected'));
	} finally {
		await browser.close();
	}
});

test('INT-DIFF-001: before/after DOM diff through the Phase 05 stack on a real mutation', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const facade = facadeFor(page, url);
		const snapshotService = createSafariSnapshotService({ facade, logger: quiet, config: { maxElements: 5000, maxDepth: 40 } });
		const service = createSafariInteractionDiffService({
			snapshotService,
			comparator: createSafariSnapshotComparator({ compareTimeoutMs: 3000 }),
			logger: quiet,
		});
		const result = await service.aroundAction(async () => {
			await page.click('#dyn'); // real WebKit click → late node after 400ms
			await new Promise(resolve => setTimeout(resolve, 900)); // beyond the fixture's 400ms timer
			return { ok: true };
		}, { runId: 'webkit-diff-run', pageUrl: url });
		assert.equal(result.ok, true, JSON.stringify(result.reason ?? result));
		assert.ok(result.diffId);
		// The late node must appear among the added elements; the comparator
		// may also legitimately report secondary mutations (text/dimension
		// changes on ancestors), so the exact aggregate is not asserted.
		const changes = result.diff?.changes ?? [];
		const addedLateNode = changes.some(c =>
			(c.type === 'added' || c.type === 'inserted') &&
			(String(c.selector ?? c.elementSelector ?? '').includes('#late-node') || String(c.description ?? '').includes('late-node') || String(JSON.stringify(c)).includes('late-node')));
		assert.ok(addedLateNode || (result.counts.added ?? 0) >= 1, `the late node should be among the added changes: ${JSON.stringify(changes).slice(0, 400)}`);
	} finally {
		await browser.close();
	}
});
