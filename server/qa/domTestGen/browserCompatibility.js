/**
 * Safari test-case browser-compatibility classification (Phase 13 S4, #23583).
 *
 * §2.5 requirement: "Identify whether a test case is Safari-specific or
 * browser-independent." The DOM intelligence generation pipeline already
 * carries `browserScope` (engine id) and `domTarget`; this module classifies
 * the stored/flat case shape WITHOUT inventing a parallel browser field —
 * the classification derives from existing data only and is additive
 * (undefined-able so existing records keep their exact shape).
 *
 * Honest classification only:
 *  - browserScope/webkit + safari-compat category → safari-specific
 *  - no browserScope (any evidence-scoped case)    → browser-independent
 *  - a case scoped to another engine               → not-safari (scope label)
 *  - insufficient data                             → null (never guessed)
 */

/** Stable classification vocabulary (additive to the existing case shape). */
export const BROWSER_COMPATIBILITY_CLASSES = Object.freeze(['safari-specific', 'browser-independent', 'engine-scoped', 'unknown']);

/**
 * Classify one test-case record (stored testCaseService shape or the flat
 * generation shape) for browser compatibility.
 */
export function classifyBrowserCompatibility(record) {
	if (!record || typeof record !== 'object') return null;
	const browserScope = String(record.browserScope ?? record.generation?.browserScope ?? record.domTarget?.browserScope ?? '').trim().toLowerCase() || null;
	const category = String(record.category ?? record.domTarget?.category ?? '').trim().toLowerCase() || null;
	const steps = Array.isArray(record.steps) ? record.steps.map(step => String(step)).join(' \n ') : '';
	const expectsSafari = /\bsafari\b|\bwebkit\b/i.test([record.title, record.description, record.expected].filter(Boolean).join(' ')) || /in (Safari|WebKit|a WebKit session)/i.test(steps);

	if (browserScope === 'webkit') return 'safari-specific';
	if (!browserScope && category === 'safari-compat') return 'safari-specific';
	if (!browserScope && expectsSafari) return 'safari-specific';
	// Phase 11 Edge (#24919): Edge-scoped cases are engine-scoped (Edge is a
	// chromium-family engine) — the scope label itself carries the Edge brand.
	if (browserScope && ['chromium', 'firefox', 'edge'].includes(browserScope)) return 'engine-scoped';
	if (!browserScope) return 'browser-independent';
	return 'unknown';
}

/**
 * Metadata companion for the test-run side (§2.6): the run's browser
 * environment recorded against execution results — derived from the SAME
 * session facts the workspace already renders, with honest nulls. Never
 * invents values; never demands Safari metadata from Chrome runs.
 */
export function executionBrowserEnvironment(session) {
	const env = session?.environmentSnapshot ?? null;
	const facts = session?.runtimeFacts ?? null;
	const support = env?.browserSupport ?? null;
	return {
		browserType: env?.browserCode ?? facts?.launchedEngineId ?? session?.engine ?? null,
		browserVersion: facts?.browserVersion ?? env?.browserVersion ?? null,
		operatingSystem: env?.os ?? null,
		osVersion: env?.osVersion ?? null,
		viewport: facts?.viewport ? { width: facts.viewport.width, height: facts.viewport.height } : null,
		executionId: session?.domIntelligence?.executionId ?? session?.id ?? null,
		startedAt: session?.startedAt ?? null,
		completedAt: session?.completedAt ?? null,
		safariExecutionLevel: env?.browserCode === 'safari'
			? (support?.realSafari ? 'real-safari-webdriver' : 'engine-equivalent-webkit')
			: null
	};
}
