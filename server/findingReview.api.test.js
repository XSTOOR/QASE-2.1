import './testWorkingDirectory.js';
/**
 * Phase 11 C (#21822): finding review workflow — full review lifecycle over
 * HTTP with the REAL application composition (local services in an isolated
 * state dir), mirroring matrixApi.test.js. Verifies: detail read, confirm →
 * real BUG-XXXX with structured reproduction (executed steps only, AI-inferred
 * labeled), severity info→low, reject with reason, edit preserving detector
 * evidence, assign, link to existing bug (no new bug), markDuplicate, review
 * queue, permission matrix, no-review→no-bug guard, idempotent re-confirm,
 * atomic failure (bug create 422 leaves no success history), ownership 404.
 *
 * The service factory derives the tenant from QASE_BOOTSTRAP_* env (not from
 * options.tenantContext), so the fixture sets the env overrides FIRST —
 * every actor (request identity, run owner, bug tenant) then agrees.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

const TENANT = Object.freeze({
	organizationId: '11111111-1111-4111-8111-111111111111',
	projectId: '22222222-2222-4222-8222-222222222222',
	actorUserId: '33333333-3333-4333-8333-333333333333',
	actorEmail: 'owner@drytis.example',
	actorName: 'Review Test'
});
process.env.QASE_BOOTSTRAP_ORGANIZATION_ID = TENANT.organizationId;
process.env.QASE_BOOTSTRAP_PROJECT_ID = TENANT.projectId;
process.env.QASE_BOOTSTRAP_USER_ID = TENANT.actorUserId;
process.env.QASE_BOOTSTRAP_USER_EMAIL = TENANT.actorEmail;
process.env.QASE_BOOTSTRAP_USER_NAME = TENANT.actorName;

const { createApplication } = await import('./app.js');
const { createInstanceAccess } = await import('./instanceAccess.js');
const { createConfiguredApplicationServices } = await import('./serviceFactory.js');
const { createLocalMatrixBackend } = await import('./matrixService.js');
const { createLocalTestCaseBackend } = await import('./testCaseService.js');
const { createLocalBugBackend } = await import('./bugService.js');
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

/** createInstanceAccess with a configurable role for the permission matrix. */
function roleAccess(role) {
	const access = createInstanceAccess({ tenantContext: { ...TENANT } });
	// Wrap mount to override the owner identity with the test role.
	const owner = Object.freeze({
		organizationId: TENANT.organizationId,
		projectId: TENANT.projectId,
		userId: TENANT.actorUserId,
		id: TENANT.actorUserId,
		actorUserId: TENANT.actorUserId,
		email: TENANT.actorEmail,
		displayName: TENANT.actorName,
		role
	});
	return { mount(app) { app.use('/api', (request, response, next) => { request.auth = owner; next(); }); } };
}

