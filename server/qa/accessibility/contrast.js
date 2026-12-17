/**
 * Native colour-contrast analysis (full-a11y plan, Phase 1 — #25085).
 *
 * Port of the Safari Phase 07 contrast engine (server/safari/a11yContrast.js)
 * onto the QA engine's DOM records, so the QA path measures contrast natively
 * (axe is no longer the only source). PURE: operates over domRecords whose
 * computed styles carry color/backgroundColor/backgroundColor…
 *
 * IMPORTANT — harvest contract: the Phase 3 DOM inventory (dom/extract.js)
 * does NOT carry computed color/backgroundColor/fontWeight/fontWeight. This
 * check runs a small, read-only in-page probe (page.evaluate) to harvest
 * exactly those computed fields for text-bearing elements, keyed by the same
 * document-order index the records use, then resolves effective backgrounds by
 * walking the record parentElementId chain. On pages where the harvest cannot
 * run (evaluate failure) the check reports 'failed' honestly — never a guess.
 *
 * WCAG 2.2 thresholds:
 *   - 4.5:1  normal text                (SC 1.4.3)
 *   - 3:1    large text ≥24px regular / ≥18.66px bold (SC 1.4.3)
 *
 * Honesty rules (same as Safari port):
 *   - transparent backgrounds resolve by walking the record tree to the
 *     nearest OPAQUE ancestor background captured in the same harvest
 *   - gradients / background images / unresolved rgba stacking → finding
 *     'contrast.background_uncertain' (inconclusive) — a ratio is NEVER
 *     guessed for uncertain combinations
 *   - placeholder text and disabled text are advisory, not failures
 */
import { makeFinding, isHiddenFromAt } from './checksCommon.js';
import { sanitizeEvidenceText } from './htmlSanitize.js';
import { CONTRAST_THRESHOLDS, isLargeText, parseColor, contrastRatio } from '../../safari/a11yContrast.js';

/** Text-bearing elements this check evaluates (same filter as Safari). */
const NON_TEXT_TAGS = new Set(['script', 'style', 'svg', 'path', 'iframe', 'title', 'meta', 'head', 'link', 'noscript', 'template', 'base']);

function isTextBearing(record) {
	if (NON_TEXT_TAGS.has(String(record.tagName))) return false;
	const text = String(record.directText ?? record.text ?? '').trim();
	return text.length > 0;
}

function isPlaceholderStyled(record) {
	return ['input', 'textarea'].includes(String(record.tagName)) && String(record.text ?? '').trim() === '';
}

function isDisabledControl(record) {
	return record.interactionState?.disabled === true;
}

/**
 * In-page harvest of the computed color fields the Phase 3 inventory lacks.
 * Read-only; runs once per scan; keyed by STABLE NODE IDENTITY (tag + id +
 * class list), not by raw position — the Phase 3 extraction applies
 * depth/limit filtering the harvest does not, so positional pairing can
 * misattribute styles on filtered pages. A record joins a harvested node only
 * when tag + id + classes match; ambiguous identities (same tag, no id, no
 * classes) join by document-order index within the same-tag group, and any
 * record that cannot join is honestly left unmeasured (recorded as an issue).
 * Harvest shape per node: { tag, id, classes, n, color, backgroundColor,
 * backgroundImage, fontSize, fontWeight } — colors only, nothing sensitive.
 */
const CONTRAST_HARVEST_SCRIPT = `(() => {
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  const out = [];
  const sameTagCounts = new Map();
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeType !== 1) continue;
    if (!node.isConnected) continue;
    const style = window.getComputedStyle(node);
    const tag = node.tagName.toLowerCase();
    const n = sameTagCounts.get(tag) ?? 0;
    sameTagCounts.set(tag, n + 1);
    out.push({
      tag,
      id: node.id || null,
      classes: node.className && typeof node.className === 'string' ? node.className.split(/\\s+/).filter(Boolean).join(' ') : '',
      n,
      color: style.color,
      backgroundColor: style.backgroundColor,
      backgroundImage: style.backgroundImage,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight
    });
  }
  return { nodes: out };
})()`;

