/**
 * Safari DOM Intelligence Engine — Phase 04 · Shadow DOM inspection service
 * (ticket #23651).
 *
 * Dedicated Shadow DOM inspection on the Phase 03 spine:
 * - shadow-host identification (custom elements / web components);
 * - nested open shadow traversal records (extending the V2 extraction, whose
 *   open-shadow walk produces per-context path segments '…/shadow');
 * - closed-boundary limitation records (SAFARI_DOM_CLOSED_SHADOW_PROBE —
 *   report only, NEVER access internals);
 * - per-host error capture (honest failure records, walk continues).
 *
 * Pure data layer over the extraction payload + facade probe results — all
 * browser access stays in the page facade. No CDP, no Chromium APIs, never
 * Playwright WebKit as Safari.
 *
 * HONESTY: unit tests run this against LABELED FAKES. Live Safari validation
 * is deferred until a real macOS WebDriver endpoint exists (deviation
 * authorized 2026-12-08, carried from Phase 03).
 */

/** A host record is a shadow-host candidate element with an accessible open root. */
export const SHADOW_HOST_STATUS = Object.freeze({
	OPEN: 'open',
	CLOSED_SUSPECT: 'closed-suspect',
	ERROR: 'error',
});

import { wrapTrusted, scriptSource, trustedScript, isTrustedScript } from './trustedProbe.js';

const MAX_HOSTS = 500;
const MAX_ERROR_TEXT = 300;

/**
 * Extracts shadow-host records from a raw extraction payload.
 *
 * Hosts are identified from the records themselves (a record whose contextId
 * contains a '/shadow' segment sits directly inside an open shadow root whose
 * host is its parentElementId-linked ancestor in the owning document), plus
 * custom-element detection (tag name contains '-').
 *
 * @param {object} payload raw V2 extraction payload { records, restrictions, closedShadowHosts }
 * @param {object} [options]
 * @returns {{ hosts: object[], closedBoundaryHosts: object[], shadowElementCount: number, truncated: boolean }}
 */
export function extractShadowHosts(payload, { maxHosts = MAX_HOSTS } = {}) {
	const records = payload?.records ?? [];
	const byElementId = new Map(records.map(record => [record.elementId, record]));
	const hosts = [];
	const seenHosts = new Set();
	let shadowElementCount = 0;
	let truncated = false;

	// Custom-element / web-component identification (tag contains '-').
	const customElements = [];
	const seenCustom = new Set();
	for (const record of records) {
		const tag = String(record.tagName ?? '');
		if (tag.includes('-') && !seenCustom.has(record.elementId)) {
			seenCustom.add(record.elementId);
			customElements.push({
				elementId: record.elementId,
				tagName: tag,
				contextId: record.contextId,
				customElement: true,
				isShadowHost: null
			});
		}
	}

	for (const record of records) {
		const contextId = String(record.contextId ?? 'document');
		const segments = contextId.split('/').filter(Boolean);
		const shadowIndex = segments.findLastIndex?.(segment => /^shadow/.test(segment));
		if (shadowIndex === undefined || shadowIndex === -1) continue;
		// The record lives inside an open shadow root; the host is the record
		// whose contextId is the shadow chain's parent and whose elementId is
		// the chain's ancestor — derive via the record's parentElementId walk
		// to the last element outside the shadow context.
		const parentChain = contextId.slice(0, contextId.lastIndexOf('/shadow'));
		const hostElementId = findHostElementId(record, byElementId, parentChain);
		if (hostElementId === null) continue;
		if (seenHosts.has(hostElementId)) {
			shadowElementCount += 1;
			continue;
		}
		if (hosts.length >= maxHosts) { truncated = true; break; }
		seenHosts.add(hostElementId);
		const hostRecord = byElementId.get(hostElementId);
		hosts.push({
			hostElementId,
			tagName: hostRecord?.tagName ?? null,
			hostContextId: parentChain,
			shadowContextId: shadowContextEnd(contextId, shadowIndex),
			status: SHADOW_HOST_STATUS.OPEN,
			nested: parentChain !== 'document' && parentChain.includes('/'),
			elementCount: 0
		});
		shadowElementCount += 1;
	}

	// Element counts per host (records whose contextId starts with the host's
	// shadow context prefix).
	for (const host of hosts) {
		host.elementCount = records.filter(record =>
			String(record.contextId ?? '').startsWith(host.shadowContextId)
		).length;
	}

	// Closed-boundary limitation records: tagName suspects from the probe +
	// restriction records whose context sits beyond a closed boundary. NEVER
	// content — limitation only.
	const closedBoundaryHosts = (payload?.closedShadowHosts ?? []).map(tagName => ({
		tagName: String(tagName),
		status: SHADOW_HOST_STATUS.CLOSED_SUSPECT,
		reason: 'closed shadow root: content is inaccessible by design; boundary reported, internals never accessed',
		limitation: true
	}));

	return { hosts, closedBoundaryHosts, shadowElementCount, truncated, customElements };
}

