/**
 * Safari DOM Intelligence Engine — Phase 07 · WCAG 2.2 color contrast
 * analysis engine (ticket #23883).
 *
 * PURE: operates over the Safari a11y records (mapped shape) whose computed
 * styles carry color/backgroundColor/opacity/fontSize/fontWeight harvested
 * by the in-page extraction script. The Chrome pipeline has no contrast
 * fields (axe covers it there) — this module is genuinely new.
 *
 * WCAG 2.2 thresholds:
 *   - 4.5:1  normal text                (SC 1.4.3)
 *   - 3:1    large text ≥18pt (~24px) regular or ≥14pt (~18.66px) bold (SC 1.4.3)
 *   - 3:1    UI component boundaries / graphical objects    (SC 1.4.11)
 *
 * Honesty rules (prompt §2.9 Important notes):
 *   - transparent backgrounds resolve by walking the record tree to the
 *     nearest OPAQUE ancestor background captured in the same harvest
 *   - gradients / background images / unresolved rgba stacking / overlapping
 *     content → finding status Needs-Manual-Review with a reason — a ratio
 *     is NEVER guessed for uncertain combinations
 *   - placeholder text and disabled text are advisory, not failures
 *
 * Unit-tested against WCAG-published pairs (black/white 21:1,
 * #767676/white 4.54:1 AA boundary, #999/white 2.85:1).
 *
 * HONESTY: pure math + logic, labeled-fake records; no Safari behavior
 * claimed. Live validation deferred (no macOS endpoint).
 */

export const CONTRAST_THRESHOLDS = {
	normalText: 4.5,
	largeText: 3,
	uiComponent: 3
};

/** Large text: ≥18pt (24px) regular, or ≥14pt (18.66px) bold (SC 1.4.3). */
export function isLargeText(record) {
	const size = parsePx(record.computed?.fontSize);
	if (size == null) return false;
	const weight = String(record.computed?.fontWeight ?? '400');
	const bold = weight === 'bold' || (Number(weight) >= 700);
	return bold ? size >= 18.66 : size >= 24;
}

const parsePx = value => {
	const m = String(value ?? '').match(/^([\d.]+)px$/);
	return m ? parseFloat(m[1]) : null;
};

/**
 * WCAG relative luminance (sRGB, definition in Understanding WCAG 2.x).
 * Accepts 'rgb(r,g,b)', 'rgba(r,g,b,a)', '#rrggbb', '#rgb'.
 * Returns null for unparseable values (honest — never guessed).
 */
export function relativeLuminance(color) {
	const rgb = parseColor(color);
	if (!rgb) return null;
	const [r, g, b] = rgb.map(channel => {
		const c = channel / 255;
		return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function parseColor(color) {
	const value = String(color ?? '').trim();
	if (!value) return null;
	const rgbMatch = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
	if (rgbMatch) {
		return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3]), rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1];
	}
	const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
	if (hexMatch) {
		const hex = hexMatch[1];
		if (hex.length === 3) {
			return [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16), 1];
		}
		return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), 1];
	}
	return null;
}

