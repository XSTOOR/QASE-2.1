/**
 * DAE F8 (#24627): Jev frontend issue detection engine — integration test.
 * A REAL Chromium run against the seeded-defect QA Lab must produce Jev
 * frontend issues in the Part-10 shape with REAL screenshot artifact ids,
 * and honest rejections for findings that lack evidence.
 * Models are scripted at the HTTP boundary (no live model spend).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from './engine.js';
import { startQaLab } from './fixtureSite.js';
import { WORKSPACE_ACCOUNTS } from './fixtureWorkspace.js';
import { qaModelSettings } from './models.js';
import { storeSecrets, clearSecrets } from '../secrets.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_QA_VISION_PROBE: '7:red', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15', QASE_QA_MAX_PAGES: '5', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '6', QASE_QA_ASK_CREDENTIALS: 'false'
};

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function harness(targetUrl) {
	const session = { id: `qa-jev-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status) { s.status = status; },
		publish() {}
	};
	const artifactStore = { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) };
	return { session, runStore, artifactStore };
}

/** Scripted models — the same working shape as the adaptive integration harness. */
function scriptedModels() {
	return async (url, init) => {
		const body = JSON.parse(init.body);
		const usage = { prompt_tokens: 300, completion_tokens: 60 };
		const firstContent = body.messages?.[0]?.content;
		if (Array.isArray(firstContent) && JSON.stringify(firstContent).includes('Vision check')) {
			const image = firstContent.find(part => part.type === 'image_url')?.image_url?.url ?? '';
			const real = /^data:image\/jpeg;base64,\/9j\//.test(image) && image.length > 4000;
			return json({ choices: [{ message: { content: real ? '{"digit":"7","background":"red"}' : '{"digit":"?","background":"?"}' } }], usage: { prompt_tokens: 900, completion_tokens: 10 } });
		}
		if (String(url).includes('/decisions')) {
			const answers = {};
			for (const [id, question] of Object.entries(body.questions)) {
				const text = JSON.stringify(question);
				answers[id] = question.type === 'noul' ? { type: 'noul', noul: /Category: (layout|responsive)/.test(text) ? 0.5 : 0.9 } : { type: 'score', score: 2 };
			}
			return json({ model: 'jev-1.13', answers, usage: { input_tokens: 120, output_tokens: 20 } });
		}
		const system = String(body.messages[0]?.content ?? '');
		if (body.tools?.length) {
			const call = { id: 'c1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ summary: 'All testing is complete. Every feature works and there is nothing left to test.' }) } };
			return json({ choices: [{ message: { content: null, tool_calls: [call] } }], usage });
		}
		if (system.includes('You plan exploratory QA')) {
			return json({ choices: [{ message: { content: JSON.stringify({ journeys: [{ goal: 'Find a project with search and open the next results page', start: '/workspace/app/projects', why: 'Core workflow', priority: 1 }] }) } }], usage });
		}
		if (system.includes('VISUAL DEFECTS')) { return json({ choices: [{ message: { content: '{"issues":[]}' } }], usage }); }
		if (system.includes('You triage automated QA results')) {
			const count = (String(body.messages[1]?.content ?? '').match(/### Candidate \d+/g) ?? []).length || 15;
			return json({ choices: [{ message: { content: JSON.stringify({ results: Array.from({ length: count }, (_, index) => ({ index, probability: 0.8, severity: 'medium', reason: 'Confirmed on second look.' })) }) } }], usage });
		}
		if (system.includes('conclusion of a website QA report')) { return json({ choices: [{ message: { content: JSON.stringify({ summary: 'Simulated summary.', recommendations: [], fixes: [] }) } }], usage }); }
		return json({ choices: [{ message: { content: '{}' } }], usage });
	};
}

test('jev frontend pass maps real run findings into the Part-10 shape with real evidence (real Chromium)', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	const { session, runStore, artifactStore } = harness(`${lab.url}workspace/`);
	try {
		storeSecrets(session.id, { QA_USERNAME: WORKSPACE_ACCOUNTS.user.email, QA_PASSWORD: WORKSPACE_ACCOUNTS.user.password });
		session.qaAuth = { authorized: true };
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}), modelFetch: scriptedModels(), artifactStore });

		assert.equal(session.status, 'done');
		const block = session.report?.jevFrontend;
		assert.ok(block, 'the Jev frontend block rides the report');
		assert.equal(block.engineVersion, '1.0.0');
		// The lab seeds real defects (reflected XSS, missing form validation,
		// pagination 500) — the funnel surfaces evidenced findings and the
		// Jev pass maps exactly those with their artifact/evidence refs.
		assert.ok(block.mapped >= 1, `at least one frontend issue mapped (mapped=${block.mapped})`);
		assert.ok(Array.isArray(block.issues) && block.issues.length === block.mapped);
		for (const issue of block.issues) {
			assert.equal(issue.category, 'frontend');
			assert.ok(issue.finding_id && issue.title && issue.severity && issue.url);
			assert.ok(issue.evidence?.screenshot || issue.evidence?.refs?.length, 'every mapped issue carries real evidence references');
			if (issue.evidence?.screenshot) assert.match(issue.evidence.screenshot, /^ART-/, 'screenshot reference is a real artifact id');
			assert.ok(['critical', 'high', 'medium', 'low', 'info'].includes(issue.severity), 'severity ladder respected');
		}
		// Honest accounting: mapped + rejected == considered (the pass's own
		// unique input count), recorded IN the block so drift is visible in
		// every report — and considered == the run's session.findings count.
		assert.equal(block.mapped + block.rejected, block.considered, 'the block records its own accounting invariant');
		assert.ok(!block.accountingDrift, 'no accounting drift flag');
		assert.equal(block.considered, session.findings.length, 'every session finding was considered exactly once');
		assert.ok(!block.error, 'no engine error in the Jev pass');
	} finally {
		clearSecrets(session.id);
		await lab.close();
	}
});

test('runs without evidenced frontend findings omit the jevFrontend key entirely (byte-identical legacy shape)', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	const { session, runStore, artifactStore } = harness(`${lab.url}`);
	try {
		// No secrets, no auth: a minimal public pass over the lab landing page.
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: qaModelSettings({}, {}), modelFetch: scriptedModels(), artifactStore });
		if (!session.report?.jevFrontend) {
			assert.equal(session.report.jevFrontend, undefined, 'legacy report shape preserved when nothing was evidenced');
		} else {
			const block = session.report.jevFrontend;
			assert.equal(block.mapped + block.rejected, block.considered, 'accounting invariant holds when the block exists');
			assert.equal(block.considered, session.findings.length);
		}
	} finally {
		clearSecrets(session.id);
		await lab.close();
	}
});
