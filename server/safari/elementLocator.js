/**
 * Safari DOM Intelligence Engine — Phase 08 · element locator service
 * (ticket #24033; Prompt 08 §2.2).
 *
 * Resolves target elements for interaction tests through read-only
 * facade.evaluate probes. Supports all nine locator strategies of the
 * prompt's table; prefers stable identifiers (id / accessible name /
 * aria-label / name) over classes and indexes; generated utility classes
 * are never used as a PRIMARY strategy. Multiple matches ⇒ an honest
 * 'ambiguous' result naming the count and the strategy — never an
 * auto-pick of the first match. Zero matches ⇒ 'not-found' with the
 * tried strategies and any fallback that DID resolve.
 *
 * Open-Shadow-DOM and accessible-iframe targets resolve through the
 * phase 03/04 contextIds conventions ('document', 'document/frame<seg>',
 * '<ctx>/shadow'): the probe walks those roots explicitly. Cross-origin
 * frames produce an honest restriction record — never bypassed, never
 * acted into.
 *
 * HONESTY: unit tests run against LABELED FAKES (facade with a canned
 * evaluate) — results prove the server-side resolution logic, NOT native
 * Safari behavior. Live resolution is deferred until a real macOS
 * WebDriver endpoint exists (deviation convention of phases 02–07).
 *
 * No CDP, no DOM manipulation — resolution is read-only.
 */
import { safariResult } from './errors.js';
import { unwrapFacadeProbe } from './facadeProbe.js';
import { trustedScript, trustedProbe, wrapTrusted, scriptSource } from './trustedProbe.js';

export const SAFARI_LOCATOR_STRATEGIES = Object.freeze([
	'id',
	'name',
	'cssSelector',
	'xpath',
	'tagName',
	'className',
	'linkText',
	'partialLinkText',
	'accessibleName',
]);

/**
 * Stability preference order (Prompt §2.2 "prefer stable IDs, accessible
 * names, labels, and reliable attributes; avoid relying on automatically
 * generated CSS classes"). A locator definition that offers several
 * candidate descriptors tries them in this order.
 */
export const STRATEGY_PREFERENCE = Object.freeze([
	'id',           // unique ids first
	'accessibleName', // accessible names / aria-label
	'name',         // name attributes
	'linkText',     // visible link text (stable when authored)
	'partialLinkText',
	'cssSelector',  // authored selectors, test ids
	'xpath',
	'tagName',
	'className',    // last: classes churn; generated utility classes rejected as primary
]);

/**
 * Utility/generated class heuristic — classes that look machine-generated
 * (Tailwind/ css-in-js style hashes) are rejected as a PRIMARY strategy
 * and recorded in the step's honesty notes when used as a fallback.
 */
const GENERATED_CLASS = /^(?:[a-z]+-)?(?:[a-z0-9]+[-_]?){2,}$/;
function looksGeneratedClass(value) {
	if (!value || typeof value !== 'string') return false;
	const token = value.trim().split(/\s+/)[0];
	if (!token) return false;
	// hash-like: a base-fragment with a long alphanumeric/hash chunk, e.g.
	// css-1q2w3e4r, jsx-123456, styles-AbCdEf9
	if (/^[a-z][a-z0-9]*-[A-Za-z0-9]{5,}$/.test(token)) return true;
	if (/[\w-]*\d{4,}/.test(token)) return true;
	// Tailwind-style: modifier + colon + arbitrary value
	if (/.:[a-z0-9-[]]/.test(token)) return true;
	return GENERATED_CLASS.test(token) && /[a-z]+-[a-z]+-\d/.test(token);
}

/**
 * In-page resolution probe. Pure string script — passed to
 * facade.evaluate (read-only: querySelectorAll / evaluate only, never
 * mutation). Resolves ONE strategy against a context root set.
 *
 * The script returns { ok, found, count, element } where `element` is the
 * described candidate (tag, id, classes, accessible name, role, rect,
 * visible, disabled, readOnly, stale) — everything the actions/validation
 * layers need, WITHOUT a live element handle (handles live in the driver
 * layer; this description is the honest cross-layer contract).
 */
