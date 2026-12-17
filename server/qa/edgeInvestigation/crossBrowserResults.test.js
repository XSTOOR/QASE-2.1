import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordCrossBrowserResult, createCrossBrowserProvider, CROSS_BROWSER_SWEEP_COMMANDS } from './crossBrowserResults.js';

function tmpPath() {
	const dir = mkdtempSync(join(tmpdir(), 'ei-cross-'));
	return { dir, path: join(dir, 'cross.json') };
}

test('records real results idempotently per engine and persists to disk', () => {
	const { dir, path } = tmpPath();
	try {
		recordCrossBrowserResult({ engine: 'chrome', suite: 'xb5 matrix', tests: 14, pass: 13, fail: 0, skipped: 1, source: 'node --test server/qa/xb5.matrix.test.js' }, { path });
		recordCrossBrowserResult({ engine: 'safari', suite: 'safari dom', tests: 769, pass: 739, fail: 0, skipped: 30, source: 'node --test server/safari/' }, { path });
		const raw = JSON.parse(readFileSync(path, 'utf8'));
		assert.equal(raw.chrome.tests, 14);
		assert.equal(raw.safari.fail, 0);
		assert.ok(!raw.edge, 'engines not recorded stay absent (honest not-run)');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects invalid engine and non-numeric counts — never invents entries', () => {
	const { dir, path } = tmpPath();
	try {
		assert.throws(() => recordCrossBrowserResult({ engine: 'netscape' }, { path }), /edge\|chrome\|safari/);
		assert.throws(() => recordCrossBrowserResult({ engine: 'chrome', tests: 'many' }, { path }), /non-negative/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('provider returns recorded entries; missing/corrupt file → null (Report D: not run)', async () => {
	const { dir, path } = tmpPath();
	try {
		const provider = createCrossBrowserProvider({ path });
		assert.equal(await provider(), null, 'no file yet → null → honest not-run');
		recordCrossBrowserResult({ engine: 'edge', suite: 'edgeInvestigation', tests: 89, pass: 88, fail: 0, skipped: 1, source: 'x' }, { path });
		const result = await provider();
		assert.equal(result.edge.tests, 89);
		assert.equal(result.edge.fail, 0);
		assert.ok(!result.chrome, 'unrecorded engines stay absent');
		// Corrupt file → null, never a guess.
		writeFileSync(path, '{not json');
		assert.equal(await provider(), null);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sweep command map covers all three engines (documentation of the real commands)', () => {
	for (const engine of ['edge', 'chrome', 'safari']) {
		assert.ok(CROSS_BROWSER_SWEEP_COMMANDS[engine], `${engine} has a real sweep command`);
		assert.match(CROSS_BROWSER_SWEEP_COMMANDS[engine], /node --test/);
	}
});
