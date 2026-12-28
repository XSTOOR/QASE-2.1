import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { PLAYER_PILOT_CASES } from '../public/qaPlayerPilotCases.js';
import { pilotCaseFor } from '../server/qa/player/pilotCases.js';

// Read a single project's case export. Do not emit titles, URLs, user data or steps.
// A matching definition is necessary, but cannot prove an actual browser execution.
export function inventory(input) {
	const rows = Array.isArray(input) ? input : input?.testCases;
	if (!Array.isArray(rows) || (input?.total != null && input.total !== rows.length)) {
		throw new Error('Expected a complete GET /api/test-cases response or a local test-cases.json array.');
	}
	const ids = new Set();
	const matched = new Set();
	const counts = { rows: rows.length, deleted: 0, active: 0, approved: 0, generated: 0,
		withLastRunId: 0, matchingRecords: 0 };
	for (const row of rows) {
		if (row?.deleted) { counts.deleted++; continue; }
		if (typeof row?.caseNumber !== 'string' || !row.caseNumber.trim() || ids.has(row.caseNumber)
			|| !Array.isArray(row.tags) || !row.tags.every(tag => typeof tag === 'string')) {
			throw new Error('Expected unique active QASE case numbers and a tag array for each case.');
		}
		ids.add(row.caseNumber);
		counts.active++;
		if (row.reviewStatus === 'approved') counts.approved++;
		if (row.generation) counts.generated++;
		if (row.lastExecution?.runId) counts.withLastRunId++;
		const definition = pilotCaseFor(row)?.definition;
		if (!definition) continue;
		counts.matchingRecords++;
		matched.add(definition.id);
	}
	return { ...counts, distinctReviewedWorkflows: matched.size, matchedIds: [...matched].sort() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const file = process.argv[2];
	const definitions = PLAYER_PILOT_CASES.map(({ id, revision, steps }) => ({ id, revision, steps: steps.length }));
	try {
		let store = null;
		if (file) {
			const text = await readFile(file, 'utf8');
			let input;
			try { input = JSON.parse(text.replace(/^\uFEFF/, '')); }
			catch { throw new Error('Expected a valid JSON case export.'); }
			store = inventory(input);
		}
		console.log(JSON.stringify({ definitions, store, execution: 'Not tested by this read-only inventory.' }, null, 2));
	} catch (error) {
		console.error(error.code ? 'Cannot read the case export.' : error.message);
		process.exitCode = 1;
	}
}