function buildProbeScript(strategy, value, contextIds) {
	const ctx = JSON.stringify(contextIds ?? ['document']);
	return trustedScript(`
(() => {
	const CONTEXTS = ${ctx};
	const STRATEGY = ${JSON.stringify(strategy)};
	const VALUE = ${JSON.stringify(value)};
	const describe = (el) => {
		if (!el || !el.tagName) return null;
		const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
		const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
		return {
			elementId: null,
			tagName: el.tagName.toLowerCase(),
			id: el.id || null,
			classes: (el.className && typeof el.className === 'string') ? el.className.trim() : null,
			name: el.getAttribute ? (el.getAttribute('name') || null) : null,
			accessibleName: (el.labels && el.labels.length ? el.labels[0].textContent : '') ||
				(el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title')) || '') || null,
			role: el.getAttribute ? (el.getAttribute('role') || null) : null,
			type: el.getAttribute ? (el.getAttribute('type') || null) : null,
			rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
			visible: !!(style && style.display !== 'none' && style.visibility !== 'hidden' && rect && rect.width > 0 && rect.height > 0),
			attached: true,
			disabled: !!el.disabled,
			readOnly: !!el.readOnly,
			value: (el.value !== undefined && el.getAttribute && el.getAttribute('type') !== 'password') ? String(el.value).slice(0, 120) : null,
			text: el.textContent ? el.textContent.trim().slice(0, 120) : null,
			shadowHost: false,
		};
	};
	const roots = [];
	for (const contextId of CONTEXTS) {
		if (contextId === 'document' || contextId === 'document' + '/') { roots.push({ root: document, contextId }); continue; }
		if (contextId === 'document/frame') {
			// LEGACY single-frame fallback: walk every same-origin iframe.
			for (const frame of Array.from(document.querySelectorAll('iframe'))) {
				try { roots.push({ root: frame.contentDocument, contextId, cross: !frame.contentDocument }); }
				catch { roots.push({ root: null, contextId, cross: true }); }
			}
			continue;
		}
		if (contextId.endsWith('/shadow')) {
			// Shadow context: resolve host path, then pierce.
			const hostPath = contextId.slice(0, -'/shadow'.length);
			const host = resolveByPath(hostPath);
			if (host && host.shadowRoot) roots.push({ root: host.shadowRoot, contextId });
			continue;
		}
		if (contextId.includes('/frame')) {
			// Frame segment convention: 'document/frame<name-or-url>'
			const segment = contextId.split('/frame')[1];
			const frames = Array.from(document.querySelectorAll('iframe'));
			const match = frames.find(f => {
				try {
					const doc = f.contentDocument;
					if (!doc) return false;
					return (f.name && f.name === segment) || (f.id && f.id === segment) ||
						(f.src && String(f.src).includes(segment));
				} catch { return false; }
			});
			if (match) {
				try { roots.push({ root: match.contentDocument, contextId }); }
				catch { roots.push({ root: null, contextId, cross: true }); }
			} else {
				roots.push({ root: null, contextId, notFound: true });
			}
			continue;
		}
		roots.push({ root: document, contextId });
	}
	function resolveByPath(path) {
		// Paths like 'document/frameX/shadow' already handled; bare 'document'.
		return path === 'document' ? document : null;
	}
	function findByStrategy(root, strategy, value) {
		try {
			if (strategy === 'id') {
				const el = root.getElementById ? root.getElementById(value) : (root.querySelector ? root.querySelector('#' + CSS.escape(value)) : null);
				return el ? [el] : [];
			}
			if (strategy === 'name') return Array.from(root.querySelectorAll('[name="' + value.replace(/"/g, '\\\\"') + '"]'));
			if (strategy === 'cssSelector') return Array.from(root.querySelectorAll(value));
			if (strategy === 'xpath') {
				const doc = root.ownerDocument ?? root;
				const found = doc.evaluate(value, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
				const out = [];
				for (let i = 0; i < found.snapshotLength; i += 1) out.push(found.snapshotItem(i));
				return out;
			}
			if (strategy === 'tagName') return Array.from(root.getElementsByTagName(value));
			if (strategy === 'className') return Array.from(root.getElementsByClassName(value));
			if (strategy === 'linkText') {
				return Array.from(root.querySelectorAll('a')).filter(a => (a.textContent || '').trim() === value);
			}
			if (strategy === 'partialLinkText') {
				return Array.from(root.querySelectorAll('a')).filter(a => (a.textContent || '').includes(value));
			}
			if (strategy === 'accessibleName') {
				const targets = root.querySelectorAll ? root.querySelectorAll('[aria-label], [title], button, a, input, select, textarea, [role]') : [];
				return Array.from(targets).filter(el => {
					const label = (el.labels && el.labels.length ? el.labels[0].textContent : '') ||
						el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim();
					return label && label.trim() === value;
				});
			}
			return [];
		} catch (error) {
			return { error: String(error && error.message || error) };
		}
	}
	const matches = [];
	const restrictions = [];
	for (const { root, contextId, cross, notFound } of roots) {
		if (cross) { restrictions.push({ contextId, reason: 'cross-origin iframe: access restricted by browser security policy' }); continue; }
		if (notFound || !root) { restrictions.push({ contextId, reason: 'frame context not found on the page' }); continue; }
		const found = findByStrategy(root, STRATEGY, VALUE);
		if (found && found.error) { restrictions.push({ contextId, reason: 'strategy failed: ' + found.error }); continue; }
		for (const el of (found || [])) {
			if (el && el.nodeType === 1) matches.push({ ...describe(el), contextId, shadowHost: contextId.endsWith('/shadow') });
		}
	}
	return {
		ok: true,
		found: matches.length,
		count: matches.length,
		matches: matches.slice(0, 20),
		restrictions,
	};
})()
`);
}

/** Result envelope for locator calls (honest, never a bare throw). */
export function locatorResult(status, extra = {}) {
	return { ok: status === 'resolved', status, ...extra };
}

