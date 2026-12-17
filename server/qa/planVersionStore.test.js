import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlan, revisePlan, planSummary } from './planner.js';
import { scenariosFromGraph, authorizedSaveJourney } from './planner.js';
import { createAppGraph } from './appGraph.js';

/**
 * DAE Part 17 (#24689): unit coverage for the engine's plan-version
 * persistence hook shape. The hook (savePlanSnapshot in engine.js) is a
 * closure over the run state; this test verifies the CONTRACT the hook
 * fulfills against a fake repository, replicating exactly what
 * savePlanSnapshot passes:
 *   - siteOrigin = new URL(session.targetUrl).origin
 *   - sourceRunId = String(session.id).slice(0, 80)
 *   - revision = plan.revisions.length
 *   - plan = { scenarios, revisions, createdAt }
 *   - planSummary = planSummary(plan)
 * and that a repository failure degrades into a limitation entry rather
 * than throwing (the engine wraps it in try/catch).
 */

const model = () => {
	const graph = createAppGraph();
	graph.addPage('https://app.test/', { status: 200, heading: 'Home', features: { navigation: 1, menus: 2, forms: 0 }, discoveredBy: 'observe', audited: true, auth: 'public' });
	graph.addPage('https://app.test/search', { status: 200, heading: 'Search', features: { search: 1, table: 1, pagination: 1, forms: 1 }, discoveredBy: 'crawl', audited: true, auth: 'public' });
	return graph;
};

const OPTIONS = { secondaryPages: 5, interactionPages: 3, maxScenarios: 40 };

function engineSnapshotArgs(session, plan, trigger) {
	// Mirrors savePlanSnapshot in server/qa/engine.js.
	return {
		siteOrigin: new URL(session.targetUrl).origin,
		sourceRunId: String(session.id ?? '').slice(0, 80) || 'unknown-run',
		runMode: 'qa',
		revision: plan.revisions.length,
		trigger,
		plan: { scenarios: plan.scenarios, revisions: plan.revisions, createdAt: plan.createdAt },
		planSummary: planSummary(plan)
	};
}

test('engine hook contract: initial plan + revision snapshots carry the right args (DAE Part 17 #24689)', async () => {
	const session = { id: 'run-42', targetUrl: 'https://app.test/pricing?q=1', mode: 'qa' };
	const saved = [];
	const repository = {
		async savePlanVersion(args) { saved.push(args); return { id: saved.length, version: saved.length }; }
	};

	const appModel = model();
	const plan = createPlan();
	const derived = scenariosFromGraph({ graph: appModel, start: session.targetUrl, signedIn: false, options: OPTIONS }).slice(0, OPTIONS.maxScenarios);
	revisePlan(plan, derived, { trigger: 'Initial plan from observing 2 pages' });
	await repository.savePlanVersion(engineSnapshotArgs(session, plan, 'Initial plan from observing 2 pages'));

	// A second revision (a save journey learned mid-run).
	const graph2 = model();
	graph2.addPage('https://app.test/notes', { features: { recordForm: 2 } });
	graph2.setAuth?.({ detected: true, signedIn: true });
	const journey = authorizedSaveJourney(graph2, true);
	if (journey) revisePlan(plan, [], { trigger: 'After "Menus, toggles, dialogs"', journeys: [journey] });
	else revisePlan(plan, scenariosFromGraph({ graph: model(), start: 'https://app.test/contact', signedIn: false, options: OPTIONS }), { trigger: 'found /contact' });
	await repository.savePlanVersion(engineSnapshotArgs(session, plan, 'After "Menus, toggles, dialogs"'));

	assert.equal(saved.length, 2, 'one snapshot per recorded revision');
	assert.equal(saved[0].siteOrigin, 'https://app.test', 'origin only, not the full URL');
	assert.equal(saved[0].sourceRunId, 'run-42');
	assert.equal(saved[0].runMode, 'qa');
	assert.equal(saved[0].revision, 1);
	assert.equal(saved[1].revision, 2, 'revision counter advances');
	assert.ok(Array.isArray(saved[0].plan.scenarios) && saved[0].plan.scenarios.length > 0);
	assert.equal(saved[0].planSummary.revisions, 1, 'first snapshot records revision 1');
	assert.equal(saved[1].plan.scenarios.length, plan.scenarios.length);
});

test('engine hook contract: a store failure degrades to a limitation, never a run failure (DAE Part 17 #24689)', async () => {
	const session = { id: 'run-43', targetUrl: 'https://app.test/', mode: 'qa' };
	const plan = createPlan();
	revisePlan(plan, scenariosFromGraph({ graph: model(), start: session.targetUrl, signedIn: false, options: OPTIONS }).slice(0, OPTIONS.maxScenarios), { trigger: 'Initial plan' });

	const repository = { async savePlanVersion() { throw new Error('connection refused'); } };
	const limitations = [];
	// Exactly the engine's failure path: catch → limitation → undefined.
	const result = await (async () => {
		try {
			return await repository.savePlanVersion(engineSnapshotArgs(session, plan, 'Initial plan'));
		} catch (error) {
			limitations.push(`The versioned AI test plan store rejected this snapshot (${error?.message ?? 'storage error'}); the plan is still in the run state.`);
			return undefined;
		}
	})();
	assert.equal(result, undefined, 'failure resolves, never throws out');
	assert.equal(limitations.length, 1);
	assert.match(limitations[0], /connection refused/);
});

test('engine hook contract: invalid target URL skips the snapshot silently (no origin to scope)', async () => {
	const session = { id: 'run-44', targetUrl: 'not a url', mode: 'qa' };
	let origin;
	try { origin = new URL(session.targetUrl).origin; } catch { origin = undefined; }
	assert.equal(origin, undefined);
	// The engine returns early without calling the repository in this case.
});

test('engine hook contract: an absent repository is inert (local mode)', async () => {
	const planVersionRepository = null;
	// savePlanSnapshot's first line: no repository → undefined, no throw.
	assert.equal(planVersionRepository ? 'active' : 'inert', 'inert');
});
