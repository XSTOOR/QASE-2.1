/**
 * A visual result that a text-only verdict doubted is shown to the brain with
 * its screenshot, and the brain's judgement decides.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { triage } from './triage.js';
import { candidate } from './findings.js';

function models({ jev, brain, vision = true }) {
	const seen = [];
	return {
		seen,
		state: { reasoner: {}, jev: {} },
		reasonerAvailable: () => true, jevAvailable: () => true, visionAvailable: () => vision,
		async json(messages) {
			const content = messages[1].content;
			const images = Array.isArray(content) ? content.filter(part => part.type === 'image_url').length : 0;
			seen.push({ images });
			const count = Array.isArray(content) ? images : (content.match(/### Candidate/g) ?? []).length;
			return { results: Array.from({ length: count }, (_, index) => ({ index, probability: images ? brain : 0.4, severity: 'high', reason: images ? 'the screenshot shows the overlap' : 'text says maybe' })) };
		},
		async decide(_context, questions) {
			return Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, question.type === 'noul' ? { type: 'noul', noul: jev } : { type: 'score', score: 3 }]));
		}
	};
}

const overlap = () => candidate({ detector: 'layout.text_overlap', category: 'layout', severity: 'high', confidence: 0.9, title: 'Text overlaps other text', url: 'https://a.test/about', actual: 'boxes intersect by 14px', expected: 'no overlap', steps: ['open'], artifactId: 'A1', data: { key: 'overlap' } });
const header = () => candidate({ detector: 'security.headers', category: 'security', severity: 'medium', confidence: 0.95, title: 'No CSP', url: 'https://a.test/', actual: 'missing', expected: 'present', steps: ['open'], artifactId: 'A2', data: { key: 'csp' } });

test('a doubted visual result is decided by the brain looking at its screenshot', async () => {
	const stub = models({ jev: 0.3, brain: 0.9 });
	const result = await triage({ candidates: [overlap(), header()], models: stub, context: { target: 'https://a.test/', evidenceImage: id => Buffer.from(`jpeg-${id}`) } });
	assert.equal(result.stats.secondLook, 1, 'only the visual one gets a screenshot look');
	assert.ok(stub.seen.some(call => call.images === 1));
	const kept = result.findings.find(item => item.title === 'Text overlaps other text');
	assert.ok(kept, 'the screenshot confirmed it');
	assert.equal(kept.verification.screenshot, true);
	assert.equal(kept.verification.escalatedFrom.by, 'jev');
	assert.ok(result.dismissed.some(item => item.title === 'No CSP'), 'non-visual results keep the text verdict');
});

test('the screenshot can also confirm a dismissal; no vision means no second look', async () => {
	const dismissedByImage = await triage({ candidates: [overlap()], models: models({ jev: 0.3, brain: 0.1 }), context: { target: 'https://a.test/', evidenceImage: () => Buffer.from('x') } });
	assert.equal(dismissedByImage.findings.length, 0);
	const noVision = await triage({ candidates: [overlap()], models: models({ jev: 0.3, brain: 0.9, vision: false }), context: { target: 'https://a.test/', evidenceImage: () => Buffer.from('x') } });
	assert.equal(noVision.stats.secondLook, 0);
});
