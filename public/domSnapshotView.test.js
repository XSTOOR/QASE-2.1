import test from 'node:test';
import assert from 'node:assert/strict';
import { domSnapshotSummaryLines, domDiffSummaryLines, appendDomSnapshotCard, snapshotTimelineLabel } from './domSnapshotView.js';

function createDoc() {
	const doc = {
		createElement(tag) {
			const node = {
				tagName: tag, children: [], className: '', dataset: {}, _text: '',
				set textContent(v) { this._text = String(v); this.children = []; },
				get textContent() { return this.children.map(c => c.textContent).join('') || this._text; },
				setAttribute(name, value) { this.dataset[name] = value; },
				append(...nodes) { for (const n of nodes) { if (typeof n === 'string') this._text += n; else this.children.push(n); } },
				replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
			};
			return node;
		},
	};
	return doc;
}

function makeCard(root) {
	const create = (tag, className, text) => {
		const node = createDoc().createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
	const card = create('section', 'qe-card');
	appendDomSnapshotCard(card, create, { snapshots: sampleSnapshots(), diffs: sampleDiffs() }, { sessionId: 'run-1' });
	return card;
}

function sampleSnapshots() {
	return [
		{ snapshotId: 'S2', sequenceNumber: 2, snapshotStatus: 'completed', testStep: 'after click', pageUrl: 'https://x.test/page', byteSize: 2048, compressed: false, capturedAt: '2026-01-01T00:00:02Z' },
		{ snapshotId: 'S1', sequenceNumber: 1, snapshotStatus: 'completed', testStep: 'initial load', pageUrl: 'https://x.test/page', byteSize: 1024, compressed: true, capturedAt: '2026-01-01T00:00:01Z' },
	];
}

function sampleDiffs() {
	return [
		{ previousSnapshotId: 'S1', currentSnapshotId: 'S2', changeCounts: { total: 3, added: 1, removed: 0, 'state-change': 1 }, classificationCounts: { expected: 2, uncertain: 1 }, pageUrl: 'https://x.test/page', testStep: 'after click', createdAt: '2026-01-01T00:00:02Z' },
	];
}

// ---------------------------------------------------------------------------
// Summary line formatting (readable before/after counts)
// ---------------------------------------------------------------------------

test('diff summary line states each category count with the prior-vs-new shape', () => {
	const line = domDiffSummaryLines(sampleDiffs()[0]);
	assert.match(line[0], /3 changes detected/i);
	assert.ok(line.some(l => /added 1/i.test(l)));
	assert.ok(line.some(l => /state changes 1/i.test(l)));
	assert.ok(line.some(l => /2 expected/i.test(l)));
	assert.ok(line.some(l => /1 uncertain/i.test(l)));
});

test('diff summary line includes ambiguity and unchanged counts when present', () => {
	const diff = { ...sampleDiffs()[0], changeCounts: { total: 3, ambiguous: 2, unchanged: 12 } };
	const lines = domDiffSummaryLines(diff);
	assert.ok(lines.some(l => /2 ambiguous/i.test(l)));
	assert.ok(lines.some(l => /12 matched element/i.test(l)));
});

test('snapshot summary line formats the checkpoint timeline entry', () => {
	const lines = domSnapshotSummaryLines(sampleSnapshots()[0]);
	assert.match(lines[0], /after click/);
	assert.match(lines[0], /#2/);
});

test('timeline label renders the checkpoint name with sequence context', () => {
	assert.equal(snapshotTimelineLabel('initial'), 'Initial page load');
	assert.equal(snapshotTimelineLabel('after-action'), 'After interaction');
	assert.equal(snapshotTimelineLabel('before-action'), 'Before interaction');
	assert.equal(snapshotTimelineLabel('form-submit'), 'After form submission');
	assert.equal(snapshotTimelineLabel('spa-route'), 'After SPA route change');
	assert.equal(snapshotTimelineLabel('dynamic-wait'), 'After dynamic content wait');
	assert.equal(snapshotTimelineLabel('readiness'), 'After readiness');
	assert.equal(snapshotTimelineLabel('end-of-run'), 'End of test');
	assert.equal(snapshotTimelineLabel('checkpoint'), 'Explicit checkpoint');
	assert.equal(snapshotTimelineLabel(undefined), 'Snapshot');
});

// ---------------------------------------------------------------------------
// Card rendering
// ---------------------------------------------------------------------------

test('the card renders a snapshot history timeline and diff sections', () => {
	const card = makeCard();
	const text = card.textContent;
	assert.match(text, /DOM snapshots/i);
	assert.match(text, /after click/);
	assert.match(text, /initial load/i);
	assert.match(text, /2 snapshots? stored/i);
});

test('the card shows the before/after pair ids for each diff', () => {
	const card = makeCard();
	assert.match(card.textContent, /S1 → S2/);
});

test('the card states honest empty state when nothing was captured', () => {
	const create = (tag, className, text) => { const n = createDoc().createElement(tag); if (className) n.className = className; if (text != null) n.textContent = text; return n; };
	const card = create('section', 'qe-card');
	appendDomSnapshotCard(card, create, { snapshots: [], diffs: [] }, { sessionId: 'run-1' });
	assert.match(card.textContent, /No DOM snapshots were stored/i);
});

test('the card does not render when the data is absent entirely', () => {
	const create = (tag, className, text) => { const n = createDoc().createElement(tag); if (className) n.className = className; if (text != null) n.textContent = text; return n; };
	const card = create('section', 'qe-card');
	const result = appendDomSnapshotCard(card, create, null);
	assert.equal(result, undefined);
	assert.equal(card.children.length, 0);
});

test('diff rows mark low-confidence/ambiguous changes honestly, never as confirmed', () => {
	const diffs = [{ ...sampleDiffs()[0], changeCounts: { total: 4, ambiguous: 3, uncertain: 3 } }];
	const create = (tag, className, text) => { const n = createDoc().createElement(tag); if (className) n.className = className; if (text != null) n.textContent = text; return n; };
	const card = create('section', 'qe-card');
	appendDomSnapshotCard(card, create, { snapshots: sampleSnapshots(), diffs });
	assert.match(card.textContent, /3 ambiguous match/i);
});

test('payload fetch URL points at the phase 05.5 REST surface', () => {
	const create = (tag, className, text) => { const n = createDoc().createElement(tag); if (className) n.className = className; if (text != null) n.textContent = text; return n; };
	const card = create('section', 'qe-card');
	appendDomSnapshotCard(card, create, { snapshots: sampleSnapshots(), diffs: sampleDiffs() }, { sessionId: 'run-9' });
	// links carry the REST path shape
	const links = [];
	const walk = node => {
		if (node.tagName === 'a') links.push(node);
		for (const child of node.children ?? []) walk(child);
	};
	for (const child of card.children) walk(child);
	const hrefs = links.map(l => l.href).filter(Boolean);
	assert.ok(hrefs.some(href => /\/api\/sessions\/run-9\/dom-(snapshots|diffs)/.test(href)), JSON.stringify(hrefs));
});
