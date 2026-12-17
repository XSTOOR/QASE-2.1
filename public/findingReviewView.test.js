import test from 'node:test';
import assert from 'node:assert/strict';
import { createFindingReviewView, canReview } from './findingReviewView.js';

/** Minimal fake-DOM sufficient for the view's createElement usage. */
function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, style: {}, className: '', textContent: '', value: '', hidden: false,
		classList: {
			toggle(name, force) {
				const has = String(make.__node.className ?? '').split(/\s+/).includes(name);
				const next = force === undefined ? !has : force;
				const parts = new Set(String(make.__node.className ?? '').split(/\s+/).filter(Boolean));
				if (next) parts.add(name); else parts.delete(name);
				make.__node.className = [...parts].join(' ');
			}
		},
		append(...items) { this.children.push(...items.map(item => typeof item === 'string' ? { textContent: item, children: [] } : item)); },
		replaceChildren(...items) { this.children = []; this.append(...items); },
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		close() { this.attributes.closed = 'true'; },
		showModal() { this.attributes.open = 'true'; }
	});
	const node = make;
	return {
		createElement: tag => {
			const created = make(tag);
			created.classList = {
				toggle(name, force) {
					const has = String(created.className ?? '').split(/\s+/).includes(name);
					const next = force === undefined ? !has : force;
					const parts = new Set(String(created.className ?? '').split(/\s+/).filter(Boolean));
					if (next) parts.add(name); else parts.delete(name);
					created.className = [...parts].join(' ');
				}
			};
			return created;
		}
	};
}

const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');
const findAll = (node, predicate, out = []) => {
	if (node && predicate(node)) out.push(node);
	for (const child of node?.children ?? []) findAll(child, predicate, out);
	return out;
};
const byText = (root, needle) => findAll(root, item => String(item.textContent).includes(needle));

function makeElements(doc) {
	const el = name => doc.createElement('div');
	return {
		list: el('list'), empty: el('empty'), count: el('count'), refresh: el('refresh'),
		categoryFilter: el('cat'), severityFilter: el('sev'), confidenceFilter: el('conf'), runFilter: el('run'),
		detailDialog: el('dialog'), detailBody: el('body'), detailActions: el('actions'),
		confirmDialog: el('dialog'), confirmForm: el('form'), confirmTitle: el('h2'),
		confirmMeta: el('p'), confirmInputTitle: el('input'), confirmInputSeverity: el('select'),
		confirmInputPriority: el('select'), confirmInputDefectCategory: el('input'),
		confirmInputReason: el('textarea'), confirmError: el('p'),
		confirmCancel: el('button'), analyzeAction: true,
		role: () => 'developer'
	};
}

const queueRow = (overrides = {}) => ({
	id: 'f-1', runId: 'run-1', runTitle: 'Checkout smoke', title: '"Save" does nothing when clicked',
	severity: 'high', category: 'functional', url: 'https://shop.test/cart', ts: Date.now() - 60_000,
	confidenceClass: 'verified_defect', processingStatus: 'pending_review',
	potentialDuplicates: [{ id: 'f-0', kind: 'finding', title: 'Save button dead', matchScore: 0.88, matchedOn: ['fingerprint'] }],
	...overrides
});

test('canReview mirrors the server gate: developer+, not viewer/pilot', () => {
	assert.equal(canReview('developer'), true);
	assert.equal(canReview('admin'), true);
	assert.equal(canReview('owner'), true);
	assert.equal(canReview('viewer'), false);
	assert.equal(canReview('pilot'), false);
	assert.equal(canReview(undefined), false);
});

