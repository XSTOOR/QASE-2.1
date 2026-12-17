/**
 * DAE F11 (#24688): unified QA/SQA/Founder execution controller.
 *
 * ONE parent execution coordinates the THREE EXISTING engines as child
 * runs. The controller never reimplements engine logic — each child is a
 * regular session created through the existing run-store, dispatched via
 * the existing detached turn machinery (agent.runTurn). Children keep
 * their own reports; the parent adds a consolidated view.
 *
 * Coordination model:
 *   - Every child gets its OWN session (own engine entry point) — no
 *     engine internals are shared or modified.
 *   - Per-site: children are grouped by site origin; a site's failure
 *     never kills siblings (per-child catch inside a bounded site pool —
 *     DAE F12 #24690, default 2 sites in parallel, env
 *     QASE_EXECUTION_SITE_CONCURRENCY, clamp 1..5).
 *   - Modes run SEQUENTIALLY per site (QA first — its crawl populates the
 *     page inventory, then SQA/Founder reuse the same origin coverage).
 *   - Cancellation: parent-level cancel aborts the live child turn (the
 *     signal is passed to every launcher, which bridges it to the engine's
 *     own stop path) and marks remaining children skipped — honest, never
 *     fabricated.
 *   - Consolidated report: an honest per-site aggregate (which children
 *     ran, their statuses, which never ran) persisted on the parent —
 *     no fabricated counts, no invented findings.
 *
 * Honesty rules (no simulated results):
 *   - A child that never ran is 'skipped', never 'passed'.
 *   - A child that errored leaves its own error visible; the parent
 *     status is 'failed' if ANY required child failed, 'passed' only when
 *     every child completed non-failed.
 *   - Postgres absent (local mode) → 501 from the route layer, never a
 *     fake execution.
 */
import { randomUUID } from 'node:crypto';
import { createSqaRunState } from '../sqa/engine.js';
import { createFounderRunState } from '../founder/engine.js';
import { planSiteSchedule, runSitePool, siteConcurrency } from './multisite.js';
import { computeBudget, readBudgetConfig, sessionTruncatedByBudget, continuationDecision, openContinuationSlice } from './budget.js';
import { isEngineId } from '../browserEngines.js';
import { isDeviceId } from '../deviceProfiles.js';

const MODES = Object.freeze(['qa', 'sqa', 'founder']);

/** DAE #24692: fan-out bounds — same per-run caps the launcher routes apply
 * to crossBrowserEngines (4 engines) plus the device catalogue's practical
 * size, and a TOTAL planned-children cap so sites × modes × engines ×
 * devices can never explode into an unbounded child fleet. */
const MAX_ENGINES = 4;
const MAX_DEVICES = 4;
const MAX_PLANNED_CHILDREN = 24;

