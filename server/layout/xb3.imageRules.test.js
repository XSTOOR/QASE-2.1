/**
 * Phase XB3 (#23155) — image rendering rules in the DOM-engine layout
 * module. Broken images + aspect-ratio distortion, harvest-level (pure, no
 * browser) — the real-browser proof lives in xb3.imageRules.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ruleImageRendering, applyLayoutRules } from './defects.js';

const img = (over = {}) => ({
	tag: 'img', id: over.id ?? '', classes: [], rect: over.rect ?? { x: 0, y: 0, width: 300, height: 200, top: 0, right: 300, bottom: 200, left: 0 },
	style: over.style ?? { display: 'block', visibility: 'visible' },
	naturalWidth: over.naturalWidth ?? 600, naturalHeight: over.naturalHeight ?? 400,
	imageComplete: over.imageComplete ?? true, imageSrc: over.imageSrc ?? 'https://site.test/pic.png'
});

test('broken image: complete + naturalWidth 0 → Image/Media Defect', () => {
	const findings = ruleImageRendering({ elements: [img({ naturalWidth: 0, naturalHeight: 0, imageComplete: true, imageSrc: 'https://site.test/missing.png' })] });
	assert.equal(findings.length, 1);
	assert.equal(findings[0].rule, 'broken-image');
	assert.equal(findings[0].class, 'Image/Media Defect');
	assert.equal(findings[0].severity, 'medium');
	assert.match(findings[0].actual, /missing\.png/);
	assert.match(findings[0].actual, /naturalWidth 0/);
});

test('still-loading image (not complete, no natural size) is NOT a defect', () => {
	const findings = ruleImageRendering({ elements: [img({ naturalWidth: 0, naturalHeight: 0, imageComplete: false })] });
	assert.equal(findings.length, 0, 'never a defect while the image is still loading');
});

test('healthy image: no finding', () => {
	assert.equal(ruleImageRendering({ elements: [img()] }).length, 0);
});

test('aspect-ratio distortion: 600×400 rendered at 300×200 is fine (same ratio); 600×400 rendered 300×100 is a defect', () => {
	const ok = ruleImageRendering({ elements: [img({ rect: { x: 0, y: 0, width: 300, height: 200, top: 0, right: 300, bottom: 200, left: 0 } })] });
	assert.equal(ok.length, 0);
	const distorted = ruleImageRendering({ elements: [img({ rect: { x: 0, y: 0, width: 300, height: 100, top: 0, right: 300, bottom: 100, left: 0 } })] });
	assert.equal(distorted.length, 1);
	assert.equal(distorted[0].rule, 'image-aspect-distortion');
	assert.equal(distorted[0].severity, 'low');
	assert.match(distorted[0].actual, /natural ratio 1\.50 is rendered at 3\.00/);
});

test('object-fit: cover/contain are NOT distortion defects', () => {
	const style = { display: 'block', visibility: 'visible', 'object-fit': 'cover' };
	const findings = ruleImageRendering({ elements: [img({ style, rect: { x: 0, y: 0, width: 300, height: 100, top: 0, right: 300, bottom: 100, left: 0 } })] });
	assert.equal(findings.length, 0);
});

test('hidden images are skipped (visibility)', () => {
	const findings = ruleImageRendering({ elements: [img({ naturalWidth: 0, naturalHeight: 0, imageComplete: true, style: { display: 'none' } })] });
	assert.equal(findings.length, 0);
});

test('rule is registered in LAYOUT_RULES and fires through applyLayoutRules', () => {
	const findings = applyLayoutRules({ elements: [img({ naturalWidth: 0, naturalHeight: 0, imageComplete: true })], document: null, viewport: { width: 1280, height: 720 } }, { width: 1280, height: 720 }, {});
	const broken = findings.find(f => f.rule === 'broken-image');
	assert.ok(broken, 'image rule fires via the standard rule pipeline');
});

test('findings capped (maxFindings 6 default)', () => {
	const elements = Array.from({ length: 12 }, (_, i) => img({ id: `i${i}`, naturalWidth: 0, naturalHeight: 0, imageComplete: true }));
	assert.equal(ruleImageRendering({ elements }).length, 6);
});
