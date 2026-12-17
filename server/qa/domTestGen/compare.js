/**
 * Phase 11 Edge (#24933) · compare-with-existing helper.
 *
 * Shared by the REST route (GET /api/test-cases/generate/batch/:batchId/
 * compare/:index) and the tests: side-by-side comparison data for one staged
 * item against its duplicate matches in the existing test-case store.
 *
 * HONESTY CONTRACT: the staged record and the existing store records are
 * returned verbatim — never merged, never "resolved" into one. A match that
 * no longer exists in the store is reported by absence, not invented.
 */
import { batchView } from './staging.js';

/**
 * Build the comparison view for one staged item.
 * @param {object} input { staging, testCases, batchId, index }
 * @returns {{ ok: true, index, staged, duplicate, existing } | { ok: false, error, status }}
 */
export async function compareStagedItem({ staging, testCases, batchId, index }) {
	const batch = staging?.getBatch?.(batchId) ?? null;
	if (!batch) return { ok: false, status: 404, error: 'Unknown or expired preview batch.' };
	const items = batch.items ?? [];
	const itemIndex = Number(index);
	const item = items.find(entry => entry.index === itemIndex) ?? null;
	if (!item) return { ok: false, status: 404, error: `No staged item at index ${itemIndex}.` };

	const duplicate = item.meta?.duplicate ?? item.duplicate ?? null;
	const matches = Array.isArray(duplicate?.matches) ? duplicate.matches.filter(m => typeof m === 'string') : [];
	if (!matches.length) {
		return { ok: false, status: 409, error: 'This item has no duplicate match to compare with.' };
	}

	const existing = [];
	if (testCases?.get) {
		for (const caseNumber of matches.slice(0, 5)) {
			const record = await testCases.get(caseNumber).catch(() => null);
			if (record) existing.push(record);
		}
	}
	const view = batchView(batch);
	return {
		ok: true,
		index: itemIndex,
		staged: {
			title: item.record?.title ?? null,
			steps: item.record?.steps ?? [],
			expected: item.record?.expected ?? null,
			priority: item.record?.priority ?? null,
			category: item.record?.category ?? null,
			selector: item.record?.selector ?? null,
		},
		duplicate: { kind: duplicate.kind ?? null, similarity: duplicate.similarity ?? null, classification: duplicate.classification ?? null },
		existing,
		scope: view?.scope ?? batch.scope ?? null,
	};
}
