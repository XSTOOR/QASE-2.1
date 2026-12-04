/**
 * Dynamic DOM, SPA and Animation Testing Engine — orchestration (Phase 8.6).
 *
 * runDynamicTests composes 8.1–8.5 into one passive monitoring cycle:
 * settle → install recorder + SPA watch → scope determination → animation
 * monitor → mutation collection → network correlation → rendering sampling
 * → stuck states → classification → evidence → findings via the QA
 * candidate shape → history persistence → an honest summary. Never throws
 * into the run loop.
 */
import { DYNAMIC_STATUS, createDynamicReport, aggregateDynamicStatus } from './status.js';
import { installRecorder, readRecorder, recorderState } from './recorder.js';
import { collectMutations } from './collector.js';
import { groupMutations } from './grouping.js';
import { deriveLifecycleEvent } from './lifecycle.js';
import { createDynamicNoiseFilter, parseCustomNoiseRules } from './noiseFilter.js';
import { installSpaWatch, createSpaMonitor } from './spa.js';
import { createAnimationMonitor } from './animation.js';
import { readCssDeclared } from './animationScripts.js';
import { correlateDelayedContent } from './network.js';
import { installRenderSampler, readRenderSampler, sampleOnce } from './renderSampleScripts.js';
import { analyzeRenderSamples } from './renderingDefects.js';
import { deriveStuckStates } from './stuckStates.js';
import { classifyDynamicObservation, toCandidateInput } from './classify.js';
import { persistDynamicEvents } from './history.js';
import { probeVideoCapability, createEvidenceCollector } from './evidence.js';
import { createCdpManager } from '../dom/cdp.js';
import { candidate as buildCandidate } from '../qa/findings.js';
import { createOperationalLogger } from '../operationalLogger.js';

const logger = createOperationalLogger({ component: 'dynamic-engine' });

export const DEFAULT_DYNAMIC_OPTIONS = Object.freeze({
	/** Mutation recorder ring buffer cap. */
	recorderCap: 2000,
	/** Watch window after load before the first harvest. */
	settleMs: 600,
	/** Additional passive observation window. */
	observeMs: 1800,
	/** Animation monitor never-started window. */
	animationTimeoutMs: 10_000,
	/** Network correlation thresholds. */
	slowResponseMs: 1000,
	slowRenderMs: 600,
	/** Rendering sampler settings. */
	renderSampleIntervalMs: 150,
	renderMaxSamples: 40,
	/** Max history events persisted per cycle. */
	maxEvents: 2000,
});

/**
 * runDynamicTests — one full passive dynamic cycle against a page.
 * All failures are honest statuses with reasons; never a throw.
 */