/**
 * Runs the contrast check over the harvested computed-style records.
 * Records are the QA domRecords; each gains the harvested style fields
 * (color, backgroundColor, backgroundImage, fontWeight) — fontSize already
 * exists in computed.
 *
 * @param {Array} domRecords QA DOM records (document order)
 * @param {object} options { page, joinIndex, pageUrl, stepId }
 * @returns checkResult envelope with findings + summary
 */
export async function checkContrast(domRecords, { page, joinIndex, pageUrl, stepId } = {}) {
	if (!domRecords.length) return { check: 'contrast', findings: [], status: 'skipped', issues: [{ check: 'contrast', reason: 'DOM inventory unavailable.' }] };
	if (!page || typeof page.evaluate !== 'function') {
		return { check: 'contrast', findings: [], status: 'failed', issues: [{ check: 'contrast', reason: 'No live page available for the computed-style harvest.' }] };
	}

	let harvest;
	try {
		harvest = await page.evaluate(CONTRAST_HARVEST_SCRIPT);
	} catch (error) {
		return {
			check: 'contrast', findings: [],
			status: 'failed',
			issues: [{ check: 'contrast', reason: `computed-style harvest failed: ${String(error?.message ?? error).slice(0, 140)}` }]
		};
	}

	// Join the harvest to the records by STABLE IDENTITY, not raw position.
	// 1. id-bearing nodes join by id (unique by DOM contract).
	// 2. Otherwise tag+classes join by document-order index within the same
	//    tag group (the extraction emits records in document order per tag,
	//    so the Nth record of tag T pairs with the Nth harvested node of
	//    tag T with the same class list — filtering one node out shifts
	//    nothing, because ids and class lists are re-checked per pair).
	// 3. A record with NO join is honestly left unmeasured (recorded as an
	//    issue) — a wrong pairing would fabricate evidence.
	const harvested = Array.isArray(harvest?.nodes) ? harvest.nodes : [];
	const issues = [];
	const unmeasured = [];

	const byDomId = new Map(); // id → harvested node
	const byTagClasses = new Map(); // 'tag|classes' → [harvested nodes in order]
	for (const node of harvested) {
		if (node.id) byDomId.set(String(node.id), node);
		const key = `${node.tag}|${node.classes ?? ''}`;
		if (!byTagClasses.has(key)) byTagClasses.set(key, []);
		byTagClasses.get(key).push(node);
	}
	const tagClassCursor = new Map(); // key → next index into byTagClasses[key]

	const aligned = new Map();
	for (const record of domRecords) {
		const tag = String(record.tagName ?? '').toLowerCase();
		const domId = record.attributes?.id ? String(record.attributes.id) : null;
		let node = null;
		if (domId && byDomId.has(domId) && byDomId.get(domId).tag === tag) {
			node = byDomId.get(domId);
		} else {
			const classes = String(record.attributes?.class ?? '').split(/\s+/).filter(Boolean).join(' ');
			const key = `${tag}|${classes}`;
			const bucket = byTagClasses.get(key);
			if (bucket) {
				const cursor = tagClassCursor.get(key) ?? 0;
				if (cursor < bucket.length) {
					node = bucket[cursor];
					tagClassCursor.set(key, cursor + 1);
				}
			}
		}
		if (node) {
			aligned.set(record.elementId, { ...record, computed: { ...record.computed, color: node.color, backgroundColor: node.backgroundColor, backgroundImage: node.backgroundImage, fontSize: node.fontSize, fontWeight: node.fontWeight } });
		} else {
			unmeasured.push(record.elementId);
		}
	}
	if (unmeasured.length) {
		issues.push({ check: 'contrast', reason: `${unmeasured.length} record(s) could not be matched to harvested styles (filtered or shadow-DOM nodes) — left unmeasured, no fabricated pairing` });
	}

	const byId = new Map(aligned.values().map(r => [r.elementId, r]));
	const findings = [];
	const summary = { evaluated: 0, pass: 0, fail: 0, manualReview: 0, advisory: 0 };

	for (const record of aligned.values()) {
		if (isHiddenFromAt(record)) continue;
		if (!isTextBearing(record) && !isPlaceholderStyled(record)) continue;
		const foreground = String(record.computed?.color ?? '').trim();
		if (!foreground) continue;

		// advisory paths first (placeholder / disabled) — never hard failures
		if (isPlaceholderStyled(record)) {
			summary.advisory += 1;
			findings.push(contrastFinding(record, {
				rule: 'contrast.placeholder_unmeasured',
				title: 'Placeholder text contrast not measured',
				description: 'The field\'s placeholder pseudo-element color is separate from the input color and was not harvested. Placeholder text often fails contrast while the value text passes.',
				actual: 'Placeholder color unknown (not harvested).',
				expected: 'Placeholder text also meets its contrast threshold (or is not relied on as the only cue).',
				fix: 'Measure ::placeholder color, or avoid using placeholder text as the primary label.',
				evidence: `<${record.tagName} placeholder="…">`,
				classification: 'informational',
				severity: 'low'
			}, { joinIndex, pageUrl, stepId }));
			continue;
		}
		if (isDisabledControl(record)) {
			summary.advisory += 1;
			findings.push(contrastFinding(record, {
				rule: 'contrast.disabled_text_advisory',
				title: 'Disabled control text contrast not enforced',
				description: 'Disabled controls are exempt from the contrast minimums in practice (WCAG 1.4.3 applies to enabled text), but very low contrast can still make recovery from errors harder.',
				actual: `Disabled control text at foreground ${foreground}.`,
				expected: 'Disabled state is perceivable, and the same control in its enabled state meets contrast.',
				fix: 'Verify the enabled state meets contrast; keep disabled text perceivable enough to read.',
				evidence: `<${record.tagName} disabled>`,
				classification: 'best_practice',
				severity: 'low'
			}, { joinIndex, pageUrl, stepId }));
			continue;
		}

		const fg = parseColor(foreground);
		if (!fg) {
			issues.push(`unparseable foreground color "${foreground}" on ${record.elementId}`);
			continue;
		}

		const effective = resolveEffectiveBackground(record, byId);
		if (!effective.background) {
			summary.manualReview += 1;
			findings.push(contrastFinding(record, {
				rule: 'contrast.background_uncertain',
				title: 'Text contrast could not be computed from styles',
				description: `The effective background could not be determined: ${effective.unresolvedReason ?? 'unresolved'}. Automated style analysis cannot compute a ratio here; a guessed ratio would be fabricated evidence.`,
				actual: `Foreground ${foreground}; background uncertain (${effective.unresolvedReason ?? 'unknown'}).`,
				expected: 'Foreground/background pairs are measurable, or the case is documented for manual review.',
				fix: 'Measure the rendered pixels (screenshot sampling) or set an explicit opaque background color.',
				evidence: `<${record.tagName} style="color:${foreground}; background:${String(record.computed?.backgroundColor ?? '')}">`,
				classification: 'inconclusive',
				severity: 'low'
			}, { joinIndex, pageUrl, stepId, data: { unresolvedReason: effective.unresolvedReason } }));
			continue;
		}

		const ratio = contrastRatio(foreground, effective.background);
		if (ratio == null) {
			summary.manualReview += 1;
			issues.push(`ratio computation failed for ${record.elementId}`);
			continue;
		}

		summary.evaluated += 1;
		const large = isLargeText(record);
		const threshold = large ? CONTRAST_THRESHOLDS.largeText : CONTRAST_THRESHOLDS.normalText;
		const text = sanitizeEvidenceText(String(record.directText ?? record.text ?? '').trim().slice(0, 60), 60);
		const round2 = value => Math.round(value * 100) / 100;
		if (ratio < threshold) {
			summary.fail += 1;
			findings.push(contrastFinding(record, {
				rule: 'contrast.text_insufficient',
				title: `Text contrast ${round2(ratio)}:1 is below ${large ? 'large-text' : 'normal-text'} AA`,
				description: `The text "${text}" has a computed contrast ratio of ${round2(ratio)}:1, below the WCAG 2.2 AA minimum of ${threshold}:1${large ? ' for large text' : ''}. Users with low vision or in bright environments may not be able to read it.`,
				actual: `color ${foreground} on ${effective.background} → ${round2(ratio)}:1 (threshold ${threshold}:1).`,
				expected: `Contrast ratio of at least ${threshold}:1.`,
				fix: 'Darken the text or lighten the background until the ratio meets the threshold.',
				evidence: `<${record.tagName} style="color:${foreground}; background:${effective.background}">${text}</${record.tagName}>`,
				classification: 'potential_violation',
				severity: 'medium'
			}, { joinIndex, pageUrl, stepId, data: { ratio: round2(ratio), threshold, largeText: large, foreground, background: effective.background, resolvedFrom: effective.resolvedFrom } }));
		} else {
			summary.pass += 1;
		}
	}

	return {
		check: 'contrast',
		status: issues.length ? 'partially-completed' : 'completed',
		issues,
		findings,
		summary
	};
}

