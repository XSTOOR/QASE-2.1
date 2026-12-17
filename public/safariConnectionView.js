/**
 * Safari Connection Card (Phase 02 · ticket #23529; Prompt 02 §12).
 *
 * A dedicated, self-contained status card — real /api/safari data only:
 * feature flag, endpoint/driver availability, platform honesty, live
 * session identity, health state, Connect / Disconnect actions.
 *
 * HONESTY CONTRACT (mirrors the API layer's):
 * - Only real data returned by the API is rendered. On this Linux host the
 *   card honestly shows "Host unavailable" — never a fake Connected state.
 * - Connect/Disconnect surface the server's real status + reason verbatim;
 *   a connect that returns environment_not_available is shown as such.
 * - Connection badges map the exact Prompt 02 vocabulary: Not Configured /
 *   Host Unavailable / Safari Unavailable / Driver Unavailable / Connecting /
 *   Connected / Connection Failed / Disconnected.
 * - Every rendered string goes through textContent; no HTML injection.
 * - Mutating buttons render for every role; the server's 403 stays the
 *   enforcement point (defense in depth).
 */

const STATUS_TONES = Object.freeze({
	'Not Configured': 'gap',
	'Host Unavailable': 'gap',
	'Safari Unavailable': 'gap',
	'Driver Unavailable': 'gap',
	'Connecting': 'active',
	'Connected': 'pass',
	'Connection Failed': 'fail',
	'Disconnected': 'neutral'
});

const HEALTH_LABELS = Object.freeze({
	initializing: 'Initializing',
	connecting: 'Connecting',
	connected: 'Connected',
	healthy: 'Healthy',
	degraded: 'Degraded',
	disconnected: 'Disconnected',
	failed: 'Failed',
	terminating: 'Terminating',
	terminated: 'Terminated'
});

/** Derive the badge vocabulary from the honest API status payload. */
export function safariBadgeFor({ status, endpointConfigured, nativeExecutionPossible, health } = {}) {
	if (status === 'ready_for_next_phase') return 'Connected';
	if (status === 'connection_failed') return 'Connection Failed';
	if (status === 'environment_not_available') return nativeExecutionPossible ? 'Safari Unavailable' : 'Host Unavailable';
	if (status === 'browser_not_installed' || status === 'webdriver_not_available') return endpointConfigured ? 'Driver Unavailable' : 'Not Configured';
	if (status === 'connecting' || health?.status === 'connecting') return 'Connecting';
	if (status === 'initialized' && health?.status === 'connected') return 'Connected';
	if (health?.status === 'disconnected' || health?.status === 'terminated') return 'Disconnected';
	if (status === 'initialized') return 'Not Configured';
	return 'Disconnected';
}

