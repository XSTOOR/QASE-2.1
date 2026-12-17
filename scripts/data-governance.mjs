import 'dotenv/config';
import { runGovernanceCommand } from '../server/governanceCommand.js';
import { createPostgresPool } from '../server/postgres/pool.js';
import { createPostgresRetentionRepository } from '../server/postgres/retentionRepository.js';
import { createPostgresRunRepository } from '../server/postgres/runRepository.js';
import { createTenantContext } from '../server/tenancy.js';

const args = process.argv.slice(2);
const action = String(args[0] ?? '').trim();
const localMode = !process.env.QASE_RUN_STORE || process.env.QASE_RUN_STORE === 'local';
const needsPostgres = !(localMode && (action === 'artifacts-preview' || action === 'artifacts-purge'));

const tenantContext = createTenantContext(process.env);
// In local mode the artifacts-* actions operate on the local artifact
// filesystem + local session stores only — no postgres pool exists to
// consult, and creating one would fail on instances without a pg backend.
const pool = needsPostgres ? createPostgresPool({ environment: process.env }) : null;
const repository = pool
	? createPostgresRetentionRepository({ pool, tenantContext })
	// Inert repository: every pg-scoped method throws if somehow reached —
	// governanceCommand only calls them for the pg-scoped actions.
	: new Proxy({}, { get(_target, method) {
		if (typeof method === 'symbol') return undefined;
		return async () => { throw new TypeError(`Governance action ${action} is local-mode only and has no postgres repository.`); };
	} });
const cleanupRepository = pool
	? createPostgresRunRepository({ pool, tenantContext })
	: null;

// P14-2 (#25129): run-existence probe for the orphaned-artifact actions.
// Honest in BOTH modes: postgres asks the repository; local mode (no DB) has
// no pg runs to consult, so the probe checks the local session stores
// (sessions.json + runsnapshots). When the local state stores are missing or
// unreadable the probe reports the honest "unknown" caveat — the preview
// still runs and shows what a purge WOULD remove, so an operator can see a
// wiped sessions.json for what it is instead of silently reaping every
// artifact directory. A probe that throws is treated as exists by
// artifactGovernance (fail-safe, never orphan-able).
const probeMode = localMode ? 'local' : 'postgres';
// The local session stores are read in BOTH modes: the artifact filesystem is
// always local, so a pg-mode run may still be known locally.
const localProbe = await (async () => {
	const fs = await import('node:fs/promises');
	const path = await import('node:path');
	const stateDir = path.join(process.cwd(), '.qase');
	const known = new Set();
	const storeStatus = { sessionsJson: 'ok', runsnapshots: 'ok' };
	try {
		const sessions = JSON.parse(await fs.readFile(path.join(stateDir, 'sessions.json'), 'utf8'));
		if (Array.isArray(sessions)) for (const run of sessions) known.add(run.id);
		else storeStatus.sessionsJson = 'malformed';
	} catch (error) {
		storeStatus.sessionsJson = error?.code === 'ENOENT' ? 'absent' : 'unreadable';
	}
	try {
		for (const entry of await fs.readdir(path.join(stateDir, 'runsnapshots'))) {
			if (entry.endsWith('.json')) known.add(entry.slice(0, -5));
		}
	} catch {
		storeStatus.runsnapshots = 'absent-or-unreadable';
	}
	// HONESTY (reviewer fix #2): a store that is absent, malformed, or unreadable
	// is NOT evidence that runs do not exist. healthyStores=false means the
	// probe cannot decide orphanhood — the runExists probe then reports every
	// session as existing (fail-safe), and storeStatus is surfaced in the
	// output so the operator sees why the preview shows zero orphans.
	const healthyStores =
		(storeStatus.sessionsJson === 'ok' || storeStatus.runsnapshots === 'ok')
		&& known.size > 0;
	return { known, storeStatus, healthyStores };
})();
async function runExists(sessionId) {
	if (probeMode === 'local') {
		// Local stores are the only authority. If they cannot decide (wiped,
		// malformed, or empty), NOTHING may be classified as an orphan.
		if (!localProbe.healthyStores) return true;
		return localProbe.known.has(sessionId);
	}
	// pg mode: the repository is authoritative; a repository ERROR must never
	// resolve to "orphan" (reviewer fix #1). Let the throw propagate —
	// artifactGovernance converts a throwing probe to exists (fail-safe).
	const run = await cleanupRepository.get(sessionId);
	if (run) return true;
	// Not found by the repository — the local session stores may still know
	// it (the artifact filesystem is local even in pg store mode).
	return localProbe.known.has(sessionId);
}

try {
	const result = await runGovernanceCommand({
		repository,
		cleanupRepository,
		environment: process.env,
		args: process.argv.slice(2),
		runExists
	});
	console.log(JSON.stringify({
		organizationId: tenantContext.organizationId,
		projectId: tenantContext.projectId,
		probeMode,
		localStoreStatus: localProbe.storeStatus,
		result
	}, null, 2));} finally {
	if (pool) await pool.end();
}
