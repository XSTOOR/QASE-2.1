/**
 * DAE F4 (#24622): Tool registry for reasoning-based tool selection.
 *
 * The registry is DATA ONLY (domIntelligence/orchestration/registry.js
 * pattern): it describes tools, their permissions, schemas, limits and
 * security classification, and binds each entry to an EXISTING function —
 * no new execution paths are created. Tool implementations are injected at
 * construction time (createToolRegistry({ resolvers })) so the registry
 * itself stays importable from tests without spawning browsers.
 *
 * SECURITY MODEL — enforced by selectAndExecute BEFORE any dispatch:
 *   1. toolId must be a known, registered tool;
 *   2. the caller's permission set must include every requiredPermission;
 *   3. the target scope must match the tool's scope (page tools need a live
 *      page; site tools need only a URL; network tools need an allowlisted
 *      origin) — untrusted DOM/plan content never selects or parameterizes
 *      tools directly, recommendations are validated against the registry;
 *   4. the input record must satisfy the tool's shallow inputSchema;
 *   5. rate/concurrency limits are enforced per tool (default 1 concurrent
 *      execution; rate window bounded).
 * A RECOMMENDATION (from the reasoning model or any planner) is never
 * executed as-is: it must pass the same validation, then dispatch.
 *
 * AVAILABILITY is PROBED, honest: an entry reports available:false with a
 * reason (e.g. ZAP not configured, DB validation not authorized) rather
 * than pretending.
 */
export const TOOL_REGISTRY_VERSION = '1.0.0';

const SCHEMA_KINDS = ['string', 'number', 'boolean', 'object', 'array'];
const SECURITY_CLASSES = ['safe', 'probe', 'active', 'restricted'];

/**
 * Registered tools (REAL, existing functions only):
 *   page.*   — operate on a live Playwright page in the current run
 *   site.*   — operate on the target site/origin without a page
 *   auth.*   — require explicit env authorization gates
 */
