/**
 * UCB-09 (#24468) — OWASP ZAP passive integration.
 *
 * Talks to an EXTERNAL, customer-provisioned ZAP daemon over its REST
 * API. Honest-by-construction:
 *   - No QASE_ZAP_URL → 'not-configured' report, capability unsupported,
 *     never a simulated scan.
 *   - Unreachable endpoint → 'unreachable' report + low-severity
 *     operational finding (the operator configured it; not the target's
 *     fault).
 *   - Passive mode (default) is Spider + alert harvest only — the active
 *     scanner is NEVER invoked unless QASE_ZAP_ACTIVE==='true' AND the
 *     run carries confirmed securityAuthorization.
 *   - Every candidate flows through the existing findings.candidate()
 *     funnel (category 'security') — no second findings layer.
 *   - The spidered target must pass the same browser-safety policy the
 *     rest of the QA probes use (fail-closed).
 *
 * ZAP REST API surface used (stable, documented):
 *   GET  /JSON/core/view/version
 *   POST /JSON/spider/action/scan        { url, maxDepth, maxChildren, contextId, subtreeOnly }
 *   GET  /JSON/spider/view/status        { scanId }
 *   POST /JSON/spider/action/stop        { scanId }
 *   GET  /JSON/alert/view/alerts         { baseurl, start, count }
 *   POST /JSON/ascan/action/scan         { url, recurse, scanPolicyName }   [active, gated]
 */
import { candidate } from './findings.js';
import { createBrowserPolicy } from '../browserPolicy.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const SPIDER_POLL_MS = 1_000;
const MAX_ALERTS = 500;
const MAX_CANDIDATES = 50;

/** ZAP riskId → QASE severity (never blanket-critical). */
const RISK_SEVERITY = new Map([
	['3', 'high'],
	['2', 'medium'],
	['1', 'low'],
	['0', 'info']
]);

/** ZAP riskId → honest confidence (ZAP's low-risk alerts stay 'probable'). */
const RISK_CONFIDENCE = new Map([
	['3', 0.9],
	['2', 0.85],
	['1', 0.7],
	['0', 0.7]
]);

