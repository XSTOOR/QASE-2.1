/**
 * Safari DOM Intelligence Engine — Phase 04 · Structured inspection report
 * service (ticket #23656, §3 of 3).
 *
 * Assembles the §2.9-hierarchy-shaped structured JSON report from Phase 04
 * component outputs: document relationships, shadow inspection, frame
 * inspection results, navigation history, change ledger, restrictions, and
 * per-frame element counts. Honest by construction: no section is
 * fabricated; missing inputs render as honest empty/null sections.
 *
 * HONESTY: unit tests run against LABELED FAKES. Live Safari validation
 * deferred (deviation authorized 2026-12-08).
 */

import { buildDocumentRelationships, renderRelationshipTree } from './documentRelationships.js';

export function createInspectionReport({
	inspectionId = null,
	documentUrl = null,
	extractedAt = null,
	shadowInspection = null,
	frameRegistrySummary = null,
	frameInspection = null,
	navigation = null,
	changes = null,
	relationships = null,
	restrictions = [],
	now = () => new Date().toISOString()
} = {}) {
	// Relationship model: supplied pre-built OR assembled from the parts.
	const model = relationships ?? buildDocumentRelationships({
		mainDocumentUrl: documentUrl,
		frameResults: frameInspection?.frames ?? [],
		shadowHosts: shadowInspection?.hosts ?? []
	});

	const executed = Boolean(
		(shadowInspection && (shadowInspection.hosts?.length || shadowInspection.closedBoundaryHosts?.length))
		|| (frameInspection?.frames?.length)
		|| (navigation?.eventCount)
		|| (changes?.eventCount)
	);

	return {
		reportVersion: 1,
		inspectionId,
		generatedAt: now(),
		documentUrl,
		extractedAt,
		executed,
		hierarchy: {
			rootId: model.rootId,
			nodeCount: model.nodeCount,
			truncated: model.truncated,
			danglingReferences: model.danglingReferences,
			tree: renderRelationshipTree(model),
			nodes: model.nodes
		},
		shadowDom: shadowInspection
			? {
				hosts: shadowInspection.hosts ?? [],
				closedBoundaries: shadowInspection.closedBoundaryHosts ?? [],
				summary: shadowInspection.summary ?? null
			}
			: { hosts: [], closedBoundaries: [], summary: null },
		frames: frameInspection
			? {
				results: frameInspection.frames ?? [],
				summary: frameInspection.summary ?? null,
				registrySummary: frameRegistrySummary ?? null
			}
			: { results: [], summary: null, registrySummary: null },
		navigation: navigation ?? { initialUrl: null, finalUrl: null, eventCount: 0, events: [], limitations: [] },
		changes: changes ?? { eventCount: 0, counts: {} },
		restrictions: [...restrictions],
	};
}
