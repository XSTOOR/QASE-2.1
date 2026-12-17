/**
 * Safari DOM Phase 04 — Frame document inspection + cross-origin handling
 * tests (#23654). LABELED FAKES only; live Safari validation deferred
 * (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	classifyFrameAccess,
	inspectFrameDocument,
	inspectAllFrameDocuments,
	summarizeFrameInspection,
	FRAME_ACCESS_STATUS
} from './frameInspection.js';

function frameRecord(overrides = {}) {
	return {
		frameId: 'safari-frame-1',
		frameKey: 'document/frame0',
		parentFrameKey: null,
		depth: 0,
		originClassification: 'same-origin',
		sandboxed: false,
		loadingStatus: 'loaded',
		visibility: 'visible',
		attributes: { src: 'https://app.example.test/embed' },
		...overrides
	};
}

/** FAKE — frame-switching service matching the real service's surface. */
function fakeSwitching({ failFrames = new Set() } = {}) {
	const log = [];
	return {
		_label: 'FAKE_FRAME_SWITCHING_SERVICE',
		log,
		async runWithFrame(frameKey, operation) {
			log.push(['enter', frameKey]);
			if (failFrames.has(frameKey)) {
				return { ok: false, status: 'initialization_failed', reason: 'WebDriver frame-switch failure: no such frame' };
			}
			const result = await operation();
			log.push(['exit', frameKey]);
			return result;
		}
	};
}

test('classifyFrameAccess: same-origin frames are accessible', () => {
	const access = classifyFrameAccess(frameRecord());
	assert.equal(access.status, FRAME_ACCESS_STATUS.ACCESSIBLE);
	assert.equal(access.reason, null);
});

test('classifyFrameAccess: cross-origin frames restricted BEFORE any access (IF-003)', () => {
	const access = classifyFrameAccess(frameRecord({ originClassification: 'cross-origin' }));
	assert.equal(access.status, FRAME_ACCESS_STATUS.CROSS_ORIGIN_RESTRICTED);
	assert.match(access.reason, /cross-origin/);
});

test('classifyFrameAccess: sandbox without allow-same-origin is restricted; with it, accessible', () => {
	const denied = classifyFrameAccess(frameRecord({
		sandboxed: true,
		attributes: { sandbox: 'allow-scripts', src: 'https://app.example.test/x' }
	}));
	assert.equal(denied.status, FRAME_ACCESS_STATUS.SANDBOX_RESTRICTED);
	const allowed = classifyFrameAccess(frameRecord({
		sandboxed: true,
		attributes: { sandbox: 'allow-scripts allow-same-origin', src: 'https://app.example.test/x' }
	}));
	assert.equal(allowed.status, FRAME_ACCESS_STATUS.ACCESSIBLE);
});

test('classifyFrameAccess: load-failed and detached frames have recorded reasons', () => {
	assert.equal(classifyFrameAccess(frameRecord({ loadingStatus: 'load-failed' })).status, FRAME_ACCESS_STATUS.LOAD_FAILED);
	assert.equal(classifyFrameAccess(frameRecord({ visibility: 'detached' })).status, FRAME_ACCESS_STATUS.DETACHED);
	assert.equal(classifyFrameAccess(frameRecord({ originClassification: 'unknown' })).status, FRAME_ACCESS_STATUS.INACCESSIBLE);
});

test('inspectFrameDocument: same-origin frame inspected with elements and document URL (IF-002)', async () => {
	const switching = fakeSwitching();
	const result = await inspectFrameDocument({
		frame: frameRecord(),
		switching,
		extract: async () => ({
			ok: true, status: 'initialized',
			data: {
				records: [
					{ elementId: 'el-1', tagName: 'button', contextId: 'document/frame0' },
					{ elementId: 'el-2', tagName: 'input', contextId: 'document/frame0' }
				],
				restrictions: [],
				documentUrl: 'https://app.example.test/embed',
				documentTitle: 'Embed'
			}
		})
	});
	assert.equal(result.accessStatus, FRAME_ACCESS_STATUS.INSPECTED);
	assert.equal(result.elementCount, 2);
	assert.equal(result.documentTitle, 'Embed');
	assert.equal(result.documentUrl, 'https://app.example.test/embed');
	assert.deepEqual(switching.log.map(e => e[0]), ['enter', 'exit'], 'switch context used');
});

test('inspectFrameDocument: cross-origin frame yields a restriction record, content NEVER accessed', async () => {
	const switching = fakeSwitching();
	const extractCalls = [];
	const result = await inspectFrameDocument({
		frame: frameRecord({ originClassification: 'cross-origin' }),
		switching,
		extract: async () => { extractCalls.push(1); return { ok: true, data: {} }; }
	});
	assert.equal(result.accessStatus, FRAME_ACCESS_STATUS.CROSS_ORIGIN_RESTRICTED);
	assert.equal(result.elements, null, 'no content extracted');
	assert.equal(extractCalls.length, 0, 'extract never invoked — no injection attempt');
	assert.deepEqual(switching.log, [], 'no frame switch even attempted');
	assert.equal(result.restriction, true);
});

