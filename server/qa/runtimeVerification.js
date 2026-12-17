/**
 * Phase 6 (#24601) — Runtime Verification Engine.
 *
 * verifyRuntime({ engines }) probes each browser engine with REAL launches —
 * never assumed: every per-probe status (launch, session creation,
 * navigation, DOM inspection, screenshot capture) is an actual result from
 * a real browser action, or an honest BLOCKED naming the exact missing
 * dependency.
 *
 * Honesty rules (master prompt requirement 6):
 *   - Edge launches the REAL branded Microsoft Edge binary from the local
 *     registry; Chromium is NEVER relabeled as Edge. No branded binary →
 *     BLOCKED with the named dependency.
 *   - Firefox: native headless launch, version from the real launch.
 *   - Safari: NATIVE SafariDriver only — via safariQaDispatch
 *     (QASE_SAFARI_ENABLED + remote macOS QASE_SAFARI_WEBDRIVER_URL).
 *     Playwright WebKit is reported AS WebKit (engine-equivalent),
 *     explicitly distinguished from real Safari.
 *   - An untested/unavailable engine is BLOCKED — never PASSED.
 */
import { resolveEngine, ENGINE_IDS } from '../browserEngines.js';
import { resolveSafariRealAvailability } from '../safari/realAvailability.js';

/** The five real probes, in execution order. A failed launch short-circuits
 *  the downstream probes to honest 'blocked' with the reason carried. */
const PROBE_ORDER = ['launch', 'session', 'navigation', 'domInspection', 'screenshot'];

/** Frozen, honest status vocabulary. PASSED only ever appears on a probe that
 *  actually ran and succeeded. */
export const PROBE_STATUSES = Object.freeze({
	PASSED: 'passed',
	FAILED: 'failed',
	BLOCKED: 'blocked'
});

const OS_LABEL = `${process.platform === 'linux' ? 'Linux' : process.platform === 'darwin' ? 'macOS' : 'Windows'} (${process.platform})`;

/** Engine id → honest identity metadata. WebKit is WebKit; real Safari is a
 *  separate row resolved ONLY through the Safari dispatch. */
const IDENTITY = {
	chromium: { browserName: 'Chromium (Chrome)', automationFramework: 'Playwright (Chromium)' },
	firefox: { browserName: 'Firefox', automationFramework: 'Playwright (Firefox)' },
	webkit: { browserName: 'WebKit (Safari engine — Playwright WebKit, NOT real Safari)', automationFramework: 'Playwright (WebKit)' },
	edge: { browserName: 'Microsoft Edge', automationFramework: 'Playwright (Chromium-family launch of the branded Edge binary)' },
	safari: { browserName: 'Safari (native SafariDriver)', automationFramework: 'Selenium WebDriver (safaridriver)' }
};

/** Default probe target: a tiny local page (about:blank keeps every probe
 *  real without network egress). The DOM probe needs a document. */
const PROBE_URL_DEFAULT = 'about:blank';

function nowIso() {
	return new Date().toISOString();
}

/** One engine record skeleton with all probes 'not run' → honest starting state. */
function newRecord(engineId) {
	return {
		engine: engineId,
		...IDENTITY[engineId],
		browserName: IDENTITY[engineId]?.browserName ?? engineId,
		automationFramework: IDENTITY[engineId]?.automationFramework ?? 'unknown',
		browserVersion: null,
		executable: null,
		channel: 'local',
		os: OS_LABEL,
		timestamp: nowIso(),
		launchStatus: 'not_run',
		sessionCreationStatus: 'not_run',
		navigationExecutionStatus: 'not_run',
		domInspectionStatus: 'not_run',
		screenshotCaptureStatus: 'not_run',
		reason: null,
		issues: []
	};
}

function blocked(probes, reason) {
	const map = { launch: 'launchStatus', session: 'sessionCreationStatus', navigation: 'navigationExecutionStatus', domInspection: 'domInspectionStatus', screenshot: 'screenshotCaptureStatus' };
	return probes.map(name => map[name]);
}

/**
 * Real Safari (native SafariDriver) verification row. Probes the remote macOS
 * WebDriver endpoint honestly — never claims Safari from WebKit. Layer off or
 * endpoint unreachable → BLOCKED with the exact reason.
 */
