/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · configurable filtering
 * (ticket #23807).
 *
 * Composable filter set over the change stream. Each rule is individually
 * toggleable; every filtered change is COUNTED and recorded in the
 * exclusion-rule history (which rule filtered which change) — never dropped
 * silently. Security-relevant changes carry an override: they survive any
 * generic rule. Category-level ignoring is NOT offered (never globally
 * ignore a category).
 *
 * Rule set (config QASE_SAFARI_SNAPSHOT_FILTER_*; ALL default OFF — the
 * default stream is unfiltered):
 *   - timestamps: text changes whose before/after are only time-shaped
 *   - animations: animation/style--transition shaped changes
 *   - ads: changes on ad/iframe[src*=adservice] elements
 *   - tracking-attributes: attr changes on data-* tracking attrs
 *   - css-selector: changes matching an excluded selector list
 *   - attribute-level: excluded attribute names
 *   - threshold: layout shifts under layoutThresholdPx
 *   - text-normalization: whitespace/case-only text differences
 */
import { createSafariLogger } from './logging.js';

const TIMESTAMP_SHAPE = /^\d{1,2}:\d{2}(:\d{2})?\s*(am|pm)?$/i;
const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}[T ]?\d{2}:\d{2}(:\d{2})?(\.\d+)?(z|[+-]\d{2}:?\d{2})?$/i;
const DATE_SHAPE = /^\d{1,2}\/\d{1,2}\/\d{2,4}$/;
const ANIMATION_STYLE = /^(transform|opacity|will-change|animation|transition)$/i;
const AD_SELECTOR = /(adservice|doubleclick|ad-|advert|googlesyndication|banner|sponsor)/i;
const TRACKING_ATTRIBUTE = /^(data-track|data-analytics|data-gtm|data-layer|data-pixel|data-impression|data-visit)/i;

export const FILTER_RULES = Object.freeze([
	{ id: 'timestamps', toggle: 'filterTimestamps', description: 'text changes whose before/after differ only in time-shaped content' },
	{ id: 'animations', toggle: 'filterAnimations', description: 'style/animation-transition shaped changes (transform/opacity/…)' },
	{ id: 'ads', toggle: 'filterAds', description: 'changes on ad-shaped elements (ids/classes/src matching known ad patterns)' },
	{ id: 'tracking-attributes', toggle: 'filterTrackingAttributes', description: 'attribute changes on data-* tracking attributes' },
	{ id: 'css-selector', toggle: 'filterBySelectors', description: 'changes on elements matching the excluded CSS selector fingerprint list' },
	{ id: 'attribute-level', toggle: 'filterByAttributes', description: 'changes to specifically excluded attribute names' },
	{ id: 'layout-threshold', toggle: 'filterLayoutUnderThreshold', description: 'layout shifts smaller than layoutThresholdPx' },
	{ id: 'text-normalization', toggle: 'filterNormalizedText', description: 'text changes that differ only by whitespace or letter case' },
]);

const DEFAULT_CONFIG = Object.freeze({
	filterTimestamps: false,
	filterAnimations: false,
	filterAds: false,
	filterTrackingAttributes: false,
	filterBySelectors: false,
	filterByAttributes: false,
	filterLayoutUnderThreshold: false,
	filterNormalizedText: false,
	excludedSelectors: [],
	excludedAttributes: [],
	layoutThresholdPx: 8,
	overrides: { security: true },
});