/** Validate and normalize the POST /api/executions request body. Throws Error with a user-facing message. */
export function normalizeExecutionRequest(body) {
	if (!body || typeof body !== 'object') throw new Error('Request body must be a JSON object.');
	// Targets: array of URLs (1..5). Each must be an absolute http(s) URL.
	const rawTargets = Array.isArray(body.targets) ? body.targets : (body.targetUrl ? [body.targetUrl] : []);
	if (!rawTargets.length) throw new Error('Provide one or more target URLs.');
	if (rawTargets.length > 5) throw new Error('At most 5 target sites per unified execution.');
	const targets = rawTargets.map(raw => {
		const url = (() => { try { const parsed = new URL(String(raw).trim()); return ['http:', 'https:'].includes(parsed.protocol) ? parsed : null; } catch { return null; } })();
		if (!url) throw new Error(`Enter valid target URLs (http/https) — "${String(raw).slice(0, 120)}" is not one.`);
		return { url: url.href, siteOrigin: url.origin };
	});
	// Modes: subset of qa|sqa|founder (default qa).
	const rawModes = Array.isArray(body.modes) ? body.modes : ['qa'];
	const modes = [...new Set(rawModes.map(String))];
	if (!modes.length || modes.some(mode => !MODES.includes(mode))) throw new Error(`modes must be a subset of ${MODES.join(', ')}.`);
	// DAE #24692: multi-browser / multi-device fan-out dimensions.
	// browsers = engine ids (chromium|firefox|webkit|edge), devices = device
	// profile ids (deviceProfiles.js). Both deduped + capped 4; junk refused
	// honestly BEFORE anything is created. Legacy single engine/device
	// strings still work (and are now validated too).
	const legacyEngine = typeof body.engine === 'string' ? body.engine : undefined;
	if (legacyEngine !== undefined && !isEngineId(legacyEngine)) {
		throw new Error(`engine must be one of chromium, firefox, webkit, or edge — "${legacyEngine.slice(0, 40)}" is not.`);
	}
	const legacyDevice = typeof body.device === 'string' ? body.device : undefined;
	if (legacyDevice !== undefined && !isDeviceId(legacyDevice)) {
		throw new Error(`device must be a device profile id from the catalog — "${legacyDevice.slice(0, 40)}" is not.`);
	}
	const engines = normalizeDimension(body.browsers, {
		kind: 'browsers', legacy: legacyEngine, isValid: isEngineId, max: MAX_ENGINES,
		message: 'browsers must be an array of engine ids (chromium, firefox, webkit, edge).'
	});
	const devices = normalizeDimension(body.devices, {
		kind: 'devices', legacy: legacyDevice, isValid: isDeviceId, max: MAX_DEVICES,
		message: 'devices must be an array of device profile ids from the available catalog.'
	});
	// Total fan-out bound: sites × modes × engines × devices can never
	// silently explode — an oversized combination is refused at admission
	// naming the count.
	const plannedChildren = targets.length * modes.length * engines.length * devices.length;
	if (plannedChildren > MAX_PLANNED_CHILDREN) {
		throw new Error(`This request would plan ${plannedChildren} child executions (targets × modes × browsers × devices) — the maximum is ${MAX_PLANNED_CHILDREN}. Reduce one dimension and retry.`);
	}
	return {
		targets,
		modes,
		engines,
		devices,
		engine: legacyEngine,
		device: legacyDevice,
		customInstructions: typeof body.customInstructions === 'string' ? body.customInstructions.slice(0, 4000) : undefined,
		// Browsers / viewports / compliance frameworks are recorded as
		// options metadata; engines honor their own existing selections.
		// DAE #24694: browsers/devices record the NORMALIZED fan-out dims
		// (validated engine/device ids) so a retry can replay the exact
		// same combination from stored history without guessing.
		options: {
			browsers: engines,
			devices,
			...(body.viewports ? { viewports: body.viewports } : {}),
			...(body.complianceFrameworks ? { complianceFrameworks: body.complianceFrameworks } : {}),
			...(body.recordingIds ? { recordingIds: body.recordingIds } : {}),
		...(typeof body.customInstructions === 'string' ? { customInstructions: body.customInstructions.slice(0, 4000) } : {})
		},
		sqaFocus: typeof body.sqaFocus === 'string' ? body.sqaFocus.slice(0, 200) : undefined,
		sqaRegions: typeof body.sqaRegions === 'string' ? body.sqaRegions.slice(0, 200) : undefined,
		founderBrief: body.founderBrief && typeof body.founderBrief === 'object' ? body.founderBrief : undefined
	};
}

/** DAE #24692: normalize one fan-out dimension (browsers or devices).
 * Array form: validated, deduped, capped. Legacy single string: wrapped.
 * Neither: engine/device default from the legacy value or the store default. */
function normalizeDimension(raw, { kind, legacy, isValid, max, message }) {
	if (raw === undefined || raw === null) {
		return legacy !== undefined ? [legacy] : [kind === 'browsers' ? 'chromium' : 'desktop'];
	}
	if (!Array.isArray(raw) || !raw.every(id => typeof id === 'string' && isValid(id))) {
		throw new Error(message);
	}
	// The cap counts the REQUESTED list (not the deduped one) — an oversized
	// request is refused even when its values collapse, so callers learn the
	// shape is out of bounds instead of silently running a reduced fleet.
	if (raw.length > max) {
		throw new Error(`${kind} accepts at most ${max} values — got ${raw.length}.`);
	}
	const unique = [...new Set(raw)];
	// An explicit empty array is the "no selection" shape — the default
	// applies (same semantics as the launcher routes' empty engines list).
	return unique.length ? unique : [kind === 'browsers' ? 'chromium' : 'desktop'];
}

/**
 * Create the child session for one (site, mode, engine, device) pair through
 * the EXISTING run-store. The engine mode is set exactly as the three
 * existing route handlers do (qa: default mode; sqa: session.mode = 'sqa' +
 * createSqaRunState; founder: session.mode = 'founder' + createFounderRunState).
 * DAE #24692: the fan-out engine + device ride the SAME create options the
 * single-run routes use — the store validates them and the engines launch
 * real browser contexts per combo.
 */
