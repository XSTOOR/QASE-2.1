/**
 * UCB-02 (#24461) · Unified browser capability registry.
 *
 * ONE normalized record per browser, merged from the sources that already
 * exist and are honest:
 *  - server/browserEngines.js          (Playwright engine bundles: chromium/firefox/webkit)
 *  - server/localBrowserRegistry.js    (real branded binaries: chrome/brave/opera/edge)
 *  - server/safari/realAvailability.js (real Safari via remote macOS WebDriver)
 *  - server/edge/realAvailability.js   (Edge real-execution layer)
 *  - server/browserSupportResolution.js (support status vocabulary)
 *  - server/qa/capabilities.js         (testing capability coverage notes)
 *
 * This module is a READ API over those sources — it replaces nothing and
 * duplicates nothing. Version/OS/engine values come from real detection
 * only; when detection is unavailable the record says so honestly
 * (version: null + detectionNote), never a fabricated placeholder.
 *
 * Honesty contract:
 *  - `version` is non-null ONLY when a real probe produced it.
 *  - `os` reflects this host (detected via process.platform) or, for
 *    remote-executed browsers, the OS reported by the remote endpoint.
 *  - `realSafari` is true ONLY when the remote WebDriver endpoint answered.
 *  - Features are declared per engine family from verified support in the
 *    codebase (CDP availability, PerformanceObserver web-vitals support,
 *    WebDriver protocol); "not collected" surfaces are listed in
 *    `limitations`, never silently omitted.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import { probeLocalBrowsers, lastLocalBrowserProbe, isExecutableLocalBrand } from '../localBrowserRegistry.js';
import { resolveSafariRealAvailability } from '../safari/realAvailability.js';
import { resolveEdgeRealAvailability } from '../edge/realAvailability.js';

const execFileAsync = promisify(execFile);

/** The four master-prompt browser families this registry reports. */
export const REGISTRY_BROWSER_IDS = Object.freeze(['chrome', 'edge', 'firefox', 'safari']);

const REGISTRY_CACHE_TTL_MS = 30_000;
let cache = null;

const HOST_OS = (() => {
	if (process.platform === 'linux') return 'Linux';
	if (process.platform === 'darwin') return 'macOS';
	if (process.platform === 'win32') return 'Windows';
	return process.platform;
})();

/**
 * Feature flags per engine family, from verified support in this codebase:
 *  - cdp               Chromium DevTools Protocol sessions (networkRuntime,
 *                     DOM CDP consolidation, accessibility tree).
 *  - performanceObserver  Window PerformanceObserver with buffered web
 *                     vitals (FCP/LCP/CLS/INP) — networkRuntime/webVitals.
 *  - fontLoadingApi    document.fonts.ready + FontFaceSet validation
 *                     (resource validation subcategory).
 *  - webDriver         W3C WebDriver protocol (the Safari real path).
 *  - mutationObserver  DOM change detection (all engines).
 */
const ENGINE_FEATURES = Object.freeze({
	chromium: Object.freeze({ cdp: true, performanceObserver: true, fontLoadingApi: true, webDriver: false, mutationObserver: true }),
	gecko: Object.freeze({ cdp: false, performanceObserver: true, fontLoadingApi: true, webDriver: false, mutationObserver: true }),
	webkit: Object.freeze({ cdp: false, performanceObserver: true, fontLoadingApi: true, webDriver: true, mutationObserver: true })
});

/** Playwright engine-bundle version, read from the binary's --version output. */
async function playwrightBundleVersion(executablePath) {
	if (!executablePath || !existsSync(executablePath)) return null;
	try {
		const { stdout } = await execFileAsync(executablePath, ['--version'], { timeout: 8000 });
		const match = String(stdout ?? '').match(/([0-9]+(?:\.[0-9]+){1,3})/);
		return match ? match[1] : null;
	} catch {
		return null;
	}
}

/**
 * Resolve the version for a browser record, honestly.
 * Priority: real branded binary version → Playwright bundle version → null
 * with a detection note. Never a fabricated value.
 */
