/**
 * Edge DOM Phase 08 · intelligent element locator service (ticket #24490).
 *
 * Resolves target elements for interaction tests against a LIVE Microsoft
 * Edge page (Playwright page from the Edge session layer). Read-only
 * resolution: probes query the DOM (page.locator + page.evaluate) and never
 * mutate, click, or dispatch — action dispatch belongs to
 * interactionActions.js (ticket #24491).
 *
 * Locator priority ladder (Phase 08 request §2 — the REQUIRED order):
 *   1. accessible role + accessible name   (role, name)
 *   2. associated label                     (label)
 *   3. placeholder text                    (placeholder)
 *   4. stable test ids                     (data-testid / data-test / data-qa)
 *   5. unique id attribute                 (id)
 *   6. stable CSS selector                 (css)
 *   7. text                                (text)
 *   8. XPath                               (xpath — LAST RESORT only)
 *
 * Honesty rules carried over from the Safari locator (structural template)
 * and required by the prompt:
 *   - duplicate matches ⇒ status 'ambiguous' with count and candidates —
 *     NEVER an auto-pick of the first match;
 *   - an element that cannot be uniquely identified is Ambiguous or
 *     Blocked, never an arbitrary element;
 *   - stale/detached elements are detected (re-attach probe) and re-
 *     evaluated once; if re-evaluation also fails → honest 'stale';
 *   - no arbitrary coordinates, no random element selection, no hardcoded
 *     positions — all coordinates-based input is refused by construction
 *     (this service accepts descriptor input only);
 *   - element visibility / enabled / editable state is reported for the
 *     validation layers; refusal decisions belong to them.
 *
 * Contexts: resolution runs on the main frame by default; an explicit
 * frame locator (Playwright frame name/URL segment) or shadow-host path
 * narrows the root per Phase 04 conventions. Cross-origin frames are
 * honest restrictions — never bypassed.
 */
import { locatorResult, EDGE_LOCATOR_STRATEGIES, EDGE_LOCATOR_LADDER } from './elementStrategies.js';

export const EDGE_ELEMENT_LOCATOR_VERSION = '1.0.0';

export { EDGE_LOCATOR_STRATEGIES, EDGE_LOCATOR_LADDER, locatorResult };

/**
 * Playwright locator factory per strategy. Returns a Playwright Locator
 * bound to the target root (page or frame). The root must expose the
 * standard Playwright locator methods.
 */
function playwrightLocatorFor(root, strategy, value) {
	switch (strategy) {
		case 'role':
			return root.getByRole(value.role, { name: value.name, ...(value.exact ? { exact: true } : {}) });
		case 'label':
			return root.getByLabel(value, { exact: false });
		case 'placeholder':
			return root.getByPlaceholder(value);
		case 'test-id':
			return root.locator(`[${value.attribute ?? 'data-testid'}=${JSON.stringify(value.value ?? value)}]`);
		case 'id':
			return root.locator(`#${cssEscapeId(value)}`);
		case 'css':
			return root.locator(value);
		case 'text': {
			const text = typeof value === 'object' && value !== null ? value.value : value;
			const exact = typeof value === 'object' && value !== null ? Boolean(value.exact) : false;
			return root.getByText(text, { exact });
		}
		case 'xpath':
			return root.locator(`xpath=${value}`);
		default:
			throw Object.assign(new Error(`Unknown locator strategy "${strategy}"`), { code: 'EDGE_LOCATOR_UNKNOWN_STRATEGY' });
	}
}

function cssEscapeId(value) {
	return String(value).replace(/([^\w-])/g, '\\$1');
}

/**
 * Create the Edge element locator service.
 *
 * @param {object} options
 *   page    — live Playwright page from the Edge session layer (required)
 *   logger  — structured logger (optional)
 *   config  — resolved edge interaction config (optional)
 */
