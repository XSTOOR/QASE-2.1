const SUITES = {
	history: 'Back and forward', persistence: 'Session persistence', dark_mode: 'Dark mode',
	i18n: 'Language and long text', performance: 'Performance', keyboard: 'Keyboard and accessibility',
	permissions: 'Permission prompts', websocket: 'Live connections', search: 'Search'
};

export function playerCompanionLayout(tests, scope, primaryIsMobile) {
	if (tests?.length && !tests.includes('responsive')) return undefined;
	const desktop = scope?.includes('desktop-layout');
	const mobile = scope?.includes('mobile-layout');
	const responsive = tests?.includes('responsive') && !desktop && !mobile;
	if (primaryIsMobile && (desktop || responsive)) return 'desktop';
	if (!primaryIsMobile && (mobile || responsive)) return 'mobile';
	return undefined;
}

export function appendQaPlayerPlan(parent, create, saved) {
	if (!saved) return;
	const panel = create('details', 'rs-selections');
	panel.append(create('summary', 'rs-label', saved.profile === 'focused' ? 'Focused run' : 'Site audit'));
	const content = create('div', 'rs-selection');
	content.append(
		create('p', 'rs-meta', `Page limit · ${saved.maxPages}`),
		create('p', 'rs-meta', 'Planned views · ' + saved.views.map(view => view.label).join(' / ')),
		create('p', 'rs-meta', saved.suiteIds.length ? 'Eligible suites · ' + saved.suiteIds.map(id => SUITES[id] ?? id).join(', ') : 'No additional suites')
	);
	panel.append(content);
	parent.append(panel);
}
