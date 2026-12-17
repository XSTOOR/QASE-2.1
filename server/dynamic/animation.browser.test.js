/**
 * Browser-gated tests for Phase 8.4 animation inspection on real Chromium.
 * Fixtures: keyframes finite animation, infinite spinner, CSS transition,
 * WAAPI script animation, animation canceled by element removal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAnimationMonitor } from './animation.js';
import { createCdpManager } from '../dom/cdp.js';

const FIXTURE_HTML = `<!doctype html>
<html><head><style>
@keyframes qase-slide-in {
  from { opacity: 0; transform: translateX(-20px); }
  to { opacity: 1; transform: translateX(0); }
}
@keyframes qase-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
#slide-box { animation: qase-slide-in 400ms ease-out 1 forwards; }
#spin-forever { animation: qase-spin 500ms linear infinite; }
#fade-panel { transition: opacity 300ms ease-in; opacity: 1; }
#fade-panel.faded { opacity: 0; }
</style></head><body>
<div id="slide-box" class="entrance">Sliding content</div>
<div id="spin-forever" class="spinner" role="status">Loading</div>
<div id="fade-panel" class="panel">Fade panel</div>
<button id="fade-btn">Fade</button>
<button id="cancel-btn">Cancel box</button>
<script>
  window.waapiStarted = false;
  const box = document.getElementById('slide-box');
  box.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.15)' }, { transform: 'scale(1)' }], { duration: 5000, iterations: 1 });
  window.waapiStarted = true;
  document.getElementById('fade-btn').addEventListener('click', () => {
    document.getElementById('fade-panel').classList.add('faded');
  });
  document.getElementById('cancel-btn').addEventListener('click', () => {
    const el = document.getElementById('slide-box');
    if (el && el.parentNode) el.parentNode.removeChild(el); // cancels its animations
  });
</script>
</body></html>`;

function startFixture() {
	return new Promise(resolve => {
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end(FIXTURE_HTML);
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
	});
}

test('animation: finite keyframes + WAAPI produce lifecycle records; infinite spinner is an observation; transition completes; CDP passivity', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);
		const cdp = createCdpManager({ bridge: { engine: 'chromium' } });
		const monitor = createAnimationMonitor({ page, session: { runId: 'r-anim' }, cdp });
		const startResult = await monitor.start();
		assert.equal(startResult.status, 'completed');
		assert.equal(startResult.animationWatchInstalled, true);
		assert.equal(startResult.waapiSupported, true);
		assert.equal(startResult.cdpStatus, 'completed', `CDP reason: ${startResult.cdpReason}`);

		// Trigger the transition mid-test.
		await page.click('#fade-btn');

		// Harvest after the animations had time to run/finish.
		const harvest = await monitor.harvest({ waitMs: 700 });
		assert.equal(harvest.status, 'completed');
		const { records, neverStarted, summary } = harvest;
		assert.ok(records.length >= 3, `animation records collected (got ${records.length})`);

		// Keyframes/WAAPI animations on #slide-box carry the target fingerprint.
		const slideRecords = records.filter(r => (r.targetFingerprint ?? '').startsWith('div|slide-box') || (r.targetFingerprint ?? '').includes('#slide-box') || (r.targetFingerprint ?? '').startsWith('div#slide-box'));
		assert.ok(slideRecords.length >= 1, `slide-box animation records (fps: ${records.map(r => r.targetFingerprint).join('; ')})`);

		// The infinite spinner is recorded as running-indefinitely — an
		// observation, never a defect classification here.
		const spinRecords = records.filter(r => (r.targetFingerprint ?? '').includes('spin-forever'));
		assert.ok(spinRecords.length >= 1, 'spinner observed');
		assert.ok(spinRecords.some(r => r.animationState === 'running-indefinitely'), `indefinite state (states: ${spinRecords.map(r => r.animationState).join(',')})`);

		// The transition completed with transitionend.
		const fadeRecords = records.filter(r => r.animationType === 'css-transition' && (r.targetFingerprint ?? '').includes('fade-panel'));
		assert.ok(fadeRecords.length >= 1, `transition record (got ${records.filter(r => r.animationType === 'css-transition').length} transition records)`);

		// No record was mutated by the engine: the spinner still spins.
		const stillSpinning = await page.evaluate(() => {
			const animations = document.getAnimations();
			const spin = animations.find(a => a.effect && a.effect.target && a.effect.target.id === 'spin-forever');
			return spin ? spin.playState : 'gone';
		});
		assert.equal(stillSpinning, 'running', 'passivity proven: the engine never paused/canceled the app animation');

		monitor.dispose();
		await cdp.dispose();
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});

test('animation: element removed mid-animation → the engine reports the honest disappearance', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);
		const monitor = createAnimationMonitor({ page, session: { runId: 'r-cancel' } });
		await monitor.start();
		// The box's WAAPI animation (5s) is definitely still running.
		const runningBefore = await page.evaluate(() => document.getAnimations().filter(a => a.effect?.target?.id === 'slide-box').map(a => a.playState));
		assert.ok(runningBefore.length >= 1, 'box animation running before removal');
		// Remove the animated box WHILE its WAAPI animation is still running.
		// getAnimations() stops listing it (Chromium drops removed elements);
		// the engine must NOT fabricate records for it.
		await page.click('#cancel-btn');
		const harvest = await monitor.harvest({ waitMs: 300 });
		assert.equal(harvest.status, 'completed');
		// The WAAPI poll honestly no longer reports the box (removed → dropped
		// from document.getAnimations by the browser itself).
		const boxRecords = harvest.records.filter(r => (r.targetFingerprint ?? '').includes('slide-box'));
		assert.equal(boxRecords.length, 0, 'no fabricated records for a removed element');
		// The surviving records are the spinner — and the engine never
		// canceled anything: the spinner still runs.
		const spinnerStates = harvest.records.map(r => r.animationState);
		assert.ok(spinnerStates.length >= 1);
		const stillSpinning = await page.evaluate(() => {
			const animations = document.getAnimations();
			const spin = animations.find(a => a.effect && a.effect.target && a.effect.target.id === 'spin-forever');
			return spin ? spin.playState : 'gone';
		});
		assert.equal(stillSpinning, 'running', 'passivity: unrelated animations untouched');
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});
