import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { journeyOptions, registerJourneyRoutes } from './journeyApi.js';

function sample() {
	const targetUrl = 'https://example.org/';
	const id = randomUUID();
	const unit = 'navigation';
	const step = { id: 'navigation:/', unit, page: targetUrl };
	const control = {
		artifactId: 'ART-12345678', label: 'Catalog', heading: 'Catalog', section: 'main',
		verdict: 'passed', actual: '/catalog', declared: '/catalog', status: 200
	};
	const navigation = { runId: id, checkId: step.id, controls: [control] };
	return {
		id, ownerUserId: 'tester', targetUrl, mode: 'qa', status: 'done', engine: 'chromium', device: 'desktop',
		selectedTests: [unit], scopeSelection: [unit], hybrid: { plan: { scenarios: [step] } },
		report: { qaEngine: { plan: { scenarios: [{ id: step.id, unit, navigation }] } } }
	};
}

test('only public, scoped, read-only navigation with matching run and check evidence is offered', () => {
	assert.equal(journeyOptions(sample()).links.length, 1);
	for (const change of [
		s => { s.mode = 'founder'; },
		s => { s.status = 'running'; },
		s => { s.scopeSelection = ['forms']; },
		s => { s.hybrid.allowWrites = true; },
		s => { s.hybrid.signedIn = true; },
		s => { s.qaAuth = { authorized: true }; },
		s => { s.secretNames = ['fixture']; },
		s => { s.runtimeFacts = { provider: 'environment' }; },
		s => { s.targetUrl += '?private=yes'; },
		s => { s.hybrid.plan.scenarios[0].page = 'https://other.example/'; },
		(s, n) => { n.runId = randomUUID(); },
		(s, n) => { n.checkId = 'something-else'; },
		(s, n) => { n.controls[0].verdict = 'inconclusive'; },
		(s, n) => { n.controls[0].actual = '/redirect'; },
		(s, n) => { n.controls[0].status = 404; },
		(s, n) => { delete n.controls[0].artifactId; }
	]) {
		const session = sample();
		change(session, session.report.qaEngine.plan.scenarios[0].navigation);
		assert.deepEqual(journeyOptions(session).links, [], String(change));
	}
});

function fixture() {
	const session = sample();
	const files = new Map();
	const artifacts = {
		get: (id, key) => id === session.id && files.get(key),
		list: id => [...files.values()].map(f => f.meta).filter(m => m.sessionId === id),
		save({ id }, { type, bytes }) {
			const meta = { sessionId: id, artifactId: randomUUID(), type };
			files.set(meta.artifactId, { meta, bytes });
			return meta;
		}
	};
	const routes = {};
	const app = { get: (_, handler) => { routes.get = handler; }, post: (_, handler) => { routes.post = handler; } };
	registerJourneyRoutes(app, {
		services: { artifacts }, requireSession: async () => session,
		requireDeveloperPlusGuarded(req, res) {
			if (req.auth.userId !== 'viewer') return true;
			res.status(403).json({ error: 'Denied' });
			return false;
		}
	});
	async function request(body, userId = 'tester') {
		const res = { code: 200, set() {}, status(code) { this.code = code; return this; }, json(value) { this.data = JSON.parse(JSON.stringify(value)); } };
		await routes[body ? 'post' : 'get']({ auth: { userId }, params: { id: session.id }, body }, res);
		return res;
	}
	const record = { action: 'record', controls: ['ART-12345678'], requestId: randomUUID() };
	return { request, files, record };
}

test('recording and history are owner scoped and creating a journey requires launch privileges', async () => {
	const { request, record } = fixture();
	assert.equal((await request(null, 'other')).code, 404);
	assert.equal((await request(record, 'other')).code, 404);
	assert.equal((await request(record, 'viewer')).code, 403);
});

test('only original screenshots can be selected, duplicate delivery saves once and expectations stay locked', async () => {
	const { request, files, record } = fixture();
	assert.equal((await request(record)).code, 422);
	files.set(record.controls[0], { meta: { type: 'screenshot' } });
	for (const controls of [[], ['arbitrary'], [...record.controls, ...record.controls]]) {
		assert.equal((await request({ ...record, controls })).code, 422);
	}
	const saved = await request(record);
	assert.equal(saved.code, 201);
	assert.equal((await request(record)).data.id, saved.data.id);
	const replay = { action: 'replay', requestId: randomUUID(), recordingId: saved.data.id };
	const stepId = saved.data.recording.steps[0].id;
	for (const change of [
		{ recordingId: randomUUID() }, { start: 'https://other.example/' }, { edit: { stepId, label: 'New', expected: '/other' } },
		{ edit: { stepId: 'unknown', label: 'New' } }, { edit: { stepId, label: 'https://other.example' } }
	]) assert.equal((await request({ ...replay, ...change })).code, 422);
	assert.deepEqual((await request()).data.history, [saved.data]);
});