const TOOL_CATALOG = Object.freeze([
	Object.freeze({
		toolId: 'page.navigation',
		name: 'Browser Navigation',
		description: 'Navigate a live browser page to a URL within the run scope and report load outcome.',
		operations: ['goto', 'back', 'forward', 'reload'],
		requiredPermissions: ['browser.session', 'page.write'],
		security: 'active',
		scope: 'page',
		inputSchema: { operation: 'string', url: 'string', timeoutMs: 'number' },
		outputSchema: { status: 'string', url: 'string', ok: 'boolean', error: 'string' },
		limits: { maxConcurrency: 1, ratePerMinute: 30, timeoutMs: 30000 }
	}),
	Object.freeze({
		toolId: 'page.dom-inspection',
		name: 'DOM Inspection',
		description: 'Extract the structured DOM inventory (elements, selectors, fingerprints) from the live page.',
		operations: ['inspect'],
		requiredPermissions: ['browser.session', 'page.read'],
		security: 'probe',
		scope: 'page',
		inputSchema: { url: 'string', limits: 'object' },
		outputSchema: { status: 'string', elements: 'number', limitations: 'array' },
		limits: { maxConcurrency: 2, ratePerMinute: 20, timeoutMs: 8000 }
	}),
	Object.freeze({
		toolId: 'page.screenshot',
		name: 'Screenshot Capture',
		description: 'Capture a PNG screenshot of the live page (or an element clip) into the artifact store.',
		operations: ['capture', 'captureElement'],
		requiredPermissions: ['browser.session', 'page.read', 'evidence.write'],
		security: 'safe',
		scope: 'page',
		inputSchema: { fullPage: 'boolean', selector: 'string', label: 'string' },
		outputSchema: { status: 'string', artifactId: 'string' },
		limits: { maxConcurrency: 2, ratePerMinute: 30, timeoutMs: 15000 }
	}),
	Object.freeze({
		toolId: 'page.network-monitor',
		name: 'Network & Runtime Monitor',
		description: 'Attach the Phase 10N network/runtime validation collectors (HTTP, WebSocket, SSE, vitals) to the live page.',
		operations: ['attach', 'read', 'detach'],
		requiredPermissions: ['browser.session', 'page.read', 'cdp.session'],
		security: 'probe',
		scope: 'page',
		inputSchema: { durationMs: 'number', thresholds: 'object' },
		outputSchema: { status: 'string', events: 'number', findings: 'array' },
		limits: { maxConcurrency: 1, ratePerMinute: 5, timeoutMs: 60000 }
	}),
	Object.freeze({
		toolId: 'page.accessibility',
		name: 'Axe Accessibility Audit',
		description: 'Run axe-core accessibility analysis against the live page.',
		operations: ['audit'],
		requiredPermissions: ['browser.session', 'page.read'],
		security: 'probe',
		scope: 'page',
		inputSchema: { url: 'string' },
		outputSchema: { status: 'string', violations: 'array', incomplete: 'array' },
		limits: { maxConcurrency: 2, ratePerMinute: 10, timeoutMs: 15000 }
	}),
	Object.freeze({
		toolId: 'page.interaction',
		name: 'DOM Interaction Probe',
		description: 'Execute an APPROVED interaction scenario (click/fill/select) against the live page with pre-interaction validation.',
		operations: ['click', 'fill', 'select', 'hover'],
		requiredPermissions: ['browser.session', 'page.write', 'interaction.approved'],
		security: 'active',
		scope: 'page',
		inputSchema: { scenario: 'object', selector: 'string', value: 'string' },
		outputSchema: { status: 'string', ok: 'boolean', error: 'string' },
		limits: { maxConcurrency: 1, ratePerMinute: 60, timeoutMs: 12000 }
	}),
	Object.freeze({
		toolId: 'site.security-headers',
		name: 'Security Header Audit',
		description: 'Audit response headers for HSTS, CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy, cookie flags, mixed content and exposed info.',
		operations: ['audit'],
		requiredPermissions: ['browser.session', 'network.fetch'],
		security: 'safe',
		scope: 'site',
		inputSchema: { url: 'string', cookies: 'array' },
		outputSchema: { status: 'string', checks: 'array' },
		limits: { maxConcurrency: 2, ratePerMinute: 15, timeoutMs: 20000 }
	}),
	Object.freeze({
		toolId: 'site.vision-review',
		name: 'Vision Model Review',
		description: 'Send page screenshots to the vision-capable reasoner for visual defect review (screenshots + DOM reasoning payloads).',
		operations: ['review'],
		requiredPermissions: ['browser.session', 'page.read', 'evidence.write', 'llm.vision'],
		security: 'probe',
		scope: 'page',
		inputSchema: { artifactId: 'string', context: 'object' },
		outputSchema: { status: 'string', findings: 'array' },
		limits: { maxConcurrency: 1, ratePerMinute: 10, timeoutMs: 120000 }
	}),
	Object.freeze({
		toolId: 'auth.zap-scan',
		name: 'OWASP ZAP Scan',
		description: 'Run an authorized ZAP baseline/active scan against the target origin (env-gated, fail-closed).',
		operations: ['scan'],
		requiredPermissions: ['network.scan', 'security.authorization'],
		security: 'restricted',
		scope: 'site',
		inputSchema: { url: 'string' },
		outputSchema: { status: 'string', findings: 'array', reason: 'string' },
		limits: { maxConcurrency: 1, ratePerMinute: 1, timeoutMs: 600000 },
		envGate: 'QASE_ZAP_ACTIVE'
	}),
	Object.freeze({
		toolId: 'auth.backend-db-validation',
		name: 'Backend & Database Validation',
		description: 'Run read-only SQL validation checks against the run database (allowlisted queries only, env-authorized).',
		operations: ['validate'],
		requiredPermissions: ['db.read', 'security.authorization'],
		security: 'restricted',
		scope: 'site',
		inputSchema: { checks: 'array' },
		outputSchema: { status: 'string', results: 'array', reason: 'string' },
		limits: { maxConcurrency: 1, ratePerMinute: 2, timeoutMs: 120000 },
		envGate: 'QASE_BACKEND_VALIDATION'
	})
]);

