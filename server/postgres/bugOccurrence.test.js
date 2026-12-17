import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresBugRepository } from './bugRepository.js';

test('a repeated finding appends within the project and retains the prior occurrence', async () => {
	const calls = [];
	const tenant = { organizationId: 'org-a', projectId: 'project-b' };
	const client = {
		async query(sql, args) {
			calls.push(sql);
			if (sql.startsWith('SELECT occurrences')) {
				assert.match(sql, /organization_id = \$2 AND project_id = \$3 FOR UPDATE/);
				assert.deepEqual(args, ['BUG-0001', 'org-a', 'project-b']);
				return { rows: [{ occurrences: [{ findingId: 'a' }] }] };
			}
			if (sql.startsWith('UPDATE bugs')) {
				assert.deepEqual(args.slice(2), ['BUG-0001', 'org-a', 'project-b']);
				return { rows: [{ occurrences: JSON.parse(args[0]) }] };
			}
		},
		release() { calls.push('released'); }
	};
	const repo = createPostgresBugRepository({ connect: async () => client }, { tenantContext: tenant });
	const bug = await repo.appendOccurrence(undefined, 'BUG-0001', { findingId: 'b' });
	assert.deepEqual(bug.occurrences.map(item => item.findingId), ['a', 'b']);
	assert.equal(calls[0], 'BEGIN');
	assert.deepEqual(calls.slice(-2), ['COMMIT', 'released']);
});
