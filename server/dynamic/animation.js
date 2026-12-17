/**
 * Animation monitor (Phase 8.4) — the orchestration entry over the CDP
 * connection manager, WAAPI polling, and CSS-declared reads.
 *
 * Contract: PASSIVE. The monitor never sends Animation.setPaused,
 * seekAnimations, releaseAnimations, setTiming or any mutating CDP command.
 */

import { installAnimationWatch, pollAnimations, readAnimationWatch, readCssDeclared } from './animationScripts.js';
import { deriveAnimationLifecycle } from './animationLifecycle.js';

export const PASSIVE_FORBIDDEN_CDP = Object.freeze([
	'Animation.setPaused',
	'Animation.seekAnimations',
	'Animation.releaseAnimations',
	'Animation.setTiming',
	'Animation.resolveAnimation',
	'Animation.setPlaybackRate',
]);

export function createAnimationMonitor({ page, session = null, cdp = null, limits = {}, declaredAt = null } = {}) {
	let disposed = false;
	const cdpEvents = [];
	let cdpSubscribed = false;
	let cdpStatus = 'skipped';
	let cdpReason = 'No CDP manager provided — WAAPI/CSS paths only.';

	const handleEvent = (payload) => {
		if (disposed) return;
		// Stash the raw event; element resolution happens on harvest.
		cdpEvents.push({ ...payload, __receivedAt: Date.now() });
	};

	const start = async () => {
		if (disposed) return { status: 'skipped', reason: 'monitor disposed' };
		// 1. In-page watch (listeners + poll API).
		let installed = null;
		try {
			installed = await installAnimationWatch(page);
		} catch (error) {
			return { status: 'failed', reason: `Animation watch install failed: ${String(error?.message).split('\n')[0].slice(0, 200)}` };
		}
		// 2. CDP Animation domain (Chromium only) — subscribe, never mutate.
		if (cdp && cdp.subscribe && cdp.available && cdp.available()) {
			const started = cdp.subscribe(page, 'Animation.animationStarted', handleEvent);
			cdp.subscribe(page, 'Animation.animationUpdated', handleEvent);
			cdp.subscribe(page, 'Animation.animationCanceled', handleEvent);
			cdpSubscribed = started;
			if (started) {
				try {
					const enabled = await cdp.withDomain(page, 'Animation', async () => 'ok');
					cdpStatus = enabled.status;
					cdpReason = enabled.status === 'completed' ? 'CDP Animation domain enabled.' : enabled.reason ?? 'CDP Animation domain enable failed.';
				} catch (error) {
					cdpStatus = 'failed';
					cdpReason = `CDP Animation domain error: ${String(error?.message).split('\n')[0].slice(0, 200)}`;
				}
			} else {
				cdpStatus = 'skipped';
				cdpReason = 'CDP subscription unavailable (non-Chromium engine).';
			}
		}
		return { status: 'completed', animationWatchInstalled: installed?.installed ?? false, waapiSupported: installed?.supported ?? false, cdpStatus, cdpReason };
	};

	/** One passive harvest cycle: poll + drain + declared read + derive. */
	const harvest = async ({ scope = null, waitMs = 0 } = {}) => {
		if (disposed) return { status: 'skipped', reason: 'monitor disposed' };
		const polls = [];
		let completions = [];
		let declared = { nodes: [] };
		try {
			if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
			polls.push(await pollAnimations(page));
			const read = await readAnimationWatch(page);
			completions = read?.completed ?? [];
			declared = await readCssDeclared(page, { scope });
		} catch (error) {
			return { status: 'failed', reason: `Animation harvest failed: ${String(error?.message).split('\n')[0].slice(0, 200)}` };
		}
		// Snapshot + clear CDP events for this cycle.
		const cdpCycle = cdpEvents.splice(0);
		// D6 fix: resolve backendNodeId → target descriptor (read-only, via
		// DOM.resolveNode + describe. Failures leave the fingerprint null —
		// honest, never fabricated).
		const resolvedCycle = await resolveCdpTargets(cdpCycle, cdp, page);
		const context = {
			runId: session?.runId ?? session?.id ?? null,
			testStepId: session?.currentStepId ?? null,
			pageUrl: safe(() => page.url()),
			declaredAt,
		};
		const { records, neverStarted, summary } = deriveAnimationLifecycle({
			waapiPolls: polls,
			cdpEvents: resolvedCycle,
			completionEvents: completions,
			declaredNodes: declared.nodes ?? [],
			limits,
			context,
		});
		return {
			status: 'completed',
			records,
			neverStarted,
			summary: { ...summary, cdpStatus, cdpReason, declaredNodes: (declared.nodes ?? []).length, declaredTruncated: declared.truncated ?? false },
		};
	};

	const dispose = () => {
		disposed = true;
		if (cdp && cdpSubscribed) {
			try {
				cdp.unsubscribe(page, 'Animation.animationStarted', handleEvent);
				cdp.unsubscribe(page, 'Animation.animationUpdated', handleEvent);
				cdp.unsubscribe(page, 'Animation.animationCanceled', handleEvent);
			} catch { /* best effort */ }
		}
		// Animation.disable is issued by the manager's dispose() when the
		// domain was enabled via withDomain.
	};

	return Object.freeze({ start, harvest, dispose, get cdpStatus() { return cdpStatus; } });
}

function safe(fn) { try { return fn(); } catch { return null; } }

/**
 * D6: resolves CDP Animation events' backendNodeId to an in-page target
 * descriptor (fingerprint) via DOM.resolveNode + an evaluate-based describe.
 * Read-only; failures resolve to null (honest). The CDP manager must be
 * available (Chromium); otherwise events pass through unresolved.
 */
async function resolveCdpTargets(events, cdp, page) {
	if (!Array.isArray(events) || !events.length) return events;
	if (!cdp?.available?.() || !page || page.isClosed?.()) return events;
	const out = [];
	for (const event of events) {
		const backendNodeId = event?.source?.backendNodeId;
		if (!backendNodeId || !Number.isInteger(backendNodeId)) { out.push(event); continue; }
		try {
			const resolved = await cdp.send(page, 'DOM.resolveNode', { backendNodeId });
			const objectId = resolved?.result?.node?.objectId ?? resolved?.result?.object?.objectId ?? null;
			let target = null;
			if (objectId) {
				// describeRemoteObject-style read via page.evaluate is not
				// reachable from a raw objectId; use the runtime evaluate with
				// the objectId through CDP Runtime.callFunctionOn.
				const described = await cdp.send(page, 'Runtime.callFunctionOn', {
					functionDeclaration: 'function() { const el = this; const attrs = []; for (const a of el.attributes || []) { if (/^(value|password|token|secret|apikey|authorization|cookie|session)$/i.test(a.name)) continue; attrs.push([String(a.name), String(a.value).slice(0, 120)]); } const text = (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80); return { tag: String(el.tagName || "").toLowerCase(), id: el.id || null, classes: el.classList ? Array.from(el.classList).slice(0, 20) : [], attributes: attrs, role: el.getAttribute ? el.getAttribute("role") || null : null, text: text || null, fingerprint: String(el.tagName || "").toLowerCase() + "|" + (el.id ? "#" + el.id : "") + "|" + text }; }',
					objectId,
					returnByValue: true,
					silent: true,
				});
				target = described?.result?.result?.value ?? null;
			}
			out.push({ ...event, resolvedTarget: target });
		} catch {
			out.push(event); // honest: unresolved stays null
		}
	}
	return out;
}
