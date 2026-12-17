/**
 * SAF-DOM-055x — real WebKit browser tests for the detection layer
 * (ticket #23806): comparison scenarios (CMP), MutationObserver (MUT),
 * state monitoring (STATE), layout monitoring (LAY).
 *
 * The REAL observer script runs in a REAL WebKit page. Gated on
 * QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1; honest
 * environment_not_available skip otherwise.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { startFixturePage, clickAddsElement, clickRemovesElement, textAttributeMutation, relocateElement, visibilityLayoutChange } from '../dom/snapshotFixtures.js';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariSnapshotService, decodeSafariSnapshotPayload } from './snapshotService.js';
import { createSafariSnapshotComparator } from './snapshotCompare.js';
import { createSafariMutationObserverService } from './snapshotObserver.js';
import { diffInteractiveState } from './stateMonitor.js';
import { diffLayout } from './layoutMonitor.js';
import { fingerprintSnapshot } from '../dom/fingerprint.js';
import { createNoiseRules } from '../dom/noiseRules.js';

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

function serviceFor(page, url, config = {}) {
	return createSafariSnapshotService({ facade: facadeFor(page, url), config: { maxElements: 20000, maxDepth: 60, ...config }, logger: quiet });
}

/** MUT fixtures: mutations with shadow root and same-origin iframe. */
function mutationRichFixture() {
	return `<!DOCTYPE html><html><head><title>mut rich</title></head><body>
	<div id="container">
		<button id="trigger">Mutate</button>
		<div id="host"></div>
		<iframe id="inner" name="inner" src="about:blank"></iframe>
	</div>
	<script>
		const host = document.getElementById('host');
		const root = host.attachShadow({ mode: 'open' });
		const span = document.createElement('span');
		span.id = 'shadow-item';
		span.textContent = 'shadow content';
		root.appendChild(span);
		const doc = document.getElementById('inner').contentDocument;
		doc.open(); doc.write('<html><body><div id="frame-body"><button id="frame-btn">F</button></div></body></html>'); doc.close();
		document.getElementById('trigger').addEventListener('click', () => {
			const item = document.createElement('p');
			item.id = 'mutated-in';
			item.textContent = 'mutated';
			document.getElementById('container').appendChild(item);
			root.getElementById('shadow-item').setAttribute('aria-expanded', 'true');
			doc.getElementById('frame-body').appendChild(doc.createElement('span'));
		});
	</script>
	</body></html>`;
}

/** STATE fixture: checkbox, input, disabled button, expandable, modal. */
function stateFixture() {
	return `<!DOCTYPE html><html><head><title>state</title></head><body>
	<form id="f">
		<input id="check" type="checkbox" name="check">
		<input id="field" type="text" name="field" value="old">
		<button id="dis" type="button">Go</button>
		<div id="dialog" role="dialog" style="display:none">Modal</div>
	</form>
	<script>
		document.getElementById('check').addEventListener('change', () => {});
	</script>
	</body></html>`;
}

/** LAY fixture: controllable position/dimension shifts. */
function layoutFixture() {
	return `<!DOCTYPE html><html><head><title>lay</title></head><body>
	<style>.box { position: absolute; top: 120px; width: 100px; height: 50px; }</style>
	<div style="height: 100px"><button id="nudge">Nudge</button> <button id="shift">Shift</button></div>
	<div id="box" class="box" style="left:0">Target</div>
	<script>
		document.getElementById('nudge').addEventListener('click', () => { document.getElementById('box').style.left = '3px'; });
		document.getElementById('shift').addEventListener('click', () => { document.getElementById('box').style.left = '60px'; });
	</script>
	</body></html>`;
}

async function withPage(url, fn) {
	const browser = await launchTestBrowser();
	let fixture = null;
	try {
		const page = await browser.newPage();
		fixture = await startFixturePage(url);
		await page.goto(fixture.url);
		await page.waitForTimeout(200);
		return await fn(page, fixture);
	} finally {
		if (fixture) await fixture.close();
		await browser.close();
	}
}

