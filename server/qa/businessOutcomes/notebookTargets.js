export const notebook = Object.freeze({
	path: '/notes', loginPath: '/login', createPath: '/api/notes',
	form: '#add-note', titleLabel: 'Note title', submitLabel: 'Add note',
	account: '#notebook-account', list: '#notes', unavailable: '#notes-unavailable', rowTitle: '.note-title',
	receipt: '#note-receipt'
});

const fieldNotes = Object.freeze({
	path: '/workspace/notes', loginPath: '/account/sign-in', createPath: '/api/field-notes',
	form: '#field-entry', titleLabel: 'Entry title', submitLabel: 'Save entry',
	account: '#field-account', list: '#saved-entries', unavailable: '#entries-unavailable', rowTitle: '.entry-heading',
	receipt: '#entry-receipt'
});

const taskBoard = Object.freeze({
	recordType: 'task', path: '/projects/tasks', loginPath: '/team/sign-in', createPath: '/api/project-tasks',
	form: '#new-task', titleLabel: 'Task title', submitLabel: 'Create task',
	account: '#task-workspace-account', list: '#open-tasks', unavailable: '#tasks-unavailable', rowTitle: '.task-title',
	receipt: '#task-confirmation'
});

const profiles = [notebook, fieldNotes, taskBoard];

// Only the reviewed, disposable applications are eligible for the write runner.
export function resolveNotebookTarget(url) {
	const target = new URL(url);
	const profile = profiles.find(candidate => target.href === target.origin + candidate.path);
	if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || !profile) {
		throw new Error('Expected the approved loopback business outcome URL.');
	}
	return { target, profile };
}
