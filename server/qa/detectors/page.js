/**
 * Page-level detectors: layout, overlap, clipping, overflow, accessibility,
 * content, console, network and performance. One call audits one page in one
 * viewport, scrolling through it so below-the-fold content is measured too.
 */
import { candidate } from '../findings.js';
import { pageAudit } from './pageAudit.js';
import { measureRenderedContrast } from './contrast.js';

// Executed in the inspected document. During the wait, only a verified match
// ends polling. On timeout the same probe distinguishes an inspectable miss
// from an unfinished page, navigation or unavailable target.
function inspectContent({ rule, waitForMatch }) {
	const pending = reason => waitForMatch ? false : { reason };
	if (location.href !== new URL(rule.page, rule.origin).href) return pending('The expected page is no longer open.');
	const visible = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
	const ready = rule.readySelector && document.querySelector(rule.readySelector);
	if (document.readyState !== 'complete' || (rule.readySelector && (!ready || !visible(ready)))) return pending('Page readiness was not established.');
	const targets = document.querySelectorAll(rule.visible || 'body');
	if (targets.length !== 1 || !visible(targets[0])) return pending('The target is absent, hidden or ambiguous.');
	const target = targets[0];
	if (target.closest('[aria-busy="true"]') || target.querySelector('[aria-busy="true"]')) return pending('The target is not ready.');
	const normalize = value => value.replace(/\s+/gu, ' ').trim();
	const text = normalize(target.innerText);
	const expected = normalize(rule.expectedText);
	const escaped = expected.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
	const word = /[\p{L}\p{N}_]/u;
	const match = new RegExp((word.test(expected[0]) ? '(?<![\\p{L}\\p{N}_])' : '') + escaped +
		(word.test(expected.at(-1)) ? '(?![\\p{L}\\p{N}_])' : ''), 'u');
	// innerText observes layout and whitespace, but also includes transparent
	// descendants. Confirm a match using only text with visible rendered boxes.
	if (match.test(text)) {
		const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
		const parts = [];
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const range = document.createRange();
			range.selectNodeContents(node);
			if (range.getClientRects().length && visible(node.parentElement)) parts.push(node.data);
		}
		if (match.test(normalize(parts.join(''))) || match.test(normalize(parts.join(' ')))) return { matched: true };
	}
	return waitForMatch ? false : { matched: false, empty: !text };
}