async function startApp({ role = 'owner', bugDetection = false } = {}) {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-review-api-'));
	const priorBugDetection = process.env.QASE_BUG_DETECTION;
	if (bugDetection) process.env.QASE_BUG_DETECTION = 'true';
	let composed;
	try {
		composed = await createConfiguredApplicationServices({
			createLocalMatrixBackend: () => createLocalMatrixBackend({ stateDir }),
			createLocalTestCaseBackend: () => createLocalTestCaseBackend({ stateDir }),
			createLocalBugBackend: () => createLocalBugBackend({ stateDir }),
			tenantContext: TENANT
		});
	} finally {
		if (bugDetection) {
			if (priorBugDetection === undefined) delete process.env.QASE_BUG_DETECTION;
			else process.env.QASE_BUG_DETECTION = priorBugDetection;
		}
	}
	const services = composed.services;
	const application = createApplication({
		services,
		access: role === 'owner' ? createInstanceAccess({ tenantContext: TENANT }) : roleAccess(role),
		authRequired: false,
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise((resolve) => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;

	async function json(pathName, options = {}) {
		const headers = { ...(options.headers ?? {}) };
		let body = options.body;
		if (options.json !== undefined) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(options.json);
		}
		const response = await fetch(`${origin}${pathName}`, { ...options, body, headers });
		if (options.raw) {
			return { status: response.status, text: await response.text() };
		}
		let parsed = null;
		try { parsed = await response.json(); } catch { parsed = null; }
		return { status: response.status, body: parsed };
	}
	async function close() {
		await application.whenIdle();
		await new Promise((resolve) => server.close(resolve));
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
	return { json, close, services, origin };
}

/** Seed one QA run with a realistic engine finding. */
async function seedFinding(services, overrides = {}) {
	const session = await services.runs.create('Checkout audit');
	session.mode = 'qa';
	session.ownerUserId = TENANT.actorUserId;
	const finding = {
		id: randomUUID(), ts: Date.now(), severity: 'high', category: 'functional',
		title: '"Save" does nothing when clicked', url: 'https://app.test/settings',
		expected: 'Clicking Save persists the form.', actual: 'No request is sent; no feedback shown.',
		steps: ['Open https://app.test/settings', 'Fill the profile form', 'Click "Save"'],
		status: 'open', statusTs: Date.now(), statusNote: '', evidence: 'Verified by JEV (p=0.9)',
		detector: 'motion.dead_control', source: 'detector', fingerprint: 'fp-review-1',
		viewports: ['desktop'], artifactId: 'art-1',
		evidenceRefs: [{ type: 'interaction', id: 'i1-t0', ref: 'click .save', ts: 1 }],
		element: { tag: 'button', id: 'save-btn', selector: '.save', accessibleName: 'Save' },
		correlation: { clusterId: 'cluster-1', rootCause: { type: 'interaction_dead', confidence: 0.8, hint: 'No network or DOM change after click' } },
		detection: { confidenceClass: 'verified_defect' },
		...overrides
	};
	session.findings = [finding];
	return { session, finding };
}

test('full review lifecycle: detail, confirm → real bug, reject, edit, assign, link, markDuplicate, queue', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { services } = app;
	const { session, finding } = await seedFinding(services);

	// 1. Detail endpoint (viewer-readable): full diagnostic detail.
	const detail = await app.json(`/api/sessions/${session.id}/findings/${finding.id}`);
	assert.equal(detail.status, 200);
	assert.equal(detail.body.finding.title, '"Save" does nothing when clicked');
	assert.equal(detail.body.finding.element.tag, 'button');
	assert.equal(detail.body.finding.evidenceRefs.length, 1);
	assert.equal(detail.body.finding.correlation.rootCause.type, 'interaction_dead');
	assert.equal(detail.body.finding.review, undefined, 'no review record yet');

	// 2. Review queue lists the unreviewed finding with its identity.
	const queue = await app.json('/api/findings/review-queue');
	assert.equal(queue.status, 200);
	assert.ok(queue.body.queue.some(row => row.id === finding.id));
	const queued = queue.body.queue.find(row => row.id === finding.id);
	assert.equal(queued.confidenceClass, 'verified_defect');

	// 3. Confirm → real BUG-XXXX, structured reproduction, status open.
	const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm', reason: 'Reproduced manually.' }
	});
	assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
	assert.ok(/^BUG-\d+$/.test(confirm.body.bugNumber), 'real bug number');
	assert.equal(confirm.body.review.state, 'confirmed');
	const bug = await app.json(`/api/bugs/${confirm.body.bugNumber}`);
	assert.equal(bug.status, 200);
	assert.equal(bug.body.status, 'open', 'bugs are always created open');
	assert.equal(bug.body.severity, 'high');
	assert.ok(bug.body.description.includes(`Steps to reproduce (executed by QASE)`));
	assert.ok(bug.body.description.includes('1. Open https://app.test/settings'));
	assert.ok(bug.body.description.includes('No request is sent'));
	assert.ok(bug.body.description.includes('interaction_dead'));
	assert.ok(bug.body.description.includes('art-1'));
	assert.equal(bug.body.fingerprint, 'fp-review-1', 'bug carries the finding fingerprint');
	assert.equal(bug.body.linkedRunId, session.id);
	// The queue no longer lists the confirmed finding.
	const queueAfter = await app.json('/api/findings/review-queue');
	assert.ok(!queueAfter.body.queue.some(row => row.id === finding.id), 'confirmed finding leaves the queue');
	// Aggregate surfaces carry the review state and bug reference (WARN 3 fix).
	const findingsRows = await app.json('/api/findings');
	const row = findingsRows.body.findings.find(candidate => candidate.id === finding.id);
	assert.equal(row.linkedBugNumber, confirm.body.bugNumber, 'aggregate row shows linkedBugNumber');
	assert.equal(row.review.state, 'confirmed', 'aggregate row shows review state');

	// 4. Idempotent re-confirm: same bugNumber, no second bug.
	const reconfirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm' }
	});
	assert.equal(reconfirm.status, 200);
	assert.equal(reconfirm.body.bugNumber, confirm.body.bugNumber);
	assert.equal(reconfirm.body.idempotent, true);
	const bugsList = await app.json('/api/bugs');
	assert.equal(bugsList.body.total, 1, 'no duplicate bug row');

	// 5. from-finding wrapper: requires + returns the confirmed bug.
	const fromFinding = await app.json('/api/bugs/from-finding', {
		method: 'POST', json: { runId: session.id, findingId: finding.id }
	});
	assert.equal(fromFinding.status, 200);
	assert.equal(fromFinding.body.bugNumber, confirm.body.bugNumber);

	// 6. Edit appends history WITHOUT overwriting detector evidence.
	const edit = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'edit', title: '"Save" button is dead', severity: 'critical' }
	});
	assert.equal(edit.status, 200);
	assert.equal(edit.body.review.edits.title, '"Save" button is dead');
	assert.equal(edit.body.review.edits.severity, 'critical');
	const storedAfterEdit = (await services.runs.get(session.id)).findings[0];
	assert.equal(storedAfterEdit.expected, 'Clicking Save persists the form.', 'detector expected untouched');
	assert.equal(storedAfterEdit.actual, 'No request is sent; no feedback shown.', 'detector actual untouched');
	assert.equal(storedAfterEdit.title, '"Save" does nothing when clicked', 'detector title untouched');
	assert.ok(edit.body.review.history.length >= 3, 'history is append-only');

	// 7. Assign records the assignee on the review record.
	const assign = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'assign', assigneeUserId: 'user-42' }
	});
	assert.equal(assign.status, 200);
	assert.equal(assign.body.review.assigneeUserId, 'user-42');
	const bugAfterAssign = await app.json(`/api/bugs/${confirm.body.bugNumber}`);
	assert.equal(bugAfterAssign.body.assigneeUserId, undefined, 'bug record itself has no assignment field');

	// 8. Link a second finding to the existing bug: no new bug row.
	const { session: s2, finding: f2 } = await seedFinding(services, {
		id: randomUUID(), title: 'Same dead Save control', fingerprint: 'fp-review-1', severity: 'medium',
		detection: { confidenceClass: 'verified_defect' }, dedupe: { status: 'confirmed_duplicate', originalId: finding.id, matches: [{ id: finding.id, kind: 'finding', title: '"Save" does nothing when clicked', matchScore: 1, matchedOn: ['fingerprint'] }] }
	});
	const link = await app.json(`/api/sessions/${s2.id}/findings/${f2.id}/review`, {
		method: 'POST', json: { action: 'link', bugNumber: confirm.body.bugNumber }
	});
	assert.equal(link.status, 200, JSON.stringify(link.body));
	assert.equal(link.body.review.linkedBugNumber, confirm.body.bugNumber);
	const bugsAfterLink = await app.json('/api/bugs');
	assert.equal(bugsAfterLink.body.total, 1, 'link creates no new bug row');
	// The finding's own row now shows its bug reference and carries an
	// occurrence from the review link (the hook contract is honored).
	const storedF2 = (await services.runs.get(s2.id)).findings.find(item => item.id === f2.id);
	assert.equal(storedF2.linkedBugNumber, confirm.body.bugNumber, 'finding.linkedBugNumber set');
	assert.ok((storedF2.occurrences ?? []).some(occurrence => occurrence.matchedOn?.includes('review_link')), 'review link appends an occurrence');
	assert.ok(Array.isArray(storedF2.occurrences) && storedF2.occurrences.length > 0);

	// 9. markDuplicate never deletes anything.
	const { session: s3, finding: f3 } = await seedFinding(services, { id: randomUUID(), title: 'Dead save again', fingerprint: 'fp-review-2' });
	const mark = await app.json(`/api/sessions/${s3.id}/findings/${f3.id}/review`, {
		method: 'POST', json: { action: 'markDuplicate', status: 'potential_duplicate', originalId: finding.id }
	});
	assert.equal(mark.status, 200);
	assert.equal(mark.body.review.duplicateOf, finding.id);
	const storedF3 = (await services.runs.get(s3.id)).findings.find(item => item.id === f3.id);
	assert.equal(storedF3.dedupe.status, 'potential_duplicate', 'reviewer override surfaces on the finding dedupe view');
	assert.equal(storedF3.dedupe.reviewOverride, true);
	assert.equal(storedF3.dedupe.originalId, finding.id);
	assert.ok((await services.runs.get(s3.id)).findings.length === 1, 'no deletion');
});

