/**
 * Safari DOM Intelligence Engine — Phase 07 · axe-core integration
 * (ticket #23885, prompt §4 + recommended combination strategy).
 *
 * Runs the LOCALLY INSTALLED axe-core bundle (4.14.1, never a CDN) in a real
 * Safari page via the page facade: addScriptTag({ content }) executes the
 * bundle through W3C Execute Script, then facade.evaluate runs window.axe.run
 * with tag-validated options and a bounded timeout.
 *
 * REUSED unchanged from the Chrome engine (server/qa/accessibility/axe.js):
 *   - resolveAxeTags / validateAxeTags (typo'd tag sets surface as honest
 *     failures — axe would otherwise silently run zero rules)
 *   - normalizeAxeResults (violations → potential_violation, incomplete →
 *     inconclusive, sanitized evidence, sources ['axe'])
 *
 * HONESTY: tool failures are recorded SEPARATELY from findings (never as
 * findings, never fabricated results). Cross-origin iframes are reported by
 * axe itself via incomplete rules; Safari frame boundaries are not bypassed.
 * Unit tests use a labeled fake facade.
 */
import { readFile } from 'node:fs/promises';
import { trustedScript } from './trustedProbe.js';
import {
	AXE_SCRIPT_PATH,
	resolveAxeTags,
	validateAxeTags,
	normalizeAxeResults
} from '../qa/accessibility/axe.js';
import { safariResult } from './errors.js';

const AXE_RUN_TIMEOUT_MS = 30000;

/** Cache of the bundle content (read once per process; ~1.5MB). */
let axeBundleCache = null;

/** Read the local axe-core bundle — the ONLY source (no CDN, ever). */
async function loadAxeBundle() {
	if (axeBundleCache) return axeBundleCache;
	axeBundleCache = await readFile(AXE_SCRIPT_PATH, 'utf8');
	return axeBundleCache;
}

/**
 * Run axe-core against the active Safari page through the facade.
 *
 * @param {object} facade — Safari page facade ({ evaluate, addScriptTag })
 * @param {object} opts   { pageUrl, stepId, tags, timeoutMs }
 * @returns {Promise<{check, status, reason?, findings, counts, data}>}
 *   status 'completed' | 'partially-completed' | 'failed' — matching the
 *   Chrome check-result vocabulary so downstream consumers are identical.
 */
export async function runSafariAxeScan(facade, { pageUrl, stepId, tags, timeoutMs = AXE_RUN_TIMEOUT_MS } = {}) {
	if (!facade || typeof facade.evaluate !== 'function' || typeof facade.addScriptTag !== 'function') {
		return {
			check: 'axe', status: 'failed',
			reason: 'Page facade unavailable — axe-core cannot be injected; no scan performed.',
			findings: [], counts: {}, data: { axeTags: resolveAxeTags(tags) }
		};
	}

	const resolvedTags = resolveAxeTags(tags);
	const startedAt = Date.now();
	const tagCheck = validateAxeTags(resolvedTags);
	if (!tagCheck.valid) {
		return {
			check: 'axe', status: 'failed',
			reason: tagCheck.reason
				? `axe tag set invalid: ${tagCheck.reason}`
				: `axe tag set contains unknown tags (axe would run zero rules): ${tagCheck.unknown.join(', ').slice(0, 200)}`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: 0 }
		};
	}

	// 1. Inject the local bundle via the facade's content-based addScriptTag.
	let bundle;
	try {
		bundle = await loadAxeBundle();
	} catch (error) {
		return {
			check: 'axe', status: 'partially-completed',
			reason: `axe-core bundle could not be read locally: ${String(error?.message ?? error).slice(0, 200)}`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt }
		};
	}
	const injection = await facade.addScriptTag({ content: bundle });
	// The facade returns a safariResult envelope on capability failures — a
	// real successful injection returns undefined (driver.executeScript of
	// `content; void 0`).
	if (injection && injection.ok === false) {
		return {
			check: 'axe', status: 'partially-completed',
			reason: `axe-core injection failed: ${String(injection.reason ?? 'facade rejected the bundle').slice(0, 200)}`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt, injectionStatus: injection.status }
		};
	}

	// 2. Run window.axe.run with a bounded timeout.
	try {
		const runScript = buildAxeRunScript(resolvedTags);
		const results = await withTimeout(facade.evaluate(runScript), timeoutMs, 'axe.run');
		// The facade returns safariResult envelopes for capability failures;
		// a real run returns the axe result object.
		if (results && results.ok === false) {
			return {
				check: 'axe', status: 'partially-completed',
				reason: `axe.run could not execute: ${String(results.reason ?? 'facade capability failure').slice(0, 200)}`,
				findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt }
			};
		}
		if (!results || typeof results !== 'object' || typeof results.testEngine !== 'object' && !results.violations) {
			return {
				check: 'axe', status: 'failed',
				reason: `axe.run returned no result object: ${JSON.stringify(results).slice(0, 120)}`,
				findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt }
			};
		}
		const normalized = normalizeAxeResults(results, { pageUrl, stepId, tags: resolvedTags });
		normalized.data.durationMs = Date.now() - startedAt;
		return normalized;
	} catch (error) {
		const timedOut = Boolean(error?.timedOut);
		return {
			check: 'axe', status: timedOut ? 'partially-completed' : 'failed',
			reason: `axe-core execution failed: ${String(error?.message ?? error).slice(0, 200)}`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt }
		};
	} finally {
		// Remove the injected global — repeated scans must not accumulate.
		// (Execute Script cannot append/remove DOM script nodes; the facade's
		// content injection defines globals only, so deleting the global is the
		// complete cleanup.)
		try {
			await facade.evaluate(trustedScript('(() => { if (window.axe) { delete window.axe; } return true; })()'));
		} catch { /* page navigated — nothing to clean */ }
	}
}

/**
 * The in-page axe.run script: runs against document, returns the full result
 * object. Cross-origin frame limits are axe's own incomplete results — never
 * bypassed here.
 */
function buildAxeRunScript(tags) {
	return trustedScript(`(() => window.axe.run(document, { runOnly: { type: 'tags', values: ${JSON.stringify(tags.split(',').map(t => t.trim()).filter(Boolean))} }, resultTypes: ['violations', 'incomplete', 'passes'] }))()`);
}

function withTimeout(promise, timeoutMs, label) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const error = new Error(`${label} exceeded ${timeoutMs}ms timeout`);
			error.timedOut = true;
			reject(error);
		}, timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Re-export the shared loader surface for the orchestrator/tests.
export { AXE_SCRIPT_PATH, resolveAxeTags, validateAxeTags, normalizeAxeResults };
