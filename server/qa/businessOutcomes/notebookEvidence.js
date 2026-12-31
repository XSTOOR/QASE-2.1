import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { reloadNotebookAfterSave, submitNotebookNote } from './notebookSubmission.js';
import { verifyBusinessOutcome } from './verdict.js';

const steps = ['before', 'submission', 'receipt', 'afterSave', 'afterReload'];
const stepNames = {
	before: 'Before saving', submission: 'Submission', receipt: 'Save receipt',
	afterSave: 'List after saving', afterReload: 'List after refresh'
};
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const escapeHtml = text => String(text).replace(/[&<>"']/g, character => ({
	'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[character]);

function aliaser(prefix) {
	const values = new Map();
	return value => {
		if (value == null) return null;
		if (!values.has(value)) values.set(value, prefix + (values.size + 1));
		return values.get(value);
	};
}

async function screenshot(page, url, approvedAccount, list, receiptReference, reference) {
	if (page.isClosed() || page.url() !== url || list?.account !== approvedAccount) return null;
	const style = [
		// Hide raw reference suffixes and allow only the alias in the screenshot.
		'#notes li, #note-receipt { font-size: 0 !important }',
		'#notes .note-title, #notes li::after, #note-receipt::after { font-size: 16px !important }'
	];
	for (const id of new Set(list.rows.map(row => row.reference))) {
		if (!/^[\w-]{1,100}$/.test(id)) throw new Error('Invalid notebook screenshot reference.');
		style.push('#notes li[data-reference="' + id + '"]::after { content: " · Reference ' + reference(id) + '" }');
	}
	if (receiptReference) style.push('#note-receipt::after { content: "Note saved. Reference ' + reference(receiptReference) + '" }');
	// Capture only the signed-in notebook. The original DOM stays intact.
	try {
		return await page.locator('main:has(#notebook-account[data-account="' + approvedAccount + '"])')
			.screenshot({ type: 'png', style: style.join('\n'), timeout: 3000 });
	} catch (error) {
		if (!page.isClosed() && error.name !== 'TimeoutError') throw error;
		return null;
	}
}

/** Collect and save a single disposable notebook attempt. The ledger contributes counts only. */
export async function saveNotebookEvidence(page, { app, outputDirectory, buildSha, writeAllowed }) {
	const { url, accounts } = app;
	const account = accounts[0];
	const identity = {
		schemaVersion: 1, caseId: 'BO-001', revision: 1, runId: randomUUID(), attemptId: randomUUID(),
		buildSha, origin: new URL(url).origin, viewKey: 'chromium-desktop'
	};
	const label = 'Notebook ' + identity.runId;
	const directory = join(outputDirectory, identity.attemptId);
	await mkdir(outputDirectory, { recursive: true });
	await mkdir(directory);
	const reference = aliaser('R');
	const document = aliaser('D');
	const facts = {
		identity, account: account.alias, label, writeAllowed: writeAllowed === true, before: null,
		submission: { state: 'not_started', createRequests: 0, status: null, reference: null, label: null, evidenceId: null },
		receipt: null, afterSave: null, afterReload: null
	};
	const records = [];
	async function record(step, observation, image = null) {
		const id = randomUUID();
		facts[step] = { ...observation, evidenceId: id };
		records.push({ id, identity, step, image });
	}
	async function recordView(step, list, receiptReference) {
		if (!list) return null;
		const bytes = await screenshot(page, url, account.alias, list, receiptReference, reference);
		const image = bytes && { file: step + '.png', sha256: digest(bytes) };
		if (image) await writeFile(join(directory, image.file), bytes, { flag: 'wx' });
		await record(step, {
			account: list.account, documentId: document(list.documentId), ready: list.ready, complete: list.complete,
			rows: list.rows.map(row => ({ reference: reference(row.reference), label: row.label }))
		}, image);
		return image;
	}

	let save;
	let stop = null;
	try {
		save = await submitNotebookNote(page, {
			url, account, label, attemptPath: join(directory, 'reservation.json'), writeAllowed,
			captureBefore: before => recordView('before', before),
			// The receipt observer proves the receipt. The archived image masks the raw ID.
			saveArtifact: async () => undefined
		});
	} catch (error) {
		if (error.verdict !== 'blocked') throw error;
		stop = { verdict: 'blocked', reason: error.reason, status: error.status };
		if (stop.status != null) await record('submission', {
			state: 'responded', createRequests: 1, status: stop.status, reference: null, label: null
		});
	}
	if (save) {
		await record('submission', {
			state: save.state, createRequests: save.createRequests, status: save.status,
			reference: reference(save.record.id), label: save.record.title
		});
		const postSaveImage = await recordView('afterSave', save.afterSave, save.receipt?.reference);
		if (save.receipt) await record('receipt', { ...save.receipt, reference: reference(save.receipt.reference) }, postSaveImage);
		if (save.savedRow) {
			const reload = await reloadNotebookAfterSave(page, { url, save });
			await recordView('afterReload', reload.afterReload);
		}
	}

	const decision = verifyBusinessOutcome(facts, records.map(({ image, ...proof }) => proof));
	const { attempts, records: stored } = app.getWriteSnapshot();
	const report = {
		version: 1, facts, records, decision, stop,
		fixtureValidation: { createRequests: attempts.length, storedRecords: stored.length }
	};
	await writeFile(join(directory, 'review.html'), renderReview(report), { flag: 'wx' });
	await writeFile(join(directory, 'evidence.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
	return directory;
}

function renderReview({ facts, records, decision, stop, fixtureValidation }) {
	const { identity } = facts;
	const figures = steps.flatMap(step => {
		const proof = records.find(record => record.step === step);
		if (!proof) return [];
		return ['<section><h2>' + escapeHtml(stepNames[step]) + '</h2><p>Evidence ' + escapeHtml(proof.id) + '</p>' +
			'<pre>' + escapeHtml(JSON.stringify(facts[step], null, 2)) + '</pre>' +
			(proof.image && step === 'receipt' ? '<p><a href="afterSave.png">Open receipt screenshot</a></p>' :
				proof.image ? '<img src="' + escapeHtml(proof.image.file) + '" alt="' + escapeHtml(stepNames[step]) + '">' : '') +
			'</section>'];
	}).join('\n');
	return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
		'<title>' + identity.caseId + ' evidence</title>' +
		'<style>body{max-width:56rem;margin:2rem auto;padding:0 1rem;font:1rem system-ui}img{max-width:100%;border:1px solid #aaa}' +
		'pre{overflow:auto;background:#f2f4f8;padding:1rem}section{margin-block:2rem}dd{overflow-wrap:anywhere}</style>' +
		'<h1>' + identity.caseId + ' · Notebook save evidence</h1>' +
		'<p><strong>' + escapeHtml(decision.verdict.toUpperCase()) + '</strong> · ' + escapeHtml(decision.reason) + ' · ' +
		escapeHtml(decision.step) + '</p>' +
		'<dl>' + Object.entries({
			Expected: decision.expected, Observed: decision.observed, Account: facts.account,
			Run: identity.runId, Attempt: identity.attemptId, Build: identity.buildSha, View: identity.viewKey,
			...(stop && { 'Execution stop': stop.reason, ...(stop.status && { 'HTTP status': stop.status }) })
		}).map(([name, value]) => '<dt>' + escapeHtml(name) + '</dt><dd>' + escapeHtml(value) + '</dd>').join('') + '</dl>' +
		figures + '<h2>Independent fixture counts</h2><p>Create requests ' + fixtureValidation.createRequests +
		' · Stored records ' + fixtureValidation.storedRecords + '</p><p><a href="evidence.json">Evidence JSON</a></p></html>\n';
}

/** Reopen an attempt using only the saved directory and the BO-001 rules. */
export async function reviewNotebookEvidence(directory) {
	const report = JSON.parse(await readFile(join(directory, 'evidence.json'), 'utf8'));
	if (report.version !== 1) throw new Error('Unknown notebook evidence version.');
	const seenSteps = new Set();
	for (const { id, step, image } of report.records) {
		if (!steps.includes(step) || seenSteps.has(step) || report.facts[step]?.evidenceId !== id) {
			throw new Error('Notebook evidence step does not match the saved observation.');
		}
		seenSteps.add(step);
		if (image) {
			const filename = (step === 'receipt' ? 'afterSave' : step) + '.png';
			if (image.file !== filename) throw new Error('Invalid notebook screenshot filename.');
			const bytes = await readFile(join(directory, filename));
			if (!bytes.subarray(0, pngHeader.length).equals(pngHeader) || digest(bytes) !== image.sha256) {
				throw new Error('Notebook screenshot does not match the saved evidence.');
			}
		}
	}
	if (steps.some(step => report.facts[step]?.evidenceId && !seenSteps.has(step))) {
		throw new Error('A saved notebook observation is missing its evidence record.');
	}
	const decision = verifyBusinessOutcome(report.facts, report.records.map(({ image, ...proof }) => proof));
	if (!isDeepStrictEqual(decision, report.decision)) throw new Error('Notebook decision does not match the saved evidence.');
	if (await readFile(join(directory, 'review.html'), 'utf8') !== renderReview(report)) {
		throw new Error('Notebook review does not match the saved evidence.');
	}
	return report;
}