export async function checkExpectedContent(page, rule, { viewport, timeoutMs = rule.timeoutMs ?? 3000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	const target = rule.visible || 'body';
	const expected = 'Display “' + rule.expectedText + '” in ' + target + '.';
	const gap = reason => ({ tested: 0, inconclusive: reason, evidence: [expected, reason], candidates: [] });
	let observation;
	try {
		// Without an explicit ready marker, require the browser's load and
		// network-idle signal before treating absent text as a defect.
		if (!rule.readySelector) await page.waitForLoadState('networkidle', { timeout: timeoutMs });
		try {
			const handle = await page.waitForFunction(inspectContent, { rule, waitForMatch: true }, { timeout: Math.max(1, deadline - Date.now()), polling: 100 });
			try { observation = await handle.jsonValue(); } finally { await handle.dispose(); }
		} catch (error) {
			if (error.name !== 'TimeoutError') throw error;
			observation = await page.evaluate(inspectContent, { rule, waitForMatch: false });
		}
	} catch (error) {
		return gap(error.name === 'TimeoutError' ? 'Page readiness was not established.' : 'The browser could not inspect the configured target or readiness selector.');
	}
	if (observation.reason) return gap(observation.reason);
	if (observation.matched) {
		const actual = 'Observed “' + rule.expectedText + '” in ' + target + '.';
		return { tested: 1, evidence: [actual], candidates: [], assertions: [{ capabilityId: 'expected_content', expected, actual }] };
	}
	const actual = 'After readiness and the bounded render wait, ' + target + (observation.empty ? ' was empty.' : ' contained text but did not display the expected value.');
	return { tested: 1, evidence: [actual], candidates: [candidate({
		detector: 'snapshot.missing_expected', category: 'functional', severity: 'high', confidence: 1,
		title: 'Expected content is missing: ' + rule.id, url: page.url(), viewport, selector: target, expected, actual,
		steps: ['Open ' + rule.page, 'Check ' + target + ' for “' + rule.expectedText + '” after page readiness.'],
		evidence: 'Page expectation ' + rule.id + '. ' + actual, data: { key: 'missing_expected:' + rule.id }
	})] };
}
const CATEGORY = {
	text_overlap: 'layout', control_obscured: 'layout', text_obscured: 'layout', text_clipped: 'layout', text_overflow_box: 'layout',
	horizontal_overflow: 'responsive', blocking_overlay: 'layout', small_touch_targets: 'accessibility', broken_image: 'content',
	distorted_image: 'visual', image_alt_missing: 'accessibility', control_no_name: 'accessibility', field_no_label: 'accessibility',
	missing_lang: 'accessibility', zoom_disabled: 'accessibility', viewport_meta_missing: 'responsive', duplicate_ids: 'accessibility',
	low_contrast: 'accessibility', broken_text: 'content', placeholder_copy: 'content', blank_page: 'functional', missing_title: 'seo',
	missing_h1: 'seo', broken_anchor: 'navigation', hidden_content: 'animation',
	invalid_nesting: 'dom', form_in_form: 'dom', orphan_list_item: 'dom', broken_aria_reference: 'dom', aria_hidden_focusable: 'dom', invalid_role: 'dom', excessive_dom: 'dom'
};

/** Developer-facing fix guidance used in fix prompts. */
export const FIX_GUIDANCE = {
	text_overlap: 'Find why the two elements share space: absolute/negative positioning, fixed heights with growing text, or negative margins. Let the layout flow (flex/grid gap), remove fixed heights, and verify at every breakpoint.',
	control_obscured: 'Remove or reposition the covering element, or fix its stacking (z-index / pointer-events: none on decorative layers) so the control is on top and receives clicks.',
	text_obscured: 'Adjust stacking order or spacing so the covering element no longer sits on top of readable content.',
	text_clipped: 'Avoid fixed widths/heights with overflow: hidden on text containers. Let text wrap (min-width: 0; overflow-wrap: anywhere), or truncate intentionally with text-overflow: ellipsis and a title/tooltip.',
	text_overflow_box: 'Let the box grow with its content (remove fixed height/width, use padding and min-height) or allow wrapping inside it.',
	horizontal_overflow: 'Find the elements wider than the viewport (fixed pixel widths, long unbroken strings, wide tables/images). Use max-width: 100%, flexible units, overflow-wrap and responsive tables/scroll containers.',
	blocking_overlay: 'Make the overlay smaller, dismissible with a visible close control and Escape, and do not block the main content on small screens.',
	small_touch_targets: 'Give interactive elements at least 24×24px (preferably 44×44px) hit areas via padding or min-width/min-height.',
	broken_image: 'Fix the image URL or asset pipeline, and add a graceful fallback for failed images.',
	distorted_image: 'Preserve aspect ratio: set width or height to auto, or use object-fit: cover/contain with explicit dimensions.',
	image_alt_missing: 'Add meaningful alt text to informative images and alt="" to decorative ones.',
	control_no_name: 'Give icon-only buttons and links an accessible name with visible text, aria-label, or an <svg><title>.',
	field_no_label: 'Associate every form field with a <label for> (or aria-labelledby). Placeholders are not labels.',
	missing_lang: 'Add a lang attribute to the <html> element, e.g. <html lang="en">.',
	zoom_disabled: 'Remove user-scalable=no and maximum-scale=1 from the viewport meta tag.',
	viewport_meta_missing: 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to every page.',
	duplicate_ids: 'Make every id unique; generate ids per component instance.',
	low_contrast: 'Darken the text or lighten the background so the contrast ratio meets 4.5:1 (3:1 for large text). Check hover/disabled states too.',
	broken_text: 'Guard rendering against missing data: format values, provide defaults and empty states, and never interpolate undefined/NaN/objects into the UI.',
	placeholder_copy: 'Replace placeholder copy with final content.',
	blank_page: 'Check for a failed client-side render (see console errors), a missing data dependency, or a server error, and render an error state instead of a blank page.',
	missing_title: 'Set a unique, descriptive <title> for each page.',
	missing_h1: 'Add one visible <h1> that describes the page.',
	broken_anchor: 'Point the link to an existing element id or remove it.',
	hidden_content: 'Make sure scroll-reveal animations always end visible: trigger them with IntersectionObserver thresholds that are reachable, add a no-JS/reduced-motion fallback, and never leave opacity: 0 as the end state.',
	console_error: 'Open the browser console on this page, fix the failing code path, and add error handling so the UI degrades gracefully.',
	page_error: 'Fix the uncaught exception (stack trace in evidence) and add an error boundary so one failure does not break the page.',
	failed_request: 'Fix the endpoint or asset path, and handle failures in the UI (retry or error state).',
	http_error_page: 'Fix the route or server error, and serve a helpful error page.',
	slow_load: 'Reduce render-blocking resources, compress and lazy-load images, cache static assets, and split large bundles.',
	layout_shift: 'Reserve space for late-loading content (width/height on images, min-height on banners, font-display strategies) so the layout does not jump.',
	heavy_page: 'Compress images (WebP/AVIF), lazy-load below-the-fold media and split JavaScript bundles.',
	long_tasks: 'Break up long JavaScript tasks (code splitting, web workers, deferring non-critical work) so the main thread stays responsive.',
	mixed_content: 'Load every resource over HTTPS.',
	invalid_nesting: 'Do not put links, buttons or fields inside other links or buttons. Make the outer element a non-interactive container (div/li with an onClick on a dedicated inner control), or move the inner control beside it.',
	form_in_form: 'Remove the nested <form>; use one form, or the form= attribute on controls that belong to another form.',
	orphan_list_item: 'Wrap <li> elements in <ul>, <ol> or <menu>, or use a different element when it is not a list.',
	broken_aria_reference: 'Point aria-labelledby/aria-describedby/aria-controls and label for= at ids that exist (generate ids per component instance and keep them in sync), or remove the reference.',
	aria_hidden_focusable: 'Make hidden content non-focusable: use the inert attribute on the hidden container, or tabindex="-1" on its controls, or stop hiding it with aria-hidden.',
	invalid_role: 'Use a valid WAI-ARIA role (or the native element that has it), or remove the role attribute.',
	excessive_dom: 'Reduce the DOM: virtualize long lists and tables, render hidden tabs and menus on demand, and remove wrapper elements that add no structure.'
};

async function highlight(page, rect, label) {
	if (!rect) return undefined;
	try {
		await page.evaluate(({ rect, label }) => {
			const box = document.createElement('div');
			box.id = '__qase_highlight';
			Object.assign(box.style, { position: 'absolute', left: `${rect.x - 3}px`, top: `${rect.y - 3}px`, width: `${rect.width + 6}px`, height: `${rect.height + 6}px`,
				border: '3px solid #ff2d55', borderRadius: '4px', background: 'rgba(255,45,85,0.12)', zIndex: '2147483647', pointerEvents: 'none', boxSizing: 'border-box' });
			const tag = document.createElement('div');
			tag.textContent = label;
			Object.assign(tag.style, { position: 'absolute', left: '0', top: '-22px', background: '#ff2d55', color: '#fff', font: '600 12px system-ui', padding: '2px 6px', borderRadius: '3px', whiteSpace: 'nowrap' });
			box.append(tag);
			document.body.append(box);
		}, { rect, label: label.slice(0, 60) });
		const viewport = page.viewportSize();
		const y = Math.max(0, rect.y - Math.round(viewport.height / 3));
		await page.evaluate(top => window.scrollTo(0, top), y);
		await page.waitForTimeout(120);
		// Surrounding fields are visible in a viewport capture even when a
		// different control is the subject of the finding.
		const fields = page.locator('input:not([type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=hidden]), textarea, select, [contenteditable]:not([contenteditable=false])');
		return await page.screenshot({ type: 'jpeg', quality: 70, timeout: 5000, mask: [fields, page.locator('iframe,frame')] });
	} catch {
		return undefined;
	} finally {
		await page.evaluate(() => document.getElementById('__qase_highlight')?.remove()).catch(() => {});
	}
}

/** Elements with text that remain invisible after being scrolled into view. */
async function hiddenAfterScroll(page) {
	return page.evaluate(() => {
		const out = [];
		for (const element of document.querySelectorAll('section,article,div,p,h1,h2,h3,li,img,figure')) {
			if (out.length >= 3) break;
			const r = element.getBoundingClientRect();
			if (r.top < 0 || r.bottom > innerHeight || r.width < 40 || r.height < 16) continue;
			const s = getComputedStyle(element);
			if (s.display === 'none' || s.visibility === 'hidden') continue;
			const text = (element.innerText || element.alt || '').trim();
			if (!text && element.tagName !== 'IMG') continue;
			if (Number(s.opacity) > 0.05) continue;
			if (element.parentElement && Number(getComputedStyle(element.parentElement).opacity) <= 0.05) continue;
			if (element.closest('[aria-hidden="true"],[hidden],dialog:not([open])')) continue;
			out.push({ selector: element.id ? `#${element.id}` : `${element.tagName.toLowerCase()}${element.className && typeof element.className === 'string' ? '.' + element.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`,
				text: text.slice(0, 80), rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) } });
		}
		return out;
	}).catch(() => []);
}

