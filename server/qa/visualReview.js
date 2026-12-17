/**
 * Visual review: the reasoning model inspects screenshots (and animation
 * filmstrips captured during interactions) for defects a human tester would
 * notice at a glance — overlapping or misaligned elements, cut-off text,
 * broken images, unreadable areas, inconsistent spacing, elements that jump
 * or end in a wrong state during an animation.
 *
 * DAE F9 (#24685): combined payloads — each shot may carry a DOM reasoning
 * block (from qa/visionDomPayload.js) built from the page's real extracted
 * element tree; compatible shots of the same page (same engine family +
 * viewport + execution) are sent together as ONE multi-image request so the
 * model can compare equivalents across engines/devices. Shots without DOM
 * context behave exactly as before (legacy contract unchanged).
 */
import { UNTRUSTED_CONTENT_RULE } from '../untrustedContent.js';
import { candidate } from './findings.js';
import { buildDomReasoningBlock, groupShotsForVision, shotFingerprint, dedupeShots } from './visionDomPayload.js';

const PROMPT = `You are reviewing screenshots of a website for VISUAL DEFECTS that a user would notice.
Report only clear, concrete defects you can see, for example:
- elements overlapping each other, text colliding, content hidden behind other elements
- text cut off, truncated mid-word, or overflowing its container/button
- broken or missing images, empty placeholders, icons that failed to load
- layout broken at this viewport: misaligned columns, elements off-screen, horizontal overflow, huge gaps
- unreadable text (very low contrast, text over busy images)
- for animation filmstrips (frames in time order): elements flying in from the wrong place, flicker, content jumping, a menu/panel that appears behind content, ends half-transparent or misplaced
Do NOT report design preferences, missing features, or anything you are unsure about.
The test harness blocks form submissions and navigations to other websites, so a loading spinner on a just-clicked sign-in-with or submit button, or a page that did not change after such a click, is NOT a defect.
Answer with JSON only: {"issues":[{"title":"…","severity":"high|medium|low","category":"layout|visual|animation|responsive|content|accessibility","location":"where on screen / which element","actual":"what is wrong","expected":"what it should look like","confidence":0.0-1.0}]}. Use {"issues":[]} when nothing is clearly wrong.`;

const image = bytes => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}` } });

/**
 * shots: [{ url, viewport, label, bytes, engine?, executionId?, domContext? }];
 * filmstrips: [{ url, label, frames: [bytes] }]
 * DAE F9: `analyzedFingerprints` (Set) carries run-scoped evidence
 * fingerprints — unchanged shots are skipped, never re-analyzed.
 */
export async function reviewVisuals({ models, shots, filmstrips, save, signal, deadline, maxCalls = 10, known = [], analyzedFingerprints = new Set() }) {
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
	// DAE F9 (#24685): evidence-fingerprint dedup FIRST — a shot whose
	// screenshot bytes, url, viewport and engine are unchanged from an
	// earlier analysis in this run is skipped outright.
	const { kept, newlyAnalyzed, skipped } = dedupeShots(shots, analyzedFingerprints);
	for (const fingerprint of newlyAnalyzed) analyzedFingerprints.add(fingerprint);
	// DAE F9: group compatible kept shots (same URL + engine family +
	// viewport + execution) into ONE multi-image request.
	// Reviews run three at a time (NIHARIKA Phase 3 concurrency; ask() guard caps calls).
	const tasks = [];
	const groups = groupShotsForVision(kept);
	for (const group of groups) {
		const primaryShot = group.shots[0];
		const images = group.shots.map(shot => image(shot.bytes));
		// Combined payload: the DOM reasoning block rides the text context
		// alongside the images — per-shot blocks for multi-image groups so
		// the model knows which tree belongs to which screenshot.
		const contextParts = [
			group.shots.length > 1
				? `${group.shots.length} screenshots of the same page (${group.shots.map(s => s.engine ?? s.viewport).join(', ')}) — compare them: a defect visible in only some is engine/device-specific.`
				: `Page: ${primaryShot.url}\nViewport: ${primaryShot.viewport}`
		];
		for (const [index, shot] of group.shots.entries()) {
			const block = buildDomReasoningBlock(shot.domContext);
			if (!block) continue;
			contextParts.push(group.shots.length > 1 ? `--- Screenshot ${index + 1} (${shot.engine ?? shot.viewport}) DOM context ---\n${block}` : `DOM reasoning context:\n${block}`);
		}
		tasks.push(async () => {
		const issues = await ask(images, contextParts.join('\n'));
		if (!issues) return;
		let artifactId;
		for (const issue of issues) {
			if (!issue?.title || !issue?.actual || Number(issue.confidence) < 0.5) continue;
			artifactId ??= await save(primaryShot.bytes, `${primaryShot.viewport}: ${primaryShot.url}`);
			out.push(candidate({ source: 'visual', detector: 'visual.review', category: issue.category, severity: issue.severity === 'high' ? 'high' : issue.severity === 'low' ? 'low' : 'medium',
				confidence: Math.min(0.75, Number(issue.confidence) || 0.6), title: issue.title, url: primaryShot.url, viewport: primaryShot.viewport,
				actual: `${issue.actual}${issue.location ? ` (location: ${issue.location})` : ''}`, expected: issue.expected,
				steps: [`Open ${primaryShot.url} at the ${primaryShot.viewport} viewport`, issue.location ? `Look at ${issue.location}` : 'Look at the page'],
				fix: 'Inspect the highlighted area in the screenshot, find the CSS rule or component causing it, and verify the fix at every breakpoint.', artifactId, data: { key: issue.title, ...(group.shots.length > 1 ? { engines: group.shots.map(s => s.engine).filter(Boolean) } : {}), ...(primaryShot.domContext ? { combinedPayload: true } : {}) } }));
		}
		});
	}
	for (const strip of filmstrips) {
		if (strip.frames.length < 2) continue;
		tasks.push(async () => {
			const issues = await ask(strip.frames.map(image), `Animation filmstrip, ${strip.frames.length} frames ~100–450 ms after clicking: ${strip.label}\nPage: ${strip.url}`);
			if (!issues) return;
			let artifactId;
			for (const issue of issues) {
				if (!issue?.title || !issue?.actual || Number(issue.confidence) < 0.55) continue;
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