test('inspectFrameDocument: switch failure is isolated into an honest inspect-failed record', async () => {
	const switching = fakeSwitching({ failFrames: new Set(['document/frame0']) });
	const result = await inspectFrameDocument({
		frame: frameRecord(),
		switching,
		extract: async () => ({ ok: true, data: { records: [] } })
	});
	assert.equal(result.accessStatus, FRAME_ACCESS_STATUS.INSPECT_FAILED);
	assert.match(result.reason, /frame-switch/);
	assert.equal(result.elements, null);
});

test('inspectFrameDocument: required arguments validated', async () => {
	await assert.rejects(() => inspectFrameDocument({ frame: null, switching: fakeSwitching(), extract: async () => ({}) }), /requires a frame record/);
	await assert.rejects(() => inspectFrameDocument({ frame: frameRecord(), switching: null, extract: async () => ({}) }), /frame-switching service/);
	await assert.rejects(() => inspectFrameDocument({ frame: frameRecord(), switching: fakeSwitching(), extract: null }), /extract operation/);
});

test('inspectAllFrameDocuments: mixed frames — one failure never stops the others (IF-001..005)', async () => {
	const switching = fakeSwitching();
	const frames = [
		frameRecord({ frameId: 'f-a', frameKey: 'document/frame0' }),
		frameRecord({ frameId: 'f-b', frameKey: 'document/frame:other', originClassification: 'cross-origin' }),
		frameRecord({ frameId: 'f-c', frameKey: 'document/frame:fail', attributes: { sandbox: 'allow-scripts', src: 'https://app.example.test/f' }, sandboxed: true }),
		frameRecord({ frameId: 'f-d', frameKey: 'document/frame:load', loadingStatus: 'load-failed' })
	];
	const { frames: results, summary } = await inspectAllFrameDocuments({
		frames,
		switching,
		extractFor: frame => async () => ({
			ok: true, status: 'initialized',
			data: { records: [{ elementId: 'x', tagName: 'a', contextId: frame.frameKey }], restrictions: [] }
		})
	});
	assert.equal(results.length, 4);
	const byId = Object.fromEntries(results.map(r => [r.frameId, r]));
	assert.equal(byId['f-a'].accessStatus, FRAME_ACCESS_STATUS.INSPECTED);
	assert.equal(byId['f-b'].accessStatus, FRAME_ACCESS_STATUS.CROSS_ORIGIN_RESTRICTED);
	assert.equal(byId['f-c'].accessStatus, FRAME_ACCESS_STATUS.SANDBOX_RESTRICTED);
	assert.equal(byId['f-d'].accessStatus, FRAME_ACCESS_STATUS.LOAD_FAILED);
	assert.equal(summary.counts.inspected, 1);
	assert.equal(summary.counts.crossOriginRestricted, 1);
	assert.equal(summary.counts.sandboxRestricted, 1);
	assert.equal(summary.counts.loadFailed, 1);
	assert.equal(summary.restrictions.length, 2, 'cross-origin + sandbox restrictions recorded');
});

test('inspectAllFrameDocuments: missing extract for an accessible frame is honest, not silent', async () => {
	const { frames: results } = await inspectAllFrameDocuments({
		frames: [frameRecord()],
		switching: fakeSwitching(),
		extractFor: () => null
	});
	assert.equal(results[0].accessStatus, FRAME_ACCESS_STATUS.INSPECT_FAILED);
	assert.match(results[0].reason, /no extract operation supplied/);
});

test('inspectAllFrameDocuments: accessible frame with a failing extraction continues the loop', async () => {
	// Mirrors the REAL switching service contract: runWithFrame catches
	// operation throws into honest failure results.
	const switching = {
		async runWithFrame(frameKey, operation) {
			try {
				return await operation();
			} catch (error) {
				return { ok: false, status: 'initialization_failed', reason: `frame operation failed: ${error.message}` };
			}
		}
	};
	const frames = [
		frameRecord({ frameId: 'f-1', frameKey: 'document/frame0' }),
		frameRecord({ frameId: 'f-2', frameKey: 'document/frame:two' })
	];
	const { frames: results } = await inspectAllFrameDocuments({
		frames,
		switching,
		extractFor: frame => async () => {
			if (frame.frameId === 'f-1') throw new Error('extraction exploded');
			return { ok: true, data: { records: [], restrictions: [] } };
		}
	});
	assert.equal(results[0].accessStatus, FRAME_ACCESS_STATUS.INSPECT_FAILED);
	assert.match(results[0].reason, /frame operation failed: extraction exploded/);
	assert.equal(results[1].accessStatus, FRAME_ACCESS_STATUS.INSPECTED);
});

test('summarizeFrameInspection restriction ledger classifies security limits as restrictions, not bugs', () => {
	const summary = summarizeFrameInspection([
		{ frameId: 'f-b', frameKey: 'k-b', accessStatus: FRAME_ACCESS_STATUS.CROSS_ORIGIN_RESTRICTED, reason: 'browser security restriction', restriction: true, finishedAt: '2026-12-08T00:00:00Z' }
	]);
	assert.equal(summary.restrictions[0].classification, 'browser-security-restriction');
	assert.equal(summary.counts.inspectFailed, 0, 'restriction is not a failure count');
});
