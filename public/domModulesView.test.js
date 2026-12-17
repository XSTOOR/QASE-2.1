import test from 'node:test';
import assert from 'node:assert/strict';
import { appendDomModulesCard } from '../public/domModulesView.js';

// Minimal DOM stub: appendDomModulesCard uses document.createElement only.
function stubDocument() {
	const element = (tag) => ({
		tagName: tag,
		className: '',
		textContent: '',
		children: [],
		dataset: {},
		appendChild(child) { this.children.push(child); return child; },
		append(...nodes) { for (const n of nodes) this.children.push(n); },
		set classList(v) { throw new Error('classList not stubbed'); }
	});
	globalThis.document = {
		createElement: (tag) => {
			const el = element(tag);
			el.appendChild = (child) => { el.children.push(child); return child; };
			return el;
		}
	};
	return globalThis.document;
}

test('appendDomModulesCard renders nothing without DOM Intelligence data', () => {
	stubDocument();
	const root = { children: [], appendChild(child) { this.children.push(child); }, append(...n) { this.children.push(...n); } };
	appendDomModulesCard(root, () => {}, undefined, {});
	appendDomModulesCard(root, () => {}, { modules: [] }, {});
	assert.equal(root.children.length, 0);
});

test('appendDomModulesCard renders module rows with ACTUAL counts and no invented percentages', () => {
	stubDocument();
	const root = { children: [], appendChild(child) { this.children.push(child); }, append(...n) { this.children.push(...n); } };
	appendDomModulesCard(root, null, {
		modules: [
			{ id: 'snapshot', status: 'completed', checks: null, findings: 2 },
			{ id: 'accessibility', status: 'completed', checks: { total: 24, passed: 20, failed: 4, skipped: 0 }, findings: 4 },
			{ id: 'functional', status: 'running', checks: null, findings: 0 }
		]
	}, { live: true });
	const html = JSON.stringify(root.children);
	assert.match(html, /DOM Engine Modules \(2\/3\)/);
	assert.match(html, /Snapshot & Change Detection/);
	assert.match(html, /24 checks/);
	assert.match(html, /20 passed/);
	assert.match(html, /4 failed/);
	// No percentage anywhere: progress is status + counts, never invented.
	assert.doesNotMatch(html, /%/);
	// 'running' module shows its actual status, no counts fabricated.
	assert.match(html, /running/);
});

test('appendDomModulesCard shows honest reason text for skipped/failed modules', () => {
	stubDocument();
	const root = { children: [], appendChild(child) { this.children.push(child); }, append(...n) { this.children.push(...n); } };
	appendDomModulesCard(root, null, {
		modules: [
			{ id: 'dynamic', status: 'skipped', checks: null, findings: 0, reason: 'QASE_QA_DYNAMIC_TESTS not enabled' },
			{ id: 'runtime', status: 'failed', checks: null, findings: 0, reason: 'collector timeout' }
		]
	}, {});
	const html = JSON.stringify(root.children);
	assert.match(html, /QASE_QA_DYNAMIC_TESTS not enabled/);
	assert.match(html, /collector timeout/);
	assert.match(html, /skipped/);
});

test('appendDomModulesCard labels known module ids and passes unknown ids through verbatim', () => {
	stubDocument();
	const root = { children: [], appendChild(child) { this.children.push(child); }, append(...n) { this.children.push(...n); } };
	appendDomModulesCard(root, null, {
		modules: [
			{ id: 'inspection', status: 'completed', checks: null, findings: 0 },
			{ id: 'scenario-generation', status: 'completed', checks: null, findings: 0 },
			{ id: 'interaction', status: 'skipped', checks: null, findings: 0, reason: 'gate off' },
			{ id: 'future-module', status: 'pending', checks: null, findings: 0 }
		]
	}, {});
	const html = JSON.stringify(root.children);
	assert.match(html, /DOM Inspection/);
	assert.match(html, /AI Test Case Generation/);
	// #25136 Phase 3: the unified interaction module carries a proper label
	// and its skipped state shows the honest reason, never a fake row.
	assert.match(html, /Unified DOM Interaction Testing/);
	assert.match(html, /gate off/);
	assert.match(html, /future-module/);
});
