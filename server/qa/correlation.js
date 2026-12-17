/**
 * Phase 11 (#21820): cross-engine evidence correlation.
 *
 * Stamps stable ids on in-run signals (page log entries, snapshots,
 * interactions) and clusters promoted findings against those signals so a
 * finding can cite the network request, console error and DOM snapshots that
 * corroborate it — and (with ≥2 corroborating signals of distinct types) get
 * a typed root-cause HINT.
 *
 * Design rules (from the phase spec):
 *  - ids are deterministic per run: net-<n>, console-<n>, err-<n>,
 *    snap-<n>-<urlhash>; interactions reuse the planner's trigger ids
 *    (t<n> + scenarioId).
 *  - clusters require a SHARED KEY (element fingerprint / selector / network
 *    endpoint), never mere time proximity — the anti-merge rule.
 *  - everything is capped: 40 evidence refs per finding, 20 signals per
 *    cluster. O(n·m) worst case with n findings, m signals, both small.
 *  - a snapshot whose capture failed contributes NO ref (a captureFailed note
 *    may be recorded separately); ids are never invented for missing data.
 *  - no AI calls, no browser work, no I/O — pure functions over in-memory
 *    run state.
 */

import { createHash } from 'node:crypto';
import { redactText, redactUrl, redactNetworkRecord } from './redact.js';

const MAX_REFS_PER_FINDING = 40;
const MAX_SIGNALS_PER_CLUSTER = 20;
const DEFAULT_WINDOW_MS = 10_000;
const ROOT_CAUSE_MAX_CONFIDENCE = 0.9;

const urlHash = url => createHash('sha256').update(String(url ?? '')).digest('hex').slice(0, 8);

const pathOf = url => {
	try {
		const parsed = new URL(String(url));
		return (parsed.pathname.replace(/\/\d+(?=\/|$)/g, '/:id') || '/').slice(0, 200);
	} catch {
		return String(url ?? '').slice(0, 200);
	}
};

const samePath = (a, b) => pathOf(a) === pathOf(b);

/**
 * Stamp stable ids on the run's raw signals. Mutates nothing — returns a
 * normalized signal list:
 *   {type, id, ts, url?, status?, method?, resourceType?, failure?, text?,
 *    selector?, fingerprint?}
 * `pageLog` shape: {console[], pageErrors[], failedRequests[], responses[]}.
 */
export function assignEvidenceIds({ pageLog, snapshots = [], interactions = [] } = {}) {
	const signals = [];
	let net = 0, consoleSeq = 0, errSeq = 0, snapSeq = 0;

	for (const response of pageLog?.responses ?? []) {
		const sanitized = redactNetworkRecord(response);
		if (!sanitized) continue;
		signals.push({ type: 'network', id: `net-${++net}`, kind: 'response', ...sanitized, ts: response.ts ?? Date.now() });
	}
	for (const failed of pageLog?.failedRequests ?? []) {
		const sanitized = redactNetworkRecord(failed);
		if (!sanitized) continue;
		signals.push({ type: 'network', id: `net-${++net}`, kind: 'failed', ...sanitized, failure: sanitized.failure, ts: failed.ts ?? Date.now() });
	}
	for (const entry of pageLog?.console ?? []) {
		if (entry?.type !== 'error') continue;
		signals.push({ type: 'console', id: `console-${++consoleSeq}`, text: redactText(String(entry.text ?? ''), 500), url: redactUrl(entry.location), ts: entry.ts ?? Date.now() });
	}
	for (const error of pageLog?.pageErrors ?? []) {
		signals.push({ type: 'page_error', id: `err-${++errSeq}`, text: redactText(String(error?.message ?? ''), 300), ts: error?.ts ?? Date.now() });
	}
	for (const snapshot of snapshots) {
		if (!snapshot || typeof snapshot !== 'object') continue;
		// A failed capture never gets a ref — the honesty contract.
		if (snapshot.captureFailed) continue;
		const id = `snap-${++snapSeq}-${urlHash(snapshot.url)}`;
		signals.push({
			type: 'dom_snapshot', id, url: snapshot.url ? redactUrl(snapshot.url) : undefined,
			ts: snapshot.capturedAt ?? Date.now(),
			structuralDigest: typeof snapshot.structuralDigest === 'string' ? snapshot.structuralDigest : undefined,
			elementCount: typeof snapshot.elementCount === 'number' ? snapshot.elementCount : undefined,
			interactiveCount: typeof snapshot.interactiveCount === 'number' ? snapshot.interactiveCount : undefined
		});
	}
	for (const interaction of interactions) {
		const selector = interaction?.selector ? redactText(String(interaction.selector), 200) : undefined;
		if (!selector && !interaction?.scenarioId) continue;
		signals.push({
			type: 'interaction', id: interaction.id ?? `t${signals.filter(item => item.type === 'interaction').length + 1}`,
			selector, scenarioId: typeof interaction.scenarioId === 'string' ? interaction.scenarioId.slice(0, 64) : undefined,
			ts: interaction.ts ?? Date.now(), outcome: interaction.outcome ? redactText(String(interaction.outcome), 120) : undefined
		});
	}
	return signals;
}

