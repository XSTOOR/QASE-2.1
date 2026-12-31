import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, errors } from 'playwright';
import { startBusinessOutcomeNotebook } from '../../../scripts/fixtures/business-outcome-notebook.mjs';
import { reviewNotebookEvidence, reviewNotebookRecheck, saveNotebookEvidence } from './notebookEvidence.js';

const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();

async function saveAndReview(t, prepare, { recheckMissing = false, writes = 1 } = {}) {
	const root = await mkdtemp(join(tmpdir(), 'bo-qualification-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const browser = await chromium.launch();
	let app;
	let directory;
	let abortedCreates = 0;
	try {
		app = await startBusinessOutcomeNotebook({ variant: recheckMissing ? 'missing' : 'healthy' });
		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		page.setDefaultTimeout(8000);
		const endpoint = new URL('/api/notes', app.url).href;
		page.on('requestfailed', request => {
			if (request.url() === endpoint && request.method() === 'POST') abortedCreates++;
		});
		await prepare(page);
		directory = await saveNotebookEvidence(page, {
			app, outputDirectory: root, buildSha, writeAllowed: true, recheckMissing
		});
	} finally {
		await browser.close();
		await app?.close();
	}
	const snapshot = app.getWriteSnapshot();
	assert.equal(snapshot.attempts.length, writes);
	assert.equal(snapshot.records.length, writes);
	const report = await reviewNotebookEvidence(directory);
	assert.deepEqual(report.fixtureValidation, { createRequests: writes, storedRecords: writes });
	assert.equal(report.facts.submission.status, writes ? 201 : null);
	const html = await readFile(join(directory, 'review.html'), 'utf8');
	return { directory, report, html, abortedCreates };
}

// Only wrap the approved notebook view. The form observer takes its own page screenshot.
function duringCapture(page, step, inject) {
	const locate = page.locator.bind(page);
	const captures = ['before', 'afterSave', 'afterReload', 'recheck'];
	page.locator = (selector, options) => {
		const locator = locate(selector, options);
		if (selector.startsWith('main:has(#notebook-account')) {
			const screenshot = locator.screenshot.bind(locator);
			locator.screenshot = async options => {
				if (step === 'all' || captures.shift() === step) await inject();
				return screenshot(options);
			};
		}
		return locator;
	};
}

function screenshotTimeout() {
	throw new errors.TimeoutError('Notebook screenshot timed out');
}

test('BO-001 cannot pass when the approved after-save screenshot times out', async t => {
	const { report, html } = await saveAndReview(t, page => duringCapture(page, 'afterSave', screenshotTimeout));
	assert.equal(report.decision.verdict, 'inconclusive');
	assert.match(html, /Required screenshot unavailable/);
	assert.equal(report.decision.reason, 'evidence_incomplete');
	assert.ok(!report.decision.evidenceIds.includes(report.facts.receipt.evidenceId));
	assert.doesNotMatch(html, /(?:src|href)="afterSave\.png"/);
});

test('BO-001 retains observations but grants no proof when every screenshot times out', async t => {
	const { report, html } = await saveAndReview(t, page => duringCapture(page, 'all', screenshotTimeout));
	assert.deepEqual(report.decision.evidenceIds, []);
	assert.equal(report.decision.verdict, 'inconclusive');
	assert.equal(report.decision.step, 'before');
	assert.equal(report.facts.afterReload.rows.length, 1);
	assert.doesNotMatch(html, /<img /);
});

test('BO-001 cannot reproduce a missing row without the recheck screenshot', async t => {
	const { directory, report } = await saveAndReview(t, page => duringCapture(page, 'recheck', screenshotTimeout),
		{ recheckMissing: true });
	assert.equal(report.decision.reason, 'missing_after_refresh');
	assert.equal(report.records.find(record => record.step === 'afterReload').image.file, 'afterReload.png');
	const { recheck } = await reviewNotebookRecheck(directory);
	assert.equal(recheck.outcome, 'inconclusive');
	assert.match(await readFile(join(directory, 'recheck', 'review.html'), 'utf8'), /screenshot/i);
});

test('BO-001 records an unfinished starting list without attempting a save', async t => {
	const { report } = await saveAndReview(t, page => {
		page.setDefaultTimeout(2500);
		return page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
			const list = document.querySelector('#notes');
			if (list) list.dataset.ready = 'false';
		}));
	}, { writes: 0 });
	assert.equal(report.decision.reason, 'list_incomplete');
	assert.equal(report.decision.step, 'before');
	assert.equal(report.facts.submission.state, 'not_started');
});

