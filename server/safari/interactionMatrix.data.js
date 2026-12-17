/**
 * Shared matrix metadata for the Phase 08 INT-001..028 coverage
 * (ticket #24037): the supported domain step types, exported as a frozen
 * list so the matrix tests and any docs read the same source of truth.
 */
import { createSafariInteractionDomains } from './interactionDomains.js';

// The domain router's supported types (mirrors DOMAIN_TYPES keys) —
// derived statically to avoid instantiating the service here.
export const DOMAINS_SUPPORTED = Object.freeze([
	'button',
	'link',
	'input',
	'textarea',
	'select',
	'checkbox',
	'radio',
	'submit-form',
	'form-submit',
	'key',
	'keyboard',
	'hover',
	'scroll',
	'scroll-window',
	'focus',
	'disabled-control',
	'readonly-input',
	'form-validation-messages',
]);