/**
 * Same algorithm as Safari's resolveEffectiveBackground, over QA records
 * (parentElementId chain; computed.backgroundColor/backgroundImage fields
 * supplied by the harvest).
 */
function resolveEffectiveBackground(record, recordsById) {
	let current = record;
	let hops = 0;
	const MAX_HOPS = 30;
	while (current && hops <= MAX_HOPS) {
		const bg = String(current.computed?.backgroundColor ?? '').trim();
		const image = String(current.computed?.backgroundImage ?? '').trim();
		const gradient = image && image !== 'none';
		if (bg && bg !== 'transparent') {
			const parsed = parseColor(bg);
			if (!parsed) {
				return { background: bg, resolvedFrom: current.elementId, unresolvedReason: `background color "${bg}" could not be parsed` };
			}
			const alpha = parsed[3];
			if (alpha === 1) {
				return { background: bg, resolvedFrom: current.elementId };
			}
			if (alpha === 0) {
				if (gradient) {
					return { background: null, resolvedFrom: null, unresolvedReason: 'background is transparent over a gradient — effective background cannot be computed from styles' };
				}
			} else {
				const parentBg = current.parentElementId ? recordsById.get(current.parentElementId)?.computed?.backgroundColor : null;
				if (!parentBg || String(parentBg).trim() === 'transparent') {
					return { background: null, resolvedFrom: null, unresolvedReason: `semi-transparent background (alpha ${alpha}) over an unresolved parent — effective background uncertain` };
				}
				return { background: null, resolvedFrom: null, unresolvedReason: `semi-transparent background (alpha ${alpha}) — compositing beyond style analysis, needs manual review` };
			}
		}
		if (bg === 'transparent' && gradient) {
			return { background: null, resolvedFrom: null, unresolvedReason: 'background uses a gradient — effective background varies per pixel, needs manual review' };
		}
		if (gradient && (!bg || bg === 'transparent')) {
			return { background: null, resolvedFrom: null, unresolvedReason: 'background uses a gradient — effective background varies per pixel, needs manual review' };
		}
		current = current.parentElementId ? recordsById.get(current.parentElementId) : null;
		hops += 1;
	}
	return { background: null, resolvedFrom: null, unresolvedReason: 'no opaque background found in the ancestor chain (may sit over an image or canvas)' };
}

/** Finding builder through the shared checksCommon envelope (sources: custom). */
function contrastFinding(record, fields, { joinIndex, pageUrl, stepId, data } = {}) {
	return makeFinding(record, { ...fields, joinIndex, pageUrl, stepId, data: { ...data, sources: ['custom'] } });
}