/**
 * Rendered contrast measurement lives in ./contrast.js. The screenshot is
 * analysed with the cluster-mean statistic: the mean luminance of the dark
 * (text) and light (background) pixel clusters, which is invariant to the
 * platform's font rasterization and antialiasing. The 3%/97% percentiles it
 * replaces drifted by ~0.1 between local and CI (4.38:1 vs 4.27:1) purely
 * from glyph-edge pixels.
 */

// Position the same node where a reader would see it. Scroll-driven reveals
// can leave dim text at the lower edge even after the page stops moving.
async function readContrast(page, item) {
	const target = await page.evaluateHandle(({ selector }) => {
		const matches = document.querySelectorAll(selector);
		return matches.length === 1 ? matches[0] : null;
	}, item);
	try {
		if (!target.asElement()) return;
		const readings = [];
		for (const fraction of [1 / 3, 1 / 4]) {
			await target.evaluate((el, fraction) => {
				const r = el.getBoundingClientRect();
				window.scrollTo({ top: scrollY + r.top + r.height / 2 - innerHeight * fraction, behavior: 'instant' });
			}, fraction);
			await page.waitForTimeout(150);
			if ((await page.evaluate(settleText, target))?.unsettled) return;
			const box = await target.evaluate((el, label) => {
				const current = el.getAttribute('aria-label') || el.innerText || el.value || el.alt || el.title || el.getAttribute('placeholder') || '';
				if (!el.isConnected || current.replace(/\s+/g, ' ').trim().slice(0, 80) !== label) return;
				const r = el.getBoundingClientRect();
				if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= innerHeight) return;
				return { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) };
			}, item.label);
			if (!box) return;
			const ratio = await measureRenderedContrast(page, target);
			if (!Number.isFinite(ratio)) return;
			readings.push(ratio);
			if (ratio >= item.required || readings.length === 2) return { readings, box };
		}
	} finally { await target.dispose(); }
}

