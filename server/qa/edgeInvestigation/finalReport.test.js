import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFinalImplementationReport } from './finalReport.js';
import { createInvestigationStore } from './investigationStore.js';
import { recordCrossBrowserResult } from './crossBrowserResults.js';

function tmp() {
	const dir = mkdtempSync(join(tmpdir(), 'ei-final-'));
	return { dir, storePath: join(dir, 'inv.json'), crossPath: join(dir, 'cross.json'), outPath: join(dir, 'final.md') };
}

const BASE_FAILURE = {
	failureDescription: 'Orchestration plans all modules when a subset was requested',
	affectedPhase: 'orchestration',
	sourceKey: 'orchestration-contract-probe',
	failureCategory: 'data-contract-mismatch',
	evidence: { message: 'modules vs moduleIds' },
};

test('writes an 18-section report from real store data only', async () => {
	const { dir, storePath, crossPath, outPath } = tmp();
	try {
		const store = createInvestigationStore({ localPath: storePath });
		const rec = await store.create(BASE_FAILURE);
		await store.transition(rec.id, 'Investigating');
		await store.appendRevalidation(rec.id, { status: 'Passed', attemptedOn: 'real-edge', browser: { status: 'Passed', engine: 'edge' }, summary: 'revalidated on real Edge' });
		const provider = async () => {
			const results = {};
			for (const engine of ['edge', 'chrome', 'safari']) {
				results[engine] = { suite: `${engine} suite`, tests: 10, pass: 10, fail: 0, skipped: 0 };
			}
			void crossPath;
			return results;
		};
		const result = await writeFinalImplementationReport({ store, crossBrowserProvider: provider, outPath, now: '2026-12-16T00:00:00Z' });
		assert.equal(result.sections, 18);
		const text = readFileSync(outPath, 'utf8');
		assert.match(text, /# PROMPT C — Final Implementation Report/);
		// All 18 section headings present.
		for (let i = 1; i <= 18; i += 1) assert.match(text, new RegExp(`## ${i}\\. `), `section ${i} present`);
		assert.match(text, /1 investigation record/);
		assert.match(text, /real Edge/);
		assert.match(text, /not run|recorded \(see §11\)/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('honest absences: no cross-browser results → "not run", inventory missing → stated absent', async () => {
	const { dir, storePath, outPath } = tmp();
	try {
		const store = createInvestigationStore({ localPath: storePath });
		const result = await writeFinalImplementationReport({ store, inventoryPath: join(dir, 'nope.md'), outPath });
		const text = readFileSync(outPath, 'utf8');
		assert.match(text, /No cross-browser sweep results recorded in this session/);
		assert.match(text, /not found at its expected path/);
		void result;
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cross-browser table renders only recorded engines; unrecorded stay absent', async () => {
	const { dir, storePath, crossPath, outPath } = tmp();
	try {
		const store = createInvestigationStore({ localPath: storePath });
		recordCrossBrowserResult({ engine: 'chrome', suite: 'xb5', tests: 14, pass: 13, fail: 0, skipped: 1 }, { path: crossPath });
		const provider = async () => JSON.parse(readFileSync(crossPath, 'utf8'));
		await writeFinalImplementationReport({ store, crossBrowserProvider: provider, outPath });
		const text = readFileSync(outPath, 'utf8');
		assert.match(text, /\| chrome \| xb5 \| 14 \| 13 \| 0 \| 1 \|/);
		assert.doesNotMatch(text, /\| edge \|/, 'edge not recorded → no edge row (honest)');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('records a real sweep via recordCrossBrowserResult end-to-end into the report', async () => {
	const { dir, storePath, crossPath, outPath } = tmp();
	try {
		const store = createInvestigationStore({ localPath: storePath });
		recordCrossBrowserResult({ engine: 'edge', suite: 'ei', tests: 89, pass: 88, fail: 0, skipped: 1 }, { path: crossPath });
		const provider = async () => JSON.parse(readFileSync(crossPath, 'utf8'));
		await writeFinalImplementationReport({ store, crossBrowserProvider: provider, outPath });
		const text = readFileSync(outPath, 'utf8');
		assert.match(text, /\| edge \| ei \| 89 \| 88 \| 0 \| 1 \|/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