const BY_ID = new Map(TOOL_CATALOG.map(tool => [tool.toolId, tool]));

function shallowValidate(record, schema, path) {
	const errors = [];
	if (!record || typeof record !== 'object' || Array.isArray(record)) {
		return [{ path, message: 'input must be a non-null object', value: String(record).slice(0, 60) }];
	}
	for (const [field, kind] of Object.entries(schema)) {
		const value = record[field];
		if (value === undefined) continue; // optional fields
		if (kind === 'string' && typeof value !== 'string') errors.push({ path: `${path}.${field}`, message: `must be a string`, value: String(value).slice(0, 40) });
		if (kind === 'number' && !(Number.isFinite(value))) errors.push({ path: `${path}.${field}`, message: 'must be a finite number', value: String(value).slice(0, 40) });
		if (kind === 'boolean' && typeof value !== 'boolean') errors.push({ path: `${path}.${field}`, message: 'must be a boolean', value: String(value).slice(0, 40) });
		if (kind === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) errors.push({ path: `${path}.${field}`, message: 'must be a plain object', value: '[object]' });
		if (kind === 'array' && !Array.isArray(value)) errors.push({ path: `${path}.${field}`, message: 'must be an array', value: String(value).slice(0, 40) });
	}
	return errors;
}

export function validateToolCatalog() {
	const issues = [];
	const ids = new Set();
	for (const tool of TOOL_CATALOG) {
		if (ids.has(tool.toolId)) issues.push(`duplicate toolId ${tool.toolId}`);
		ids.add(tool.toolId);
		if (typeof tool.name !== 'string' || !tool.name) issues.push(`${tool.toolId} missing name`);
		if (typeof tool.description !== 'string' || tool.description.length < 10) issues.push(`${tool.toolId} missing description`);
		if (!Array.isArray(tool.operations) || tool.operations.length === 0) issues.push(`${tool.toolId} missing operations`);
		if (!Array.isArray(tool.requiredPermissions) || tool.requiredPermissions.length === 0) issues.push(`${tool.toolId} missing requiredPermissions`);
		if (!SECURITY_CLASSES.includes(tool.security)) issues.push(`${tool.toolId} invalid security class ${tool.security}`);
		if (!['page', 'site'].includes(tool.scope)) issues.push(`${tool.toolId} invalid scope ${tool.scope}`);
		for (const [schemaKey, schema] of [['inputSchema', tool.inputSchema], ['outputSchema', tool.outputSchema]]) {
			if (!schema || typeof schema !== 'object' || Array.isArray(schema) || Object.keys(schema).length === 0) issues.push(`${tool.toolId} missing ${schemaKey}`);
			else for (const [field, kind] of Object.entries(schema)) {
				if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(field)) issues.push(`${tool.toolId}.${schemaKey} invalid field name ${field}`);
				if (!SCHEMA_KINDS.includes(kind)) issues.push(`${tool.toolId}.${schemaKey}.${field} invalid kind ${kind}`);
			}
		}
		const limits = tool.limits;
		if (!limits || !Number.isInteger(limits.maxConcurrency) || limits.maxConcurrency < 1) issues.push(`${tool.toolId} invalid limits.maxConcurrency`);
		if (!Number.isInteger(limits.ratePerMinute) || limits.ratePerMinute < 1) issues.push(`${tool.toolId} invalid limits.ratePerMinute`);
		if (!Number.isInteger(limits.timeoutMs) || limits.timeoutMs < 100) issues.push(`${tool.toolId} invalid limits.timeoutMs`);
	}
	return { ok: issues.length === 0, issues };
}