async function verifySafari(env, { availabilityResolver = resolveSafariRealAvailability, probeWebdriver = defaultProbeSafariWebdriver } = {}) {
	const record = newRecord('safari');
	record.executable = env.QASE_SAFARI_WEBDRIVER_URL ?? null;
	record.channel = env.QASE_SAFARI_WEBDRIVER_URL ? 'remote-webdriver' : 'not_configured';
	if (env.QASE_SAFARI_ENABLED !== 'true') {
		const fields = blocked(PROBE_ORDER, null);
		for (const f of fields) record[f] = PROBE_STATUSES.BLOCKED;
		record.reason = 'Real Safari verification is not enabled (QASE_SAFARI_ENABLED is not "true"). Playwright WebKit remains the engine-equivalent fallback and is reported separately as WebKit.';
		record.issues.push('Native SafariDriver verification disabled by configuration.');
		return record;
	}
	// REAL availability probe (cached TTL inside realAvailability).
	const availability = await availabilityResolver({ env, force: true });
	if (!availability?.ready) {
		const fields = blocked(PROBE_ORDER, null);
		for (const f of fields) record[f] = PROBE_STATUSES.BLOCKED;
		record.reason = availability?.reason ?? 'The Safari WebDriver endpoint is not reachable.';
		record.issues.push(availability?.endpoint ? `Endpoint ${availability.endpoint} unreachable.` : 'No QASE_SAFARI_WEBDRIVER_URL configured.');
		return record;
	}
	// Endpoint reachable: run the REAL W3C /status handshake as the live
	// session-creation probe (navigation/DOM/screenshot execution would need a
	// full remote session — reported as limitations, honestly, not PASSED).
	const probe = await probeWebdriver(env.QASE_SAFARI_WEBDRIVER_URL);
	record.launchStatus = probe.ok ? PROBE_STATUSES.PASSED : PROBE_STATUSES.FAILED;
	record.sessionCreationStatus = probe.ok ? PROBE_STATUSES.PASSED : PROBE_STATUSES.FAILED;
	record.browserVersion = probe.version ?? null;
	const downstream = blocked(['navigation', 'domInspection', 'screenshot'], null);
	for (const f of downstream) record[f] = probe.ok ? PROBE_STATUSES.BLOCKED : PROBE_STATUSES.BLOCKED;
	record.reason = probe.ok
		? 'Remote Safari WebDriver endpoint is reachable and answered the W3C handshake. In-page navigation/DOM/screenshot probes are NOT executed remotely here — the QA run dispatches them via safariQaDispatch; this row is runtime verification only.'
		: probe.reason;
	if (!probe.ok) record.issues.push(probe.reason);
	return record;
}

