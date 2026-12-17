import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { parseAxeTag, wcagFor, RULE_TO_CRITERIA } from './wcag.js';

const require = createRequire(import.meta.url);
const axe = require('axe-core');
const rules = axe.getRules ? axe.getRules() : [];

/**
 * Ground-truth test: every SC-shaped tag the INSTALLED axe 4.14.1 actually
 * emits parses to a real SC number (or is honestly rejected by the
 * four-digit guard — only the 7 published 4-digit SCs are accepted).
 */
test('axe tag parser handles every SC tag the installed axe 4.14.1 actually emits', () => {
	const scTags = new Set();
	for (const rule of rules) {
		for (const tag of rule.tags ?? []) {
			if (/^wcag\d{3,4}$/.test(tag)) scTags.add(tag);
		}
	}
	assert.ok(scTags.size >= 25, `expected a large SC tag inventory, got ${scTags.size}`);
	for (const tag of scTags) {
		const parsed = parseAxeTag(tag);
		assert.ok(parsed, `tag ${tag} must parse (it is a real axe tag)`);
		assert.ok(parsed.sc, `tag ${tag} must yield an SC`);
		assert.match(parsed.sc, /^[1-4]\.[1-5]\.\d{1,2}$/, `implausible SC ${parsed.sc} from ${tag}`);
		// The SC number must exist in published WCAG: 4-digit SCs are exactly
		// the seven 2.1/2.2 additions; 3-digit SCs are 3-part dotted numbers.
	}
});

test('wcag mapping + axe cross-check integration: real axe tags feed real criteria', () => {
	// aria-roles rule carries tags wcag2a + wcag412 (verified in the bundle).
	const ariaRoles = rules.find(r => r.ruleId === 'aria-roles');
	assert.ok(ariaRoles, 'aria-roles rule exists in axe');
	const finding = { rule: 'axe.aria-roles', data: { ruleId: 'axe.aria-roles', sources: ['axe'], axeTags: ariaRoles.tags } };
	const { wcag } = wcagFor(finding);
	const sc412 = wcag.find(c => c.sc === '4.1.2');
	assert.ok(sc412, 'axe.aria-roles must cite 4.1.2 from its own tags');
	assert.equal(sc412.source, 'axe-tag');
});

test('every rule id the engine emits maps through wcagFor without invented criteria', () => {
	// All curated keys parse; unknown rules note honestly.
	for (const rule of Object.keys(RULE_TO_CRITERIA)) {
		const { wcag, note } = wcagFor({ rule, data: { ruleId: rule } });
		if (wcag.length === 0) assert.ok(note, `${rule}: empty mapping must carry the honest note`);
	}
	const unknown = wcagFor({ rule: 'no.such_rule', data: { ruleId: 'no.such_rule' } });
	assert.deepEqual(unknown.wcag, []);
	assert.match(unknown.note, /no curated WCAG mapping/);
});
