import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium } from 'playwright';
import { startBusinessOutcomeNotebook } from '../../../scripts/fixtures/business-outcome-notebook.mjs';
import { formOutcomeObserver } from '../formOutcome.js';
import { verifyBusinessOutcome } from './verdict.js';

const cases = [
	['healthy', 'passed', 'persisted_once', 1],
	['missing', 'failed', 'missing_after_refresh', 0],
	['duplicate', 'failed', 'duplicate_row', 2],
	['unavailable', 'inconclusive', 'list_incomplete', 0]
];

async function readList(page) {
	await page.locator('#notes[data-ready="true"][data-complete="true"], #notes-unavailable:visible')
		.waitFor({ state: 'attached' });
	return page.evaluate(() => {
		const account = document.querySelector('#notebook-account');
		const list = document.querySelector('#notes');
		const visible = node => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
		const rows = [...list.querySelectorAll('li')].filter(visible).map(row => {
			const title = row.querySelector('.note-title');
			if (!visible(title) || !row.innerText.endsWith('Reference ' + row.dataset.reference)) {
				throw new Error('The notebook row could not be read.');
			}
			return { reference: row.dataset.reference, label: title.innerText };
		});
		return {
			account: visible(account) ? account.innerText.match(/^Signed in as (\S+)$/)?.[1] ?? null : null,
			documentId: list.closest('[data-document-id]').dataset.documentId,
			ready: list.dataset.ready === 'true' && list.getAttribute('aria-busy') === 'false',
			complete: visible(list) && list.dataset.complete === 'true' && rows.length === list.children.length,
			rows
		};
	});
}

// The fixture's settings and private write log are outside this function's inputs.
async function gradeNotebook(page, url, account, buildSha) {
	const { origin, hostname, pathname } = new URL(url);
	assert.equal(hostname, '127.0.0.1');
	assert.equal(pathname, '/notes');
	const identity = {
		schemaVersion: 1, caseId: 'BO-001', revision: 1, runId: randomUUID(), attemptId: randomUUID(),
		buildSha, origin, viewKey: 'chromium-desktop'
	};
	const label = 'Notebook ' + identity.runId;
	const references = new Map();
	function alias(reference) {
		assert.ok(reference);
		if (!references.has(reference)) references.set(reference, 'R' + (references.size + 1));
		return references.get(reference);
	}
	const records = [];
	function capture(step, facts) {
		const id = randomUUID();
		const observation = { ...facts, evidenceId: id };
		records.push({ id, identity, step, observation: structuredClone(observation) });
		return observation;
	}
	async function captureList(step) {
		assert.equal(page.url(), url);
		const list = await readList(page);
		for (const row of list.rows) row.reference = alias(row.reference);
		return capture(step, list);
	}

	page.setDefaultTimeout(8000);
	await page.goto(url);
	assert.equal(page.url(), origin + '/login');
	await page.getByLabel('Email').fill(account.email);
	await page.getByLabel('Password').fill(account.password);
	await page.getByRole('button', { name: 'Sign in' }).click();
	await page.waitForURL(url);
	const before = await captureList('before');
	assert.equal(before.account, account.alias);
	assert.ok(before.ready && before.complete && before.documentId);
	assert.deepEqual(before.rows, []);

	const creates = [];
	const endpoint = origin + '/api/notes';
	page.on('request', request => {
		if (request.method() === 'POST' && request.url() === endpoint) creates.push(request);
	});
	const images = new Map();
	const observer = formOutcomeObserver(page, async bytes => {
		const id = randomUUID();
		images.set(id, bytes);
		return id;
	}, { path: '/notes', form: 1 });
	const button = await page.getByRole('button', { name: 'Add note' }).elementHandle();
	await observer.observe(button, () => button.click());
	assert.ok(observer.outcomes[0]?.validation);
	assert.equal(creates.length, 0);
	const banner = page.locator('#note-receipt');
	const previousReceipt = await banner.innerText();
	await page.getByLabel('Note title').fill(label);
	await observer.observe(button, () => button.click());
	assert.equal(creates.length, 1);
	const [request] = creates;
	assert.equal(request.postDataJSON().title, label);
	const response = await request.response();
	const { id, title } = await response.json();
	const submission = capture('submission', {
		state: 'responded', createRequests: creates.length, status: response.status(), reference: alias(id), label: title
	});
	const outcome = observer.outcomes[0];
	assert.ok(images.get(outcome.artifactId)?.length);
	assert.equal(outcome.receipt.kind, 'in-page');
	assert.equal(outcome.receipt.reference, id);
	const receiptText = await banner.innerText();
	assert.equal(receiptText, outcome.receipt.heading);
	const receipt = capture('receipt', {
		reference: alias(outcome.receipt.reference), fresh: receiptText !== previousReceipt, visible: await banner.isVisible()
	});
	const afterSave = await captureList('afterSave');
	const refresh = await page.reload();
	assert.equal(refresh.request().method(), 'GET');
	const afterReload = await captureList('afterReload');
	assert.equal(creates.length, 1);

	const facts = { identity, account: account.alias, label, writeAllowed: true, before, submission, receipt, afterSave, afterReload };
	const proof = records.map(({ id, identity, step, observation }) => {
		assert.deepEqual(facts[step], observation);
		return { id, identity, step };
	});
	const decision = verifyBusinessOutcome(facts, proof);
	assert.equal(decision.step, 'afterReload');
	assert.deepEqual(decision.evidenceIds, proof.map(record => record.id));
	assert.equal(verifyBusinessOutcome(facts, proof.slice(0, -1)).reason, 'evidence_incomplete');
	return { decision, afterReload, savedId: id, label, afterSave, submission };
}

test('BO-001 grades all four browser observations before consulting any write log', async t => {
	const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
	const browser = await chromium.launch();
	t.after(() => browser.close());
	t.diagnostic('Chromium ' + browser.version() + ' on ' + buildSha);
	const runs = [];
	for (const [variant, verdict, reason, count] of cases) {
		const app = await startBusinessOutcomeNotebook({ variant });
		t.after(() => app.close());
		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		const result = await gradeNotebook(page, app.url, app.accounts[0], buildSha);
		await page.close();
		const { decision, afterReload, afterSave, submission } = result;
		assert.deepEqual([decision.verdict, decision.reason], [verdict, reason]);
		assert.deepEqual(afterSave.rows, [{ reference: submission.reference, label: result.label }]);
		assert.deepEqual(afterReload.rows, Array.from({ length: count }, () => afterSave.rows[0]));
		assert.equal(afterReload.ready, variant !== 'unavailable');
		assert.equal(afterReload.complete, variant !== 'unavailable');
		runs.push({ app, ...result });
		t.diagnostic([decision.identity.runId, variant, decision.verdict, decision.reason,
			'HTTP=' + submission.status, 'afterSave=' + afterSave.rows.length, 'afterReload=' + afterReload.rows.length,
			'complete=' + afterReload.complete, 'proofs=' + decision.evidenceIds.length].join(' '));
	}

	for (const { app, decision, savedId, label } of runs) {
		const { attempts, records } = app.getWriteSnapshot();
		assert.deepEqual(attempts, [{ account: 'A', status: 201, reference: savedId }]);
		assert.deepEqual(records, [{ account: 'A', id: savedId, title: label }]);
		t.diagnostic(decision.identity.runId + ' matched one create and one stored note in account A');
	}
});
