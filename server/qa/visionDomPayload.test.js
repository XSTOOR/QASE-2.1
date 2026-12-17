import test from 'node:test';
import assert from 'node:assert/strict';
import {
	buildDomReasoningBlock,
	shotFingerprint,
	pairingGuard,
	groupShotsForVision,
	dedupeShots,
	ENGINE_FAMILY,
	COMBINED_PAYLOAD_POLICY
} from './visionDomPayload.js';

const shot = (over = {}) => ({
	url: 'https://a.test/login',
	viewport: 'Desktop 1440×900',
	bytes: Buffer.from('fake-jpeg-bytes'),
	engine: 'chromium',
	executionId: 'exec-1',
	...over
});

const domContext = (over = {}) => ({
	title: 'Sign in',
	counts: { inspected: 3, uninspected: 0 },
	elements: [
		{ tagName: 'form', elementType: 'form', elementId: 'e1', parentElementId: null, depth: 0, attributes: { action: '/login' }, text: '' },
		{ tagName: 'input', elementType: 'email', elementId: 'e2', parentElementId: 'e1', depth: 1, attributes: { type: 'email', placeholder: 'Email' }, text: '' },
		{ tagName: 'button', elementType: 'button', elementId: 'e3', parentElementId: 'e1', depth: 1, attributes: { type: 'submit' }, text: 'Sign in' }
	],
	...over
});

