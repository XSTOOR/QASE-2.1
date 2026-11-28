/**
 * Phase 11 B (#21821): two-run dedupe through the engine's publish logic.
 * The full engine needs a browser; here we exercise the exact publish-path
 * classification + dedupe code the engine runs (same calls, same order) via
 * a minimal harness, then verify the aggregate counts one defect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { classifyFinding, severityFloor } from './classify.js';
import { matchFinding, linkFinding, appendOccurrence } from './dedupe.js';
import { aggregateSessionFindings } from '../store.js';

/** The exact classification + dedupe block the engine runs per promoted finding. */
function publishFinding(item, { priorFindings = [], priorBugs = [], runStore, session, observation }) {
	const finding = {
		id: randomUUID(), ts: Date.now(), title: item.title, severity: item.severity, category: item.category, url: item.url,
		steps: item.steps ?? [], expected: item.expected, actual: item.actual, evidence: 'evidence', status: 'open', statusTs: Date.now(),
		fingerprint: item.fingerprint, verification: item.verification, selector: item.selector, source: 'detector', detector: item.detector,
		dedupe: undefined, detection: undefined, processingStatus: undefined
	};
	const classified = classifyFinding(finding, { targetReachable: observation?.targetReachable, viewports: 1 });
	finding.detection = { confidenceClass: classified.confidenceClass, severityRationale: classified.severityRationale, classifiedAt: Date.now() };
	finding.processingStatus = classified.processingStatus;
	const floor = severityFloor({ confidenceClass: classified.confidenceClass, workaround: classified.severityRationale.workaround, category: finding.category });
	if (floor) finding.severity = floor;

	const match = priorFindings.length || priorBugs.length ? matchFinding(finding, { findings: priorFindings, bugs: priorBugs }) : { status: 'new', matches: [] };
	if (match.status === 'confirmed_duplicate') {
		const best = match.matches[0];
		const { occurrence, patch } = linkFinding({ ...finding, runId: session.id }, { id: best.id }, best);
		Object.assign(finding, patch);
		runStore.linked.push({ originalId: best.id, originalRunId: best.runId, occurrence, session });
	} else if (match.status !== 'new') {
		finding.dedupe = { status: match.status, matches: match.matches, originalId: match.matches[0].id, matchScore: match.matches[0].matchScore, linkedAt: Date.now() };
		if (match.status === 'potential_duplicate') finding.processingStatus = 'pending_review';
	}
	return finding;
}

test('two runs over the same seeded defect: second finding links to the first, aggregate counts once', () => {
	const linked = [];
	const runStore = { linked };
	const run1 = { id: 'r1', mode: 'qa', title: 'run 1', status: 'done', ownerUserId: 'u1', targetUrl: 'https://app.test', findings: [] };
	const run2 = { id: 'r2', mode: 'qa', title: 'run 2', status: 'done', ownerUserId: 'u1', targetUrl: 'https://app.test', findings: [] };

	const defect = {
		detector: 'motion.dead_control', category: 'functional', severity: 'medium', confidence: 0.8, fingerprint: 'fpA',
		title: '"Menu" does nothing when clicked', url: 'https://app.test/', selector: '#menu',
		expected: 'Clicking responds.', actual: 'Clicking #menu produced no visible change, no DOM update, no navigation and no request.',
		verification: { probability: 0.85, by: 'jev', reason: 'confirmed no response' }
	};

	// Run 1: no priors → new finding, classified.
	const first = publishFinding(defect, { runStore, session: run1, observation: { targetReachable: true } });
	run1.findings.push(first);
	assert.equal(first.detection.confidenceClass, 'verified_defect');
	assert.equal(first.dedupe, undefined);

	// Run 2: the aggregate of run 1 is the prior list (this is what the engine
	// receives via priorFindings).
	const priorRows = aggregateSessionFindings([run1], { ownerUserId: 'u1' });
	const second = publishFinding(defect, { priorFindings: priorRows, runStore, session: run2, observation: { targetReachable: true } });
	run2.findings.push(second);

	// The second run's finding is a confirmed duplicate linked to the first.
	assert.equal(second.dedupe.status, 'confirmed_duplicate');
	assert.equal(second.dedupe.originalId, first.id);
	// The original gains the occurrence (linkOccurrence's job):
	assert.equal(linked.length, 1);
	assert.equal(linked[0].originalId, first.id);
	const updatedOriginal = appendOccurrence(run1.findings[0], linked[0].occurrence);
	run1.findings[0] = updatedOriginal;

	// Aggregate across both runs: ONE row for this defect, occurrences ≥2.
	const rows = aggregateSessionFindings([run1, run2], { ownerUserId: 'u1' });
	assert.equal(rows.filter(row => row.title.includes('Menu')).length, 1);
	assert.ok(rows.find(row => row.title.includes('Menu')).occurrences >= 2);
});