function text(value, limit = 300) {
	return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function timeoutMs(env) {
	const parsed = Number(env.QASE_ZAP_TIMEOUT_MS);
	return Number.isFinite(parsed) && parsed >= 1_000 ? Math.min(parsed, 120_000) : DEFAULT_TIMEOUT_MS;
}

/** Is the ZAP integration configured at all? */
export function zapConfigured(env = process.env) {
	return Boolean(String(env.QASE_ZAP_URL ?? '').trim());
}

/** Active mode requires the env gate AND confirmed run authorization.
 * DAE F10 (#24687, reviewer WARN fix): when the run carries resolved tier
 * grants, the ACTIVE tier must additionally be granted — the ZAP active
 * scan is an active-tier playbook by catalog classification. Runs without
 * tier grants (local mode, old clients) keep the classic gate only. */
export function zapActiveAuthorized(env = process.env, session) {
	if (env.QASE_ZAP_ACTIVE !== 'true' || session?.securityAuthorization?.confirmed !== true) return false;
	if (session?.securityTierGrants !== undefined && session.securityTierGrants?.active !== true) return false;
	return true;
}

/**
 * Probe the configured ZAP endpoint (its /JSON/core/view/version route).
 * Reachable → { ok: true, version }; anything else → { ok: false, reason }.
 * The ZAP URL comes ONLY from env (operator-configured), so it is not
 * policy-gated like the spidered target is.
 */
export async function zapAvailable(env = process.env, { fetchImpl = fetch } = {}) {
	const url = String(env.QASE_ZAP_URL ?? '').trim();
	if (!url) return { ok: false, reason: 'QASE_ZAP_URL is not configured.' };
	try {
		const endpoint = new URL('/JSON/core/view/version', url);
		if (env.QASE_ZAP_API_KEY) endpoint.searchParams.set('apikey', env.QASE_ZAP_API_KEY);
		const response = await fetchImpl(endpoint.href, { signal: AbortSignal.timeout(timeoutMs(env)) });
		if (!response.ok) return { ok: false, reason: `ZAP endpoint answered HTTP ${response.status}.` };
		const payload = await response.json().catch(() => null);
		return { ok: true, version: payload?.version ? String(payload.version) : 'unknown' };
	} catch (error) {
		return { ok: false, reason: text(error?.message, 200) || 'connection failed' };
	}
}

async function zapCall(env, path, { method = 'GET', params = {}, fetchImpl = fetch, timeout = timeoutMs(env) } = {}) {
	const endpoint = new URL(path, String(env.QASE_ZAP_URL).trim());
	for (const [key, value] of Object.entries(params)) endpoint.searchParams.set(key, String(value));
	if (env.QASE_ZAP_API_KEY) endpoint.searchParams.set('apikey', env.QASE_ZAP_API_KEY);
	const response = await fetchImpl(endpoint.href, {
		method,
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		signal: AbortSignal.timeout(timeout)
	});
	if (!response.ok) throw new Error(`ZAP ${path} answered HTTP ${response.status}.`);
	return response.json().catch(() => ({}));
}

/** Target-origin gate — same browser-safety policy as every other probe. */
function targetAllowedWith(env) {
	const policy = createBrowserPolicy({ getTargetUrl: () => undefined, environment: env ?? process.env });
	return async target => {
		try {
			const decision = await policy.evaluateRequest(String(target));
			return decision?.allowed === true;
		} catch {
			return false;
		}
	};
}

/** Map one ZAP alert to an existing-funnel candidate object. */
function alertToCandidate(alert, { targetUrl }) {
	const risk = String(alert?.risk ?? alert?.riskcode ?? '');
	const pluginId = String(alert?.pluginId ?? alert?.pluginid ?? 'unknown');
	const instance = text(alert?.uri ?? alert?.url ?? targetUrl, 400);
	return candidate({
		detector: `security.zap_${pluginId}`,
		category: 'security',
		severity: RISK_SEVERITY.get(risk) ?? 'info',
		confidence: RISK_CONFIDENCE.get(risk) ?? 0.7,
		title: text(alert?.name ?? alert?.alert ?? 'ZAP finding', 200),
		url: instance,
		actual: text(alert?.description ?? alert?.evidence ?? alert?.name, 300) || 'No description provided by ZAP.',
		expected: text(alert?.reference ? 'ZAP references remediation guidance for this alert class.' : 'The issue class described by ZAP is addressed.', 300),
		evidence: `OWASP ZAP alert (plugin ${pluginId}, risk ${risk}) at ${instance}.`,
		fix: text(alert?.solution, 300) || undefined,
		data: { key: `zap:${pluginId}:${instance.split('?')[0]}`, siteWide: true, source: 'owasp-zap' }
	});
}

/**
 * Run a ZAP scan for this session's target.
 * @returns {{ report: object, candidates: object[] }}
 */
export async function runZapScan({ session, env = process.env, logger, fetchImpl = fetch }) {
	const report = {
		id: 'zap',
		status: 'not-configured',
		mode: 'passive',
		checks: [],
		notes: [],
		version: null
	};
	if (!zapConfigured(env)) {
		report.notes.push('QASE_ZAP_URL is not set — the ZAP capability is honestly unsupported on this deployment (never simulated).');
		return { report, candidates: [] };
	}

	const targetUrl = String(session?.targetUrl ?? '').trim();
	if (!/^https?:\/\//i.test(targetUrl)) {
		report.status = 'refused';
		report.notes.push('Session has no http(s) target URL — nothing to scan.');
		return { report, candidates: [] };
	}

	// The spidered target must pass the same browser-safety policy the QA
	// probes use (fail-closed: policy failure blocks the scan).
	const targetAllowed = await targetAllowedWith(env)(targetUrl);
	if (!targetAllowed) {
		report.status = 'refused';
		report.notes.push('Target URL was blocked by the browser-safety policy — ZAP scan refused (fail-closed).');
		return { report, candidates: [] };
	}

	const availability = await zapAvailable(env, { fetchImpl });
	report.version = availability.version ?? null;
	if (!availability.ok) {
		report.status = 'unreachable';
		report.notes.push(`ZAP endpoint unreachable: ${availability.reason}`);
		return { report, candidates: [candidate({
			detector: 'security.zap_unreachable',
			category: 'security',
			severity: 'low',
			confidence: 0.9,
			title: 'Configured OWASP ZAP endpoint is unreachable',
			actual: `The deployment sets QASE_ZAP_URL, but the endpoint is not responding (${availability.reason}). No ZAP coverage was possible for this run.`,
			expected: 'The configured ZAP daemon answers its API so passive baseline scanning can run.',
			url: targetUrl,
			fix: 'Check the ZAP daemon is running and reachable from the QA container, and that QASE_ZAP_API_KEY matches.',
			data: { key: 'zap:unreachable', siteWide: true }
		})] };
	}

	const active = zapActiveAuthorized(env, session);
	report.mode = active ? 'active' : 'passive';

	try {
		// --- Spider (always: both passive and active modes need the crawl). ---
		report.checks.push({ id: 'availability', status: 'passed', detail: `ZAP version ${report.version}.` });
		const spider = await zapCall(env, '/JSON/spider/action/scan', {
			method: 'POST',
			params: { url: targetUrl, maxDepth: 3, maxChildren: 10, subtreeOnly: 'false' },
			fetchImpl
		});
		const scanId = String(spider?.scan ?? '-1');
		if (scanId === '-1') throw new Error('ZAP did not accept the spider scan.');
		report.checks.push({ id: 'spider', status: 'running', detail: `Spider ${scanId} started for ${targetUrl} (maxDepth 3).` });

		const deadline = Date.now() + timeoutMs(env);
		let progress = null;
		while (Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, SPIDER_POLL_MS));
			const status = await zapCall(env, '/JSON/spider/view/status', { params: { scanId }, fetchImpl }).catch(() => null);
			progress = Number(status?.status ?? -1);
			if (progress < 0 || progress >= 100) break;
		}
		const stopped = await zapCall(env, '/JSON/spider/action/stop', { method: 'POST', params: { scanId }, fetchImpl }).catch(() => null);
		void stopped;
		report.checks.at(-1).status = progress >= 100 ? 'passed' : 'partial';
		report.checks.at(-1).detail = `Spider ${scanId} ${progress >= 100 ? 'completed' : `stopped at ${Number.isFinite(progress) ? progress : '?'}% (deadline)`}.`;

		// --- Active scan (only when both gates passed). ---
		if (active) {
			const ascan = await zapCall(env, '/JSON/ascan/action/scan', {
				method: 'POST',
				params: { url: targetUrl, recurse: 'true', scanPolicyName: 'API-Minimal' },
				fetchImpl
			});
			report.checks.push({ id: 'active-scan', status: 'partial', detail: `Active scan (API-Minimal policy) launched: ${text(ascan?.scan, 50)}. Authorized target, confirmed run.` });
			// We do NOT wait for the active scan to finish — alerts already
			// raised are harvested below; the report notes the scan keeps
			// running in ZAP and later runs pick up the fuller alert set.
			report.notes.push('Active scan continues in the ZAP daemon after this run finishes; later runs harvest its alerts.');
		} else if (env.QASE_ZAP_ACTIVE === 'true' && session?.securityTierGrants !== undefined && session.securityTierGrants?.active !== true) {
			report.checks.push({ id: 'active-scan', status: 'skipped', detail: 'Active mode configured and run confirmed, but the ACTIVE security tier is not granted for this run — passive baseline only.' });
		} else if (env.QASE_ZAP_ACTIVE === 'true') {
			report.checks.push({ id: 'active-scan', status: 'skipped', detail: 'Active mode configured but this run lacks confirmed securityAuthorization — passive baseline only.' });
		} else {
			report.checks.push({ id: 'active-scan', status: 'skipped', detail: 'Passive mode (QASE_ZAP_ACTIVE not set) — spider + alert harvest only.' });
		}

		// --- Harvest alerts. ---
		const alertsPayload = await zapCall(env, '/JSON/alert/view/alerts', {
			params: { baseurl: new URL(targetUrl).origin, start: 0, count: MAX_ALERTS },
			fetchImpl
		});
		const alerts = Array.isArray(alertsPayload?.alerts) ? alertsPayload.alerts : [];
		const candidates = alerts.slice(0, MAX_CANDIDATES).map(alert => alertToCandidate(alert, { targetUrl }));
		report.checks.push({ id: 'alert-harvest', status: 'passed', detail: `${alerts.length} alert(s) harvested, ${candidates.length} imported (cap ${MAX_CANDIDATES}).` });
		report.status = 'completed';
		return { report, candidates };
	} catch (error) {
		report.status = 'failed';
		report.checks.push({ id: 'scan', status: 'failed', detail: text(error?.message, 300) });
		return { report, candidates: [candidate({
			detector: 'security.zap_scan_failed',
			category: 'security',
			severity: 'low',
			confidence: 0.9,
			title: 'OWASP ZAP scan did not complete',
			actual: text(error?.message, 300),
			expected: 'The configured ZAP daemon completes a spider + alert harvest for the authorized target.',
			url: targetUrl,
			data: { key: 'zap:scan-failed', siteWide: true }
		})] };
	}
}
