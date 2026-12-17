import test from 'node:test';
import assert from 'node:assert/strict';
import { dynamicClassLabel, dynamicSummaryLines, dynamicFindingLines, appendDynamicCard } from './dynamicFindingsView.js';

function makeCreate() {
	const doc = {
		createElement(tag) {
			const node = {
				tagName: tag, children: [], className: '', _text: '',
				set textContent(v) { this._text = String(v); this.children = []; },
				get textContent() { return this.children.map(c => c.textContent).join('') || this._text; },
				append(...nodes) { for (const n of nodes) { if (typeof n === 'string') this._text += n; else this.children.push(n); } },
			};
			return node;
		},
	};
	return (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
}

const sampleReport = {
	title: 'Dynamic Behavior Report',
	overallStatus: 'completed',
	summary: {
		totalTests: 2, completedCycles: 2, failedCycles: 0, skippedCycles: 0,
		totalDomChanges: 21, totalEvents: 10, delayedRenderingEvents: 2,
		loadingFailures: 1, animationFailures: 0, spaNavigations: 1,
		layoutShiftEntries: 0, layoutStabilitySamples: 8, skeletonScreens: 2,
		lazyCandidates: 3, componentsDetected: 4, findings: 2,
	},
	classCounts: { 'Expected Dynamic Change': 3, 'Stuck Loading Indicator': 1, 'Animation Defect': 1 },
	findings: [
		{ fingerprint: 'fp-1', title: 'Loading indicator stuck', severity: 'High', classification: 'Stuck Loading Indicator', findingLifecycle: 'Verified Defect', occurrences: 2 },
		{ fingerprint: 'fp-2', title: 'Dropdown never closed', severity: 'Medium', classification: 'Animation Defect', findingLifecycle: 'Detected' },
	],
};

test('dynamicClassLabel maps the 15-category vocabulary', () => {
	assert.equal(dynamicClassLabel('Stuck Loading Indicator'), 'Stuck loading indicator');
	assert.equal(dynamicClassLabel('Unexpected Element Disappearance'), 'Unexpected disappearance');
	assert.equal(dynamicClassLabel('Unsupported/Not Tested'), 'Unsupported / not tested');
	assert.equal(dynamicClassLabel('Brand New Class'), 'Brand New Class');
	assert.equal(dynamicClassLabel(null), 'Dynamic');
});

test('dynamicSummaryLines shows only non-zero stats with labels', () => {
	const lines = dynamicSummaryLines(sampleReport);
	const text = lines.join(' · ');
	assert.match(text, /2 total tests/);
	assert.match(text, /21 total DOM changes/);
	assert.match(text, /1 loading failures/);
	assert.match(text, /8 layout stability samples/);
	assert.doesNotMatch(text, /animation failures/, 'zero-valued stats are omitted');
	assert.doesNotMatch(text, /layout shift entries/, 'zero-valued stats are omitted');
});

test('dynamicFindingLines carry severity, class, lifecycle and occurrences', () => {
	const lines = dynamicFindingLines(sampleReport.findings[0]);
	assert.match(lines[0], /severity: High/);
	assert.match(lines[0], /Stuck loading indicator/);
	assert.match(lines[0], /lifecycle: Verified Defect/);
	assert.match(lines[0], /Loading indicator stuck/);
	assert.match(lines[1], /occurrences: 2/);
});

test('appendDynamicCard renders stats + classifications + findings; nothing when empty', () => {
	const create = makeCreate();
	const card = create('section', 'qe-card');
	const result = appendDynamicCard(card, create, { report: sampleReport }, { sessionId: 'sess-1' });
	assert.ok(result, 'card returned');
	const text = JSON.stringify(card.textContent);
	assert.match(text, /Dynamic DOM & animation findings/);
	assert.match(text, /Classifications/);
	assert.match(text, /2 Stuck loading indicator|1 Stuck loading indicator/);
	assert.match(text, /fp|Animation defect/);

	const emptyCard = create('section', 'qe-card');
	assert.equal(appendDynamicCard(emptyCard, create, { report: null }), undefined);
	assert.equal(appendDynamicCard(emptyCard, create, null), undefined);
	assert.equal(emptyCard.children.length, 0, 'no card content without a real report');
	const emptyStatsCard = create('section', 'qe-card');
	appendDynamicCard(emptyStatsCard, create, { report: { summary: {} } });
	assert.match(JSON.stringify(emptyStatsCard.textContent), /No recorded dynamic activity/, 'report with an empty summary shows the honest empty-stats line');
});
