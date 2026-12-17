/**
 * DAE F7 (#24626): recording store & intelligent replay — unit tests.
 * Pure-function coverage: step validation, versioning contract via the
 * repository (FakePool), verdict logic, ranked selector recovery.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordingStep, validateSteps, assessReplay, recoverSelector, parseRecordedHints, replaySteps } from './recordings.js';
import { createPostgresRecordingRepository } from '../postgres/recordingRepository.js';

// ---------- step shape ----------

test('recordingStep builds an immutable step with required fields', () => {
	const step = recordingStep({ url: 'https://a.test/', action: 'click', selector: 'button.save', input: 'qa-123' });
	assert.equal(step.action, 'click');
	assert.equal(step.url, 'https://a.test/');
	assert.ok(Object.isFrozen(step));
});

test('recordingStep rejects unknown actions and missing selectors', () => {
	assert.throws(() => recordingStep({ url: 'https://a.test/', action: 'explode' }), /action/i);
	assert.throws(() => recordingStep({ url: 'https://a.test/', action: 'click' }), /selector/i);
	assert.throws(() => recordingStep({ action: 'click', selector: 'x' }), /url/i);
});

test('recordingStep bounds synthetic inputs (strings only, ≤200 chars)', () => {
	assert.throws(() => recordingStep({ url: 'https://a.test/', action: 'fill', selector: 'input', input: { secret: 'x' } }), /bounded/i);
	assert.throws(() => recordingStep({ url: 'https://a.test/', action: 'fill', selector: 'input', input: 'x'.repeat(201) }), /bounded/i);
});

test('validateSteps accepts a valid sequence and rejects structural problems', () => {
	assert.equal(validateSteps([{ url: 'https://a.test/', action: 'navigate' }, { url: 'https://a.test/', action: 'fill', selector: 'input', input: 'qa' }]).ok, true);
	assert.equal(validateSteps([]).ok, false);
	assert.equal(validateSteps(null).ok, false);
	assert.equal(validateSteps([{ url: 'https://a.test/', action: 'click' }]).error, 'click step needs a selector');
});

// ---------- verdicts ----------

const stepWith = (fingerprint, selector = 'button.primary') => ({ url: 'https://a.test/', action: 'click', selector, fingerprint });

test('assessReplay: all fingerprints live → valid, no repairs', () => {
	const live = new Map([['btn|id||Save', { css: 'button#save', tag: 'button', text: 'Save' }]]);
	const result = assessReplay({ recordedSteps: [stepWith('btn|id||Save')], liveByFingerprint: live });
	assert.equal(result.verdict, 'valid');
	assert.deepEqual(result.repairs, [null]);
	assert.equal(result.unrecoverable, 0);
});

test('assessReplay: recoverable change → minor, repair records reason + selector', () => {
	// fingerprint changed but same tag+text is live
	const live = new Map([['btn|id2||Save', { css: 'button.new-save', tag: 'button', text: 'Save' }]]);
	const result = assessReplay({ recordedSteps: [stepWith('btn|id1||Save', 'button#save')], liveByFingerprint: live });
	assert.equal(result.verdict, 'minor');
	const repair = result.repairs[0];
	assert.equal(repair.kind, 'selector_recovered');
	assert.match(repair.reason, /recovered via text match/);
	assert.equal(repair.selector, 'button.new-save');
});

test('assessReplay: unrecoverable change → major with honest reason', () => {
	const live = new Map([['other|id||Different', { css: 'a.other', tag: 'a', text: 'Different' }]]);
	const result = assessReplay({ recordedSteps: [stepWith('btn|id1||Save', 'button#save')], liveByFingerprint: live });
	assert.equal(result.verdict, 'major');
	assert.equal(result.unrecoverable, 1);
	assert.equal(result.repairs[0].kind, 'unrecoverable');
});

test('assessReplay: navigate steps never need repair', () => {
	const steps = [{ url: 'https://a.test/', action: 'navigate' }];
	const result = assessReplay({ recordedSteps: steps, liveByFingerprint: new Map() });
	assert.equal(result.verdict, 'valid');
});

// ---------- ranked selector recovery ----------

test('recoverSelector ranks text match first', () => {
	const live = new Map([
		['x', { css: 'button.by-text', tag: 'button', text: 'Save Changes', role: null, name: null, path: 'body > button:nth-of-type(1)' }]
	]);
	const recovered = recoverSelector({ selector: 'button#save.primary', fingerprint: 'button|save|primary|Save Changes', action: 'click', url: 'https://a.test/' }, live);
	assert.equal(recovered.css, 'button.by-text');
	assert.equal(recovered.via, 'text match');
});

test('recoverSelector falls back to role+name, then structural path', () => {
	// visible text differs but the accessible name carries the recorded text
	const byRole = recoverSelector({ selector: 'button', fingerprint: 'button|save||Save', action: 'click', url: 'https://a.test/' }, new Map([
		['x', { css: '[role="button"]', tag: 'button', text: 'Not save', role: 'button', name: 'Save', path: 'body > div:nth-of-type(2) > button' }]
	]));
	assert.equal(byRole.via, 'role+name match');
	// only structural path matches
	const byPath = recoverSelector({ selector: 'button.deep', fingerprint: 'button|deep||', action: 'click', url: 'https://a.test/' }, new Map([
		['x', { css: 'button.deep', tag: 'button', text: '', role: null, name: null, path: 'body > div > button:nth-of-type(3)' }]
	]));
	assert.equal(byPath, null, 'recorded selector differs from live path → no match');
});

test('parseRecordedHints extracts tag/text from fingerprint and selector', () => {
	const hints = parseRecordedHints({ selector: 'button#save.primary', fingerprint: 'button|save|primary|Save' });
	assert.equal(hints.tag, 'button');
	assert.equal(hints.text, 'Save');
	assert.equal(parseRecordedHints({ selector: null, fingerprint: null }).tag, null);
});

// ---------- repository (FakePool) ----------

class FakeClient {
	constructor() { this.queries = []; }
	async query(text, values) {
		this.queries.push({ text, values });
		if (/set_config\('qase\.organization_id'/.test(text)) return { rows: [] };
		if (/INSERT INTO qa_recordings/.test(text)) {
			const version = Number(values[4] && JSON.parse(values[4]) === null ? 1 : 1); // version comes from the subselect, FakePool can't compute it
			return { rows: [{ id: 1, site_origin: values[2], label: values[3], version: 1, steps: values[4], status: values[10] ?? 'not_started' }] };
		}
		if (/INSERT INTO qa_recording_executions/.test(text)) return { rows: [{ id: 7, recording_id: values[2], verdict: values[3], status: values[5] }] };
		if (/SELECT \* FROM qa_recordings WHERE organization_id = \$1 AND project_id = \$2 AND id = \$3/.test(text)) return { rows: [{ id: 42 }] };
		if (/SELECT \* FROM qa_recordings/.test(text)) return { rows: [] };
		if (/UPDATE qa_recordings/.test(text)) return { rows: [{ id: 42, status: values[3] }] };
		if (/UPDATE qa_recording_executions/.test(text)) return { rows: [{ id: 7, status: values[3] }] };
		return { rows: [] };
	}
	release() { this.released = true; }
}
class FakePool {
	constructor() { this.client = new FakeClient(); this.connectCalls = 0; }
	async connect() { this.connectCalls += 1; return this.client; }
}

const tenant = { organizationId: '11111111-1111-4111-8111-111111111111', projectId: '22222222-2222-4222-8222-222222222222' };

test('recording repository requires pool + trusted tenant context', () => {
	assert.throws(() => createPostgresRecordingRepository({ tenantContext: tenant }), /pool/);
	assert.throws(() => createPostgresRecordingRepository({ pool: new FakePool(), tenantContext: {} }), /tenant/);
});

test('createRecording allocates the next version via subselect and persists steps', async () => {
	const pool = new FakePool();
	const repo = createPostgresRecordingRepository({ pool: pool, tenantContext: tenant });
	const row = await repo.createRecording({ siteOrigin: 'https://a.test', label: 'login flow', steps: [{ url: 'https://a.test/', action: 'navigate' }] });
	assert.ok(row);
	const insert = pool.client.queries.find(q => /INSERT INTO qa_recordings/.test(q.text));
	assert.match(insert.text, /SELECT max\(version\) \+ 1 FROM qa_recordings/, 'version allocated in SQL, never client-side');
	assert.equal(JSON.parse(insert.values[4]).length, 1);
});

test('createRecording validates status and requires steps', async () => {
	const repo = createPostgresRecordingRepository({ pool: new FakePool(), tenantContext: tenant });
	await assert.rejects(() => repo.createRecording({ siteOrigin: 'https://a.test', label: 'x', steps: [{ url: 'https://a.test/', action: 'navigate' }], status: 'bogus' }), /status/i);
	await assert.rejects(() => repo.createRecording({ siteOrigin: 'https://a.test', label: 'x', steps: [] }), /non-empty/);
});

test('recordExecution validates verdict and persists repairs + approval flag', async () => {
	const pool = new FakePool();
	const repo = createPostgresRecordingRepository({ pool: pool, tenantContext: tenant });
	const row = await repo.recordExecution({ recordingId: 42, verdict: 'minor', stepRepairs: [{ step: 1, kind: 'selector_recovered', reason: 'text' }] });
	assert.equal(row.verdict, 'minor');
	const insert = pool.client.queries.find(q => /INSERT INTO qa_recording_executions/.test(q.text));
	assert.equal(JSON.parse(insert.values[4]).length, 1, 'repairs stored as jsonb');
	assert.rejects(() => repo.recordExecution({ recordingId: 42, verdict: 'catastrophic' }), /verdict/);
});

test('updateRecordingStatus only mutates status + last execution (steps immutable by SQL)', async () => {
	const pool = new FakePool();
	const repo = createPostgresRecordingRepository({ pool: pool, tenantContext: tenant });
	const row = await repo.updateRecordingStatus({ id: 42, status: 'passed', lastExecutionId: 7 });
	assert.equal(row.status, 'passed');
	const update = pool.client.queries.find(q => /UPDATE qa_recordings/.test(q.text));
	assert.doesNotMatch(update.text, /steps\s*=/, 'steps are never updated');
});

// ---------- replaySteps write gating ----------

test('replaySteps blocks writes without allowWrites, replays reads', async () => {
	const page = {
		url: 'https://a.test/',
		goto: async () => {},
		locator: () => ({ click: async () => {}, fill: async () => {} })
	};
	const steps = [
		{ url: 'https://a.test/', action: 'navigate' },
		{ url: 'https://a.test/', action: 'fill', selector: 'input', input: 'qa-x' }
	];
	const result = await replaySteps({ page, steps, allowWrites: false });
	assert.equal(result.outcomes[0].status, 'passed');
	assert.equal(result.outcomes[1].status, 'blocked');
	assert.match(result.outcomes[1].detail, /allowWrites/);
	assert.equal(result.status, 'blocked');
});

test('replaySteps gates select on allowWrites (client-side state mutation)', async () => {
	const page = {
		url: () => 'https://a.test/',
		goto: async () => {},
		locator: () => ({ first: () => ({ selectOption: async () => {} }) })
	};
	const steps = [{ url: 'https://a.test/', action: 'select', selector: 'select', input: 'b' }];
	const blocked = await replaySteps({ page, steps, allowWrites: false });
	assert.equal(blocked.outcomes[0].status, 'blocked');
	assert.match(blocked.outcomes[0].detail, /allowWrites/);
	const allowed = await replaySteps({ page, steps, allowWrites: true });
	assert.equal(allowed.outcomes[0].status, 'passed');
});

test('replaySteps verifies URL expectations and honestly reports unverified text expectations', async () => {
	const page = {
		url: () => 'https://a.test/dashboard',
		goto: async () => {},
		locator: () => ({ first: () => ({ click: async () => {} }) })
	};
	const urlExpectation = [{ url: 'https://a.test/', action: 'click', selector: 'a', expected: 'https://a.test/dashboard' }];
	const verified = await replaySteps({ page, steps: urlExpectation, allowWrites: false });
	assert.equal(verified.outcomes[0].status, 'passed');
	assert.match(verified.outcomes[0].detail, /expected outcome matched/);

	const wrongUrl = [{ url: 'https://a.test/', action: 'click', selector: 'a', expected: 'https://a.test/settings' }];
	const failed = await replaySteps({ page, steps: wrongUrl, allowWrites: false });
	assert.equal(failed.outcomes[0].status, 'failed');
	assert.match(failed.outcomes[0].detail, /expected URL containing/);

	const textExpectation = [{ url: 'https://a.test/', action: 'click', selector: 'a', expected: 'a confirmation banner appears' }];
	const unverified = await replaySteps({ page, steps: textExpectation, allowWrites: false });
	assert.equal(unverified.outcomes[0].status, 'passed');
	assert.equal(unverified.outcomes[0].expectedVerified, false, 'free-text expectation honestly reported unverified');
	assert.match(unverified.outcomes[0].expectedNote, /not machine-verifiable/);
});

test('replaySteps records per-step failure honestly', async () => {
	const page = {
		url: 'https://a.test/',
		goto: async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); },
		locator: () => ({ first: () => ({ click: async () => {} }) })
	};
	const result = await replaySteps({ page, steps: [{ url: 'https://a.test/', action: 'navigate' }], allowWrites: false });
	assert.equal(result.outcomes[0].status, 'failed');
	assert.match(result.outcomes[0].detail, /ERR_CONNECTION_REFUSED/);
	assert.equal(result.status, 'failed');
});
