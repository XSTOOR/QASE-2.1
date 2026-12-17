/**
 * P13-5 (#24993): postgres execution-history sink over the migration-089
 * repository (caseExecutionHistoryRepository). Bridges the service-facade
 * contract — appendExecution(caseNumber, record, extra) / listExecutions /
 * executionLineage — onto the repository's row shape, stamping the tenant
 * context the repository's SQL filters by.
 */
// Table A (audit §3) is applied by qa/caseExecutionStatus.js at the engine
// seam BEFORE a module-derived status reaches this sink; the QA-run ladder
// passes through unchanged. The repository CHECK guards the vocabulary.

export function createPostgresExecutionHistory(repository, { tenantContext } = {}) {
	const tenant = () => tenantContext ?? {};
	const withTenant = (tenant) => tenant ?? tenantContext ?? {};

	return {
		async appendExecution(caseNumber, record, extra = {}) {
			// The execution row id: runId when present (one row per QA-run
			// stamp — the engine's fingerprint dedup already bounds that), else
			// a deterministic case+executedAt composite, else a generated id.
			const executionId = String(record.runId ?? `exec-${record.caseNumber}-${record.executedAt}`).slice(0, 128);
			const context = withTenant();
			return repository.append({
				organizationId: context.organizationId,
				projectId: context.projectId,
				caseNumber: String(caseNumber).slice(0, 32),
				executionId,
				runId: record.runId ?? null,
				// Table A (audit §3) applies to module-derived statuses; the
				// QA-run ladder values pass through (the CHECK vocabulary is
				// the same 6-value history ladder).
				executionStatus: record.executionStatus,
				moduleStatus: extra.moduleStatus ?? null,
				source: extra.source ?? 'qa-run',
				detail: record.actual ?? record.error ?? null,
				expected: record.expected ?? null,
				actual: record.actual ?? null,
				error: record.error ?? null,
				browser: record.browser ?? null,
				browserVersion: record.browserVersion ?? null,
				browserChannel: null,
				domModule: null,
				os: record.os ?? null,
				url: record.url ?? null,
				findingsCount: record.findingsCount ?? 0,
				fingerprint: record.fingerprint ?? null,
				rerunOfExecutionId: extra.rerunOfExecutionId ?? null,
			});
		},
		async listExecutions(caseNumber, { limit } = {}) {
			const context = tenant();
			return repository.listForCase({
				organizationId: context.organizationId,
				projectId: context.projectId,
				caseNumber: String(caseNumber).slice(0, 32),
				limit,
			});
		},
		async executionLineage(executionId) {
			const context = tenant();
			return repository.readRerunLineage({
				organizationId: context.organizationId,
				projectId: context.projectId,
				executionId: String(executionId).slice(0, 128),
			});
		},
	};
}
