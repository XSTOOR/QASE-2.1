import { PLAYER_PILOT_CASES, playerPilotTag } from '../../../public/qaPlayerPilotCases.js';
import { pilotCaseFor } from './pilotCases.js';

export const OPTIONAL_CASE_LIMIT = 12;

// Only the Player schedules work. The shortlist supplies optional references
// while the requested scope stays authoritative.
export async function selectReviewedCases({ cases, launchPlan, session, observations, stopped = () => false }) {
	const requiredChecks = [...launchPlan.checks];
	const requiredCase = session.testCaseId ?? session.testCaseSnapshot?.caseNumber;
	const required = requiredCase ? pilotCaseFor(session.testCaseSnapshot)?.result : undefined;
	const selection = { requiredChecks, ...(requiredCase ? { requiredCase } : {}), candidates: [] };
	const finish = status => ({ ...selection, status });
	if (stopped()) return finish('stopped');
	if (session.hybrid?.allowWrites || session.qaAuth?.authorized || session.hybrid?.signedIn || session.hybrid?.loginWall) return finish('outside_pilot');
	const view = launchPlan.views[0];
	const eligiblePages = observations.filter(page => page.viewKey === view?.key && page.public && !page.blocked
		&& page.status >= 200 && page.status < 300 && page.features.length);
	if (!eligiblePages.length) return finish('no_observation');
	const features = new Map();
	for (const page of eligiblePages) {
		for (const key of page.features) if (!features.has(key)) features.set(key, page);
	}
	const definitions = PLAYER_PILOT_CASES.filter(definition =>
		features.has(definition.feature) && definition.checks.every(check => requiredChecks.includes(check)));
	if (!definitions.length) return finish('outside_scope');
	if (!cases?.list) return finish('unavailable');
	const environmentId = session.environmentId;
	const records = await cases.list({
		anyTags: definitions.map(playerPilotTag), reviewStatus: 'approved',
		...(environmentId ? { environmentId } : {})
	});
	if (stopped()) return finish('stopped');
	const approved = new Map();
	for (const record of records) {
		if (!record?.caseNumber || record.deleted || record.generation || record.reviewStatus !== 'approved') continue;
		if ((environmentId || record.environmentIds?.length) && !record.environmentIds?.includes(environmentId)) continue;
		const pilot = pilotCaseFor(record);
		if (!pilot?.definition || !definitions.includes(pilot.definition)) continue;
		const { definition, result } = pilot;
		const page = features.get(definition.feature);
		// A later eligible page stays bound to its own observation.
		const entry = { caseNumber: record.caseNumber, pilotId: definition.id, revision: definition.revision,
			recordRevision: result.recordRevision, feature: definition.feature, viewKey: page.viewKey, pageId: page.pageId };
		const existing = approved.get(definition.id);
		if (!existing || record.caseNumber === requiredCase || (existing.caseNumber !== requiredCase && record.caseNumber < existing.caseNumber)) {
			approved.set(definition.id, entry);
		}
	}
	for (const definition of definitions) {
		const entry = approved.get(definition.id);
		if (!entry) continue;
		if (entry.caseNumber === requiredCase || definition.id === required?.pilotId) {
			if (entry.caseNumber === requiredCase && entry.recordRevision === required?.recordRevision) selection.requiredBinding = entry;
		} else if (selection.candidates.length < OPTIONAL_CASE_LIMIT) selection.candidates.push(entry);
	}
	return finish('selected');
}
