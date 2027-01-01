import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { reloadNotebookAfterSave, submitNotebookNote } from './notebookSubmission.js';
import { verifyBusinessOutcome, verifyReloadRecheck } from './verdict.js';
import { resolveNotebookTarget } from './notebookTargets.js';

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

// Keep observations for diagnosis even if capture timed out. Only the
// submission and access refusals can be substantiated without a screenshot.
function missingScreenshot({ step, image }, facts) {
	const view = facts[step === 'receipt' ? 'afterSave' : step];
	return !image && step !== 'submission' && (!view || view.account === facts.account);
}

function proofRecords(records, facts) {
	return records.filter(record => !missingScreenshot(record, facts)).map(({ image, ...proof }) => proof);
}

const counts = snapshot => ({ createRequests: snapshot.attempts.length, storedRecords: snapshot.records.length });

// Independent harness check, never an input to the business verdict.
function checkWriteCounts({ facts, fixtureValidation }) {
	const { createRequests, storedRecords } = fixtureValidation;
	const limit = facts.writeAllowed && facts.submission.state !== 'not_started' ? 1 : 0;
	if (![createRequests, storedRecords].every(n => Number.isSafeInteger(n) && n >= 0) ||
		createRequests > limit || storedRecords > createRequests ||
		(facts.submission.status === 201 && storedRecords !== 1) ||
		([401, 403].includes(facts.submission.status) && storedRecords !== 0)) {
		throw new Error('Independent notebook counts violate the single-write rule.');
	}
}

function describeIssue(reason) {
	if (reason === 'repeat_write_blocked') return 'The browser blocked a repeat save (repeat_write_blocked).';
	if (reason === 'reload_write_blocked') return 'The browser blocked a write during the read-only refresh (reload_write_blocked).';
	return reason;
}

async function screenshot(page, url, approvedAccount, list, receiptReference, reference) {
	if (page.isClosed() || page.url() !== url || list?.account !== approvedAccount) return null;
	const { profile } = resolveNotebookTarget(url);
	const { list: region, rowTitle, receipt, account } = profile;
	const saveMessage = profile.recordType === 'task' ? 'Task saved.' : 'Note saved.';
	const style = [
		// Hide raw reference suffixes and allow only the alias in the screenshot.
		region + ' li { font-size: 0 !important }',
		[region + ' ' + rowTitle, region + ' li::after', receipt + '::after'].join(', ') + ' { font-size: 16px !important }'
	];
	for (const id of new Set(list.rows.map(row => row.reference))) {
		if (!/^[\w-]{1,100}$/.test(id)) throw new Error('Invalid notebook screenshot reference.');
		style.push(region + ' li[data-reference="' + id + '"]::after { content: " · Reference ' + reference(id) + '" }');
	}
	const banner = await page.locator(receipt).textContent({ timeout: 1000 }).catch(() => null);
	if (banner !== saveMessage) style.push(receipt + ' { font-size: 0 !important }');
	if (receiptReference) style.push(receipt + '::after { content: "' + saveMessage + ' Reference ' + reference(receiptReference) + '" }');
	// Capture only the signed-in notebook. The original DOM stays intact.
	try {
		return await page.locator('main:has(' + account + '[data-account="' + approvedAccount + '"])')
			.screenshot({ type: 'png', style: style.join('\n'), timeout: 3000 });
	} catch (error) {
		if (!page.isClosed() && error.name !== 'TimeoutError') throw error;
		return null;
	}
}

async function captureView(page, { url, account, step, list, receiptReference, reference, document, identity, directory }) {
	const bytes = await screenshot(page, url, account, list, receiptReference, reference);
	const image = bytes && { file: step + '.png', sha256: digest(bytes) };
	if (image) await writeFile(join(directory, image.file), bytes, { flag: 'wx' });
	const id = randomUUID();
	return {
		record: { id, identity, step, image },
		view: {
			account: list.account, documentId: document(list.documentId), ready: list.ready, complete: list.complete,
			rows: list.rows.map(row => ({ reference: reference(row.reference), label: row.label })),
			evidenceId: id
		}
	};
}

