/**
 * Edge orchestration page-interaction lock (PROMPT A §6.4, ticket #24972).
 *
 * An async FIFO mutex with owner module id + purpose + timeout.
 * Read-only DOM inspections run lock-free; page-changing operations
 * (navigation, interaction, snapshot capture) acquire the lock. Starvation-
 * free FIFO ordering; every acquisition/release logged; dead-owner
 * reclamation via the health check.
 */
export const EDGE_PAGE_LOCK_VERSION = '1.0.0';

const DEFAULT_TIMEOUT_MS = 30000;

export function createEdgePageLock(options = {}) {
	const log = options.log ?? (() => {});
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const healthCheck = options.healthCheck ?? (() => true);

	const queue = []; // FIFO: { moduleId, purpose, resolve, reject, timer }
	let owner = null; // { moduleId, purpose, acquiredAt }
	const history = [];

	function ownerAlive() {
		if (!owner) return false;
		try {
			return healthCheck() === true;
		} catch {
			return false;
		}
	}

	function releaseOwner(dead = false) {
		if (!owner) return;
		const entry = owner;
		owner = null;
		const heldMs = Date.now() - entry.acquiredAt;
		history.push({ ...entry, releasedAt: new Date().toISOString(), heldMs, dead });
		log({ event: 'page-lock-released', moduleId: entry.moduleId, purpose: entry.purpose, heldMs, dead });
		promoteNext();
	}

	function promoteNext() {
		while (queue.length) {
			const next = queue.shift();
			if (!ownerAlive() && owner) continue; // safety; owner null below
			owner = { moduleId: next.moduleId, purpose: next.purpose, acquiredAt: Date.now() };
			clearTimeout(next.timer);
			log({ event: 'page-lock-acquired', moduleId: next.moduleId, purpose: next.purpose, waitedMs: Date.now() - next.enqueuedAt });
			next.resolve();
			return;
		}
	}

	return {
		version: EDGE_PAGE_LOCK_VERSION,

		/** Acquire the lock; FIFO; rejects on timeout. */
		acquire(moduleId, purpose = 'page-changing operation') {
			return new Promise((resolve, reject) => {
				const entry = {
					moduleId, purpose, resolve, reject,
					enqueuedAt: Date.now(),
					timer: setTimeout(() => {
						const idx = queue.indexOf(entry);
						if (idx >= 0) queue.splice(idx, 1);
						reject(new Error(`page lock acquisition timed out after ${timeoutMs}ms (module ${moduleId}, purpose '${purpose}')`));
					}, timeoutMs),
				};
				if (!owner) {
					queue.push(entry);
					// Dead-owner reclamation before promoting.
					if (owner === null) {
						owner = { moduleId, purpose, acquiredAt: Date.now() };
						clearTimeout(entry.timer);
						queue.pop();
						log({ event: 'page-lock-acquired', moduleId, purpose, waitedMs: 0 });
						resolve();
						return;
					}
				}
				queue.push(entry);
			});
		},

		/** Release (idempotent; a release by a non-owner is recorded, not fatal). */
		release(moduleId) {
			if (!owner) {
				log({ event: 'page-lock-release-ignored', moduleId, reason: 'lock not held' });
				return { released: false };
			}
			if (owner.moduleId !== moduleId) {
				log({ event: 'page-lock-release-ignored', moduleId, reason: `lock held by ${owner.moduleId}` });
				return { released: false, heldBy: owner.moduleId };
			}
			releaseOwner();
			return { released: true };
		},

		/**
		 * Run fn while holding the lock. Read-only operations skip the lock
		 * entirely (readOnly: true) — only page-changing work serializes.
		 */
		async withPageLock(moduleId, fn, { purpose = 'page-changing operation', readOnly = false } = {}) {
			if (readOnly) {
				log({ event: 'page-lock-bypassed', moduleId, reason: 'read-only inspection' });
				return fn();
			}
			await this.acquire(moduleId, purpose);
			try {
				return await fn();
			} finally {
				this.release(moduleId);
			}
		},

		/** Current owner (for diagnostics). */
		currentOwner() {
			return owner ? { ...owner } : null;
		},

		/** Dead-owner reclamation: called by the session health check. */
		reclaimIfDead() {
			if (owner && !ownerAlive()) {
				log({ event: 'page-lock-owner-dead', moduleId: owner.moduleId, reason: 'health check failed' });
				releaseOwner(true);
				return true;
			}
			return false;
		},

		queueLength() {
			return queue.length;
		},

		history() {
			return history.slice();
		},

		/** Test/introspection helper: true when no owner and empty queue. */
		idle() {
			return !owner && queue.length === 0;
		},

		/** Drain: reject all waiters (session teardown). */
		drain(reason = 'session closed') {
			while (queue.length) {
				const next = queue.shift();
				clearTimeout(next.timer);
				next.reject(new Error(`page lock drained: ${reason}`));
			}
			if (owner) releaseOwner(true);
		},
	};
}