test('a bug created from the finding suppresses re-creation (confirmed duplicate to the bug)', () => {
	const linked = [];
	const runStore = { linked };
	const run1 = { id: 'r1', mode: 'qa', title: 'run 1', status: 'done', ownerUserId: 'u1', targetUrl: 'https://app.test', findings: [] };
	const defect = {
		detector: 'page.text_overlap', category: 'layout', severity: 'medium', confidence: 0.8, fingerprint: 'fpB',
		title: 'Two prices overlap on /pricing', url: 'https://app.test/pricing', selector: '.price',
		expected: 'Prices readable.', actual: 'The two plan prices overlap.',
		verification: { probability: 0.9, by: 'jev' }
	};
	const first = publishFinding(defect, { runStore, session: run1, observation: { targetReachable: true } });
	run1.findings.push(first);

	// The finding was promoted to a bug (Phase 11 D flow: bug carries the fingerprint).
	const bug = { id: 'BUG-2001', bugNumber: 'BUG-2001', fingerprint: 'fpB', title: 'Prices overlap on /pricing', category: 'layout', url: 'https://app.test/pricing', actual: 'two plan prices overlap' };
	const run2 = { id: 'r2', mode: 'qa', title: 'run 2', status: 'done', ownerUserId: 'u1', targetUrl: 'https://app.test', findings: [] };
	const second = publishFinding(defect, { priorBugs: [bug], runStore, session: run2, observation: { targetReachable: true } });
	run2.findings.push(second);

	assert.equal(second.dedupe.status, 'confirmed_duplicate');
	assert.equal(second.dedupe.bugNumber, 'BUG-2001');
	assert.equal(second.dedupe.originalKind, 'bug');
});

test('environment blip run: findings classify environment_issue, not verified_defect', () => {
	const linked = [];
	const runStore = { linked };
	const run = { id: 'r9', mode: 'qa', title: 'run 9', status: 'done', ownerUserId: 'u1', targetUrl: 'https://app.test', findings: [] };
	const networkish = {
		detector: 'page.http_error_page', category: 'network', severity: 'high', confidence: 0.9, fingerprint: 'fpC',
		title: '/api/orders returns 500', url: 'https://app.test/orders', selector: undefined,
		expected: 'Page loads.', actual: 'HTTP 500.', verification: { probability: 0.95, by: 'jev' }
	};
	const finding = publishFinding(networkish, { runStore, session: run, observation: { targetReachable: false } });
	assert.equal(finding.detection.confidenceClass, 'environment_issue');
});

test('classification failure is fail-soft: the finding still publishes without labels', () => {
	// A finding with a broken verification shape must not throw.
	const broken = publishFinding({
		detector: 'x', category: 'functional', severity: 'low', confidence: 0.5, fingerprint: undefined,
		title: 't', url: 'u', expected: 'e', actual: 'a', verification: { probability: 'not-a-number' }
	}, { runStore: { linked: [] }, session: { id: 'rx' }, observation: {} });
	assert.ok(broken.id);
	assert.ok(broken.detection);
});