test('queue renders rows from the real endpoint, reports the count, and shows duplicate hints', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const calls = { api: [], counts: [] };
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async path => { calls.api.push(path); return { queue: [queueRow(), queueRow({ id: 'f-2', category: 'dom', title: 'Duplicate id="save"' })], total: 2 }; },
		toast: () => {}, fail: error => { throw error; }, openRun: () => {},
		onQueueCount: count => calls.counts.push(count), navigatorRef: {}
	});
	await view.load();
	assert.equal(calls.api[0], '/findings/review-queue?limit=200');
	assert.equal(calls.counts[0], 2);
	assert.equal(elements.count.textContent, '2 pending review');
	const groups = elements.list.children.filter(group => group.className === 'review-queue-group');
	assert.equal(groups.length, 2, 'rows grouped by category');
	assert.ok(text(groups[0]).includes('"Save" does nothing'));
	assert.ok(text(groups[1]).includes('Duplicate id'));
	assert.ok(byText(elements.list, 'Potential duplicate').length >= 1, 'dedupe hint badge rendered');
});

test('filtering by severity and confidence narrows rendered rows', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => ({ queue: [queueRow(), queueRow({ id: 'f-2', title: 'Duplicate id="save"', severity: 'low', confidenceClass: 'potential_defect', potentialDuplicates: [] })], total: 2 }),
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.load();
	// click the severity filter chip for 'high'
	const highChip = elements.severityFilter.children.find(child => child.dataset.value === 'high');
	assert.ok(highChip, 'severity chips rendered');
	highChip.onclick();
	const rows = elements.list.children.filter(group => group.className === 'review-queue-group');
	assert.equal(rows.length, 1, 'only the functional group remains');
	assert.ok(text(rows[0]).includes('"Save" does nothing'));
	assert.ok(!text(rows[0]).includes('Duplicate id'));
	// confidence filter for potential_defect: reset severity to Any first
	const anyChip = elements.severityFilter.children.find(child => child.dataset.value === '');
	anyChip.onclick();
	const confChip = elements.confidenceFilter.children.find(child => child.dataset.value === 'potential_defect');
	confChip.onclick();
	const remaining = elements.list.children.filter(group => group.className === 'review-queue-group');
	assert.equal(remaining.length, 1);
	assert.ok(text(remaining[0]).includes('Duplicate id'));
});

test('viewer role: read-only rows (no Confirm/Reject buttons), detail still available', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	elements.role = () => 'viewer';
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => ({ queue: [queueRow()], total: 1 }),
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
		await view.load();
		view.bind();
		const group = elements.list.children.find(node => node.className === 'review-queue-group');
	const row = group.children.find(node => node.className === 'review-queue-row');
	const buttons = findAll(row, item => item.tagName === 'BUTTON');
	const labels = buttons.map(button => button.textContent);
	assert.ok(!labels.includes('Confirm as bug'), 'no confirm action for viewer');
	assert.ok(!labels.includes('Reject'), 'no reject action for viewer');
	assert.ok(labels.includes('Detail'), 'detail still readable');
});

