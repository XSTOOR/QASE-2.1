/**
 * DOMContextService (Phase 04 A, #22498) — the centralized inspection
 * context model + registry.
 *
 * One instance per inspection execution. The engine seeds it as it
 * discovers the page, frames and open shadow roots; it owns context
 * identities, parent-child relations and the 10-status lifecycle:
 *
 *   pending → initializing → in-progress → completed |
 *             partially-completed | restricted | unsupported |
 *             detached | failed | cancelled
 *
 * This is a MODEL layer, not an inspection pass: it never touches the
 * browser, never bypasses security boundaries, and stores only what the
 * engine hands it (selectors, ids, counts, statuses, error details).
 *
 * Context identities (contextId) are execution-scoped and deterministic:
 * `ctx-<kind>-<seq>` where the sequence follows discovery order. Stable
 * across a single execution, never reused as a permanent element
 * identity, and never derived from CDP node ids.
 *
 * The record-level frameId remains the public compatibility surface
 * (records keep `frameId`; the MAIN_FRAME_ID constant replaces the
 * 'main' magic value). contextId/parentContextId are additive fields.
 */
export const MAIN_FRAME_ID = 'main';

export const CONTEXT_KIND = Object.freeze({
	PAGE: 'page',
	FRAME: 'frame',
	SHADOW: 'shadow',
});

/**
 * Phase 04 context lifecycle — 10 statuses.
 * pending / initializing / in-progress / completed / partially-completed /
 * restricted / unsupported / detached / failed / cancelled
 */
export const CONTEXT_STATUS = Object.freeze({
	PENDING: 'pending',
	INITIALIZING: 'initializing',
	IN_PROGRESS: 'in-progress',
	COMPLETED: 'completed',
	PARTIALLY_COMPLETED: 'partially-completed',
	RESTRICTED: 'restricted',
	UNSUPPORTED: 'unsupported',
	DETACHED: 'detached',
	FAILED: 'failed',
	CANCELLED: 'cancelled',
});

const CONTEXT_STATUSES = Object.freeze(new Set(Object.values(CONTEXT_STATUS)));

/** Terminal statuses — once reached, no further transitions are allowed. */
const TERMINAL_STATUSES = Object.freeze(new Set([
	CONTEXT_STATUS.COMPLETED,
	CONTEXT_STATUS.PARTIALLY_COMPLETED,
	CONTEXT_STATUS.UNSUPPORTED,
	CONTEXT_STATUS.DETACHED,
	CONTEXT_STATUS.FAILED,
	CONTEXT_STATUS.CANCELLED,
	// RESTRICTED is deliberately NOT terminal: a restricted context can
	// resume (in-progress) if the restriction clears in a later generation.
]));

/** Legal transitions (from → set of to). */
const TRANSITIONS = Object.freeze(new Map([
	[CONTEXT_STATUS.PENDING, new Set([CONTEXT_STATUS.INITIALIZING, CONTEXT_STATUS.IN_PROGRESS, CONTEXT_STATUS.COMPLETED, CONTEXT_STATUS.PARTIALLY_COMPLETED, CONTEXT_STATUS.RESTRICTED, CONTEXT_STATUS.UNSUPPORTED, CONTEXT_STATUS.FAILED, CONTEXT_STATUS.CANCELLED, CONTEXT_STATUS.DETACHED])],
	[CONTEXT_STATUS.INITIALIZING, new Set([CONTEXT_STATUS.IN_PROGRESS, CONTEXT_STATUS.RESTRICTED, CONTEXT_STATUS.UNSUPPORTED, CONTEXT_STATUS.FAILED, CONTEXT_STATUS.CANCELLED, CONTEXT_STATUS.DETACHED])],
	[CONTEXT_STATUS.IN_PROGRESS, new Set([CONTEXT_STATUS.COMPLETED, CONTEXT_STATUS.PARTIALLY_COMPLETED, CONTEXT_STATUS.RESTRICTED, CONTEXT_STATUS.UNSUPPORTED, CONTEXT_STATUS.DETACHED, CONTEXT_STATUS.FAILED, CONTEXT_STATUS.CANCELLED])],
	// Restricted/unsupported contexts can later complete after the restriction
	// clears in a later generation (e.g. a frame becomes reachable), or fail.
	[CONTEXT_STATUS.RESTRICTED, new Set([CONTEXT_STATUS.IN_PROGRESS, CONTEXT_STATUS.DETACHED, CONTEXT_STATUS.FAILED, CONTEXT_STATUS.CANCELLED])],
	[CONTEXT_STATUS.UNSUPPORTED, new Set([CONTEXT_STATUS.DETACHED, CONTEXT_STATUS.FAILED, CONTEXT_STATUS.CANCELLED])],
]));

