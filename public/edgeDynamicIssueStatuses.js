/**
 * PHASE 09 (#24368) — Edge Dynamic DOM & Animation issue status vocabulary.
 *
 * Browser-safe single definition (same pattern as networkRuntimeIssueStatuses.js):
 * this file lives in public/, imports nothing outside public/, so the
 * statically-served module graph resolves in the browser. The server-side
 * status API (P5) imports it directly.
 *
 * Statuses are the Phase 09 prompt's Fixed / Open / Ignored / Requires
 * Revalidation lifecycle for DYNAMIC findings. The default is 'open' — but
 * only ever attached to a finding record that actually exists
 * (collectEdgeDynamicFindings attaches it).
 *
 * These REVIEW statuses are deliberately separate from the dynamic
 * finding_lifecycle vocabulary (detected → … → verified defect), which
 * tracks the automated verification pipeline, not human review decisions.
 */

export const EDGE_DYN_ISSUE_STATUSES = Object.freeze(['open', 'fixed', 'ignored', 'requires_revalidation']);
export const EDGE_DYN_ISSUE_STATUS_DEFAULT = 'open';
export const EDGE_DYN_ISSUE_STATUS_LABELS = Object.freeze({
	open: 'Open',
	fixed: 'Fixed',
	ignored: 'Ignored',
	requires_revalidation: 'Requires Revalidation'
});