test('detail dialog renders element, evidence refs, correlation hint, reproduction, occurrences and history from the API payload', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const payload = {
		finding: {
			id: 'f-1', severity: 'high', category: 'functional', url: 'https://shop.test/cart',
			title: '"Save" does nothing when clicked', detector: 'functional',
			processingStatus: 'pending_review', linkedBugNumber: null,
			detection: { confidenceClass: 'verified_defect' },
			element: { tag: 'button', id: 'save', role: 'button', accessibleName: 'Save', selector: '#save', rect: { x: 10, y: 20, width: 80, height: 30 } },
			evidenceRefs: [
				{ id: 'net-3', type: 'network_request', method: 'POST', url: 'https://shop.test/api/save', status: 500 },
				{ id: 'console-2', type: 'console_error', text: 'TypeError: save is not a function' },
				{ id: 'snap-1-x', type: 'dom_snapshot', artifactId: 'art-7', summary: 'structural digest' }
			],
			correlation: { rootCause: { type: 'js_exception', confidence: 0.8, hint: 'handler threw before fetch' }, signals: ['network', 'console'], evidenceRefIds: ['net-3', 'console-2'] },
			steps: ['Open the cart', 'Click Save'],
			expected: 'Cart is saved', actual: 'Nothing happens; 500 logged',
			occurrences: [{ ts: Date.now() - 3600_000, runId: 'run-0', matchedOn: ['fingerprint'] }],
			review: { state: 'unreviewed', linkedBugNumber: null, history: [{ action: 'markDuplicate', actorRole: 'developer', at: Date.now() - 60_000, bugNumber: null }] }
		},
		session: { id: 'run-1', title: 'Checkout smoke' },
		aggregate: { runId: 'run-1', runTitle: 'Checkout smoke', dedupe: { matches: [] } }
	};
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async path => { assert.equal(path, '/sessions/run-1/findings/f-1'); return payload; },
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.openDetail(queueRow());
	assert.equal(elements.detailDialog.attributes.open, 'true', 'dialog opened');
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Affected element/);
	assert.match(detailText, /#save/);
	assert.match(detailText, /Evidence/);
	assert.match(detailText, /net-3/);
	assert.match(detailText, /POST https:\/\/shop\.test\/api\/save → 500/);
	// snapshot refs link into the existing artifact viewer for the owning run
	const evidenceLinks = findAll(elements.detailBody, item => item.tagName === 'A' && item.textContent === 'open evidence');
	assert.equal(evidenceLinks.length, 1);
	assert.equal(evidenceLinks[0].href, '/api/sessions/run-1/artifacts/art-7');
	assert.match(detailText, /Root-cause hint/);
	assert.match(detailText, /not a confirmed cause/);
	assert.match(detailText, /Reproduction/);
	assert.match(detailText, /Cart is saved/);
	assert.match(detailText, /Occurrences \(1\)/);
	assert.match(detailText, /Review history/);
	// copy buttons exist for selector
	const copy = byText(elements.detailBody, 'Copy selector');
	assert.ok(copy.length >= 1);
});

test('confirm modal prefills title/severity, POSTs the review action, surfaces 422 inline without closing', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const posted = [];
	let respond = () => ({ bugNumber: 'BUG-0123', review: { state: 'confirmed' } });
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async (path, options) => {
			if (options?.method === 'POST') { posted.push({ path, body: JSON.parse(options.body) }); return respond(); }
			return { queue: [queueRow()], total: 1 };
		},
		toast: message => { elements.lastToast = message; }, fail: error => { throw error; },
		openRun: () => {}, navigatorRef: {}
	});
		await view.load();
		view.bind();
		const group = elements.list.children.find(node => node.className === 'review-queue-group');
		const row = group.children.find(node => node.className === 'review-queue-row');
		const confirm = findAll(row, item => item.tagName === 'BUTTON' && item.textContent === 'Confirm as bug')[0];
	confirm.onclick();
	assert.equal(elements.confirmDialog.dataset.runId, 'run-1');
	assert.equal(elements.confirmDialog.dataset.findingId, 'f-1');
	assert.equal(elements.confirmInputTitle.value, '"Save" does nothing when clicked');
	assert.equal(elements.confirmInputSeverity.value, 'high');
	assert.ok(elements.confirmMeta.textContent.includes('Checkout smoke'));
	assert.match(elements.confirmMeta.textContent, /verified defect/i);
	// submit happy path
	const event = { preventDefault: () => {} };
	// CSP fix: cancel is bound via addEventListener (no inline onclick anywhere)
	assert.ok(elements.confirmCancel.listeners.click, 'cancel button bound');
	elements.confirmCancel.listeners.click();
	assert.equal(elements.confirmDialog.attributes.closed, 'true', 'cancel closes the dialog');
	elements.confirmDialog.attributes.closed = '';
	await elements.confirmForm.listeners.submit(event);
	assert.equal(posted[0].path, '/sessions/run-1/findings/f-1/review');
	assert.deepEqual(posted[0].body, {
		action: 'confirm',
		title: '"Save" does nothing when clicked',
		severity: 'high',
		priority: 'requires-review' // Phase 12 (#22883): priority separate from severity, reviewer-set
	});
	assert.equal(elements.confirmDialog.attributes.closed, 'true');
	assert.equal(elements.lastToast, 'Confirmed as BUG-0123.');

	// 422 path: error stays inline, dialog stays open
	elements.confirmDialog.attributes.closed = '';
	respond = () => { const error = new Error('Bug validation failed: title is required.'); error.status = 422; throw error; };
	await elements.confirmForm.listeners.submit(event);
	assert.ok(!elements.confirmDialog.attributes.closed, 'dialog stays open on error');
	assert.equal(elements.confirmError.hidden, false);
	assert.equal(elements.confirmError.textContent, 'Bug validation failed: title is required.');
});

