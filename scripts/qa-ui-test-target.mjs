import { after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqaTestServer } from './sqa-test-runtime.mjs';

// Start the app from this checkout. Never fall back to an unrelated service
// on a fixed port or the QA Lab home page with intentional layout defects.
export async function qaUiTestTarget(explicitUrl) {
	if (explicitUrl) return explicitUrl.replace(/\/+$/, '');
	const directory = await mkdtemp(join(tmpdir(), 'qase-ui-run-'));
	let runtime;
	after(async () => {
		try { await runtime?.stop(); }
		finally { await rm(directory, { recursive: true, force: true }); }
	});
	runtime = await createSqaTestServer(directory);
	await runtime.start();
	return runtime.base;
}