/** Collect and save a single disposable notebook attempt. The ledger contributes counts only. */
export async function saveNotebookEvidence(page, { app, outputDirectory, buildSha, writeAllowed, recheckMissing = false }) {
	const { url, accounts } = app;
	const account = accounts[0];
	const identity = {
		schemaVersion: 1, caseId: 'BO-001', revision: 1, runId: randomUUID(), attemptId: randomUUID(),
		buildSha, origin: new URL(url).origin, viewKey: 'chromium-desktop'
	};
	const directory = join(outputDirectory, identity.attemptId);
	await mkdir(outputDirectory, { recursive: true });
	await mkdir(directory);
	const { report, save, reference, document } = await captureNotebookEvidence(page, {
		url, account, identity, directory, writeAllowed
	});
	const snapshot = app.getWriteSnapshot();
	report.fixtureValidation = counts(snapshot);
	checkWriteCounts(report);
	await writeFile(join(directory, 'review.html'), renderReview(report), { flag: 'wx' });
	await writeFile(join(directory, 'evidence.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
	if (recheckMissing && report.decision.verdict === 'failed' && report.decision.reason === 'missing_after_refresh') {
		await saveMissingRowRecheck(page, { app, save, report, snapshot, directory, reference, document });
	}
	return directory;
}

/** Capture redacted browser observations in an already reserved directory. */
export async function captureNotebookEvidence(page, { url, account, identity, directory, writeAllowed, authorizeWrite }) {
	const { profile } = resolveNotebookTarget(url);
	const label = (profile.recordType === 'task' ? 'Task ' : 'Notebook ') + identity.runId;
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
		const capture = await captureView(page, {
			url, account: account.alias, step, list, receiptReference, reference, document, identity, directory
		});
		facts[step] = capture.view;
		records.push(capture.record);
		return capture.record.image;
	}

	let save;
	let stop = null;
	let navigation = null;
	try {
		save = await submitNotebookNote(page, {
			url, account, label, attemptPath: join(directory, 'reservation.json'), writeAllowed, authorizeWrite,
			captureBefore: before => recordView('before', before),
			// The receipt observer proves the receipt. The archived image masks the raw ID.
			saveArtifact: async () => undefined
		});
	} catch (error) {
		if (!['blocked', 'inconclusive'].includes(error.verdict)) throw error;
		if (error.reason) stop = { verdict: error.verdict, reason: error.reason, status: error.status };
		if (error.reason === 'write_not_authorized') facts.writeAllowed = false;
		if (error.blockedView) {
			// Only the last pre-dispatch view belongs in the archive.
			if (facts.before) {
				const previous = records.pop();
				if (previous.image) await unlink(join(directory, previous.image.file));
			}
			await recordView('before', error.blockedView);
		}
		if (error.status != null || error.createRequests != null) await record('submission', {
			state: error.status == null ? 'unknown' : 'responded', createRequests: error.createRequests ?? 1,
			status: error.status ?? null, reference: null, label: null
		});
	}
	if (save) {
		await record('submission', {
			state: save.state, createRequests: save.createRequests, status: save.status,
			reference: reference(save.record.id), label: save.record.title
		});
		const postSaveImage = await recordView('afterSave', save.afterSave, save.receipt?.reference);
		if (save.receipt) await record('receipt', { ...save.receipt, reference: reference(save.receipt.reference) }, postSaveImage);
		if (save.savedRow && save.createRequests === 1) {
			const reload = await reloadNotebookAfterSave(page, { url, save });
			navigation = reload.navigation;
			await recordView('afterReload', reload.afterReload);
		}
		// Sample the still-active guard after the last browser observation.
		facts.submission.createRequests = save.createRequests;
		if (save.createRequests > 1) {
			stop = { verdict: 'inconclusive', reason: 'repeat_write_blocked' };
		}
	}

	const decision = verifyBusinessOutcome(facts, proofRecords(records, facts));
	return { report: { version: 1, facts, records, decision, stop, navigation }, save, reference, document };
}

async function saveMissingRowRecheck(page, { app, save, report, snapshot, directory, reference, document }) {
	// Reserve this original attempt's single follow-up before refreshing.
	const followUp = join(directory, 'recheck');
	await mkdir(followUp);
	const identity = { ...report.facts.identity, attemptId: randomUUID() };
	const { navigation, afterReload } = await reloadNotebookAfterSave(page, { url: app.url, save });
	const capture = afterReload && await captureView(page, {
		url: app.url, account: report.facts.account, step: 'afterReload', list: afterReload,
		reference, document, identity, directory: followUp
	});
	const read = { identity, afterReload: capture?.view ?? null };
	const records = capture ? [capture.record] : [];
	if (save.createRequests > report.facts.submission.createRequests) navigation.issue = 'reload_write_blocked';
	const afterSnapshot = app.getWriteSnapshot();
	const fixtureValidation = { before: counts(snapshot), after: counts(afterSnapshot) };
	const recheck = {
		version: 1, originalAttemptId: report.facts.identity.attemptId, read, records, navigation,
		outcome: recheckOutcome(report, read, records, navigation), fixtureValidation
	};
	await writeFile(join(followUp, 'review.html'), renderRecheck(report, recheck), { flag: 'wx' });
	await writeFile(join(followUp, 'evidence.json'), JSON.stringify(recheck, null, 2) + '\n', { flag: 'wx' });
	if (!isDeepStrictEqual(snapshot, afterSnapshot)) throw new Error('The read-only recheck changed the fixture write log.');
}

function recheckOutcome(original, read, records, navigation) {
	const outcome = verifyReloadRecheck(original.facts, proofRecords(original.records, original.facts), read,
		proofRecords(records, { ...read, account: original.facts.account }));
	if (navigation.method !== 'GET' || navigation.status !== 200 || navigation.issue) return 'inconclusive';
	return outcome;
}

function renderRecheck(original, recheck) {
	const { read, outcome, originalAttemptId, fixtureValidation, navigation, records } = recheck;
	return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
		'<title>BO-001 missing-row recheck</title><style>body{max-width:56rem;margin:2rem auto;padding:0 1rem;' +
		'font:1rem system-ui}img{max-width:100%;border:1px solid #aaa}pre{overflow:auto;background:#f2f4f8;padding:1rem}</style>' +
		'<h1>BO-001 · Missing-row recheck</h1><p><strong>' + escapeHtml(outcome.replace('_', ' ').toUpperCase()) + '</strong></p>' +
		'<p><a href="../review.html">Original result</a> · ' + escapeHtml(original.decision.verdict.toUpperCase()) +
		' · ' + escapeHtml(original.decision.reason) + '</p>' +
		'<p>Original attempt ' + escapeHtml(originalAttemptId) + '<br>Recheck attempt ' + escapeHtml(read.identity.attemptId) +
		'<br>Run ' + escapeHtml(read.identity.runId) + '</p>' +
		'<h2>Read-only refresh</h2><p>' + escapeHtml(navigation.method ?? 'No method') + ' · HTTP ' +
		escapeHtml(navigation.status ?? 'unknown') + (navigation.issue ? ' · ' + escapeHtml(describeIssue(navigation.issue)) : '') + '</p>' +
		'<pre>' + escapeHtml(JSON.stringify(read.afterReload, null, 2)) + '</pre>' +
		(records[0]?.image ? '<img src="afterReload.png" alt="Notebook list after the independent refresh">' :
			read.afterReload?.account === original.facts.account ? '<p>Recheck screenshot unavailable.</p>' : '') +
		'<h2>Independent fixture counts</h2><p>Create requests ' + fixtureValidation.before.createRequests + ' → ' +
		fixtureValidation.after.createRequests + ' · Stored records ' + fixtureValidation.before.storedRecords + ' → ' +
		fixtureValidation.after.storedRecords + '</p><p><a href="evidence.json">Recheck evidence JSON</a></p></html>\n';
}

function renderReview({ facts, records, decision, stop, navigation, fixtureValidation }) {
	const { identity } = facts;
	const figures = steps.flatMap(step => {
		const proof = records.find(record => record.step === step);
		if (!proof) return [];
		return ['<section><h2>' + escapeHtml(stepNames[step]) + '</h2><p>Evidence ' + escapeHtml(proof.id) + '</p>' +
			'<pre>' + escapeHtml(JSON.stringify(facts[step], null, 2)) + '</pre>' +
			(proof.image && step === 'receipt' ? '<p><a href="afterSave.png">Open receipt screenshot</a></p>' :
				proof.image ? '<img src="' + escapeHtml(proof.image.file) + '" alt="' + escapeHtml(stepNames[step]) + '">' :
					missingScreenshot(proof, facts) ? '<p>Required screenshot unavailable.</p>' : '') +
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
			...(navigation?.issue && { 'Refresh issue': describeIssue(navigation.issue) }),
			...(stop && { 'Execution stop': describeIssue(stop.reason), ...(stop.status && { 'HTTP status': stop.status }) })
		}).map(([name, value]) => '<dt>' + escapeHtml(name) + '</dt><dd>' + escapeHtml(value) + '</dd>').join('') + '</dl>' +
		figures + '<h2>Independent fixture counts</h2><p>Create requests ' + fixtureValidation.createRequests +
		' · Stored records ' + fixtureValidation.storedRecords + '</p><p><a href="evidence.json">Evidence JSON</a></p></html>\n';
}

async function checkArchivedRecords(directory, facts, records) {
	const seenSteps = new Set();
	for (const { id, step, image } of records) {
		if (!steps.includes(step) || seenSteps.has(step) || facts[step]?.evidenceId !== id) {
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
	if (steps.some(step => facts[step]?.evidenceId && !seenSteps.has(step))) {
		throw new Error('A saved notebook observation is missing its evidence record.');
	}
}

/** Reopen an attempt using only the saved directory and the BO-001 rules. */
export async function reviewNotebookEvidence(directory) {
	const report = JSON.parse(await readFile(join(directory, 'evidence.json'), 'utf8'));
	if (report.version !== 1) throw new Error('Unknown notebook evidence version.');
	await checkArchivedRecords(directory, report.facts, report.records);
	const decision = verifyBusinessOutcome(report.facts, proofRecords(report.records, report.facts));
	if (!isDeepStrictEqual(decision, report.decision)) throw new Error('Notebook decision does not match the saved evidence.');
	checkWriteCounts(report);
	if (await readFile(join(directory, 'review.html'), 'utf8') !== renderReview(report)) {
		throw new Error('Notebook review does not match the saved evidence.');
	}
	return report;
}

/** Check both results from disk after the notebook has stopped. */
export async function reviewNotebookRecheck(directory) {
	const original = await reviewNotebookEvidence(directory);
	const followUp = join(directory, 'recheck');
	const recheck = JSON.parse(await readFile(join(followUp, 'evidence.json'), 'utf8'));
	const { version, originalAttemptId, read, records, navigation, outcome, fixtureValidation } = recheck;
	const { attemptId, ...context } = original.facts.identity;
	const { attemptId: recheckId, ...recheckContext } = read.identity;
	if (version !== 1 || original.decision.reason !== 'missing_after_refresh' || originalAttemptId !== attemptId ||
		!recheckId || recheckId === attemptId || !isDeepStrictEqual(recheckContext, context)) {
		throw new Error('The recheck does not belong to the original missing-row attempt.');
	}
	await checkArchivedRecords(followUp, read, records);
	if (recheckOutcome(original, read, records, navigation) !== outcome ||
		await readFile(join(followUp, 'review.html'), 'utf8') !== renderRecheck(original, recheck)) {
		throw new Error('The recheck result does not match the saved evidence.');
	}
	if (!isDeepStrictEqual(fixtureValidation.before, original.fixtureValidation) ||
		!isDeepStrictEqual(fixtureValidation.after, fixtureValidation.before)) {
		throw new Error('The saved fixture counts changed during the recheck.');
	}
	return { original, recheck };
}
