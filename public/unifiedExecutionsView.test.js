import test from 'node:test';
import assert from 'node:assert/strict';
import {
	computeUnifiedExecutionList,
	computeUnifiedExecutionDetail,
	appendUnifiedExecutionRow,
	appendUnifiedExecutionCard
} from './unifiedExecutionsView.js';

/** Minimal DOM shims (same approach as crossBrowserDashboard.test.js). */
class FakeElement {
	constructor(tag, className, text) {
		this.tag = tag; this.className = className || '';
		this.textContent = text ?? '';
		this.children = []; this.handlers = new Map(); this.attrs = new Map();
		this.disabled = false; this.title = '';
	}
	append(...nodes) { for (const n of nodes) { if (n && typeof n === 'object') { this.children.push(n); n.parent = this; } } return this; }
	addEventListener(type, handler) { this.handlers.set(type, handler); }
	fire(type) { const h = this.handlers.get(type); if (h) h({ preventDefault() {} }); }
	setAttribute(k, v) { this.attrs.set(k, v); }
	get dataset() { if (!this._dataset) this._dataset = {}; return this._dataset; }
	replaceChildren(...nodes) { this.children = [...nodes]; }
	get text() { return this.textContent; }
	allText() {
		const own = this.textContent || '';
		return [own, ...this.children.flatMap(c => c.allText())].filter(Boolean).join(' ');
	}
}
const create = (tag, className, text) => new FakeElement(tag, className, text);

const exec = (over = {}) => ({
	id: 'uexec-1', status: 'passed', modes: ['qa', 'sqa'],
	targets: [{ url: 'https://a.test/', siteOrigin: 'https://a.test', status: 'passed' }],
	children: [
		{ mode: 'qa', runId: 'run-1', status: 'completed', engine: 'chromium', device: 'desktop', siteOrigin: 'https://a.test', durationMs: 120000 },
		{ mode: 'sqa', runId: 'run-2', status: 'failed', engine: 'firefox', device: 'iphone-15-pro', siteOrigin: 'https://a.test', durationMs: 65000, error: 'engine crashed' }
	],
	options: { browsers: ['chromium', 'firefox'], devices: ['desktop', 'iphone-15-pro'] },
	consolidatedReport: {
		budget: {
			targetMs: 420000, sumAllocatedMs: 420000, overcommitted: false,
			perChild: [
				{ mode: 'qa', siteOrigin: 'https://a.test', engine: 'chromium', device: 'desktop', allocatedMs: 210000, actualMs: 120000 },
				{ mode: 'sqa', siteOrigin: 'https://a.test', engine: 'firefox', device: 'iphone-15-pro', allocatedMs: 210000, actualMs: 65000 }
			]
		}
	},
	timeline: { kind: 'staged-timeline', version: 1, plannedChildren: 2, sites: [{ siteOrigin: 'https://a.test', stages: [{ status: 'completed' }, { status: 'completed' }] }] },
	durationMs: 185000,
	createdAt: '2026-12-15T10:00:00.000Z',
	updatedAt: '2026-12-15T10:03:05.000Z',
	...over
});

test('computeUnifiedExecutionList: null for non-array (surface not rendered)', () => {
	assert.equal(computeUnifiedExecutionList(null), null);
	assert.equal(computeUnifiedExecutionList(undefined), null);
});

test('computeUnifiedExecutionList: honest rows from real fields only', () => {
	const model = computeUnifiedExecutionList([exec()]);
	const row = model.rows[0];
	assert.equal(row.id, 'uexec-1');
	assert.equal(row.tone, 'passed');
	assert.deepEqual(row.hosts, ['a.test']);
	assert.deepEqual(row.modes, ['qa', 'sqa']);
	assert.equal(row.childCount, 2);
	assert.deepEqual(row.browsers, ['chromium', 'firefox']);
	assert.deepEqual(row.devices, ['desktop', 'iphone-15-pro']);
	assert.equal(row.hasBudget, true);
	assert.equal(row.durationMs, 185000);
});

test('computeUnifiedExecutionList: absent options degrade to null, never fabricated', () => {
	const model = computeUnifiedExecutionList([exec({ options: {} })]);
	assert.equal(model.rows[0].browsers, null);
	assert.equal(model.rows[0].devices, null);
	assert.equal(model.rows[0].hasBudget, true, 'budget rides consolidatedReport, not options');
	const noBudget = computeUnifiedExecutionList([exec({ consolidatedReport: null })]);
	assert.equal(noBudget.rows[0].hasBudget, false);
});

test('computeUnifiedExecutionDetail: sites, children, budget, timeline', () => {
	const model = computeUnifiedExecutionDetail(exec());
	assert.equal(model.id, 'uexec-1');
	assert.equal(model.sites.length, 1);
	const site = model.sites[0];
	assert.equal(site.host, 'a.test');
	assert.equal(site.status, 'passed');
	assert.equal(site.children.length, 2);
	assert.equal(site.children[0].engine, 'chromium');
	assert.equal(site.children[1].device, 'iphone-15-pro');
	assert.equal(site.children[1].error, 'engine crashed');
	assert.ok(model.budget);
	assert.equal(model.budget.targetMs, 420000);
	assert.equal(model.budget.perChild.length, 2);
	assert.equal(model.budget.perChild[1].actualMs, 65000);
	assert.ok(model.timeline);
	assert.equal(model.durationMs, 185000);
});

test('computeUnifiedExecutionDetail: null for bad record', () => {
	assert.equal(computeUnifiedExecutionDetail(null), null);
	assert.equal(computeUnifiedExecutionDetail('x'), null);
});