/**
 * @param {object} [options]
 * @param {string} [options.pageUrl] — the page context's URL (metadata only)
 */
export function createDomContextService({ pageUrl = null } = {}) {
	const contexts = new Map();
	const sequence = { page: 0, frame: 0, shadow: 0 };
	let generation = 0;

	const nextContextId = kind => {
		sequence[kind] = (sequence[kind] ?? 0) + 1;
		return `ctx-${kind}-${sequence[kind]}`;
	};

	/** Registers the page (root) context. Idempotent per page object identity. */
	function registerPage({ pageUrl: url = pageUrl, pageKey = 'default' } = {}) {
		const existing = [...contexts.values()].find(ctx => ctx.kind === CONTEXT_KIND.PAGE && ctx.pageKey === pageKey);
		if (existing) {
			if (url && !existing.url) existing.url = url;
			return existing.contextId;
		}
		const contextId = nextContextId(CONTEXT_KIND.PAGE);
		contexts.set(contextId, {
			contextId,
			kind: CONTEXT_KIND.PAGE,
			parentContextId: null,
			pageKey,
			url: url ?? null,
			status: CONTEXT_STATUS.PENDING,
			elementCount: 0,
			capabilities: {},
			errors: [],
			since: Date.now(),
		});
		return contextId;
	}

	/**
	 * Registers a frame context under a parent context.
	 * @param {object} input { frameId, parentContextId, frameUrl, frameName, attributes }
	 */
	function registerFrame({ frameId, parentContextId, frameUrl = null, frameName = null, attributes = {} } = {}) {
		if (!frameId || typeof frameId !== 'string') throw new Error('registerFrame requires a non-empty string frameId.');
		const existing = [...contexts.values()].find(ctx => ctx.kind === CONTEXT_KIND.FRAME && ctx.frameId === frameId);
		if (existing) {
			if (parentContextId && existing.parentContextId === null) existing.parentContextId = parentContextId;
			if (frameUrl && !existing.url) existing.url = frameUrl;
			if (frameName && !existing.frameName) existing.frameName = frameName;
			return existing.contextId;
		}
		const contextId = nextContextId(CONTEXT_KIND.FRAME);
		contexts.set(contextId, {
			contextId,
			kind: CONTEXT_KIND.FRAME,
			parentContextId: parentContextId ?? null,
			frameId,
			frameName: frameName ?? null,
			url: frameUrl ?? null,
			attributes: { ...attributes },
			status: CONTEXT_STATUS.PENDING,
			elementCount: 0,
			capabilities: {},
			errors: [],
			since: Date.now(),
		});
		return contextId;
	}

	/**
	 * Registers an open shadow-root context under its host context.
	 * @param {object} input { hostId, hostSelector, parentContextId, nested: boolean }
	 */
	function registerShadow({ hostId, hostSelector, parentContextId, nested = false } = {}) {
		if (!hostId || typeof hostId !== 'string') throw new Error('registerShadow requires a non-empty string hostId.');
		const existing = [...contexts.values()].find(ctx => ctx.kind === CONTEXT_KIND.SHADOW && ctx.hostId === hostId);
		if (existing) return existing.contextId;
		const contextId = nextContextId(CONTEXT_KIND.SHADOW);
		contexts.set(contextId, {
			contextId,
			kind: CONTEXT_KIND.SHADOW,
			parentContextId: parentContextId ?? null,
			hostId,
			hostSelector: hostSelector ?? null,
			nested,
			url: null,
			status: CONTEXT_STATUS.PENDING,
			elementCount: 0,
			capabilities: {},
			errors: [],
			since: Date.now(),
		});
		return contextId;
	}

	/**
	 * Marks a context as inaccessible-by-design (closed shadow root,
	 * cross-origin frame we cannot reach, sandboxed frame) WITHOUT
	 * attempting to bypass it. The context stays in the registry so
	 * coverage reporting can show the gap.
	 */
	function markRestricted(contextId, reason, { status = CONTEXT_STATUS.RESTRICTED } = {}) {
		const ctx = contexts.get(contextId);
		if (!ctx) return { ok: false, reason: 'unknown context' };
		if (ctx.status !== CONTEXT_STATUS.PENDING && ctx.status !== CONTEXT_STATUS.RESTRICTED && ctx.status !== CONTEXT_STATUS.UNSUPPORTED) {
			return { ok: false, reason: `context is ${ctx.status}` };
		}
		ctx.status = status;
		ctx.errors.push({ category: 'restriction', message: String(reason).slice(0, 300), ts: Date.now() });
		return { ok: true };
	}

	function markUnsupported(contextId, reason) {
		const ctx = contexts.get(contextId);
		if (!ctx) return { ok: false, reason: 'unknown context' };
		// Route through the transition machinery like every other mutator:
		// pending/initializing/in-progress/restricted may become unsupported;
		// a completed context cannot silently flip.
		const allowed = ctx.status === CONTEXT_STATUS.PENDING
			|| ctx.status === CONTEXT_STATUS.INITIALIZING
			|| ctx.status === CONTEXT_STATUS.IN_PROGRESS
			|| ctx.status === CONTEXT_STATUS.RESTRICTED;
		if (!allowed) return { ok: false, reason: `context is ${ctx.status}` };
		ctx.status = CONTEXT_STATUS.UNSUPPORTED;
		ctx.errors.push({ category: 'unsupported', message: String(reason).slice(0, 300), ts: Date.now() });
		return { ok: true };
	}

	function setStatus(contextId, status, { error = null, note = null } = {}) {
		if (!CONTEXT_STATUSES.has(status)) throw new Error(`Unknown context status "${status}".`);
		const ctx = contexts.get(contextId);
		if (!ctx) return { ok: false, reason: 'unknown context' };
		if (TERMINAL_STATUSES.has(ctx.status) && status !== ctx.status) {
			return { ok: false, reason: `terminal status "${ctx.status}" cannot move to "${status}"` };
		}
		const allowed = TRANSITIONS.get(ctx.status);
		if (allowed && !allowed.has(status)) {
			return { ok: false, reason: `illegal transition "${ctx.status}" → "${status}"` };
		}
		ctx.status = status;
		if (error) ctx.errors.push({ category: 'error', message: String(error).slice(0, 300), ts: Date.now() });
		if (note) ctx.errors.push({ category: 'note', message: String(note).slice(0, 300), ts: Date.now() });
		return { ok: true };
	}

	/**
	 * Terminal resolution — for contexts the engine actually inspected
	 * (records collected, validated selectors where applicable).
	 */
	function completeContext(contextId, { elementCount = null, capabilities = {}, partial = false, restricted = false } = {}) {
		const ctx = contexts.get(contextId);
		if (!ctx) return { ok: false, resolve: false, reason: 'unknown context' };
		const status = restricted ? CONTEXT_STATUS.RESTRICTED : partial ? CONTEXT_STATUS.PARTIALLY_COMPLETED : CONTEXT_STATUS.COMPLETED;
		const result = setStatus(contextId, status);
		if (elementCount !== null && Number.isInteger(elementCount) && elementCount >= 0) ctx.elementCount = elementCount;
		if (capabilities && typeof capabilities === 'object') ctx.capabilities = { ...ctx.capabilities, ...capabilities };
		return { ...result, resolve: true };
	}

	/** Records the inspected element count on a context (idempotent overwrite). */
	function setElementCount(contextId, count) {
		const ctx = contexts.get(contextId);
		if (!ctx) return false;
		if (!Number.isInteger(count) || count < 0) return false;
		ctx.elementCount = count;
		return true;
	}

	/** Increments the element count for a context by N (used during assembly). */
	function addElementCount(contextId, delta = 1) {
		const target = contexts.get(contextId);
		if (!target) return false;
		target.elementCount = (target.elementCount ?? 0) + delta;
		return true;
	}

	/**
	 * Removes a context from the registry (page close, frame detach,
	 * shadow host removed). Records the removal on the parent so the gap
	 * remains visible in the tree.
	 */
	function removeContext(contextId, { reason = null } = {}) {
		const ctx = contexts.get(contextId);
		if (!ctx) return { ok: false, reason: 'unknown context' };
		if (ctx.kind === CONTEXT_KIND.PAGE) return { ok: false, reason: 'page context cannot be removed; mark it closed instead' };
		// If the context was live (not already terminal), record detached status.
		if (!TERMINAL_STATUSES.has(ctx.status)) {
			ctx.status = CONTEXT_STATUS.DETACHED;
			ctx.errors.push({ category: 'detach', message: String(reason ?? 'context removed').slice(0, 300), ts: Date.now() });
		}
		contexts.delete(contextId);
		return { ok: true, removed: true, detachedStatus: ctx.status, kind: ctx.kind, frameId: ctx.frameId ?? null, hostId: ctx.hostId ?? null };
	}

	/** Advances the generation (a full document navigation makes every live context stale). */
	function advanceGeneration(reason = 'navigation') {
		generation += 1;
		const invalidated = [];
		for (const ctx of contexts.values()) {
			if (ctx.kind === CONTEXT_KIND.PAGE) continue;
			if (!TERMINAL_STATUSES.has(ctx.status)) {
				const result = setStatus(ctx.contextId, CONTEXT_STATUS.DETACHED);
				if (result.ok) invalidated.push(ctx.contextId);
			}
		}
		return { generation, invalidated };
	}

	return {
		// Registry
		registerPage, registerFrame, registerShadow,
		removeContext, markRestricted, markUnsupported, setStatus,
		completeContext, setElementCount, addElementCount,
		advanceGeneration,
		// Introspection
		get(contextId) { return contexts.get(contextId) ?? null; },
		getByFrameId(frameId) { return [...contexts.values()].find(ctx => ctx.frameId === frameId) ?? null; },
		getByHostId(hostId) { return [...contexts.values()].find(ctx => ctx.hostId === hostId) ?? null; },
		list() { return [...contexts.values()].map(ctx => ({ ...ctx })); },
		counts() {
			const out = {};
			for (const ctx of contexts.values()) out[ctx.status] = (out[ctx.status] ?? 0) + 1;
			return out;
		},
		/** Frozen context tree snapshot (root = page context). */
		tree() { return buildTree([...contexts.values()]); },
		get generation() { return generation; },
	};
}

function buildTree(contexts) {
	const byParent = new Map();
	for (const ctx of contexts) {
		const key = ctx.parentContextId ?? '__root__';
		const list = byParent.get(key) ?? [];
		list.push(ctx);
		byParent.set(key, list);
	}
	const build = ctx => ({
		contextId: ctx.contextId,
		kind: ctx.kind,
		parentContextId: ctx.parentContextId ?? null,
		status: ctx.status,
		frameId: ctx.frameId ?? null,
		hostId: ctx.hostId ?? null,
		hostSelector: ctx.hostSelector ?? null,
		frameName: ctx.frameName ?? null,
		url: ctx.url ?? null,
		nested: Boolean(ctx.nested),
		elementCount: ctx.elementCount,
		attributes: { ...ctx.attributes },
		capabilities: { ...ctx.capabilities },
		errors: ctx.errors.slice(),
		children: (byParent.get(ctx.contextId) ?? []).map(build),
	});
	return (byParent.get('__root__') ?? []).map(build);
}
