import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { startBusinessOutcomeNotebook } from '../../../scripts/fixtures/business-outcome-notebook.mjs';
import { readNotebookList, submitNotebookNote } from './notebookSubmission.js';
import { verifyBusinessOutcome } from './verdict.js';

const cases = [
	['healthy', 'passed', 'persisted_once', 1],
	['missing', 'failed', 'missing_after_refresh', 0],
	['duplicate', 'failed', 'duplicate_row', 2],
	['unavailable', 'inconclusive', 'list_incomplete', 0]
];

async function attemptDirectory(t) {
	const dir = await mkdtemp(join(tmpdir(), 'bo-001-attempts-'));
	t.after(async () => {
		for (const file of await readdir(dir)) await unlink(join(dir, file));
		await rmdir(dir);
	});
	return dir;
}

// The fixture's settings and private write log are outside this function's inputs.
async function gradeNotebook(page, url, account, buildSha, attemptsDir) {
	const { origin } = new URL(url);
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
	function captureList(step, list) {
		assert.equal(page.url(), url);
		return capture(step, {
			...list, rows: list.rows.map(row => ({ ...row, reference: alias(row.reference) }))
		});
	}

	page.setDefaultTimeout(8000);
	const creates = [];
	const endpoint = origin + '/api/notes';
	page.on('request', request => {
		if (request.method() === 'POST' && request.url() === endpoint) creates.push(request);
	});
	const images = new Map();
	const saveArtifact = async bytes => {
		const id = randomUUID();
		images.set(id, bytes);
		return id;
	};
	const result = await submitNotebookNote(page, {
		url, account, label, writeAllowed: true, saveArtifact,
		attemptPath: join(attemptsDir, identity.attemptId + '.json')
	});
	const before = captureList('before', result.before);
	assert.deepEqual(before.rows, []);
	assert.equal(creates.length, 1);
	const { id, title } = result.record;
	const submission = capture('submission', {
		state: 'responded', createRequests: result.createRequests, status: result.status, reference: alias(id), label: title
	});
	const receipt = result.receipt && capture('receipt', { ...result.receipt, reference: alias(result.receipt.reference) });
	if (receipt) assert.ok(images.get(result.outcome.artifactId)?.length);
	const afterSave = result.afterSave && captureList('afterSave', result.afterSave);
	let afterReload = null;
	if (result.savedRow) {
		const refresh = await page.reload();
		assert.equal(refresh.request().method(), 'GET');
		afterReload = captureList('afterReload', await readNotebookList(page));
	}
	assert.equal(creates.length, 1);

	const facts = { identity, account: account.alias, label, writeAllowed: true, before, submission, receipt, afterSave, afterReload };
	const proof = records.map(({ id, identity, step, observation }) => {
		assert.deepEqual(facts[step], observation);
		return { id, identity, step };
	});
	const decision = verifyBusinessOutcome(facts, proof);
	if (result.savedRow) {
		assert.equal(decision.step, 'afterReload');
		assert.deepEqual(decision.evidenceIds, proof.map(record => record.id));
		assert.equal(verifyBusinessOutcome(facts, proof.slice(0, -1)).reason, 'evidence_incomplete');
	}
	return { decision, afterReload, savedId: id, label, afterSave, submission, savedRow: result.savedRow };
}

