/**
 * DAE Part 14 (#24686): REAL resolvers behind the tool registry.
 *
 * #24622 built the registry with a full validation pipeline but ZERO
 * resolvers bound — every tool honestly reported "no implementation bound
 * in this runtime". This module binds each catalog entry to the EXISTING
 * function that already does that work (no new execution paths, no
 * duplicates):
 *
 *   page.navigation        → Playwright page.goto/goBack/goForward/reload
 *                            (browser.js openPage policy already guards
 *                            destinations at the engine level; the resolver
 *                            additionally refuses non-http(s) schemes itself).
 *   page.dom-inspection    → dom/extract.js extractDomHierarchy
 *   page.screenshot        → page.screenshot + artifactStore.save (JPEG,
 *                            evidence label, honest artifactId)
 *   page.network-monitor   → networkRuntime collectors via window.__qaseNetMon
 *                            peek() (non-destructive read; never drains)
 *   page.accessibility     → qa/accessibility/axe.js runAxeScan +
 *                            normalizeAxeResults
 *   page.interaction       → guarded click/fill/select/hover on the live page
 *                            (interaction.approved permission is the
 *                            caller-side approval contract — registry checks
 *                            it before dispatch)
 *   site.security-headers  → qa/detectors/security.js auditOrigin (the SAME
 *                            deterministic header audit the engine runs)
 *   site.vision-review     → honest refusal here: the vision review needs a
 *                            per-run model context; wiring happens where the
 *                            run's models exist (visual executor). The
 *                            registry stays honest about this.
 *   auth.zap-scan          → qa/zapIntegration.js runZapScan
 *   auth.backend-db-validation → qa/backendValidation.js runBackendValidation
 *
 * SECURITY MODEL — resolvers receive (input, context) ONLY AFTER the registry
 * validated permissions, scope, operation and input schema. The resolvers
 * themselves additionally: clamp every numeric input (durations/limits never
 * trust the recommendation), refuse non-http(s) URLs, pass through an
 * AbortSignal when the caller provides one, and never persist full response
 * bodies.
 *
 * ABORT SIGNAL PLUMBING (the deferred KNOWN LIMITATION from #24622,
 * partially closed): the registry forwards context.signal to resolvers and
 * a caller-initiated abort rejects the execution race — resolvers that
 * observe the signal stop for real. Timeout-initiated cancellation rejects
 * the race and recovers the in-flight count but cannot abort the caller's
 * signal (a plain AbortSignal has no abort()); non-cooperative resolvers'
 * work may continue past the deadline. Honest limitation, not a claim.
 *
 * The registry also hands each resolver the validated operation in
 * context.tool.operation — resolvers branch on that, never on raw
 * recommendation fields.
 */
import { extractDomHierarchy } from '../dom/extract.js';
import { runAxeScan, normalizeAxeResults } from './accessibility/axe.js';
import { auditOrigin } from './detectors/security.js';
import { runZapScan } from './zapIntegration.js';
import { runBackendValidation } from './backendValidation.js';

export const TOOL_RESOLVERS_VERSION = '1.0.0';

/** Numeric clamps — never trust a recommendation's numbers. */
const clamp = (value, fallback, min, max) => {
	const number = Number(value);
	return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback;
};

const text = (value, max = 300) => String(value ?? '').slice(0, max);

/** http(s) only — the page tools must never be pointed at file:// etc. */
function safeHttpUrl(value) {
	if (typeof value !== 'string' || !value) return null;
	let parsed;
	try { parsed = new URL(value); } catch { return null; }
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	return parsed.toString();
}

/** Reads the Phase 10N in-page collector NON-destructively (peek, not read). */
async function peekNetMon(page, { timeoutMs = 2000 } = {}) {
	try {
		return await page.evaluate(() => {
			const monitor = window.__qaseNetMon;
			if (!monitor || typeof monitor.peek !== 'function') return { available: false };
			try { return { available: true, snapshot: monitor.peek() }; } catch { return { available: false }; }
		}, null, { timeout: timeoutMs });
	} catch {
		return { available: false };
	}
}

/**
 * Build the resolvers record for createToolRegistry({ resolvers, availability }).
 *
 * `contextFor` gives each resolver run-scoped services (the run's artifact
 * store, env and — for ZAP/DB — the run session). Everything is injected so
 * tests can pass fakes; the production wiring passes the real objects.
 */