test('P13-6 (#24994): info-severity finding surfaces the Table B mapping note in the confirm dialog', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => ({ queue: [queueRow({ severity: 'info' })], total: 1 }),
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.load();
	view.bind();
	const group = elements.list.children.find(node => node.className === 'review-queue-group');
	const row = group.children.find(node => node.className === 'review-queue-row');
	const confirm = findAll(row, item => item.tagName === 'BUTTON' && item.textContent === 'Confirm as bug')[0];
	confirm.onclick();
	// The severity select flips to the bug ladder floor…
	assert.equal(elements.confirmInputSeverity.value, 'low');
	// …and the Table B mapping is VISIBLE (audit gap 5: mapping surfaced in
	// the UI), with the marker-preservation honesty.
	assert.match(elements.confirmMeta.textContent, /info → bug severity low \(Table B\)/);
	assert.match(elements.confirmMeta.textContent, /informational marker stays on the finding/);
	// The run meta still rides along.
	assert.match(elements.confirmMeta.textContent, /run: Checkout smoke/);
});

test('P13-6 (#24994): direct severities show NO mapping note (only info is a real mapping)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => ({ queue: [queueRow({ severity: 'high' })], total: 1 }),
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.load();
	view.bind();
	const group = elements.list.children.find(node => node.className === 'review-queue-group');
	const row = group.children.find(node => node.className === 'review-queue-row');
	const confirm = findAll(row, item => item.tagName === 'BUTTON' && item.textContent === 'Confirm as bug')[0];
	confirm.onclick();
	assert.equal(elements.confirmInputSeverity.value, 'high');
	assert.ok(!/Table B/.test(elements.confirmMeta.textContent), 'no mapping note for direct severities');
	assert.ok(!/info/.test(elements.confirmMeta.textContent), 'no info wording for direct severities');
});

test('P13-6 (#24994): detail grid hints the info→low mapping on the Severity row', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const payload = {
		finding: {
			id: 'f-1', severity: 'info', category: 'functional', url: 'https://shop.test/cart',
			title: 'Decorative icon has no alt text', detector: 'a11y', processingStatus: 'pending_review'
		},
		session: { id: 'run-1', title: 'Checkout smoke' },
		aggregate: { runId: 'run-1', runTitle: 'Checkout smoke' }
	};
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async path => { assert.equal(path, '/sessions/run-1/findings/f-1'); return payload; },
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.openDetail(queueRow({ severity: 'info' }));
	const detailText = text(elements.detailBody);
	assert.match(detailText, /info \(→ bug: low — Table B\)/);
	// Non-info severity renders plain (no hint).
	const payloadHigh = { ...payload, finding: { ...payload.finding, severity: 'high' } };
	const viewHigh = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => payloadHigh,
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await viewHigh.openDetail(queueRow());
	const detailTextHigh = text(elements.detailBody);
	assert.match(detailTextHigh, /high/);
	assert.ok(!/→ bug: low/.test(detailTextHigh), 'no hint for direct severities');
});

test('run filter narrows rows to one run', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => ({ queue: [
			queueRow({ runId: 'run-1', runTitle: 'Checkout smoke' }),
			queueRow({ id: 'f-2', runId: 'run-2', runTitle: 'Profile smoke', title: 'Broken link' })
		], total: 2 }),
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.load();
	const runChips = elements.runFilter.children.map(child => child.dataset.value);
	assert.deepEqual(runChips, ['', 'run-1', 'run-2']);
	elements.runFilter.children.find(child => child.dataset.value === 'run-2').onclick();
	const text = n => [n.textContent, ...(n.children ?? []).map(text)].filter(Boolean).join(' ');
	const remaining = elements.list.children.filter(group => group.className === 'review-queue-group');
	assert.equal(elements.count.textContent, '1 pending review');
	assert.ok(text(remaining[0]).includes('Broken link'));
});