export async function runDynamicTests({ session, runStore, page, url, bridge, env = process.env, repository = null, artifactStore = null, signal = null, options = {} } = {}) {
	const opts = { ...DEFAULT_DYNAMIC_OPTIONS, ...options };
	// History persistence result, assigned in step 8 and read by finalize().
	// Declared before everything so the early-return paths are safe.
	let historyRef = { status: 'skipped', inserted: 0, truncated: 0 };
	const report = createDynamicReport({
		runId: session?.runId ?? session?.id ?? null,
		projectId: session?.projectId ?? null,
		pageUrl: url ?? page?.url?.() ?? null,
	});
	const context = {
		runId: report.runId,
		projectId: report.projectId,
		pageUrl: report.pageUrl,
		testStepId: session?.currentStepId ?? null,
	};
	const classifications = [];
	const statuses = [];
	const noiseRulesApplied = new Set();
	const cdp = bridge ? createCdpManager({ bridge }) : null;
	const evidenceCollector = createEvidenceCollector({ artifactStore, session, policy: {} });
	let recorderInstalled = false;
	let spaMonitor = null;
	let animationMonitor = null;
	let samplerInstalled = false;

	try {
		if (!page || page.isClosed?.()) {
			report.status = DYNAMIC_STATUS.FAILED;
			report.reasons.push('No live page was provided to the dynamic engine.');
			return report;
		}

		// ---- 1. Settle + install the passive in-page watches.
		await settle(page, opts.settleMs);
		const parsedRules = parseCustomNoiseRules(env);
		const noiseFilter = createDynamicNoiseFilter({ custom: parsedRules ?? [] });
		try {
			await installRecorder(page, { cap: opts.recorderCap });
			recorderInstalled = true;
		} catch (error) {
			report.status = DYNAMIC_STATUS.FAILED;
			report.reasons.push(`Mutation recorder install failed: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`);
			return finalize();
		}
		spaMonitor = createSpaMonitor({ page, session });

		// ---- 2. Animation monitor (CDP + WAAPI + CSS, passive).
		animationMonitor = createAnimationMonitor({ page, session, cdp, limits: { neverStartedTimeoutMs: opts.animationTimeoutMs } });
		const animationStart = await animationMonitor.start();
		// Capture the starting state before a short transition can finish.
		// Only identified targets are sampled; cap the work on large pages.
		const declared = await readCssDeclared(page).catch(() => ({ nodes: [] }));
		const busyIds = await page.evaluate(() => [...document.querySelectorAll('[id][aria-busy="true"], [id][role="progressbar"], [id].spinner')].slice(0, 5).map(el => el.id));
		const earlyIds = [...new Set([...busyIds, ...(declared.nodes ?? []).map(node => node.id)])]
			.filter(id => typeof id === 'string' && /^[A-Za-z][\w-]*$/.test(id)).slice(0, 8);
		const earlyScopes = earlyIds.map(id => ({ selector: '#' + id, label: 'initial-' + id }));
		if (earlyScopes.length) {
			samplerInstalled = Boolean(await installRenderSampler(page, { descriptors: earlyScopes, intervalMs: opts.renderSampleIntervalMs }));
			if (samplerInstalled) await sampleOnce(page);
		}

		// ---- 3. Passive observation window: mutations + SPA + animations.
		if (signal?.aborted) { report.status = DYNAMIC_STATUS.SKIPPED; report.reasons.push('Aborted before observation.'); return finalize(); }
		await waitAbortable(opts.observeMs, signal);
		if (signal?.aborted) report.reasons.push('Aborted mid-observation; results are partial.');

		const spa = await spaMonitor.drain();
		if (spa.status === 'completed') {
			report.summary.spNavigations = spa.navigations.length;
			for (const navigation of spa.navigations) {
				const classification = classifyDynamicObservation({
					source: 'spa',
					details: { reason: `SPA signal ${navigation.signal}: ${navigation.from} → ${navigation.to}`, pageUrl: report.pageUrl, ...context },
				});
				classifications.push(classification);
			}
		} else if (spa.status === 'failed') {
			statuses.push(DYNAMIC_STATUS.PARTIAL);
			report.reasons.push(spa.reason);
		}

		const animationHarvest = await animationMonitor.harvest({ scope: null });
		if (animationHarvest.status === 'completed') {
			report.summary.animationEvents = (animationHarvest.records ?? []).length;
			const animationRecords = animationHarvest.records ?? [];
			const neverStarted = animationHarvest.neverStarted ?? [];
			// Only never-started (declared but absent) and incomplete end
			// states are defect candidates; running/finished are informational.
			for (const record of neverStarted) {
				const classification = classifyDynamicObservation({
					source: 'animation',
					defectKind: 'incomplete-animation-state',
					details: {
						reason: record.reason ?? `Animation ${record.animationId} declared but never observed running.`,
						animationId: record.animationId,
						animationType: record.animationType,
						animationState: 'never-started',
						elementFingerprint: record.targetFingerprint,
						pageUrl: report.pageUrl,
						...context,
					},
				});
				classifications.push(classification);
			}
			for (const record of animationRecords) {
				const classification = classifyDynamicObservation({
					source: 'animation',
					details: {
						reason: `Animation ${record.animationId} ${record.animationState}.`,
						animationId: record.animationId,
						animationType: record.animationType,
						animationState: record.animationState,
						elementFingerprint: record.targetFingerprint,
						pageUrl: report.pageUrl,
						...context,
					},
				});
				if (classification.finding === false) classifications.push(classification);
			}
			if (animationHarvest.summary?.cdpStatus === 'failed') statuses.push(DYNAMIC_STATUS.PARTIAL);
		} else if (animationHarvest.status === 'failed') {
			statuses.push(DYNAMIC_STATUS.PARTIAL);
			report.reasons.push(animationHarvest.reason);
		}

		// ---- 4. Mutations → groups → lifecycle → noise filtering.
		const collected = await collectMutations({ page, session, limits: {} });
		report.summary.mutations = (collected.records ?? []).length;
		report.summary.droppedRecords = (collected.droppedRecorder ?? 0) + (collected.droppedCollector ?? 0);
		if (collected.status === 'failed') {
			statuses.push(DYNAMIC_STATUS.PARTIAL);
			report.reasons.push(`Mutation collection failed: ${String(collected.reason ?? '').slice(0, 200)}`);
		} else if ((collected.droppedRecorder ?? 0) + (collected.droppedCollector ?? 0) > 0) {
			statuses.push(DYNAMIC_STATUS.PARTIAL);
		}
		const groups = groupMutations(collected.records ?? []);
		report.summary.events = groups.length;

		for (const group of groups) {
			const evaluation = noiseFilter.evaluate(groupToNoiseContext(group));
			if (evaluation.appliedRuleIds?.length) evaluation.appliedRuleIds.forEach(id => noiseRulesApplied.add(id));
			const lifecycle = deriveLifecycleEvent(group, {});
			if (lifecycle?.events?.length) report.summary.lifecycleEvents += lifecycle.events.length;
			const classification = classifyDynamicObservation({
				source: 'mutation',
				expected: evaluation.ignored === true,
				details: {
					reason: evaluation.ignored
						? `Expected dynamic change (rule: ${evaluation.appliedRuleIds?.join(', ') ?? 'noise'}).`
						: lifecycle?.events?.length
							? `UI update: ${lifecycle.events.map(e => e.type).join(', ')}.`
							: 'Unattributed UI update.',
					elementFingerprint: group.container,
					pageUrl: report.pageUrl,
					...context,
				},
			});
			// Mutation groups are flagged only via the noise filter: an
			// unignored sustained removal is surfaced by stuck/disappearance
			// detectors, not by raw mutation volume.
			if (!classification.finding) classifications.push(classification);
		}

		// ---- 5. Rendering sampling on defect-suspect scopes.
		const suspectScopes = [...earlyScopes, ...deriveRenderScopes({ groups, noiseFilter }).filter(scope => !earlyScopes.some(early => early.selector === scope.selector))];
		let loadingObservations = [];
		if (suspectScopes.length) {
			try {
				const descriptors = suspectScopes.map(s => ({ selector: s.selector, label: s.label }));
				await installRenderSampler(page, { descriptors, intervalMs: opts.renderSampleIntervalMs });
				samplerInstalled = true;
				await waitAbortable(Math.min(opts.renderMaxSamples * opts.renderSampleIntervalMs, 3000), signal);
				// Extend only for a still-visible loader and only when the browser
				// can account for outstanding requests on this page.
				const latest = await sampleOnce(page);
				if (latest?.some(sample => sample.busy) && bridge?.pendingRequests?.(page) === 0) {
					await waitAbortable(Math.max(0, 8200 - opts.observeMs - Math.min(opts.renderMaxSamples * opts.renderSampleIntervalMs, 3000)), signal);
					await sampleOnce(page);
				}
				const read = await readRenderSampler(page);
				if (read?.samples?.length) {
					const byLabel = {};
					for (const sample of read.samples) (byLabel[sample.label] ??= []).push(sample);
					for (const scope of suspectScopes) {
						const samples = byLabel[scope.label] ?? [];
						if (!samples.length) continue;
						if (samples.at(-1).busy) {
							const since = samples.findLastIndex(sample => !sample.busy) + 1;
							loadingObservations.push({ presentSince: samples[since].t, selector: scope.selector, elementFingerprint: samples.at(-1).fingerprint });
						}
						const analysis = analyzeRenderSamples({ samples, context: { ...context, elementFingerprint: samples[0].fingerprint, limits: { sampleIntervalMs: opts.renderSampleIntervalMs } } });
						report.summary.renderingObservations += 1;
						for (const defect of analysis.defects ?? []) {
							if (defect.type === 'unexpected-disappearance') {
								const lastVisible = samples.findLastIndex(sample => sample.visible);
								const last = samples[lastVisible];
								const gone = samples[lastVisible + 1];
								// A resolved spinner or a completed exit animation may
								// legitimately disappear. Require an early cut-off.
								if (!gone || last.busy || !(last.runningUntil > gone.t + opts.renderSampleIntervalMs)) continue;
								defect.reason = `The element disappeared at least ${Math.floor(last.runningUntil - gone.t)} ms before its running animation was due to finish.`;
							}
							const classification = classifyDynamicObservation({
								source: 'rendering',
								defectKind: defect.type,
								details: {
									reason: defect.reason,
									selector: scope.selector,
									elementFingerprint: samples[0].fingerprint,
									pageUrl: report.pageUrl,
									...context,
								},
							});
							classifications.push(classification);
							if (classification.finding) {
								const evidence = await evidenceCollector.collect({ classification, page, stage: 'during' });
								if (evidence) classification.details.evidenceRef = evidence.record?.screenshotArtifactId ?? evidence.record?.snapshotReferences?.[0] ?? null;
							}
						}
					}
				}
			} catch (error) {
				statuses.push(DYNAMIC_STATUS.PARTIAL);
				report.reasons.push(`Render sampling failed: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`);
			}
		}

		// ---- 6. Network correlation (response log from the bridge).
		const logEvents = (bridge?.log?.responses ?? []).map(entry => ({ ...entry }));
		if (logEvents.length) {
			const correlation = correlateDelayedContent({ logEvents, groups, thresholds: { slowResponseMs: opts.slowResponseMs, slowRenderMs: opts.slowRenderMs } });
			for (const c of correlation.correlations) {
				if (c.classification === 'stuck' || c.classification === 'response-failed') continue; // stuck flows surface via stuckStates
				const classification = classifyDynamicObservation({
					source: 'network',
					details: { reason: c.reason, pageUrl: report.pageUrl, ...context, latency: c.renderLatencyMs },
				});
				if (!classification.finding) classifications.push(classification);
			}
		}

		// ---- 7. Stuck states (loading health + hidden + detached + incomplete).
		const pending = bridge?.pendingRequests?.(page);
		if (typeof pending !== 'number') loadingObservations = [];
		if (loadingObservations.length || (animationHarvest.records ?? []).length) {
			const stuckRecords = deriveStuckStates({
				loadingObservations,
				inflight: { count: pending },
				responses: logEvents.filter(e => (e.status ?? 0) < 400),
				lifecycleRecords: [],
				animationRecords: animationHarvest.records ?? [],
				neverStarted: animationHarvest.neverStarted ?? [],
				observedFingerprints: [],
				now: Date.now(),
			});
			report.summary.stuckStates = stuckRecords.length;
			for (const stuck of stuckRecords) {
				const classification = classifyDynamicObservation({
					source: 'network',
					defectKind: stuck.type === 'stuck-loading' ? stuck.classification : stuck.type,
					details: {
						reason: stuck.reason,
						selector: stuck.selector,
						elementFingerprint: stuck.elementFingerprint ?? null,
						pageUrl: report.pageUrl,
						...context,
					},
				});
				classifications.push(classification);
				if (classification.finding) {
					const evidence = await evidenceCollector.collect({ classification, page, stage: 'after' });
					if (evidence) classification.details.evidenceRef = evidence.record?.screenshotArtifactId ?? null;
				}
			}
		}

		// ---- 8. Honest aggregation + history + findings.
		report.summary.componentsDetected = 0;
		const classificationsStatus = aggregateDynamicStatus(statuses.length ? statuses : [DYNAMIC_STATUS.COMPLETED]);
		const history = await persistDynamicEvents({
			session, runStore, repository,
			pageUrl: report.pageUrl,
			classifications,
			classificationsStatus,
			noiseRulesApplied: [...noiseRulesApplied],
		});
		historyRef = history;
		if (history.status === DYNAMIC_STATUS.PARTIAL) statuses.push(DYNAMIC_STATUS.PARTIAL);
		report.summary.droppedRecords += history.truncated ?? 0;

		report.findings = [];
		const byFingerprint = new Map();
		for (const classification of classifications) {
			if (!classification.finding) continue;
			const input = toCandidateInput(classification);
			if (!input) continue;
			const finding = buildCandidate(input);
			const existing = byFingerprint.get(finding.fingerprint);
			if (existing) {
				existing.occurrences = (existing.occurrences ?? 1) + 1;
				continue;
			}
			byFingerprint.set(finding.fingerprint, finding);
			report.findings.push(finding);
		}
		report.summary.findings = report.findings.length;
		report.status = aggregateDynamicStatus([
			...statuses,
			statuses.length ? DYNAMIC_STATUS.PARTIAL : DYNAMIC_STATUS.COMPLETED,
		]);
		if (report.reasons.length && report.status === DYNAMIC_STATUS.COMPLETED) report.status = DYNAMIC_STATUS.PARTIAL;
		return finalize();
	} catch (error) {
		report.status = DYNAMIC_STATUS.FAILED;
		report.reasons.push(`Dynamic engine failed: ${String(error?.message ?? error).split('\n')[0].slice(0, 300)}`);
		logger.warn('dynamic-cycle-failed', { error: error?.message, runId: report.runId });
		return finalize();
	}

	function finalize() {
		if (report.status === DYNAMIC_STATUS.FAILED) statuses.push(DYNAMIC_STATUS.FAILED);
		report.completedAt = new Date().toISOString();
		report.classifications = classifications.slice(0, opts.maxEvents);
		report.summary.classifications = report.classifications.length;
		report.noiseRulesApplied = [...noiseRulesApplied];
		report.evidence = evidenceCollector.records;
		report.history = historyRef;
		report.video = probeVideoCapability({ context: null });
		disposeAll();
		return report;
	}

	function disposeAll() {
		try { animationMonitor?.dispose?.(); } catch { /* idempotent */ }
		try { spaMonitor?.dispose?.(); } catch { /* idempotent */ }
		try { cdp?.dispose?.(); } catch { /* idempotent */ }
	}
}

