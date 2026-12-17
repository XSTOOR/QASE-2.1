'use strict';
/**
 * PHASE 10N · #24430: Network & Runtime issue status vocabulary.
 *
 * Browser-safe single definition (same pattern as networkRuntimeScope.js):
 * this file lives in public/, imports nothing outside public/, so the
 * statically-served module graph resolves in the browser. The server-side
 * API module (server/networkRuntime/issueStatusApi.js) imports it directly.
 *
 * Statuses are the Phase 10 spec's Fixed / Open / Ignored / Requires
 * Revalidation lifecycle. The DEFAULT is 'open' — but only ever attached
 * to an issue record that actually exists (collectNetworkRuntimeIssues).
 */

export const NETWORK_RUNTIME_ISSUE_STATUSES = Object.freeze(['open', 'fixed', 'ignored', 'requires_revalidation']);
export const NETWORK_RUNTIME_ISSUE_STATUS_DEFAULT = 'open';
export const NETWORK_RUNTIME_ISSUE_STATUS_LABELS = Object.freeze({
	open: 'Open',
	fixed: 'Fixed',
	ignored: 'Ignored',
	requires_revalidation: 'Requires Revalidation'
});
