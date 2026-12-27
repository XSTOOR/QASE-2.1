import { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A per-fixture directory on the host's writable temporary volume.
export function testStateDir() {
	const directory = mkdtempSync(join(tmpdir(), 'qase-test-state-'));
	after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
	return directory;
}
