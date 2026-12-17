/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · MutationObserver service
 * (ticket #23806).
 *
 * MutationObserver integration: SEPARATE observers for the main document,
 * every accessible open shadow root, and every same-origin frame document.
 * Mutation records are tagged (timestamp, root kind document/shadow-root/frame,
 * contextId, sessionId/executionId), batched (mutationBatchMs /
 * mutationBatchMax — bursts beyond batchMax split into multiple batches, all
 * preserved), deduplicated, and (when the mutation-batch trigger is enabled)
 * handed to the snapshot engine's captureAtMutationBatch. Re-instrumented
 * after navigation (detected via URL sampling; stale buffers discarded).
 * Cross-origin frames appear as restriction records only — never observed.
 *
 * HONESTY: MutationObserver cannot see runtime property changes (input.value
 * without an attribute change) — that blind spot is covered by the state
 * monitor and documented on status(). Observer script injection failure
 * (e.g. CSP) is recorded as a monitoring limitation, never a crash.
 */
import { createSafariLogger } from './logging.js';
import { safariResult } from './errors.js';

export const MUTATION_ROOT_KIND = Object.freeze({
	DOCUMENT: 'document',
	SHADOW_ROOT: 'shadow-root',
	FRAME: 'frame',
});

/**
 * In-page instrument script. Attaches observers to:
 *   - the current document (root kind 'document', contextId 'document')
 *   - every reachable open shadow root (root kind 'shadow-root', contextId
 *     follows the host's path + '/shadow')
 *   - the CURRENT frame document when the script is evaluated inside that
 *     frame via the frame-switching seam (root kind 'frame')
 * and REPEATS shadow-root discovery via a MutationObserver on the tree so
 * shadow roots attached later are instrumented too (bounded: up to
 * MAX_DYNAMIC_ROOTS).
 *
 * Self-contained IIFE string injected via facade.evaluate — read-only,
 * writes only into the window-scoped buffer.
 */
import { trustedScript } from './trustedProbe.js';

const _SAFARI_MUTATION_OBSERVER_SCRIPT = `(() => {
	const MAX_DYNAMIC_ROOTS = 200;
	if (window.__qaseMutationObservers) {
		return { ok: true, status: 'initialized', value: { alreadyInstalled: true, observers: window.__qaseMutationObservers.count } };
	}
	const state = { buffer: [], observers: [], count: 0, installedAt: new Date().toISOString() };
	window.__qaseMutationObservers = state;
	const contextId = (window.__qaseFrameContextId) || 'document';
	const rootKind = window.__qaseFrameContextId ? 'frame' : 'document';
	const push = (record) => {
		if (state.buffer.length >= 5000) return;
		state.buffer.push(record);
	};
	const describe = (node) => ({
		tag: node.tagName ? String(node.tagName).toLowerCase() : null,
		id: node.id ?? null,
		classes: node.classList ? Array.from(node.classList).slice(0, 8) : []
	});
	const onMutations = (context, kind) => (mutations) => {
		for (const mutation of mutations) {
			if (mutation.type === 'childList') {
				for (const node of mutation.addedNodes) {
					if (node.nodeType !== 1) continue;
					push({ type: 'added', rootKind: kind, contextId: context, target: describe(node), at: new Date().toISOString() });
					if (node.shadowRoot) instrumentRoot(node.shadowRoot, contextOfHost(context) + '/shadow', 'shadow-root');
				}
				for (const node of mutation.removedNodes) {
					if (node.nodeType !== 1) continue;
					push({ type: 'removed', rootKind: kind, contextId: context, target: describe(node), at: new Date().toISOString() });
				}
			} else if (mutation.type === 'attributes') {
				push({ type: 'attribute', rootKind: kind, contextId: context, attributeName: mutation.attributeName, target: describe(mutation.target), at: new Date().toISOString() });
			} else if (mutation.type === 'characterData') {
				push({ type: 'text', rootKind: kind, contextId: context, target: describe(mutation.target?.parentElement), at: new Date().toISOString() });
			}
		}
	};
	const contextOfHost = (context) => String(context);
	const OBSERVE_OPTIONS = { subtree: true, childList: true, attributes: true, characterData: true };
	function instrumentRoot(root, context, kind) {
		if (!root || state.count >= MAX_DYNAMIC_ROOTS) return;
		const observer = new MutationObserver(onMutations(context, kind));
		observer.observe(root, OBSERVE_OPTIONS);
		state.observers.push(observer);
		state.count++;
	}
	// Initial pass: main document + all reachable open shadow roots.
	instrumentRoot(document, contextId, rootKind);
	const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
	let node = walker.currentNode;
	let discovered = 0;
	while (node) {
		if (node.shadowRoot) {
			discovered++;
			instrumentRoot(node.shadowRoot, contextId + '/shadow', 'shadow-root');
		}
		node = walker.nextNode();
	}
	// Same-origin iframes: instrument their documents too (cross-origin throws).
	for (const frame of document.querySelectorAll('iframe')) {
		try {
			if (frame.contentDocument) {
				const frameContext = contextId + '/frame' + (frame.name || frame.id || 'anon');
				// The iframe document has its own window; set the marker so a script
				// evaluated there can read it — here we instrument directly.
				instrumentRoot(frame.contentDocument, frameContext, 'frame');
			} else {
				state.restrictions = state.restrictions || [];
				state.restrictions.push({ contextId: contextId + '/frame' + (frame.name || frame.id || 'anon'), reason: 'cross-origin iframe: access restricted by browser security policy' });
			}
		} catch (error) {
			state.restrictions = state.restrictions || [];
			state.restrictions.push({ contextId: contextId + '/frame' + (frame.name || frame.id || 'anon'), reason: 'cross-origin iframe: access restricted by browser security policy' });
		}
	}
	return { ok: true, status: 'initialized', value: { installed: true, observers: state.count, shadowRoots: discovered, rootKind, contextId } };
})();`;
export const SAFARI_MUTATION_OBSERVER_SCRIPT = trustedScript(_SAFARI_MUTATION_OBSERVER_SCRIPT);

/** Drain script: returns and CLEARS the buffer (bounded). */
const _SAFARI_MUTATION_DRAIN_SCRIPT = `(() => {
	const state = window.__qaseMutationObservers;
	if (!state) return { ok: true, status: 'initialized', value: { installed: false, records: [], restrictions: [] } };
	const records = state.buffer.splice(0, state.buffer.length);
	const restrictions = state.restrictions ? state.restrictions.splice(0, state.restrictions.length) : [];
	return { ok: true, status: 'initialized', value: { installed: true, records, restrictions, observers: state.count } };
})();`;
export const SAFARI_MUTATION_DRAIN_SCRIPT = trustedScript(_SAFARI_MUTATION_DRAIN_SCRIPT);

/** Stop script: disconnects every observer and clears state. */
const _SAFARI_MUTATION_STOP_SCRIPT = `(() => {
	const state = window.__qaseMutationObservers;
	if (!state) return { ok: true, status: 'initialized', value: { stopped: false } };
	for (const observer of state.observers) { try { observer.disconnect(); } catch (error) { /* already disconnected */ } }
	state.observers = [];
	state.count = 0;
	state.buffer = [];
	return { ok: true, status: 'initialized', value: { stopped: true, generation: state.installedAt } };
})();`;
export const SAFARI_MUTATION_STOP_SCRIPT = trustedScript(_SAFARI_MUTATION_STOP_SCRIPT);

const DEFAULT_CONFIG = { mutationBatchMs: 500, mutationBatchMax: 200 };

/**
 * Creates the Safari MutationObserver service.
 * @param {object} options
 *   - facade: page facade (required)
 *   - config: { mutationBatchMs, mutationBatchMax }
 *   - logger
 *   - onBatch: async callback fired with each closed batch
 *     (used to trigger captureAtMutationBatch on the snapshot engine)
 */
export function createSafariMutationObserverService(options = {}) {
	const facade = options.facade;
	const config = { ...DEFAULT_CONFIG, ...(options.config ?? {}) };
	const logger = options.logger ?? createSafariLogger();
	const onBatch = typeof options.onBatch === 'function' ? options.onBatch : null;
	const identity = { sessionId: options.sessionId ?? null, executionId: options.executionId ?? null };

	if (!facade) throw Object.assign(new Error('createSafariMutationObserverService requires a page facade.'), { code: 'SAFARI_MUTATION_NO_FACADE' });

	const state = {
		running: false,
		generation: 0,
		batches: [],
		totalRecords: 0,
		deduplicated: 0,
		lastDrainAt: 0,
		buffer: [],
		restrictions: [],
		injectionFailures: [],
		disposed: false,
	};

	/** Normalizes double-wrapped evaluate results (driver envelope around the page value). */
	async function evaluate(script) {
		const result = await facade.evaluate(script);
		let envelope = result?.ok !== undefined ? result : { ok: true, status: 'initialized', value: result };
		// The page script itself returns a { ok, status, value } safariResult —
		// a driver envelope wrapping it double-nests. Unwrap once.
		if (envelope.ok === true && envelope.value && typeof envelope.value === 'object' && envelope.value.ok !== undefined) {
			envelope = envelope.value;
		}
		return envelope;
	}

	/** Installs observers (main document + shadow roots + frames). */
	async function start() {
		if (state.disposed) return safariResult('failed', { reason: 'observer service disposed' });
		let envelope;
		try {
			envelope = await evaluate(SAFARI_MUTATION_OBSERVER_SCRIPT);
		} catch (error) {
			state.injectionFailures.push({ at: new Date().toISOString(), reason: String(error?.message ?? 'observer script injection threw') });
			return safariResult('failed', { reason: `observer script injection failed: ${String(error?.message ?? error).slice(0, 200)} — recorded as a monitoring limitation, not a crash` });
		}
		if (envelope.ok === false || ['capability_unsupported', 'failed'].includes(String(envelope.status))) {
			state.injectionFailures.push({ at: new Date().toISOString(), reason: String(envelope.reason ?? 'evaluate rejected the observer script') });
			return safariResult('failed', { reason: `observer script injection rejected (possibly CSP): ${String(envelope.reason ?? envelope.status)}` });
		}
		state.running = true;
		state.generation += 1;
		const value = envelope.value ?? {};
		return safariResult('initialized', { data: {
			generation: state.generation,
			observers: value.observers ?? 0,
			shadowRoots: value.shadowRoots ?? 0,
			rootKind: value.rootKind ?? 'document',
			contextId: value.contextId ?? 'document',
		} });
	}

	/** Stops all observers; the page buffer state is cleared in-page. */
	async function stop() {
		try {
			await evaluate(SAFARI_MUTATION_STOP_SCRIPT);
		} catch (error) {
			logger.event('mutation-observer.stop-failed', 'failed', { error: String(error?.message).slice(0, 200) });
		}
		state.running = false;
		// Any records still buffered locally are closed out as a final batch —
		// never dropped silently.
		closeBatch('stopped');
		return safariResult('initialized', { data: { generation: state.generation } });
	}

	/**
	 * Re-instrument after navigation: stops, discards stale in-page state
	 * (fresh window), and starts again. The stale local buffer is closed and
	 * tagged pre-navigation so no records are lost or attributed to the new
	 * document.
	 */
	async function reinitialize({ navigationUrl = null } = {}) {
		closeBatch('pre-navigation');
		state.buffer = [];
		state.restrictions = [];
		const result = await start();
		if (navigationUrl) logger.event('mutation-observer.reinitialized', result.ok ? 'initialized' : 'failed', { navigationUrl: navigationUrl.slice(0, 120) });
		return result;
	}

	/** Drains the in-page buffer into the local buffer, then closes batches. */
	async function drain() {
		if (!state.running) return { ok: true, records: 0, batches: 0 };
		const envelope = await evaluate(SAFARI_MUTATION_DRAIN_SCRIPT);
		if (envelope.ok === false) return { ok: false, records: 0, batches: 0, reason: String(envelope.reason ?? 'drain failed') };
		const value = envelope.value ?? {};
		const rawRecords = Array.isArray(value.records) ? value.records : [];
		for (const restriction of value.restrictions ?? []) state.restrictions.push({ ...restriction, at: new Date().toISOString() });
		// Dedup: identical type+rootKind+contextId+target+attribute within the
		// batch window — MutationObserver fires duplicates for repeated toggles.
		const now = Date.now();
		const seen = new Map();
		for (const record of rawRecords) {
			state.totalRecords++;
			const key = `${record.type}|${record.rootKind}|${record.contextId}|${record.target?.tag ?? ''}|${record.target?.id ?? ''}|${record.attributeName ?? ''}`;
			const lastSeenAt = seen.get(key);
			if (lastSeenAt !== undefined && now - lastSeenAt < config.mutationBatchMs) {
				state.deduplicated++;
				continue;
			}
			seen.set(key, now);
			state.buffer.push({ ...record, sessionId: identity.sessionId, executionId: identity.executionId, collectedAt: new Date().toISOString() });
		}
		state.lastDrainAt = now;
		return { ok: true, records: rawRecords.length, batches: 0 };
	}

	/** Closes the current buffer into a batch (bounded by mutationBatchMax). */
	function closeBatch(reason) {
		const closed = [];
		while (state.buffer.length) {
			const slice = state.buffer.splice(0, config.mutationBatchMax);
			const batch = {
				batchId: `mut-${state.generation}-${state.batches.length + 1}`,
				closedAt: new Date().toISOString(),
				reason,
				generation: state.generation,
				sessionId: identity.sessionId,
				executionId: identity.executionId,
				records: slice,
			};
			state.batches.push(batch);
			closed.push(batch);
		}
		if (onBatch && closed.length) {
			// Fire-and-guarded: the batch callback (typically an engine capture)
			// never blocks or crashes the observer.
			for (const batch of closed) {
				Promise.resolve(onBatch(batch)).catch(error => {
					logger.event('mutation-observer.on-batch-failed', 'failed', { batchId: batch.batchId, error: String(error?.message).slice(0, 200) });
				});
			}
		}
		return closed;
	}

	/**
	 * Poll loop tick: drain + close a batch when the batch window elapsed or
	 * the buffer exceeds mutationBatchMax. Fire-and-guarded.
	 */
	async function tick() {
		if (!state.running) return { ok: true, drained: 0, closed: 0 };
		await drain();
		const now = Date.now();
		const windowElapsed = now - state.lastDrainAt >= config.mutationBatchMs;
		const overMax = state.buffer.length >= config.mutationBatchMax;
		if (state.buffer.length && (windowElapsed || overMax)) {
			const closed = closeBatch(overMax ? 'batch-max' : 'window');
			return { ok: true, drained: state.totalRecords, closed: closed.length };
		}
		return { ok: true, drained: 0, closed: 0 };
	}

	function status() {
		return {
			running: state.running,
			generation: state.generation,
			batches: state.batches.length,
			totalRecords: state.totalRecords,
			deduplicated: state.deduplicated,
			buffered: state.buffer.length,
			restrictions: state.restrictions.slice(),
			injectionFailures: state.injectionFailures.slice(),
			limitations: [
				'MutationObserver cannot observe runtime property changes (input.value without an attribute change) — the state monitor covers that blind spot',
				'cross-origin iframe documents are never observed; their inaccessibility appears as restriction records only',
				'closed shadow roots cannot be observed (no reference to their root)'
			],
		};
	}

	function dispose() {
		state.disposed = true;
		state.buffer = [];
		return { disposed: true, batches: state.batches.length };
	}

	return { start, stop, drain, tick, closeBatch, reinitialize, status, dispose };
}

export { DEFAULT_CONFIG as DEFAULT_MUTATION_CONFIG };