test('BO-001 grades all four browser observations before consulting any write log', async t => {
	const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
	const attemptsDir = await attemptDirectory(t);
	const browser = await chromium.launch();
	t.after(() => browser.close());
	t.diagnostic('Chromium ' + browser.version() + ' on ' + buildSha);
	const runs = [];
	for (const [variant, verdict, reason, count] of cases) {
		const app = await startBusinessOutcomeNotebook({ variant });
		t.after(() => app.close());
		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		const result = await gradeNotebook(page, app.url, app.accounts[0], buildSha, attemptsDir);
		await page.close();
		const { decision, afterReload, afterSave, submission } = result;
		assert.deepEqual([decision.verdict, decision.reason], [verdict, reason]);
		assert.deepEqual(result.savedRow, { reference: result.savedId, label: result.label });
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

test('BO-001 requires a fresh receipt and exactly one visible row in the same account and document', async t => {
	const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
	const attemptsDir = await attemptDirectory(t);
	const browser = await chromium.launch();
	t.after(() => browser.close());
	for (const [change, verdict, reason, step] of [
		['different ID with the same title', 'failed', 'missing_after_save', 'afterSave'],
		['correct ID with a different title', 'failed', 'label_mismatch', 'afterSave'],
		['duplicate ID with a different second title', 'failed', 'duplicate_row', 'afterSave'],
		['hidden row', 'inconclusive', 'list_incomplete', 'afterSave'],
		['changed account', 'blocked', 'account_unverified', 'afterSave'],
		['changed document marker', 'inconclusive', 'evidence_incomplete', 'afterSave'],
		['wrong receipt reference', 'inconclusive', 'receipt_unverified', 'receipt']
	]) {
		await t.test(change, async t => {
			const app = await startBusinessOutcomeNotebook();
			t.after(() => app.close());
			const page = await browser.newPage();
			t.after(() => page.context().close());
			await page.addInitScript(kind => {
				const observer = new MutationObserver(() => {
					const row = document.querySelector('#notes li[data-reference]');
					if (!row) return;
					observer.disconnect();
					const { reference } = row.dataset;
					switch (kind) {
						case 'different ID with the same title':
							row.dataset.reference = reference + '0';
							row.lastChild.textContent = ' · Reference ' + row.dataset.reference;
							break;
						case 'correct ID with a different title':
							row.querySelector('.note-title').textContent = row.querySelector('.note-title').innerText.toLowerCase();
							break;
						case 'duplicate ID with a different second title': {
							const duplicate = row.cloneNode(true);
							duplicate.querySelector('.note-title').textContent = 'Different title';
							row.after(duplicate);
							break;
						}
						case 'hidden row': row.hidden = true; break;
						case 'changed account': document.querySelector('#notebook-account').textContent = 'Signed in as B'; break;
						case 'changed document marker': row.closest('[data-document-id]').dataset.documentId = 'different-doc'; break;
						case 'wrong receipt reference': document.querySelector('#note-receipt').textContent += '0'; break;
					}
				});
				observer.observe(document, { childList: true, subtree: true });
			}, change);
			const result = await gradeNotebook(page, app.url, app.accounts[0], buildSha, attemptsDir);
			assert.deepEqual([result.decision.verdict, result.decision.reason, result.decision.step], [verdict, reason, step]);
			assert.equal(result.savedRow, null);
			assert.equal(result.afterReload, null);
			assert.deepEqual(app.getWriteSnapshot(), {
				attempts: [{ account: 'A', status: 201, reference: result.savedId }],
				records: [{ account: 'A', id: result.savedId, title: result.label }]
			});
		});
	}
});

test('notebook submission permission and attempt reservation control writes', async t => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const attemptsDir = await attemptDirectory(t);
	const app = await startBusinessOutcomeNotebook();
	t.after(() => app.close());
	const account = app.accounts[0];
	const page = await browser.newPage();
	page.setDefaultTimeout(8000);
	const options = {
		url: app.url, account, label: 'Authorized notebook entry', writeAllowed: true,
		attemptPath: join(attemptsDir, 'one-save.json'), saveArtifact: async () => 'receipt'
	};
	await assert.rejects(submitNotebookNote(page, { ...options, writeAllowed: false }), /explicit authorization/);
	await assert.rejects(submitNotebookNote(page, { ...options, url: app.url.replace('/notes', '/other') }), /loopback notebook URL/);
	assert.equal(page.url(), 'about:blank');
	assert.deepEqual(await readdir(attemptsDir), []);
	assert.deepEqual(app.getWriteSnapshot(), { attempts: [], records: [] });

	await assert.rejects(submitNotebookNote(page, {
		...options, account: { ...app.accounts[1], alias: account.alias },
		attemptPath: join(attemptsDir, 'wrong-account.json')
	}), /account or starting list/);
	assert.deepEqual(app.getWriteSnapshot(), { attempts: [], records: [] });
	await page.close();

	const first = await browser.newPage();
	const second = await browser.newPage();
	first.setDefaultTimeout(8000);
	second.setDefaultTimeout(8000);
	const results = await Promise.allSettled([submitNotebookNote(first, options), submitNotebookNote(second, options)]);
	const accepted = results.find(result => result.status === 'fulfilled');
	const refused = results.find(result => result.status === 'rejected');
	assert.ok(accepted, results.map(result => result.reason?.message).join(' / '));
	assert.match(refused?.reason.message ?? '', /already reserved/);
	const { before, createRequests, status, record, outcome } = accepted.value;
	assert.equal(before.account, account.alias);
	assert.deepEqual(before.rows, []);
	assert.ok(outcome.validation);
	assert.equal(status, 201);
	assert.equal(createRequests, 1);
	assert.equal(outcome.receipt.reference, record.id);
	assert.deepEqual(JSON.parse(await readFile(options.attemptPath, 'utf8')), {
		caseId: 'BO-001', origin: new URL(app.url).origin, account: account.alias, state: 'reserved'
	});
	await first.close();
	await second.close();
	const restarted = await browser.newPage();
	await assert.rejects(submitNotebookNote(restarted, options), /already reserved/);
	assert.equal(restarted.url(), 'about:blank');
	assert.deepEqual(app.getWriteSnapshot(), {
		attempts: [{ account: 'A', status: 201, reference: record.id }],
		records: [{ account: 'A', id: record.id, title: options.label }]
	});
});

test('the browser guard blocks a duplicate create emitted by one submit click', async t => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const attemptsDir = await attemptDirectory(t);
	const app = await startBusinessOutcomeNotebook();
	t.after(() => app.close());
	const page = await browser.newPage();
	page.setDefaultTimeout(8000);
	await page.addInitScript(() => {
		const fetchOriginal = window.fetch.bind(window);
		window.fetch = (input, init) => {
			const response = fetchOriginal(input, init);
			if (init?.method === 'POST' && new URL(input, location.href).pathname === '/api/notes') {
				void fetchOriginal(input, init).catch(() => {});
			}
			return response;
		};
	});
	const options = {
		url: app.url, account: app.accounts[0], label: 'Duplicate request test', writeAllowed: true,
		attemptPath: join(attemptsDir, 'duplicate.json'), saveArtifact: async () => 'receipt'
	};
	await assert.rejects(submitNotebookNote(page, options), /exactly one notebook create/);
	await assert.rejects(submitNotebookNote(page, options), /already reserved/);
	const { attempts, records } = app.getWriteSnapshot();
	assert.equal(records.length, 1);
	assert.equal(records[0].title, options.label);
	assert.deepEqual(attempts, [{ account: 'A', status: 201, reference: records[0].id }]);
});
