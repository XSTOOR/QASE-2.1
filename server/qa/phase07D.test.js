/**
 * Phase 07.D tests — a11y-analysis REST route + findings card UI +
 * per-finding screenshot cap wiring.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

/** Express-like stub app capturing GET registrations. */
function stubApp() {
	const routes = {};
	return {
		routes,
		get(path, handler) { routes[path] = handler; },
	};
}

function stubServices({ session } = {}) {
	return {
		runs: {
			get: async id => (session && session.id === id ? session : undefined),
		},
	};
}

function stubResponse() {
	const headers = {};
	return {
		status(code) { this.statusCode = code; return this; },
		json(body) { this.body = body; return this; },
		set(name, value) { headers[name] = value; return this; },
		headers,
	};
}

test('route: no session → 404, no fabricated scans', async () => {
	const { createA11yAnalysisRoutes } = await import('../a11yAnalysisApi.js');
	const app = stubApp();
	createA11yAnalysisRoutes({ services: stubServices({ session: undefined }), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const response = stubResponse();
	await app.routes['/api/sessions/:id/a11y-analysis']({ params: { id: 'missing' }, query: {} }, response);
	assert.equal(response.statusCode, 404);
});

test('route: local-mode session with no stored scans → empty list, no-store', async () => {
	const { createA11yAnalysisRoutes } = await import('../a11yAnalysisApi.js');
	const session = { id: 's1', activities: [] };
	const app = stubApp();
	createA11yAnalysisRoutes({ services: stubServices({ session }), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const response = stubResponse();
	await app.routes['/api/sessions/:id/a11y-analysis']({ params: { id: 's1' }, query: {} }, response);
	assert.deepEqual(response.body.scans, []);
	assert.equal(response.headers['Cache-Control'], 'no-store');
});

test('route: local-mode activity records surface as scans with findings', async () => {
	const { createA11yAnalysisRoutes } = await import('../a11yAnalysisApi.js');
	const session = {
		id: 's1',
		activities: [
			{ type: 'a11y-analysis', payload: { scanId: 'scan-1', url: 'https://x.test/', stepId: 's', status: 'completed', axeVersion: '4.10.2', counts: { findings: 1 }, findings: [{ id: 'f1', rule: 'axe.button-name', classification: 'verified_violation', severity: 'critical', wcag: [{ version: '2.1', sc: '4.1.2', level: 'A' }], data: { sources: ['axe'], screenshotArtifactId: 'art-1' } }] } },
		],
	};
	const app = stubApp();
	createA11yAnalysisRoutes({ services: stubServices({ session }), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const response = stubResponse();
	await app.routes['/api/sessions/:id/a11y-analysis']({ params: { id: 's1' }, query: {} }, response);
	assert.equal(response.body.scans.length, 1);
	const scan = response.body.scans[0];
	assert.equal(scan.scanId, 'scan-1');
	assert.equal(scan.scanStatus, 'completed');
	assert.equal(scan.axeVersion, '4.10.2');
	assert.equal(scan.noConformanceClaim, true);
	assert.equal(scan.findings.length, 1);
	const finding = scan.findings[0];
	assert.equal(finding.rule, 'axe.button-name');
	assert.equal(finding.classification, 'verified_violation');
	assert.equal(finding.screenshotArtifactId, 'art-1');
	assert.deepEqual(finding.detectionSources, ['axe']);
	assert.equal(finding.wcag[0].sc, '4.1.2');
});

test('route: postgres repository rows → scans with findings joined per scan', async () => {
	const { createA11yAnalysisRoutes } = await import('../a11yAnalysisApi.js');
	const repository = {
		listAccessibilityScans: async ({ runId, limit }) => [
			{ scanId: 'scan-1', pageUrl: 'https://x.test/', scanStatus: 'completed', axeVersion: '4.10.2', ruleTags: ['wcag2a'], counts: { findings: 1 }, comparison: { firstSeen: 1 }, reasons: [], durationMs: 100, scannedAt: 't' },
		],
		listAccessibilityFindings: async ({ runId }) => [
			{ scanId: 'scan-1', findingId: 'f1', rule: 'axe.button-name', classification: 'verified_violation', severity: 'critical', severityReason: 'nameless button', wcag: [{ version: '2.1', sc: '4.1.2', level: 'A' }], detectionSources: ['axe'], elementFingerprint: 'efp', dedupeFingerprint: 'aa11', selector: 'button.a', htmlTag: 'button', accessibleRole: 'button', accessibleName: '', comparisonStatus: 'first seen' },
		],
	};
	const session = { id: 's1' };
	const app = stubApp();
	createA11yAnalysisRoutes({ services: stubServices({ session }), repository, onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const response = stubResponse();
	await app.routes['/api/sessions/:id/a11y-analysis']({ params: { id: 's1' }, query: {} }, response);
	const scan = response.body.scans[0];
	assert.equal(scan.comparison.firstSeen, 1);
	const finding = scan.findings[0];
	assert.equal(finding.element.tag, 'button');
	assert.equal(finding.element.selector, 'button.a');
	assert.equal(finding.comparisonStatus, 'first seen');
});

test('route: repository finding failure degrades to empty findings, scan still served', async () => {
	const { createA11yAnalysisRoutes } = await import('../a11yAnalysisApi.js');
	const repository = {
		listAccessibilityScans: async () => [{ scanId: 'scan-1', scanStatus: 'completed' }],
		listAccessibilityFindings: async () => { throw new Error('db down'); },
	};
	const app = stubApp();
	createA11yAnalysisRoutes({ services: stubServices({ session: { id: 's1' } }), repository, onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const response = stubResponse();
	await app.routes['/api/sessions/:id/a11y-analysis']({ params: { id: 's1' }, query: {} }, response);
	assert.equal(response.body.scans.length, 1);
	assert.deepEqual(response.body.scans[0].findings, []);
});

test('UI: classification and severity labels are display aliases only', async () => {
	const { specClassificationLabel, specSeverityLabel, a11yFindingSummaryLines } = await import('../../public/a11yFindingsView.js');
	assert.equal(specClassificationLabel('verified_violation'), 'Automatically Detected Violation');
	assert.equal(specClassificationLabel('inconclusive'), 'Manual Review Required');
	assert.equal(specSeverityLabel('critical'), 'Critical');
	assert.equal(specSeverityLabel('high'), 'Serious');
	// Unknown values pass through verbatim, never remapped.
	assert.equal(specClassificationLabel('some-new-class'), 'some-new-class');
	const lines = a11yFindingSummaryLines({ rule: 'axe.button-name', classification: 'potential_violation', severity: 'medium', wcag: [{ version: '2.2', sc: '2.4.7', level: 'AA' }], element: { selector: 'button.x' }, evidence: 'no visible focus' });
	assert.match(lines[0], /axe\.button-name · Potential Accessibility Issue · severity: Moderate · WCAG 2\.2 2\.4\.7 \(AA\)/);
	assert.match(lines[1], /element: button\.x/);
});

test('UI: scan summary lines include axe version, counts, comparison', async () => {
	const { a11yScanSummaryLines } = await import('../../public/a11yFindingsView.js');
	const lines = a11yScanSummaryLines({ scanStatus: 'completed', axeVersion: '4.10.2', ruleTags: ['wcag2a', 'wcag2aa'], counts: { findings: 3, axTreeNodes: 120 }, comparison: { firstSeen: 2, duplicates: 1 }, pageUrl: 'https://x.test/' });
	assert.match(lines[0], /scan completed/);
	assert.match(lines[1], /axe-core 4\.10\.2 \(wcag2a, wcag2aa\)/);
	assert.match(lines[2], /3 findings, 120 AX tree nodes/);
	assert.match(lines[3], /comparison: 2 first seen \/ 1 repeated/);
});

test('UI: appendA11yCard renders nothing without scan data', async () => {
	const { appendA11yCard } = await import('../../public/a11yFindingsView.js');
	const create = (tag, cls, text) => { const el = { tag, cls, text, children: [], append(child) { this.children.push(child); } }; return el; };
	assert.equal(appendA11yCard({ children: [], append() {} }, create, { scans: [] }), undefined);
	assert.equal(appendA11yCard({ children: [], append() {} }, create, null), undefined);
});

test('UI: appendA11yCard renders the conformance disclaimer + findings', async () => {
	const { appendA11yCard } = await import('../../public/a11yFindingsView.js');
	const create = (tag, cls, text) => { const el = { tag, cls, text, children: [], append(child) { this.children.push(child); } }; return el; };
	const card = { children: [], append(child) { this.children.push(child); } };
	const out = appendA11yCard(card, create, {
		scans: [{
			scanId: 'scan-1', scanStatus: 'completed', counts: { findings: 1 },
			findings: [{ rule: 'axe.button-name', classification: 'inconclusive', severity: 'low' }],
		}],
	});
	assert.ok(out, 'card rendered');
	const texts = JSON.stringify(card);
	assert.match(texts, /Accessibility analysis/);
	assert.match(texts, /not a WCAG conformance claim/);
	assert.match(texts, /Manual Review Required/);
});

test('executor: per-finding screenshot cap env bounded (source contract)', async () => {
	const { readFileSync } = await import('node:fs');
	const src = readFileSync(new URL('./executors.js', import.meta.url), 'utf8');
	assert.match(src, /QASE_A11Y_MAX_FINDING_SHOTS/);
	assert.match(src, /Math\.max\(0, Math\.min\(25/);
	// The screenshot artifact id is attached to finding.data for every
	// finding of the scan, and the honest no-screenshot evidence line exists.
	assert.match(src, /screenshotArtifactId = scanShotArtifactId/);
	assert.match(src, /without a per-finding screenshot/);
});