function groupToNoiseContext(group) {
	return {
		element: {
			tag: group.container?.split('|')[0] ?? null,
			classes: [],
			attributes: [],
			text: null,
			fingerprint: group.container,
		},
		mutation: { type: 'childList', attributeName: null },
		group,
	};
}

function deriveRenderScopes({ groups, noiseFilter }) {
	// Sample only scopes that are NOT noise-excluded and plausibly visible
	// containers: at most 5 selectors per cycle (bounded by contract).
	const scopes = [];
	for (const group of groups) {
		if (scopes.length >= 5) break;
		const evaluation = noiseFilter.evaluate(groupToNoiseContext(group));
		if (evaluation.ignored) continue;
		const selector = fingerprintToSelector(group.container);
		if (selector) scopes.push({ selector, label: `group-${group.groupId}` });
	}
	return scopes;
}

function fingerprintToSelector(fingerprint) {
	if (typeof fingerprint !== 'string' || !fingerprint) return null;
	const idMatch = fingerprint.match(/#([A-Za-z][\w-]*)/);
	if (idMatch) return `#${idMatch[1]}`;
	return null;
}



async function settle(page, ms) {
	try {
		await page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});
	} catch { /* settle is best effort */ }
}

async function waitAbortable(ms, signal) {
	if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
	const end = Date.now() + ms;
	while (Date.now() < end && !signal.aborted) {
		await new Promise(resolve => setTimeout(resolve, Math.min(100, end - Date.now())));
	}
}
