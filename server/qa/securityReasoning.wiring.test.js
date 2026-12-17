import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * DAE #24851 wiring test: the engine's injection site must consume
 * interpretProbeOutcome for the borderline script-block indicator via the
 * existing triage verification contract. The site lives inside engine.js's
 * huge run function (heavy browser fixture required for a full integration
 * run), so this test pins the CONTRACT the wiring must uphold by parsing
 * the source (the same approach adaptive.test.js:212 uses for the
 * untrusted-content prompt rule) plus behavior tests of the mapping the
 * wiring implements.
 */
import { interpretProbeOutcome } from './securityReasoning.js';

const engineSource = readFileSync(new URL('./engine.js', import.meta.url), 'utf8');

/** Extract the injection-executor block from the engine source. */
function injectionBlock() {
	const start = engineSource.indexOf('Probing ${pathOf(url)} for injection');
	assert.ok(start > 0, 'injection site found');
	return engineSource.slice(start, start + 3000);
}

test('wiring: the borderline script-block indicator is routed through interpretProbeOutcome', () => {
	const block = injectionBlock();
	assert.match(block, /interpretProbeOutcome\(/, 'engine calls interpretProbeOutcome at the injection site');
	assert.match(block, /xss_script:/, 'borderline filter targets the script-block XSS indicator key');
	assert.match(block, /\.catch\(\(\) => null\)/, 'interpretation failure never breaks the probe loop');
});

test('wiring: reasoned verdicts map to the triage verification contract, severity verbatim', () => {
	const block = injectionBlock();
	assert.match(block, /verification:\s*\{\s*probability,\s*severity:\s*item\.severity,\s*by:\s*'reasoner',\s*reason:/, 'verification object matches triage.js shape with severity passthrough');
	assert.match(block, /probability = interpreted\.verdict === 'confirm' \? 0\.9 : interpreted\.verdict === 'dismiss' \? 0\.1 : 0\.5/, 'confirm/dismiss/inconclusive probability mapping');
});

test('wiring: unreasoned path pushes the candidate unchanged (no verification)', () => {
	const block = injectionBlock();
	assert.match(block, /if \(!interpreted\?\.reasoned\) \{ candidates\.push\(item\); continue; \}/, 'no reasoner or failed interpretation → candidate untouched, no verification field');
});

test('wiring: param ordering consults planParameterProbes with a null router when the reasoner is absent', () => {
	const block = engineSource;
	assert.match(block, /planParameterProbes\(/, 'planParameterProbes consulted before probeInjection');
	assert.match(block, /router: router\.models\?\.reasonerAvailable\?\.\(\) \? router : null/, 'router passed only when the reasoner is available');
	assert.match(block, /\.catch\(\(\) => null\)/, 'planning failure never breaks the run');
});

test('behavior: inconclusive verdict keeps the deterministic outcome promotable (score >= 0.5)', async () => {
	const router = { decide() { return { model: 'reasoner' }; }, models: { reasonerAvailable: () => true, async json() { return { verdict: 'inconclusive', reasoning: 'Cannot tell from this evidence.' }; } } };
	const interpreted = await interpretProbeOutcome({ outcome: { verdict: 'inconclusive', borderline: true, severity: 'high', title: 'script-block indicator' }, router });
	assert.equal(interpreted.verdict, 'inconclusive');
	assert.equal(interpreted.reasoned, true);
	// The wiring maps inconclusive → probability 0.5; a 0.75-confidence
	// detector candidate then scores 0.35*0.75 + 0.65*0.5 = 0.59 → promoted,
	// same placement as no reasoner at all (deterministic verdict stands).
	const probability = interpreted.verdict === 'confirm' ? 0.9 : interpreted.verdict === 'dismiss' ? 0.1 : 0.5;
	const score = 0.35 * 0.75 + 0.65 * probability;
	assert.ok(score >= 0.5, `inconclusive keeps promotion (score ${score})`);
	assert.equal(interpreted.outcome.severity, 'high', 'severity never touched');
});

test('behavior: dismiss verdict demotes below the promotion threshold', async () => {
	const router = { decide() { return { model: 'reasoner' }; }, models: { reasonerAvailable: () => true, async json() { return { verdict: 'dismiss', reasoning: 'The marker sits in a template string, not a breakout.' }; } } };
	const interpreted = await interpretProbeOutcome({ outcome: { verdict: 'inconclusive', borderline: true, severity: 'high' }, router });
	assert.equal(interpreted.verdict, 'dismiss');
	const probability = 0.1;
	const score = 0.35 * 0.75 + 0.65 * probability;
	assert.ok(score < 0.5, `dismiss demotes (score ${score})`);
});
