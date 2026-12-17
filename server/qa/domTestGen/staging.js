/**
 * Phase 11 Safari (#23426) · Preview-before-save staging.
 *
 * A generation request with preview:true produces a STAGED batch that is
 * returned to the reviewer WITHOUT persisting anything to test_cases.
 * Reviewer decisions (approve/reject/edit) are collected on the staged
 * records; ONLY approved records are then persisted via the existing
 * persistGeneratedCases path. No auto-approval, no auto-execution, never
 * auto-delete/merge of duplicates.
 *
 * Unified review vocabulary (one ladder, everywhere):
 *   pending_review → approved | rejected | needs_modification |
 *   needs_clarification | duplicate_detected → saved_to_qase (persisted only)
 */

export const STAGING_VERSION = '1.0.0';

export const REVIEW_STATUSES = Object.freeze([
	'pending_review',
	'approved',
	'rejected',
	'needs_modification',
	'needs_clarification',
	'duplicate_detected',
	'saved_to_qase',
]);

/** In-memory staged batches, bounded; TTL eviction on access. */
const MAX_BATCHES = 20;
const BATCH_TTL_MS = 30 * 60 * 1000;

const batches = new Map();

export function createGenerationStaging({ logger = () => {} } = {}) {
	function evictExpired() {
		const now = Date.now();
		for (const [id, batch] of batches) {
			if (now - batch.createdAt > BATCH_TTL_MS) batches.delete(id);
		}
		while (batches.size > MAX_BATCHES) {
			// Oldest first.
			const oldest = [...batches.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
			if (!oldest) break;
			batches.delete(oldest[0]);
		}
	}

	/**
	 * Stage a generated batch. cases: the service's result.cases records
	 * (already schema-validated). duplicates: the againstExisting reports
	 * keyed by index.
	 */
	function stageBatch({ runId, session, cases, duplicates = [], workflowRisk = null, scope = null }) {
		evictExpired();
		const batchId = `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const staged = (Array.isArray(cases) ? cases : []).slice(0, 40).map((record, index) => {
			const dup = (Array.isArray(duplicates) ? duplicates : []).find(d => d?.index === index);
			const reviewStatus = dup && dup.kind === 'Exact Duplicate'
				? 'duplicate_detected'
				: 'pending_review';
			return {
				batchId,
				index,
				// The reviewer-editable fields (everything else is stamped at
				// save time from the ORIGINAL record so edits stay bounded).
				record: {
					title: record.title,
					preconditions: record.preconditions ?? [],
					steps: record.steps ?? [],
					testData: record.testData ?? null,
					expected: record.expected ?? null,
					priority: record.priority,
					category: record.category,
					browserScope: record.browserScope ?? null,
				},
				// Read-only metadata for the review UI.
				meta: {
					duplicate: dup ? { kind: dup.kind, matches: dup.matches ?? [], similarity: dup.similarity ?? null } : null,
					generation: record.generation ?? null,
					generationSource: record.generationSource ?? null,
					assumptionNotes: record.assumptionNotes ?? [],
					riskHint: record.riskHint ?? null,
					elementId: record.elementId ?? null,
					selector: record.selector ?? null,
				},
				reviewStatus,
				reviewer: null,
				reviewedAt: null,
				edit: null,
			};
		});
		batches.set(batchId, {
			id: batchId,
			runId: runId ?? null,
			sessionId: session?.id ?? null,
			projectId: session?.projectId ?? null,
			createdAt: Date.now(),
			workflowRisk: workflowRisk ?? null,
			scope: scope ?? null,
			items: staged,
			saved: false,
		});
		return { batchId, count: staged.length };
	}

	function getBatch(batchId) {
		evictExpired();
		return batches.get(batchId) ?? null;
	}

	/**
	 * Apply a reviewer decision (and optional edits) to one staged item.
	 * Edits are bounded: title ≤300, steps ≤50 entries ≤1000 chars, expected
	 * text ≤4000, priority within the enum.
	 */
	function reviewItem({ batchId, index, decision, reviewer, edits = null }) {
		const batch = batches.get(batchId);
		if (!batch) return { ok: false, error: 'Unknown or expired batch.' };
		if (batch.saved) return { ok: false, error: 'This batch was already saved; decisions are closed.' };
		const item = batch.items.find(entry => entry.index === Number(index));
		if (!item) return { ok: false, error: `No staged item at index ${index}.` };
		if (item.reviewStatus === 'saved_to_qase') return { ok: false, error: 'This item was already saved.' };
		if (item.reviewStatus === 'duplicate_detected' && decision === 'approved') {
			return { ok: false, error: 'Exact-duplicate items cannot be approved; the existing case stands.' };
		}
		if (!['approved', 'rejected', 'needs_modification', 'needs_clarification'].includes(decision)) {
			return { ok: false, error: `Unknown decision: ${decision}.` };
		}
		if (edits && typeof edits === 'object') {
			const edit = {};
			if (typeof edits.title === 'string' && edits.title.trim()) edit.title = edits.title.trim().slice(0, 300);
			if (Array.isArray(edits.steps)) {
				const steps = edits.steps.map(s => String(s ?? '').trim().slice(0, 1000)).filter(Boolean).slice(0, 50);
				if (steps.length) edit.steps = steps;
			}
			if (edits.expected && typeof edits.expected.text === 'string') {
				edit.expected = { ...item.record.expected, text: edits.expected.text.slice(0, 4000) };
			}
			if (['critical', 'high', 'medium', 'low'].includes(edits.priority)) edit.priority = edits.priority;
			if (typeof edits.testData === 'string') edit.testData = edits.testData.slice(0, 1000);
			item.edit = { ...item.edit, ...edit };
		}
		item.reviewStatus = decision;
		item.reviewer = reviewer ? String(reviewer).slice(0, 120) : null;
		item.reviewedAt = new Date().toISOString();
		return { ok: true, item };
	}

	/** Bulk decision across all pending items (exact duplicates untouched). */
	function bulkReview({ batchId, decision, reviewer }) {
		const batch = batches.get(batchId);
		if (!batch) return { ok: false, error: 'Unknown or expired batch.' };
		let applied = 0;
		for (const item of batch.items) {
			if (item.reviewStatus !== 'pending_review') continue;
			const result = reviewItem({ batchId, index: item.index, decision, reviewer });
			if (result.ok) applied++;
		}
		return { ok: true, applied };
	}

	/**
	 * Materialize the APPROVED items back into service records for
	 * persistence: original records with edits applied. Returns [] when
	 * nothing is approved — persisting nothing is a legal outcome.
	 */
	function approvedRecords(batchId) {
		const batch = batches.get(batchId);
		if (!batch) return null;
		return batch.items
			.filter(item => item.reviewStatus === 'approved')
			.map(item => ({ ...item.originalRecord, ...(item.edit ?? {}) }));
	}

	/** Remove the batch from staging (after save or explicit discard). */
	function dropBatch(batchId) {
		return batches.delete(batchId);
	}

	/** The original service records are attached at stage time (not exposed
	 *  to the client — the reviewer surface is the bounded record + meta). */
	function attachOriginals(batchId, records) {
		const batch = batches.get(batchId);
		if (!batch) return false;
		batch.items.forEach((item, i) => {
			item.originalRecord = records?.[item.index] ?? records?.[i] ?? null;
		});
		return true;
	}

	return {
		stageBatch,
		getBatch,
		reviewItem,
		bulkReview,
		approvedRecords,
		attachOriginals,
		dropBatch,
		stats: () => ({ version: STAGING_VERSION, batches: batches.size, maxBatches: MAX_BATCHES, ttlMs: BATCH_TTL_MS }),
	};
}

/** Serialize a batch for the client (originals stripped, bounded). */
export function batchView(batch) {
	if (!batch) return null;
	return {
		batchId: batch.id,
		runId: batch.runId,
		projectId: batch.projectId,
		createdAt: batch.createdAt,
		saved: batch.saved === true,
		workflowRisk: batch.workflowRisk,
		scope: batch.scope,
		counts: {
			total: batch.items.length,
			pending: batch.items.filter(i => i.reviewStatus === 'pending_review').length,
			approved: batch.items.filter(i => i.reviewStatus === 'approved').length,
			rejected: batch.items.filter(i => i.reviewStatus === 'rejected').length,
			duplicates: batch.items.filter(i => i.reviewStatus === 'duplicate_detected').length,
		},
		items: batch.items.map(item => ({
			index: item.index,
			reviewStatus: item.reviewStatus,
			reviewer: item.reviewer,
			reviewedAt: item.reviewedAt,
			record: item.record,
			meta: item.meta,
			edit: item.edit,
		})),
	};
}
