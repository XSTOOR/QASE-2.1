import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { startBusinessOutcomeNotebook } from '../../../scripts/fixtures/business-outcome-notebook.mjs';
import { reviewNotebookEvidence, reviewNotebookRecheck, saveNotebookEvidence } from './notebookEvidence.js';

const matrix = [
	['T01', 'healthy', 'passed', 'persisted_once', 'afterReload'],
	['T02', 'missing', 'failed', 'missing_after_refresh', 'afterReload'],
	['T03', 'duplicate', 'failed', 'duplicate_row', 'afterReload'],
	['T04', 'unfinished', 'inconclusive', 'list_incomplete', 'afterReload'],
	['T05', 'generic', 'inconclusive', 'receipt_unverified', 'receipt'],
	['T06', 'wrong account', 'blocked', 'account_unverified', 'before'],
	['T06b', 'expired', 'blocked', 'account_unverified', 'submission'],
	['T06c', 'changed account', 'blocked', 'account_unverified', 'before'],
	['T07', 'lost', 'inconclusive', 'submission_unverified', 'submission'],
	['T08', 'no permission', 'blocked', 'write_not_authorized', 'before'],
	['T09', 'different ID', 'failed', 'missing_after_refresh', 'afterReload'],
	['T10', 'delayed', 'passed', 'persisted_once', 'afterReload'],
	['T11', 'missing', 'failed', 'missing_after_refresh', 'afterReload', 'reproduced'],
	['T11b', 'repaired', 'failed', 'missing_after_refresh', 'afterReload', 'not_reproduced'],
	['T12', 'interrupted', 'inconclusive', 'submission_unverified', 'submission']
];

// Change only the browser-visible notebook. The verifier receives no scenario identifier.
async function preparePage(page, situation) {
	if (situation === 'expired') await page.exposeFunction('expireSession', () => page.context().clearCookies());
	await page.addInitScript(kind => {
		document.addEventListener('DOMContentLoaded', () => {
			const list = document.querySelector('#notes');
			if (!list) return;
			if (kind === 'wrong account') document.querySelector('#notebook-account').textContent = 'Signed in as B';
			if (kind === 'changed account') document.querySelector('#add-note').addEventListener('input', () => {
				document.querySelector('#notebook-account').textContent = 'Signed in as B';
			});
			if (kind === 'expired') {
				const send = window.fetch.bind(window);
				window.fetch = async (...args) => {
					await window.expireSession();
					return send(...args);
				};
			}
			if (kind === 'generic') {
				const banner = document.querySelector('#note-receipt');
				const observer = new MutationObserver(() => {
					if (!banner.textContent) return;
					observer.disconnect();
					banner.textContent = 'Note saved.';
				});
				observer.observe(banner, { childList: true });
			}
			if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') return;
			const row = list.firstElementChild;
			if (kind === 'different ID') {
				row.dataset.reference += '9';
				row.lastChild.textContent = ' · Reference ' + row.dataset.reference;
			}
			if (kind === 'repaired' && !sessionStorage.firstRefresh) {
				sessionStorage.firstRefresh = 'observed';
				row.remove();
			}
			if (kind === 'unfinished' || kind === 'delayed') {
				row.remove();
				list.dataset.ready = list.dataset.complete = 'false';
				list.setAttribute('aria-busy', 'true');
				if (kind === 'delayed') setTimeout(() => {
					list.append(row);
					list.dataset.ready = list.dataset.complete = 'true';
					list.setAttribute('aria-busy', 'false');
				}, 300);
			}
		});
	}, situation);
}

function checkFacts(facts, situation) {
	const { before, submission, receipt, afterSave, afterReload, label } = facts;
	if (situation === 'no permission') {
		assert.equal(facts.writeAllowed, false);
		assert.equal(before, null);
		assert.equal(submission.state, 'not_started');
		return;
	}
	if (situation === 'wrong account' || situation === 'changed account') {
		assert.equal(before.account, 'B');
		assert.deepEqual(before.rows, []);
		assert.equal(submission.createRequests, 0);
		return;
	}
	assert.equal(before.account, facts.account);
	assert.deepEqual(before.rows, []);
	assert.equal(submission.createRequests, 1);
	if (['expired', 'lost', 'interrupted'].includes(situation)) {
		assert.equal(submission.status, situation === 'expired' ? 401 : null);
		assert.equal(submission.state, situation === 'expired' ? 'responded' : 'unknown');
		assert.deepEqual([submission.reference, receipt, afterSave, afterReload], [null, null, null, null]);
		return;
	}
	assert.equal(submission.status, 201);
	assert.equal(submission.label, label);
	const row = { reference: submission.reference, label };
	assert.equal(row.reference, 'R1');
	assert.deepEqual(afterSave.rows, [row]);
	assert.equal(afterSave.account, before.account);
	assert.equal(afterSave.documentId, before.documentId);
	if (situation === 'generic') {
		assert.equal(receipt, null);
		assert.equal(afterReload, null);
		return;
	}
	assert.equal(receipt.reference, row.reference);
	assert.ok(receipt.visible && receipt.fresh);
	assert.notEqual(afterReload.documentId, before.documentId);
	assert.equal(afterReload.account, before.account);
	assert.equal(afterReload.ready, situation !== 'unfinished');
	assert.equal(afterReload.complete, situation !== 'unfinished');
	if (situation === 'different ID') assert.deepEqual(afterReload.rows, [{ reference: 'R2', label }]);
	else if (situation === 'duplicate') assert.deepEqual(afterReload.rows, [row, row]);
	else if (['healthy', 'delayed'].includes(situation)) assert.deepEqual(afterReload.rows, [row]);
	else assert.deepEqual(afterReload.rows, []);
}

