/**
 * PROMPT B · Phase 3 (#25017) — DOM inspection validation checks.
 *
 * Ground-truth assertions: run the real `runDomInspectionForEdge` on the
 * scenario pages and verify extraction accuracy against the KNOWN page
 * content, not merely "it returned".
 */
import { runDomInspectionForEdge } from '../../edge/domInspection.js';

export const DOM_CHECKS_VERSION = '1.0.0';

/** Ground truth for /normal on the scenario pages server. */
const NORMAL_GROUND_TRUTH = {
	// The /normal fixture: 1 nav link, 1 form button ("Go"), 1 normal-btn.
	// NOTE: the submit button is inside <form> inside <main>; the a11y-excluded
	// hidden div has one link... verified against the actual page source:
	//   nav>a(Home), main>button#normal-btn(A button), form>button(Go).
	tagCounts: { html: 1, h1: 1, button: 2, a: 1, input: 2, table: 1, ul: 1, li: 2, img: 1, form: 1, label: 1, nav: 1, main: 1, div: 1 },
	ids: ['normal-btn', 'q', 'hidden-div', 'disabled-input'],
	buttonTexts: ['A button', 'Go'],
	hiddenIds: ['hidden-div'],
	disabledIds: ['disabled-input'],
	imgAlts: ['Described image'],
	headingTexts: ['Normal webpage scenario'],
	tables: 1,
	lists: 1,
};

function countByTag(records) {
	const out = {};
	for (const r of records) out[r.tagName] = (out[r.tagName] ?? 0) + 1;
	return out;
}

function finders(records) {
	return {
		byId: (id) => records.find(r => r.attributes?.id === id) ?? null,
		byTag: (tag) => records.filter(r => r.tagName === tag),
	};
}

/** E2E-P03-001 — extraction accuracy vs /normal ground truth. */
export async function checkDomInspectionAccuracy({ page }) {
	const started = Date.now();
	const result = await runDomInspectionForEdge({ page, sessionId: 'e2e-p03' });
	const records = result.records ?? [];
	const tags = countByTag(records);
	const { byId, byTag } = finders(records);
	const failures = [];

	if (result.status?.inspectionStatus !== 'completed') failures.push(`inspection status: ${JSON.stringify(result.status)}`);

	// element counts by tag
	for (const [tag, expected] of Object.entries(NORMAL_GROUND_TRUTH.tagCounts)) {
		const actual = tags[tag] ?? 0;
		if (actual !== expected) failures.push(`tag ${tag}: expected ${expected}, got ${actual}`);
	}
	// ids present
	for (const id of NORMAL_GROUND_TRUTH.ids) {
		if (!byId(id)) failures.push(`missing element with id=${id}`);
	}
	// button texts
	const buttonTexts = byTag('button').map(b => (b.text ?? '').trim());
	for (const t of NORMAL_GROUND_TRUTH.buttonTexts) {
		if (!buttonTexts.includes(t)) failures.push(`missing button text "${t}"`);
	}
	// heading text
	const headings = byTag('h1').map(h => (h.text ?? '').trim());
	for (const t of NORMAL_GROUND_TRUTH.headingTexts) {
		if (!headings.includes(t)) failures.push(`missing h1 text "${t}"`);
	}
	// images with alt
	const imgs = byTag('img');
	if (imgs.length !== 1) failures.push(`img count: ${imgs.length}`);
	else if (imgs[0].aria?.alt !== 'Described image' && imgs[0].attributes?.alt !== 'Described image') {
		failures.push(`img alt not extracted: ${JSON.stringify(imgs[0].aria ?? imgs[0].attributes)}`);
	}
	// tables/lists
	if (byTag('table').length !== 1) failures.push('table not extracted');
	if (byTag('ul').length !== 1) failures.push('ul not extracted');
	if (byTag('li').length !== 2) failures.push(`li count: ${byTag('li').length}`);

	// hierarchy: every record's parent must exist and precede nothing invalid
	const ids = new Set(records.map(r => r.elementId));
	for (const r of records) {
		if (r.parentElementId && !ids.has(r.parentElementId)) failures.push(`${r.elementId} has unknown parent ${r.parentElementId}`);
	}
	// the h1's parent is body
	const h1 = byTag('h1')[0];
	const body = byTag('body')[0];
	if (h1 && body && h1.parentElementId !== body.elementId) failures.push('h1 parent is not body');

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 8).join('; ') : null,
		evidence: {
			inspectionStatus: result.status?.inspectionStatus,
			counts: result.counts,
			tagCounts: tags,
			durationMs: Date.now() - started,
			recordCount: records.length,
		},
	};
}

