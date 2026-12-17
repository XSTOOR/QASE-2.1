/**
 * Edge DOM Intelligence Engine — browser adapter
 * (PROMPT 00, ticket #24333; mirrors server/safari/adapter.js).
 *
 * Factory with injectable dependencies; structured results; never throws
 * into callers. Default-off (QASE_EDGE_ENABLED !== 'true' → zero behavior
 * change), mirroring the Safari initialization contract.
 *
 * Lifecycle: initialize() → launchResolver.resolveAndLaunch() →
 * 'ready_for_next_phase' or an honest failure/blocked status. Single live
 * browser instance per adapter scope (duplicate initialize returns the
 * existing session). Sessions/pages are bounded by maxConcurrent; cleanup
 * honors QASE_BROWSER_SHUTDOWN_TIMEOUT_MS (reused from qa/connectionConfig).
 */
import { edgeResult, edgeErrorToResult, EdgeError } from './errors.js';
import { EDGE_CONNECTION_CONFIG_VERSION, resolveEdgeConnectionConfig } from './connectionConfig.js';

export const EDGE_ADAPTER_VERSION = '1.0.0';

/**
 * @param {object} options
 * @param {object} [options.env] process-style env (default process.env).
 * @param {object} [options.logger] structured logger.
 * @param {object} [options.launchResolver] createEdgeLaunchResolver() result (default: real, wired to Playwright + registry).
 * @param {() => Promise<object>} [options.shutdownTimeoutResolver] resolves { shutdownTimeoutMs } (default: qa/connectionConfig).
 */
export function createEdgeAdapter(options = {}) {
	const env = options.env ?? process.env;
	const log = options.logger ?? { event: () => {}, error: () => {} };
	const launchResolver = options.launchResolver ?? null;
	const resolveShutdownTimeout = options.shutdownTimeoutResolver ?? null;

	const config = resolveEdgeConnectionConfig(env);
	let currentStatus = 'initialized';
	let connection = null; // { browser, strategy, version, executablePath, startedAt }
	let activeSessions = 0;

	function snapshot() {
		return {
			enabled: config.enabled,
			status: currentStatus,
			strategy: connection?.strategy ?? null,
			version: connection?.version ?? null,
			executablePath: connection?.executablePath ?? null,
			activeSessions,
			maxConcurrent: config.maxConcurrent,
			headless: config.headless,
			configVersion: EDGE_CONNECTION_CONFIG_VERSION,
		};
	}

	/** Launch actual Microsoft Edge. Reuses a live connection when present. */
	async function initialize() {
		if (connection?.browser) {
			// Single live instance per adapter scope — duplicate initialization
			// returns the existing session (no second browser).
			return edgeResult(currentStatus === 'ready_for_next_phase' ? 'ready_for_next_phase' : 'initialized', {
				data: { reused: true, ...snapshot() },
			});
		}
		if (!config.enabled) {
			currentStatus = 'environment_not_available';
			return edgeResult('environment_not_available', {
				reason: 'Edge layer disabled: QASE_EDGE_ENABLED is not "true" (default-off).',
				data: { nextAction: 'Set QASE_EDGE_ENABLED=true to enable the Edge DOM Intelligence Engine.' },
			});
		}
		if (!launchResolver) {
			currentStatus = 'initialization_failed';
			return edgeResult('initialization_failed', { reason: 'launch resolver not injected into the Edge adapter.' });
		}
		currentStatus = 'in_progress';
		let result;
		try {
			result = await launchResolver.resolveAndLaunch();
		} catch (error) {
			currentStatus = 'initialization_failed';
			return edgeErrorToResult(error);
		}
		if (!result?.ok) {
			currentStatus = result?.status ?? 'initialization_failed';
			return result ?? edgeResult('initialization_failed', { reason: 'launch resolver returned no result' });
		}
		connection = {
			browser: result.data.browser,
			strategy: result.data.strategy,
			channel: result.data.channel ?? null,
			version: result.data.version ?? null,
			registryVersion: result.data.registryVersion ?? null,
			executablePath: result.data.executablePath ?? null,
			startedAt: Date.now(),
		};
		currentStatus = 'ready_for_next_phase';
		log.event?.('edge_adapter_initialized', { strategy: connection.strategy, version: connection.version });
		return edgeResult('ready_for_next_phase', { data: { reused: false, ...snapshot() } });
	}

	/** New context/page bound to the live browser (bounded by maxConcurrent). */
	async function createSession({ sessionKey = 'edge-default' } = {}) {
		if (!connection?.browser) {
			return edgeResult('initialization_failed', {
				reason: `no Edge browser connection for session '${sessionKey}' — initialize() first`,
			});
		}
		if (activeSessions >= config.maxConcurrent) {
			return edgeResult('session_limit_reached', {
				reason: `Edge concurrent-session limit reached (${activeSessions}/${config.maxConcurrent} via QASE_EDGE_MAX_CONCURRENT).`,
				data: { sessionKey },
			});
		}
		try {
			const context = await connection.browser.newContext();
			const page = await context.newPage();
			activeSessions += 1;
			return edgeResult('initialized', {
				data: { sessionKey, context, page, provenance: 'real-microsoft-edge-playwright' },
			});
		} catch (error) {
			return edgeErrorToResult(error, { defaultStatus: 'initialization_failed' });
		}
	}

	async function releaseSession({ context } = {}) {
		if (!context) return { ok: true, noop: true };
		try {
			await context.close();
			activeSessions = Math.max(0, activeSessions - 1);
			return { ok: true };
		} catch (error) {
			return { ok: false, reason: String(error?.message ?? error).slice(0, 200) };
		}
	}

	/** Controlled shutdown with a bounded grace period (cleanup failures reported honestly). */
	async function cleanup() {
		if (!connection?.browser) {
			return { ok: true, noop: true };
		}
		const timeoutMs = (await resolveShutdownTimeout?.())?.shutdownTimeoutMs ?? 10000;
		const browser = connection.browser;
		connection = null;
		activeSessions = 0;
		currentStatus = 'initialized';
		try {
			await Promise.race([
				browser.close(),
				new Promise((_, reject) => setTimeout(() => reject(new Error(`Edge shutdown timed out after ${timeoutMs}ms`)), timeoutMs)),
			]);
			return { ok: true };
		} catch (error) {
			currentStatus = 'cleanup_failed';
			const reason = String(error?.message ?? error).slice(0, 200);
			log.error?.('edge_adapter_cleanup_failed', { reason });
			return { ok: false, status: 'cleanup_failed', reason };
		}
	}

	/** Read-only introspection. */
	function connectionInfo() {
		return snapshot();
	}

	// --- Phase 02 seams for the Edge session manager (#24434) ---
	/** The single live browser (null when not initialized). */
	function _browser() { return connection?.browser ?? null; }
	/** Validated session-level timeout defaults (Phase 02 config keys). */
	function _sessionDefaults() {
		return { navigationTimeoutMs: config.navigationTimeoutMs, actionTimeoutMs: config.actionTimeoutMs };
	}

	return {
		version: EDGE_ADAPTER_VERSION,
		initialize,
		createSession,
		releaseSession,
		cleanup,
		connectionInfo,
		_browser,
		_sessionDefaults,
		connectionConfig: () => ({
			...config,
			// Never echo a secret-bearing env through introspection (no secrets exist in this catalogue, kept for convention).
		}),
	};
}

export { EdgeError };
