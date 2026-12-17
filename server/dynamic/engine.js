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
import { installRecorder, readRecorder, recorderState, buildRecorderScript } from './recorder.js';
import { collectMutations } from './collector.js';
import { groupMutations } from './grouping.js';
import { deriveLifecycleEvent, deriveLifecycleEvents } from './lifecycle.js';
import { createDynamicNoiseFilter, parseCustomNoiseRules } from './noiseFilter.js';
import { installSpaWatch, createSpaMonitor } from './spa.js';
import { createAnimationMonitor } from './animation.js';
import { correlateDelayedContent } from './network.js';
import { installRenderSampler, readRenderSampler, sampleOnce } from './renderSampleScripts.js';
import { installLayoutShiftWatch, readLayoutShifts, disconnectLayoutShiftWatch } from './layoutShift.js';
import { evaluateSoftNavigation } from './routeContent.js';
import { isExpectedDisappearance, suppressIfReappeared, classifyLazyContent } from './routeChange.js';
import { analyzeRenderSamples } from './renderingDefects.js';
import { deriveStuckStates } from './stuckStates.js';
import { classifyDynamicObservation, toCandidateInput } from './classify.js';
import { persistDynamicEvents } from './history.js';
import { probeVideoCapability, createEvidenceCollector } from './evidence.js';
import { classifyComponents, validateComponent, getArchetype, COMPONENT_STATUSES } from './components.js';
import { deriveSkeletonObservations, validateSkeletonReplacement, skeletonToClassificationInput, DEFAULT_SKELETON_LIMITS } from './skeletonScreen.js';
import { validateLazyLoading, lazyToClassificationInputs, DEFAULT_LAZY_LIMITS } from './lazyLoading.js';
import { measureLayoutStability, DEFAULT_STABILITY_LIMITS, monitorGuard } from './layoutStability.js';
import { createCdpManager } from '../dom/cdp.js';
import { candidate as buildCandidate } from '../qa/findings.js';
import { createOperationalLogger } from '../operationalLogger.js';
import { deriveBrowserBrand, describeFallbackBrand, brandLabelForCode } from './browserBrand.js';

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
	/** Extended observation window when a loading indicator is being watched
	 * past the normal observe window (stuck detection needs the stuckMs span
	 * to elapse while the engine still watches — Phase 09 D9). 0 = disabled. */
	stuckObserveMs: 0,
	/** Window within which a declared component must appear after trigger. */
	componentVisibleWithinMs: 1500,
	/** Bounded post-route re-inspection window after an SPA route change
	 * (Phase 09 C). 0 disables re-inspection. */
	reinspectMs: 1200,
	/** Window within which a skeleton screen must be replaced by content
	 * (SF2, #23274). Falls back to DEFAULT_SKELETON_LIMITS. */
	skeletonReplaceWithinMs: 8000,
	/** SF5 (#23277): run visibility-based lazy-loading validation as part of
	 * the cycle (bounded read + one approach scroll). 0/false disables. */
	lazyValidation: true,
	/** SF5 limits override (DEFAULT_LAZY_LIMITS). */
	lazyLimits: {},
	/** SF6 (#23278): run the geometry-approximation layout stability sampler
	 * when the official Layout Instability API is not available. */
	layoutStability: true,
	/** SF6 limits override (DEFAULT_STABILITY_LIMITS). */
	stabilityLimits: {},
});

/**
 * runDynamicTests — one full passive dynamic cycle against a page.
 * All failures are honest statuses with reasons; never a throw.
 */
