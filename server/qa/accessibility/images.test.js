import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkImages } from './images.js';

function imgRec(attrs = {}, extra = {}) {
	return {
		elementId: `img-${Math.random().toString(36).slice(2, 8)}`,
		tagName: 'img',
		attributes: attrs,
		accessibleName: extra.accessibleName ?? '',
		text: '',
		src: attrs.src,
		visibilityState: 'visible',
		interactionState: {},
		...extra
	};
}

const CTX = { pageUrl: 'https://fixture.test/', stepId: 's1' };
const rules = findings => new Set(findings.map(f => f.rule));

test('images: missing alt attribute flagged', () => {
	const f = checkImages([imgRec({ src: 'chart.png' })], CTX).findings;
	assert.ok(f.some(x => x.rule === 'images.alt_missing'));
});

test('images: decorative empty alt / presentation role NOT flagged', () => {
	const f = checkImages([
		imgRec({ src: 'deco.png', alt: '' }),
		imgRec({ src: 'deco2.png', role: 'presentation' }),
		imgRec({ src: 'deco3.png', role: 'none' })
	], CTX).findings;
	assert.equal(f.length, 0);
});

test('images: filename-as-alt flagged', () => {
	const f = checkImages([imgRec({ src: 'a.png', alt: 'hero-banner.jpg' })], CTX).findings;
	assert.ok(f.some(x => x.rule === 'images.alt_filename'));
});

test('images: meaningful alt NOT flagged', () => {
	const f = checkImages([imgRec({ src: 'a.png', alt: 'Quarterly sales chart showing 20% growth' })], CTX).findings;
	assert.equal(f.length, 0);
});

test('images: image button without accessible name flagged', () => {
	const f = checkImages([
		{ elementId: 'btn1', tagName: 'button', attributes: {}, accessibleName: '', text: '', childElementIds: ['ib'], visibilityState: 'visible', interactionState: {} },
		{ elementId: 'ib', tagName: 'input', inputType: 'image', attributes: { type: 'image', src: 'go.png' }, accessibleName: '', visibilityState: 'visible', interactionState: {} }
	], CTX).findings;
	assert.ok(f.some(x => x.rule === 'images.image_control_unnamed'), JSON.stringify(f.map(x => x.rule)));
});

test('images: image button WITH alt text on the image NOT flagged', () => {
	const f = checkImages([
		{ elementId: 'btn2', tagName: 'a', attributes: { href: '/x' }, accessibleName: '', text: '', childElementIds: ['ib2'], visibilityState: 'visible', interactionState: {} },
		{ elementId: 'ib2', tagName: 'img', inputType: 'image', attributes: { alt: 'Download report' }, accessibleName: 'Download report', visibilityState: 'visible', interactionState: {} }
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'images.image_control_unnamed').length, 0);
});

test('images: svg image elements are validated when role=image', () => {
	const f = checkImages([
		{ elementId: 'svg1', tagName: 'svg', elementType: 'image', attributes: { role: 'image' }, accessibleName: '', text: '', visibilityState: 'visible', interactionState: {} }
	], CTX).findings;
	assert.ok(f.length >= 1, 'role=image without name or alt is flagged');
});

test('images: aria-label on image counts as meaningful alternative text', () => {
	const f = checkImages([imgRec({ src: 'a.png', 'aria-label': 'Company logo linking home' })], CTX).findings;
	assert.equal(f.length, 0);
});