async function verifyContrast(issue, page, review) {
	const confirmed = [];
	for (const item of issue.measurements ?? []) {
		const documentKey = await page.evaluate(() => [location.href, performance.timeOrigin].join('|')).catch(() => undefined);
		let sample = await readContrast(page, item).catch(() => undefined);
		// A late render may replace the original node during capture. Retry
		// once on the same document, still requiring both selector and label.
		if (!sample && !page.isClosed()) {
			await page.waitForTimeout(200);
			if (documentKey && documentKey === await page.evaluate(() => [location.href, performance.timeOrigin].join('|')).catch(() => undefined)) {
				sample = await readContrast(page, item).catch(() => undefined);
			}
		}
		// Text rarely fills its box, so rendered contrast can only under-state; a clearly
		// higher rendered value means the computed colours were wrong.
		if (!sample) {
			review.gap = 'Could not verify text contrast on screen.';
			review.notes.add('Contrast capture remained unverified at ' + item.selector.slice(0, 180) + '.');
			continue;
		}
		const rendered = Math.max(...sample.readings);
		if (rendered >= item.required) {
			review.notes.add(`“${item.label.slice(0, 30)}” measured ${Number(rendered.toFixed(2))}:1 on screen after settling. The initial low contrast was not confirmed.`);
			continue;
		}
		confirmed.push({ ...item, ...sample, rendered });
	}
	if (!confirmed.length) return undefined;
	const describe = item => `"${item.label.slice(0, 30)}" ${item.rendered.toFixed(2)}:1 (needs ${item.required}:1, measured on screen twice)`;
	return { ...issue, title: `${confirmed.length} text element${confirmed.length === 1 ? ' has' : 's have'} insufficient colour contrast`,
		rect: confirmed[0].box, contrastProof: confirmed.map(({ readings, ratio, required, opaque }) => ({ readings, ratio, required, opaque })),
		actual: `Examples: ${confirmed.slice(0, 4).map(describe).join('; ')}.`, examples: confirmed.map(item => item.selector), selector: confirmed[0].selector,
		severity: confirmed.some(item => item.rendered < 3) ? 'medium' : 'low', confidence: 0.9 };
}

