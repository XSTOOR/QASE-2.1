import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { redactMetadata } from './auditRedaction.js';
import { rbacRolePermissions } from './rbac.js';

/**
 * Privileged-operation approvals (#21560, Phase 2).
 *
 * High-risk admin operations require a SECOND admin (holding
 * admin.approvals.approve — and never the requester) to approve before the
 * executor may perform them. Requests carry a dry-run preview payload, an
 * expiry, and are recorded in the audit ledger at every lifecycle step.
 *
 * State machine: pending → approved | denied | expired | executed.
 * No state transition ever goes backwards; once terminal, a request is
 * immutable. Concurrent approvals of the same request: exactly one winner
 * (serialized store writes), the loser gets 409.
 */

const APPROVALS_FILE = path.join(process.cwd(), '.qase', 'admin', 'approvals.json');
const APPROVAL_TTL_MS = 15 * 60 * 1000; // 15 minutes

const APPROVAL_STATES = Object.freeze(['pending', 'approved', 'denied', 'expired', 'executed']);

export const HIGH_RISK_OPERATIONS = Object.freeze([
	'governance.account.delete',
	'governance.organization.archive',
	'governance.data.export',
	'admin.mfa.reset',
	'admin.suspend_admin',
	'ai.credentials.change',
	'settings.high_risk_change',
	'settings.maintenance.toggle'
]);

export function isHighRiskOperation(operation) {
	return HIGH_RISK_OPERATIONS.includes(operation);
}