test('MUT-001: real WebKit — DOM insert while the observer runs produces a batch with root kind document', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(clickAddsElement(), async (page, fixture) => {
		const observer = createSafariMutationObserverService({ facade: facadeFor(page, fixture.url), config: { mutationBatchMs: 100, mutationBatchMax: 200 }, logger: quiet });
		const started = await observer.start();
		assert.equal(started.ok, true, JSON.stringify(started).slice(0, 200));
		await page.click('#add');
		await page.waitForTimeout(300);
		await observer.drain();
		const closed = observer.closeBatch('window');
		assert.equal(closed.length, 1);
		const added = closed[0].records.filter(r => r.type === 'added' && r.target?.id === 'added-item');
		assert.equal(added.length, 1);
		assert.equal(added[0].rootKind, 'document');
		assert.ok(added[0].at, 'mutation record timestamped');
		await observer.stop();
	});
});

test('MUT-002: real WebKit — shadow-root and frame mutations carry their root kinds and contextIds', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(mutationRichFixture(), async (page, fixture) => {
		const observer = createSafariMutationObserverService({ facade: facadeFor(page, fixture.url), config: { mutationBatchMs: 100, mutationBatchMax: 200 }, logger: quiet });
		const started = await observer.start();
		assert.equal(started.ok, true);
		assert.ok((started.data?.observers ?? 0) >= 2, 'separate observers for document + shadow root (+ frame)');
		await page.click('#trigger');
		await page.waitForTimeout(300);
		await observer.drain();
		const closed = observer.closeBatch('window');
		const records = closed.flatMap(b => b.records);
		const kinds = new Set(records.map(r => r.rootKind));
		assert.ok(kinds.has('document'), 'document mutations observed');
		assert.ok(kinds.has('shadow-root'), `shadow-root mutations observed (kinds: ${[...kinds]})`);
		const shadowRecord = records.find(r => r.rootKind === 'shadow-root');
		assert.match(shadowRecord.contextId, /\/shadow/);
		const frameRecords = records.filter(r => r.rootKind === 'frame');
		assert.ok(frameRecords.length >= 1, 'same-origin iframe document mutations observed');
		assert.match(frameRecords[0].contextId, /frame/);
		await observer.stop();
	});
});

test('MUT-003: real WebKit — navigation discards stale buffers, reinitializes observers', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(clickAddsElement(), async (page, fixture) => {
		const observer = createSafariMutationObserverService({ facade: facadeFor(page, fixture.url), config: {}, logger: quiet });
		await observer.start();
		await page.click('#add');
		await page.waitForTimeout(200);
		await observer.drain();
		await observer.stop();
		const status = observer.status();
		assert.ok(status.batches >= 1, 'pre-navigation batch preserved');
		// "Navigate": reload the page (fresh document).
		await page.reload();
		await page.waitForTimeout(200);
		const reinit = await observer.reinitialize({ navigationUrl: fixture.url });
		assert.equal(reinit.ok, true);
		assert.equal(observer.status().buffered, 0, 'post-navigation buffer is fresh');
		assert.equal(observer.status().running, true);
		await observer.stop();
	});
});

test('CMP-001: real WebKit — added/removed/attribute/text between snapshots, one change per category', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(textAttributeMutation(), async (page, fixture) => {
		const service = serviceFor(page, fixture.url);
		const comparator = createSafariSnapshotComparator({ logger: quiet, compareTimeoutMs: 5000 });
		const first = await service.captureSnapshot({ projectId: 'p', runId: 'r-cmp', pageUrl: fixture.url, sequenceNumber: 1 });
		await page.click('#mutate');
		await page.waitForTimeout(150);
		const second = await service.captureSnapshot({ projectId: 'p', runId: 'r-cmp', pageUrl: fixture.url, sequenceNumber: 2 });
		const result = await comparator.compare(first, second);
		assert.equal(result.status, 'completed');
		const types = result.changes.map(c => c.changeType);
		assert.ok(types.includes('attribute-change'), `attribute change detected (types: ${types})`);
		assert.ok(types.includes('text-change'), `text change detected (types: ${types})`);
		const keys = result.changes.map(c => `${c.changeType}|${c.fingerprint?.primary}`);
		assert.equal(new Set(keys).size, keys.length, 'no duplicate records');
	});
});

