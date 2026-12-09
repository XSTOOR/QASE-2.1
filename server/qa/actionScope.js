// Evaluated on the live element, including controls associated with a form
// through the HTML form attribute. The model's description is not authority.
export function controlCheck(el) {
	if (!el?.isConnected) return 'unknown';
	const form = el.form || el.closest('form');
	if (el.closest('[role=search]') || el.matches('input[type=search],[role=searchbox]') ||
		form?.matches('[role=search]') || form?.querySelector('input[type=search],input[name=q],[role=searchbox]')) return 'search';
	if (form || el.isContentEditable || el.matches('input,select,textarea,[role=textbox],[role=combobox]')) return 'forms';
	if (el.matches('a[href],[role=link]')) return 'navigation';
	const owner = el.closest('nav,[role=navigation],[role=menu],[role=menubar]');
	const menu = el.matches('button,summary,[role=button],[role=menuitem]') &&
		(el.matches('[aria-haspopup=menu],[aria-haspopup=true]') || owner && el.matches('[aria-expanded],[aria-controls],summary,[role=menuitem]') ||
		document.getElementById(el.getAttribute('aria-controls'))?.querySelector('a[href]'));
	return menu ? 'navigation' : 'interactions';
}

export function actionScopeReason(scope, name, kind, args = {}) {
	if (!scope) return;
	if (name === 'press' && ['Tab', 'Shift+Tab', 'Escape'].includes(args.key)) return;
	if (name === 'back' || name === 'scroll') return;
	if (name === 'press' && !['Enter', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(args.key)) {
		return 'Unscoped keyboard action';
	}
	if ((name === 'type' || name === 'select') && kind !== 'search' && kind !== 'forms') return 'Unidentified input control';
	if (!scope[kind]) return (kind || 'Unknown control') + ' is outside the saved check selection';
}