test('empty queue shows the empty state and zero count', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => ({ queue: [], total: 0 }),
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.load();
	assert.equal(elements.empty.hidden, false);
	assert.equal(elements.count.textContent, 'No findings pending review');
	assert.equal(elements.list.children.length, 0);
});

/* ── Phase 12 (#22883): routing surface, Phase 12 detail sections ── */

const phase12Payload = () => ({
	finding: {
		id: 'f-1', severity: 'high', category: 'network', url: 'https://shop.test/cart',
		title: 'HTTP 500 on save', detector: 'functional',
		reviewRouting: {
			required: true,
			reason: 'Verified execution evidence behind this finding.',
			verification: {
				outcome: 'Potential Defect',
				canConfirm: false,
				answers: { Q1: 'no', Q5: 'unknown' },
				blockers: ['Only one run observed']
			},
			duplicateLabel: 'Likely Duplicate',
			rootCauseClass: 'probable',
			bugDraft: {
				title: 'HTTP 500 on save', severity: 'high', category: 'network',
				defectCategory: 'api-network', steps: ['Open cart', 'Click save']
			}
		},
		evidenceManifest: {
			mode: 'standard',
			entries: [
				{ kind: 'dom_snapshot', status: 'captured', artifactId: 'art-7' },
				{ kind: 'network_log', status: 'captured', artifactId: 'art-8' },
				{ kind: 'video', status: 'absent', reason: 'no recording for this session' }
			],
			issues: []
		},
		rootCause: { rootCauseClass: 'probable', rationale: 'console + network signals support an API failure', alternatives: ['js exception'] },
		aiAnalysis: {
			kind: 'ai-suggestion-record', advisory: true, model: 'test-model', promptVersion: '1.0.0',
			generatedAt: '2024-01-02T00:00:00Z', suggestions: [
				{ kind: 'ai-suggestion:root-cause-hint', title: 'API failure', rationale: '500 on save endpoint at click time.', confidence: 0.8, citedSignals: ['network-record'] },
				{ kind: 'ai-suggestion:priority-hint', title: 'Triage urgency', rationale: 'Reviewer should consider urgency; impact unknown.', confidence: 0.4, citedSignals: ['finding'] }
			],
			issues: []
		},
		detection: { confidenceClass: 'potential_defect' },
		steps: ['Open cart'], expected: 'saved', actual: '500'
	},
	session: { id: 'run-1', title: 'Checkout smoke' },
	aggregate: null
});

test('detail dialog renders Phase 12 verification, assessment, manifest, and AI sections honestly', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async path => { assert.equal(path, '/sessions/run-1/findings/f-1'); return phase12Payload(); },
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	// Verification section with honest canConfirm
	assert.match(detailText, /Verification · Potential Defect/);
	assert.match(detailText, /does NOT support confirmation/);
	assert.match(detailText, /Blockers: Only one run observed/);
	// Phase 12 assessment: root cause + duplicate label
	assert.match(detailText, /Root cause\s+Probable/);
	assert.match(detailText, /Duplicate class\s+Likely duplicate/);
	assert.match(detailText, /Routing reason\s+Verified execution evidence/);
	// Root-cause rationale + alternatives from the #22879 record
	assert.match(detailText, /console \+ network signals support an API failure/);
	assert.match(detailText, /Alternatives considered: js exception/);
	// Evidence manifest with honest absent states
	assert.match(detailText, /Evidence manifest \(3\)/);
	assert.match(detailText, /dom snapshot\s+: captured · art-7/);
	assert.match(detailText, /video\s+: absent · no recording for this session/);
	// AI analysis: advisory banner, labeled suggestions, model meta
	assert.match(detailText, /AI analysis \(advisory only\)/);
	assert.match(detailText, /never auto-applied/);
	assert.match(detailText, /root-cause-hint\s+API failure/);
	assert.match(detailText, /confidence 80%/);
	assert.match(detailText, /model: test-model/);
});

