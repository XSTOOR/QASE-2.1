import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { startBusinessOutcomeNotebook } from '../../../scripts/fixtures/business-outcome-notebook.mjs';
import { reviewNotebookEvidence, saveNotebookEvidence } from './notebookEvidence.js';

test('BO-001 saves redacted evidence and reopens it with the app and Chromium stopped', async t => {
	const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
	const root = await mkdtemp(join(tmpdir(), 'bo-evidence-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const browser = await chromium.launch();
	const cases = [
		[{ variant: 'healthy' }, true, 'passed', 'persisted_once', 1],
		[{ variant: 'missing' }, true, 'failed', 'missing_after_refresh', 1],
		[{ variant: 'duplicate' }, true, 'failed', 'duplicate_row', 1],
		[{ variant: 'unavailable' }, true, 'inconclusive', 'list_incomplete', 1],
		[{ afterStore: () => 'drop' }, true, 'inconclusive', 'submission_unverified', 1],
		[{ interrupt: true }, true, 'inconclusive', 'submission_unverified', 1],
		[{}, false, 'blocked', 'write_not_authorized', 0]
	];
	const saved = [];
	try {
		for (const [options, writeAllowed, verdict, reason, count] of cases) {
			const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
			let cookies;
			const app = await startBusinessOutcomeNotebook(options.interrupt ? {
				async afterStore() {
					cookies = await page.context().cookies();
					await page.close();
					return 'drop';
				}
			} : options);
			try {
				page.setDefaultTimeout(8000);
				const directory = await saveNotebookEvidence(page, { app, outputDirectory: root, buildSha, writeAllowed });
				cookies ??= await page.context().cookies();
				const sensitive = [
					...app.accounts.flatMap(account => [account.email, account.password]),
					...cookies.map(cookie => cookie.value),
					...app.getWriteSnapshot().records.map(record => record.id)
				];
				saved.push({ directory, url: app.url, sensitive, options, verdict, reason, count });
				await page.close();
			} finally {
				await app.close();
			}
		}
	} finally {
		await browser.close();
	}

	assert.equal(browser.isConnected(), false);
	assert.equal(new Set(saved.map(attempt => attempt.directory)).size, cases.length);
	for (const { directory, url, sensitive, options, verdict, reason, count } of saved) {
		await assert.rejects(fetch(url), /fetch failed/);
		const report = await reviewNotebookEvidence(directory);
		assert.equal(report.facts.identity.buildSha, buildSha);
		assert.deepEqual([report.decision.verdict, report.decision.reason], [verdict, reason]);
		assert.deepEqual(report.fixtureValidation, { createRequests: count, storedRecords: count });
		const html = await readFile(join(directory, 'review.html'), 'utf8');
		for (const secret of sensitive) {
			assert.ok(!JSON.stringify(report).includes(secret));
			assert.ok(!html.includes(secret));
		}
		if (options.variant) {
			const before = report.records.find(record => record.step === 'before');
			const receipt = report.records.find(record => record.step === 'receipt');
			const reload = report.records.find(record => record.step === 'afterReload');
			assert.equal(before.image.file, 'before.png');
			assert.equal(receipt.image.file, 'afterSave.png');
			assert.equal(reload.image.file, 'afterReload.png');
			assert.equal(report.facts.receipt.reference, 'R1');
			assert.match(html, /src="afterReload\.png"/);
		}
		if (reason === 'missing_after_refresh') {
			assert.deepEqual(report.facts.afterReload.rows, []);
			assert.equal(report.facts.afterReload.complete, true);
			assert.match(html, /0 visible rows matched reference/);
		}
		if (reason === 'submission_unverified') {
			assert.equal(report.facts.submission.state, 'unknown');
			assert.equal(report.facts.receipt, null);
			assert.equal(report.records.find(record => record.step === 'before').image.file, 'before.png');
		}
	}

	const directory = saved[0].directory;
	const reviewer = await chromium.launch();
	try {
		const offline = await reviewer.newPage({ offline: true });
		const network = [];
		offline.on('request', request => {
			if (/^https?:/.test(request.url())) network.push(request.url());
		});
		const failedSave = saved.find(item => item.reason === 'missing_after_refresh');
		await offline.goto(pathToFileURL(join(failedSave.directory, 'review.html')).href);
		assert.match(await offline.locator('body').innerText(), /FAILED · missing_after_refresh/);
		assert.equal(await offline.locator('img').count(), 3);
		assert.ok(await offline.locator('img').evaluateAll(images => images.every(image => image.complete && image.naturalWidth > 0)));
		await offline.getByRole('link', { name: 'Open receipt screenshot' }).click();
		assert.ok(await offline.locator('img').evaluate(image => image.complete && image.naturalWidth > 0));
		assert.deepEqual(network, []);
	} finally {
		await reviewer.close();
	}

	const image = join(directory, 'afterSave.png');
	await writeFile(image, Buffer.concat([await readFile(image), Buffer.from('changed')]));
	await assert.rejects(reviewNotebookEvidence(directory), /screenshot does not match/);
});