export function createApprovals(options = {}) {
	const file = options.file ?? APPROVALS_FILE;
	const auditLog = options.auditLog;
	const now = options.now ?? (() => Date.now());
	let state = { version: 1, requests: [] };
	let loaded = false;
	let lock = Promise.resolve();

	async function load() {
		if (loaded) return;
		try {
			const parsed = JSON.parse(await readFile(file, 'utf8'));
			if (parsed?.version === 1 && Array.isArray(parsed.requests)) state = parsed;
		} catch (error) {
			if (error?.code !== 'ENOENT') throw new Error('The approvals store is unreadable.');
		}
		loaded = true;
	}

	async function persist() {
		await mkdir(path.dirname(file), { recursive: true });
		const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
		await rename(temporary, file);
	}

	function withLock(task) {
		const run = lock.then(task, task);
		lock = run.catch(() => {});
		return run;
	}

	function expireStale() {
		for (const request of state.requests) {
			if (request.status === 'pending' && request.expiresAt <= now()) {
				request.status = 'expired';
			}
		}
	}

	/**
	 * Create an approval request. The requester needs admin.approvals.request
	 * (checked by the API layer) — the service additionally validates the
	 * operation name and dry-run payload shape.
	 */
	function requestApproval({ operation, description, requestedBy, requestedByRole, parameters }) {
		if (!isHighRiskOperation(operation)) {
			throw Object.assign(new Error('The operation is not on the high-risk list.'), { code: 'not_high_risk', status: 400 });
		}
		if (!requestedBy) {
			throw Object.assign(new Error('A requesting admin is required.'), { code: 'invalid_request', status: 400 });
		}
		return withLock(async () => {
			await load();
			expireStale();
			const record = {
				id: randomUUID(),
				operation,
				description: String(description ?? '').slice(0, 500),
				parameters: redactMetadata(parameters),
				requestedBy,
				requestedByRole,
				status: 'pending',
				createdAt: now(),
				expiresAt: now() + APPROVAL_TTL_MS,
				decidedBy: undefined,
				decidedAt: undefined,
				executedAt: undefined
			};
			state.requests.push(record);
			await persist();
			await auditLog?.append({
				action: 'approval.requested', outcome: 'success', severity: 'warning',
				actorAdminId: requestedBy, actorRole: requestedByRole,
				targetType: 'approval', targetId: record.id,
				metadata: { operation, description: record.description }
			});
			return publicRequest(record);
		});
	}

	/**
	 * Approve or deny. The approver must hold admin.approvals.approve, must
	 * NOT be the requester, and the request must still be pending.
	 */
	function decide(approvalId, { decision, decidedBy, decidedByRole }) {
		if (!['approved', 'denied'].includes(decision)) {
			throw Object.assign(new Error('Decision must be approved or denied.'), { code: 'invalid_decision', status: 400 });
		}
		return withLock(async () => {
			await load();
			expireStale();
			const record = state.requests.find(entry => entry.id === approvalId);
			if (!record) {
				throw Object.assign(new Error('No such approval request.'), { code: 'not_found', status: 404 });
			}
			if (record.requestedBy === decidedBy) {
				throw Object.assign(new Error('The requester cannot approve their own request.'), { code: 'self_approval', status: 403 });
			}
			if (record.status !== 'pending') {
				throw Object.assign(
					new Error(`The request is already ${record.status}.`),
					{ code: 'already_decided', status: 409 }
				);
			}
			record.status = decision;
			record.decidedBy = decidedBy;
			record.decidedAt = now();
			await persist();
			await auditLog?.append({
				action: `approval.${decision}`, outcome: 'success',
				severity: decision === 'approved' ? 'warning' : 'info',
				actorAdminId: decidedBy, actorRole: decidedByRole,
				targetType: 'approval', targetId: record.id,
				metadata: { operation: record.operation }
			});
			return publicRequest(record);
		});
	}

	/** Mark an approved request as executed (called by the executor after success). */
	function markExecuted(approvalId, { executedBy, executedByRole }) {
		return withLock(async () => {
			await load();
			const record = state.requests.find(entry => entry.id === approvalId);
			if (!record) {
				throw Object.assign(new Error('No such approval request.'), { code: 'not_found', status: 404 });
			}
			if (record.status !== 'approved') {
				throw Object.assign(new Error(`Only approved requests can be executed (state: ${record.status}).`), { code: 'invalid_state', status: 409 });
			}
			record.status = 'executed';
			record.executedAt = now();
			await persist();
			await auditLog?.append({
				action: 'approval.executed', outcome: 'success', severity: 'info',
				actorAdminId: executedBy, actorRole: executedByRole,
				targetType: 'approval', targetId: record.id,
				metadata: { operation: record.operation }
			});
			return publicRequest(record);
		});
	}

	/**
	 * Gate check used by high-risk routes BEFORE performing the operation:
	 * returns the approved request when the operation may proceed.
	 */
	async function requireApproved(operation, parameters, executorId) {
		await load();
		await withLock(async () => { expireStale(); await persist(); });
		const candidate = state.requests
			.filter(entry => entry.operation === operation && entry.status === 'approved')
			.find(entry => JSON.stringify(entry.parameters) === JSON.stringify(redactMetadata(parameters)));
		if (!candidate) {
			throw Object.assign(
				new Error('This operation requires an approved approval request.'),
				{ code: 'approval_required', status: 403 }
			);
		}
		return candidate;
	}

	function list(filters = {}) {
		return withLock(async () => {
			await load();
			expireStale();
			await persist();
			let requests = state.requests;
			if (filters.status) requests = requests.filter(entry => entry.status === filters.status);
			if (filters.operation) requests = requests.filter(entry => entry.operation === filters.operation);
			requests = [...requests].sort((a, b) => b.createdAt - a.createdAt);
			const size = Math.min(Math.max(Number.parseInt(filters.page_size ?? 50, 10) || 50, 1), 100);
			const page = Math.max(Number.parseInt(filters.page ?? 1, 10) || 1, 1);
			return {
				data: requests.slice((page - 1) * size, page * size).map(publicRequest),
				total: requests.length,
				page,
				page_size: size
			};
		});
	}

	function publicRequest(record) {
		return { ...record };
	}

	return Object.freeze({
		requestApproval, decide, markExecuted, requireApproved, list,
		isHighRiskOperation
	});
}
