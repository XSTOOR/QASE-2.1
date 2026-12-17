import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendA11yCard, a11yFindingSummaryLines, specClassificationLabel, specSeverityLabel } from './a11yFindingsView.js';

class El {
	constructor(tag, className) { this.tag = tag; this.className = className ?? ''; this.children = []; this.attrs = {}; this.handlers = {}; this.classList = { add: () => {}, remove: () => {} }; }
	append(...nodes) { for (const n of nodes) this.children.push(n); }
	setAttribute(k, v) { this.attrs[k] = v; }
	addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
}

test('spec labels map classification and severity; unknowns pass through', () => {
	assert.equal(specClassificationLabel('verified_violation'), 'Automatically Detected Violation');
	assert.equal(specSeverityLabel('high'), 'Serious');
	assert.equal(specClassificationLabel('mystery'), 'mystery');
});

test('appendA11yCard renders the actual image for findings with screenshotArtifactId (#23142)', () => {
	const created = [];
	const create = (tag, cls, text) => { const el = new El(tag, cls); el.textContent = text ?? ''; created.push(el); return el; };
	const card = new El('section', 'qe-card');
	const data = { scans: [{ scanStatus: 'completed', findings: [{ rule: 'img-alt', classification: 'verified_violation', severity: 'high', screenshotArtifactId: 'ART-A11Y1' }] }] };
	appendA11yCard(card, create, data, { sessionId: 'sess-a11y' });
	const thumb = created.find(el => el.className === 'qe-shot-thumb');
	assert.ok(thumb, 'real thumbnail rendered inline');
	assert.equal(thumb.src, '/api/sessions/sess-a11y/artifacts/ART-A11Y1');
	assert.ok(thumb.handlers.click?.length, 'click opens the preview');
});

test('appendA11yCard without screenshot ids adds no images (backwards compatible)', () => {
	const created = [];
	const create = (tag, cls, text) => { const el = new El(tag, cls); el.textContent = text ?? ''; created.push(el); return el; };
	const card = new El('section', 'qe-card');
	const data = { scans: [{ scanStatus: 'completed', findings: [{ rule: 'img-alt', classification: 'best_practice', severity: 'low' }] }] };
	appendA11yCard(card, create, data, { sessionId: 'sess-a11y2' });
	assert.ok(!created.some(el => el.className === 'qe-shot-thumb'), 'no image fabricated without an id');
});

test('appendA11yCard renders nothing without scans and live runs defer images', () => {
	const create = (tag, cls) => new El(tag, cls);
	const card = new El('section', 'qe-card');
	assert.equal(appendA11yCard(card, create, { scans: [] }, { sessionId: 's' }), undefined);
});
