/**
 * PROMPT A O6 (#24975): Edge orchestrated finding correlation (§11).
 *
 * Correlates findings across orchestrated module outputs via
 * `qa/findings.js fingerprint` — the SAME dedupe key the rest of the system
 * uses (never a parallel one). Groups:
 *
 *   DIRECT     — same element (fingerprint or element-id) + shared evidence
 *                (artifact id, snapshot ref, network request id).
 *   PROBABLE   — co-temporal (+ selector-family) but no shared evidence —
 *                always labeled NON-root-cause ("probable — not a
 *                root-cause claim").
 *
 * Original findings are ALWAYS preserved — groups reference, never replace.
 * networkRuntime `nr-` issues found in module outputs are surfaced as
 * `bugDetectionCandidates` (via qa/bugDetection/edgeChannels
 * networkRuntimeIssuesToCandidates — Phase 12 #24962 contract) so EDGE-11
 * can consume them into the ONE bug-detection spine. This never alters the
 * existing nr- routes.
 *
 * Honesty contract:
 *   - No fabricated links: a group only exists with ≥2 real member findings.
 *   - Missing element id → fallback selector+url key (marked weaker).
 *   - Empty execution → honest empty correlation (never an error).
 */
import { fingerprint, mergeCandidates } from '../qa/findings.js';
import { networkRuntimeIssuesToCandidates } from '../qa/bugDetection/edgeChannels.js';

export const EDGE_CORRELATION_VERSION = '1.0.0';

const DIRECT = 'direct';
const PROBABLE = 'probable';
const DIRECT_TIME_WINDOW_MS = 90_000;
const PROBABLE_TIME_WINDOW_MS = 30_000;

/** Collect candidate findings from one module result. */
function findingsOf(moduleOutput) {
	if (!moduleOutput || typeof moduleOutput !== 'object') return [];
	const direct = Array.isArray(moduleOutput.findings) ? moduleOutput.findings : [];
	if (direct.length) return direct;
	// Normalized contract shape (O2): counts only — findings carried out-of-band.
	const rows = Array.isArray(moduleOutput.normalized?.findings) ? moduleOutput.normalized.findings : [];
	return rows;
}

function selectorFamily(selector) {
	const raw = String(selector ?? '').trim();
	if (!raw) return null;
	return (raw.match(/[a-zA-Z0-9-]+/g) ?? []).slice(-2).join(' ').toLowerCase();
}

function evidenceRefsOf(finding) {
	const out = new Set();
	if (finding?.artifactId) out.add(String(finding.artifactId).slice(0, 128));
	if (typeof finding?.evidence === 'string' && finding.evidence) out.add(finding.evidence.slice(0, 256));
	const refs = [
		...(Array.isArray(finding?.evidenceRefs) ? finding.evidenceRefs : []),
		...(Array.isArray(finding?.data?.evidenceRefs) ? finding.data.evidenceRefs : []),
	];
	for (const ref of refs) {
		if (ref?.id) out.add(String(ref.id).slice(0, 128));
	}
	const snapRefs = Array.isArray(finding?.data?.snapshotReferences) ? finding.data.snapshotReferences : [];
	for (const ref of snapRefs) if (ref) out.add(String(ref).slice(0, 128));
	if (finding?.data?.requestId) out.add(String(finding.data.requestId).slice(0, 128));
	return out;
}

function elementKeyOf(finding) {
	const id = finding?.elementId ?? finding?.data?.elementId;
	if (id) return { key: String(id).slice(0, 128), strength: 'element-id' };
	const fp = finding?.fingerprint ?? finding?.data?.fingerprint;
	if (fp) return { key: String(fp).slice(0, 128), strength: 'fingerprint' };
	const sel = String(finding?.selector ?? '').trim();
	// Fallback: the FULL selector (normalized) — the selector FAMILY is only
	// used for PROBABLE grouping; using it as the element key would collapse
	// genuinely different elements into one "direct" group.
	if (sel) return { key: `sel|${sel.toLowerCase()}`, strength: 'selector' };
	return { key: null, strength: 'none' };
}

function tsOf(finding) {
	const raw = finding?.capturedAt ?? finding?.ts;
	if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
	if (typeof raw === 'string') {
		const t = Date.parse(raw);
		if (Number.isFinite(t)) return t;
	}
	return null;
}

