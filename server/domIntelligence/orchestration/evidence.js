/**
 * DOM Intelligence — Phase 12: evidence coordination (#22122).
 *
 * Shared per-execution evidence budget on top of the EXISTING artifact
 * store (no second storage system):
 *   - budget: maxArtifacts, maxBytes per execution; when the budget is
 *     hit, capture requests are rejected with an honest reason (never a
 *     silent drop)
 *   - dedupe: identical bytes (same SHA-256) are recorded once — repeated
 *     requests return the SAME artifact id
 *   - association: every artifact carries executionId/moduleId/run ids
 *     and an optional findingRef, so evidence links back to the finding
 *     it supports
 *   - redaction: the artifact store's existing redaction is authoritative
 *     for content; here we only guard METADATA strings (titles, refs)
 */
import { createHash } from 'node:crypto';

export const EVIDENCE_VERSION = '1.0.0';

export const DEFAULT_EVIDENCE_BUDGET = Object.freeze({ maxArtifacts: 60, maxBytes: 24 * 1024 * 1024 });

function redactMeta(value, redact) {
	if (!redact || typeof value !== 'string') return value;
	return redact(value);
}

export function createEvidenceManager({ store, executionId, projectId, testRunId, runId, budget = {}, redact = null } = {}) {
	const limits = { ...DEFAULT_EVIDENCE_BUDGET, ...budget };
	const byHash = new Map();
	const artifacts = [];
	let bytes = 0;
	let rejected = 0;

	async function save({ moduleId, bytes: rawBytes, data, contentType, title, findingRef, kind }, write) {
		if (typeof rawBytes !== 'number' || rawBytes < 0) return { ok: false, error: 'evidence save requires byte size' };
		if (artifacts.length >= limits.maxArtifacts) {
			rejected++;
			return { ok: false, error: `evidence budget reached (${limits.maxArtifacts} artifacts)` };
		}
		if (bytes + rawBytes > limits.maxBytes) {
			rejected++;
			return { ok: false, error: `evidence byte budget reached (${limits.maxBytes} bytes)` };
		}
		const digest = createHash('sha256').update(data ?? Buffer.alloc(0)).digest('hex');
		const existing = byHash.get(digest);
		if (existing) {
			return { ok: true, artifactId: existing.artifactId, duplicate: true };
		}
		let artifactId = null;
		if (typeof write === 'function') {
			// DOM-E2E-023 (Prompt B Phase B5): an evidence WRITE failure must
			// never be reported as persisted. When the artifact store throws
			// (or returns no id), the save is refused with the honest reason —
			// the caller records the failure, the artifact is not counted.
			let written = null;
			try {
				written = await write();
			} catch (error) {
				return { ok: false, error: `evidence write failed: ${String(error?.message ?? error).slice(0, 200)}` };
			}
			if (written?.artifactId) artifactId = written.artifactId;
			else return { ok: false, error: 'evidence write produced no artifact id — not persisted' };
		}
		const record = {
			artifactId: artifactId ?? `ART-${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
			executionId,
			projectId,
			testRunId,
			runId,
			moduleId: moduleId ?? null,
			kind: kind ?? 'screenshot',
			contentType: contentType ?? 'image/png',
			title: redactMeta(title, redact),
			findingRef: findingRef ?? null,
			bytes: rawBytes,
			sha256: digest,
			savedAt: Date.now(),
		};
		byHash.set(digest, record);
		artifacts.push(record);
		bytes += rawBytes;
		return { ok: true, artifactId: record.artifactId, duplicate: false };
	}

	return {
		version: EVIDENCE_VERSION,
		save,
		forModule: moduleId => artifacts.filter(a => a.moduleId === moduleId),
		forFinding: findingRef => artifacts.filter(a => a.findingRef === findingRef),
		list: () => [...artifacts],
		stats() {
			return { version: EVIDENCE_VERSION, artifacts: artifacts.length, bytes, deduped: byHash.size - artifacts.length === 0 ? byHash.size - artifacts.length : 0, unique: byHash.size, rejected, limits };
		},
	};
}