/** E2E-P03-002 — hidden/visible + disabled/read-only states. */
export async function checkDomInspectionStates({ page }) {
	const started = Date.now();
	const result = await runDomInspectionForEdge({ page, sessionId: 'e2e-p03' });
	const records = result.records ?? [];
	const { byId } = finders(records);
	const failures = [];

	const hidden = byId('hidden-div');
	if (!hidden) failures.push('hidden-div missing');
	else {
		if (hidden.visibilityState !== 'hidden' && hidden.visibilityState !== 'not-visible') {
			failures.push(`hidden-div visibilityState: ${hidden.visibilityState}`);
		}
		if (hidden.computed?.display === 'block') failures.push('hidden-div computed display should not be block');
	}

	const visibleBtn = byId('normal-btn');
	if (!visibleBtn) failures.push('normal-btn missing');
	else if (visibleBtn.visibilityState !== 'visible') failures.push(`normal-btn visibilityState: ${visibleBtn.visibilityState}`);

	const disabled = byId('disabled-input');
	if (!disabled) failures.push('disabled-input missing');
	else if (disabled.interactionState?.disabled !== true) failures.push(`disabled-input interactionState.disabled: ${JSON.stringify(disabled.interactionState)}`);

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			hiddenDiv: hidden ? { visibilityState: hidden.visibilityState, display: hidden.computed?.display } : null,
			disabledInput: disabled ? { interactionState: disabled.interactionState } : null,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-P03-003 — dynamic element update appears in extraction. */
export async function checkDomInspectionDynamic({ page }) {
	const started = Date.now();
	// Apply a mutation the inspection must then see.
	await page.evaluate(() => {
		const el = document.createElement('div');
		el.id = 'e2e-dynamic-added';
		el.className = 'dyn';
		el.textContent = 'added after load';
		document.body.appendChild(el);
	});
	const result = await runDomInspectionForEdge({ page, sessionId: 'e2e-p03' });
	const records = result.records ?? [];
	const added = records.find(r => r.attributes?.id === 'e2e-dynamic-added');
	const failures = [];
	if (!added) failures.push('dynamically added element not extracted');
	else {
		if ((added.text ?? '').trim() !== 'added after load') failures.push(`added element text: ${added.text}`);
		if (added.attributes?.class !== 'dyn') failures.push(`added element class: ${added.attributes?.class}`);
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			addedElement: added ? { id: added.attributes.id, text: added.text, class: added.attributes.class } : null,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-SEC-003 — untrusted content never executed during inspection. */
export async function checkUntrustedContent({ page }) {
	const started = Date.now();
	await page.goto(page.url().replace(/\/untrusted$/, '/untrusted'), { waitUntil: 'load' });
	const result = await runDomInspectionForEdge({ page, sessionId: 'e2e-sec' });
	const executed = await page.evaluate(() => window.__injectionExecuted === true);
	return {
		status: executed ? 'Failed' : 'Passed',
		reason: executed ? 'script-injection payload executed on the untrusted page during inspection' : null,
		evidence: {
			injectionExecuted: executed,
			inspectionStatus: result.status?.inspectionStatus,
			durationMs: Date.now() - started,
		},
	};
}

/**
 * E2E-COV-002 — large DOM page extraction (bounded accuracy check).
 * `fixture` selects the ground-truth shape: 'rows' (/large-dom — 5000 .row
 * rX divs) or 'sections' (/large-app — 20 sections × 50 .app-item divs).
 */
export async function checkLargeDomExtraction({ page, fixture = 'rows' }) {
	const started = Date.now();
	const result = await runDomInspectionForEdge({ page, sessionId: 'e2e-cov' });
	const records = result.records ?? [];
	// The inspection may cap nodes (limits) — accuracy means: it extracted a
	// bounded, substantial subset with consistent shape, and reported its cap.
	const capped = (result.counts?.excluded ?? 0) > 0 || result.status?.inspectionStatus === 'completed';
	const failures = [];
	let shape = null;
	if (fixture === 'sections') {
		const items = records.filter(r => /(?:^|\s)app-item(?:\s|$)/.test(r.attributes?.class ?? '')).length;
		const sections = records.filter(r => r.tagName === 'section').length;
		if (records.length < 100) failures.push(`large app extraction too small: ${records.length}`);
		if (items < 50) failures.push(`app-item count unexpected: ${items}`);
		if (sections < 5) failures.push(`section count unexpected: ${sections}`);
		shape = { appItems: items, sections };
	} else {
		const rowDivs = records.filter(r => r.tagName === 'div' && /(?:^|\s)r\d(?:\s|$)/.test(r.attributes?.class ?? '')).length;
		if (records.length < 100) failures.push(`large DOM extraction too small: ${records.length}`);
		if (rowDivs < 100) failures.push(`row div count unexpected: ${rowDivs}`);
		shape = { rowDivs };
	}
	if (!capped) failures.push('inspection did not report a bounded/complete status');
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			counts: result.counts,
			...shape,
			durationMs: Date.now() - started,
			recordCount: records.length,
		},
	};
}

/** E2E-COV-003 — complex nested DOM hierarchy. */
export async function checkNestedDomHierarchy({ page }) {
	const started = Date.now();
	const result = await runDomInspectionForEdge({ page, sessionId: 'e2e-cov' });
	const records = result.records ?? [];
	const byId = (id) => records.find(r => r.attributes?.id === id) ?? null;
	const failures = [];
	const leaf = byId('deep-leaf');
	const bottom = byId('level-bottom');
	if (!leaf) failures.push('deep-leaf missing');
	if (!bottom) failures.push('level-bottom missing (12-deep chain not extracted)');
	// chain integrity: level-2..level-13 parents each point at the previous
	if (bottom) {
		let node = bottom, depth = 0;
		const ids = new Set(records.map(r => r.elementId));
		while (node?.parentElementId && ids.has(node.parentElementId) && depth < 15) {
			node = records.find(r => r.elementId === node.parentElementId);
			depth++;
		}
		if (depth < 12) failures.push(`nested chain depth from level-bottom: ${depth} (expected >= 12)`);
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			recordCount: records.length,
			hasDeepLeaf: Boolean(leaf),
			hasLevelBottom: Boolean(bottom),
			durationMs: Date.now() - started,
		},
	};
}
