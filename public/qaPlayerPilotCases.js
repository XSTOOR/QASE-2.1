// Versioned definitions for the three read-only catalog fixtures.
const prefix = 'qa-player-pilot:';
const products = ['P100', 'P150', 'P200', 'P250', 'P300'];
const filtered = ['P150', 'P200'];
const open = { id: 'open', label: 'Open the catalog and record the original items', items: products };

export const PLAYER_PILOT_CASES = [
	{
		id: 'USER-005', revision: 1, title: 'Clear a search with no results', checks: ['search'], feature: 'clear-search',
		expected: 'An unmatched search has no results. Clearing the search restores all five original items.',
		steps: [
			open,
			{ id: 'search', label: 'Search for a value absent from the catalog', query: 'absent-fixture-product', items: [] },
			{ id: 'clear', label: 'Clear the search and compare the restored items', query: '', items: products }
		]
	},
	{
		id: 'USER-006', revision: 1, title: 'Restore a filter with browser Back', checks: ['navigation', 'search'], feature: 'filter-back',
		expected: 'Back restores the catalog, category and the same two filtered items.',
		steps: [
			open,
			{ id: 'filter', label: 'Select the stationery category', category: 'stationery', items: filtered },
			{ id: 'detail', label: 'Open item P150 from the filtered list', item: 'P150' },
			{ id: 'back', label: 'Go Back and verify the category and item IDs', category: 'stationery', items: filtered }
		]
	},
	{
		id: 'USER-020', revision: 1, title: 'Include both ends of a date filter', checks: ['search'], feature: 'date-range',
		expected: 'The date range includes records on both boundaries and excludes records outside the range.',
		steps: [
			open,
			{ id: 'dates', label: 'Apply the inclusive date range', from: '2026-05-10', to: '2026-05-20', items: ['P150', 'P200', 'P250'] }
		]
	}
];

export const playerPilotTag = definition => prefix + definition.id.toLowerCase();
export const playerPilotTags = record => (record?.tags ?? []).filter(tag => tag.startsWith(prefix));
export const playerNotebookTag = 'player-business-outcome:bo-001:v1';
export const selectsNotebookCase = record => record?.tags?.includes(playerNotebookTag) === true;
export const playerTaskTag = 'player-business-outcome:bo-001-task:v1';
export const selectsTaskCase = record => record?.tags?.includes(playerTaskTag) === true;
export const selectsBusinessOutcomeCase = record => selectsNotebookCase(record) || selectsTaskCase(record);

export function playerPilotCaseInput(definition) {
	return {
		title: definition.title,
		steps: definition.steps.map(step => step.label),
		expected: definition.expected,
		tags: [playerPilotTag(definition)],
		reviewStatus: 'approved'
	};
}
