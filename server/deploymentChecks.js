const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function positiveInteger(value, fallback, maximum, label) {
	const result = value === undefined || value === '' ? fallback : Number(value);
	if (!Number.isInteger(result) || result < 1 || result > maximum) {
		throw new TypeError(`${label} must be an integer from 1 to ${maximum}.`);
	}
	return result;
}

function httpUrl(value, label, allowedPaths) {
	let parsed;
	try { parsed = new URL(String(value ?? '').trim()); } catch { throw new TypeError(`${label} must be a valid HTTP(S) URL.`); }
	if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new TypeError(`${label} must be an HTTP(S) URL without credentials, query, or fragment.`);
	}
	if (allowedPaths && !allowedPaths.has(parsed.pathname)) throw new TypeError(`${label} has an unsupported path.`);
	return parsed;
}

export function createSmokeConfig(environment = process.env) {
	const input = String(environment.QASE_SMOKE_TARGETS ?? '').trim();
	if (!input) throw new TypeError('QASE_SMOKE_TARGETS is required.');
	const targets = input.split(',').map(entry => {
		const separator = entry.indexOf('=');
		if (separator < 1) throw new TypeError('Each smoke target must use name=https://host/readyz.');
		const name = entry.slice(0, separator).trim();
		if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new TypeError('Smoke target name is invalid.');
		return Object.freeze({
			name,
			url: httpUrl(entry.slice(separator + 1), `smoke target ${name}`, new Set(['/healthz', '/readyz'])).href
		});
	});
	if (targets.length > 20 || new Set(targets.map(target => target.name)).size !== targets.length) {
		throw new TypeError('Smoke targets must contain at most 20 unique names.');
	}
	return Object.freeze({ targets: Object.freeze(targets), timeoutMs: positiveInteger(environment.QASE_CHECK_TIMEOUT_MS, 5_000, 30_000, 'QASE_CHECK_TIMEOUT_MS') });
}

export async function runSmokeChecks(options = {}) {
	const config = options.config ?? createSmokeConfig(options.environment);
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	return Promise.all(config.targets.map(async target => {
		const started = performance.now();
		try {
			const response = await fetchImpl(target.url, { redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs) });
			await response.body?.cancel();
			return Object.freeze({ name: target.name, ok: response.ok, status: response.status, durationMs: performance.now() - started });
		} catch (error) {
			return Object.freeze({ name: target.name, ok: false, status: 0, durationMs: performance.now() - started, error: error.name ?? 'Error' });
		}
	}));
}

export function createPlacementLoadConfig(environment = process.env) {
	const control = httpUrl(environment.QASE_LOAD_CONTROL_URL, 'QASE_LOAD_CONTROL_URL');
	if (control.pathname !== '/') throw new TypeError('QASE_LOAD_CONTROL_URL must be an origin without a path.');
	const organizationId = String(environment.QASE_LOAD_ORGANIZATION_ID ?? '').toLowerCase();
	const projectId = String(environment.QASE_LOAD_PROJECT_ID ?? '').toLowerCase();
	if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(projectId) || organizationId === projectId) {
		throw new TypeError('Load organization/project IDs must be distinct canonical UUIDs.');
	}
	const token = String(environment.QASE_CONTROL_API_READ_TOKEN ?? '').trim();
	if (Buffer.byteLength(token, 'utf8') < 32) throw new TypeError('QASE_CONTROL_API_READ_TOKEN must contain at least 32 bytes.');
	return Object.freeze({
		url: `${control.origin}/internal/v1/placements/${organizationId}/${projectId}`,
		token,
		requests: positiveInteger(environment.QASE_LOAD_REQUESTS, 1_000, 10_000, 'QASE_LOAD_REQUESTS'),
		concurrency: positiveInteger(environment.QASE_LOAD_CONCURRENCY, 20, 200, 'QASE_LOAD_CONCURRENCY'),
		timeoutMs: positiveInteger(environment.QASE_CHECK_TIMEOUT_MS, 5_000, 30_000, 'QASE_CHECK_TIMEOUT_MS')
	});
}

function percentile(sorted, fraction) {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

export function createReleaseGateConfig(environment = process.env) {
	const releaseId = String(environment.QASE_RELEASE_ID ?? '').trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.test(releaseId) || releaseId.includes('://')) {
		throw new TypeError('QASE_RELEASE_ID must be a safe image digest or release identifier.');
	}
	return Object.freeze({
		releaseId,
		smoke: createSmokeConfig(environment),
		attempts: positiveInteger(environment.QASE_RELEASE_ATTEMPTS, 3, 10, 'QASE_RELEASE_ATTEMPTS'),
		intervalMs: positiveInteger(environment.QASE_RELEASE_INTERVAL_MS, 1_000, 30_000, 'QASE_RELEASE_INTERVAL_MS'),
		maximumP95Ms: positiveInteger(environment.QASE_RELEASE_MAX_READY_P95_MS, 2_000, 30_000, 'QASE_RELEASE_MAX_READY_P95_MS')
	});
}

