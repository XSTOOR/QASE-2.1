/**
 * Unit tests for property assembly + sensitive-value redaction (Phase 3.2).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactAttributes, accessibleName, interactionState, valueMustBeRedacted, isSensitiveAttributeName, REDACTED } from './properties.js';

test('credential-shaped attribute names lose their value, names survive', () => {
	const out = redactAttributes({ id: 'x', token: 'abc123', 'aria-label': 'Go', 'data-secret': 'shh', class: 'btn', 'api-key': 'k' });
	assert.deepEqual(out, { id: 'x', token: REDACTED, 'aria-label': 'Go', 'data-secret': REDACTED, class: 'btn', 'api-key': REDACTED });
});

test('isSensitiveAttributeName patterns', () => {
	for (const name of ['password', 'token', 'API_KEY', 'authorization', 'data-session-id', 'csrfToken', 'client-secret', 'apiKey', 'bearer', 'private-key']) {
		assert.ok(isSensitiveAttributeName(name), name);
	}
	for (const name of ['type', 'placeholder', 'class', 'href', 'aria-expanded', 'for', 'autocomplete', 'aria-label']) {
		assert.equal(isSensitiveAttributeName(name), false, name);
	}
});

test('password and hidden inputs never carry a value', () => {
	assert.ok(valueMustBeRedacted({ inputType: 'password' }));
	assert.ok(valueMustBeRedacted({ inputType: 'hidden' }));
	assert.ok(valueMustBeRedacted({ name: 'session_token' }));
	assert.ok(valueMustBeRedacted({ name: 'userPassword' }));
	assert.equal(valueMustBeRedacted({ inputType: 'text', name: 'email' }), false);
	assert.equal(valueMustBeRedacted({ inputType: 'search', name: 'q' }), false);
});

test('accessible name prefers aria-label, then text, then value/alt/title/placeholder, capped and trimmed', () => {
	assert.equal(accessibleName({ ariaLabel: '  Search   now ' }), 'Search now');
	assert.equal(accessibleName({ text: 'Plain label' }), 'Plain label');
	assert.equal(accessibleName({ ariaLabel: '', value: 'typed', alt: 'fallback', title: 't', placeholder: 'p' }), 'typed');
	assert.equal(accessibleName({ alt: 'A logo' }), 'A logo');
	assert.equal(accessibleName({ placeholder: 'Email' }), 'Email');
	assert.equal(accessibleName({ title: 'Tooltip' }), 'Tooltip');
	assert.equal(accessibleName({ ariaLabelledby: 'lbl-1', text: 'x' }), '[aria-labelledby: lbl-1]');
	assert.equal(accessibleName({}), '');
	assert.equal(accessibleName({ text: 'x'.repeat(500) }).length, 120);
});

test('interaction state booleans are complete and never undefined', () => {
	const state = interactionState({ visible: true, disabled: false, readonly: false, required: true, checked: false, multiple: false });
	assert.deepEqual(state, {
		visible: true, hidden: false, enabled: true, disabled: false, readonly: false,
		required: true, checked: false, selected: null, multiple: false,
	});
	const unknown = interactionState({});
	assert.equal(unknown.checked, null);
	assert.equal(unknown.selected, null);
	assert.equal(unknown.visible, false);
	assert.equal(unknown.hidden, true);
});