test('reject requires a reason and records it', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { session, finding } = await seedFinding(app.services);
	const noReason = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'reject' }
	});
	assert.equal(noReason.status, 400);
	// Validation failure BEFORE any state change: no fabricated review record
	// (withReviewSlot rolls back the eagerly created slot).
	assert.equal((await app.services.runs.get(session.id)).findingReviews?.[finding.id], undefined);
	const reject = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'reject', reason: 'Works on staging — environment issue.' }
	});
	assert.equal(reject.status, 200);
	assert.equal(reject.body.review.state, 'rejected');
	assert.ok(reject.body.review.history.at(-1).reason.includes('environment issue'));
});

test('permission matrix: viewer and pilot get 403 on review actions, read detail/queue fine', async t => {
	for (const role of ['viewer', 'pilot']) {
		const app = await startApp({ role });
		t.after(() => app.close());
		const { session, finding } = await seedFinding(app.services);
		const detail = await app.json(`/api/sessions/${session.id}/findings/${finding.id}`);
		assert.equal(detail.status, 200, `${role} can read detail`);
		const queue = await app.json('/api/findings/review-queue');
		assert.equal(queue.status, 200, `${role} can read queue`);
		const action = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
			method: 'POST', json: { action: 'confirm' }
		});
		assert.equal(action.status, 403, `${role} cannot confirm`);
		assert.equal(action.body.error, 'Finding review actions are limited to developers and above.');
		const fromFinding = await app.json('/api/bugs/from-finding', {
			method: 'POST', json: { runId: session.id, findingId: finding.id }
		});
		assert.equal(fromFinding.status, 403, `${role} cannot bypass via from-finding`);
	}
	// developer/owner can act.
	for (const role of ['developer', 'admin', 'owner']) {
		const app = await startApp({ role });
		t.after(() => app.close());
		const { session, finding } = await seedFinding(app.services);
		const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
			method: 'POST', json: { action: 'confirm' }
		});
		assert.equal(confirm.status, 200, `${role} can confirm`);
	}
});