export async function runReleaseGate(options = {}) {
	const config = options.config ?? createReleaseGateConfig(options.environment);
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const delay = options.delay ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
	const observations = new Map(config.smoke.targets.map(target => [target.name, []]));
	for (let attempt = 0; attempt < config.attempts; attempt++) {
		const results = await runSmokeChecks({ config: config.smoke, fetchImpl });
		for (const result of results) observations.get(result.name).push(result);
		if (attempt + 1 < config.attempts) await delay(config.intervalMs);
	}
	const targets = [...observations].map(([name, results]) => {
		const durations = results.map(result => result.durationMs).sort((left, right) => left - right);
		const p95Ms = percentile(durations, 0.95);
		const passed = results.every(result => result.ok) && p95Ms <= config.maximumP95Ms;
		return Object.freeze({ name, attempts: results.length, passed, p95Ms, statuses: results.map(result => result.status) });
	});
	const edgeCheck = await runEdgeAvailabilityCheck({
		environment: options.environment,
		registryEntry: options.registryEntry
	});
	// Gate passes only when smoke targets pass AND (if Edge is REQUIRED) the
	// Edge binary is present. A warn-status Edge check (not required, absent)
	// is a recorded limitation — it never blocks the release.
	const passed = targets.every(target => target.passed) && edgeCheck.gateStatus !== 'fail';
	return Object.freeze({
		releaseId: config.releaseId,
		passed,
		maximumP95Ms: config.maximumP95Ms,
		targets: Object.freeze(targets),
		edge: edgeCheck
	});
}

/**
 * P14-3 (#25130): Edge-availability deployment check.
 *
 * QASE_EDGE_REQUIRED === 'true'  → the release gate FAILS if no real Edge
 *   binary resolves (the deployment promised Edge; honest failure, never a
 *   Chromium substitute).
 * anything else (default)       → the check records availability but never
 *   fails the gate: Edge absence is a recorded limitation, not a release
 *   blocker. The probe is version-only (registry --version) — it never
 *   launches a browser.
 */
export async function runEdgeAvailabilityCheck(options = {}) {
	const environment = options.environment ?? process.env;
	const registryEntry = options.registryEntry ?? (async () => {
		const { localBrowserEntry } = await import('./localBrowserRegistry.js');
		return localBrowserEntry('edge');
	});
	const required = environment.QASE_EDGE_REQUIRED === 'true';
	let probe;
	try {
		probe = await registryEntry('edge');
	} catch (error) {
		probe = { status: 'probe-error', reason: String(error?.message ?? error).split('\n')[0] };
	}
	const available = probe?.status === 'present';
	return Object.freeze({
		checkedAt: new Date().toISOString(),
		required,
		available,
		executablePath: probe?.executablePath ?? null,
		version: probe?.version ?? null,
		reason: available
			? 'real Edge binary resolved from the local browser registry (version-only probe, no launch)'
			: `Edge not available: ${probe?.reason ?? 'registry status ' + probe?.status} (honest edge_not_available posture — never a Chromium substitute)`,
		// Only a REQUIRED deployment fails the gate on absence.
		gateStatus: available ? 'pass' : (required ? 'fail' : 'warn')
	});
}

export async function runPlacementLoad(options = {}) {
	const config = options.config ?? createPlacementLoadConfig(options.environment);
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const durations = [];
	const statuses = new Map();
	let next = 0;
	async function worker() {
		while (next < config.requests) {
			next += 1;
			const started = performance.now();
			let status = 0;
			try {
				const response = await fetchImpl(config.url, {
					headers: { authorization: `Bearer ${config.token}` },
					redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs)
				});
				status = response.status;
				await response.body?.cancel();
			} catch { status = 0; }
			durations.push(performance.now() - started);
			statuses.set(status, (statuses.get(status) ?? 0) + 1);
		}
	}
	const started = performance.now();
	await Promise.all(Array.from({ length: Math.min(config.concurrency, config.requests) }, worker));
	durations.sort((left, right) => left - right);
	const elapsedMs = performance.now() - started;
	return Object.freeze({
		requests: config.requests,
		elapsedMs,
		requestsPerSecond: elapsedMs > 0 ? (config.requests * 1_000) / elapsedMs : 0,
		p50Ms: percentile(durations, 0.50),
		p95Ms: percentile(durations, 0.95),
		p99Ms: percentile(durations, 0.99),
		statuses: Object.fromEntries([...statuses.entries()].sort(([left], [right]) => left - right))
	});
}