/** Shared-key compatibility between a finding and a signal. */
function sharedKeys(finding, signal) {
	const matches = [];
	const selector = typeof finding.selector === 'string' && finding.selector ? finding.selector.toLowerCase().slice(0, 200) : undefined;
	const signalSelector = signal.selector ? String(signal.selector).toLowerCase().slice(0, 200) : undefined;
	if (selector && signalSelector && (selector === signalSelector
		|| (selector.includes(signalSelector) || signalSelector.includes(selector)))) matches.push('selector');
	if (finding.element?.fingerprint && signal.fingerprint && finding.element.fingerprint === signal.fingerprint) matches.push('fingerprint');
	// Network endpoint corroboration: the finding's actual text cites the endpoint,
	// or the finding URL and signal URL share a path.
	const actual = typeof finding.actual === 'string' ? finding.actual : '';
	if (signal.type === 'network' && signal.url) {
		const endpoint = String(signal.url).split('?')[0];
		if (actual.includes(endpoint.slice(-60))) matches.push('endpoint');
	}
	if (signal.url && finding.url && samePath(signal.url, finding.url)) matches.push('url');
	// Console/page errors on the SAME page as the finding: page-level
	// corroboration (a page with a JS exception + a network failure is one
	// incident, not two). URL path match is the key; the time window still
	// applies.
	if ((signal.type === 'console' || signal.type === 'page_error') && signal.url && finding.url && samePath(signal.url, finding.url)) matches.push('error-page');
	// Error-text corroboration: the finding's actual text cites the console/error text.
	if ((signal.type === 'console' || signal.type === 'page_error') && signal.text) {
		const fragment = signal.text.replace(/\s+/g, ' ').trim().slice(0, 40);
		if (fragment.length >= 12 && actual.includes(fragment)) matches.push('error-text');
	}
	// A console/page error with no URL is still page-level JS noise for a
	// finding in the same window — the timestamp window (not a shared key)
	// limits it, so it can corroborate but never starts a cluster on its own.
	if ((signal.type === 'console' || signal.type === 'page_error') && !signal.url) matches.push('error-window');
	return matches;
}

const withinWindow = (a, b, windowMs) => Math.abs((a ?? Date.now()) - (b ?? Date.now())) <= windowMs;

function rootCauseType(signalTypes) {
	const has = type => signalTypes.has(type);
	if (has('network') && has('dom_snapshot')) return 'api_failure';
	if (has('page_error') && (has('interaction') || has('dom_snapshot'))) return 'js_exception';
	if (has('network') && has('interaction')) return 'dom_change_failure';
	// A dead interaction corroborated by console/page-error noise: the click
	// did nothing AND the page threw — the handler is the prime suspect.
	if (has('interaction') && (has('console') || has('page_error'))) return 'interaction_dead';
	if (has('interaction') && signalTypes.size === 1) return 'interaction_dead';
	return 'mixed';
}

/**
 * Correlate promoted findings against stamped signals. Returns a map
 * findingId → { evidenceRefs, correlation } (entries omitted when a finding
 * has no corroborating signals).
 *
 * `findings` are candidate-shaped items (id, url, selector, actual, ts).
 * `windowMs` default 10s. Every matching signal MUST share a key with the
 * finding (anti-merge: time proximity alone never correlates).
 */