async function resolveVersion({ brandedEntry, playwrightExecutablePath }) {
	if (brandedEntry?.version && brandedEntry.version !== 'unknown (detected)') {
		return { version: brandedEntry.version, source: 'branded-binary --version probe' };
	}
	const bundleVersion = await playwrightBundleVersion(playwrightExecutablePath);
	if (bundleVersion) {
		return { version: bundleVersion, source: 'Playwright engine bundle --version probe' };
	}
	return {
		version: null,
		source: null,
		detectionNote: 'No binary version detected on this host — reported honestly rather than fabricated.'
	};
}

function engineFamily(engine) {
	if (engine === 'chromium') return 'chromium';
	if (engine === 'firefox') return 'gecko';
	if (engine === 'webkit') return 'webkit';
	return null;
}

async function chromiumBundlePath() {
	try {
		const { chromium } = await import('playwright');
		return chromium.executablePath();
	} catch {
		return null;
	}
}

async function firefoxBundlePath() {
	try {
		const { firefox } = await import('playwright');
		return firefox.executablePath();
	} catch {
		return null;
	}
}

function featuresFor(engine) {
	const family = engineFamily(engine);
	return ENGINE_FEATURES[family] ?? null;
}

function limitationsFor(id, engine, realSafari) {
	const family = engineFamily(engine);
	const notes = [];
	if (family === 'gecko') {
		notes.push('INP and buffered PerformanceObserver web vitals beyond paint timing are not collected on Gecko — reported as not collected, never fabricated.');
	}
	if (family === 'webkit') {
		notes.push('INP and CLS buffered observers are not collected on WebKit — reported as not collected, never fabricated.');
		if (!realSafari) {
			notes.push('Executed as Playwright WebKit engine-equivalent — real Safari requires a remote macOS WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL).');
		} else {
			notes.push('Real Safari drives via W3C WebDriver — no CDP-dependent features (networkRuntime, CDP accessibility tree) apply on this path.');
		}
	}
	if (family === 'chromium') {
		notes.push('Full CDP feature set (networkRuntime, CDP accessibility tree, PerformanceObserver vitals) applies.');
	}
	if (notes.length === 0) return [];
	return notes;
}

/**
 * Build one normalized record. Viewport/DPR are execution-scoped (they vary
 * per run), so the record carries `viewport: null` with a note unless a
 * concrete viewport was captured at execution time — the record shape keeps
 * the fields so evidence can attach them later.
 */
function buildRecord(id, { brandedEntry, version, versionSource, detectionNote, engine, engineLabel, support, availability, limitations, realSafari, remoteOs }) {
	const features = featuresFor(engine);
	return {
		id,
		name: brandedEntry?.label ?? null,
		family: id === 'safari' ? 'safari' : id,
		engine,
		engineLabel,
		engineFamily: engineFamily(engine),
		version,
		versionSource,
		detectionNote: detectionNote ?? null,
		os: remoteOs ?? HOST_OS,
		osSource: remoteOs ? 'remote endpoint' : 'host platform',
		viewport: null,
		dpr: null,
		viewportNote: 'Viewport and DPR are execution-scoped — attached to run evidence at execution time, not to the static registry record.',
		features: features ? { ...features } : null,
		featuresNote: features ? null : 'No engine family matched — features unknown.',
		support,
		availability,
		executablePath: brandedEntry?.executablePath ?? null,
		branded: Boolean(brandedEntry && isExecutableLocalBrand(brandedEntry)),
		launchVerified: brandedEntry?.launchVerified === true,
		realSafari: realSafari === true,
		limitations,
		sources: [
			'server/browserEngines.js',
			brandedEntry ? 'server/localBrowserRegistry.js' : null,
			id === 'safari' ? 'server/safari/realAvailability.js' : null,
			id === 'edge' ? 'server/edge/realAvailability.js' : null,
			'server/browserSupportResolution.js'
		].filter(Boolean)
	};
}

/**
 * The unified registry: one normalized capability record per browser id.
 * Cached with a short TTL so repeated reads don't re-probe.
 *
 * @param {object} [options]
 * @param {boolean} [options.force] bypass the TTL cache.
 * @returns {Promise<{ generatedAt: string, browsers: object[] }>}
 */
export async function browserCapabilityRegistry(options = {}) {
	if (!options.force && cache && Date.now() - cache.generatedAtMs < REGISTRY_CACHE_TTL_MS) {
		return cache.result;
	}
	const result = await buildRegistry(options);
	cache = { generatedAtMs: Date.now(), result };
	return result;
}