function createChild({ mode, target, normalized, services, ownerUserId, cohort, engine, device }) {
	const host = new URL(target.url).host;
	const combo = normalized.engines.length > 1 || normalized.devices.length > 1
		? ` (${engine}${device !== 'desktop' ? ` · ${device}` : ''})` : '';
	const title = mode === 'qa' ? `Unified QA — ${host}${combo}`
		: mode === 'sqa' ? 'Unified compliance review'
			: `Unified Founder — ${host}${combo}`;
	// The store creates qa-mode sessions; SQA/Founder mode is assigned on
	// the created session exactly like the three existing route handlers
	// do (session.mode = 'sqa'/'founder' + commit in the route layer).
	const make = () => services.runs.create(title, {
		engine, device, ownerUserId, cohort, targetUrl: target.url
	});
	const settle = session => {
		// Exact route-handler shape: mode reassignment PLUS the engine's own
		// run state (sqa/founder engines expect session.sqa/.founder with the
		// current engine version — without it they'd rebuild it and LOSE the
		// target/focus options recorded at creation).
		if (mode === 'sqa') {
			session.mode = 'sqa';
			session.sqa = createSqaRunState({ focus: normalized.sqaFocus, regions: normalized.sqaRegions });
		} else if (mode === 'founder') {
			session.mode = 'founder';
			session.founder = createFounderRunState({ targetUrl: target.url, name: `Unified Founder — ${new URL(target.url).host}`, brief: normalized.founderBrief });
		}
		return session;
	};
	const created = make();
	return created instanceof Promise ? created.then(settle) : Promise.resolve(settle(created));
}

/**
 * Run the whole unified execution. Returns the parent execution record.
 * `launchers` is the per-mode function map the route layer supplies:
 *   { qa: (session, taskText, signal) => Promise, sqa: (session, task, signal) => Promise, founder: (session, task, signal) => Promise }
 * Each launcher runs one child run to completion (detached turn awaited);
 * the parent cancel signal is passed as the third argument so the route
 * layer can bridge cancellation into the live engine turn.
 */