test('no review record → no bug (403 with clear code), atomic failure on invalid bug input', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { session, finding } = await seedFinding(app.services);
	// from-finding without confirmation → 403 QASE_REVIEW_REQUIRED.
	const guard = await app.json('/api/bugs/from-finding', {
		method: 'POST', json: { runId: session.id, findingId: finding.id }
	});
	assert.equal(guard.status, 403);
	assert.equal(guard.body.code, 'QASE_REVIEW_REQUIRED');
	// The generic POST /api/bugs route is the manual surface and stays open —
	// but the finding never gains a linkedBugNumber.
	assert.equal((await app.services.runs.get(session.id)).findingReviews, undefined);

	// Atomic failure: a confirm whose bug creation 422s leaves NO success
	// history entry and no confirmed state.
	const { session: s2, finding: f2 } = await seedFinding(app.services, {
		id: randomUUID(), title: '', fingerprint: 'fp-empty-title'
	});
	// Empty title makes bugs.create throw QASE_BUG_INVALID (422) — the review
	// action must fail without recording a phantom confirm.
	const failed = await app.json(`/api/sessions/${s2.id}/findings/${f2.id}/review`, {
		method: 'POST', json: { action: 'confirm', title: '' }
	});
	assert.equal(failed.status, 422, JSON.stringify(failed.body));
	assert.equal(failed.body.code, 'QASE_BUG_INVALID');
	const review = (await app.services.runs.get(s2.id)).findingReviews?.[f2.id];
	assert.equal(review, undefined, 'no review record — the action failed atomically');
	// Retry with a valid title succeeds.
	const retry = await app.json(`/api/sessions/${s2.id}/findings/${f2.id}/review`, {
		method: 'POST', json: { action: 'confirm', title: 'Valid title' }
	});
	assert.equal(retry.status, 200);
	assert.ok(/^BUG-\d+$/.test(retry.body.bugNumber));
});

