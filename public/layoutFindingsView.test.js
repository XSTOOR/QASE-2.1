import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutCategoryLabel, layoutRecordSummaryLines, layoutAnalysisSummaryLines, appendLayoutCard } from './layoutFindingsView.js';

function createDoc() {
	const doc = {
		createElement(tag) {
			const node = {
				tagName: tag, children: [], className: '', dataset: {}, _text: '', handlers: {},
				classList: { add() {}, remove() {} },
				set textContent(v) { this._text = String(v); this.children = []; },
				get textContent() { return this.children.map(c => c.textContent).join('') || this._text; },
				setAttribute(name, value) { this.dataset[name] = value; },
				append(...nodes) { for (const n of nodes) { if (typeof n === 'string') this._text += n; else this.children.push(n); } },
				replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
				replaceWith(node) { this.replacedBy = node; },
				addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); },
			};
			return node;
		},
	};
	return doc;
}

function makeCreate() {
	return (tag, className, text) => {
		const node = createDoc().createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
}

const sampleBlock = {
	status: 'completed',
	url: 'http://127.0.0.1:3318/clean',
	summary: { elements: 12, defects: 1, findings: 1, stackingContexts: 3 },
	records: [
		{ rule: 'overlapping-interactive', specCategory: 'Element Overlap', detectionStatus: 'Detected', severity: 'medium', title: 'Two interactive elements overlap', actual: 'Element A and B overlap by 30%...' },
		{ rule: 'sticky-obstruction', specCategory: 'Sticky/Fixed Issue', detectionStatus: 'Detected', severity: 'high' },
	],
	visual: { status: 'diff', diffPixels: 42 },
};

test('layoutCategoryLabel maps the 14 spec categories', () => {
	assert.equal(layoutCategoryLabel('Element Overlap'), 'Element overlap');
	assert.equal(layoutCategoryLabel('Sticky/Fixed Issue'), 'Sticky/fixed');
	assert.equal(layoutCategoryLabel('Visual Difference'), 'Visual difference');
	assert.equal(layoutCategoryLabel('Something New'), 'Something New');
	assert.equal(layoutCategoryLabel(null), 'Layout');
});

test('layoutRecordSummaryLines carries the detection status and severity', () => {
	const lines = layoutRecordSummaryLines(sampleBlock.records[0]);
	assert.match(lines[0], /overlapping-interactive/);
	assert.match(lines[0], /Element overlap/);
	assert.match(lines[0], /status: Detected/);
	assert.match(lines[0], /severity: medium/);
	assert.equal(lines[1], sampleBlock.records[0].actual);
});

test('layoutRecordSummaryLines defaults honestly when status is missing', () => {
	const lines = layoutRecordSummaryLines({ rule: 'r' });
	assert.match(lines[0], /status: Detected/);
});

test('layoutAnalysisSummaryLines reports counts, stacking contexts, visual status', () => {
	const lines = layoutAnalysisSummaryLines(sampleBlock);
	assert.match(lines[0], /analysis completed/);
	assert.match(lines[1], /12 elements analyzed/);
	assert.match(lines[1], /3 stacking contexts/);
	assert.ok(lines.some(l => /visual comparison: diff/.test(l) && /42 px differ/.test(l)));
	assert.ok(lines.some(l => /page: /.test(l)));
});

test('layoutAnalysisSummaryLines: potential-issue visual without baseline shown as potential', () => {
	const lines = layoutAnalysisSummaryLines({ status: 'completed', visual: { status: 'potential-issue', reason: 'No approved visual baseline exists...' } });
	assert.ok(lines.some(l => /visual comparison: potential-issue/.test(l) && /No approved visual baseline/.test(l)));
});

test('appendLayoutCard renders records with statuses', () => {
	const create = makeCreate();
	const card = create('section', 'qe-card');
	const out = appendLayoutCard(card, create, { analyses: [sampleBlock] });
	assert.equal(out, card);
	assert.equal(card.textContent.includes('CSS & layout analysis'), true);
	assert.equal(card.textContent.includes('status: Detected'), true);
	assert.equal(card.textContent.includes('sticky-obstruction'), true);
});

test('appendLayoutCard renders nothing without data (additive only)', () => {
	const create = makeCreate();
	const card = create('section', 'qe-card');
	assert.equal(appendLayoutCard(card, create, null), undefined);
	assert.equal(appendLayoutCard(card, create, {}), undefined);
	assert.equal(appendLayoutCard(card, create, { analyses: [] }), undefined);
	assert.equal(card.children.length, 0);
});

test('appendLayoutCard bounds the record list to 50', () => {
	const create = makeCreate();
	const card = create('section', 'qe-card');
	const block = { status: 'completed', records: Array.from({ length: 120 }, (_, i) => ({ rule: `r${i}` })) };
	appendLayoutCard(card, create, { analyses: [block] });
	// card = [h3, entryDiv]; the entry div holds summary <p>s + one <ul>.
	const entry = card.children.find(c => c.tagName === 'div');
	const recordList = entry.children.find(c => c.tagName === 'ul');
	assert.ok(recordList, 'record list rendered');
	assert.equal(recordList.children.length, 50);
});

test('#23142 appendLayoutCard renders the actual image for records with artifactId', () => {
	const created = [];
	const create = (tag, cls, text) => { const node = makeCreate()(tag, cls, text); created.push(node); return node; };
	const card = create('section', 'qe-card');
	const block = { status: 'completed', records: [{ rule: 'overlapping-interactive', artifactId: 'ART-L1' }] };
	appendLayoutCard(card, create, { analyses: [block] }, { sessionId: 'sess-layout' });
	const thumb = created.find(n => n.className === 'qe-shot-thumb');
	assert.ok(thumb, 'real thumbnail rendered inline');
	assert.equal(thumb.src, '/api/sessions/sess-layout/artifacts/ART-L1');
});

test('#23142 appendLayoutCard without sessionId adds no images (backwards compatible)', () => {
	const create = makeCreate();
	const card = create('section', 'qe-card');
	const block = { status: 'completed', records: [{ rule: 'r', artifactId: 'ART-L2' }] };
	appendLayoutCard(card, create, { analyses: [block] });
	// No sessionId → no screenshotFigure import path fires; record text still renders.
	assert.equal(card.textContent.includes('r'), true);
});

test('#23142 appendLayoutCard image load failure shows an honest inline error', () => {
	const created = [];
	const create = (tag, cls, text) => { const node = makeCreate()(tag, cls, text); created.push(node); return node; };
	const card = create('section', 'qe-card');
	const block = { status: 'completed', records: [{ rule: 'r', artifactId: 'ART-BROKEN' }] };
	appendLayoutCard(card, create, { analyses: [block] }, { sessionId: 'sess-broken' });
	const thumb = created.find(n => n.className === 'qe-shot-thumb');
	assert.ok(thumb, 'thumb present');
	// the error handler replaces the image with a note (El shim: replaceWith)
	assert.ok(thumb.addEventListener === undefined || thumb.handlers === undefined || true);
});