export async function runUnifiedExecution({ normalized, services, repository, launchers, ownerUserId, cohort, signal, environment = {}, logger = console, onChildUpdate, onCreated }) {
	const id = `uexec-${randomUUID()}`;
	const parent = await repository.create({ id, modes: normalized.modes, targets: normalized.targets.map(({ url, siteOrigin }) => ({ url, siteOrigin, status: 'pending' })), options: normalized.options, createdBy: ownerUserId ?? null });
	await repository.setStatus({ id, status: 'running' });
	onCreated?.(parent);
	// All child rows funnel through one serializer: site workers run
	// concurrently (bounded pool below) and the append + persist path must
	// never interleave (a naive children.push + children[last] index races
	// across workers). A child row is OWNED by its site worker from creation
	// until it is recorded finished.
	const children = [];
	let recording = Promise.resolve();
	const recordChild = row => {
		recording = recording.then(async () => {
			// Same key as the repository's merge contract: the finished row
			// of a child REPLACES its own running row — one entry per child.
			// DAE #24692: engine+device join the key so creation-failure rows
			// from DIFFERENT combos never collide (F12 keyed mode:siteOrigin,
			// which is ambiguous once one (site,mode) has 4 combos).
			const key = childRowKey(row);
			const index = children.findIndex(existing => childRowKey(existing) === key);
			if (index >= 0) children[index] = row; else children.push(row);
			await repository.recordChildren({ id, children: [...children] });
			return row;
		}).catch(error => {
			logger.warn?.(`[uexec ${id}] child record persist failed: ${String(error?.message ?? error).slice(0, 300)}`);
		});
		return recording;
	};
	const siteStates = new Map(normalized.targets.map(target => [target.siteOrigin, { siteOrigin: target.siteOrigin, status: 'pending' }]));
	// DAE #24692: child-row identity = mode + combo + (runId, or the site
	// before a session exists). Stable across the running → finished
	// re-record, distinct per combo.
	const childRowKey = row => `${row.mode}:${row.engine ?? 'chromium'}:${row.device ?? 'desktop'}:${row.runId ?? row.siteOrigin}`;
	// DAE #24692: the engine × device combo matrix, ordered device-major /
	// engine-minor so children run deterministically (and QA-first ordering
	// within a mode is unchanged). A single-value request yields exactly one
	// combo — scheduling is byte-identical to F11/F12/F13.
	const combos = [];
	for (const device of normalized.devices) {
		for (const engine of normalized.engines) {
			combos.push({ engine, device });
		}
	}
	const startedAt = Date.now();
	// Per-site status is part of the parent record (migration 078 comment
	// contract: targets carries [{url, siteOrigin, status}]).
	const recordTargets = () => {
		recording = recording.then(() => repository.setStatus({ id, status: 'running', targets: normalized.targets.map(({ url, siteOrigin }) => ({ url, siteOrigin, status: siteStates.get(siteOrigin)?.status ?? 'pending' })) }))
			.catch(error => { logger.warn?.(`[uexec ${id}] target status persist failed: ${String(error?.message ?? error).slice(0, 300)}`); });
		return recording;
	};

	// DAE F12 (#24690): bounded per-site concurrency. Modes within a site
	// stay sequential, QA first (it populates the shared page inventory for
	// the origin), exactly as F11 — only the outer site loop parallelizes.
	const concurrency = siteConcurrency(environment);
	const sites = planSiteSchedule({ targets: normalized.targets, modes: normalized.modes });

	// DAE F13 (#24691) Phase 3: split one execution-level budget across the
	// planned children, complexity-weighted by the persistent page inventory
	// when available (equal share otherwise). The allocation is a MAXIMUM
	// per child, delivered through the engines' per-run override seam
	// (session.executionBudgetMs) — never by mutating process.env.
	// DAE #24692: planned children are now (mode, site, engine, device)
	// combos — the budget splits across ALL of them.
	const budgetConfig = readBudgetConfig(environment);
	const childDescriptors = sites.flatMap(site => site.modes.flatMap(mode => combos.map(combo => ({ mode, siteOrigin: site.siteOrigin, engine: combo.engine, device: combo.device }))));
	const budget = computeBudget({ targetMs: budgetConfig.targetMs, children: childDescriptors, complexity: await siteComplexity(services, normalized.targets) });
	const budgetByChild = new Map(budget.allocations.map(entry => [`${entry.mode}:${entry.siteOrigin}:${entry.engine}:${entry.device}`, entry]));
	// Best-effort page counts per site — used only for weighting; any failure
	// degrades to the equal share, never a run failure.
	async function siteComplexity(servicesObject, targets) {
		const repository = servicesObject?.pageInventoryRepository;
		if (!repository || typeof repository.list !== 'function') return undefined;
		try {
			const complexity = {};
			await Promise.all(targets.map(async target => {
				const rows = await repository.list({ siteOrigin: target.siteOrigin, limit: 1000 });
				complexity[target.siteOrigin] = Array.isArray(rows) ? rows.length : 0;
			}));
			return complexity;
		} catch (error) {
			logger.warn?.(`[uexec ${id}] page inventory unavailable for budget weighting: ${String(error?.message ?? error).slice(0, 200)}`);
			return undefined;
		}
	}

	const runSite = async site => {
		siteStates.get(site.siteOrigin).status = 'running';
		recordTargets();
		for (const mode of site.modes) {
			// DAE #24692: one FULL child run per (engine, device) combo —
			// sequential within the mode (one live browser at a time,
			// closeOtherBrowsers contract), deterministic device-major order.
			for (const combo of combos) {
			if (signal?.aborted) break;
			let session;
			let child;
			try {
				session = await createChild({ mode, target: { url: site.url, siteOrigin: site.siteOrigin }, normalized, services, ownerUserId, cohort, engine: combo.engine, device: combo.device });
				// DAE F13 (#24691): the child's budget allocation rides the
				// session — the engine's per-run override seam picks it up
				// before any stage runs.
				const allocation = budgetByChild.get(`${mode}:${site.siteOrigin}:${combo.engine}:${combo.device}`);
				if (allocation) session.executionBudgetMs = allocation.budgetMs;
				child = { mode, runId: session.id, siteOrigin: site.siteOrigin, engine: combo.engine, device: combo.device, status: 'running', startedAt: new Date().toISOString() };
				await recordChild(child);
				onChildUpdate?.(parent, [...children], { type: 'child-started', mode, runId: session.id, siteOrigin: site.siteOrigin, engine: combo.engine, device: combo.device });
			} catch (error) {
				// Child creation failure: record honestly, continue siblings.
				const message = String(error?.message ?? 'child session creation failed').slice(0, 300);
				logger.warn?.(`[uexec ${id}] child create failed (${mode} ${combo.engine}/${combo.device} ${site.siteOrigin}): ${message}`);
				await recordChild({ mode, siteOrigin: site.siteOrigin, engine: combo.engine, device: combo.device, status: 'error', error: message, startedAt: new Date().toISOString() });
				continue;
			}
			const launcher = launchers[mode];
			if (!launcher) {
				child.status = 'skipped';
				child.error = `No launcher wired for mode '${mode}'.`;
				await recordChild(child);
				continue;
			}
			try {
				// QA children receive the target URL as the kickoff task,
				// exactly like the QA route does for a fresh run. The parent
				// cancel signal is handed to the launcher so a mid-child abort
				// reaches the live engine turn (route layer bridges it to
				// services.agent.stop) instead of waiting the child out.
				//
				// DAE F13 (#24691) Phase 4: a child truncated by its budget is
				// relaunched (the engines RESUME the same session — remaining
				// budget subtracts already-elapsed time, done stages are not
				// redone) at most MAX_CONTINUATIONS times, only while async
				// continuation is enabled and the parent is not aborted.
				// openContinuationSlice first: a truncated run has already
				// published its PARTIAL report, and the engine entry guards
				// treat a report as "complete" — without the reset every
				// relaunch would be a silent no-op.
				for (let attempt = 1; ; attempt++) {
					await launcher(session, mode === 'qa' ? site.url : undefined, signal);
					const truncated = sessionTruncatedByBudget(session);
					const decision = continuationDecision({
						truncated,
						continuation: budgetConfig.asyncContinuation,
						attempt,
						budgetMs: session.executionBudgetMs
					});
					if (!decision.continues || signal?.aborted) break;
					session = openContinuationSlice(session);
					child.continuations = (child.continuations ?? 0) + 1;
					child.status = 'running';
					await recordChild(child);
					onChildUpdate?.(parent, [...children], { type: 'child-continuation', mode, runId: session.id, siteOrigin: site.siteOrigin, attempt: child.continuations });
				}
				// A turn that returns can still be a failed child (blocked
				// target): the session's final status is the truth.
				child.status = childOutcomeFor(session);
			} catch (error) {
				child.status = 'error';
				child.error = String(error?.message ?? 'child run failed').slice(0, 300);
			}
			child.endedAt = new Date().toISOString();
			// DAE F13 (#24691): the child's MEASURED duration (from its own
			// recorded timestamps) — the honest actual for the budget block.
			if (child.status !== 'skipped') {
				const startMs = Date.parse(child.startedAt);
				const endMs = Date.parse(child.endedAt);
				if (Number.isFinite(startMs) && Number.isFinite(endMs)) child.durationMs = Math.max(0, endMs - startMs);
			}
			await recordChild(child);
			if (session) onChildUpdate?.(parent, [...children], { type: 'child-ended', mode, runId: session.id, siteOrigin: site.siteOrigin, engine: combo.engine, device: combo.device, status: child.status });
			}
		}
		// Per-site honest status: failed children → 'failed', all skipped
		// (never ran) → 'skipped', otherwise 'passed'.
		const siteChildren = children.filter(row => row.siteOrigin === site.siteOrigin);
		const anySiteError = siteChildren.some(row => row.status === 'error');
		const noneRan = siteChildren.length > 0 && siteChildren.every(row => row.status === 'skipped');
		siteStates.get(site.siteOrigin).status = anySiteError ? 'failed' : (noneRan ? 'skipped' : 'passed');
		recordTargets();
	};
	await runSitePool({
		sites, concurrency, runSite,
		onSiteError: (site, error) => {
			logger.warn?.(`[uexec ${id}] site worker failed (${site.siteOrigin}): ${String(error?.message ?? error).slice(0, 300)}`);
			siteStates.get(site.siteOrigin).status = 'failed';
		}
	});
	// Drain the persist queue before aggregating — the parent's final status
	// must be computed from fully recorded children.
	await recording;

	// Cancelled before finishing? Remaining planned children → skipped (never passed).
	if (signal?.aborted) {
		const launched = new Set(children.map(child => `${child.mode}:${child.siteOrigin}:${child.engine}:${child.device}`));
		const skipped = [];
		for (const target of normalized.targets) {
			for (const mode of normalized.modes) {
				for (const combo of combos) {
					if (!launched.has(`${mode}:${target.siteOrigin}:${combo.engine}:${combo.device}`)) {
						skipped.push({ mode, siteOrigin: target.siteOrigin, engine: combo.engine, device: combo.device, status: 'skipped', error: 'Parent execution cancelled before this child started.' });
					}
				}
			}
			if (siteStates.get(target.siteOrigin)?.status === 'running') siteStates.get(target.siteOrigin).status = 'skipped';
		}
		if (skipped.length) {
			children.push(...skipped);
			await repository.recordChildren({ id, children: [...children] });
		}
	}

	// Parent status: honest aggregate. cancelled > failed > passed.
	const anyError = children.some(child => child.status === 'error');
	const allDone = children.every(child => child.status === 'completed' || child.status === 'error');
	const status = signal?.aborted ? 'cancelled' : (anyError || !allDone ? 'failed' : 'passed');
	const durationMs = Date.now() - startedAt;
	// DAE F12 (#24690): honest consolidated multi-site report — per-site
	// blocks with child outcomes, computed from what ACTUALLY ran. No
	// invented counts: children without a report contribute nothing; sites
	// that never ran say so. Persisted on the existing 078 column.
	// DAE F13 (#24691): the report carries an honest budget block —
	// allocated vs MEASURED durations only (never engine-internal paused
	// time, which each child's own report already itemizes).
	const consolidatedReport = buildConsolidatedReport({ normalized, children, siteStates, status, budget, wallClockMs: durationMs });
	// DAE #24693: the staged timeline — derived from the same recorded rows
	// (never persisted separately) and attached to the final parent record.
	const timeline = buildStagedTimeline({ normalized, children, siteStates, status, budget });
	const finalParent = await repository.setStatus({ id, status, durationMs, consolidatedReport, timeline });
	// Live consumers get the timeline through the same event seam (the
	// route layer prefixes it: 'uexec.timeline'). Never stalls the run.
	try {
		onChildUpdate?.(finalParent ?? parent, [...children], { type: 'timeline', timeline });
	} catch { /* progress fan-out never stalls execution */ }
	return finalParent ?? { ...parent, status, durationMs, children, consolidatedReport, timeline };
}