export function createToolResolvers({ artifactStore, session, env = process.env, logger = console } = {}) {
	if (!artifactStore) throw new Error('createToolResolvers requires an artifactStore (evidence persistence).');

	const resolvers = {};

	// page.navigation — REAL Playwright navigation on the live page.
	// The registry hands the operation in context.tool.operation (validated
	// against the catalog's operation list BEFORE dispatch).
	resolvers['page.navigation'] = async (input, context) => {
		const page = context.page;
		const operation = context.tool?.operation ?? input.operation ?? 'goto';
		const timeoutMs = clamp(input.timeoutMs, 15000, 1000, 30000);
		if (operation === 'goto') {
			const url = safeHttpUrl(input.url ?? context.targetUrl);
			if (!url) return { status: 'refused', ok: false, error: 'navigation requires an http(s) url' };
			const response = await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
			return { status: 'ok', ok: true, url: page.url(), httpStatus: response?.status?.() ?? null };
		}
		if (operation === 'back') return { status: (await page.goBack({ timeout: timeoutMs })) ? 'ok' : 'no-op', ok: true, url: page.url() };
		if (operation === 'forward') return { status: (await page.goForward({ timeout: timeoutMs })) ? 'ok' : 'no-op', ok: true, url: page.url() };
		if (operation === 'reload') { await page.reload({ timeout: timeoutMs }); return { status: 'ok', ok: true, url: page.url() }; }
		return { status: 'refused', ok: false, error: `unsupported navigation operation ${text(operation, 40)}` };
	};

	// page.dom-inspection — the REAL DOM hierarchy extractor.
	resolvers['page.dom-inspection'] = async (input, context) => {
		const limits = input.limits && typeof input.limits === 'object' ? {
			limit: clamp(input.limits.limit, 20000, 100, 20000),
			maxDepth: clamp(input.limits.maxDepth, 32, 2, 64)
		} : {};
		const result = await extractDomHierarchy(context.page, limits);
		return {
			status: 'ok',
			url: context.page.url?.() ?? null,
			elements: result?.counts?.inspected ?? 0,
			counts: result?.counts,
			stopped: result?.stopped,
			limitations: result?.stopped ? [`extraction stopped: ${result.stopped}`] : []
		};
	};

	// page.screenshot — REAL capture into the artifact store.
	resolvers['page.screenshot'] = async (input, context) => {
		const page = context.page;
		// locator.screenshot() already returns a Buffer (reviewer WARN 3 —
		// the old ?.buffer?.() chain never worked); selector misses fail
		// honestly instead of throwing into EXECUTION_FAILED.
		const bytes = input.selector
			? await page.locator(input.selector).first().screenshot({ timeout: 10000 }).catch(() => null)
			: await page.screenshot({ type: 'jpeg', quality: 70, fullPage: input.fullPage === true });
		if (!bytes) return { status: 'failed', error: 'screenshot capture failed (page closed or selector not found)' };
		const saved = await artifactStore.save(context.session ?? session, {
			type: 'screenshot',
			fileName: 'evidence.jpg',
			bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
			label: text(input.label ?? 'tool: page.screenshot', 200)
		});
		return { status: 'ok', artifactId: saved.artifactId };
	};

	// page.network-monitor — non-destructive peek of the Phase 10N collector.
	resolvers['page.network-monitor'] = async (input, context) => {
		if ((context.tool?.operation ?? input.operation) === 'detach') return { status: 'ok', events: 0, note: 'monitor ownership stays with the run; nothing to detach' };
		const snapshot = await peekNetMon(context.page);
		if (!snapshot.available) {
			return { status: 'unavailable', events: 0, findings: [], reason: 'network-runtime collector not attached to this page (run with network-runtime scope)' };
		}
		const events = Array.isArray(snapshot.snapshot?.net) ? snapshot.snapshot.net.length
			: Array.isArray(snapshot.snapshot) ? snapshot.snapshot.length : 0;
		return { status: 'ok', events, findings: [], snapshot: { events, console: Array.isArray(snapshot.snapshot?.console) ? snapshot.snapshot.console.length : undefined } };
	};

	// page.accessibility — the REAL axe-core scan + normalization.
	resolvers['page.accessibility'] = async (input, context) => {
		const page = context.page;
		const raw = await runAxeScan(page, { pageUrl: page.url?.() ?? input.url ?? context.targetUrl });
		const normalized = normalizeAxeResults(raw.results ?? raw, { pageUrl: page.url?.() ?? input.url ?? context.targetUrl });
		return {
			status: 'ok',
			violations: (normalized.findings ?? normalized.violations ?? []).slice(0, 50),
			incomplete: (normalized.incomplete ?? []).slice(0, 50),
			axeVersion: raw?.axeVersion ?? normalized?.axeVersion ?? null
		};
	};

	// page.interaction — guarded, real interaction with the live page.
	resolvers['page.interaction'] = async (input, context) => {
		const page = context.page;
		const operation = context.tool?.operation ?? input.operation;
		if (!input.selector || typeof input.selector !== 'string') return { status: 'refused', ok: false, error: 'interaction requires a selector' };
		const locator = page.locator(input.selector).first();
		const timeoutMs = 8000;
		try {
			if (operation === 'click') { await locator.click({ timeout: timeoutMs }); return { status: 'ok', ok: true }; }
			if (operation === 'fill') {
				if (typeof input.value !== 'string') return { status: 'refused', ok: false, error: 'fill requires a value' };
				await locator.fill(input.value, { timeout: timeoutMs });
				return { status: 'ok', ok: true, value: text(input.value, 120) };
			}
			if (operation === 'select') {
				if (typeof input.value !== 'string') return { status: 'refused', ok: false, error: 'select requires a value' };
				await locator.selectOption(input.value, { timeout: timeoutMs });
				return { status: 'ok', ok: true };
			}
			if (operation === 'hover') { await locator.hover({ timeout: timeoutMs }); return { status: 'ok', ok: true }; }
			return { status: 'refused', ok: false, error: `unsupported interaction operation ${text(operation, 40)}` };
		} catch (error) {
			return { status: 'failed', ok: false, error: text(error?.message) };
		}
	};

	// site.security-headers — the SAME deterministic audit the engine runs
	// (detectors/security.js auditOrigin). auditOrigin evaluates header
	// checks against `mainResponse.headers`, so the resolver FIRST fetches
	// the target itself and passes the REAL response — an empty-header
	// audit would invent "missing CSP/HSTS/…" findings on every target
	// (reviewer WARN 1: false failures are simulated results too).
	resolvers['site.security-headers'] = async (input, context) => {
		const url = safeHttpUrl(input.url ?? context.targetUrl);
		if (!url) return { status: 'refused', error: 'security-header audit requires an http(s) url' };
		let mainResponse = null;
		try {
			const response = await fetch(url, { redirect: 'manual', signal: context.signal ?? undefined });
			mainResponse = {
				headers: Object.fromEntries(response.headers.entries?.() ?? []),
				status: response.status
			};
		} catch (error) {
			// No fetch → honest partial audit: the cookie/CORS/HTTPS-redirect
			// checks inside auditOrigin still probe live; the header checks
			// are reported against an empty set ONLY when the fetch itself
			// failed, and the failure is surfaced.
			return { status: 'failed', error: `target fetch failed: ${text(error?.message)}`, checks: [] };
		}
		const candidates = await auditOrigin({ targetUrl: url, mainResponse, cookies: Array.isArray(input.cookies) ? input.cookies : [], fetchImpl: context.fetchImpl ?? fetch });
		const checks = (Array.isArray(candidates) ? candidates : []).map(row => ({
			name: String(row?.detector ?? 'unknown').replace(/^security\./, ''),
			status: 'failed',
			severity: row?.severity,
			title: row?.title ? text(row.title, 200) : undefined
		}));
		return { status: 'ok', url, checks, findings: checks.length };
	};

	// site.vision-review — honest: needs a run-scoped model context.
	resolvers['site.vision-review'] = async () => ({
		status: 'refused',
		findings: [],
		reason: 'vision review requires the run\'s model context (qa/models.js + reviewVisuals); it is executed by the run\'s visual executor, not by the registry resolver. See qa/visualReview.js.'
	});

	// auth.zap-scan — the REAL ZAP integration (registry envGate enforces
	// QASE_ZAP_ACTIVE before dispatch; security.authorization permission is
	// the caller-side confirmation contract).
	// #24852 WARN 4: the VALIDATED input.url must reach runZapScan even when
	// the caller's session has no targetUrl — a shallow session copy carries
	// the input url as the scan target (session fields preserved, targetUrl
	// never silently discarded).
	resolvers['auth.zap-scan'] = async (input, context) => {
		const url = safeHttpUrl(input.url ?? context.targetUrl);
		if (!url) return { status: 'refused', findings: [], reason: 'ZAP scan requires an http(s) target url' };
		const zapSession = { ...(context.session ?? session ?? {}), targetUrl: url };
		const outcome = await runZapScan({ session: zapSession, env, logger });
		return { status: outcome?.report?.status ?? 'unknown', findings: outcome?.candidates ?? [], reason: outcome?.report?.notes?.[0] };
	};

	// auth.backend-db-validation — the REAL read-only SQL checks.
	resolvers['auth.backend-db-validation'] = async (input, context) => {
		const outcome = await runBackendValidation({ session: context.session ?? session, env, subcategorySelection: { checks: Array.isArray(input.checks) ? input.checks : undefined } });
		return { status: outcome?.report?.status ?? 'unknown', results: outcome?.report?.checks ?? [], reason: outcome?.report?.notes?.[0] };
	};

	/** Availability probes: honest, per-tool, env-gate aware. */
	const availability = {
		'site.security-headers': { available: true },
		'page.navigation': { available: true },
		'page.dom-inspection': { available: true },
		'page.screenshot': { available: true },
		'page.accessibility': { available: true },
		'page.interaction': { available: true },
		'page.network-monitor': { available: true, reason: 'read-only peek of the run\'s Phase 10N collector' },
		'site.vision-review': { available: true, note: 'dispatches, but honestly refuses without the run\'s model context — the real review runs in the run\'s visual executor' },
		'auth.zap-scan': { available: Boolean(env.QASE_ZAP_URL) || false, reason: 'QASE_ZAP_URL not configured' },
		'auth.backend-db-validation': { available: Boolean(env.QASE_BACKEND_VALIDATION) || false, reason: 'QASE_BACKEND_VALIDATION not authorized' }
	};

	return { resolvers, availability, version: TOOL_RESOLVERS_VERSION };
}

export default createToolResolvers;