export function createSafariChangeFilter(options = {}) {
	const logger = options.logger ?? createSafariLogger();
	const config = { ...DEFAULT_CONFIG, ...(options.config ?? {}) };

	/**
	 * Applies the enabled filters to a change stream. Returns:
	 * { kept, filtered: [{change, rule, reason}], history, counts } — the
	 * filtered list is the exclusion-rule history; nothing is silently lost.
	 */
	function apply(changes) {
		const kept = [];
		const filtered = [];
		const counts = Object.fromEntries(FILTER_RULES.map(rule => [rule.id, 0]));
		for (const change of Array.isArray(changes) ? changes : []) {
			// Security override: security-relevant changes ALWAYS survive.
			if (config.overrides?.security && change.category === 'security-relevant') {
				kept.push(change);
				continue;
			}
			const hit = matchRules(change);
			if (hit) {
				filtered.push(Object.freeze({ change, rule: hit.rule, reason: hit.reason }));
				counts[hit.rule] = (counts[hit.rule] ?? 0) + 1;
			} else {
				kept.push(change);
			}
		}
		return {
			kept,
			filtered,
			counts,
			summary: { total: kept.length + filtered.length, kept: kept.length, filtered: filtered.length },
		};
	}

	function matchRules(change) {
		const type = String(change.changeType ?? '');
		const primary = String(change.fingerprint?.primary ?? '');
		const secondary = String(change.fingerprint?.secondary ?? '');
		const attributeName = String(change.attributeName ?? change.changedProperties?.[0] ?? '');

		if (config.filterTimestamps && type === 'text-change') {
			const before = String(change.previousValue?.text ?? change.previousValue ?? '');
			const after = String(change.newValue?.text ?? change.newValue ?? '');
			if (isTimestampText(before) && isTimestampText(after) && before !== after) {
				return { rule: 'timestamps', reason: `text change between two time-shaped values ("${before}" → "${after}")` };
			}
		}
		if (config.filterAnimations && (type === 'computed-style-change' || type === 'dimension-position-change')) {
			if (ANIMATION_STYLE.test(attributeName) || change.details?.some?.(d => ANIMATION_STYLE.test(String(d.attributeName ?? d.property ?? '')))) {
				return { rule: 'animations', reason: `style change on animation property "${attributeName}"` };
			}
		}
		if (config.filterAds && (AD_SELECTOR.test(primary) || AD_SELECTOR.test(secondary) || (type === 'frame-membership-change' && AD_SELECTOR.test(String(change.frameId ?? ''))))) {
			return { rule: 'ads', reason: `element matches an ad-shaped selector (${primary || secondary})` };
		}
		if (config.filterTrackingAttributes && (type === 'attribute-change' || type === 'class-change') && TRACKING_ATTRIBUTE.test(attributeName)) {
			return { rule: 'tracking-attributes', reason: `attribute "${attributeName}" is tracking-shaped (data-* analytics)` };
		}
		if (config.filterBySelectors && (config.excludedSelectors ?? []).length) {
			// Match on the fingerprint primary (#id / tag[name=…]) — the stable
			// identity, not raw CSS parsing (never a DOM query here).
			// Two honest match shapes: exact match, or a prefix match where the
			// selector is a #id or tag prefix of the primary.
			const selectorHit = (config.excludedSelectors ?? []).some(selector => primary === selector || (primary.startsWith(selector) && (selector.startsWith('#') || selector === primary.slice(0, selector.length))));
			if (selectorHit) {
				return { rule: 'css-selector', reason: `element matches an excluded selector (${primary})` };
			}
		}
		if (config.filterByAttributes && (config.excludedAttributes ?? []).includes(attributeName) && (type === 'attribute-change' || type === 'class-change')) {
			return { rule: 'attribute-level', reason: `attribute "${attributeName}" is on the excluded-attribute list` };
		}
		if (config.filterLayoutUnderThreshold && (type === 'dimension-position-change' || change.kind === 'position-shift' || change.kind === 'dimension-shift')) {
			const delta = change.delta ?? {};
			const magnitude = Math.max(Number(delta.dx ?? 0), Number(delta.dy ?? 0), Number(delta.dw ?? 0), Number(delta.dh ?? 0));
			if (magnitude > 0 && magnitude < Number(config.layoutThresholdPx)) {
				return { rule: 'layout-threshold', reason: `layout shift of ${magnitude}px is under the ${config.layoutThresholdPx}px threshold` };
			}
		}
		if (config.filterNormalizedText && type === 'text-change') {
			const before = normalizeText(String(change.previousValue?.text ?? change.previousValue ?? ''));
			const after = normalizeText(String(change.newValue?.text ?? change.newValue ?? ''));
			if (before === after && (String(change.previousValue?.text ?? change.previousValue ?? '') !== String(change.newValue?.text ?? change.newValue ?? ''))) {
				return { rule: 'text-normalization', reason: 'text differs only by whitespace or letter case' };
			}
		}
		return null;
	}

	function isTimestampText(value) {
		return TIMESTAMP_SHAPE.test(value.trim()) || ISO_SHAPE.test(value.trim()) || DATE_SHAPE.test(value.trim()) || /^now$/i.test(value.trim());
	}

	function normalizeText(value) {
		return value.replace(/\s+/g, ' ').trim().toLowerCase();
	}

	return { apply, FILTER_RULES, config: Object.freeze(config) };
}