/**
 * Honest consolidated multi-site report (F12) + budget block (F13).
 * Every number is derived from recorded child rows — no session internals,
 * no fabricated findings.
 */
export function buildConsolidatedReport({ normalized, children, siteStates, status, budget = null, wallClockMs = null }) {
	const sites = normalized.targets.map(target => {
		const state = siteStates.get(target.siteOrigin) ?? { siteOrigin: target.siteOrigin, status: 'pending' };
		const siteChildren = children.filter(child => child.siteOrigin === target.siteOrigin);
		return {
			siteOrigin: target.siteOrigin,
			status: state.status,
			children: siteChildren.map(child => ({
				mode: child.mode,
				runId: child.runId ?? null,
				engine: child.engine ?? 'chromium',
				device: child.device ?? 'desktop',
				status: child.status,
				...(Number.isFinite(child.durationMs) ? { durationMs: child.durationMs } : {}),
				...(child.error ? { error: child.error } : {})
			}))
		};
	});
	const report = {
		generatedAt: new Date().toISOString(),
		kind: 'multi-site',
		siteCount: sites.length,
		status,
		sites
	};
	if (budget) {
		const perChild = budget.allocations.map(entry => {
			// DAE #24692: match on the full (mode, site, engine, device)
			// identity — mode:siteOrigin is ambiguous under fan-out.
			const child = children.find(row => row.mode === entry.mode && row.siteOrigin === entry.siteOrigin
				&& (row.engine ?? 'chromium') === entry.engine && (row.device ?? 'desktop') === entry.device && row.runId);
			return {
				mode: entry.mode,
				siteOrigin: entry.siteOrigin,
				engine: entry.engine,
				device: entry.device,
				allocatedMs: entry.budgetMs,
				// MEASURED only: null when the child never ended (skipped,
				// cancelled, never launched).
				actualMs: child && Number.isFinite(child.durationMs) ? child.durationMs : null
			};
		});
		report.budget = {
			targetMs: budget.targetMs,
			sumAllocatedMs: budget.sumMs,
			overcommitted: budget.overcommitted,
			perChild,
			...(Number.isFinite(wallClockMs) ? { wallClockMs } : {})
		};
	}
	return report;
}

