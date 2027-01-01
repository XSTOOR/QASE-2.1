import test from 'node:test';
import assert from 'node:assert/strict';
import { retestFinding, retestMethod, stillReported } from './retest.js';

test('each finding is retested by the same check where one exists, else by the model', () => {
	assert.equal(retestMethod({ source: 'detector', detector: 'security.hsts_missing' }), 'origin');
	assert.equal(retestMethod({ source: 'detector', detector: 'security.mixed_content' }), 'audit');
	assert.equal(retestMethod({ source: 'detector', detector: 'security.source_map' }), 'page_security');
	assert.equal(retestMethod({ source: 'detector', detector: 'security.open_redirect' }), 'probe');
	assert.equal(retestMethod({ source: 'detector', detector: 'page.console_error' }), 'audit');
	assert.equal(retestMethod({ source: 'detector', detector: 'motion.stuck' }), 'model');
	assert.equal(retestMethod({ source: 'explore', detector: 'agent.issue' }), 'model');
	assert.equal(retestMethod({ source: 'workflow' }), 'model');
});

test('the same problem is matched by detector and title or selector', () => {
	const finding = { detector: 'page.console_error', title: 'Console error on /', selector: '#a' };
	assert.equal(stillReported(finding, [{ detector: 'page.console_error', title: 'console error on /' }]), true);
	assert.equal(stillReported(finding, [{ detector: 'page.console_error', title: 'Other', selector: '#a' }]), true);
	assert.equal(stillReported(finding, [{ detector: 'page.console_error', title: 'Other', selector: '#b' }]), false);
	assert.equal(stillReported(finding, [{ detector: 'page.failed_request', title: 'Console error on /' }]), false);
});

function fakes({ signIn = false, present } = {}) {
	const page = { screenshot: async () => Buffer.from('now'), close: async () => {}, context: () => ({ cookies: async () => [] }), evaluate: async () => signIn, $: async () => null, locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false }) }) };
	const browser = { openPage: async () => ({ page, log: { mainResponse: { headers: {} } } }), goto: async () => {}, close: async () => {}, guardedFetch: f => f };
	const saved = [];
	const artifactStore = { save: (_s, item) => { saved.push(item); return { artifactId: `art-${saved.length}` }; }, get: () => ({ bytes: Buffer.from('before') }) };
	let asked;
	const models = { reasonerAvailable: () => true, visionAvailable: () => true, json: async messages => { asked = messages; return present === undefined ? undefined : { present, evidence: present ? 'The button still overlaps the menu.' : 'The overlap is gone.' }; } };
	return { browser, artifactStore, models, asked: () => asked, saved };
}

const session = { id: 's1', targetUrl: 'https://app.test/', device: 'desktop' };
const aiFinding = { id: 'f1', source: 'explore', title: 'Save button overlaps the menu', expected: 'No overlap', actual: 'Overlaps', url: 'https://app.test/settings', artifactId: 'old' };

test('a notebook finding requires a fresh approved case to verify a fix', async () => {
	const finding = { source: 'workflow', detector: 'business_outcome.bo001' };
	const result = await retestFinding({
		session, finding, settings: {},
		createBrowser: () => assert.fail('The finding retest must not launch the notebook'),
		createModels: () => assert.fail('A screenshot cannot confirm a save outcome')
	});
	assert.equal(result.method, 'business_outcome');
	assert.equal(result.result, 'inconclusive');
	assert.match(result.evidence, /approved BO-001 case/);
});

test('an AI finding is judged on the old and new screenshots: fixed, still broken or inconclusive', async () => {
	for (const [present, expected] of [[false, 'fixed'], [true, 'still_broken'], ['unknown', 'inconclusive']]) {
		const f = fakes({ present });
		const result = await retestFinding({ session, finding: aiFinding, artifactStore: f.artifactStore, createBrowser: async () => f.browser, createModels: () => f.models, settings: {} });
		assert.equal(result.result, expected);
		assert.equal(result.method, 'model');
		assert.equal(result.artifactId, 'art-1');
		assert.equal(result.url, 'https://app.test/settings');
		const images = JSON.stringify(f.asked()).match(/"type":"image_url"/g) ?? [];
		assert.equal(images.length, 2, 'before and after screenshots both go to the model');
	}
});

test('without a vision model an AI finding is inconclusive, never guessed', async () => {
	const f = fakes();
	f.models.visionAvailable = () => false;
	const result = await retestFinding({ session, finding: aiFinding, artifactStore: f.artifactStore, createBrowser: async () => f.browser, createModels: () => f.models, settings: {} });
	assert.equal(result.result, 'inconclusive');
});

test('a page that fails to open makes the retest inconclusive with the reason', async () => {
	const f = fakes();
	f.browser.goto = async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); };
	const result = await retestFinding({ session, finding: aiFinding, artifactStore: f.artifactStore, createBrowser: async () => f.browser, createModels: () => f.models, settings: {} });
	assert.equal(result.result, 'inconclusive');
	assert.match(result.evidence, /ERR_NAME_NOT_RESOLVED/);
});

test('security findings are retested without a screenshot, so an exposed secret is never captured', async () => {
	const f = fakes();
	const finding = { id: 'f2', source: 'detector', detector: 'security.exposed_file', category: 'security', title: 'Environment file (.env) is publicly readable', url: 'https://app.test/.env' };
	const result = await retestFinding({ session, finding, artifactStore: f.artifactStore, createBrowser: async () => f.browser, createModels: () => f.models, settings: {}, fetchImpl: async () => new Response('', { status: 404 }) });
	assert.equal(f.saved.length, 0);
	assert.equal(result.artifactId, undefined);
	assert.equal(result.method, 'origin');
});