test('ownership scoping: another user\'s session review → 404', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { session, finding } = await seedFinding(app.services);
	// Another owner's run: never visible via the review routes.
	const foreign = await app.services.runs.create('Foreign run');
	foreign.mode = 'qa';
	foreign.ownerUserId = randomUUID();
	const foreignFinding = { id: randomUUID(), ts: 1, severity: 'low', title: 'x', url: 'https://x.test/', status: 'open' };
	foreign.findings = [foreignFinding];
	// The aggregate is owner-scoped, and detail goes through requireSession —
	// the foreign run id is simply unknown to this actor's routes in the same
	// way the findings PATCH treats foreign sessions.
	const detail = await app.json(`/api/sessions/${foreign.id}/findings/${foreignFinding.id}`);
	assert.ok([404].includes(detail.status), `foreign detail → 404, got ${detail.status}`);
});

test('severity info maps to low with a note; AI-inferred expectations are labeled', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { session, finding } = await seedFinding(app.services, { severity: 'info' });
	// Give the run an AI-generated test case link.
	const testCase = await app.services.testCases.create({ title: 'Save flow', steps: ['click save'], expected: 'saves' });
	// Simulate the autogen provenance (public API creates manual only).
	const stored = await app.services.testCases.get(testCase.caseNumber);
	stored.source = 'auto';
	app.services.testCases.get = async () => stored;
	session.linkedTestCaseId = testCase.caseNumber;
	const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm' }
	});
	assert.equal(confirm.status, 200);
	const bug = await app.json(`/api/bugs/${confirm.body.bugNumber}`);
	assert.equal(bug.body.severity, 'low', 'info → low');
	assert.ok(bug.body.description.includes(`Test case: ${testCase.caseNumber}`));
	assert.ok(bug.body.description.includes('AI-inferred'), 'AI provenance labeled');
	assert.ok(confirm.body.review.history.at(-1).note.includes('no info severity'));
});

test('existing PATCH /api/bugs/:bugNumber keeps working after a confirm (lifecycle untouched)', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { session, finding } = await seedFinding(app.services);
	const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm' }
	});
	const bugNumber = confirm.body.bugNumber;
	// Existing lifecycle transitions still work byte-for-byte.
	const patch = await app.json(`/api/bugs/${bugNumber}`, {
		method: 'PATCH', json: { status: 'in_progress' }
	});
	assert.equal(patch.status, 200);
	assert.equal(patch.body.status, 'in_progress');
	assert.equal(patch.body.fingerprint, 'fp-review-1', 'Phase 11 B dedupe key survives status patches');
	const resolve = await app.json(`/api/bugs/${bugNumber}`, {
		method: 'PATCH', json: { status: 'resolved' }
	});
	assert.equal(resolve.status, 200);
	assert.equal(resolve.body.status, 'resolved');
	// The finding is untouched by the bug's lifecycle.
	const detail = await app.json(`/api/sessions/${session.id}/findings/${finding.id}`);
	assert.equal(detail.body.finding.status, 'open', 'finding status is its own lifecycle');
});

test('review commit is durable (checkpoint) and re-review after terminal appends history', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { session, finding } = await seedFinding(app.services);
	const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm' }
	});
	assert.equal(confirm.status, 200);
	// Rejected after confirmed: allowed, appends history, nothing deleted.
	const reReview = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'reject', reason: 'False positive on re-test.' }
	});
	assert.equal(reReview.status, 200);
	assert.equal(reReview.body.review.state, 'rejected');
	assert.equal(reReview.body.review.history.length, 2);
	assert.ok(reReview.body.review.linkedBugNumber, 'linked bug reference preserved, never deleted');
});