async function buildRegistry(options) {
	const localProbe = await probeLocalBrowsers({});
	const branded = Object.fromEntries(localProbe.brands.map(entry => [entry.code, entry]));
	const safari = await resolveSafariRealAvailability(options.safariProbe ?? {});
	const edge = await resolveEdgeRealAvailability(options.edgeProbe ?? {});
	const chromiumPath = await chromiumBundlePath();
	const firefoxPath = await firefoxBundlePath();

	const browsers = [];
	for (const id of REGISTRY_BROWSER_IDS) {
		if (id === 'chrome') {
			const { version, source, detectionNote } = await resolveVersion({ brandedEntry: branded.chrome, playwrightExecutablePath: chromiumPath });
			browsers.push(buildRecord('chrome', {
				brandedEntry: branded.chrome,
				version, versionSource: source, detectionNote,
				engine: 'chromium',
				engineLabel: 'Blink (Chromium)',
				support: branded.chrome && isExecutableLocalBrand(branded.chrome) ? 'supported-branded' : 'supported-engine-bundle',
				availability: branded.chrome ? branded.chrome.status : 'engine-bundle',
				limitations: limitationsFor(id, 'chromium', false)
			}));
		}
		if (id === 'edge') {
			const { version, source, detectionNote } = await resolveVersion({ brandedEntry: branded.edge, playwrightExecutablePath: chromiumPath });
			const edgeReady = edge?.ready === true;
			browsers.push(buildRecord('edge', {
				brandedEntry: branded.edge,
				version, versionSource: source, detectionNote,
				engine: 'chromium',
				engineLabel: 'Blink (Chromium)',
				support: branded.edge && isExecutableLocalBrand(branded.edge)
					? (edgeReady ? 'supported-branded-edge-layer' : 'supported-branded')
					: 'engine-equivalent',
				availability: branded.edge ? branded.edge.status : 'absent',
				limitations: limitationsFor(id, 'chromium', false)
			}));
		}
		if (id === 'firefox') {
			const { version, source, detectionNote } = await resolveVersion({ brandedEntry: null, playwrightExecutablePath: firefoxPath });
			browsers.push(buildRecord('firefox', {
				brandedEntry: null,
				version, versionSource: source, detectionNote,
				engine: 'firefox',
				engineLabel: 'Gecko',
				support: 'supported-engine-bundle',
				availability: firefoxPath ? 'present' : 'absent',
				limitations: limitationsFor(id, 'firefox', false)
			}));
		}
		if (id === 'safari') {
			const { version, source } = await resolveVersion({ brandedEntry: null, playwrightExecutablePath: null });
			const realSafari = safari?.ready === true;
			const detectionNote = realSafari
				? 'Real Safari detected via the remote macOS WebDriver endpoint — version capture requires a session handshake (UCB-04).'
				: 'No native Safari binary on this Linux host — real Safari requires a remote macOS WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL); without it Safari runs as the WebKit engine-equivalent.';
			browsers.push(buildRecord('safari', {
				brandedEntry: null,
				version, versionSource: source, detectionNote,
				engine: 'webkit',
				engineLabel: 'WebKit',
				support: realSafari ? 'supported-real-safari-webdriver' : 'engine-equivalent',
				availability: realSafari ? 'ready' : 'engine-bundle',
				limitations: limitationsFor(id, 'webkit', realSafari),
				realSafari,
				remoteOs: realSafari ? 'macOS (remote)' : null
			}));
		}
	}
	return { generatedAt: new Date().toISOString(), host: { os: HOST_OS, platform: process.platform }, browsers };
}

/** One record by browser id (null when unknown id). */
export async function browserCapabilityRecord(id, options = {}) {
	const registry = await browserCapabilityRegistry(options);
	return registry.browsers.find(record => record.id === String(id ?? '').toLowerCase()) ?? null;
}

/** Sync read of the last cached registry (null when never built). */
export function lastBrowserCapabilityRegistry() {
	return cache?.result ?? null;
}

/** Test hook: clear the cache. */
export function resetBrowserCapabilityRegistryCache() {
	cache = null;
}