test('buildDomReasoningBlock: honest text block from real records', () => {
	const block = buildDomReasoningBlock(domContext());
	assert.ok(block);
	assert.match(block, /Page title: Sign in/);
	assert.match(block, /DOM elements inspected: 3/);
	assert.match(block, /form/);
	assert.match(block, /input/);
	assert.match(block, /button/);
	assert.match(block, /#e2→#e1/);
	assert.match(block, /"Sign in"/);
	assert.match(block, /placeholder="Email"/);
});

test('buildDomReasoningBlock: null for absent/empty context (honest, never fabricated)', () => {
	assert.equal(buildDomReasoningBlock(null), null);
	assert.equal(buildDomReasoningBlock(undefined), null);
	assert.equal(buildDomReasoningBlock({}), null);
	assert.equal(buildDomReasoningBlock({ elements: [] }), null);
	assert.equal(buildDomReasoningBlock({ elements: [{ tagName: '   ' }] }), null);
});

test('buildDomReasoningBlock: bounded — element cap + note, text re-clamped', () => {
	const many = { title: 't', counts: { inspected: 500 }, elements: Array.from({ length: 200 }, (_, i) => ({ tagName: 'div', elementId: `e${i}`, depth: 1, text: 'x'.repeat(500) })) };
	const block = buildDomReasoningBlock(many);
	assert.ok(block);
	assert.match(block, /\+120 more elements not shown/);
	// Line cap: at most MAX_PROMPT_ELEMENTS element lines + overflow note.
	const elementLines = block.split('\n').filter(line => line.trim().startsWith('div'));
	assert.ok(elementLines.length <= 60, `bounded to 60 element lines, got ${elementLines.length}`);
	// Each text field clamped to 120 chars — no 500-char dumps.
	assert.ok(!block.includes('x'.repeat(200)));
});

test('buildDomReasoningBlock: sensitive-looking attributes re-clamped defensively', () => {
	const secret = 'hunter2longsecretvalue'.repeat(5); // 110 chars
	const ctx = domContext({ elements: [{ tagName: 'input', elementId: 'e1', depth: 0, attributes: { value: secret }, text: '' }] });
	const block = buildDomReasoningBlock(ctx);
	assert.ok(block.includes('value="'));
	// The clamp caps the attribute at 60 chars — the full 110-char secret
	// never passes through whole.
	assert.ok(!block.includes(secret), 'full oversized attribute never passed through');
	assert.ok(!block.includes(secret.slice(0, 80)), 'clamped well below 110 chars');
});

test('shotFingerprint: deterministic, discriminates url/viewport/engine/bytes', () => {
	const a = shot();
	assert.equal(shotFingerprint(a), shotFingerprint({ ...a }));
	assert.notEqual(shotFingerprint(a), shotFingerprint({ ...a, url: 'https://a.test/other' }));
	assert.notEqual(shotFingerprint(a), shotFingerprint({ ...a, viewport: 'Mobile 390×844' }));
	assert.notEqual(shotFingerprint(a), shotFingerprint({ ...a, engine: 'firefox' }));
	assert.notEqual(shotFingerprint(a), shotFingerprint({ ...a, bytes: Buffer.from('other') }));
	// Numeric viewport objects collapse to the same identity as their label
	// would NOT — the two encodings are distinct but stable each.
	const numeric = shotFingerprint({ ...a, viewport: { width: 1440, height: 900 } });
	assert.equal(numeric, shotFingerprint({ ...a, viewport: { width: 1440, height: 900 } }));
	assert.notEqual(numeric, shotFingerprint({ ...a, viewport: { width: 390, height: 844 } }));
});

test('pairingGuard: same everything → allowed', () => {
	assert.equal(pairingGuard(shot(), shot({ engine: 'edge' })).allowed, true, 'chromium+edge same family');
	assert.equal(pairingGuard(shot({ viewport: { width: 1440, height: 900 } }), shot({ engine: 'edge', viewport: { width: 1440, height: 900 } })).allowed, true);
});

test('pairingGuard: engine family mismatch refused with reason', () => {
	const result = pairingGuard(shot(), shot({ engine: 'firefox' }));
	assert.equal(result.allowed, false);
	assert.match(result.reason, /families differ \(chromium vs firefox\)/);
});

test('pairingGuard: webkit vs chromium refused', () => {
	const result = pairingGuard(shot(), shot({ engine: 'webkit' }));
	assert.equal(result.allowed, false);
	assert.match(result.reason, /families differ/);
});

test('pairingGuard: viewport mismatch refused with reason', () => {
	const result = pairingGuard(shot(), shot({ viewport: 'Mobile 390×844' }));
	assert.equal(result.allowed, false);
	assert.match(result.reason, /viewports differ/);
});

test('pairingGuard: different executions NEVER mixed', () => {
	const result = pairingGuard(shot(), shot({ executionId: 'exec-2' }));
	assert.equal(result.allowed, false);
	assert.match(result.reason, /different executions/);
});

test('pairingGuard: different URLs refused', () => {
	const result = pairingGuard(shot(), shot({ url: 'https://a.test/signup' }));
	assert.equal(result.allowed, false);
	assert.match(result.reason, /different URLs/);
});

test('pairingGuard: incomplete engine identity refused honestly', () => {
	const result = pairingGuard(shot({ engine: undefined }), shot());
	assert.equal(result.allowed, false);
	assert.match(result.reason, /engine identity incomplete/);
});

test('groupShotsForVision: compatible shots join, order preserved, basis honest', () => {
	const groups = groupShotsForVision([
		shot(),
		shot({ engine: 'edge' }),          // same family → joins group 1
		shot({ engine: 'firefox' }),       // different family → own group
		shot({ viewport: 'Mobile 390×844' }) // different viewport → own group
	]);
	assert.equal(groups.length, 3);
	assert.equal(groups[0].shots.length, 2);
	assert.match(groups[0].basis, /same-engine-family-and-viewport-only/);
	assert.equal(groups[1].shots.length, 1);
	assert.equal(groups[1].basis, 'single shot');
});

test('groupShotsForVision: same URL different engines grouped separately by family', () => {
	const groups = groupShotsForVision([
		shot(),
		shot({ engine: 'firefox' }),
		shot({ engine: 'edge' })
	]);
	// chromium+edge (same family) join; firefox (gecko) is alone.
	assert.equal(groups.length, 2);
	const chromiumGroup = groups.find(g => g.shots.some(s => s.engine === 'chromium'));
	const firefoxGroup = groups.find(g => g.shots.some(s => s.engine === 'firefox'));
	assert.equal(chromiumGroup.shots.length, 2, 'chromium + edge joined');
	assert.equal(firefoxGroup.shots.length, 1, 'firefox alone');
	assert.ok(chromiumGroup.shots.every(s => ENGINE_FAMILY[s.engine] === 'chromium'));
	assert.equal(ENGINE_FAMILY[firefoxGroup.shots[0].engine], 'gecko');
});

test('groupShotsForVision: maxImagesPerGroup respected', () => {
	const groups = groupShotsForVision([shot(), shot({ engine: 'edge' }), shot({ engine: 'chromium' }), shot({ engine: 'chromium' }), shot({ engine: 'edge' })], { maxImagesPerGroup: 2 });
	assert.ok(groups.every(g => g.shots.length <= 2));
});

test('groupShotsForVision: empty/junk input tolerated', () => {
	assert.deepEqual(groupShotsForVision([]), []);
	assert.deepEqual(groupShotsForVision(null), []);
	assert.equal(groupShotsForVision([null, 42]).length, 0);
});

test('dedupeShots: unchanged evidence skipped, new kept', () => {
	const analyzed = new Set();
	const first = dedupeShots([shot(), shot({ engine: 'firefox' })], analyzed);
	assert.equal(first.kept.length, 2);
	for (const fp of first.newlyAnalyzed) analyzed.add(fp);
	const second = dedupeShots([shot(), shot({ engine: 'firefox' })], analyzed);
	assert.equal(second.kept.length, 0, 'unchanged evidence skipped');
	assert.equal(second.skipped.length, 2);
	assert.match(second.skipped[0].url, /a\.test/);
	// Changed bytes are NOT skipped.
	const third = dedupeShots([shot({ bytes: Buffer.from('new-screenshot') })], analyzed);
	assert.equal(third.kept.length, 1);
});

test('dedupeShots: empty input', () => {
	const result = dedupeShots([], new Set());
	assert.deepEqual(result.kept, []);
	assert.deepEqual(result.newlyAnalyzed, []);
	assert.deepEqual(result.skipped, []);
});

test('policy constant matches the crossBrowserComparison image policy', () => {
	assert.equal(COMBINED_PAYLOAD_POLICY, 'same-engine-family-and-viewport-only');
});

test('ENGINE_FAMILY frozen and complete', () => {
	assert.equal(Object.isFrozen(ENGINE_FAMILY), true);
	assert.deepEqual(Object.keys(ENGINE_FAMILY).sort(), ['chromium', 'edge', 'firefox', 'webkit']);
});