/** WCAG contrast ratio; null when either color is unparseable. */
export function contrastRatio(foreground, background) {
	const l1 = relativeLuminance(foreground);
	const l2 = relativeLuminance(background);
	if (l1 == null || l2 == null) return null;
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

function round2(value) {
	return Math.round(value * 100) / 100;
}

/**
 * Resolves the effective background for a record by walking its ancestors
 * (record tree via parentElementId) to the nearest OPAQUE background.
 * Returns { background, resolvedFrom, unresolvedReason? }.
 * Transparent 'rgba(...,0)' is skipped; a gradient or background-image
 * is an uncertainty (manual review), never a substitute color.
 */
export function resolveEffectiveBackground(record, recordsById) {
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
				// fully transparent — keep walking; but a gradient behind it is uncertain
				if (gradient) {
					return { background: null, resolvedFrom: null, unresolvedReason: 'background is transparent over a gradient — effective background cannot be computed from styles' };
				}
			} else {
				// partial alpha: compositing over an unknown parent is uncertain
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

/** Text-bearing elements this engine evaluates. */
function isTextBearing(record) {
	const tag = String(record.tagName);
	if (['script', 'style', 'svg', 'path', 'iframe', 'title', 'meta', 'head', 'link', 'noscript', 'template', 'base'].includes(tag)) return false;
	const text = String(record.directText ?? record.text ?? '').trim();
	return text.length > 0;
}

function isPlaceholderStyled(record) {
	// placeholder text is rendered in the input's ::placeholder — a separate
	// pseudo-element whose color was NOT harvested; advisory only.
	return ['input', 'textarea'].includes(String(record.tagName)) && String(record.text ?? '').trim() === '';
}

function isDisabledControl(record) {
	return record.interactionState?.disabled === true;
}

/**
 * Runs contrast analysis over mapped records.
 * @returns {{ check, status, issues, findings: array, summary: object }}
 * findings use the standard a11y finding shape via a11yFinding so the
 * report pipeline can consume them (classification vocabulary:
 *   - ratio below threshold → potential_violation (automated measurement)
 *   - uncertain background → inconclusive (Needs-Manual-Review)
 *   - placeholder/disabled → best_practice / informational (advisory)
 */
export function analyzeContrast(mapped, { pageUrl, stepId } = {}) {
	const records = mapped.domRecords ?? [];
	const byId = new Map(records.map(r => [r.elementId, r]));
	const findings = [];
	const issues = [];
	const summary = { evaluated: 0, pass: 0, fail: 0, manualReview: 0, advisory: 0 };

	for (const record of records) {
		if (!isTextBearing(record) && !isPlaceholderStyled(record)) continue;
		const foreground = String(record.computed?.color ?? '').trim();
		if (!foreground) continue;

		// advisory paths first (placeholder / disabled) — never hard failures
		if (isPlaceholderStyled(record)) {
			summary.advisory += 1;
			findings.push(findingFor(record, {
				rule: 'contrast.placeholder_unmeasured',
				title: 'Placeholder text contrast not measured',
				description: 'The field\'s placeholder pseudo-element color is separate from the input color and was not harvested. Placeholder text often fails contrast while the value text passes.',
				actual: 'Placeholder color unknown (not harvested).',
				expected: 'Placeholder text also meets its contrast threshold (or is not relied on as the only cue).',
				fix: 'Measure ::placeholder color, or avoid using placeholder text as the primary label.',
				evidence: `<${record.tagName} placeholder="…">`,
				classification: 'informational',
				severity: 'low',
				wcag: ['1.4.3'],
				status: 'Needs-Manual-Review'
			}, { pageUrl, stepId }));
			continue;
		}
		if (isDisabledControl(record)) {
			summary.advisory += 1;
			findings.push(findingFor(record, {
				rule: 'contrast.disabled_text_advisory',
				title: 'Disabled control text contrast not enforced',
				description: 'Disabled controls are exempt from the contrast minimums in practice (WCAG 1.4.3 applies to enabled text), but very low contrast can still make recovery from errors harder.',
				actual: `Disabled control text at foreground ${foreground}.`,
				expected: 'Disabled state is perceivable, and the same control in its enabled state meets contrast.',
				fix: 'Verify the enabled state meets contrast; keep disabled text perceivable enough to read.',
				evidence: `<${record.tagName} disabled>`,
				classification: 'best_practice',
				severity: 'low',
				wcag: ['1.4.3'],
				status: 'Needs-Manual-Review'
			}, { pageUrl, stepId }));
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
			findings.push(findingFor(record, {
				rule: 'contrast.background_uncertain',
				title: 'Text contrast could not be computed from styles',
				description: `The effective background could not be determined: ${effective.unresolvedReason ?? 'unresolved'}. Automated style analysis cannot compute a ratio here; a guessed ratio would be fabricated evidence.`,
				actual: `Foreground ${foreground}; background uncertain (${effective.unresolvedReason ?? 'unknown'}).`,
				expected: 'Foreground/background pairs are measurable, or the case is documented for manual review.',
				fix: 'Measure the rendered pixels (screenshot sampling) or set an explicit opaque background color.',
				evidence: `<${record.tagName} style="color:${foreground}; background:${String(record.computed?.backgroundColor ?? '')}">`,
				classification: 'inconclusive',
				severity: 'low',
				wcag: ['1.4.3'],
				status: 'Needs-Manual-Review',
				data: { unresolvedReason: effective.unresolvedReason }
			}, { pageUrl, stepId }));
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
		const text = String(record.directText ?? record.text ?? '').trim().slice(0, 60);
		if (ratio < threshold) {
			summary.fail += 1;
			findings.push(findingFor(record, {
				rule: 'contrast.text_insufficient',
				title: `Text contrast ${round2(ratio)}:1 is below ${large ? 'large-text' : 'normal-text'} AA`,
				description: `The text "${text}" has a computed contrast ratio of ${round2(ratio)}:1, below the WCAG 2.2 AA minimum of ${threshold}:1${large ? ' for large text' : ''}. Users with low vision or in bright environments may not be able to read it.`,
				actual: `color ${foreground} on ${effective.background} → ${round2(ratio)}:1 (threshold ${threshold}:1).`,
				expected: `Contrast ratio of at least ${threshold}:1.`,
				fix: 'Darken the text or lighten the background until the ratio meets the threshold.',
				evidence: `<${record.tagName} style="color:${foreground}; background:${effective.background}">${text}</${record.tagName}>`,
				classification: 'potential_violation',
				severity: 'medium',
				wcag: ['1.4.3'],
				status: 'Failed',
				data: { ratio: round2(ratio), threshold, largeText: large, foreground, background: effective.background, resolvedFrom: effective.resolvedFrom }
			}, { pageUrl, stepId }));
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

/** Minimal finding builder (same envelope as finding.js, no import cycle). */
function findingFor(record, fields, { pageUrl, stepId }) {
	return {
		id: `a11y-contrast-${record.elementId}-${fields.rule.replace(/\./g, '-')}`,
		source: 'a11y',
		detector: `a11y.${fields.rule}`,
		rule: fields.rule,
		title: fields.title,
		description: fields.description,
		classification: fields.classification,
		severity: fields.severity,
		wcag: fields.wcag ?? [],
		url: pageUrl ?? '',
		stepId: stepId ?? null,
		actual: fields.actual,
		expected: fields.expected,
		fix: fields.fix,
		evidence: fields.evidence,
		data: { ...fields.data, sources: ['safari-contrast'], status: fields.status },
		ts: new Date().toISOString(),
		elementMapping: {
			element: {
				elementId: record.elementId,
				domFingerprint: `${String(record.tagName).toLowerCase()}#${record.elementId}`,
				tag: String(record.tagName).toLowerCase(),
				accessibleName: record.accessibleName ?? '',
				rect: record.rect ?? undefined,
				frameRef: 'main'
			},
			mappingStatus: 'mapped',
			ruleId: fields.rule,
			pageUrl, stepId
		}
	};
}