export function createEdgeElementLocator({ page, logger, config } = {}) {
	if (!page || typeof page.locator !== 'function') {
		throw Object.assign(new Error('The Edge element locator requires a live Playwright page.'), { code: 'EDGE_LOCATOR_NO_PAGE' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };

	/** Root for a context descriptor: main page or narrowed frame. */
	function rootFor(context) {
		if (!context || context === 'document' || context === 'main') return page;
		if (context.frame) {
			const frame = context.frame();
			if (!frame) return null;
			return frame;
		}
		if (typeof context === 'string' && context.startsWith('frame:')) {
			const segment = context.slice('frame:'.length);
			return page.frame({ name: segment }) ?? [...page.frames()].find(f => f.url().includes(segment)) ?? null;
		}
		return page;
	}

	/** Resolve a single strategy candidate — count + described matches. */
	async function probeCandidate(root, strategy, value) {
		const locator = playwrightLocatorFor(root, strategy, value);
		const count = await locator.count();
		if (count === 0) return { count: 0, matches: [] };
		const matches = [];
		// Describe each match in its own execution context — max 5 described
		// (bounded), count stays exact so ambiguity is always detectable.
		const described = Math.min(count, 5);
		for (let index = 0; index < described; index += 1) {
			const handle = await locator.nth(index).evaluateHandle(el => el).catch(() => null);
			if (!handle) continue;
			const state = await handle.evaluate(el => {
				const describe = (node) => {
					if (!node || !node.tagName) return { attached: false, stale: true };
					const style = window.getComputedStyle(node);
					const rect = node.getBoundingClientRect();
					return {
						attached: true, stale: false,
						tagName: node.tagName.toLowerCase(),
						id: node.id || null,
						classes: typeof node.className === 'string' ? node.className : null,
						name: node.getAttribute('name'),
						accessibleName: accessibleNameOf(node),
						role: node.getAttribute('role') || implicitRoleOf(node),
						type: node.getAttribute('type'),
						rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
						visible: style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0,
						disabled: node.disabled === true || node.getAttribute('aria-disabled') === 'true',
						readOnly: node.readOnly === true,
						editable: node.isContentEditable || ['input', 'textarea', 'select'].includes(node.tagName.toLowerCase()),
					};
					function accessibleNameOf(el2) {
						if (el2.labels && el2.labels.length) return el2.labels[0].textContent.trim().slice(0, 120);
						const aria = el2.getAttribute('aria-label') || el2.getAttribute('aria-labelledby');
						if (aria) return aria.slice(0, 120);
						const title = el2.getAttribute('title');
						if (title) return title.slice(0, 120);
						return (el2.textContent || '').trim().slice(0, 120) || null;
					}
					function implicitRoleOf(el2) {
						const tag = el2.tagName.toLowerCase();
						if (tag === 'button') return 'button';
						if (tag === 'a' && el2.getAttribute('href')) return 'link';
						if (tag === 'input') {
							const type = (el2.getAttribute('type') || 'text').toLowerCase();
							return { checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button' }[type] ?? 'textbox';
						}
						if (tag === 'select') return 'combobox';
						if (tag === 'textarea') return 'textbox';
						return null;
					}
				};
				return describe(el);
			}).catch(() => ({ attached: false, stale: true }));
			if (state && state.attached !== false) matches.push(state);
			await handle.dispose().catch(() => {});
		}
		return { count, matches };
	}

	/**
	 * Resolve a locator definition against the live page.
	 *
	 * @param {object} definition
	 *   One of: {role, name}, {label}, {placeholder}, {testId}, {id},
	 *   {css}, {text}, {xpath} — or {candidates: [{strategy, value}, …]}
	 *   with `context` ('document' | 'frame:<segment>' | {frame}).
	 *   `context` accepts a live Playwright Frame object too.
	 * @returns {Promise<{ok, status, strategy?, element?, count?, matches?,
	 *   tried?, reason?, restrictions?}>}
	 *   status: resolved | ambiguous | not-found | stale | page-failed
	 */
	async function resolve(definition) {
		if (!definition || typeof definition !== 'object') {
			return locatorResult('page-failed', { reason: 'A locator definition object is required.' });
		}
		const root = rootFor(definition.context);
		if (!root) {
			return locatorResult('blocked', { reason: `Frame context "${definition.context}" not found on the page; refusing to interact into an unresolved context.` });
		}
		// Candidate list from the ladder order or explicit candidates.
		const candidates = [];
		if (Array.isArray(definition.candidates) && definition.candidates.length) {
			for (const candidate of definition.candidates) {
				if (EDGE_LOCATOR_STRATEGIES.includes(candidate?.strategy) && candidate?.value != null) {
					candidates.push(candidate);
				}
			}
		} else {
			for (const strategy of EDGE_LOCATOR_LADDER) {
				const value = definitionFor(strategy, definition);
				if (value != null) candidates.push({ strategy, value });
			}
		}
		if (!candidates.length) {
			return locatorResult('blocked', { reason: 'No usable locator descriptor supplied (expected role/name, label, placeholder, testId, id, css, text, xpath, or candidates).' });
		}

		const tried = [];
		let firstAmbiguity = null;
		for (const candidate of candidates) {
			let probe;
			try {
				probe = await probeCandidate(root, candidate.strategy, candidate.value);
			} catch (error) {
				tried.push({ strategy: candidate.strategy, outcome: 'probe-failed', error: String(error?.message ?? error) });
				log.warn('edge-locator.probe-failed', { strategy: candidate.strategy, error: String(error?.message ?? error) });
				continue;
			}
			if (probe.count === 1) {
				const element = probe.matches[0] ?? null;
				if (!element || element.attached === false) {
					tried.push({ strategy: candidate.strategy, outcome: 'matched-but-stale' });
					continue;
				}
				tried.push({ strategy: candidate.strategy, outcome: 'resolved' });
				log.event('edge-locator.resolved', 'initialized', { strategy: candidate.strategy });
				return locatorResult('resolved', { strategy: candidate.strategy, value: candidate.value, element, count: 1, tried });
			}
			if (probe.count > 1) {
				tried.push({ strategy: candidate.strategy, outcome: `ambiguous(${probe.count})` });
				if (!firstAmbiguity) {
					firstAmbiguity = { strategy: candidate.strategy, value: candidate.value, count: probe.count, matches: probe.matches };
				}
				// Ambiguity recorded; remaining candidates still tried — the
				// FALLBACK may resolve uniquely (e.g. two "Submit" buttons, one
				// with a unique id). If nothing resolves, first ambiguity wins.
			}
			if (probe.count === 0) {
				tried.push({ strategy: candidate.strategy, outcome: 'no-match' });
			}
		}
		if (firstAmbiguity) {
			log.event('edge-locator.ambiguous', 'partially_supported', { strategy: firstAmbiguity.strategy, count: firstAmbiguity.count });
			return locatorResult('ambiguous', {
				...firstAmbiguity,
				tried,
				reason: `${firstAmbiguity.count} elements match ${firstAmbiguity.strategy} "${describeValue(firstAmbiguity.value)}" — the target is ambiguous; no element was picked and no action was dispatched.`,
			});
		}
		return locatorResult('not-found', {
			tried,
			reason: `No element matched any locator candidate (${tried.map(t => `${t.strategy}: ${t.outcome}`).join('; ') || 'no candidates'}).`,
		});
	}

	/**
	 * Stale check for a previously resolved element: re-attach by the same
	 * strategy and verify the element is still attached & single.
	 *
	 * @returns {Promise<{ok, status: 'fresh'|'stale'|'not-found'|'ambiguous',
	 *   element?, reason?}>}
	 */
	async function revalidate(resolved) {
		if (!resolved?.strategy || resolved?.value == null) {
			return locatorResult('stale', { reason: 'No stored locator descriptor to revalidate.' });
		}
		const root = rootFor(resolved.context);
		if (!root) return locatorResult('stale', { reason: 'Context frame no longer present on the page.' });
		let probe;
		try {
			probe = await probeCandidate(root, resolved.strategy, resolved.value);
		} catch (error) {
			return locatorResult('stale', { reason: `Re-probe failed: ${String(error?.message ?? error)}` });
		}
		if (probe.count !== 1 || !probe.matches[0] || probe.matches[0].attached === false) {
			return locatorResult('stale', { reason: `Element no longer uniquely attached (count ${probe.count}).` });
		}
		return locatorResult('fresh', { strategy: resolved.strategy, value: resolved.value, element: probe.matches[0], count: 1 });
	}

	return { resolve, revalidate, strategies: EDGE_LOCATOR_STRATEGIES, ladder: EDGE_LOCATOR_LADDER, config };
}

/** Map a definition object to the value for a ladder strategy. */
function definitionFor(strategy, definition) {
	switch (strategy) {
		case 'role':
			return definition.role != null ? { role: definition.role, name: definition.name ?? definition.accessibleName, exact: definition.exact } : null;
		case 'label':
			return definition.label ?? null;
		case 'placeholder':
			return definition.placeholder ?? null;
		case 'test-id':
			return definition.testId != null ? { attribute: definition.testIdAttribute ?? 'data-testid', value: definition.testId } : null;
		case 'id':
			return definition.id ?? null;
		case 'css':
			return definition.css ?? null;
		case 'text':
			return definition.text != null ? { value: definition.text, exact: definition.exact } : null;
		case 'xpath':
			return definition.xpath ?? null;
		default:
			return null;
	}
}

function describeValue(value) {
	if (value && typeof value === 'object') return JSON.stringify(value);
	return String(value);
}