// Observe finite text transitions without pausing the site or seeking its
// animations. Ignore unrelated effects such as looping decorative spinners.
async function settleText(target) {
	const pending = () => (document.getAnimations?.() ?? []).filter(animation => {
		const effect = animation.effect;
		const node = effect?.target;
		if (target && !node?.contains?.(target) && !target.contains(node)) return false;
		if (!node?.getBoundingClientRect || animation.playState !== 'running'
			|| !Number.isFinite(effect.getComputedTiming().endTime) || !node.textContent?.trim()) return false;
		const r = node.getBoundingClientRect();
		if (r.bottom <= 0 || r.top >= innerHeight || r.left >= innerWidth || r.right <= 0) return false;
		return effect.getKeyframes().some(frame => Object.keys(frame).some(key =>
			/^(?:color|backgroundColor|opacity|transform|translate|rotate|scale|clipPath|height|width|lineHeight|letterSpacing|fontSize|top|left|right|bottom)$/.test(key)));
	});
	const animations = pending();
	if (!animations.length) return;
	// A late scroll reveal may be longer than the usual 1.2s. Wait for
	// its actual finish, bounded even if a transition restarts or stalls.
	let budget = 1200;
	for (const a of animations) {
		const end = a.effect.getComputedTiming().endTime;
		const left = a.playbackRate < 0 ? a.currentTime : end - a.currentTime;
		const remaining = left / Math.abs(a.playbackRate);
		if (Number.isFinite(remaining) && remaining > 0 && remaining <= 2400)
			budget = Math.max(budget, remaining + 100);
	}
	let timer;
	try {
		await Promise.race([Promise.allSettled(animations.map(a => a.finished)), new Promise(resolve => { timer = setTimeout(resolve, budget); })]);
	} finally { clearTimeout(timer); }
	return { count: animations.length, unsettled: pending().length > 0 };
}

/**
 * Audits one loaded page. `save(bytes, label)` stores an artifact and returns its id.
 * Returns { candidates, metrics }.
 */
