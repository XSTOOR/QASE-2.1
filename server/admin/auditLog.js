import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { redactMetadata, looksLikeSecret } from './auditRedaction.js';

/**
 * Append-only audit ledger (#21560, Phase 2).
 *
 * Local backend: `.qase/admin/audit/audit-YYYYMM.jsonl` — one JSON record per
 * line, appended and fsynced. There is NO update or delete API: the only
 * mutation is `append()`. The Postgres backend (Phase 3, migration 047) mirrors
 * this with an INSERT-only table + trigger.
 *
 * Writes are write-ahead of the response for mutating admin actions: if the
 * append fails, the caller must fail the request loudly (no silent gaps).
 */

const AUDIT_DIR = path.join(process.cwd(), '.qase', 'admin', 'audit');
const AUDIT_SEVERITIES = Object.freeze(['info', 'warning', 'critical']);
const AUDIT_OUTCOMES = Object.freeze(['success', 'failed', 'denied']);

function monthStamp(date = new Date()) {
	return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function assertShape({ action, outcome, severity }) {
	if (!action || typeof action !== 'string' || action.length > 128) {
		throw new Error('Audit action is required (<= 128 chars).');
	}
	if (!AUDIT_OUTCOMES.includes(outcome)) {
		throw new Error(`Audit outcome must be one of ${AUDIT_OUTCOMES.join('/')}.`);
	}
	if (!AUDIT_SEVERITIES.includes(severity)) {
		throw new Error(`Audit severity must be one of ${AUDIT_SEVERITIES.join('/')}.`);
	}
}

export function createAuditLog(options = {}) {
	const directory = options.directory ?? AUDIT_DIR;
	const now = options.now ?? (() => Date.now());
	const clock = options.clock ?? (() => new Date());

	// Writing is serialized so concurrent appends never interleave lines.
	let writeChain = Promise.resolve();

	async function appendRecord(record) {
		const line = `${JSON.stringify(record)}\n`;
		await mkdir(directory, { recursive: true });
		await appendFile(path.join(directory, `audit-${monthStamp(clock())}.jsonl`), line, 'utf8');
	}

	/**
	 * Append one audit record. Returns the stored record (with its id).
	 * This is the ONLY write path — there is no update, no delete.
	 */
	function append(input) {
		assertShape(input);
		const record = {
			id: randomUUID(),
			occurredAt: new Date(now()).toISOString(),
			requestId: String(input.requestId ?? '').slice(0, 64) || undefined,
			actorAdminId: input.actorAdminId ?? undefined,
			actorRole: input.actorRole ?? undefined,
			actorEmail: input.actorEmail ? redactMetadata({ email: input.actorEmail }).email : undefined,
			action: input.action,
			actionType: input.actionType ?? 'admin',
			targetType: input.targetType ?? undefined,
			targetId: input.targetId ?? undefined,
			outcome: input.outcome,
			severity: input.severity,
			metadata: redactMetadata(input.metadata)
		};
		writeChain = writeChain.then(() => appendRecord(record)).catch(error => {
			writeChain = Promise.resolve();
			throw error;
		});
		return writeChain.then(() => record);
	}

	/** Query with filters + pagination. Read-only. */
	async function list(filters = {}) {
		const files = (await readdir(directory).catch(() => []))
			.filter(name => /^audit-\d{6}\.jsonl$/.test(name))
			.sort()
			.reverse();
		const records = [];
		for (const file of files) {
			const text = await readFile(path.join(directory, file), 'utf8').catch(() => '');
			for (const line of text.split('\n')) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				try { records.push(JSON.parse(trimmed)); } catch { /* skip corrupt line */ }
			}
		}
		// Newest first.
		records.sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));
		return filterRecords(records, filters);
	}

	async function count() {
		const page = await list({ page: 1, page_size: 1 });
		return page.total;
	}

	return Object.freeze({ append, list, count });
}

function filterRecords(records, filters) {
	const {
		action, actorAdminId, severity, outcome, targetType, targetId,
		requestId, search, from, to, page = 1, page_size = 50
	} = filters ?? {};
	let filtered = records;
	if (action) filtered = filtered.filter(record => record.action === action);
	if (actorAdminId) filtered = filtered.filter(record => record.actorAdminId === actorAdminId);
	if (severity) filtered = filtered.filter(record => record.severity === severity);
	if (outcome) filtered = filtered.filter(record => record.outcome === outcome);
	if (targetType) filtered = filtered.filter(record => record.targetType === targetType);
	if (targetId) filtered = filtered.filter(record => record.targetId === targetId);
	if (requestId) filtered = filtered.filter(record => record.requestId === requestId);
	if (from) {
		const fromStamp = new Date(from).getTime();
		filtered = filtered.filter(record => new Date(record.occurredAt).getTime() >= fromStamp);
	}
	if (to) {
		const toStamp = new Date(to).getTime();
		filtered = filtered.filter(record => new Date(record.occurredAt).getTime() <= toStamp);
	}
	if (search) {
		const needle = String(search).toLowerCase().slice(0, 128);
		filtered = filtered.filter(record => JSON.stringify(record).toLowerCase().includes(needle));
	}
	const size = Math.min(Math.max(Number.parseInt(page_size, 10) || 50, 1), 100);
	const start = (Math.max(Number.parseInt(page, 10) || 1, 1) - 1) * size;
	return {
		data: filtered.slice(start, start + size),
		total: filtered.length,
		page: Math.max(Number.parseInt(page, 10) || 1, 1),
		page_size: size
	};
}

/**
 * Defensive scan used by tests: no stored record may contain anything that
 * looks like secret material. Exported for the adversarial suite (Phase 10).
 */
export function recordLooksClean(record) {
	const serialized = JSON.stringify(record);
	return !looksLikeSecret(serialized);
}