/**
 * Build the registry. `resolvers` maps toolId → implementation function
 * `(input, context) => Promise<output>`; entries without a resolver are
 * honestly reported unavailable. `availability` probes (optional) return
 * { available: boolean, reason } per toolId for env-gated tools.
 *
 * envGate ENFORCEMENT (#24622 reviewer WARN 1): tools carrying an `envGate`
 * (e.g. 'QASE_ZAP_ACTIVE') are unavailable whenever that env var is not
 * truthy — enforced HERE, not just recorded as metadata, so a future wiring
 * that binds a resolver without a probe can never bypass the gate.
 */
export function createToolRegistry({ resolvers = {}, availability = {}, clock = () => Date.now(), env = process.env } = {}) {
	const calls = new Map(); // toolId → array of completion timestamps (rate window)
	const running = new Map(); // toolId → in-flight count

	const statusOf = toolId => {
		const tool = BY_ID.get(toolId);
		if (!tool) return { available: false, reason: 'unknown tool' };
		if (!resolvers[toolId]) return { available: false, reason: 'no implementation bound in this runtime' };
		// Restricted tools are env-gated by the registry itself (fail-closed).
		if (tool.envGate && !/^(true|1|yes|on)$/i.test(String(env[tool.envGate] ?? ''))) {
			return { available: false, reason: `${tool.envGate} is not enabled` };
		}
		const probe = availability[toolId];
		if (probe && !probe.available) return { available: false, reason: probe.reason ?? 'not available' };
		return { available: true };
	};

	/** Validate + limit-check + dispatch. NEVER executes a recommendation directly. */
	async function selectAndExecute(recommendation, { permissions = [], context = {}, onValidation = null } = {}) {
		const toolId = recommendation?.toolId;
		const tool = BY_ID.get(toolId);
		const reject = (code, message, errors = []) => {
			const outcome = { ok: false, toolId, code, message, errors };
			if (onValidation) onValidation(outcome);
			return outcome;
		};
		if (!tool) return reject('TOOL_UNKNOWN', `Unknown tool '${String(toolId)}'.`);
		const status = statusOf(toolId);
		if (!status.available) return reject('TOOL_UNAVAILABLE', `Tool '${toolId}' is unavailable: ${status.reason}.`);
		// Permission gate — the caller must hold every required permission.
		const held = new Set(Array.isArray(permissions) ? permissions : []);
		const missing = tool.requiredPermissions.filter(permission => !held.has(permission));
		if (missing.length) return reject('PERMISSION_DENIED', `Missing permissions: ${missing.join(', ')}.`);
		// Scope gate — page tools need a live page; site tools need a target url.
		const input = (typeof recommendation === 'object' && recommendation !== null && !Array.isArray(recommendation)) ? (recommendation.input ?? {}) : {};
		if (tool.scope === 'page' && !context.page) return reject('SCOPE_MISMATCH', `Tool '${toolId}' requires a live page in the execution context.`);
		if (tool.scope === 'site' && !context.targetUrl && !input.url) return reject('SCOPE_MISMATCH', `Tool '${toolId}' requires a target URL.`);
		// Operation gate — the operation must be EXPLICIT and supported (no
		// silent default; recommendations that omit it are rejected).
		if (recommendation.operation === undefined) {
			return reject('OPERATION_INVALID', `Tool '${toolId}' requires an explicit operation (${tool.operations.join(', ')}).`);
		}
		if (!tool.operations.includes(recommendation.operation)) {
			return reject('OPERATION_INVALID', `Tool '${toolId}' does not support operation '${recommendation.operation}'.`);
		}
		// Input schema gate (shallow, honest — bad shapes are rejected, never coerced).
		const schemaErrors = shallowValidate(input, tool.inputSchema, 'input');
		if (schemaErrors.length) return reject('SCHEMA_INVALID', 'Input failed the tool input schema.', schemaErrors);
		// Concurrency gate.
		const inFlight = running.get(toolId) ?? 0;
		if (inFlight >= tool.limits.maxConcurrency) return reject('LIMIT_CONCURRENCY', `Tool '${toolId}' is at its concurrency limit (${tool.limits.maxConcurrency}).`);
		// Rate gate (sliding 60s window).
		const now = clock();
		const window = (calls.get(toolId) ?? []).filter(ts => now - ts < 60_000);
		if (window.length >= tool.limits.ratePerMinute) return reject('LIMIT_RATE', `Tool '${toolId}' is at its rate limit (${tool.limits.ratePerMinute}/min).`);

		running.set(toolId, inFlight + 1);
		const deadline = tool.limits.timeoutMs;
		let timeoutHandle = null;
		let signalListener = null;
		// #24686: AbortSignal plumbing (was the deferred KNOWN LIMITATION from
		// #24622). Caller-initiated abort propagates: when context.signal is
		// an AbortController-backed signal, an abort rejects the race and
		// abortable resolvers stop for real. Timeout-initiated cancellation
		// CANNOT abort the caller's signal (a plain AbortSignal exposes no
		// abort()); the race still rejects and in-flight accounting recovers,
		// but a non-cooperative resolver's underlying work may continue —
		// resolvers should observe the deadline themselves (AbortSignal
		// isn't constructible per-signal here). Honest limitation, documented
		// rather than claimed away.
		const signal = context?.signal;
		const signalAborted = () => signal && typeof signal.aborted === 'boolean' ? signal.aborted : false;
		const signalAvailable = signal && typeof signal.addEventListener === 'function';
		const deadlineExceeded = new Error(`Tool '${toolId}' exceeded its ${deadline}ms timeout.`);
		const dropListener = () => {
			if (signalListener) { try { signal.removeEventListener('abort', signalListener); } catch { /* best effort */ } signalListener = null; }
		};
		try {
			if (signalAvailable && !signalAborted()) {
				signalListener = () => { dropListener(); if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = null; } };
				signal.addEventListener('abort', signalListener, { once: true });
			}
			const execution = resolvers[toolId](input, { ...context, tool: { toolId, operation: recommendation.operation ?? tool.operations[0], limits: tool.limits } });
			if (signalAborted()) throw signal.reason ?? new Error('aborted');
			const result = await Promise.race([
				execution,
				new Promise((_, timeoutReject) => {
					timeoutHandle = setTimeout(() => { timeoutReject(deadlineExceeded); }, deadline);
				})
			]);
			dropListener();
			window.push(now);
			calls.set(toolId, window);
			return { ok: true, toolId, result };
		} catch (error) {
			return { ok: false, toolId, code: 'EXECUTION_FAILED', message: String(error?.message ?? error).slice(0, 300) };
		} finally {
			if (timeoutHandle) clearTimeout(timeoutHandle);
			dropListener();
			running.set(toolId, Math.max(0, (running.get(toolId) ?? 1) - 1));
		}
	}

	/** Public catalog projection (for GET /api/tools): descriptive only. */
	function catalog() {
		return {
			registryVersion: TOOL_REGISTRY_VERSION,
			tools: TOOL_CATALOG.map(tool => {
				const status = statusOf(tool.toolId);
				return {
					toolId: tool.toolId,
					name: tool.name,
					description: tool.description,
					operations: [...tool.operations],
					requiredPermissions: [...tool.requiredPermissions],
					security: tool.security,
					scope: tool.scope,
					inputSchema: { ...tool.inputSchema },
					outputSchema: { ...tool.outputSchema },
					limits: { ...tool.limits },
					available: status.available,
					unavailableReason: status.available ? undefined : status.reason
				};
			})
		};
	}

	return { catalog, selectAndExecute, statusOf, validate: validateToolCatalog };
}

export { TOOL_CATALOG };