test('BO-001 browser acceptance matrix with independent write counts and offline evidence', async t => {
	const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
	const archive = process.env.QASE_BO_MATRIX_OUTPUT;
	if (archive) await mkdir(archive, { recursive: true });
	const root = await mkdtemp(join(archive || tmpdir(), 'bo-matrix-'));
	if (!archive) t.after(() => rm(root, { recursive: true, force: true }));
	const browser = await chromium.launch();
	t.after(() => browser.close());
	t.diagnostic('Chromium ' + browser.version() + ' on ' + buildSha + ' · ' + basename(root));
	for (const [id, situation, verdict, reason, step, followUp] of matrix) {
		await t.test(id + ' ' + situation, async t => {
			const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
			page.setDefaultTimeout(8000);
			const app = await startBusinessOutcomeNotebook({
				variant: ['missing', 'duplicate'].includes(situation) ? situation : 'healthy',
				async afterStore() {
					if (situation === 'interrupted') await page.close();
					if (['lost', 'interrupted'].includes(situation)) return 'drop';
				}
			});
			let directory;
			try {
				await preparePage(page, situation);
				directory = await saveNotebookEvidence(page, {
					app, outputDirectory: root, buildSha, writeAllowed: situation !== 'no permission', recheckMissing: !!followUp
				});
			} finally {
				await page.close();
				await app.close();
			}
			const snapshot = app.getWriteSnapshot();
			const writes = verdict === 'blocked' ? 0 : 1;
			const requests = situation === 'expired' ? 1 : writes;
			assert.equal(snapshot.attempts.length, requests);
			assert.equal(snapshot.records.length, writes);
			const { decision, facts, records, fixtureValidation } = await reviewNotebookEvidence(directory);
			assert.deepEqual(fixtureValidation, { createRequests: requests, storedRecords: writes });
			if (situation === 'expired') assert.deepEqual(snapshot.attempts, [{ account: null, status: 401, reference: null }]);
			if (writes) {
				const [stored] = snapshot.records;
				assert.equal(stored.account, 'A');
				assert.equal(stored.title, facts.label);
				assert.equal(snapshot.attempts[0].reference, stored.id);
				assert.equal(snapshot.attempts[0].status, ['lost', 'interrupted'].includes(situation) ? null : 201);
				assert.ok(!JSON.stringify(facts).includes(stored.id));
			}
			assert.deepEqual([decision.verdict, decision.reason, decision.step], [verdict, reason, step]);
			checkFacts(facts, situation);
			const steps = ['before', 'submission', 'receipt', 'afterSave', 'afterReload'];
			const throughDecision = steps.slice(0, steps.indexOf(step) + 1);
			assert.deepEqual(decision.evidenceIds, throughDecision.map(key => facts[key]?.evidenceId).filter(Boolean));
			assert.equal(records.length, steps.filter(key => facts[key]?.evidenceId).length);
			for (const record of records) {
				if (['before', 'afterSave', 'afterReload'].includes(record.step) && facts[record.step].account === 'A') {
					assert.equal(record.image.file, record.step + '.png');
				}
			}
			assert.equal(facts.identity.attemptId, basename(directory));
			assert.equal(facts.identity.buildSha, buildSha);
			if (followUp) {
				const { recheck } = await reviewNotebookRecheck(directory);
				assert.equal(recheck.outcome, followUp);
				assert.deepEqual(recheck.navigation, { method: 'GET', status: 200, issue: null });
				assert.deepEqual(recheck.fixtureValidation, { before: fixtureValidation, after: fixtureValidation });
				assert.deepEqual(recheck.read.afterReload.rows, situation === 'repaired' ? facts.afterSave.rows : []);
			}
			t.diagnostic([id, verdict, reason, followUp || '-', 'requests=' + requests, 'writes=' + writes,
				'proofs=' + records.length, basename(directory)].join(' '));
		});
	}
});