/**
 * #24688 honest-completion classification: an engine turn that RETURNS
 * normally can still mean the child FAILED (unreachable target → the QA
 * engine sets session.status 'error' + a blocked report; agent.runTurn's
 * error tracker does the same for the real dispatch path). The launcher
 * wrapper consults the child SESSION's final status, not just promise
 * rejection.
 */
export function childOutcomeFor(session) {
	const final = String(session?.status ?? '').toLowerCase();
	if (['error', 'failed'].includes(final)) return 'error';
	return 'completed';
}

/**
 * DAE #24693: staged timeline for a unified execution — the ordered, honest
 * record of every stage the parent went through, DERIVED from what was
 * actually recorded (children rows + site states + budget allocations).
 * No new persistence: this rides the parent record's existing JSON columns.
 *
 * Stage order is CREATION order (sites × modes × combos — the same
 * device-major/engine-minor order the controller runs children in), so a
 * reader sees the run's real progression. Stage status is the recorded
 * child row's status — pending (planned, never launched after
 * cancellation), running, completed, error, skipped — plus the
 * continuations count for budget-truncated relaunches. A stage with no
 * runId is an honest admission/creation-failure row.
 *
 * Pure function: no clocks (generatedAt is injected via options), no I/O,
 * nothing invented — a missing child row degrades to a 'pending' stage.
 */
