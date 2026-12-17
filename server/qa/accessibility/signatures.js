/**
 * Page signatures & rescan control (Phase 6, §6 / Req 11 "avoid rescanning
 * unchanged pages").
 *
 * pageSignature = SHA-256 over the sorted identity of interactive elements
 * (tag|role|id|aria-digest) + heading and landmark counts. Two scans of the
 * same page state produce the same signature; a changed page (different
 * controls, roles, aria attrs, headings, landmarks) does not.
 *
 * Stored per (projectId, runId, url) by the engine; a scan is SKIPPED with
 * reason 'unchanged-page' unless the signature differs, a step boundary
 * requires it, or the axe rule set changed. Skips are always RECORDED —
 * never silent.
 */
import { createHash } from 'node:crypto';

/** Fields an inventory record contributes to the signature. */
function elementIdentity(record) {
	const aria = record?.aria ?? {};
	const ariaDigest = createHash('sha256')
		.update([aria.role ?? '', aria.label ?? '', aria.labelledby ?? '', aria.describedby ?? '', aria.expanded ?? '', record?.attributes?.tabindex ?? ''].join('\u0001'))
		.digest('hex')
		.slice(0, 12);
	return [
		String(record?.tagName ?? '').toLowerCase(),
		String(aria.role ?? record?.role ?? '').toLowerCase(),
		String(record?.id ?? record?.attributes?.id ?? ''),
		String(record?.inputType ?? ''),
		ariaDigest
	].join('|');
}

/**
 * @param {Array} inventory Phase 3 DOM records (joined inventory).
 * @param {object} extra additional stable inputs (headings, landmarks counts).
 * @returns {string} 16-hex-char signature.
 */
export function pageSignature(inventory, extra = {}) {
	const identities = (inventory ?? [])
		.filter(r => isInteractiveRecord(r))
		.map(elementIdentity)
		.sort();
	const counts = [
		`headings=${extra.headingCount ?? countTag(inventory, /^h[1-6]$/)}`,
		`landmarks=${extra.landmarkCount ?? countLandmarks(inventory)}`,
		`interactive=${identities.length}`
	];
	return createHash('sha256')
		.update(identities.join('\n'))
		.update(counts.join('|'))
		.digest('hex')
		.slice(0, 16);
}

function isInteractiveRecord(record) {
	const tag = String(record?.tagName ?? '').toLowerCase();
	const role = String(record?.aria?.role ?? record?.role ?? '').toLowerCase();
	return ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)
		|| ['button', 'link', 'checkbox', 'radio', 'textbox', 'combobox', 'listbox', 'tab', 'menuitem', 'switch', 'option', 'searchbox', 'spinbutton', 'slider', 'treeitem'].includes(role)
		|| Boolean(record?.attributes?.onclick)
		|| record?.computed?.cursor === 'pointer';
}

function countTag(inventory, pattern) {
	return (inventory ?? []).filter(r => pattern.test(String(r?.tagName ?? '').toLowerCase())).length;
}

function countLandmarks(inventory) {
	const landmarkRoles = ['banner', 'main', 'navigation', 'complementary', 'contentinfo', 'search', 'form', 'region'];
	return (inventory ?? []).filter(r => landmarkRoles.includes(String(r?.aria?.role ?? '').toLowerCase())).length
		+ (inventory ?? []).filter(r => ['header', 'nav', 'main', 'aside', 'footer'].includes(String(r?.tagName ?? '').toLowerCase())).length;
}

/**
 * Signature store: per (projectId, runId, url). Engine-scoped, in-memory per
 * scan session; the engine persists it into the run record. API:
 *   rememberSignature(scope, url, signature)
 *   signatureOf(scope, url) → signature | undefined
 *   shouldRescan({ scope, url, signature, forceStepBoundary, axeRuleSet }) →
 *     { rescan: boolean, reason: string }   // reason always present
 */
export function createSignatureStore() {
	const byScopeUrl = new Map();
	const axeRuleSets = new Map();
	const scanCounts = new Map();

	const key = (scope, url) => `${scope}|${String(url ?? '').slice(0, 2000)}`;

	return {
		rememberSignature(scope, url, signature) {
			byScopeUrl.set(key(scope, url), signature);
		},
		signatureOf(scope, url) {
			return byScopeUrl.get(key(scope, url));
		},
		rememberAxeRuleSet(scope, ruleSet) {
			axeRuleSets.set(scope, ruleSet);
		},
		axeRuleSetOf(scope) {
			return axeRuleSets.get(scope);
		},
		/** Number of scans recorded for this scope+url (for 'every N' mode). */
		scanCountOf(scope, url) {
			return scanCounts.get(key(scope, url)) ?? 0;
		},
		countScan(scope, url) {
			const k = key(scope, url);
			scanCounts.set(k, (scanCounts.get(k) ?? 0) + 1);
		},
		shouldRescan({ scope, url, signature, stepBoundary = false, axeRuleSet = null, everyN = 0 }) {
			const k = key(scope, url);
			const previous = byScopeUrl.get(k);
			// Every forced rescan re-arms the 'every N' counter: the counter
			// measures scan ATTEMPTS since the last rescan of this page, so
			// periodic re-verification works even on a permanently-unchanged
			// page (skipped attempts tick it in the engine's skip path).
			const resetCounter = () => scanCounts.set(k, 0);
			if (previous === undefined) {
				resetCounter();
				return { rescan: true, reason: 'first-scan' };
			}
			if (stepBoundary) { resetCounter(); return { rescan: true, reason: 'step-boundary' }; }
			if (signature === undefined || signature === null) { resetCounter(); return { rescan: true, reason: 'signature-unavailable' }; }
			if (previous !== signature) { resetCounter(); return { rescan: true, reason: 'page-changed' }; }
			const previousRules = axeRuleSets.get(scope);
			if (previousRules !== undefined && previousRules !== axeRuleSet) { resetCounter(); return { rescan: true, reason: 'axe-rules-changed' }; }
			// 'every N' mode: rescan when N scan attempts have elapsed since
			// the last one, even on an unchanged page.
			if (everyN > 0) {
				const elapsed = this.scanCountOf(scope, url);
				if (elapsed >= everyN) {
					resetCounter();
					return { rescan: true, reason: `every-${everyN}-scans` };
				}
			}
			return { rescan: false, reason: 'unchanged-page' };
		}
	};
}

/** Env-driven scan frequency (Req "configurable scan frequency"). */
export function resolveScanFrequency(envValue = process.env.QASE_A11Y_SCAN_EVERY) {
	// 'always' | 'run' (default: once per run per page) | number (every N steps)
	const v = String(envValue ?? '').trim().toLowerCase();
	if (v === 'always') return { mode: 'always' };
	if (v === 'run') return { mode: 'run' };
	const n = Number(v);
	if (Number.isFinite(n) && n > 0) return { mode: 'every', n: Math.floor(n) };
	return { mode: 'run' };
}
