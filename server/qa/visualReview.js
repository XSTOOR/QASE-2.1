/**
 * Visual review: the reasoning model inspects screenshots (and animation
 * filmstrips captured during interactions) for defects a human tester would
 * notice at a glance — overlapping or misaligned elements, cut-off text,
 * broken images, unreadable areas, inconsistent spacing, elements that jump
 * or end in a wrong state during an animation.
 */
import { UNTRUSTED_CONTENT_RULE } from '../untrustedContent.js';
import { candidate } from './findings.js';
import { NOT_DEFECTS } from './visualRules.js';

const PROMPT = `You are reviewing screenshots of a website for real UI DEFECTS that stop a visitor from reading or using something.
Report only clear, concrete defects you can see, for example:
- text colliding with other text so neither can be read; a control covered so it cannot be clicked
- text cut off, truncated mid-word, or overflowing its container or button
- broken or missing images, empty placeholders, icons that failed to load
- layout broken at this viewport: elements pushed off-screen, a page that scrolls sideways, columns collapsed onto each other
- for animation filmstrips (frames in time order): judge the LAST frame, when the animation has settled. Report only an end state that is broken (a menu that opens behind the content and cannot be used, a panel that ends off-screen, an element that never appears), or flicker/jumping across frames. Earlier frames are mid-transition and are expected to be partly transparent, moving or overlapping.
${NOT_DEFECTS}
The test harness blocks form submissions and navigations to other websites, so a loading spinner on a just-clicked sign-in-with or submit button, or a page that did not change after such a click, is NOT a defect.
Answer with JSON only: {"issues":[{"title":"…","severity":"high|medium|low","category":"layout|visual|animation|responsive|content|accessibility","location":"where on screen / which element","actual":"what a visitor cannot read or use","expected":"what it should look like","confidence":0.0-1.0}]}. Use {"issues":[]} when nothing is clearly wrong; that is the usual answer.`;

const image = bytes => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}` } });

/**
 * shots: [{ url, viewport, label, bytes }]; filmstrips: [{ url, label, frames: [bytes] }]
 */
export async function reviewVisuals({ models, shots, filmstrips, save, signal, deadline, maxCalls = 10, known = [] }) {
	const out = [];
	let calls = 0;
	const ask = async (content, context) => {
		if (calls >= maxCalls || Date.now() >= deadline || !models.visionAvailable()) return;
		calls++;
		const result = await models.json([
			{ role: 'system', content: `${PROMPT}\n${UNTRUSTED_CONTENT_RULE}` },
			{ role: 'user', content: [{ type: 'text', text: `${context}\nAlready known from automated checks (do not repeat): ${known.slice(0, 25).join('; ') || 'none'}` }, ...content] }
		], { maxTokens: 1500, signal, purpose: 'visual review' });
		return Array.isArray(result?.issues) ? result.issues.slice(0, 6) : [];
	};
	// Reviews run three at a time: each call waits on the model, not on the page.
	const tasks = [];
	for (const shot of shots) tasks.push(async () => {
		const issues = await ask([image(shot.bytes)], `Page: ${shot.url}\nViewport: ${shot.viewport}`);
		if (!issues) return;
		let artifactId;
		for (const issue of issues) {
			if (!issue?.title || !issue?.actual || Number(issue.confidence) < 0.6) continue;
			artifactId ??= await save(shot.bytes, `${shot.viewport}: ${shot.url}`);
			out.push(candidate({ source: 'visual', detector: 'visual.review', category: issue.category, severity: issue.severity === 'high' ? 'high' : issue.severity === 'low' ? 'low' : 'medium',
				confidence: Math.min(0.75, Number(issue.confidence) || 0.6), title: issue.title, url: shot.url, viewport: shot.viewport,
				actual: `${issue.actual}${issue.location ? ` (location: ${issue.location})` : ''}`, expected: issue.expected,
				steps: [`Open ${shot.url} at the ${shot.viewport} viewport`, issue.location ? `Look at ${issue.location}` : 'Look at the page'],
				fix: 'Inspect the highlighted area in the screenshot, find the CSS rule or component causing it, and verify the fix at every breakpoint.', artifactId, data: { key: issue.title } }));
		}
	});
	for (const strip of filmstrips) {
		if (strip.frames.length < 2) continue;
		tasks.push(async () => {
			const issues = await ask(strip.frames.map(image), `Animation filmstrip, ${strip.frames.length} frames ~100–450 ms after clicking: ${strip.label}\nPage: ${strip.url}`);
			if (!issues) return;
			let artifactId;
			for (const issue of issues) {
				if (!issue?.title || !issue?.actual || Number(issue.confidence) < 0.65) continue;
				artifactId ??= await save(strip.frames.at(-1), `Animation: ${strip.label}`);
				out.push(candidate({ source: 'visual', detector: 'visual.animation', category: 'animation', severity: issue.severity === 'high' ? 'high' : issue.severity === 'low' ? 'low' : 'medium',
					confidence: Math.min(0.75, Number(issue.confidence) || 0.6), title: issue.title, url: strip.url, viewport: strip.label.split(' · ')[0],
					actual: issue.actual, expected: issue.expected, steps: [`Open ${strip.url}`, `Trigger: ${strip.label.split(' · ').slice(1).join(' · ')}`, 'Watch the animation'],
					fix: 'Review the transition/keyframes for this component: start and end states, transform origin, z-index during the animation and the final state classes.', artifactId, data: { key: issue.title } }));
			}
		});
	}
	let next = 0;
	const worker = async () => { while (next < tasks.length && calls < maxCalls && Date.now() < deadline && models.visionAvailable()) await tasks[next++]().catch(() => {}); };
	await Promise.all([worker(), worker(), worker()]);
	return { candidates: out, calls };
}