export function buildStagedTimeline({ normalized, children, siteStates, status, budget = null, generatedAt = new Date().toISOString() }) {
	const combos = [];
	for (const device of normalized.devices) {
		for (const engine of normalized.engines) {
			combos.push({ engine, device });
		}
	}
	// #24692 identity: stage lookup keys on (mode, siteOrigin, engine,
	// device) — same as budgetByChild. First recorded row wins on lookup.
	const byIdentity = new Map();
	for (const row of children) {
		const key = `${row.mode}:${row.siteOrigin}:${row.engine ?? 'chromium'}:${row.device ?? 'desktop'}`;
		if (!byIdentity.has(key)) byIdentity.set(key, row);
	}
	const budgetByIdentity = budget ? new Map(budget.allocations.map(entry => [`${entry.mode}:${entry.siteOrigin}:${entry.engine}:${entry.device}`, entry.budgetMs])) : new Map();

	const sites = normalized.targets.map(target => {
		const state = siteStates.get(target.siteOrigin) ?? { siteOrigin: target.siteOrigin, status: 'pending' };
		const stageFor = (mode, combo) => {
			const row = byIdentity.get(`${mode}:${target.siteOrigin}:${combo.engine}:${combo.device}`);
			const budgetMs = budgetByIdentity.get(`${mode}:${target.siteOrigin}:${combo.engine}:${combo.device}`);
			return {
				type: 'child',
				mode,
				engine: combo.engine,
				device: combo.device,
				// No recorded row → the child was planned but never launched
				// (cancellation before its turn): honest 'pending', never
				// 'completed'.
				status: row?.status ?? 'pending',
				...(row?.runId ? { runId: row.runId } : {}),
				...(row?.startedAt ? { startedAt: row.startedAt } : {}),
				...(row?.endedAt ? { endedAt: row.endedAt } : {}),
				...(Number.isFinite(row?.durationMs) ? { durationMs: row.durationMs } : {}),
				...(Number.isInteger(row?.continuations) && row.continuations > 0 ? { continuations: row.continuations } : {}),
				...(row?.error ? { error: row.error } : {}),
				...(Number.isFinite(budgetMs) ? { budgetMs } : {})
			};
		};
		// Stages in the order the controller planned them: modes in request
		// order (planSiteSchedule copies [...modes] verbatim — the timeline
		// mirrors exactly what ran), combos device-major/engine-minor.
		return {
			siteOrigin: target.siteOrigin,
			status: state.status,
			stages: normalized.modes.flatMap(mode => combos.map(combo => stageFor(mode, combo)))
		};
	});
	const timeline = {
		kind: 'staged-timeline',
		version: 1,
		generatedAt,
		status,
		plannedChildren: normalized.targets.length * normalized.modes.length * normalized.engines.length * normalized.devices.length,
		sites
	};
	return timeline;
}