export function createSafariConnectionView({
	documentRef = globalThis.document,
	elements,
	api,
	toast,
	fail,
	role
}) {
	const doc = documentRef;
	let busy = false;

	function chip(label, tone) {
		const node = doc.createElement('span');
		node.className = `status-chip chip-tone-${tone}`;
		node.textContent = label;
		return node;
	}

	function renderBadge(badge) {
		if (!elements.badge) return;
		elements.badge.textContent = badge;
		elements.badge.dataset.tone = STATUS_TONES[badge] ?? 'neutral';
	}

	function renderSessions(sessions) {
		if (!elements.sessions) return;
		elements.sessions.replaceChildren();
		if (!sessions?.length) {
			const empty = doc.createElement('p');
			empty.className = 'sc-empty subtle';
			empty.textContent = 'No live Safari sessions.';
			elements.sessions.append(empty);
			return;
		}
		for (const session of sessions) {
			const row = doc.createElement('p');
			row.className = 'sc-session';
			const identity = [session.browserName, session.browserVersion].filter(Boolean).join(' ') || 'Safari';
			const platform = [session.platformName, session.os].filter(Boolean).join(' · ');
			const created = session.startedAt ? new Date(session.startedAt).toLocaleString() : '—';
			row.textContent = `${session.sessionId ?? '—'} · ${identity}${platform ? ` · ${platform}` : ''} · created ${created}`;
			elements.sessions.append(row);
		}
	}

	function renderHealth(health) {
		if (!elements.health) return;
		elements.health.replaceChildren();
		if (!health || !health.status) {
			elements.health.hidden = true;
			return;
		}
		elements.health.hidden = false;
		const label = HEALTH_LABELS[health.status] ?? health.status;
		elements.health.append(chip(`Health: ${label}`, toneForHealth(health.status)));
		const detail = doc.createElement('span');
		detail.className = 'sc-health-detail subtle';
		const parts = [];
		if (typeof health.lastResponseTimeMs === 'number') parts.push(`${health.lastResponseTimeMs}ms last response`);
		if (health.consecutiveFailures) parts.push(`${health.consecutiveFailures} consecutive failure(s)`);
		if (Array.isArray(health.disconnections) && health.disconnections.length) {
			parts.push(`${health.disconnections.length} disconnection(s)`);
		}
		detail.textContent = parts.length ? ` · ${parts.join(' · ')}` : '';
		elements.health.append(detail);
	}

	function toneForHealth(status) {
		if (status === 'healthy' || status === 'connected') return 'pass';
		if (status === 'degraded' || status === 'terminating' || status === 'initializing' || status === 'connecting') return 'active';
		if (status === 'disconnected' || status === 'failed') return 'fail';
		return 'neutral';
	}

	function renderStatus(payload) {
		if (!payload || typeof payload !== 'object') return;
		const badge = safariBadgeFor(payload);
		renderBadge(badge);
		if (elements.title) {
			elements.title.textContent = badge === 'Connected' ? 'Safari connected' : `Safari: ${badge}`;
		}
		if (elements.detail) {
			const lines = [];
			if (payload.reason) lines.push(String(payload.reason).slice(0, 200));
			else if (badge === 'Host Unavailable') lines.push('Real Safari execution needs a remote macOS safaridriver endpoint (QASE_SAFARI_WEBDRIVER_URL). This host cannot run Safari natively.');
			else if (badge === 'Not Configured') lines.push('The Safari layer is default-off. Configure QASE_SAFARI_WEBDRIVER_URL on the macOS execution host to enable it.');
			if (payload.endpointConfigured === false && payload.nativeExecutionPossible === false) lines.push('No endpoint configured · host is not macOS.');
			elements.detail.textContent = lines.join(' ');
		}
		renderHealth(payload.health);
	}

	async function load() {
		const payload = await api('/safari/status');
		renderStatus(payload);
		const sessions = await api('/safari/sessions').catch(() => ({ sessions: [] }));
		renderSessions(sessions.sessions);
	}

	async function connect() {
		if (busy) return;
		busy = true;
		renderBadge('Connecting');
		try {
			const result = await api('/safari/connect', { method: 'POST', body: JSON.stringify({}) });
			// The server returns the honest Safari status even on HTTP 200
			// (environment_not_available is availability, not an error).
			const badge = safariBadgeFor({ status: result?.status, endpointConfigured: true });
			renderBadge(badge);
			if (elements.detail) elements.detail.textContent = String(result?.reason ?? result?.status ?? 'Unknown').slice(0, 200);
			if (result?.status && !['environment_not_available', 'webdriver_not_available', 'browser_not_installed', 'connection_failed'].includes(result.status)) {
				toast(`Safari connect: ${result.status}`);
			} else {
				toast(`Safari not connected: ${result?.status ?? 'unknown'}`, 'bad');
			}
			await load();
		} catch (error) {
			renderBadge('Connection Failed');
			if (elements.detail) elements.detail.textContent = error instanceof Error ? error.message : String(error);
			fail(error);
		} finally {
			busy = false;
		}
	}

	async function disconnect() {
		if (busy) return;
		busy = true;
		try {
			const result = await api('/safari/disconnect', { method: 'POST', body: JSON.stringify({}) });
			toast(`Safari disconnected (${result?.status ?? 'done'})`);
			await load();
		} catch (error) {
			fail(error);
		} finally {
			busy = false;
		}
	}

	function bind() {
		elements.connect?.addEventListener('click', () => { void connect(); });
		elements.disconnect?.addEventListener('click', () => { void disconnect(); });
		elements.refresh?.addEventListener('click', () => { void load().catch(fail); });
	}

	return { load, bind, connect, disconnect, renderStatus };
}