export async function auditPage(page, { url, viewport, touch = false, log, save, maxScreens = 6, pageExpectations = [] }) {
	const candidates = [];
	const seen = new Set();
	const contrastSamples = new Map();
	const contrastChecks = [];
	const review = { notes: new Set() };
	let metrics;
	const height = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0);
	const step = page.viewportSize()?.height ?? 800;
	const screens = Math.max(1, Math.min(maxScreens, Math.ceil(height / step)));
	const hidden = [];
	for (let screen = 0; screen < screens; screen++) {
		await page.evaluate(top => window.scrollTo(0, top), screen * step).catch(() => {});
		await page.waitForTimeout(screen === 0 ? 150 : 650);
		let result;
		const size = page.viewportSize();
		try {
			const motion = await page.evaluate(settleText);
			if (motion?.unsettled) review.gap = 'Text animation was still running at the verification deadline.';
			else if (motion) review.notes.add(`Measured text after ${motion.count} finite animation(s) finished.`);
			result = await page.evaluate(pageAudit, { touch, mobileCheck: touch, viewportWidth: size?.width, viewportHeight: size?.height, unsettled: motion?.unsettled });
			for (const note of result.visualEvidence ?? []) review.notes.add(note);
			if (result.contrast) contrastChecks.push(result.contrast);
		}
		catch { review.gap = 'Could not inspect every planned screen.'; continue; }
		metrics ??= result.metrics;
		for (const issue of result.issues) {
			// Each screen returns one contrast group. Keep later labels even if
			// the first screen's samples all turn out to be transient colours.
			if (issue.kind === 'low_contrast') {
				for (const item of issue.measurements ?? []) {
					const id = JSON.stringify([item.selector, item.label]);
					if (!contrastSamples.has(id)) contrastSamples.set(id, item);
				}
			}
			const key = `${issue.kind}|${issue.key ?? issue.selector}`;
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push({ issue, screen });
		}
		if (screen > 0) for (const item of await hiddenAfterScroll(page)) if (!hidden.some(existing => existing.selector === item.selector)) hidden.push(item);
	}
	// Re-check hidden content after a longer wait: slow reveal animations are fine.
	if (hidden.length) {
		await page.waitForTimeout(1500);
		const still = [];
		for (const item of hidden) {
			const opacity = await page.evaluate(({ y }) => {
				window.scrollTo(0, Math.max(0, y - 100));
				return true;
			}, item.rect).then(() => page.waitForTimeout(900)).then(() => page.evaluate(selector => {
				try { const element = document.querySelector(selector); return element ? Number(getComputedStyle(element).opacity) : 1; } catch { return 1; }
			}, item.selector)).catch(() => 1);
			if (opacity <= 0.05) still.push(item);
		}
		for (const item of still.slice(0, 3)) candidates.push({ issue: { kind: 'hidden_content', severity: 'high', confidence: 0.75,
			title: `Content stays invisible after scrolling into view: "${item.text.slice(0, 50)}"`,
			actual: `${item.selector} is in the viewport but remains at opacity 0 after 2.5 s, so users never see it. This is usually a scroll-reveal animation that never fires.`,
			expected: 'Content becomes visible once it is scrolled into view.', selector: item.selector, rect: item.rect, key: item.selector } });
	}

	for (const entry of candidates) {
		if (entry.issue.kind === 'low_contrast') {
			entry.issue.measurements = [...contrastSamples.values()];
			entry.issue = await verifyContrast(entry.issue, page, review);
		}
	}
	const out = [];
	let shots = 0;
	for (const { issue } of candidates.filter(entry => entry.issue)) {
		let artifactId;
		if (issue.rect && shots < 8 && (['high', 'medium'].includes(issue.severity) || issue.kind === 'low_contrast')) {
			const bytes = await highlight(page, issue.rect, issue.title);
			if (bytes) { artifactId = await save(bytes, `${viewport}: ${issue.title}`); shots++; }
		}
		out.push(candidate({
			detector: `page.${issue.kind}`, category: CATEGORY[issue.kind] ?? 'layout', severity: issue.severity, confidence: issue.confidence,
			title: issue.title, url, viewport, selector: issue.selector, expected: issue.expected, actual: issue.actual,
			evidence: [issue.otherSelector ? `Covering/other element: ${issue.otherSelector}` : '', issue.examples?.length ? `Affected: ${issue.examples.join(', ')}` : '', issue.rect ? `Position on page: x=${issue.rect.x}, y=${issue.rect.y}, ${issue.rect.width}×${issue.rect.height}px` : ''].filter(Boolean).join('\n'),
			steps: [`Open ${url} at the ${viewport} viewport`, issue.rect ? `Scroll to y≈${issue.rect.y}px` : 'Look at the page', `Inspect ${issue.selector}`],
			fix: FIX_GUIDANCE[issue.kind], artifactId,
			data: { key: issue.key, siteWide: Boolean(issue.siteWide), ignoreSelector: Boolean(issue.ignoreSelector), contrastProof: issue.contrastProof }
		}));
	}

	// Console and resource failures are observations. The run's runtime monitor
	// produces candidates only for a breached expectation with supporting events.
	if (log?.mainResponse && !log.mainResponse.statusContract && log.mainResponse.status >= 400) out.push(candidate({ detector: 'page.http_error_page', category: 'functional', severity: log.mainResponse.status >= 500 ? 'critical' : 'high', confidence: 0.95,
		title: `Page returns HTTP ${log.mainResponse.status}`, url, viewport, actual: `${url} responded with HTTP ${log.mainResponse.status}.`, expected: 'The page loads successfully.',
		steps: [`Open ${url}`], fix: FIX_GUIDANCE.http_error_page, data: { key: String(log.mainResponse.status) } }));

	// A successful API response alone does not establish a visible UI expectation.
	// Verify only explicitly configured text on the corresponding ready page.
	const contentEvidence = [];
	const contentGaps = [];
	for (const rule of pageExpectations.filter(rule => new URL(rule.page, rule.origin).href === page.url())) {
		const result = await checkExpectedContent(page, rule, { viewport });
		out.push(...result.candidates);
		contentEvidence.push(...result.evidence);
		if (result.inconclusive) contentGaps.push(rule.id + ': ' + result.inconclusive);
	}

	// ---------- Performance ----------
	if (metrics) {
		// A late load event can be caused by background resources after the
		// main content is visible. Only slow paint belongs to the LCP check.
		const slowPaint = metrics.lcpMs > 4000;
		if (slowPaint || metrics.loadMs > 8000) {
			const key = slowPaint ? 'slow_load' : 'late_load_event';
			out.push(candidate({ detector: 'page.' + key, category: 'performance', severity: metrics.lcpMs > 6000 || metrics.loadMs > 12000 ? 'medium' : 'low', confidence: 0.6,
				title: slowPaint ? `Page is slow to show its main content (${Math.round(metrics.lcpMs / 100) / 10}s)`
					: `Page load event took ${Math.round(metrics.loadMs / 100) / 10} s`, url, viewport,
				actual: `Largest contentful paint ${metrics.lcpMs ?? 'n/a'} ms, load event ${metrics.loadMs ?? 'n/a'} ms.`,
				expected: slowPaint ? 'Main content appears within 2.5 s (good) and no later than 4 s.' : 'The page load event fires within the QA threshold of 8 s.',
				fix: slowPaint ? FIX_GUIDANCE.slow_load : 'Inspect the slowest resources that delay the load event and defer nonessential requests.',
				data: { key } }));
		}
		if (metrics.cls > 0.1) out.push(candidate({ detector: 'page.layout_shift', category: 'animation', severity: metrics.cls > 0.25 ? 'medium' : 'low', confidence: 0.8,
			title: `Layout jumps while the page loads (CLS ${metrics.cls})`, url, viewport,
			actual: `Cumulative layout shift is ${metrics.cls}.${metrics.shiftSources.length ? ` Shifted elements: ${metrics.shiftSources.map(item => `${item.nodes.join(', ') || 'unknown'} (${item.value} at ${item.at} ms)`).join('; ')}.` : ''}`,
			expected: 'Content stays put while loading (CLS below 0.1).', fix: FIX_GUIDANCE.layout_shift, data: { key: 'cls' } }));
		if (metrics.transferBytes > 5_000_000) out.push(candidate({ detector: 'page.heavy_page', category: 'performance', severity: 'low', confidence: 0.7,
			title: `Page downloads ${Math.round(metrics.transferBytes / 100000) / 10} MB`, url, viewport,
			actual: `Total transfer ${metrics.transferBytes} bytes.${metrics.largeResources.length ? ` Largest: ${metrics.largeResources.map(item => `${item.url.split('/').pop().slice(0, 50)} (${Math.round(item.bytes / 1000)} KB)`).join(', ')}.` : ''}`,
			expected: 'Pages stay well under 3 MB, especially on mobile.', fix: FIX_GUIDANCE.heavy_page, data: { key: 'heavy' } }));
		if (metrics.longestTaskMs > 300) out.push(candidate({ detector: 'page.long_tasks', category: 'performance', severity: metrics.longestTaskMs > 800 ? 'medium' : 'low', confidence: 0.6,
			title: `Main thread blocked for ${metrics.longestTaskMs} ms`, url, viewport, actual: `${metrics.longTasks} long tasks; the longest took ${metrics.longestTaskMs} ms, during which the page cannot respond to input.`,
			expected: 'No single task blocks the main thread for more than 200 ms.', fix: FIX_GUIDANCE.long_tasks, data: { key: 'long_tasks' } }));
		if (metrics.mixedContent.length) out.push(candidate({ detector: 'security.mixed_content', category: 'security', severity: 'medium', confidence: 0.9,
			title: 'HTTPS page loads insecure HTTP resources', url, viewport, actual: `Insecure resources: ${metrics.mixedContent.join(', ')}.`,
			expected: 'Every resource on an HTTPS page is loaded over HTTPS.', fix: FIX_GUIDANCE.mixed_content, data: { key: 'mixed', siteWide: true } }));
	}
	const visualEvidence = [...review.notes].slice(0, 10);
	if (contrastChecks.length) {
		const peak = Math.max(...contrastChecks.map(sample => sample.measured));
		const below = Math.max(...contrastChecks.map(sample => sample.below));
		visualEvidence.push('Contrast sampled at ' + contrastChecks.length + ' scroll positions. Peak text samples per position: '
			+ peak + '. Peak below threshold: ' + below + '. Distinct targets sent for pixel checks: ' + contrastSamples.size + '.');
	}
	return { candidates: out, metrics, visualEvidence, visualGap: review.gap, contentEvidence,
		contentGap: contentGaps.length ? contentGaps.join('; ') : undefined };
}