export function correlate({ findings = [], signals = [], windowMs = DEFAULT_WINDOW_MS } = {}) {
	const output = new Map();
	let clusterSeq = 0;
	const clusters = new Map(); // clusterKey → { clusterId, signalIds }

	for (const finding of findings) {
		if (!finding?.id) continue;
		const matched = [];
		for (const signal of signals) {
			const keys = sharedKeys(finding, signal);
			if (!keys.length) continue;
			if (!withinWindow(finding.ts, signal.ts, windowMs)) continue;
			matched.push({ signal, keys });
		}
		if (!matched.length) continue;

		const evidenceRefs = matched.slice(0, MAX_REFS_PER_FINDING).map(({ signal, keys }) => ({
			type: signal.type,
			id: signal.id,
			ref: signal.type === 'network'
				? `${signal.method ?? 'GET'} ${signal.url ?? ''} → ${signal.status ?? signal.failure ?? 'failed'}`
				: signal.type === 'dom_snapshot'
					? `${signal.url ?? ''} (${signal.elementCount ?? '?'} elements, digest ${signal.structuralDigest ?? 'n/a'})`
					: redactText(signal.text ?? signal.selector ?? signal.id, 200),
			ts: signal.ts,
			matchedOn: keys.slice(0, 4)
		}));

		// Cluster by the strongest shared key so two detectors on the same
		// element join one cluster; unrelated findings never do.
		let cluster = null;
		for (const { signal, keys } of matched) {
			const primaryKey = keys.includes('fingerprint') ? `fp:${finding.element?.fingerprint}`
				: keys.includes('selector') ? `sel:${String(finding.selector).toLowerCase().slice(0, 200)}`
					: keys.includes('endpoint') ? `end:${String(signal.url ?? '').split('?')[0]}`
						: undefined;
			if (!primaryKey) continue;
			if (clusters.has(primaryKey)) { cluster = clusters.get(primaryKey); break; }
			if (!cluster) {
				cluster = { clusterId: `cluster-${++clusterSeq}`, signalIds: [] };
				clusters.set(primaryKey, cluster);
			}
		}

		const distinctTypes = new Set(matched.map(item => item.signal.type));
		const correlation = {};
		if (cluster) {
			for (const { signal } of matched.slice(0, MAX_SIGNALS_PER_CLUSTER)) {
				if (!cluster.signalIds.includes(signal.id)) cluster.signalIds.push(signal.id);
			}
			correlation.clusterId = cluster.clusterId;
			correlation.signals = cluster.signalIds.length;
		}
		if (distinctTypes.size >= 2) {
			const typed = rootCauseType(distinctTypes);
			correlation.rootCause = {
				type: typed,
				confidence: Math.min(ROOT_CAUSE_MAX_CONFIDENCE, 0.5 + 0.1 * distinctTypes.size),
				hint: `Correlation hint (not verified): ${matched.length} corroborating signal(s) of ${distinctTypes.size} type(s).`,
				evidenceRefIds: evidenceRefs.map(ref => ref.id).slice(0, 20)
			};
		}
		if (cluster || correlation.rootCause) output.set(finding.id, { evidenceRefs, correlation: Object.keys(correlation).length ? correlation : undefined });
	}

	// Second finding on the same cluster shares the cluster id (two detectors,
	// one underlying defect) but never merges their rows.
	return output;
}

/**
 * Compose the element detail block for a finding, redacted and capped.
 * Aligned with the a11y elementMap element shape. Undefined fields stay
 * undefined — never fabricated.
 */
export function elementDetail(element = {}) {
	if (!element || typeof element !== 'object') return undefined;
	const out = {};
	const set = (key, value) => { if (value !== undefined && value !== null) out[key] = value; };
	set('tag', typeof element.tag === 'string' ? element.tag.slice(0, 32) : undefined);
	set('id', typeof element.id === 'string' ? element.id.slice(0, 128) : undefined);
	if (Array.isArray(element.classes)) out.classes = element.classes.slice(0, 10).map(item => String(item).slice(0, 120));
	set('role', typeof element.role === 'string' ? element.role.slice(0, 64) : undefined);
	set('accessibleName', element.accessibleName ? redactText(String(element.accessibleName), 200) : undefined);
	set('inputType', typeof element.inputType === 'string' ? element.inputType.slice(0, 32) : undefined);
	set('selector', element.selector ? redactText(String(element.selector), 400) : undefined);
	set('xpath', element.xpath ? redactText(String(element.xpath), 400) : undefined);
	set('fingerprint', typeof element.fingerprint === 'string' ? element.fingerprint.slice(0, 64) : undefined);
	set('parentSelector', element.parentSelector ? redactText(String(element.parentSelector), 300) : undefined);
	if (element.rect && typeof element.rect === 'object') {
		out.rect = {
			x: Number.isFinite(element.rect.x) ? element.rect.x : undefined,
			y: Number.isFinite(element.rect.y) ? element.rect.y : undefined,
			width: Number.isFinite(element.rect.width) ? element.rect.width : undefined,
			height: Number.isFinite(element.rect.height) ? element.rect.height : undefined
		};
	}
	set('visibility', typeof element.visibility === 'string' ? element.visibility.slice(0, 32) : undefined);
	if (typeof element.disabled === 'boolean') out.disabled = element.disabled;
	if (element.computed && typeof element.computed === 'object') {
		const whitelist = ['display', 'visibility', 'opacity', 'position', 'z-index', 'overflow', 'pointer-events', 'color', 'font-size'];
		out.computed = {};
		for (const key of whitelist) {
			if (element.computed[key] !== undefined) out.computed[key] = String(element.computed[key]).slice(0, 80);
		}
		if (!Object.keys(out.computed).length) delete out.computed;
	}
	return Object.keys(out).length ? out : undefined;
}