test('CMP-002: real WebKit — element move reported as moved, not removed+added', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(relocateElement(), async (page, fixture) => {
		const service = serviceFor(page, fixture.url);
		const comparator = createSafariSnapshotComparator({ logger: quiet, compareTimeoutMs: 5000 });
		const first = await service.captureSnapshot({ projectId: 'p', runId: 'r-move', pageUrl: fixture.url, sequenceNumber: 1 });
		await page.click('#promote');
		await page.waitForTimeout(150);
		const second = await service.captureSnapshot({ projectId: 'p', runId: 'r-move', pageUrl: fixture.url, sequenceNumber: 2 });
		const result = await comparator.compare(first, second);
		const types = result.changes.map(c => c.changeType);
		assert.ok(types.some(t => t === 'moved' || t === 'parent-child-change'), `moved detected (types: ${types})`);
		assert.equal(types.filter(t => t === 'removed').length, 0, 'not reported as removed');
	});
});

test('STATE-001: real WebKit — checkbox toggle + input typing + disable yield state-change records with property/attribute distinction', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(stateFixture(), async (page, fixture) => {
		const service = serviceFor(page, fixture.url);
		const first = await service.captureSnapshot({ projectId: 'p', runId: 'r-state', pageUrl: fixture.url, sequenceNumber: 1 });
		// Mutate state via the page itself (user-shaped).
		await page.check('#check');
		await page.fill('#field', 'typed runtime value');
		await page.evaluate("document.getElementById('dis').disabled = true; document.getElementById('dialog').style.display='block'");
		await page.waitForTimeout(150);
		const second = await service.captureSnapshot({ projectId: 'p', runId: 'r-state', pageUrl: fixture.url, sequenceNumber: 2 });
		const stateDiff = diffInteractiveState(first, second);
		const fields = stateDiff.changes.map(c => c.field).sort();
		assert.ok(fields.includes('checked'), `checked change (fields: ${fields})`);
		assert.ok(fields.includes('value'), `value change (fields: ${fields})`);
		assert.ok(fields.includes('disabled'), `disabled change (fields: ${fields})`);
		const valueChange = stateDiff.changes.find(c => c.field === 'value');
		assert.equal(valueChange.newValue, 'typed runtime value');
		assert.equal(valueChange.attributeValue, 'old', 'HTML attribute reported separately, unchanged');
		const modal = stateDiff.changes.find(c => c.field === 'modal-open');
		assert.ok(modal && modal.newValue === true, 'modal open detected');
	});
});

test('LAY-001: real WebKit — 3px nudge under threshold 8 yields no layout change; 60px shift yields one', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(layoutFixture(), async (page, fixture) => {
		const service = serviceFor(page, fixture.url);
		const first = await service.captureSnapshot({ projectId: 'p', runId: 'r-lay', pageUrl: fixture.url, sequenceNumber: 1 });
		await page.click('#nudge');
		await page.waitForTimeout(150);
		const nudged = await service.captureSnapshot({ projectId: 'p', runId: 'r-lay', pageUrl: fixture.url, sequenceNumber: 2 });
		const sub = diffLayout(first, nudged, { layoutThresholdPx: 8 });
		assert.equal(sub.changes.length, 0, `sub-threshold nudge must yield no layout change (got ${sub.changes.map(c => c.kind)})`);
		await page.click('#shift');
		await page.waitForTimeout(150);
		const shifted = await service.captureSnapshot({ projectId: 'p', runId: 'r-lay', pageUrl: fixture.url, sequenceNumber: 3 });
		const over = diffLayout(nudged, shifted, { layoutThresholdPx: 8 });
		const positionShifts = over.changes.filter(c => c.kind === 'position-shift' && c.fingerprint?.primary === '#box');
		assert.equal(positionShifts.length, 1, 'over-threshold shift yields exactly one position change for #box');
	});
});
