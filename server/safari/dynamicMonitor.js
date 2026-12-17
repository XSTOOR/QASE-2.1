/**
 * Safari DOM Phase 04 — Dynamic change detection (ticket #23655 part 2).
 *
 * MutationObserver-based dynamic DOM monitoring for the Safari path: installs
 * a self-contained in-page observer via facade.evaluate (adapting the Chrome
 * path's `server/dynamic/recorder.js` pattern — read-only, bounded buffers),
 * collects batched events with timestamps, dedupes identical
 * target+type+attribute mutations, and keeps a bounded change ledger.
 *
 * HONESTY: unit tests run against LABELED FAKES. Live Safari validation
 * deferred (deviation authorized 2026-12-08).
 */

export const CHANGE_KIND = Object.freeze({
	SHADOW_HOST_ADDED: 'shadow-host-added',
	SHADOW_HOST_REMOVED: 'shadow-host-removed',
	IFRAME_ADDED: 'iframe-added',
	IFRAME_REMOVED: 'iframe-removed',
	IFRAME_SRC_CHANGED: 'iframe-src-changed',
	ELEMENT_ADDED: 'element-added',
	ELEMENT_REMOVED: 'element-removed',
	ATTRIBUTE_CHANGED: 'attribute-changed',
	TEXT_CHANGED: 'text-changed',
});

const MAX_EVENTS = 2000;
const DEDUPE_WINDOW_MS = 50;

/**
 * In-page observer script (self-contained, injected via facade.evaluate).
 * Read-only: records mutations into a window-scoped buffer the collector
 * drains. No data exfiltration, no DOM modification.
 */
import { trustedScript } from './trustedProbe.js';

const _SAFARI_DYNAMIC_OBSERVER_SCRIPT = `(() => {
	if (window.__safariDynamicObserver) return { ok: true, status: 'initialized', value: { alreadyInstalled: true } };
	const buffer = [];
	const cap = 2000;
	const record = (kind, detail) => {
		if (buffer.length >= cap) return;
		buffer.push({ kind, detail, at: new Date().toISOString() });
	};
	const observer = new MutationObserver(mutations => {
		for (const mutation of mutations) {
			if (mutation.type === 'childList') {
				for (const node of mutation.addedNodes) {
					if (node.nodeType !== 1) continue;
					const kind = node.tagName === 'IFRAME' ? 'iframe-added'
						: (node.tagName && node.tagName.includes('-') && node.shadowRoot) ? 'shadow-host-added'
						: 'element-added';
					record(kind, { tag: node.tagName, id: node.id || null });
				}
				for (const node of mutation.removedNodes) {
					if (node.nodeType !== 1) continue;
					const kind = node.tagName === 'IFRAME' ? 'iframe-removed'
						: (node.tagName && node.tagName.includes('-')) ? 'shadow-host-removed'
						: 'element-removed';
					record(kind, { tag: node.tagName, id: node.id || null });
				}
			} else if (mutation.type === 'attributes') {
				const kind = mutation.attributeName === 'src' && mutation.target?.tagName === 'IFRAME'
					? 'iframe-src-changed' : 'attribute-changed';
				record(kind, { tag: mutation.target?.tagName, attribute: mutation.attributeName });
			} else if (mutation.type === 'characterData') {
				record('text-changed', {});
			}
		}
	});
	observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
	// Handle is attached AFTER the observer exists (no TDZ) so the disconnect
	// script can reach the real MutationObserver instance.
	window.__safariDynamicObserver = { buffer, installedAt: Date.now(), observer };
	return { ok: true, status: 'initialized', value: { installed: true } };
})()`;
export const SAFARI_DYNAMIC_OBSERVER_SCRIPT = trustedScript(_SAFARI_DYNAMIC_OBSERVER_SCRIPT);

/**
 * Disconnect script (Phase 09 Stage 4, #23933): removes the in-page
 * MutationObserver (kept on the handle at install time) and drops the
 * handle. Best-effort — the page may be navigating or gone; the caller
 * treats any failure as non-fatal.
 */