test('Phase 12 (#22883): /analyze returns advisory suggestions without confirming anything; attachAiAnalysis stores the record; priority + defectCategory persist on confirm', async t => {
	const app = await startApp({ bugDetection: true });
	t.after(() => app.close());
	const { services } = app;
	// reviewRouting envelope as the Phase 12 engine publishes it.
	const { session, finding } = await seedFinding(services, {
		reviewRouting: {
			required: true,
			verification: { outcome: 'Potential Defect', canConfirm: false, blockers: ['Only one run observed'] },
			duplicateLabel: 'Unique Finding',
			rootCauseClass: 'probable',
			bugDraft: { title: '"Save" does nothing when clicked', severity: 'high', defectCategory: 'functional-interaction' }
		}
	});

	// 1. /analyze — 200 with an honest skip shape (no model configured in
	// the test environment) — never a 5xx, never a confirmation.
	const analyze = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/analyze`, { method: 'POST' });
	assert.equal(analyze.status, 200, JSON.stringify(analyze.body));
	assert.equal(analyze.body.ok, true);
	assert.equal(analyze.body.status, 'skipped');
	assert.deepEqual(analyze.body.suggestions, [], 'skipped → no suggestions invented');
	assert.equal(analyze.body.record, null);

	// 2. attachAiAnalysis — requires the stamped advisory record shape.
	const badAttach = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'attachAiAnalysis', record: { suggestions: [] } }
	});
	assert.equal(badAttach.status, 400, 'unstamped record rejected');
	assert.equal(badAttach.body.code, 'QASE_REVIEW_INVALID');

	// findingId mismatch is rejected.
	const foreign = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'attachAiAnalysis', record: { kind: 'ai-suggestion-record', advisory: true, findingId: 'other-finding' } }
	});
	assert.equal(foreign.status, 400);

	// Valid attach: advisory record, state unchanged, history appended.
	const validRecord = {
		kind: 'ai-suggestion-record', advisory: true, model: 'test-model',
		promptVersion: '1.0.0', findingId: finding.id, generatedAt: new Date().toISOString(),
		suggestions: [{ kind: 'ai-suggestion:root-cause-hint', title: 'interaction dead', rationale: 'No network/DOM change after click', confidence: 0.7 }]
	};
	const attach = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'attachAiAnalysis', record: validRecord }
	});
	assert.equal(attach.status, 200, JSON.stringify(attach.body));
	assert.equal(attach.body.review.state, 'unreviewed', 'advisory record never changes review state');
	assert.equal(attach.body.review.aiAnalysis.model, 'test-model');
	assert.ok(attach.body.review.history.some(entry => (entry.note ?? '').includes('advisory')), 'audit history records the attach');

	// 3. Confirm with reviewer priority + defectCategory — separate fields,
	// persisted on the bug, never derived by the engine.
	const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm', priority: 'urgent', defectCategory: 'functional-interaction' }
	});
	assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
	assert.ok(/^BUG-\d+$/.test(confirm.body.bugNumber));
	const bug = await app.json(`/api/bugs/${confirm.body.bugNumber}`);
	assert.equal(bug.body.priority, 'urgent', 'reviewer-supplied priority persists');
	assert.equal(bug.body.defectCategory, 'functional-interaction');
	// The advisory record survives on the review slot after confirmation.
	const detail = await app.json(`/api/sessions/${session.id}/findings/${finding.id}`);
	assert.equal(detail.body.finding.review.aiAnalysis.model, 'test-model', 'AI record preserved through confirm');
	assert.equal(detail.body.finding.review.state, 'confirmed');
	assert.equal(detail.body.finding.aiAnalysis.model, 'test-model', 'aiAnalysis surfaced top-level for the UI');
});

test('Phase 12 (#22884): report.md renders the confirmed-bugs section from the run\'s filed bugs; linkedRunId filters both backends', async t => {
	const app = await startApp();
	t.after(() => app.close());
	const { session, finding } = await seedFinding(app.services);
	const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm', priority: 'high', defectCategory: 'functional-interaction' }
	});
	assert.equal(confirm.status, 200);
	const bugNumber = confirm.body.bugNumber;

	// report.md carries the confirmed-bug section, reading the filed record.
	const report = await app.json(`/api/sessions/${session.id}/report.md`, { raw: true });
	assert.equal(report.status, 200);
	assert.match(report.text, /## Confirmed bugs/);
	assert.match(report.text, new RegExp(bugNumber));
	assert.match(report.text, /priority high \(reviewer-set\)/);
	assert.match(report.text, /category functional-interaction/);

	// linkedRunId filter returns exactly this run's bug.
	const filtered = await app.json(`/api/bugs?linkedRunId=${encodeURIComponent(session.id)}`);
	assert.equal(filtered.status, 200);
	assert.equal(filtered.body.total, 1);
	assert.equal(filtered.body.bugs[0].bugNumber, bugNumber);

	// A run with no confirmed bugs has no bug section (byte-identical shape).
	const other = await seedFinding(app.services);
	const otherReport = await app.json(`/api/sessions/${other.session.id}/report.md`, { raw: true });
	assert.equal(otherReport.status, 200);
	assert.ok(!otherReport.text.includes('## Confirmed bugs'));
});
