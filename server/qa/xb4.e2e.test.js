import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Phase XB4 (#23156) E2E — browser/URL/category filters + engine projection
 * on the real /api/findings surface (BUG-021/BUG-023 integration paths),
 * plus the qa-evidence crossBrowser projection feeding the dashboard.
 */

const TENANT = {
	organizationId: '55555555-0000-4000-8000-000000000002',
	projectId: '55555555-0000-4000-8000-000000000001',
	actorUserId: '55555555-0000-4000-8000-000000000003',
	actorEmail: 'xb4-e2e@drytis.example',
	actorName: 'XB4 E2E'
};
process.env.QASE_BOOTSTRAP_ORGANIZATION_ID = TENANT.organizationId;
process.env.QASE_BOOTSTRAP_PROJECT_ID = TENANT.projectId;
process.env.QASE_BOOTSTRAP_USER_ID = TENANT.actorUserId;
process.env.QASE_BOOTSTRAP_USER_EMAIL = TENANT.actorEmail;
process.env.QASE_BOOTSTRAP_USER_NAME = TENANT.actorName;

const { createApplication } = await import('../app.js');
const { createConfiguredApplicationServices } = await import('../serviceFactory.js');

function memoryAuth() {
	const users = new Map([[TENANT.actorEmail, { userId: TENANT.actorUserId, email: TENANT.actorEmail, displayName: TENANT.actorName, role: 'owner' }]]);
	const tokens = new Map();
	return {
		async load() {}, async logout() { return { ok: true }; }, async register() { throw new Error('closed'); },
		async login({ email, password }) {
			const user = users.get(email);
			if (!user || password !== 'xb4-e2e-pass') throw Object.assign(new Error('Invalid email or password.'), { status: 401 });
			const token = randomUUID();
			tokens.set(token, user);
			return { token, csrf: 'csrf-xb4-e2e', user };
		},
		async authenticate(token) { return tokens.get(typeof token === 'string' ? token : token?.token) ?? null; },
		async listMemory() { return []; },
		async createPasswordReset() { return { otp: 'x' }; },
		async verifyResetOtp() { return { token: 'y' }; },
		async resetPassword() {}, async recover() {}
	};
}

async function startApp() {
	// Isolated state: the local store resolves .qase from cwd — run the app
	// from a scratch directory so workspace sessions never leak into the
	// aggregate assertions.
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-xb4-'));
	const prevCwd = process.cwd();
	process.chdir(stateDir);
	const composed = await createConfiguredApplicationServices({ tenantContext: TENANT });
	const application = createApplication({
		services: { ...composed.services, auth: memoryAuth() },
		access: (await import('../instanceAccess.js')).createInstanceAccess({ tenantContext: TENANT }),
		authRequired: true,
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	async function close() {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		process.chdir(prevCwd);
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
	return { origin, close, services: composed.services };
}

const FINDINGS = [
	{ id: 'f-xb-chrome', ts: 2, fingerprint: 'fp-1', title: 'Button dead on chromium', severity: 'high', category: 'functional', url: 'https://example.org/login', engine: 'chromium', artifactId: 'ART-1' },
	{ id: 'f-xb-fox', ts: 3, fingerprint: 'fp-2', title: 'Overlap on firefox', severity: 'medium', category: 'layout', url: 'https://example.org/login', engine: 'firefox', artifactId: 'ART-2' },
	{ id: 'f-xb-union', ts: 4, fingerprint: 'fp-3', title: 'Shared defect', severity: 'critical', category: 'navigation', url: 'https://example.org/checkout', engine: 'chromium', engines: ['chromium', 'firefox'], artifactId: 'ART-3' },
	{ id: 'f-xb-legacy', ts: 5, fingerprint: 'fp-4', title: 'Legacy untracked', severity: 'low', category: 'layout', url: 'https://example.org/legacy' }
];

test('XB4 E2E: engine/category/url filters + engine projection on real /api/findings', async () => {
	const app = await startApp();
	try {
		const run = await app.services.runs.create('XB4 E2E run', { ownerUserId: TENANT.actorUserId });
		Object.assign(run, { mode: 'qa', status: 'done', findings: FINDINGS, targetUrl: 'https://example.org/', hybrid: { version: 2 },
			crossBrowser: { engines: ['chromium', 'firefox'], subExecutions: [
				{ engine: 'firefox', status: 'completed', executionId: 'xb-firefox-1', runtimeFacts: { browserVersion: '153.0', viewport: { width: 1280, height: 720 } }, cycles: { inspection: { elements: 41 } } }
			] } });

		const login = await fetch(`${app.origin}/api/auth/login`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: TENANT.actorEmail, password: 'xb4-e2e-pass' })
		});
		assert.equal(login.status, 200);
		const setCookie = login.headers.getSetCookie().join('; ');
		const sessionCookie = /qase_session=([^;]+)/i.exec(setCookie)?.[1];
		const csrfCookie = /qase_csrf=([^;]+)/i.exec(setCookie)?.[1];
		const headers = { cookie: `qase_session=${sessionCookie}; qase_csrf=${csrfCookie}`, 'x-csrf-token': decodeURIComponent(csrfCookie) };

		// 1 — unfiltered: all four findings, engine dimension projected.
		const all = await fetch(`${app.origin}/api/findings`, { headers }).then(r => r.json());
		assert.equal(all.findings.length, 4);
		const byId = Object.fromEntries(all.findings.map(f => [f.id, f]));
		assert.equal(byId['f-xb-chrome'].engine, 'chromium');
		assert.equal(byId['f-xb-fox'].engine, 'firefox');
		assert.deepEqual(byId['f-xb-union'].engines, ['chromium', 'firefox']);
		assert.equal(byId['f-xb-legacy'].engine, undefined, 'legacy finding: no fabricated engine');

		// 2 — engine filter: chromium only (union counts).
		const chrome = await fetch(`${app.origin}/api/findings?engine=chromium`, { headers }).then(r => r.json());
		assert.deepEqual(chrome.findings.map(f => f.id).sort(), ['f-xb-chrome', 'f-xb-union'].sort());
		const fox = await fetch(`${app.origin}/api/findings?engine=firefox`, { headers }).then(r => r.json());
		assert.deepEqual(fox.findings.map(f => f.id).sort(), ['f-xb-fox', 'f-xb-union'].sort());

		// 3 — combined engine + category.
		const foxLayout = await fetch(`${app.origin}/api/findings?engine=firefox&category=layout`, { headers }).then(r => r.json());
		assert.deepEqual(foxLayout.findings.map(f => f.id), ['f-xb-fox']);

		// 4 — URL filter.
		const checkout = await fetch(`${app.origin}/api/findings?url=checkout`, { headers }).then(r => r.json());
		assert.deepEqual(checkout.findings.map(f => f.id), ['f-xb-union']);

		// 5 — invalid engine: validated, 400, honest error.
		const bad = await fetch(`${app.origin}/api/findings?engine=netscape`, { headers });
		assert.equal(bad.status, 400);

		// 6 — the qa-evidence surface carries crossBrowser (feeds dashboard).
		const evidenceResponse = await fetch(`${app.origin}/api/sessions/${run.id}/qa-evidence`, { headers });
		const evidenceBody = await evidenceResponse.text();
		assert.equal(evidenceResponse.status, 200, `qa-evidence unavailable: ${evidenceBody}`);
		const evidence = JSON.parse(evidenceBody);
		assert.ok(evidence.crossBrowser?.subExecutions?.length === 1);
		assert.equal(evidence.crossBrowser.subExecutions[0].engine, 'firefox');
		assert.equal(evidence.crossBrowser.subExecutions[0].runtimeFacts.browserVersion, '153.0');
	} finally {
		await app.close();
	}
});