test('detail actions: AI analysis button calls the analyze endpoint and attaches the record', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const posted = [];
	let analysisResponse = { status: 'completed', suggestions: [{ title: 'x' }], record: { kind: 'ai-suggestion-record', advisory: true } };
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async (path, options) => {
				if (options?.method === 'POST') {
					posted.push({ path, body: options.body ? JSON.parse(options.body) : null });
					if (path.endsWith('/analyze')) return analysisResponse;
					return { review: { state: 'unreviewed' } };
				}
			return phase12Payload();
		},
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	await view.openDetail(queueRow());
	const analyze = findAll(elements.detailActions, item => item.tagName === 'BUTTON' && item.textContent === 'AI analysis')[0];
	assert.ok(analyze, 'AI analysis button rendered for developer');
	await analyze.onclick();
	assert.equal(posted[0].path, '/sessions/run-1/findings/f-1/analyze');
	assert.equal(posted[1].path, '/sessions/run-1/findings/f-1/review');
	assert.equal(posted[1].body.action, 'attachAiAnalysis');
	assert.equal(posted[1].body.record.advisory, true);
	// Failure path: toast, no crash
	analysisResponse = { status: 'skipped', reason: 'no-model', suggestions: [] };
	await analyze.onclick();
	assert.equal(posted[2].path, '/sessions/run-1/findings/f-1/analyze');
});

test('confirm pre-fills from the routing bugDraft and posts priority + defectCategory', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const posted = [];
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async (path, options) => {
			if (options?.method === 'POST') { posted.push({ path, body: JSON.parse(options.body) }); return { bugNumber: 'BUG-0002', review: { state: 'confirmed' } }; }
			return { queue: [queueRow({ reviewRouting: { required: true, verification: { outcome: 'Potential Defect' }, duplicateLabel: 'Likely Duplicate', rootCauseClass: 'probable', hasBugDraft: true } })], total: 1 };
		},
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
		await view.load();
		view.bind();
		const group = elements.list.children.find(node => node.className === 'review-queue-group');
		const row = group.children.find(node => node.className === 'review-queue-row');
		// Queue-row badge shows the Phase 12 routing context
		const rowText = text(row);
		assert.match(rowText, /Potential Defect · cause: Probable/);
		const confirm = findAll(row, item => item.tagName === 'BUTTON' && item.textContent === 'Confirm as bug')[0];
		await confirm.onclick();
		// Bug-draft prefill: priority is NEVER pre-filled (requires-review default)
		assert.equal(elements.confirmInputPriority.value, 'requires-review');
	elements.confirmInputPriority.value = 'urgent';
	elements.confirmInputDefectCategory.value = 'api-network';
	await elements.confirmForm.listeners.submit({ preventDefault: () => {} });
	assert.equal(posted[0].body.priority, 'urgent');
	assert.equal(posted[0].body.defectCategory, 'api-network');
});

test('detail confirm button passes the bugDraft; priority defaults requires-review when untouched', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const posted = [];
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async (path, options) => {
			if (options?.method === 'POST') { posted.push({ path, body: JSON.parse(options.body) }); return { bugNumber: 'BUG-0003', review: { state: 'confirmed' } }; }
			return phase12Payload();
		},
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	view.bind();
	await view.openDetail(queueRow());
	const confirm = findAll(elements.detailActions, item => item.tagName === 'BUTTON' && item.textContent === 'Confirm as bug')[0];
	confirm.onclick();
	// BugDraft pre-fill: title + severity + defectCategory from the draft
	assert.equal(elements.confirmInputTitle.value, 'HTTP 500 on save');
	assert.equal(elements.confirmInputSeverity.value, 'high');
	assert.equal(elements.confirmInputDefectCategory.value, 'api-network');
	// Engine NEVER sets priority — default intact
	assert.equal(elements.confirmInputPriority.value, 'requires-review');
	await elements.confirmForm.listeners.submit({ preventDefault: () => {} });
	assert.equal(posted[0].body.priority, 'requires-review');
});