test('computeUnifiedExecutionDetail: child with unknown siteOrigin still surfaces (never dropped)', () => {
	const model = computeUnifiedExecutionDetail(exec({
		children: [exec().children[0], { ...exec().children[1], siteOrigin: 'https://other.test' }],
		targets: [exec().targets[0]]
	}));
	assert.equal(model.sites.length, 2);
	assert.ok(model.sites.some(site => site.siteOrigin === 'https://other.test'));
});

test('computeUnifiedExecutionDetail: no budget → null budget (honest, not zero-filled)', () => {
	const model = computeUnifiedExecutionDetail(exec({ consolidatedReport: null }));
	assert.equal(model.budget, null);
});

test('computeUnifiedExecutionDetail: 8-ladder tones map honestly', () => {
	for (const [status, tone] of [['pending', 'queued'], ['running', 'running'], ['blocked', 'blocked'], ['cancelled', 'cancelled'], ['skipped', 'skipped'], ['error', 'failed'], ['failed', 'failed']]) {
		assert.equal(computeUnifiedExecutionDetail(exec({ status })).tone, tone);
	}
});

test('appendUnifiedExecutionRow: renders real fields, Open wired', () => {
	const list = create('ul', 'qe-run-list');
	let opened = null;
	const li = appendUnifiedExecutionRow(list, create, computeUnifiedExecutionList([exec()]).rows[0], { onOpen: id => { opened = id; } });
	assert.equal(li.dataset.executionId, 'uexec-1');
	const text = list.allText();
	assert.match(text, /passed/);
	assert.match(text, /a\.test/);
	assert.match(text, /qa\+sqa/);
	assert.match(text, /2 children/);
	const button = li.children.find(c => c.tag === 'button');
	button.fire('click');
	assert.equal(opened, 'uexec-1');
});

test('appendUnifiedExecutionCard: summary, sites table, budget, timeline note', () => {
	const root = create('section', 'qe-card');
	appendUnifiedExecutionCard(root, create, computeUnifiedExecutionDetail(exec()), {});
	const text = root.allText();
	assert.match(text, /Unified execution/);
	assert.match(text, /a\.test — passed/);
	assert.match(text, /Chromium/);
	assert.match(text, /iphone-15-pro/);
	assert.match(text, /Firefox/);
	assert.match(text, /Budget/);
	assert.match(text, /Target/);
	assert.match(text, /no/); // overcommitted: no
	assert.match(text, /Timeline: 2\/2 stages completed/);
	// child error surfaces in notes
	assert.match(text, /engine crashed/);
});

test('appendUnifiedExecutionCard: absent budget → honest note, no table', () => {
	const root = create('section', 'qe-card');
	appendUnifiedExecutionCard(root, create, computeUnifiedExecutionDetail(exec({ consolidatedReport: null })), {});
	assert.match(root.allText(), /No budget block/);
});

test('appendUnifiedExecutionCard: action buttons honest availability', () => {
	// finished parent: cancel disabled, retry enabled
	const root = create('section', 'qe-card');
	let retried = null, cancelled = null, exported = null;
	appendUnifiedExecutionCard(root, create, computeUnifiedExecutionDetail(exec()), {
		onCancel: id => { cancelled = id; },
		onRetry: id => { retried = id; },
		onExport: id => { exported = id; }
	});
	const buttons = root.children.flatMap(c => c.tag === 'div' && c.className.includes('qe-exec-actions') ? c.children : []);
	const cancel = buttons.find(b => /Cancel/.test(b.textContent));
	const retry = buttons.find(b => /Retry/.test(b.textContent));
	const download = buttons.find(b => /report\.json/.test(b.textContent));
	assert.ok(cancel.disabled, 'finished parent cannot be cancelled');
	assert.ok(!retry.disabled, 'finished parent can be retried');
	cancel.fire('click'); retry.fire('click'); download.fire('click');
	// The shim fires handlers even for disabled buttons (a real browser
	// suppresses them); the honest-availability contract is the disabled
	// flag itself, asserted above.
	assert.equal(cancelled, 'uexec-1', 'wiring present; disabled flag is the honest gate');
	assert.equal(retried, 'uexec-1');
	assert.equal(exported, 'uexec-1');
});

test('appendUnifiedExecutionCard: running parent — cancel enabled, retry disabled', () => {
	const root = create('section', 'qe-card');
	appendUnifiedExecutionCard(root, create, computeUnifiedExecutionDetail(exec({ status: 'running', children: [], consolidatedReport: null, timeline: null })), {
		onCancel: () => {}, onRetry: () => {}
	});
	const buttons = root.children.flatMap(c => c.tag === 'div' && c.className.includes('qe-exec-actions') ? c.children : []);
	const cancel = buttons.find(b => /Cancel/.test(b.textContent));
	const retry = buttons.find(b => /Retry/.test(b.textContent));
	assert.ok(!cancel.disabled, 'running parent can be cancelled');
	assert.ok(retry.disabled, 'running parent cannot be retried');
});

test('appendUnifiedExecutionCard: child rows link to their own run (never fabricated findings)', () => {
	const root = create('section', 'qe-card');
	let openedChild = null;
	appendUnifiedExecutionCard(root, create, computeUnifiedExecutionDetail(exec()), {
		onOpenChild: runId => { openedChild = runId; }
	});
	const buttons = [];
	const walk = node => { if (node.tag === 'button') buttons.push(node); node.children.forEach(walk); };
	root.children.forEach(walk);
	const openRun = buttons.find(b => b.textContent === 'Open');
	assert.ok(openRun, 'per-child Open button rendered');
	openRun.fire('click');
	assert.equal(openedChild, 'run-1');
	// The card never renders fabricated findings — only links.
	assert.doesNotMatch(root.allText(), /findings/i);
});