export async function runDynamicTests({ session, runStore, page, url, bridge, env = process.env, repository = null, artifactStore = null, signal = null, options = {} } = {}) {
	const opts = { ...DEFAULT_DYNAMIC_OPTIONS, ...options };
	// #24955: engine-start timestamp — network correlation only considers
	// responses that landed after the engine began observing.
	const cycleStartedAt = Date.now();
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
	// Phase 09 B (#22715): run context for context-complete history records —
	// execution/browser identity from the bridge or session, honestly null
	// when absent (never invented). The connection info on the bridge comes
	// from the Phase 02 connection result.
	// Phase 09 Edge (#24365): brand-honest browser identity — a branded
	// binary (Microsoft Edge, Chrome, Brave, Opera) runs on the chromium
	// engine; browserEngine stays 'chromium' (engine honesty) while
	// browserName/browserBrand record the REAL brand that launched, with the
	// honest fallback note when the branded binary failed and the bundled
	// engine ran instead. Facts come from the bridge's brandFacts() (real
	// launch outcome) or the session's observed runtimeFacts.
	const brandFacts = (typeof bridge?.brandFacts === 'function' ? bridge.brandFacts() : null)
		?? session?.runtimeFacts?.brandedBinary ?? null;
	let brandIdentity = null;
	if (brandFacts?.path && brandFacts.fallbackUsed) {
		brandIdentity = describeFallbackBrand({
			requestedBrowserName: brandLabelForCode(brandFacts.browserCode ?? session?.environmentSnapshot?.browserCode) ?? session?.environmentSnapshot?.browser ?? null,
			error: brandFacts.error ?? null,
		});
	} else if (brandFacts?.path) {
		brandIdentity = deriveBrowserBrand({
			browserEngine: bridge?.engine ?? bridge?.connectionInfo?.browserEngine ?? null,
			browserVersion: bridge?.connectionInfo?.browserVersion ?? (typeof bridge?.version === 'function' ? bridge.version() : null),
			brandedBinary: brandFacts,
			browserCode: brandFacts.browserCode ?? session?.environmentSnapshot?.browserCode ?? null,
			browserName: session?.environmentSnapshot?.browser ?? null,
		});
	}
	const runContext = {
		executionId: bridge?.connectionInfo?.executionId ?? session?.executionId ?? null,
		testRunId: bridge?.connectionInfo?.testRunId ?? session?.testRunId ?? null,
		browserEngine: bridge?.engine ?? bridge?.connectionInfo?.browserEngine ?? null,
		browserVersion: bridge?.connectionInfo?.browserVersion ?? null,
		// Phase 09 Edge (#24365): brand facts, additive (null when no branded
		// binary ran — never invented).
		browserName: brandIdentity?.browserName ?? null,
		browserBrand: brandIdentity?.browserBrand ?? null,
		brandFallback: brandIdentity?.brandFallback ?? false,
	};
	const classifications = [];
	const statuses = [];
	const noiseRulesApplied = new Set();
	const cdp = bridge ? createCdpManager({ bridge }) : null;
	const evidenceCollector = createEvidenceCollector({ artifactStore, session, policy: {} });
	const runtimeFacts = {
		browser: runContext.browserEngine ?? null,
		browserVersion: runContext.browserVersion ?? null,
		engine: runContext.browserEngine ?? null,
		// Phase 09 Edge (#24365): brand-honest display identity.
		browserName: runContext.browserName ?? null,
		browserBrand: runContext.browserBrand ?? null,
		brandFallback: runContext.brandFallback ?? false,
		viewport: session?.viewport ?? null,
	};
	let layoutShiftAvailable = false;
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
		// #24955: baseline element-visibility snapshot at engine start. The
		// render sampler only installs at step 5 (post-harvest, post-stuck
		// waits — 10s+ in on /disappear-style pages where the element is
		// already gone). detectDisappearance needs a first VISIBLE sample to
		// anchor "sustained gone"; this whole-DOM visibility snapshot (bounded,
		// read-only) provides that anchor from the earliest moment the engine
		// could observe. Fingerprints use the recorder's shape
		// (tag|#id|text) so they correlate with mutation groups.
		let baselineVisibility = null;
		try {
			baselineVisibility = await page.evaluate(() => {
				const out = [];
				const MAX = 60;
				for (const el of document.body ? document.body.querySelectorAll('*') : []) {
					if (out.length >= MAX) break;
					if (!el.id && !(el.className && String(el.className).trim())) continue;
					const r = el.getBoundingClientRect();
					let visible = false;
					try {
						const style = window.getComputedStyle(el);
						visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && r.width > 0 && r.height > 0;
					} catch {}
					const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
					out.push({
						fingerprint: el.tagName ? String(el.tagName).toLowerCase() + (el.id ? '|' + '#' + el.id : '') + '|' + text : null,
						selector: el.id ? '#' + el.id : null,
						tag: el.tagName ? String(el.tagName).toLowerCase() : null,
						text,
						visible,
					});
				}
				return { at: Date.now(), elements: out };
			});
		} catch { /* best-effort baseline; absence never blocks the run */ }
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
		// Phase 09 B (#22715): install recorders on same-origin child frames too,
		// so frame mutations are captured with the frame's real identity (the
		// collector drains per-frame recorders). Cross-origin frames are skipped
		// honestly — their documents are unreachable. Failures never fail the run.
		let frameRecordersInstalled = 0;
		try {
			for (const frame of page.frames()) {
				if (frame === page.mainFrame()) continue;
				if (frame.isDetached?.()) continue;
				try {
					const script = buildRecorderScript({ cap: opts.recorderCap });
					await frame.evaluate(script);
					frameRecordersInstalled++;
				} catch (error) {
					// Cross-origin/unreachable frames surface in frameCoverage
					// instead; installing a recorder is best-effort only.
				}
			}
		} catch { /* frames() itself never throws; defensive only */ }
		if (frameRecordersInstalled > 0) {
			report.summary.frameRecordersInstalled = frameRecordersInstalled;
		}
		// D3 fix: actually install the SPA watch on the document. Without this
		// the monitor drained nothing (spNavigations always 0 in production).
		// #24955: click recorder — honest trigger-dispatch evidence for
		// component validation. Without it, a component exercised by the
		// runner's interaction (route.interact) is indistinguishable from an
		// unexercised one during the passive window. Recorded from a capture
		// listener BEFORE the engine reads it at classification time.
		try {
			await page.evaluate(() => {
				if (window.__qaseClickRec) return;
				const rec = { clicks: [] };
				const handler = (e) => {
					try {
						const t = e.target;
						if (!t || t.nodeType !== 1) return;
						rec.clicks.push({
							ts: Date.now(),
							tag: String(t.tagName || '').toLowerCase(),
							id: t.id || null,
							classes: t.classList ? Array.from(t.classList).slice(0, 20) : [],
							fingerprint: [
								String(t.tagName || '').toLowerCase(),
								t.id ? '#' + t.id : '',
								(t.getAttribute && t.getAttribute('role')) ? '[role=' + t.getAttribute('role') + ']' : '',
								(t.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
							].join('|'),
						});
					} catch { /* never let recording break the app */ }
				};
				document.addEventListener('click', handler, true);
				window.__qaseClickRec = rec;
			});
		} catch { /* click recorder is best-effort evidence, never a gate */ }
		try {
			await installSpaWatch(page);
		} catch (error) {
			report.reasons.push(`SPA watch install failed: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`);
		}
		// Phase 09 C (R5): Layout Instability API watch — passive, honest
		// capability record, buffered entries cover the pre-install window.
		try {
			await installLayoutShiftWatch(page);
		} catch { /* unsupported/failed installs are recorded by readLayoutShifts */ }
		const animationDeclaredAt = Date.now();
		spaMonitor = createSpaMonitor({ page, session });

		// ---- 2. Animation monitor (CDP + WAAPI + CSS, passive).
		animationMonitor = createAnimationMonitor({ page, session, cdp, limits: { neverStartedTimeoutMs: opts.animationTimeoutMs }, declaredAt: animationDeclaredAt });
		const animationStart = await animationMonitor.start();

		// ---- 3. Passive observation window: mutations + SPA + animations.
		if (signal?.aborted) { report.status = DYNAMIC_STATUS.SKIPPED; report.reasons.push('Aborted before observation.'); return finalize(); }
		// Phase 09 C (R3): main-content fingerprint BEFORE the window — the
		// soft-navigation verdict needs before/after text around the cycle.
		const contentBefore = await readMainContent(page);
		const urlBefore = page.url();
		const documentKeyAtStart = await readDocumentKey(page);
		await waitAbortable(opts.observeMs, signal);
		if (signal?.aborted) report.reasons.push('Aborted mid-observation; results are partial.');

		const spa = await spaMonitor.drain();
		if (spa.status === 'completed') {
			// Phase 09 C: click-intent records are intents, not navigations —
			// counted separately so spNavigations stays honest.
			const intents = spa.navigations.filter(n => n.kind === 'click-intent');
			const navigations = spa.navigations.filter(n => n.kind !== 'click-intent');
			report.summary.spNavigations = navigations.length;
			if (intents.length) report.summary.navigationIntents = intents.length;
			for (const navigation of navigations) {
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

		// ---- 3b. SPA route change → bounded re-inspection (Phase 09 C, R1).
		// When a same-document SPA navigation changed the route (documentKey
		// change on a document that did NOT reload), the recorder ring is
		// drained (pre-route records KEPT and re-fed to the collector as
		// `prior` — #22746 review W1: never discarded) and the engine waits one
		// bounded post-route window so post-route mutations accumulate.
		// Deduped by route pair; never modifies app routing.
		let priorDrain = null;
		const reinspection = await reinspectAfterRouteChange({ page, spa, options: opts, signal });
		if (reinspection.status === 'reinspected') {
			priorDrain = reinspection.drained;
			report.summary.routeReinspections = (report.summary.routeReinspections ?? 0) + 1;
			// The post-route window re-reads the SPA watch so any follow-on
			// signals during re-inspection are recorded too (not double-counted:
			// the monitor's idempotency ids dedupe them).
			const followOn = await spaMonitor.drain();
			if (followOn.status === 'completed') {
				report.summary.spNavigations += followOn.navigations.filter(n => n.kind !== 'click-intent').length;
			}
		} else if (reinspection.status === 'skipped') {
			report.reasons.push(reinspection.reason);
		}

		// ---- 3b-2. Soft-navigation verdict (Phase 09 C, R3): a big content
		// change with NO URL and NO document change is a soft navigation;
		// below threshold stays an honest content update. Wired into the cycle
		// (routeContent.evaluateSoftNavigation was previously never called).
		const contentAfter = await readMainContent(page);
		const urlAfter = page.url();
		const documentKeyAfter = await readDocumentKey(page);
		let softNavigation = null;
		try {
			softNavigation = evaluateSoftNavigation({
				beforeText: contentBefore,
				afterText: contentAfter,
				urlBefore,
				urlAfter,
				documentKeyBefore: documentKeyAtStart,
				documentKeyAfter,
			});
			if (softNavigation?.isSoftNavigation) {
				report.summary.softNavigations = (report.summary.softNavigations ?? 0) + 1;
				const classification = classifyDynamicObservation({
					source: 'spa',
					details: {
						reason: softNavigation.reason,
						changedRatio: softNavigation.changedRatio,
						pageUrl: report.pageUrl,
						...context,
					},
				});
				classifications.push(classification);
			}
		} catch { /* soft navigation is best-effort, never fails the cycle */ }

		// ---- 3c. Broken navigation / navigation interruption (Phase 09 C, R2).
		// A navigation intent that never landed (page error in a click handler
		// with preventDefault, or an SPA link whose URL never changed) is a
		// broken navigation. Evidence contract (#22746 review, round 2 R2-1):
		// a page error AND a navigation intent whose target route was never
		// reached by ANY subsequent navigation or the final URL — an error
		// alone is a runtime event, and a SUCCESSFUL navigation (even one whose
		// link target differs from the landing route — e.g. a self-targeting
		// anchor whose handler pushStates elsewhere) satisfies the intent.
		// Matching is EXACT-path (origin-stripped), never substring.
		const pageErrors = (bridge?.log?.pageErrors ?? []).slice(0, 50);
		if (pageErrors.length && spa.status === 'completed') {
			const spaRecords = spa.navigations ?? [];
			const intents = spaRecords.filter(n => n.kind === 'click-intent');
			// Routes actually reached: every navigation record's target plus the
			// final URL, all normalized to exact paths.
			const reachedPaths = new Set([pathOf(page.url())]);
			for (const n of spaRecords) {
				if (n.kind === 'click-intent') continue;
				if (n.to) reachedPaths.add(pathOf(n.to));
			}
			// A click-intent is satisfied when its target was reached directly
			// OR any navigation happened after it (the app handled the click —
			// it landed SOMEWHERE; an error + a landing is not a broken nav).
			const navTimestamps = spaRecords.filter(n => n.kind !== 'click-intent').map(n => n.timestamp);
			const unmatched = [];
			for (const intent of intents) {
				const to = String(intent.to ?? '');
				if (!to) continue;
				if (reachedPaths.has(pathOf(to))) continue;
				const landingAfter = navTimestamps.some(t => Number.isFinite(t) && t >= (intent.timestamp ?? 0));
				if (landingAfter) continue; // handled — landed elsewhere, successfully
				unmatched.push(to);
			}
			if (unmatched.length) {
				for (const error of pageErrors.slice(0, 5)) {
					const classification = classifyDynamicObservation({
						source: 'spa',
						defectKind: 'broken-navigation',
						details: {
							reason: `Navigation handler threw (${String(error.message ?? '').slice(0, 200)}); the intended route was never reached.`,
							pageError: String(error.message ?? '').slice(0, 300),
							attemptedRoutes: unmatched.slice(0, 5),
							urlAfter: page.url(),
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
		}

		// #24955: the never-started grace window (animationTimeoutMs, default
		// 10s) is measured from declaredAt (engine start). The passive window
		// (settle+observe, ~2.4s default) usually ends BEFORE the grace does,
		// so a first harvest inside the grace reports nothing — the declared-
		// but-never-runs defect is invisible. When declared nodes exist and
		// the grace hasn't elapsed, wait the bounded remainder and re-harvest
		// (the declared-scan re-reads; elements that started animating in the
		// meantime are observed and exempt). Aborted signals stop the wait.
		// #24955: the never-started grace window (animationTimeoutMs, default
		// 10s) is measured from declaredAt (engine start). The passive window
		// (settle+observe, ~2.4s default) ends BEFORE the grace does, so a
		// harvest inside the grace reports nothing for the declared-never-runs
		// defect. When declared animation/transition nodes exist and the grace
		// hasn't elapsed, wait the bounded remainder FIRST (the in-page watch
		// keeps listening; run/start/cancel/end completion events accumulate)
		// and harvest ONCE afterwards — a first harvest would DRAIN the
		// completed-events ring (read() splices) and a second harvest would
		// lose the "observed running" evidence. Aborted signals stop the wait
		// early; the harvest then takes whatever evidence exists.
		const declaredNodesNow = await animationDeclaredCount(page);
		if (declaredNodesNow > 0
			&& Number.isFinite(opts.animationTimeoutMs)
			&& (Date.now() - animationDeclaredAt) < opts.animationTimeoutMs) {
			const remainMs = opts.animationTimeoutMs - (Date.now() - animationDeclaredAt);
			await waitAbortable(Math.max(remainMs, 0), signal);
		}
		const animationHarvest = await animationMonitor.harvest({ scope: null });
		if (animationHarvest.status === 'completed') {
			report.summary.animationEvents = (animationHarvest.records ?? []).length;
			const animationRecords = animationHarvest.records ?? [];
			const neverStarted = animationHarvest.neverStarted ?? [];
			// Only never-started (declared but absent) and incomplete end
			// states are defect candidates; running/finished are informational.
			for (const record of neverStarted) {
				// #24955: a declared animation/transition on an element that is
				// not currently rendered (zero box or fully outside the
				// viewport — a collapsed accordion panel, a closed off-screen
				// nav drawer) CANNOT run: dormant capability, not a defect. The
				// verdict for those is an honest informational note; only a
				// VISIBLE element whose declared animation never started is a
				// defect candidate. (Interactive components are exercised via
				// the runner's interaction routes; the passive engine never
				// dispatches triggers.)
				const rendered = await probeRenderedState(page, record.targetFingerprint);
				const notRendered = rendered !== null && !rendered;
				const classification = classifyDynamicObservation({
					source: 'animation',
					defectKind: notRendered ? undefined : 'incomplete-animation-state',
					details: {
						reason: notRendered
							? (record.reason ?? '') + ' The element is not rendered (zero box or off-screen) — dormant declared animation, informational.'
							: (record.reason ?? `Animation ${record.animationId} declared but never observed running.`),
						animationId: record.animationId,
						animationType: record.animationType,
						animationState: notRendered ? 'never-started-dormant' : 'never-started',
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
		const collected = await collectMutations({ page, session, limits: {}, prior: priorDrain });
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

		// Phase 09 B (#22715): frame + shadow coverage surfaces (honest).
		if (collected.frameCoverage) {
			report.summary.framesObserved = collected.frameCoverage.collectibleFrames;
			if (collected.frameCoverage.frameSkips?.length) {
				report.reasons.push(`Frame recorder skips: ${collected.frameCoverage.frameSkips.map(s => `${s.frameId} (${s.reason})`).join('; ').slice(0, 300)}`);
			}
		}
		if (collected.shadowCoverage) {
			report.summary.shadowRootsObserved = collected.shadowCoverage.openObserved;
		}
		// Phase 09 B (#22715): cross-group move correlation — the labeled
		// heuristic pairs remove+add of the same fingerprint across groups.
		const crossGroupMoves = deriveLifecycleEvents(groups, context).filter(r => r.events?.some(e => e.heuristic === 'cross-group-fingerprint-pair'));
		report.summary.crossGroupMoves = crossGroupMoves.length;
		report.summary.lifecycleEvents += crossGroupMoves.length;

		for (const group of groups) {
			const evaluation = noiseFilter.evaluate(groupToNoiseContext(group));
			if (evaluation.appliedRuleIds?.length) evaluation.appliedRuleIds.forEach(id => noiseRulesApplied.add(id));
			const lifecycle = deriveLifecycleEvent(group, {});
			if (lifecycle?.events?.length) report.summary.lifecycleEvents += lifecycle.events.length;
			// Phase 09 B (#22715): the DOM context this group happened in —
			// real frameId (child-frame recorders stamp it) and shadow host
			// fingerprint (recorder captured at mutation time). Honest nulls.
			const groupContext = groupContextOf(group);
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
					context: groupContext,
					...context,
				},
			});
			// Mutation groups are flagged only via the noise filter: an
			// unignored sustained removal is surfaced by stuck/disappearance
			// detectors, not by raw mutation volume.
			if (!classification.finding) classifications.push(classification);
		}

	// ---- 5. Rendering sampling on defect-suspect scopes.
	const suspectScopes = deriveRenderScopes({ groups, noiseFilter });
	if (suspectScopes.length) {
		try {
			const descriptors = suspectScopes.map(s => ({ selector: s.selector, label: s.label, tag: s.tag, text: s.text }));
			await installRenderSampler(page, { descriptors, intervalMs: opts.renderSampleIntervalMs });
			samplerInstalled = true;
			// #24955: baseline sample immediately after install — an element
			// that is VISIBLE now and gone in the periodic samples is the
			// sustained-gone pattern; without a baseline the first periodic
			// sample already postdates the disappearance (target vanished
			// during the observe window, before step 5 runs), so
			// detectDisappearance had no "visible at window start" evidence.
			await sampleOnce(page).catch(() => {});
				await waitAbortable(Math.min(opts.renderMaxSamples * opts.renderSampleIntervalMs, 3000), signal);
					const read = await readRenderSampler(page);
					const scopeSamples = read?.samples?.length ? read.samples : [];
					// #24955: baseline-visibility anchor. If the step-1 whole-DOM
					// snapshot saw this scope's element VISIBLE at engine start,
					// but every render sample (all taken later) is gone, that IS
					// the sustained-gone pattern: prepend a synthetic first
					// visible sample so detectDisappearance has its anchor. The
					// periodic samples alone start AFTER the element vanished
					// (sampler installs at step 5, 10s+ in), so without this
					// anchor lastVisibleIndex === -1 and the defect is invisible.
					if (baselineVisibility?.elements?.length) {
						for (const scope of suspectScopes) {
							const periodic = scopeSamples.filter(s => s.label === scope.label);
							if (!periodic.length || periodic.some(s => s.visible)) continue;
							const base = baselineVisibility.elements.find(e => {
								if (e.selector && e.selector === scope.selector) return true;
								if (e.tag && scope.tag && e.tag === scope.tag && e.text && scope.text && e.text === scope.text) return true;
								return false;
							});
							if (!base || !base.visible) continue;
							scopeSamples.unshift({
								scopeIndex: 0,
								label: scope.label,
								t: baselineVisibility.at,
								present: true,
								visible: true,
								opacity: 1,
								visibility: 'visible',
								rect: null,
								scrollX: null,
								scrollY: null,
								fingerprint: base.fingerprint,
								baseline: true,
							});
						}
					}
					if (scopeSamples.length) {
						const byLabel = {};
						for (const sample of scopeSamples) (byLabel[sample.label] ??= []).push(sample);
						for (const scope of suspectScopes) {
							const samples = byLabel[scope.label] ?? [];
							if (!samples.length) continue;
							const analysis = analyzeRenderSamples({ samples, context: { ...context, elementFingerprint: samples[0].fingerprint, limits: { sampleIntervalMs: opts.renderSampleIntervalMs } } });
							report.summary.renderingObservations += 1;
							for (const defect of analysis.defects ?? []) {
								// Phase 09 C (R4): expected-disappearance suppression +
								// bounded reappearance re-check. A would-be
								// unexpected-disappearance finding is checked against
								// modal-close / navigation / same-role-replacement
								// evidence; if expected, it is recorded as an expected
								// observation (not a finding). If unexpected, a bounded
								// re-check looks for reappearance before the finding
								// stands. observedFingerprints records what was watched.
								if (defect.type === 'unexpected-disappearance') {
									const candidate = { elementFingerprint: samples[0].fingerprint, goneAt: samples[samples.length - 1]?.t ?? Date.now() };
									(report.summary.observedFingerprints ??= []).push(candidate.elementFingerprint);
									const expectation = isExpectedDisappearance(candidate, {
										spaNavigations: spa.status === 'completed' ? spa.navigations : [],
										dialogs: bridge?.log?.dialogs ?? [],
										groups,
										windowMs: 2500,
									});
									if (expectation.expected) {
										report.summary.expectedDisappearances = (report.summary.expectedDisappearances ?? 0) + 1;
										const classification = classifyDynamicObservation({
											source: 'mutation',
											expected: true,
											details: {
												reason: `Expected disappearance (${expectation.reason}: ${expectation.detail}).`,
												elementFingerprint: candidate.elementFingerprint,
												disappearanceReason: expectation.reason,
												pageUrl: report.pageUrl,
												...context,
											},
										});
										classifications.push(classification);
										continue;
									}
									// Unexpected: bounded reappearance re-check — one
									// live presence probe within the post-window.
									const presentAtRecheck = await probePresence(page, scope.selector, scope.tag, scope.text);
									const reappeared = suppressIfReappeared({
										candidate,
										presentAtRecheck,
										recheckAt: Date.now(),
										goneAt: candidate.goneAt,
										windowMs: 2500,
									});
									if (reappeared) {
										report.summary.reappearances = (report.summary.reappearances ?? 0) + 1;
										continue; // came back — not a finding, not recorded as one
									}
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

		// ---- 5b. Layout Instability API (Phase 09 C, R5) — passive observer,
		// honest capability record. Installed for the whole cycle (buffered
		// entries include pre-install shifts via buffered: true); entries with
		// hadRecentInput are user-scroll artifacts, excluded from findings but
		// recorded for diagnostics. Never fabricates shifts when unsupported.
		const shifts = await readLayoutShifts(page);
		report.summary.layoutShiftCapability = shifts.supported ? 'layout-instability-api' : 'not-supported';
		layoutShiftAvailable = Boolean(shifts.supported);
		if (shifts.supported && (shifts.entries ?? []).length) {
			report.summary.layoutShiftEntries = shifts.entries.length;
			const significant = (shifts.entries ?? []).filter(e => !e.hadRecentInput);
			for (const entry of significant) {
				const source = entry.sources?.[0]?.node ?? null;
				const classification = classifyDynamicObservation({
					source: 'rendering',
					defectKind: 'layout-shift',
					details: {
						reason: `Layout Instability API reported a shift of ${(entry.value ?? 0).toFixed(4)} at ${Math.round(entry.startTime)}ms${source ? ` (source: ${String(source).slice(0, 120)})` : ''}.`,
						shiftScore: entry.value,
						startTime: entry.startTime,
						elementFingerprint: source,
						sources: entry.sources ?? [],
						pageUrl: report.pageUrl,
						...context,
					},
				});
				classifications.push(classification);
			}
			// Scroll-attributed entries (hadRecentInput) are recorded as
			// informational only — never findings.
			if ((shifts.entries ?? []).length > significant.length) {
				report.summary.layoutShiftScrollAttributed = (shifts.entries ?? []).length - significant.length;
			}
		}

		// ---- 6. Network correlation (response log from the bridge).
		// #24955: responses that landed BEFORE the engine started observing
		// are excluded — the initial navigation document (whose render
		// happened pre-recorder) manufactured a lazy-content-missing defect on
		// static pages whenever the observation window exceeded stuckMs (e.g.
		// the never-started grace wait). Only responses the engine could have
		// witnessed a render for are correlated.
		const logEvents = (bridge?.log?.responses ?? []).filter(entry => {
			if (!Number.isFinite(entry?.ts)) return true; // honest: keep untimestamped events rather than guess
			if (entry.ts < cycleStartedAt) {
				// A document response before start is the initial navigation —
				// its render predates the recorder by definition.
				if (String(entry.resourceType ?? '').toLowerCase() === 'document') return false;
				// Other pre-start responses (caches, redirects) carry no
				// observable render either — excluded from stuck claims.
				return false;
			}
			return true;
		}).map(entry => ({ ...entry }));
		if (logEvents.length) {
			// #22500 review finding: the observed-until timestamp bounds the
			// stuck claim — collection time is the honest end of observation.
			const correlation = correlateDelayedContent({ logEvents, groups, thresholds: { slowResponseMs: opts.slowResponseMs, slowRenderMs: opts.slowRenderMs }, observedUntil: Date.now() });
			for (const c of correlation.correlations) {
				if (c.classification === 'stuck' || c.classification === 'response-failed') continue; // stuck flows surface via stuckStates
				const classification = classifyDynamicObservation({
					source: 'network',
					details: { reason: c.reason, pageUrl: report.pageUrl, ...context, latency: c.renderLatencyMs },
				});
				if (!classification.finding) classifications.push(classification);
			}
			// Phase 09 C (R3): lazy-content classification — missing / delayed /
			// partial / failed / arrived / pending from the same correlations.
			// `missing` and `failed` are findings; the rest are observations.
			// Expected vocabulary comes from approved scenario expectations when
			// the caller provided them (session.expectedContent).
			const lazyRecords = classifyLazyContent({
				correlations: correlation.correlations,
				groups,
				expectedVocabulary: session?.expectedContent ?? {},
				thresholds: { slowRenderMs: opts.slowRenderMs },
			});
			for (const lazy of lazyRecords) {
				if (lazy.lazyClass === 'arrived' || lazy.lazyClass === 'pending') continue; // honest observations only
				const isFinding = lazy.lazyClass === 'missing' || lazy.lazyClass === 'failed';
				const classification = classifyDynamicObservation({
					source: 'network',
					defectKind: isFinding ? `lazy-content-${lazy.lazyClass}` : null,
					details: {
						reason: `Lazy content ${lazy.lazyClass}: ${lazy.reason}`,
						url: lazy.url,
						renderLatencyMs: lazy.renderLatencyMs,
						responseTs: lazy.responseTs,
						similarity: lazy.similarity ?? null,
						pageUrl: report.pageUrl,
						...context,
					},
				});
				if (isFinding) {
					classifications.push(classification);
				} else if (!classification.finding) {
					classifications.push(classification);
				}
			}
		}

		// ---- 7. Stuck states (loading health + hidden + detached + incomplete).
		const loadingObservations = deriveLoadingObservations({ groups, page });
		// D9 fix: real in-flight state from the bridge log — count content-type
		// requests whose response has not landed by the observation end.
		const inflight = computeInflight(logEvents, Date.now());
		if (loadingObservations.length || (animationHarvest.records ?? []).length) {
			// D9 fix: when the caller asks for a stuck observation window, keep
			// watching the loading elements past the normal window so the
			// stuckMs threshold can elapse while the engine still observes.
			if (opts.stuckObserveMs > 0 && loadingObservations.length) {
				await waitAbortable(opts.stuckObserveMs, signal);
			}
			const stuckRecords = deriveStuckStates({
				loadingObservations: await refreshLoadingObservations(loadingObservations, page, Date.now()),
				inflight: computeInflight(logEvents, Date.now()),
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

		// ---- 7b. Skeleton screen validation (SF2, #23274): skeleton → content
		// swap observed from the SAME mutation groups — no extra watches. The
		// live probe re-reads the skeleton element's busy state once, bounded;
		// statuses map into the stuck-loading / incomplete-content families.
		const skeletonObservations = deriveSkeletonObservations(groups);
		if (skeletonObservations.length) {
			report.summary.skeletonScreens = skeletonObservations.length;
			const skeletonStatuses = {};
			for (const observation of skeletonObservations.slice(0, 50)) {
				const liveProbe = await probeSkeletonState(page, observation);
				const validation = validateSkeletonReplacement({ observation, liveProbe, limits: { replaceWithinMs: opts.skeletonReplaceWithinMs ?? DEFAULT_SKELETON_LIMITS.replaceWithinMs }, context: { ...context, now: Date.now() } });
				if (!validation?.status) continue;
				skeletonStatuses[validation.status] = (skeletonStatuses[validation.status] ?? 0) + 1;
				const input = skeletonToClassificationInput(validation, { pageUrl: report.pageUrl, ...context });
				if (!input) continue;
				const classification = classifyDynamicObservation(input);
				if (classification.finding || !classification.dynamicClass) {
					classifications.push(classification);
				} else if (!classification.finding) {
					classifications.push(classification);
				}
				if (classification.finding) {
					const evidence = await evidenceCollector.collect({ classification, page, stage: 'after' });
					if (evidence) classification.details.evidenceRef = evidence.record?.screenshotArtifactId ?? null;
				}
			}
			report.summary.skeletonStatuses = skeletonStatuses;
		}

		// ---- 7c. Visibility-based lazy-loading validation (SF5, #23277):
		// bounded read of lazy-candidate media + one approach scroll;
		// intentionally-deferred resources are NEVER flagged, only honest
		// not-loading / broken-on-approach states become defect candidates.
		if (opts.lazyValidation !== false && opts.lazyValidation !== 0) {
			const lazyGuard = monitorGuard('lazy-validation', () => validateLazyLoading({
				page, options: { ...DEFAULT_LAZY_LIMITS, ...opts.lazyLimits }, runtimeFacts: { ...runtimeFacts, pageUrl: report.pageUrl }, scroll: true,
			}), { onError: rec => report.reasons.push(`Lazy-validation monitor error: ${rec.message}`) });
			const lazyReport = await lazyGuard();
			if (lazyReport) {
				report.summary.lazyCandidates = lazyReport.elements.length;
				const lazyStatuses = {};
				for (const el of lazyReport.elements) lazyStatuses[el.status] = (lazyStatuses[el.status] ?? 0) + 1;
				report.summary.lazyStatuses = lazyStatuses;
				for (const input of lazyToClassificationInputs(lazyReport, { pageUrl: report.pageUrl, ...context })) {
					const classification = classifyDynamicObservation(input);
					classifications.push(classification);
					if (classification.finding) {
						const evidence = await evidenceCollector.collect({ classification, page, stage: 'after' });
						if (evidence) classification.details.evidenceRef = evidence.record?.screenshotArtifactId ?? null;
					}
				}
			}
		}

		// ---- 7d. Layout stability sampling (SF6, #23278): geometry
		// approximation on engines without the Layout Instability API (WebKit),
		// honest deferral when official entries are available (Chromium).
		if (opts.layoutStability !== false && opts.layoutStability !== 0 && !layoutShiftAvailable) {
			const stabilityGuard = monitorGuard('layout-stability', () => measureLayoutStability({
				page, options: { ...DEFAULT_STABILITY_LIMITS, ...opts.stabilityLimits },
			}), { onError: rec => report.reasons.push(`Stability monitor error: ${rec.message}`) });
			const stabilityReport = await stabilityGuard();
			if (stabilityReport) {
				report.summary.layoutStability = {
					status: stabilityReport.status,
					method: stabilityReport.method,
					samples: stabilityReport.samples,
					movers: stabilityReport.movers?.length ?? 0,
					note: stabilityReport.note ?? null,
				};
				if (stabilityReport.status === 'unstable') {
					// Honest observation feeding layout analysis — never auto-filed.
					classifications.push(classifyDynamicObservation({
						source: 'rendering',
						defectKind: 'layout-instability-observed',
						details: {
							reason: stabilityReport.reason,
							method: stabilityReport.method,
							movers: stabilityReport.movers,
							pageUrl: report.pageUrl,
							...context,
							uncertain: true,
						},
					}));
				}
			}
		}

		// ---- 8. Component archetype detection + validation (D7).
		// #24955: read the in-page click recorder BEFORE validation so an
		// interactive component exercised by the runner's route.interact click
		// carries honest triggerDispatched evidence.
		let clickRecords = [];
		try {
			clickRecords = await page.evaluate(() => (window.__qaseClickRec ? window.__qaseClickRec.clicks : []));
		} catch { clickRecords = []; }
		const componentRecords = await detectAndValidateComponents({ page, groups, noiseFilter, context, limits: { visibleWithinMs: opts.componentVisibleWithinMs }, clicks: clickRecords });
		report.summary.componentsDetected = componentRecords.length;
		for (const record of componentRecords) {
			const classification = classifyDynamicObservation({
				source: 'component',
				defectKind: record.status === COMPONENT_STATUSES.VISIBLE_IN_TIME ? undefined : record.status,
				details: {
					reason: record.reason,
					componentId: record.componentId,
					archetypeId: record.archetypeId,
					archetypeLabel: record.archetypeLabel,
					elementFingerprint: record.elementFingerprint,
					responseLatencyMs: record.responseLatencyMs,
					pageUrl: report.pageUrl,
					...context,
				},
			});
			if (!classification.finding) classifications.push(classification);
			else {
				classifications.push(classification);
				const evidence = await evidenceCollector.collect({ classification, page, stage: 'after' });
				if (evidence) classification.details.evidenceRef = evidence.record?.screenshotArtifactId ?? null;
			}
		}

		// ---- 9. Honest aggregation + history + findings.
		const classificationsStatus = aggregateDynamicStatus(statuses.length ? statuses : [DYNAMIC_STATUS.COMPLETED]);
		const history = await persistDynamicEvents({
			session, runStore, repository,
			pageUrl: report.pageUrl,
			classifications,
			classificationsStatus,
			noiseRulesApplied: [...noiseRulesApplied],
			runContext,
			// Phase 09 D: honest evidence-stages per event (only stages that ran).
			evidenceStages: classification => evidenceCollector.stagesFor?.(classification) ?? [],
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
		report.summary.classifications = report.classifications?.length ?? classifications.length;
		report.classifications = classifications.slice(0, opts.maxEvents);
		// Phase 09 D: taxonomy + lifecycle breakdowns from the real records.
		report.summary.classCounts = {};
		for (const classification of report.classifications) {
			const key = classification.dynamicClass;
			if (key) report.summary.classCounts[key] = (report.summary.classCounts[key] ?? 0) + 1;
		}
		report.summary.findingLifecycleCounts = {};
		for (const classification of report.classifications) {
			const key = classification.findingLifecycle ?? 'detected';
			report.summary.findingLifecycleCounts[key] = (report.summary.findingLifecycleCounts[key] ?? 0) + 1;
		}
		report.noiseRulesApplied = [...noiseRulesApplied];
		report.evidence = evidenceCollector.records;
		report.history = historyRef;
		report.video = probeVideoCapability({ context: null });
		// Phase 11 Safari (#23423): honest browser/execution identity on the
		// report so downstream consumers (domTestGen context) can scope
		// Safari-compat cases to REAL engine facts. All fields null when
		// absent — never invented.
		report.runContext = {
			executionId: runContext.executionId ?? null,
			testRunId: runContext.testRunId ?? null,
			browserEngine: runContext.browserEngine ?? null,
			browserVersion: runContext.browserVersion ?? null,
			// Phase 09 Edge (#24365): brand identity (null when no branded
			// binary ran — additive, legacy consumers unaffected).
			browserName: runContext.browserName ?? null,
			browserBrand: runContext.browserBrand ?? null,
			brandFallback: runContext.brandFallback ?? false,
		};
		disposeAll();
		return report;
	}

	function disposeAll() {
		try { animationMonitor?.dispose?.(); } catch { /* idempotent */ }
		try { spaMonitor?.dispose?.(); } catch { /* idempotent */ }
		try { cdp?.dispose?.(); } catch { /* idempotent */ }
		// D1 fix: full in-page cleanup — recorder disconnect + render sampler
		// stop + animation watch listener removal. All best-effort, never throw.
		if (recorderInstalled) {
			try { page.evaluate(() => window.__qaseMutRec ? window.__qaseMutRec.disconnect() : null).catch(() => {}); } catch { /* page may be gone */ }
			// Phase 09 B: per-frame recorders too (same best-effort contract).
			try {
				for (const frame of page.frames()) {
					if (frame === page.mainFrame()) continue;
					frame.evaluate(() => window.__qaseMutRec ? window.__qaseMutRec.disconnect() : null).catch(() => {});
				}
			} catch { /* frames may be gone */ }
		}
		if (samplerInstalled) {
			try { page.evaluate(() => window.__qaseRenderSampler ? window.__qaseRenderSampler.stop() : null).catch(() => {}); } catch { /* page may be gone */ }
		}
		try { page.evaluate(() => window.__qaseAnimWatch ? window.__qaseAnimWatch.disconnect() : null).catch(() => {}); } catch { /* page may be gone */ }
		try { page.evaluate(() => window.__qaseLayoutShiftWatch ? window.__qaseLayoutShiftWatch.disconnect() : null).catch(() => {}); } catch { /* page may be gone */ }
	}
}

/** D7: reads component-archetype candidates off the live page (bounded) and
 * classifies them against the registry. Interactive archetypes are validated
 * by OBSERVATION ONLY here (no trigger is dispatched by the dynamic engine —
 * triggering belongs to the functional/interaction engine); when a group's
 * records show the component appeared (or never did) during the window, that
 * observable evidence validates it. */
async function detectAndValidateComponents({ page, groups, noiseFilter, context, limits = {}, clicks = [] }) {
	if (!page || page.isClosed?.()) return [];
	let descriptors = [];
	try {
		descriptors = await page.evaluate(() => {
			const out = [];
			const root = document.body;
			if (!root) return out;
			const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
			let node = walk.nextNode();
			let seen = 0;
			while (node && seen < 200) {
				const attrs = [];
				for (const attr of node.attributes || []) {
					if (/^(value|password|token|secret|apikey|authorization|cookie|session)$/i.test(attr.name)) continue;
					attrs.push([String(attr.name), String(attr.value).slice(0, 120)]);
				}
				const text = (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
				const role = node.getAttribute ? (node.getAttribute('role') || null) : null;
				out.push({
					tag: String(node.tagName || '').toLowerCase(),
					id: node.id || null,
					classes: node.classList ? Array.from(node.classList).slice(0, 20) : [],
					role,
					attributes: attrs,
					text: text || null,
					// #24955: EXACT recorder fingerprint shape (tag|#id|[role=r]|text
					// — 4 segments, see recorder.js describeElement). The previous
					// 3-segment shape (tag|#id|text) never matched group fingerprints,
					// so every interactive component scored appeared=false and was
					// misclassified never-appeared/High on clean accordion/drawer/
					// autocomplete fixtures — a systematic false positive.
					fingerprint: [
						String(node.tagName || '').toLowerCase(),
						node.id ? '#' + node.id : '',
						role ? '[role=' + role + ']' : '',
						text || '',
					].join('|'),
				});
				seen += 1;
				node = walk.nextNode();
			}
			return out;
		});
	} catch { return []; }
	if (!Array.isArray(descriptors) || !descriptors.length) return [];
	const { matches } = classifyComponents(descriptors);
	const records = [];
	const groupFingerprints = new Map();
	for (const group of groups) {
		for (const record of group.records ?? []) {
			const fp = record.changed?.fingerprint ?? record.target?.fingerprint;
			if (fp) groupFingerprints.set(fp, group);
		}
	}
	const evaluationOf = (element) => {
		const group = groupFingerprints.get(element.fingerprint);
		if (!group) return null;
		return noiseFilter.evaluate(groupToNoiseContext(group));
	};
	// #24955: honest trigger evidence — was the component (or a container/
	// child of it) clicked during the window? A click fingerprint matches the
	// element, its parent chain (drawer wrapping a clicked nav), or its
	// children (container clicked via a child button).
	const clickedElement = (element) => {
		const clickFps = new Set((clicks ?? []).map(c => String(c.fingerprint ?? '')));
		const elFp = String(element?.fingerprint ?? '');
		if (clickFps.has(elFp)) return (clicks ?? []).find(c => String(c.fingerprint ?? '') === elFp) ?? null;
		// container/descendant match: any clicked fingerprint that shares the
		// element's #id or appears within the element's fingerprint text.
		const id = String(element?.id ?? '');
		for (const c of clicks ?? []) {
			const fp = String(c.fingerprint ?? '');
			if (!fp) continue;
			if (id && fp.includes('#' + id)) return c;
			// child click: the component's text contains the clicked element's
			// text (clicked a button inside the component scope).
			const clickText = (c.fingerprint ?? '').split('|').pop() ?? '';
			const elText = elFp.split('|').pop() ?? '';
			if (clickText && elText && elText.includes(clickText)) return c;
		}
		return null;
	};
	for (const entry of matches.slice(0, 40)) {
		const archetype = getArchetype(entry.archetypeId);
		if (!archetype) continue;
		const evaluation = evaluationOf(entry.element);
		// Observable outcome from the mutation window: appeared = the element
		// or its container gained mutations during the window (evidence of
		// dynamic behavior); triggerDispatched is honestly null unless the
		// click recorder saw a click on the component scope — then true.
		const appeared = Boolean(evaluation) && !evaluation.ignored;
		const clickMatch = clickedElement(entry.element);
		const outcome = {
			appeared,
			appearedAtMs: appeared ? (groupFingerprints.get(entry.element.fingerprint)?.endedAt ?? null) : null,
			triggeredAtMs: clickMatch?.ts ?? null,
			triggerDispatched: clickMatch ? true : null,
			triggerError: null,
			contentPresent: entry.element?.text ? true : null,
			closed: null,
			closedAtMs: null,
		};
		// Passive archetypes (notification/loading-indicator) are honest
		// observations, never defects by themselves.
		if (archetype.validatorKind === 'passive') {
			records.push({
				...validateComponent({ archetype, element: entry.element, outcome, limits, context: { ...context, sequence: records.length } }),
				validatorKind: 'passive',
				status: COMPONENT_STATUSES.VISIBLE_IN_TIME,
				reason: `Passive component observed (${archetype.label}); appearance: ${appeared ? 'dynamic' : 'static or pre-rendered'}.`,
			});
			continue;
		}
		const record = validateComponent({ archetype, element: entry.element, outcome, limits, context: { ...context, sequence: records.length } });
		if (record && record.status === COMPONENT_STATUSES.NEVER_APPEARED && outcome.triggerDispatched !== true) {
			// #24955: passive observation only — no trigger was dispatched by
			// this engine (triggerDispatched stays null), so an unexercised
			// interactive component is NOT a defect. A never-appeared defect
			// requires an exercised trigger (runner interaction route or an
			// observed trigger flip). Without one the honest status is
			// skipped: never-appeared on a passive accordion/drawer/autocomplete
			// fixture was a systematic false positive.
			record.status = COMPONENT_STATUSES.SKIPPED;
			record.reason = 'Interactive component not exercised during the passive window (no trigger dispatched) — verdict unavailable, not a defect.';
		}
		if (record) records.push(record);
	}
	return records;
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

/** Phase 09 B (#22715): the DOM context a mutation group happened in, from
 * the group's own records — real frameId (child-frame recorders stamp it,
 * 'main' otherwise) and shadow host descriptor when the recorder captured
 * one. Honest nulls; never invented. */
function groupContextOf(group) {
	const context = { frameId: 'main', contextId: null, shadowHostFingerprint: null, contextKind: 'page' };
	for (const record of group?.records ?? []) {
		if (record.frameId && record.frameId !== 'main') {
			context.frameId = record.frameId;
			context.contextKind = 'frame';
		}
		const shadow = record.target?.shadow ?? record.changed?.shadow ?? null;
		if (shadow?.hostFingerprint) {
			context.shadowHostFingerprint = shadow.hostFingerprint;
			context.contextKind = 'shadow';
		}
	}
	return context;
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
		if (selector) {
			// D8: tag/text are passed so the in-page sampler can fall back to
			// content matching when the selector is not id-based.
			const parts = String(group.container ?? '').split('|');
			scopes.push({
				selector,
				label: `group-${group.groupId}`,
				tag: parts[0] || null,
				text: parts.length > 1 ? parts[parts.length - 1] || null : null,
			});
		}
	}
	return scopes;
}

function fingerprintToSelector(fingerprint) {
	if (typeof fingerprint !== 'string' || !fingerprint) return null;
	// D8 fix: id first (unique), then tag#id, then a class from the
	// fingerprint's classes, then a tag+text attribute selector. Never null
	// for a usable fingerprint — the render sampler scopes it afterwards.
	const idMatch = fingerprint.match(/#([A-Za-z][\w-]*)/);
	if (idMatch) return `#${idMatch[1]}`;
	// fingerprint shape: tag|[#id]|[role=..]|text
	const parts = fingerprint.split('|');
	const tag = parts[0] ?? '';
	if (!tag || !/^[a-z][a-z0-9-]*$/i.test(tag)) return null;
	const text = parts.length > 1 ? parts[parts.length - 1] : '';
	// Prefer a class-bearing selector built from the target's classes when the
	// caller can provide them; otherwise a text filter narrows one element.
	const classMatch = fingerprint.match(/\.([A-Za-z][\w-]*)/);
	if (classMatch) return `${tag}.${classMatch[1]}`;
	if (text) {
		const escaped = text.replace(/["\\]/g, '\\$&').slice(0, 60);
		return `${tag}:has-text("${escaped}")`;
	}
	return tag;
}

function deriveLoadingObservations({ groups, page }) {
	// Loading indicators observed via the grouped mutations: a group whose
	// container OR changed/target fingerprint looks like a
	// spinner/skeleton/loading scope (D9: element-level, not container-name
	// only), or whose records flip a `hidden` attribute on such an element.
	// #24955: the vocabulary test runs on the STRUCTURAL fingerprint segments
	// (tag, #id, role) plus the node's classes — NEVER the text segment. A
	// fingerprint's text is live content ("Loaded article…loading completed")
	// and ordinary English prose routinely contains "loading", which produced
	// stuck-loading false positives on clean skeleton/accordion fixtures.
	const LOADING_RE = /(spinner|skeleton|loading|busy|progress)/i;
	const structuralFingerprint = (fingerprint) => {
		const parts = String(fingerprint ?? '').split('|');
		return parts.slice(0, 3).join('|');
	};
	const isLoadingVocabulary = (fingerprint, node) =>
		LOADING_RE.test(structuralFingerprint(fingerprint))
		|| (Array.isArray(node?.classes) && node.classes.some(c => LOADING_RE.test(String(c))));
	const observations = [];
	const seen = new Set();
	const pushObservation = (candidate, startedAt) => {
		if (!candidate) return;
		const fp = String(candidate);
		if (seen.has(fp)) return;
		seen.add(fp);
		observations.push({ presentSince: startedAt, busyAria: null, classes: [], selector: fingerprintToSelector(fp), elementFingerprint: fp });
	};
	for (const group of groups) {
		const container = String(group.container ?? '');
		if (container && isLoadingVocabulary(container, null)) pushObservation(container, group.startedAt);
		// Element-level: attribute flips (hidden/aria-hidden/aria-busy) on
		// elements whose fingerprint matches the loading vocabulary.
		for (const record of group.records ?? []) {
			const recordFp = record.target?.fingerprint ?? record.changed?.fingerprint ?? null;
			const flippedLoadingAttr = record.mutationType === 'attribute'
				&& ['hidden', 'aria-hidden', 'aria-busy', 'class', 'style'].includes(String(record.attributeName ?? ''));
			if (recordFp && flippedLoadingAttr && isLoadingVocabulary(recordFp, record.target ?? record.changed)) {
				pushObservation(recordFp, record.timestamp ?? group.startedAt);
			}
		}
	}
	return observations;
}

/** D9: re-reads live state of observed loading elements at the evaluation
 * moment, so a spinner that appeared AND disappeared updates honestly.
 * Observations whose selector no longer resolves to a busy/hidden element
 * are dropped (resolved spinner) — never fabricated. */
async function refreshLoadingObservations(observations, page, now) {
	if (!observations?.length || !page || page.isClosed?.()) return observations;
	const selectors = [...new Set(observations.map(o => o.selector).filter(Boolean))].slice(0, 30);
	if (!selectors.length) return observations;
	try {
		const stillBusy = await page.evaluate((sel) => {
			const busy = new Set();
			for (const s of sel) {
				let el = null;
				try { el = document.querySelector(s); } catch { continue; }
				if (!el) continue;
				const a = el.getAttribute('aria-busy') === 'true';
				const h = el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true';
				const cls = /(?:^|\s)(?:loading|spinner|busy|progress|skeleton)(?:\s|$)/i.test(el.className || '');
				if (a || h || cls) busy.add(s);
			}
			return busy;
		}, selectors);
		const kept = observations.filter(o => !o.selector || stillBusy.has(o.selector));
		return kept.length === observations.length ? observations : kept;
	} catch {
		return observations; // honest: page unavailable → keep observations as-is
	}
}

/** D9: in-flight count from the response log — content requests with no
 * response record by `now` (the log is append-only; a request with a logged
 * requestStartedAt but no matching response entry is still in flight). */
function computeInflight(logEvents, now) {
	const CONTENT = new Set(['document', 'xhr', 'fetch']);
	const started = new Map();
	const responded = new Set();
	for (const event of logEvents) {
		if (event.requestStartedAt && CONTENT.has(String(event.resourceType ?? ''))) started.set(event.url, (started.get(event.url) ?? 0) + 1);
		if (event.ts && event.status && CONTENT.has(String(event.resourceType ?? ''))) responded.add(event.url);
	}
	let count = 0;
	for (const [url, n] of started) {
		const respondedCount = [...responded].filter(r => r === url).length;
		if (respondedCount < n) count += n - respondedCount;
	}
	return { count, urls: [...started.keys()].slice(0, 20), asOf: now };
}

/** Phase 09 C (R4): one bounded live presence probe — did the (possibly
 * re-appeared) element come back? Uses the render sampler's own resolution
 * convention (selector, then tag+text). Read-only. */
async function probePresence(page, selector, tag, text) {
	if (!page || page.isClosed?.()) return false;
	try {
		return await page.evaluate(({ selector, tag, text }) => {
			let el = null;
			if (selector) { try { el = document.querySelector(selector); } catch (e) {} }
			if (!el && tag && text) {
				const wanted = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
				for (const candidate of document.querySelectorAll(tag)) {
					const t = (candidate.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
					if (t && t.indexOf(wanted) === 0) { el = candidate; break; }
				}
			}
			if (!el) return false;
			const style = window.getComputedStyle(el);
			return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0
				&& el.getBoundingClientRect().width > 0;
		}, { selector, tag, text });
	} catch { return false; }
}

/** Phase 09 C (#22746 R2-1): exact-path normalization — origin stripped,
 * hash kept, NO substring/endsWith matching anywhere. */
function pathOf(u) {
	try {
		const url = new URL(String(u), 'http://qase.invalid');
		return url.pathname + url.hash;
	} catch {
		return String(u ?? '').replace(/^[a-z]+:\/\/[^/]+/i, '');
	}
}

/** Phase 09 C (R3): reads the main-content landmark text (main/[role=main]/
 * #content) for the soft-navigation before/after comparison. Read-only,
 * best-effort — a page without a landmark returns the body text (capped). */
async function readMainContent(page) {
	if (!page || page.isClosed?.()) return '';
	try {
		return await page.evaluate(() => {
			const main = document.querySelector('main') || document.querySelector('[role="main"]') || document.querySelector('#content, #main');
			const root = main || document.body;
			return root ? String(root.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 2000) : '';
		});
	} catch { return ''; }
}

/** Phase 09 C (R3): the document key (URL + outerHTML length stamp) — the
 * SPA watch's own convention, read directly so the engine can compare
 * before/after itself. */
async function readDocumentKey(page) {
	if (!page || page.isClosed?.()) return null;
	try {
		return await page.evaluate(() => `${location.href}|${document.documentElement ? document.documentElement.outerHTML.length : 0}`);
	} catch { return null; }
}

async function settle(page, ms) {
	try {
		await page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});
	} catch { /* settle is best effort */ }
}

/** Phase 09 C (R1): bounded re-inspection after an SPA route change.
 * The SPA monitor's navigations carry documentKeyBefore/After. A same-document
 * route change (kind 'spa-navigation' or 'hashchange', documentKey prefix
 * changed or URL changed without a document reload) triggers ONE bounded
 * re-inspection: the recorder ring is drained (records RETURNED so the
 * collector keeps pre-route evidence — #22746 review W1) and the engine waits
 * the bounded post-route window while the recorder keeps accumulating.
 * Deduped by route pair — repeated toggles between the same routes
 * re-inspect at most once. Never modifies app routing; strictly passive. */
async function reinspectAfterRouteChange({ page, spa, options, signal }) {
	if (!page || page.isClosed?.()) return { status: 'skipped', reason: 'No live page for route re-inspection.' };
	if (!options || (options.reinspectMs ?? 0) <= 0) return { status: 'disabled', reason: 'Route re-inspection disabled (reinspectMs = 0).' };
	const navigations = Array.isArray(spa?.navigations) ? spa.navigations : [];
	const routeChanges = navigations.filter(n =>
		(n.kind === 'spa-navigation' || n.kind === 'hashchange' || n.kind === 'url-update')
		&& (n.from !== n.to || n.documentKeyBefore !== n.documentKeyAfter));	if (!routeChanges.length) return { status: 'no-route-change', reason: 'No SPA route change during the observation window.' };
	// Dedupe by route pair: A→B and B→A are one re-inspection each; repeated
	// A→B toggles count once (the first pair wins — bounded by contract).
	const pairs = new Set();
	for (const n of routeChanges) pairs.add(`${n.from}→${n.to}`);
	if (!pairs.size) return { status: 'no-route-change', reason: 'Route changes carried no distinct route pairs.' };
	// Drain the recorder ring BEFORE the post-route wait: pre-route records
	// are returned to the caller (re-fed to the collector as `prior`), and the
	// ring keeps recording — the recorder was never disconnected, so post-route
	// mutations accumulate in it normally.
	let drained = null;
	try {
		drained = await page.evaluate(() => window.__qaseMutRec ? window.__qaseMutRec.read() : null);
	} catch { /* best effort; the ring stays intact when read fails */ }
	await waitAbortable(options.reinspectMs, signal);
	return { status: 'reinspected', routePairs: [...pairs], reinspectMs: options.reinspectMs, drained };
}

/** SF2 (#23274): one bounded live probe of a skeleton element's state.
 * Resolves the observation's selector convention (from the fingerprint) and
 * reads busy/hidden/class + whether the scope still has content. Read-only;
 * returns { stillBusy: null } when the page is unavailable — never a guess. */
async function probeSkeletonState(page, observation) {
	if (!page || page.isClosed?.()) return { stillBusy: null };
	const selector = fingerprintToSelector(observation.elementFingerprint);
	if (!selector) return { stillBusy: null };
	// #24955: a fingerprint that is a bare vocabulary word (e.g. the class
	// identity 'skeleton' from descriptorIdentities) parses as a TAG selector
	// and resolves to a nonexistent <skeleton> element — the probe then
	// honestly reports gone/no-content for an element that was never selected.
	// The mutation evidence (contentAddedInScope) is authoritative in that
	// case; the live probe can only confirm a skeleton still in the DOM.
	try {
		return await page.evaluate((sel) => {
			let el = null;
			try { el = document.querySelector(sel); } catch { return { stillBusy: null }; }
			if (!el) return { stillBusy: false, contentPresent: null };
			const a = el.getAttribute('aria-busy') === 'true';
			const h = el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true';
			const cls = /(?:^|\s)(?:loading|spinner|busy|progress|skeleton|shimmer)(?:\s|$)/i.test(el.className || '');
			// Content probe: non-empty visible children (text or elements) below
			// this element's scope — bounded, no full-DOM scan.
			let contentPresent = false;
			const scope = el.querySelector(':scope *') ? el : (el.parentElement ?? el);
			const child = scope ? (scope.querySelector(':scope > *:not([hidden]):not([aria-hidden="true"])') ?? null) : null;
			if (child) {
				const style = window.getComputedStyle(child);
				contentPresent = (child.textContent || '').trim().length > 0
					|| child.children.length > 0
					|| (style.display !== 'none' && child.getBoundingClientRect().width > 0);
			} else if (scope && (scope.textContent || '').trim().length > 0) {
				contentPresent = true;
			}
			return { stillBusy: a || h || cls ? (a || h || cls) : false, contentPresent };
		}, selector);
	} catch {
		return { stillBusy: null };
	}
}

/** #24955: live render-state probe for a fingerprint's element — is it
 * currently rendered (non-zero box intersecting the viewport)? Returns
 * null when the probe fails (page gone, selector unresolvable — honest
 * unknown, never guessed). */
async function probeRenderedState(page, fingerprint) {
	if (!page || page.isClosed?.()) return null;
	const selector = fingerprintToSelector(fingerprint);
	if (!selector) return null;
	try {
		return await page.evaluate((sel) => {
			let el = null;
			try { el = document.querySelector(sel); } catch { return null; }
			if (!el) return false;
			const style = window.getComputedStyle(el);
			if (style.display === 'none' || style.visibility === 'hidden') return false;
			const rect = el.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) return false;
			// fully off-screen (entirely outside the viewport on either axis) →
			// not rendered in view: a closed drawer (left:-240px, right edge
			// at 0) or any fully clipped element is dormant.
			if (rect.bottom <= 0 || rect.top >= window.innerHeight) return false;
			if (rect.right <= 0 || rect.left >= window.innerWidth) return false;
			return true;
		}, selector);
	} catch {
		return null;
	}
}

async function waitAbortable(ms, signal) {
	if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
	const end = Date.now() + ms;
	while (Date.now() < end && !signal.aborted) {
		await new Promise(resolve => setTimeout(resolve, Math.min(100, end - Date.now())));
	}
}

/** #24955: light probe — does the page currently declare any animation or
 * transition nodes (computed animation-name/transition-property != none)?
 * Used to decide whether the never-started grace wait is worth taking. A
 * probe failure returns 0 (no wait) — honest, never a fabricated count. */
async function animationDeclaredCount(page) {
	if (!page || page.isClosed?.()) return 0;
	try {
		return await page.evaluate(() => {
			let count = 0;
			const walk = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
			let node = walk.nextNode();
			while (node && count < 400) {
				try {
					const style = window.getComputedStyle(node);
					const anim = style.getPropertyValue('animation-name');
					const trans = style.getPropertyValue('transition-property');
					if ((anim && anim !== 'none') || (trans && trans !== 'none' && trans !== 'all')) count++;
				} catch { /* skip node */ }
				node = walk.nextNode();
			}
			return count;
		});
	} catch {
		return 0;
	}
}