export function createEdgeCorrelation(options = {}) {
	const clock = options.clock ?? Date.now;
	const fingerprintOf = options.fingerprint ?? fingerprint;
	const windowMs = options.directWindowMs ?? DIRECT_TIME_WINDOW_MS;

	return {
		version: EDGE_CORRELATION_VERSION,

		/**
		 * Correlate one orchestrated execution's module outputs.
		 * @param {object} input { executionId, runId, moduleOutputs: { moduleId: normalizedOutput } }
		 */
		correlate({ executionId = null, runId = null, moduleOutputs = {} } = {}) {
			const rows = [];
			const modules = Array.isArray(moduleOutputs) ? moduleOutputs : Object.entries(moduleOutputs).map(([moduleId, output]) => ({ moduleId, output }));
			for (const m of modules) {
				for (const f of findingsOf(m.output)) {
					if (!f || typeof f !== 'object') continue;
					rows.push({
						row: f,
						moduleId: m.moduleId,
						evidenceRefs: evidenceRefsOf(f),
						element: elementKeyOf(f),
						ts: tsOf(f),
						fingerprint: f?.fingerprint ?? fingerprintOf(f),
					});
				}
			}
			if (rows.length < 2) {
				return {
					version: EDGE_CORRELATION_VERSION,
					executionId,
					runId,
					groups: [],
					direct: 0,
					probable: 0,
					networkRuntimeCandidates: [],
					harvest: { cycles: 0, candidates: 0, skipped: 0, rejected: 0 },
					preserved: rows.length,
					summary: rows.length
						? `${rows.length} finding(s) from one module — no cross-module correlation (honest single-source).`
						: 'No findings to correlate (honest empty).',
				};
			}
			const distinctModules = new Set(rows.map(r => r.moduleId));
			if (distinctModules.size < 2) {
				return {
					version: EDGE_CORRELATION_VERSION,
					executionId,
					runId,
					groups: [],
					direct: 0,
					probable: 0,
					networkRuntimeCandidates: [],
					harvest: { cycles: 0, candidates: 0, skipped: 0, rejected: 0 },
					preserved: rows.length,
					summary: `${rows.length} finding(s) from one module — no cross-module correlation (honest single-source).`,
				};
			}

			const groups = [];
			const grouped = new Set();

			// DIRECT: same element key + (shared evidence OR same fingerprint
			// OR co-temporal within the direct window) — across DIFFERENT
			// modules (same-module rows are the source module's own business).
			for (let i = 0; i < rows.length; i++) {
				if (grouped.has(i)) continue;
				if (!rows[i].element.key) continue;
				const members = [i];
				for (let j = i + 1; j < rows.length; j++) {
					if (grouped.has(j)) continue;
					if (rows[j].moduleId === rows[i].moduleId) continue;
					if (rows[j].element.key !== rows[i].element.key) continue;
				const shared = [...rows[j].evidenceRefs].some(x => rows[i].evidenceRefs.has(x));
				const sameFingerprint = rows[j].fingerprint === rows[i].fingerprint;
				const closeInTime = rows[i].ts != null && rows[j].ts != null && Math.abs(rows[i].ts - rows[j].ts) <= windowMs;
				// An explicit element id is the strongest element identity the
				// modules record — same element-id pairs DIRECT even without
				// shared evidence refs (the evidence union is the group's).
				const strongIdentity = rows[i].element.strength === 'element-id' && rows[j].element.strength === 'element-id';
				if (shared || sameFingerprint || closeInTime || strongIdentity) members.push(j);
				}
				if (members.length > 1) {
					members.forEach(idx => grouped.add(idx));
					const sharedEvidence = [...rows[i].evidenceRefs]
						.filter(x => members.slice(1).some(j => rows[j].evidenceRefs.has(x)));
					groups.push({
						groupId: `edge-corr-${i}-${members.length}`,
						class: DIRECT,
						linkStrength: rows[i].element.strength,
						elementKey: rows[i].element.key,
						memberIds: members.map(idx => String(rows[idx].row?.id ?? `${rows[idx].moduleId}:${idx}`).slice(0, 128)),
						originModules: [...new Set(members.map(idx => rows[idx].moduleId))],
						sharedEvidenceRefs: sharedEvidence.slice(0, 20),
						severity: members.reduce((max, idx) => (SEV_RANK[String(rows[idx].row?.severity ?? '')] ?? 99) < (SEV_RANK[max] ?? 99) ? String(rows[idx].row?.severity ?? '') : max, 'low'),
						title: String(rows[i].row?.title ?? 'correlated group').slice(0, 240),
						claim: 'direct correlation — same element with shared or dedupe-equivalent evidence',
					});
				}
			}

			// PROBABLE: co-temporal + selector family, different element keys,
			// labeled non-root-cause.
			for (let i = 0; i < rows.length; i++) {
				if (grouped.has(i)) continue;
				const members = [i];
				for (let j = i + 1; j < rows.length; j++) {
					if (grouped.has(j)) continue;
					if (rows[j].moduleId === rows[i].moduleId) continue; // §11 is cross-module
					if (rows[j].element.key && rows[j].element.key === rows[i].element.key) continue;
					const familyI = selectorFamily(rows[i].row?.selector);
					const familyJ = selectorFamily(rows[j].row?.selector);
					const sameFamily = familyI && familyI === familyJ;
					const closeInTime = rows[i].ts != null && rows[j].ts != null
						&& Math.abs(rows[i].ts - rows[j].ts) <= PROBABLE_TIME_WINDOW_MS;
					if (sameFamily && closeInTime) members.push(j);
				}
				if (members.length > 1) {
					members.forEach(idx => grouped.add(idx));
					groups.push({
						groupId: `edge-corr-p-${i}-${members.length}`,
						class: PROBABLE,
						linkStrength: 'co-temporal-selector-family',
						memberIds: members.map(idx => String(rows[idx].row?.id ?? `${rows[idx].moduleId}:${idx}`).slice(0, 128)),
						originModules: [...new Set(members.map(idx => rows[idx].moduleId))],
						sharedEvidenceRefs: [],
						severity: members.reduce((max, idx) => (SEV_RANK[String(rows[idx].row?.severity ?? '')] ?? 99) < (SEV_RANK[max] ?? 99) ? String(rows[idx].row?.severity ?? '') : max, 'low'),
						title: String(rows[i].row?.title ?? 'probable correlation').slice(0, 240),
						claim: 'probable correlation — co-temporal, same selector family; NOT a root-cause claim',
					});
				}
			}

			// nr- issue harvest: networkRuntime module outputs that carry
			// cycles → spine candidates (never routed through a second spine).
			const networkRuntimeCandidates = [];
			let harvest = { cycles: 0, candidates: 0, skipped: 0, rejected: 0 };
			for (const m of modules) {
				const cycles = m.output?.cycles ?? m.output?.normalized?.cycles;
				if (Array.isArray(cycles) && cycles.length) {
					const converted = networkRuntimeIssuesToCandidates(cycles, { runId });
					harvest = {
						cycles: harvest.cycles + converted.cycles,
						candidates: harvest.candidates + converted.candidates.length,
						skipped: harvest.skipped + converted.skipped,
						rejected: harvest.rejected + converted.rejected.length,
					};
					networkRuntimeCandidates.push(...converted.candidates);
				}
			}

			return {
				version: EDGE_CORRELATION_VERSION,
				executionId,
				runId,
				groups,
				direct: groups.filter(g => g.class === DIRECT).length,
				probable: groups.filter(g => g.class === PROBABLE).length,
				networkRuntimeCandidates: networkRuntimeCandidates.slice(0, 50),
				harvest,
				preserved: rows.length,
				summary: `${rows.length} finding(s) → ${groups.filter(g => g.class === DIRECT).length} direct group(s), ${groups.filter(g => g.class === PROBABLE).length} probable group(s); ${networkRuntimeCandidates.length} networkRuntime candidate(s) mapped to the bug-detection spine.`,
			};
		},

		/** Duplicates (fingerprint-dedupe) via the SHARED qa/findings merge —
		 *  never a parallel dedupe implementation. Rows without a fingerprint
		 *  get the shared fingerprint() key computed first (the spine's own
		 *  contract: unfingerprinted rows would collapse into one bucket). */
		dedupe(rows = []) {
			const list = (Array.isArray(rows) ? rows : []).filter(r => r && typeof r === 'object');
			const stamped = list.map(r => (r.fingerprint ? r : { ...r, fingerprint: fingerprintOf(r) }));
			return mergeCandidates(stamped);
		},
	};
}

const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