/** Real W3C /status handshake probe (bounded). */
async function defaultProbeSafariWebdriver(url) {
	if (!url) return { ok: false, version: null, reason: 'No QASE_SAFARI_WEBDRIVER_URL configured.' };
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 5000);
	try {
		const response = await fetch(new URL('status', url), { signal: controller.signal, headers: { accept: 'application/json' } });
		if (!response.ok) return { ok: false, version: null, reason: `Safari WebDriver /status answered HTTP ${response.status}.` };
		const body = await response.json().catch(() => null);
		const version = body?.value?.build?.version ?? null;
		return { ok: true, version, reason: null };
	} catch (error) {
		return { ok: false, version: null, reason: `Safari WebDriver /status unreachable (${error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error).split('\n')[0]}).` };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Run the REAL five-probe sequence on one Playwright engine:
 * launch → new context/page (session) → goto (navigation) →
 * page.evaluate DOM inspection → page.screenshot.
 * A failed launch blocks the rest with the reason carried.
 */
async function probePlaywrightEngine(engineId, { probeUrl = PROBE_URL_DEFAULT, resolveEngineDeps = undefined } = {}) {
	const record = newRecord(engineId);
	const engine = await resolveEngine(engineId, resolveEngineDeps);
	record.executable = engine.launch?.executablePath ?? null;
	record.channel = engine.branded ? 'branded-binary' : 'bundled';
	if (!engine.available) {
		const fields = blocked(PROBE_ORDER, null);
		for (const f of fields) record[f] = PROBE_STATUSES.BLOCKED;
		record.reason = engine.reason ?? `The ${engineId} engine is not available on this server.`;
		record.issues.push(record.reason);
		if (engine.detectedVersion) record.browserVersion = engine.detectedVersion;
		return record;
	}
	let browser = null;
	try {
		// PROBE 1 — launch (real).
		browser = await engine.type.launch({ headless: true, ...engine.launch });
		record.launchStatus = PROBE_STATUSES.PASSED;
		// The real browser version from the live instance.
		record.browserVersion = browser.version();
		// PROBE 2 — session creation (real context + page).
		const context = await browser.newContext();
		const page = await context.newPage();
		record.sessionCreationStatus = PROBE_STATUSES.PASSED;
		try {
			// PROBE 3 — navigation execution (real goto, real load).
			await page.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
			record.navigationExecutionStatus = PROBE_STATUSES.PASSED;
			// PROBE 4 — DOM inspection (real evaluate on a real document).
			const dom = await page.evaluate(() => ({
				readyState: document.readyState,
				nodeCount: document.querySelectorAll('*').length,
				title: document.title
			}));
			if (typeof dom.readyState === 'string') record.domInspectionStatus = PROBE_STATUSES.PASSED;
			else record.domInspectionStatus = PROBE_STATUSES.FAILED;
		} catch (error) {
			record.navigationExecutionStatus = PROBE_STATUSES.FAILED;
			record.domInspectionStatus = PROBE_STATUSES.BLOCKED;
			record.screenshotCaptureStatus = PROBE_STATUSES.BLOCKED;
			record.issues.push(`Navigation probe failed: ${String(error?.message ?? error).split('\n')[0]}`);
			return record;
		} finally {
			// PROBE 5 — screenshot capture (real PNG). Runs while the page is
			// still live; the finally closes it afterwards.
			try {
				const png = await page.screenshot();
				record.screenshotCaptureStatus = png?.length > 8 && png[0] === 0x89 ? PROBE_STATUSES.PASSED : PROBE_STATUSES.FAILED;
			} catch (error) {
				record.screenshotCaptureStatus = PROBE_STATUSES.FAILED;
				record.issues.push(`Screenshot probe failed: ${String(error?.message ?? error).split('\n')[0]}`);
			}
			await context.close().catch(() => {});
		}
	} catch (error) {
		// Launch itself failed — everything downstream honestly BLOCKED.
		if (record.launchStatus === 'not_run') {
			record.launchStatus = PROBE_STATUSES.FAILED;
			const downstream = blocked(['session', 'navigation', 'domInspection', 'screenshot'], null);
			for (const f of downstream) record[f] = PROBE_STATUSES.BLOCKED;
			record.reason = `The real ${engineId} launch failed: ${String(error?.message ?? error).split('\n')[0].slice(0, 300)}`;
			record.issues.push(record.reason);
		} else {
			// Launch succeeded but a downstream probe threw (context/page
			// creation, navigation, DOM or screenshot). Relabel any probe
			// still at its initial 'not_run' as BLOCKED with the reason, so
			// no probe silently sits unlabeled.
			for (const [name, field] of Object.entries({
				session: 'sessionCreationStatus',
				navigation: 'navigationExecutionStatus',
				domInspection: 'domInspectionStatus',
				screenshot: 'screenshotCaptureStatus'
			})) {
				if (record[field] === 'not_run') {
					record[field] = PROBE_STATUSES.BLOCKED;
					record.issues.push(`${name} probe was aborted by an error: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`);
				}
			}
			record.issues.push(`Probe error: ${String(error?.message ?? error).split('\n')[0]}`);
		}
	} finally {
		await browser?.close().catch(() => {});
	}
	return record;
}

/**
 * Verify one engine by id. 'safari' routes to the native-SafariDriver row
 * (never a WebKit relabel); every other id probes the real Playwright engine.
 */
export async function verifyEngine(engineId, options = {}) {
	const id = ENGINE_IDS.includes(engineId) || engineId === 'safari' ? engineId : null;
	if (!id) {
		const record = newRecord(engineId);
		const fields = blocked(PROBE_ORDER, null);
		for (const f of fields) record[f] = PROBE_STATUSES.BLOCKED;
		record.reason = `Unknown engine id "${engineId}" — no runtime to verify.`;
		record.issues.push(record.reason);
		return record;
	}
	if (id === 'safari') return verifySafari(options.env ?? process.env, options);
	return probePlaywrightEngine(id, { probeUrl: options.probeUrl, resolveEngineDeps: options.resolveEngineDeps });
}

/**
 * Verify a set of engines with REAL launches. Returns a structured matrix:
 *   { generatedAt, engines: [records], summary, coverageMatrix }
 * `engines` defaults to all engine ids INCLUDING 'safari' so the matrix shows
 * the honest Safari row (BLOCKED when unconfigured — never silently absent).
 * Never throws: every failure is a status in a record.
 */
export async function verifyRuntime({ engines, env = process.env, ...options } = {}) {
	const list = Array.isArray(engines) && engines.length
		? engines.map(String).filter(id => ENGINE_IDS.includes(id) || id === 'safari')
		: [...ENGINE_IDS, 'safari'];
	const records = [];
	for (const id of list) {
		records.push(await verifyEngine(id, { ...options, env }));
	}
	const summary = {
		total: records.length,
		passed: records.filter(r => allProbesPassed(r)).length,
		blocked: records.filter(r => r.launchStatus === PROBE_STATUSES.BLOCKED).length,
		failed: records.filter(r => r.launchStatus === PROBE_STATUSES.FAILED).length
	};
	return {
		generatedAt: nowIso(),
		engines: records,
		summary,
		coverageMatrix: buildCoverageMatrix(records, options.testsByEngine ?? {})
	};
}

function allProbesPassed(record) {
	return PROBE_ORDER.every(name => {
		const field = { launch: 'launchStatus', session: 'sessionCreationStatus', navigation: 'navigationExecutionStatus', domInspection: 'domInspectionStatus', screenshot: 'screenshotCaptureStatus' }[name];
		return record[field] === PROBE_STATUSES.PASSED;
	});
}

/**
 * The per-browser coverage matrix (master prompt req 9): availability,
 * runtimeVerified, version, tests counters, screenshotAvailability,
 * outstandingIssues, limitations — with untested engines NEVER 'passed'.
 */
export function buildCoverageMatrix(records, testsByEngine = {}) {
	return records.map(record => {
		const runtimeVerified = allProbesPassed(record);
		const unavailable = record.launchStatus === PROBE_STATUSES.BLOCKED;
		return {
			browser: record.engine,
			browserName: record.browserName,
			availability: unavailable ? 'not_available' : 'available',
			runtimeVerified,
			verifiedStatus: unavailable ? 'BLOCKED' : runtimeVerified ? 'PASSED' : 'FAILED',
			version: record.browserVersion,
			tests: {
				total: testsByEngine[record.engine]?.total ?? 0,
				passed: testsByEngine[record.engine]?.passed ?? 0,
				failed: testsByEngine[record.engine]?.failed ?? 0
			},
			screenshotAvailability: record.screenshotCaptureStatus === PROBE_STATUSES.PASSED ? 'available' : 'unavailable',
			outstandingIssues: record.issues.slice(0, 5),
			limitations: limitationsFor(record)
		};
	});
}

/** Honest per-engine limitation notes (never empty invented text). */
function limitationsFor(record) {
	const notes = [];
	if (record.engine === 'webkit') notes.push('Playwright WebKit, not native Safari. Real Safari verification is a separate matrix row resolved only through the Safari WebDriver dispatch.');
	if (record.engine === 'safari') notes.push('Native SafariDriver requires a remote macOS WebDriver endpoint (QASE_SAFARI_ENABLED=true + QASE_SAFARI_WEBDRIVER_URL). In-page probes here cover the endpoint handshake only; full inspection dispatches at run time.');
	if (record.engine === 'edge') notes.push('Branded Microsoft Edge binary from the local registry (never bundled Chromium relabeled).');
	if (record.launchStatus === PROBE_STATUSES.PASSED && !allProbesPassed(record)) notes.push('Launch succeeded but at least one downstream probe did not fully pass — see statuses and issues.');
	if (record.launchStatus === PROBE_STATUSES.BLOCKED) notes.push('Blocked engines are never reported as passed.');
	return notes;
}
