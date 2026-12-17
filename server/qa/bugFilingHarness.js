/**
 * Shared harness for the Phase 12 T8 bug-filing integration tests.
 * Split across two test files (bugFiling.integration.test.js and
 * bugFilingDup.integration.test.js) so each file's engine runs get a fresh
 * process/browser lifecycle — a third full engine run inside one process
 * stalls at browser init (observed resource issue, not engine logic).
 */
import { qaModelSettings } from './models.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15', QASE_QA_MAX_PAGES: '2', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '4', QASE_QA_ASK_CREDENTIALS: 'false'
};

export { ENV };

/** Model settings with a key so the reasoner+JEV tiers are enabled; all
 * model traffic goes to simulatedModels(). */
const SETTINGS = qaModelSettings({ QASE_API_KEY: 'test-key' }, {});
export { SETTINGS };

export function harness(url) {
	const session = {
		id: `qa-bugfile-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl: url, engine: 'chromium', device: 'desktop', ownerUserId: 'u1',
		messages: [], activities: [], findings: [], todos: []
	};
	const runStore = {
		async addMessage(s, m) { s.messages.push(m); },
		async addActivity(s, a) { s.activities.push(a); return a; },
		async updateActivity() { return undefined; },
		async commit() { return undefined; },
		async setStatus(s, status, detail) { s.status = status; s.statusDetail = detail; },
		priorBugs: async () => [],
		publish() { /* live view is best effort */ }
	};
	const artifactStore = { save: () => ({ artifactId: `art-${Math.random().toString(36).slice(2, 8)}` }) };
	return { session, runStore, artifactStore };
}

export function fakeBugService() {
	const bugs = [];
	return {
		bugs,
		list: async () => bugs,
		create: async input => {
			const record = { id: `b-${bugs.length + 1}`, bugNumber: `BUG-${String(1001 + bugs.length).padStart(4, '0')}`, status: 'open', ...input, evidence: input.evidence ?? [] };
			bugs.push(record);
			return record;
		}
	};
}

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/**
 * Simulated model boundary (from engine.integration.test.js): the reasoner
 * explores then finishes, the JEV confirms every candidate at 0.9 (so the
 * triage-verification filing path is exercised on real promoted findings),
 * the report reasoner returns a canned summary.
 */
export function simulatedModels() {
	const fetchImpl = async (url, init) => {
		const body = JSON.parse(init.body);
		if (String(url).includes('/decisions')) {
			const answers = {};
			for (const [id, question] of Object.entries(body.questions)) answers[id] = question.type === 'noul' ? { type: 'noul', noul: 0.9 } : { type: 'score', score: 2 };
			return json({ model: 'jev-1.13', answers, usage: { input_tokens: 100, output_tokens: 20 } });
		}
		const usage = { prompt_tokens: 200, completion_tokens: 50 };
		if (body.tools?.length) {
			return json({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'finish', arguments: '{"summary":"Checked the pages."}' } }] } }], usage });
		}
		const system = body.messages[0]?.content ?? '';
		if (system.includes('VISUAL DEFECTS')) { return json({ choices: [{ message: { content: '{"issues":[]}' } }], usage }); }
		if (system.includes('conclusion of a website QA report')) {
			return json({ choices: [{ message: { content: JSON.stringify({ summary: 'Simulated summary.', recommendations: [], fixes: [] }) } }], usage });
		}
		return json({ choices: [{ message: { content: '{}' } }], usage });
	};
	return { fetchImpl };
}