function shadowContextEnd(contextId, shadowIndex) {
	// Context chain up to and including the shadow segment the record sits in.
	const segments = contextId.split('/').filter(Boolean);
	return segments.slice(0, shadowIndex + 1).join('/');
}

/**
 * Walks parentElementId links to the last element whose contextId equals the
 * shadow chain's parent context (the host). Returns null when the walk dead-ends
 * (detached host mid-inspection → caller records an honest failure).
 */
export function findHostElementId(record, byElementId, parentChain) {
	let current = record;
	let guard = 0;
	while (current && guard < 200) {
		guard += 1;
		const parentId = current.parentElementId;
		if (!parentId) return null;
		const parent = byElementId.get(parentId);
		if (!parent) return null;
		if (String(parent.contextId ?? 'document') === parentChain) return parentId;
		if (String(parent.contextId ?? 'document').length < parentChain.length) return null;
		current = parent;
	}
	return null;
}

/**
 * Shadow inspection summary (honest counts only — no guesses).
 */
export function createShadowInspectionSummary({ hosts, closedBoundaryHosts, shadowElementCount, truncated, customElements }) {
	return {
		hostCount: hosts?.length ?? 0,
		closedBoundaryCount: closedBoundaryHosts?.length ?? 0,
		shadowElementCount: shadowElementCount ?? 0,
		customElementCount: customElements?.length ?? 0,
		truncated: truncated === true
	};
}

/**
 * Probe closed shadow hosts through the facade (bounded, read-only) and
 * capture per-host errors honestly.
 * @returns {Promise<{ok: boolean, status: string, data: object, reason?: string}>}
 */
export async function inspectClosedShadowBoundaries(facade, { probeScript } = {}) {
	if (!facade) throw new TypeError('inspectClosedShadowBoundaries requires a page facade');
	// Phase 14 #24100: accept trusted-probe marked scripts (String objects)
	// AND plain strings (marked scripts are typeof 'object').
	const text = scriptSource(probeScript);
	if (!probeScript || !text) {
		return { ok: false, status: 'initialization_failed', reason: 'inspectClosedShadowBoundaries requires a probe script', data: null };
	}
	const wrapped = isTrustedScript(probeScript)
		? wrapTrusted`return ${probeScript}`
		: trustedScript(`return ${text}`);
	try {
		const probe = await facade.evaluate(wrapped);
		if (!probe || probe.ok !== true) {
			return { ...probe, reason: probe?.reason ?? 'closed-shadow probe failed on the page facade', data: null };
		}
		const suspects = Array.isArray(probe.value?.closedShadowHosts) ? probe.value.closedShadowHosts : [];
		return {
			ok: true,
			status: 'initialized',
			data: {
				closedShadowHosts: suspects,
				probeError: null
			}
		};
	} catch (error) {
		// Honest per-host failure: capture, never rethrow into the inspection.
		return {
			ok: true,
			status: 'partially completed',
			data: {
				closedShadowHosts: [],
				probeError: {
					errorType: 'closed_shadow_probe_failed',
					description: String(error?.message ?? error).slice(0, MAX_ERROR_TEXT),
					timestamp: new Date().toISOString()
				}
			}
		};
	}
}