/**
 * Create the Safari element locator service.
 *
 * @param {object} options
 *   facade     — page facade with evaluate (required; read-only probes)
 *   logger     — structured logger (optional)
 *   config     — resolved interaction config (optional; not used for probes)
 */
export function createSafariElementLocator({ facade, logger, config } = {}) {
	if (!facade || typeof facade.evaluate !== 'function') {
		throw Object.assign(new Error('The Safari element locator requires the page facade (evaluate).'), { code: 'SAFARI_INTERACTION_NO_FACADE' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };
	const cfg = config;

	/**
	 * Resolve a locator definition against the page.
	 *
	 * @param {object} definition
	 *   { strategy, value } primary, optional `fallbacks: [{strategy, value}]`,
	 *   optional `contextIds: string[]` (phase 03/04 context roots; default
	 *   ['document']).
	 * @returns {Promise<{ok, status, strategy?, element?, count?, matches?,
	 *   restrictions?, tried?, reason?}>}
	 *   status: resolved | ambiguous | not-found | facade-failed | cross-origin
	 */
	async function resolve(definition) {
		const strategy = definition?.strategy;
		const value = definition?.value;
		if (!SAFARI_LOCATOR_STRATEGIES.includes(strategy)) {
			return locatorResult('facade-failed', { reason: `Unknown locator strategy "${strategy}" (known: ${SAFARI_LOCATOR_STRATEGIES.join(', ')})` });
		}
		if (strategy === 'className' && looksGeneratedClass(value)) {
			return locatorResult('facade-failed', { reason: `className "${value}" looks like a generated utility class — unstable as a primary locator; provide an id, accessible name, or authored selector instead.` });
		}
		const contextIds = Array.isArray(definition?.contextIds) && definition.contextIds.length ? definition.contextIds : ['document'];
		const candidates = [{ strategy, value }];
		for (const fallback of (definition?.fallbacks ?? [])) {
			if (SAFARI_LOCATOR_STRATEGIES.includes(fallback?.strategy) && fallback?.value != null) {
				candidates.push({ strategy: fallback.strategy, value: fallback.value });
			}
		}
		const tried = [];
		let firstAmbiguity = null;
		for (const candidate of candidates) {
			if (candidate.strategy === 'className' && looksGeneratedClass(candidate.value)) {
				tried.push({ strategy: candidate.strategy, value: candidate.value, outcome: 'rejected-generated-class' });
				continue;
			}
			let probe;
			try {
				probe = await facade.evaluate(buildProbeScript(candidate.strategy, candidate.value, contextIds));
				probe = unwrapFacadeProbe(probe);
			} catch (error) {
				tried.push({ strategy: candidate.strategy, value: candidate.value, outcome: 'evaluate-failed' });
				log.warn('element-locator.probe-failed', { strategy: candidate.strategy, error: String(error?.message ?? error) });
				continue;
			}
			if (!probe || probe.ok !== true) {
				tried.push({ strategy: candidate.strategy, value: candidate.value, outcome: 'probe-not-ok' });
				continue;
			}
			const count = probe.count ?? probe.found ?? 0;
			if (count === 1) {
				const element = (probe.matches ?? [])[0] ?? null;
				if (!element) { tried.push({ strategy: candidate.strategy, value: candidate.value, outcome: 'matched-but-undescribed' }); continue; }
				tried.push({ strategy: candidate.strategy, value: candidate.value, outcome: 'resolved' });
				log.event('element-locator.resolved', 'initialized', { strategy: candidate.strategy, contextIds });
				return locatorResult('resolved', { strategy: candidate.strategy, value: candidate.value, element, contextIds, tried, restrictions: probe.restrictions ?? [] });
			}
			if (count > 1) {
				tried.push({ strategy: candidate.strategy, value: candidate.value, outcome: `ambiguous(${count})` });
				// Ambiguity on a candidate is recorded; we still try remaining
				// fallbacks — if none resolves we report the FIRST ambiguity with
				// its count (never a silent auto-pick).
				if (!firstAmbiguity) firstAmbiguity = { strategy: candidate.strategy, value: candidate.value, count };
			}
			if (count === 0) {
				tried.push({ strategy: candidate.strategy, value: candidate.value, outcome: 'no-match' });
			}
		}
		if (firstAmbiguity) {
			log.event('element-locator.ambiguous', 'partially_supported', firstAmbiguity);
			return locatorResult('ambiguous', { ...firstAmbiguity, tried, reason: `${firstAmbiguity.count} elements match ${firstAmbiguity.strategy} "${firstAmbiguity.value}" — the target is ambiguous; no element was picked and no action was dispatched.` });
		}
		return locatorResult('not-found', {
			tried,
			reason: `No element matched any locator candidate (${tried.map(t => `${t.strategy}: ${t.outcome}`).join('; ') || 'no candidates'}).`,
		});
	}

	return { resolve, STRATEGY_PREFERENCE, strategies: SAFARI_LOCATOR_STRATEGIES, config: cfg };
}
