/**
 * #23845 / Prompt C RCA-002 — regression test.
 *
 * Live QA run fa92562a recorded capability 'workflows' (the explore unit) as
 * failed with reason "effectiveSnapshotTriggers is not defined": the const
 * was declared at try-block depth (engine.js ~1240) but referenced from the
 * explore executor's onStep callback (engine.js ~1080) — a block-scoping
 * ReferenceError raised on the first explore step whenever the snapshot
 * bridge was attached.
 *
 * This test runs the REAL engine end-to-end against the seeded-defect QA Lab
 * in a real browser with simulated boundary models (same harness pattern as
 * engine.integration.test.js), with DOM snapshots and the form-submit trigger
 * enabled — the exact firing conditions of the defect. Asserts exploration
 * completes without any executor failure and the form-submit checkpoint path
 * executes past the trigger check.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from './engine.js';
import { startQaLab } from './fixtureSite.js';
import { qaModelSettings } from './models.js';
import { storeSecrets, clearSecrets } from '../secrets.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_QA_VISION_PROBE: '7:red', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15', QASE_QA_MAX_PAGES: '5', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1',
	QASE_QA_EXPLORE_STEPS: '6', QASE_QA_ASK_CREDENTIALS: 'false',
	// The defect's firing conditions: snapshot bridge attached AND the
	// form-submit trigger opted in (the onStep path that referenced the
	// try-block-scoped const).
	QASE_QA_DOM_SNAPSHOTS: 'true',
	QASE_QA_SNAPSHOT_TRIGGERS: 'form-submit'
};

function harness(targetUrl) {
	const session = { id: `qa-rca002-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status, detail) { s.status = status; },
		publish() {}
	};
	return { session, runStore, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } };
}

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function simulatedModels() {
	const seen = { exploration: 0, vision: 0, report: 0, jev: 0, jevActions: 0, brain: 0 };
	const fetchImpl = async (url, init) => {
		const body = JSON.parse(init.body);
		if (String(url).includes('/decisions')) {
			seen.jev++;
			const answers = {};
			for (const [id, question] of Object.entries(body.questions)) {
				// JEV chooses the journey's actions: the first option, then it judges the goal covered.
				if (question.type === 'choice') { seen.jevActions++; answers[id] = { type: 'choice', choice: seen.jevActions % 3 && question.criteria.a0 ? 'a0' : 'finish' }; continue; }
				answers[id] = question.type === 'noul' ? { type: 'noul', noul: 0.9 } : { type: 'score', score: 2 };
			}
			return json({ model: 'jev-1.13', answers, usage: { input_tokens: 100, output_tokens: 20 } });
		}
		const usage = { prompt_tokens: 200, completion_tokens: 50 };
		const firstContent = body.messages?.[0]?.content;
		if (Array.isArray(firstContent) && JSON.stringify(firstContent).includes('Vision check')) {
			// Answer only if a real JPEG arrived (base64 JPEG starts with /9j/ and is not tiny).
			const image = firstContent.find(part => part.type === 'image_url')?.image_url?.url ?? '';
			const real = /^data:image\/jpeg;base64,\/9j\//.test(image) && image.length > 4000;
			return json({ choices: [{ message: { content: real ? '{"digit":"7","background":"red"}' : '{"digit":"?","background":"?"}' } }], usage: { prompt_tokens: 900, completion_tokens: 10 } });
		}
		if (String(body.messages[0]?.content ?? '').includes('(the brain)')) {
			// The brain sees the first screen, reports what is wrong on it, then lets JEV work.
			seen.brain++;
			const issues = seen.brain === 1 ? [{ title: 'Price shows $undefined after loading', severity: 'high', category: 'functional', expected: 'A real price', actual: 'The price reads $undefined per month', evidence: 'Visible on the home page' }] : [];
			return json({ choices: [{ message: { content: JSON.stringify({ screen: 'Home', review: 'Checked the home page journey.', goal: 'Check the home page controls', focus: [], issues, journeyDone: seen.brain >= 3 }) } }], usage });
		}
		if (body.tools?.length) {
			seen.exploration++;
			const call = seen.exploration === 1
				? { id: 'c1', type: 'function', function: { name: 'report_issue', arguments: JSON.stringify({ title: 'Price shows $undefined after loading', severity: 'high', category: 'functional', steps: ['Open the home page', 'Look at the price'], expected: 'A real price', actual: 'The price reads $undefined per month' }) } }
				: { id: `c${seen.exploration}`, type: 'function', function: { name: 'finish', arguments: '{"summary":"Checked the home page journey."}' } };
			return json({ choices: [{ message: { content: null, tool_calls: [call] } }], usage });
		}
		const system = body.messages[0]?.content ?? '';
		if (system.includes('VISUAL DEFECTS')) { seen.vision++; return json({ choices: [{ message: { content: '{"issues":[]}' } }], usage }); }
		if (system.includes('conclusion of a website QA report')) {
			seen.report++;
			return json({ choices: [{ message: { content: JSON.stringify({ summary: 'Simulated executive summary.', recommendations: ['Fix the exposed .env file first.'], fixes: [{ index: 0, fix: 'Simulated precise fix.' }] }) } }], usage });
		}
		return json({ choices: [{ message: { content: '{}' } }], usage });
	};
	return { fetchImpl, seen };
}

test('explore onStep with snapshotBridge + form-submit trigger: no executor failure (#23845)', { timeout: 420_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const models = simulatedModels();
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}), modelFetch: models.fetchImpl, artifactStore });

		// The engine completed.
		assert.equal(session.status, 'done', `engine finished (status=${session.status})`);
		assert.ok(session.report, 'a report is always published');
		// Exercise the normal JEV path rather than forcing fallback to the reasoner.
		assert.ok(models.seen.jevActions >= 1 && models.seen.brain >= 1, 'JEV acted and the reasoner reviewed the screen');

		// 1. The original failure: the workflows capability row must not record
		//    the executor error, and no executor-failed reason may appear
		//    anywhere in the report. (The lab seeds a real defect the journey
		//    reports, so 'failed' with the journey finding is legitimate — the
		//    assertion targets the scoping defect, not honest failure.)
		const matrix = session.report?.qaEngine?.capabilityMatrix ?? [];
		const workflows = matrix.find(row => row.id === 'workflows');
		if (workflows) {
			assert.doesNotMatch(String(workflows.reason ?? ''), /effectiveSnapshotTriggers/, 'the scoping bug must be gone');
			assert.notEqual(String(workflows.reason ?? '').includes('executor failed'), true, `workflows executor failure: ${workflows.reason}`);
		}
		assert.doesNotMatch(JSON.stringify(session.report?.qaEngine ?? {}), /effectiveSnapshotTriggers/,
			'no effectiveSnapshotTriggers error anywhere in the report');

		// 2. The snapshot bridge was attached and captured (proves the onStep
		//    path executed past the trigger check rather than being skipped).
		const snapshots = Array.isArray(session.domSnapshots) ? session.domSnapshots : [];
		assert.ok(snapshots.length > 0, `DOM snapshots were captured (${snapshots.length})`);
	} finally {
		await lab.close();
	}
});
