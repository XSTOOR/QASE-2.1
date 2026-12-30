import contract from './BO-001.schema.json' with { type: 'json' };

const identityShape = contract.$defs.identity;
const steps = ['before', 'submission', 'receipt', 'afterSave', 'afterReload'];
const aliases = new RegExp(contract.$defs.token.pattern);
const origins = new RegExp(identityShape.properties.origin.pattern);
const hashes = new RegExp(identityShape.properties.buildSha.pattern);

const token = value => typeof value === 'string' && aliases.test(value);
const label = value => typeof value === 'string' && value.length <= 100 && /\S/u.test(value);
const bool = value => typeof value === 'boolean';
const nullable = accepts => value => value === null || accepts(value);

function record(value, fields) {
	if (typeof value !== 'object' || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	return Object.keys(value).length === Object.keys(fields).length &&
		Object.entries(fields).every(([key, accepts]) => Object.hasOwn(value, key) && accepts(value[key]));
}

const identity = value => record(value, {
	schemaVersion: item => item === identityShape.properties.schemaVersion.const,
	caseId: item => item === identityShape.properties.caseId.const,
	revision: item => item === identityShape.properties.revision.const,
	runId: token,
	attemptId: token,
	buildSha: item => typeof item === 'string' && hashes.test(item),
	origin: item => typeof item === 'string' && origins.test(item) && Number(item.split(':').at(-1)) <= 65535,
	viewKey: token
});

const view = nullable(value => record(value, {
	account: nullable(token),
	documentId: nullable(token),
	ready: bool,
	complete: bool,
	rows: rows => Array.isArray(rows) && Array.from(rows).every(row => record(row, { reference: token, label })),
	evidenceId: nullable(token)
}));

function validateObservation(observation) {
	const valid = record(observation, {
		identity,
		account: token,
		label,
		writeAllowed: bool,
		before: view,
		submission: value => record(value, {
			state: item => contract.properties.submission.properties.state.enum.includes(item),
			createRequests: nullable(item => Number.isSafeInteger(item) && item >= 0),
			status: nullable(item => Number.isInteger(item) && item >= 100 && item <= 599),
			reference: nullable(token),
			label: nullable(label),
			evidenceId: nullable(token)
		}),
		receipt: nullable(value => record(value, {
			reference: nullable(token), fresh: bool, visible: bool, evidenceId: nullable(token)
		})),
		afterSave: view,
		afterReload: view
	});
	if (!valid) throw new TypeError('Invalid BO-001 revision 1 observation.');
}

function indexProof(observation, evidenceRecords) {
	if (!Array.isArray(evidenceRecords)) throw new TypeError('Expected BO-001 evidence records in an array.');
	const indexed = new Map();
	for (const evidence of evidenceRecords) {
		if (!record(evidence, { id: token, identity, step: step => steps.includes(step) })) {
			throw new TypeError('Invalid BO-001 evidence record.');
		}
		if (identityShape.required.some(key => evidence.identity[key] !== observation.identity[key])) {
			throw new TypeError('BO-001 evidence belongs to a different observation identity.');
		}
		if (indexed.has(evidence.id)) throw new TypeError('Duplicate BO-001 evidence ID.');
		indexed.set(evidence.id, evidence.step);
	}

	const referenced = new Set();
	for (const step of steps) {
		const id = observation[step]?.evidenceId;
		if (!id) continue;
		if (referenced.has(id) || indexed.has(id) && indexed.get(id) !== step) {
			throw new TypeError('BO-001 evidence ID assigned to the wrong step.');
		}
		referenced.add(id);
	}
	return indexed;
}

/** Evaluate one saved notebook attempt and its resolved evidence metadata. */
export function verifyBusinessOutcome(observation, evidenceRecords = []) {
	validateObservation(observation);
	const proof = indexProof(observation, evidenceRecords);
	const { account, label, before, submission, receipt, afterSave, afterReload } = observation;
	const evidenceIds = [];
	const decision = (verdict, reason, step, expected, observed) => ({
		identity: { ...observation.identity }, verdict, reason, step, expected, observed, evidenceIds: [...evidenceIds]
	});
	const incomplete = (step, expected, observed) =>
		decision('inconclusive', 'evidence_incomplete', step, expected, observed);
	const includeProof = step => {
		const id = observation[step]?.evidenceId;
		if (!id || proof.get(id) !== step) return false;
		evidenceIds.push(id);
		return true;
	};

	if (!observation.writeAllowed) {
		return decision('blocked', 'write_not_authorized', 'before', 'Explicit permission to create one note.',
			'Permission to create a note was absent.');
	}

	const checkView = (step, current, expected) => {
		const hasProof = includeProof(step);
		if (current && current.account !== account) {
			return decision('blocked', 'account_unverified', step, `The approved account "${account}".`,
				'The approved account could not be verified in this view.');
		}
		if (!hasProof) return incomplete(step, expected, 'The view or its supporting evidence was unavailable.');
		if (step === 'before' && !current.documentId) {
			return incomplete(step, expected, 'The starting document could not be identified.');
		}
		if (step === 'afterSave' && current.documentId !== before.documentId) {
			return incomplete(step, expected, 'The list was not observed in the original save document.');
		}
		if (step === 'afterReload' && (!current.documentId || current.documentId === before.documentId)) {
			return decision('inconclusive', 'reload_unverified', step, expected, 'A fresh document could not be established.');
		}
		if (!current.ready || !current.complete) {
			return decision('inconclusive', 'list_incomplete', step, expected, 'The list was not ready and complete.');
		}
	};

	const expectedBefore = `A complete starting list without the new label "${label}".`;
	const beforeIssue = checkView('before', before, expectedBefore);
	if (beforeIssue) return beforeIssue;
	if (before.rows.some(row => row.label === label)) {
		return decision('inconclusive', 'baseline_conflict', 'before', expectedBefore, 'The new label was already present.');
	}

	const expectedSubmit = `One create request returning HTTP 201, a new reference and label "${label}".`;
	const hasSubmissionProof = includeProof('submission');
	if (submission.state !== 'responded' || submission.createRequests !== 1 ||
		submission.status !== 201 || !submission.reference || submission.label !== label) {
		return decision('inconclusive', 'submission_unverified', 'submission', expectedSubmit,
			`Submission state ${submission.state}. Create requests ${submission.createRequests ?? 'unknown'}. HTTP ${submission.status ?? 'unknown'}. The response did not establish the intended create.`);
	}
	if (!hasSubmissionProof) return incomplete('submission', expectedSubmit, 'Submission evidence was unavailable.');
	const reference = submission.reference;
	if (before.rows.some(row => row.reference === reference)) {
		return decision('inconclusive', 'baseline_conflict', 'submission', expectedSubmit, `Reference "${reference}" was already present.`);
	}

	const expectedReceipt = `A new visible receipt matching reference "${reference}".`;
	const hasReceiptProof = includeProof('receipt');
	if (!receipt?.fresh || !receipt.visible || receipt.reference !== reference) {
		return decision('inconclusive', 'receipt_unverified', 'receipt', expectedReceipt,
			'A new visible receipt for that reference was not established.');
	}
	if (!hasReceiptProof) return incomplete('receipt', expectedReceipt, 'Receipt evidence was unavailable.');

	for (const [step, current, when, missingReason] of [
		['afterSave', afterSave, 'after saving', 'missing_after_save'],
		['afterReload', afterReload, 'after refresh', 'missing_after_refresh']
	]) {
		const expected = `One visible row for "${reference}" with label "${label}" in account "${account}" ${when}.`;
		const viewIssue = checkView(step, current, expected);
		if (viewIssue) return viewIssue;
		const rows = current.rows.filter(row => row.reference === reference);
		if (rows.length !== 1) {
			const reason = rows.length === 0 ? missingReason : 'duplicate_row';
			return decision('failed', reason, step, expected, `${rows.length} visible rows matched reference "${reference}" ${when}.`);
		}
		if (rows[0].label !== label) {
			return decision('failed', 'label_mismatch', step, expected,
				`The row for "${reference}" displayed label "${rows[0].label}" ${when}.`);
		}
	}

	return decision('passed', 'persisted_once', 'afterReload',
		`One visible row for "${reference}" with label "${label}" in account "${account}" after save and refresh.`,
		'Both complete views contained the same record exactly once.');
}
