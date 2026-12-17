/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 S4 (#23503).
 *
 * Safari-compatibility defect detection from cross-browser sub-executions
 * and the engine dimension. CONSUMES recorded evidence — it never launches
 * browsers:
 *
 *   - session.crossBrowser.subExecutions: per-engine rows with status/
 *     reason (blocked engines are CAPABILITY findings, not defects —
 *     six-way: browser_environment_issue or inspection_limitation)
 *   - findings carrying the engine/engines dimension (Phase XB1): an issue
 *     seen on ONE engine but not others is a compatibility candidate;
 *     an issue seen on ALL engines is a cross-engine defect, not compat
 *
 * The governing honest-rule: a failed sub-execution, an unavailable engine,
 * or a rendering difference never becomes an application defect. A compat
 * CANDIDATE requires an engine-scoped verified finding.
 */
import { candidate } from '../../qa/findings.js';

export const SAFARI_COMPAT_VERSION = '1.0.0';

/**
 * Six-way classification of a cross-browser sub-execution row.
 */
export function classifySubExecution(sub) {
	const status = String(sub?.status ?? '').toLowerCase();
	switch (status) {
		case 'completed': return { outcome: 'expected_behavior', reason: 'Sub-execution completed — no compatibility signal on its own.' };
		case 'failed': return { outcome: 'browser_environment_issue', reason: `Cross-browser sub-execution failed (${sub?.reason ?? 'engine error'}) — environment, not an application defect.` };
		case 'blocked': return { outcome: 'browser_environment_issue', reason: `Engine unavailable: ${sub?.reason ?? 'engine not available on this server'}. A blocked engine is a capability limitation, never an application defect.` };
		case 'running': return { outcome: 'insufficient_evidence', reason: 'Sub-execution still running.' };
		case 'skipped': return { outcome: 'inspection_limitation', reason: 'Sub-execution skipped — no evidence collected.' };
		default: return { outcome: 'insufficient_evidence', reason: `Unknown sub-execution status "${sub?.status}" — recorded, never guessed.` };
	}
}

/**
 * Builds Safari-compatibility candidates from the session's findings with
 * the engine dimension. A finding that is verified on ONE engine and absent
 * on at least one other executed engine is a compat candidate; findings on
 * all engines route to the engine-insensitive path (the spine's normal
 * correlation); blocked/failed engines never count as "not seen".
 *
 * @param {Array} findings   session.findings with engine dimension
 * @param {object} context   { executedEngines: string[], blockedEngines: string[], pageUrl, runId }
 */
export function compatFindingsToCandidates(findings = [], { executedEngines = [], blockedEngines = [], pageUrl = null, runId = null } = {}) {
	const executed = new Set(executedEngines.filter(Boolean));
	const blocked = new Set(blockedEngines.filter(Boolean));
	const candidates = [];
	const observations = [];
	for (const finding of Array.isArray(findings) ? findings : []) {
		const engine = finding?.engine ?? null;
		const engines = Array.isArray(finding?.engines) ? finding.engines : [];
		const scope = new Set([engine, ...engines].filter(Boolean));
		// Need at least one engine the finding is scoped to, plus at least
		// one executed engine it is NOT scoped to, for a compat signal.
		const unseenOn = [...executed].filter(e => !scope.has(e) && !blocked.has(e));
		if (!scope.size) {
			observations.push({ findingId: finding?.id, reason: 'Finding carries no engine scope — cannot evaluate Safari-compatibility (never guessed).' });
			continue;
		}
		if (unseenOn.length === 0) {
			observations.push({ findingId: finding?.id, reason: 'Issue present on every executed engine — engine-insensitive, not a compatibility candidate.' });
			continue;
		}
		// Verified on a scoped engine and absent on at least one executed
		// engine → compatibility candidate.
		const verified = finding?.reviewRouting?.verification?.outcome === 'verified_defect';
		const kind = verified ? 'safari-compatibility' : 'compatibility-observation';
		if (!verified) {
			observations.push({ findingId: finding?.id, engine, reason: 'Unverified engine-scoped finding — compatibility observation only, never a defect candidate.' });
			continue;
		}
		candidates.push(candidate({
			id: `compat-${String(finding?.id ?? 'f').replace(/[^a-z0-9_-]/gi, '-').slice(0, 60)}`,
			title: `Safari-compatibility: ${finding?.title ?? 'engine-scoped issue'}`,
			severity: finding?.severity ?? 'medium',
			category: 'functional',
			selector: finding?.selector,
			occurrences: undefined,
			data: {
				defectKind: 'safari-compatibility',
				engines: [...scope],
				absentOn: unseenOn,
				executedEngines: [...executed],
				blockedEngines: [...blocked],
				sourceFindingId: finding?.id,
				reason: `Verified on ${[...scope].join(' + ')} but not reproduced on ${unseenOn.join(', ')} — engine-specific behavior.`,
				...(pageUrl ? { pageUrl } : {}),
				...(runId ? { runId } : {}),
			},
			expected: finding?.expected ?? null,
			actual: finding?.actual ?? null,
			url: pageUrl ?? finding?.url ?? null,
		}));
	}
	return { candidates, observations };
}

/**
 * Cross-browser capability summary: which engines executed, which were
 * blocked, and honest limitations — recorded on the job, never defects.
 */
export function crossBrowserCapabilitySummary(session) {
	const state = session?.crossBrowser ?? {};
	const subs = Array.isArray(state.subExecutions) ? state.subExecutions : [];
	const engines = {
		executed: subs.filter(s => s?.status === 'completed').map(s => s.engineId).filter(Boolean),
		blocked: subs.filter(s => s?.status === 'blocked').map(s => s.engineId).filter(Boolean),
		failed: subs.filter(s => s?.status === 'failed').map(s => s.engineId).filter(Boolean),
	};
	return {
		version: SAFARI_COMPAT_VERSION,
		engines,
		limitations: subs.filter(s => s?.status === 'blocked' || s?.status === 'failed')
			.map(s => ({ engineId: s.engineId, status: s.status, reason: s?.reason ?? null, outcome: classifySubExecution(s).outcome })),
	};
}
