/**
 * Element classification for the DOM Inspection Engine (Phase 3.2).
 *
 * Pure functions — no browser, no page. The Requirement-2 taxonomy:
 * button, link, input, form, select (dropdown), checkbox, radio, table,
 * image, menu, tab, dialog, custom (custom-interactive).
 */
export const ELEMENT_TYPES = Object.freeze([
	'button', 'link', 'input', 'textarea', 'form', 'select', 'option', 'checkbox', 'radio',
	'table', 'table-cell', 'image', 'menu', 'menuitem', 'tab', 'tabpanel', 'dialog',
	'heading', 'list', 'listitem', 'text', 'container', 'media', 'iframe', 'svg',
	'custom-interactive', 'generic',
]);

const TAG_MAP = Object.freeze({
	a: 'link', area: 'link', button: 'button', input: 'input', textarea: 'textarea',
	form: 'form', select: 'select', option: 'option', label: 'text', fieldset: 'container',
	legend: 'text', table: 'table', thead: 'container', tbody: 'container', tfoot: 'container',
	tr: 'container', th: 'table-cell', td: 'table-cell', caption: 'text', colgroup: 'container', col: 'generic',
	img: 'image', picture: 'image', figure: 'container', figcaption: 'text', svg: 'svg', image: 'image',
	ul: 'list', ol: 'list', menu: 'menu', li: 'listitem', nav: 'container', aside: 'container',
	main: 'container', header: 'container', footer: 'container', section: 'container', article: 'container',
	details: 'custom-interactive', summary: 'custom-interactive', dialog: 'dialog',
	h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
	p: 'text', span: 'text', blockquote: 'text', pre: 'text', code: 'text', time: 'text', address: 'text',
	video: 'media', audio: 'media', canvas: 'generic', iframe: 'iframe', embed: 'media', object: 'media',
	meter: 'generic', progress: 'generic', output: 'text', datalist: 'container',
	mark: 'text', strong: 'text', em: 'text', small: 'text', sub: 'text', sup: 'text', u: 'text', s: 'text',
	hr: 'generic', br: 'generic', wbr: 'generic', source: 'generic', track: 'generic',
	style: 'generic', script: 'generic', noscript: 'generic', template: 'generic',
	head: 'container', title: 'text', meta: 'generic', base: 'generic', link: 'generic',
	html: 'container', body: 'container', div: 'container',
	// Custom-element detection happens in classifyElement (unknown tag path).
});

const ROLE_MAP = Object.freeze({
	button: 'button', link: 'link', textbox: 'input', searchbox: 'input', combobox: 'select',
	listbox: 'select', option: 'option', checkbox: 'checkbox', radio: 'radio', menuitemcheckbox: 'checkbox',
	menuitemradio: 'radio', switch: 'checkbox', tab: 'tab', tablist: 'menu', tabpanel: 'tabpanel',
	menu: 'menu', menubar: 'menu', menuitem: 'menuitem', menuitemradio: 'radio', dialog: 'dialog',
	alertdialog: 'dialog', alert: 'text', table: 'table', grid: 'table', row: 'container',
	cell: 'table-cell', columnheader: 'table-cell', rowheader: 'table-cell', treegrid: 'table',
	img: 'image', figure: 'image', form: 'form', search: 'form', heading: 'heading',
	list: 'list', listitem: 'listitem', navigation: 'container', main: 'container', banner: 'container',
	contentinfo: 'container', complementary: 'container', region: 'container', article: 'container',
	separator: 'generic', progressbar: 'generic', meter: 'generic', slider: 'input',
	spinbutton: 'input', textarea: 'textarea', tree: 'list', treeitem: 'listitem',
	group: 'container', radiogroup: 'container', toolbar: 'container', tooltip: 'text', status: 'text',
	log: 'container', marquee: 'generic', timer: 'generic', document: 'container', application: 'container',
	'none': 'generic', 'presentation': 'generic',
});

const INTERACTIVE_TAGS = new Set(['a', 'area', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'option', 'label']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'textbox', 'searchbox', 'treeitem']);

/**
 * classifyElement({ tagName, role, attributes }) → elementType.
 * Role wins over tag when both map (ARIA is the author's explicit intent);
 * input type refines inputs; unknown tags with interactive semantics are
 * `custom-interactive`; everything unknown is `generic`.
 */
export function classifyElement({ tagName = '', role = '', attributes = {} } = {}) {
	const tag = String(tagName).toLowerCase();
	const explicitRole = String(role || '').toLowerCase().trim();
	const type = String(attributes.type || '').toLowerCase();

	// Input type refinement.
	if (tag === 'input') {
		if (type === 'checkbox') return 'checkbox';
		if (type === 'radio') return 'radio';
		return 'input';
	}

	// Explicit ARIA role wins (author intent), then tag.
	if (explicitRole && ROLE_MAP[explicitRole]) return ROLE_MAP[explicitRole];
	if (TAG_MAP[tag]) return TAG_MAP[tag];

	// Custom elements: unknown tag. Interactive semantics → custom-interactive.
	const roleInteractive = INTERACTIVE_ROLES.has(explicitRole);
	const tagInteractive = INTERACTIVE_TAGS.has(tag);
	const hasTabIndex = attributes.tabindex !== undefined;
	const hasAria = Object.keys(attributes).some(name => name.startsWith('aria-'));
	if (roleInteractive || tagInteractive || (hasTabIndex && tag.includes('-'))) return 'custom-interactive';
	if (hasTabIndex) return 'custom-interactive';
	return 'generic';
}

/** Classifications used for inventory filtering decisions (Phase 3.2 filter.js). */
export const INTERACTIVE_TYPES = Object.freeze(new Set([
	'button', 'link', 'input', 'textarea', 'form', 'select', 'option', 'checkbox', 'radio',
	'tab', 'tabpanel', 'menu', 'menuitem', 'dialog', 'custom-interactive', 'details',
	'summary', 'media', 'iframe', 'image', 'table', 'table-cell', 'svg', 'option', 'option',
]));
