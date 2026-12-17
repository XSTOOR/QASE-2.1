import { test } from 'node:test';
import assert from 'node:assert/strict';

import { browserCapabilityRegistry } from './registry.js';

test('/api/browsers/capabilities surface: registry payload is JSON-serializable and stable in shape', async () => {
	const registry = await browserCapabilityRegistry({ force: true });
	const json = JSON.stringify(registry);
	assert.ok(json.length > 200, 'registry serializes to a meaningful payload');
	const parsed = JSON.parse(json);
	assert.equal(parsed.browsers.length, 4);
	for (const record of parsed.browsers) {
		assert.ok(REGISTRY_SHAPE.every(field => field in record), `${record.id} carries the full record shape`);
	}
});

const REGISTRY_SHAPE = [
	'id', 'name', 'family', 'engine', 'engineLabel', 'engineFamily',
	'version', 'versionSource', 'detectionNote', 'os', 'osSource',
	'viewport', 'dpr', 'viewportNote', 'features', 'featuresNote',
	'support', 'availability', 'executablePath', 'branded',
	'launchVerified', 'realSafari', 'limitations', 'sources'
];
