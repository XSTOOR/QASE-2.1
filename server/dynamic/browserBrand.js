/**
 * Brand-honest browser identity (Phase 09 Edge, #24365).
 *
 * The dynamic engine and the connection result both need a browser NAME,
 * not just an engine id. Runs on a branded binary (Microsoft Edge, Chrome,
 * Brave, Opera — anything the local browser registry extracted) are still
 * engine 'chromium' (engine honesty, #23153), so the brand label must be
 * derived from REAL facts only:
 *
 *  - the run plan's brandedExecutablePath (a branded binary was requested),
 *  - the launch outcome (runtimeFacts.brandedBinary.fallbackUsed),
 *  - the environment snapshot's browserCode / browser name.
 *
 * Never invented: absent facts produce a plain engine label or null. A
 * fallback run (branded binary requested but failed to launch, bundled
 * engine used) is labeled honestly with the fallback note — it must never
 * claim the brand.
 */
import { getBrowser } from '../environmentCatalog.js';

const BRAND_LABELS = {
	chrome: 'Google Chrome',
	brave: 'Brave',
	opera: 'Opera',
	edge: 'Microsoft Edge',
};

/**
 * Derives the brand-honest browser display name for one run.
 *
 * @param {object} input
 * @param {string|null} input.browserEngine engine id actually launched ('chromium', …)
 * @param {string|null} input.browserVersion version from browser.version() of the launched browser
 * @param {object|null} input.brandedBinary runtimeFacts.brandedBinary ({path, fallbackUsed, error} | null)
 * @param {string|null} input.browserCode environmentSnapshot.browserCode (requested brand, e.g. 'edge')
 * @param {string|null} input.browserName environmentSnapshot.browser (requested brand display name)
 * @returns {{browserName: string, browserBrand: string|null, brandFallback: boolean, branded: boolean, engine: string|null}}
 *   browserName: full honest label, e.g. 'Microsoft Edge 120.0.1' / 'Chromium' / 'Microsoft Edge (fallback: bundled Chromium engine)'.
 *   browserBrand: brand token ('edge', 'chrome', …) when a branded binary genuinely launched, else null.
 */
export function deriveBrowserBrand({ browserEngine = null, browserVersion = null, brandedBinary = null, browserCode = null, browserName = null } = {}) {
	const engine = browserEngine ?? null;
	const engineLabel = engine === 'chromium' ? 'Chromium' : engine === 'firefox' ? 'Firefox' : engine === 'webkit' ? 'WebKit' : (engine ? String(engine) : null);

	// Branded binary requested AND launched (fallbackUsed is exactly false on
	// the success path — see qa/browser.js observeRuntime).
	const brandLaunched = Boolean(brandedBinary?.path) && brandedBinary?.fallbackUsed !== true && engine === 'chromium';
	const brandFellBack = Boolean(brandedBinary?.path) && brandedBinary?.fallbackUsed === true;

	const code = typeof browserCode === 'string' && browserCode ? browserCode.toLowerCase() : null;
	let brand = null;
	if (brandLaunched) {
		brand = BRAND_LABELS[code] ? code : 'chromium-brand';
	} else if (engine !== 'chromium') {
		// Branded browsers only ever launch through the Chromium engine; any
		// other engine is genuinely that engine, never a brand.
		brand = null;
	}

	if (!brand) {
		return {
			browserName: engineLabel ?? 'unknown',
			browserBrand: null,
			brandFallback: brandFellBack,
			branded: false,
			engine,
		};
	}

	const label = BRAND_LABELS[brand] ?? (browserName ? String(browserName) : brand);
	const withVersion = browserVersion ? `${label} ${browserVersion}` : label;
	return {
		browserName: withVersion,
		browserBrand: brand,
		brandFallback: false,
		branded: true,
		engine,
	};
}

/**
 * Fallback-honest label: the branded binary was requested but the bundled
 * engine ran instead. Never claims the brand; records the reason.
 */
export function describeFallbackBrand({ requestedBrowserName = null, error = null } = {}) {
	const requested = requestedBrowserName ? String(requestedBrowserName) : 'the requested branded browser';
	const reason = error ? String(error).slice(0, 200) : 'the branded binary failed to start';
	return {
		browserName: `${requested} (fallback: bundled Chromium engine — ${reason})`,
		browserBrand: null,
		brandFallback: true,
		branded: false,
	};
}

/**
 * Brand facts the environment snapshot knows (requested identity).
 * The catalog knows display names per browser code.
 */
export function brandLabelForCode(browserCode) {
	if (typeof browserCode !== 'string' || !browserCode) return null;
	const entry = BRAND_LABELS[browserCode.toLowerCase()];
	if (entry) return entry;
	try { return getBrowser(browserCode)?.name ?? null; } catch { return null; }
}