test('BO-001 preserves HTTP 201 when the list never becomes ready after save', async t => {
	const { report } = await saveAndReview(t, page => {
		page.setDefaultTimeout(2500);
		return page.addInitScript(() => {
			document.addEventListener('DOMContentLoaded', () => {
				const receipt = document.querySelector('#note-receipt');
				if (!receipt) return;
				new MutationObserver(() => {
					if (receipt.textContent.startsWith('Note saved.')) document.querySelector('#notes').dataset.ready = 'false';
				}).observe(receipt, { childList: true });
			});
		});
	});
	const { decision, facts } = report;
	assert.deepEqual([decision.verdict, decision.reason, decision.step], ['inconclusive', 'list_incomplete', 'afterSave']);
	assert.equal(facts.afterSave.ready, false);
	assert.equal(facts.afterReload, null);
});

function retryDuringCapture(page, step) {
	return duringCapture(page, step, () => page.evaluate(async () => {
		await fetch('/api/notes', {
			method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: document.querySelector('.note-title')?.textContent ?? 'Recheck write' })
		}).catch(() => {});
	}));
}

test('BO-001 reports a blocked repeat POST during the after-save screenshot', async t => {
	const { report, html, abortedCreates } = await saveAndReview(t, page => retryDuringCapture(page, 'afterSave'));
	assert.equal(abortedCreates, 1);
	assert.equal(report.decision.verdict, 'inconclusive');
	assert.equal(report.facts.submission.createRequests, 2);
	assert.equal(report.stop.reason, 'repeat_write_blocked');
	assert.match(html, /repeat_write_blocked/);
});

test('BO-001 flags a blocked POST during recheck capture without changing the original verdict', async t => {
	const { directory, report, abortedCreates } = await saveAndReview(t, page => retryDuringCapture(page, 'recheck'),
		{ recheckMissing: true });
	assert.equal(abortedCreates, 1);
	const { original, recheck } = await reviewNotebookRecheck(directory);
	assert.deepEqual(original, report);
	assert.equal(original.decision.reason, 'missing_after_refresh');
	assert.equal(recheck.outcome, 'inconclusive');
	assert.equal(recheck.navigation.issue, 'reload_write_blocked');
});

test('BO-001 reports a blocked POST on read-only refresh', async t => {
	const { report, html, abortedCreates } = await saveAndReview(t, page => page.addInitScript(() => {
		if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') return;
		document.addEventListener('DOMContentLoaded', async () => {
			const list = document.querySelector('#notes');
			// Keep the refresh open until the browser has finished the attempted write.
			list.dataset.ready = 'false';
			const title = list.querySelector('.note-title').textContent;
			await fetch('/api/notes', {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title })
			}).catch(() => {});
			list.dataset.ready = 'true';
		});
	}));
	assert.equal(abortedCreates, 1);
	assert.equal(report.decision.verdict, 'inconclusive');
	assert.equal(report.navigation.issue, 'reload_write_blocked');
	assert.match(html, /reload_write_blocked/);
});

test('BO-001 offline qualification rejects a second recorded write despite healthy browser observations', async t => {
	const { report, directory } = await saveAndReview(t, () => {});
	assert.equal(report.decision.verdict, 'passed');
	report.fixtureValidation = { createRequests: 2, storedRecords: 2 };
	await writeFile(join(directory, 'evidence.json'), JSON.stringify(report));
	await assert.rejects(reviewNotebookEvidence(directory), /single-write rule/);
});
