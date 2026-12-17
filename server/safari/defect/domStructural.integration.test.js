import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSafariDefectEngine } from './safariDefectEngine.js';
import { createBugDetectionService } from '../../qa/bugDetection/service.js';

/**
 * S2 integration: stored inspection diagnostics flow through the ONE spine
 * (engine → structural channel → collectPhaseCandidates → merge → publish)
 * and come out stamped with the Safari layer.
 */
test('S2 integration: diagnostics from stored inspections become stamped findings via the spine', async () => {
	const runStore = { commit: async session => session };
	const spine = createBugDetectionService({ runStore, bugService: null, env: {} });
	const engine = createSafariDefectEngine({ runStore, defectService: spine, env: { QASE_SAFARI_DEFECTS: 'true' } });

	const session = {
		id: 'run-s2-int',
		loaded: true,
		url: 'https://app.test/page',
		runtimeFacts: { launchedEngineId: 'webkit' },
		domIntelInspections: {
			'insp-1': {
				inspectionId: 'insp-1',
				diagnostics: [
					{ kind: 'duplicate-id', severity: 'high', selector: '#save', elementIds: ['e1', 'e2'], reason: '2 elements share id="save".' },
					{ kind: 'invalid-selector', severity: 'high', selector: '.gen', elementIds: ['e3'], reason: 'matched 0' },
				],
			},
		},
	};
	const result = await engine.detectForSession({ session });
	assert.equal(result.status, 'completed');
	assert.equal(result.job?.structural?.candidates ?? result.spine?.collected >= 0, true);

	// The duplicate-id candidate went through the spine and got published.
	const published = (session.findings ?? []).filter(f => f?.data?.defectKind === 'duplicate-id');
	assert.equal(published.length, 1, 'exactly one duplicate-id finding published');
	assert.equal(published[0].severity, 'medium', 'capped severity preserved through the spine');
	// The automation-quality observation never became a finding.
	assert.ok((session.findings ?? []).every(f => f?.data?.defectKind !== 'invalid-selector'));
	// The Safari stamp is present.
	assert.ok(published[0].safariDefect, 'Safari layer stamped');
	assert.equal(published[0].safariDefect.category, 'dom-structural');
});

test('S2 integration: no diagnostics → structural channel reports honest zero, no fabricated findings', async () => {
	const runStore = { commit: async session => session };
	const spine = createBugDetectionService({ runStore, bugService: null, env: {} });
	const engine = createSafariDefectEngine({ runStore, defectService: spine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-s2-empty', loaded: true };
	const result = await engine.detectForSession({ session });
	const job = engine.getJob(result.jobId);
	assert.equal(job.structural.candidates, 0);
	assert.match(job.structural.reason, /No diagnostics/);
	// No structural findings exist.
	assert.ok((session.findings ?? []).every(f => f?.source !== 'safari-structural'));
});