const _SAFARI_DYNAMIC_DISCONNECT_SCRIPT = `(() => {
	const o = window.__safariDynamicObserver;
	if (!o) return { ok: true, value: { removed: false } };
	try {
		o.observer && o.observer.disconnect && o.observer.disconnect();
	} catch (e) { /* observer may already be gone */ }
	delete window.__safariDynamicObserver;
	return { ok: true, value: { removed: true } };
})()`;
export const SAFARI_DYNAMIC_DISCONNECT_SCRIPT = trustedScript(_SAFARI_DYNAMIC_DISCONNECT_SCRIPT);

/**
 * Collects the drained batch from the page (the facade's evaluate result).
 * Dedupes identical kind+target+attribute events within a short timestamp
 * window; timestamps each event honestly with collection time.
 */
export function collectChanges(pageResult, { collectedAt = new Date().toISOString(), dedupeWindowMs = DEDUPE_WINDOW_MS } = {}) {
	if (!pageResult || pageResult.ok !== true) {
		return { ok: false, status: pageResult?.status ?? 'initialization_failed', reason: pageResult?.reason ?? 'observer drain failed', events: [] };
	}
	const raw = pageResult.value?.events ?? [];
	const events = [];
	const seen = new Map();
	for (const entry of raw) {
		const key = `${entry.kind}|${entry.detail?.tag ?? ''}|${entry.detail?.id ?? ''}|${entry.detail?.attribute ?? ''}`;
		const lastTime = seen.get(key);
		if (lastTime !== undefined && Math.abs(Date.parse(collectedAt) - Date.parse(lastTime)) < dedupeWindowMs) {
			continue; // duplicate within the window — dropped, not reported twice
		}
		seen.set(key, entry.at ?? collectedAt);
		events.push({
			kind: entry.kind,
			target: entry.detail ?? null,
			at: entry.at ?? collectedAt,
			collectedAt
		});
	}
	return { ok: true, status: 'initialized', events };
}

/**
 * Change ledger: bounded, append-only, honest counts per kind.
 */
export function createChangeLedger({ maxEvents = MAX_EVENTS } = {}) {
	const events = [];
	const dropped = { count: 0 };
	return {
		append(batch) {
			for (const event of batch) {
				if (events.length >= maxEvents) { dropped.count += 1; continue; }
				events.push({ ...event });
			}
		},
		summary() {
			const counts = {};
			for (const event of events) counts[event.kind] = (counts[event.kind] ?? 0) + 1;
			return { eventCount: events.length, droppedDuplicates: dropped.count, counts };
		},
		list() { return events.map(event => ({ ...event })); }
	};
}

/**
 * Detection of new/changed SHADOW HOSTS and FRAMES across snapshots (used
 * when MutationObserver data was lost — e.g. after navigation — by diffing
 * the frame registry + shadow host lists between inspections).
 */
export function diffShadowAndFrameChanges(previous, current) {
	const prevHosts = new Set((previous?.shadowHosts ?? []).map(h => h.hostElementId ?? h.tagName));
	const currentHosts = current?.shadowHosts ?? [];
	const added = currentHosts.filter(h => !prevHosts.has(h.hostElementId ?? h.tagName))
		.map(h => ({ kind: CHANGE_KIND.SHADOW_HOST_ADDED, target: { tag: h.tagName, id: h.hostElementId }, at: h.firstSeenAt ?? null }));
	const removed = (previous?.shadowHosts ?? [])
		.filter(h => {
			const key = h.hostElementId ?? h.tagName;
			return !currentHosts.some(c => (c.hostElementId ?? c.tagName) === key);
		})
		.map(h => ({ kind: CHANGE_KIND.SHADOW_HOST_REMOVED, target: { tag: h.tagName, id: h.hostElementId }, at: null }));
	const frameChanges = (current?.frameChanges ?? []).map(change => ({
		kind: change.event === 'added' ? CHANGE_KIND.IFRAME_ADDED
			: change.event === 'removed' ? CHANGE_KIND.IFRAME_REMOVED
				: CHANGE_KIND.IFRAME_SRC_CHANGED,
		target: { frameId: change.frameId },
		at: change.at
	}));
	return [...added, ...removed, ...frameChanges];
}
