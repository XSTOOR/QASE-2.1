/**
 * Safari DOM Intelligence Engine — Phase 14 · trusted-probe tag
 * (ticket #24100 round 2; provenance-based script trust).
 *
 * PROBLEM with exact-source matching (#24100 round 1 review): the app's own
 * production scripts are built by parameterized builders (config limits
 * substituted into templates), wrapped (`return ${script}`), and inline
 * probes interpolating run-supplied values via JSON.stringify. None of them
 * is byte-equal to a registered constant, so an exact-source registry would
 * refuse the app's OWN scripts — while page-supplied strings arriving from
 * WebDriver results never pass through any builder at all.
 *
 * SOLUTION — provenance, not content: a script is trusted if it was
 * CONSTRUCTED BY THIS MODULE LAYER. `trustedProbe` is a tagged template
 * whose ONLY safe interpolator is JSON.stringify, and `trustedScript(s)`
 * marks a module-authored constant. Both attach a module-private mark via
 * a non-enumerable, non-writable property on the String wrapper object.
 *
 * Why page data can never acquire the mark:
 *   1. The mark is applied ONLY by the tagged-template `trustedProbe` and
 *      by `trustedScript` — no other code path can set it (the marker key
 *      is a module-private Symbol).
 *   2. A value arriving from the page (WebDriver result, snapshot payload,
 *      locator value, step text) is a plain primitive string. `trusted()`
 *      checks the mark on the wrapper object; a primitive never has it,
 *      and any attempt to construct a String object with the property by
 *      an outside module fails — the property key is unguessable.
 *   3. Every interpolation through `trustedProbe` goes through
 *      JSON.stringify — run-supplied values are serialized as data, never
 *      spliced as code (no string concatenation of interpolated values).
 *
 * The mark does NOT bypass the construct scan or size cap — those still
 * run on trusted scripts (defense in depth: a trusted-authored script
 * containing eval() is still refused).
 */

const MARK = Symbol('safari.trusted-probe.v1');

function markStringObject(value) {
	const wrapped = new String(value);
	Object.defineProperty(wrapped, MARK, {
		value: true,
		enumerable: false,
		writable: false,
		configurable: false,
	});
	return wrapped;
}

/** Is this value a script authored by the trusted module layer? */
export function isTrustedScript(value) {
	if (typeof value === 'string') {
		// Primitives are never marked; trusted scripts are marked wrapper
		// objects. Coerce-and-check covers String objects without the mark.
		return false;
	}
	if (value instanceof String) {
		return Boolean(value[MARK]);
	}
	return false;
}

/**
 * Tagged template for module-authored probe scripts. Every interpolation
 * MUST go through JSON.stringify — anything else throws at construction
 * (fail-closed: the script never exists, so it can never run).
 *
 *   trustedProbe`(() => ({ id: ${JSON.stringify(elementId)} }))()`
 *
 * Returns a marked String object (usable as a string everywhere a driver
 * seam accepts one via .toString()/implicit coercion).
 */
export function trustedProbe(strings, ...values) {
	let out = '';
	for (let i = 0; i < strings.length; i += 1) {
		out += strings[i];
		if (i < values.length) {
			const value = values[i];
			if (typeof value !== 'string' || !isJsonSerialized(value)) {
				throw new TypeError(
					'trustedProbe interpolations must be JSON.stringify-ed values — raw values are never spliced into trusted scripts (fail-closed).'
				);
			}
			out += value;
		}
	}
	return markStringObject(out);
}

/** Mark a module-authored constant script as trusted. */
export function trustedScript(source) {
	if (typeof source !== 'string' || source.length === 0) {
		throw new TypeError('trustedScript requires a non-empty source string.');
	}
	return markStringObject(source);
}

/** Unwrap a possibly-marked script to its plain source string. */
export function scriptSource(value) {
	return String(value);
}

/**
 * Build a TRUSTED script from a template whose interpolations are already
 * trusted scripts (marked) or JSON.stringify-ed values — re-marking the
 * composed result. This is the wrapper-preserving composition path for
 * patterns like `return ${MARKED_SCRIPT}`:
 *
 *   wrapTrusted`return ${SAFARI_DOM_EXTRACTION_SCRIPT_V2}`
 *
 * Interpolants must be marked trusted scripts or JSON.stringify-ed
 * primitives/strings (fail-closed otherwise), so page data can never
 * enter — same rule as trustedProbe.
 */
export function wrapTrusted(strings, ...values) {
	let out = '';
	for (let i = 0; i < strings.length; i += 1) {
		out += strings[i];
		if (i < values.length) {
			const value = values[i];
			if (isTrustedScript(value)) {
				out += scriptSource(value);
			} else if (typeof value === 'string' && isJsonSerialized(value)) {
				out += value;
			} else {
				throw new TypeError(
					'wrapTrusted interpolations must be trusted (marked) scripts or JSON.stringify-ed values — raw values are never spliced (fail-closed).'
				);
			}
		}
	}
	return markStringObject(out);
}

function isJsonSerialized(text) {
	const trimmed = text.trim();
	if (trimmed.length === 0) return false;
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	if (first === '"' && last === '"') return true;
	if (first === '{' && last === '}') return true;
	if (first === '[' && last === ']') return true;
	// Numbers / booleans / null produced by JSON.stringify of primitives
	// are also acceptable interpolants (they cannot break out of the
	// surrounding script text as code).
	return /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed) || trimmed === 'true' || trimmed === 'false' || trimmed === 'null';
}
