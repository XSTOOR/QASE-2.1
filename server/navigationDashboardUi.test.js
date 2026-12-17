import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const evidenceView = readFileSync(new URL('../public/qaEvidenceView.js', import.meta.url), 'utf8');

/**
 * #24510 — dashboard rendering of navigation findings: the findings panel
 * shows the Check ID, destinations, observed heading and failure type, and
 * the Check ID is searchable in the evidence view.
 */

test('findings panel renders the navigation Check ID chip and destination diagnostics', () => {
	assert.match(app, /navigation\.destination_mismatch' && finding\.data\?\.checkId/);
	assert.match(app, /nav-check-id/);
	assert.match(app, /Check ID/);
	assert.match(app, /Expected destination/);
	assert.match(app, /Actual destination/);
	assert.match(app, /Observed heading/);
	// The failure type surfaces in the chip tooltip.
	assert.match(app, /Incorrect Navigation/);
});

test('evidence view exposes a Check ID search input that filters on data.checkId', () => {
	assert.match(evidenceView, /checkId: ''/);
	assert.match(evidenceView, /Filter by Check ID/);
	assert.match(evidenceView, /f\.data\?\.checkId/);
});

test('evidence refs render the screenshot reference name (NAV-###-failure.png travels with the finding)', () => {
	// The finding-body evidence reference list renders ref names — the
	// navigation finding's screenshot ref reaches the panel via evidenceRefs.
	assert.match(app, /finding-evidence-refs/);
	assert.match(app, /ref\.id \?\? ref\.ref/);
});
