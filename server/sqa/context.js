/**
 * Project context the owner gives when starting a compliance test, and how the
 * agent combines it with what it finds itself.
 *
 * Hybrid by design: the context is the owner's claim, not ground truth.
 * - It steers the work: where the business is and who it serves decides which
 *   laws are researched, and every standard the owner asks for is tested.
 * - The agent still identifies the product from the site and researches the
 *   laws itself, so a missing or wrong answer does not narrow the assessment.
 * - Where the site contradicts the owner, the safer reading is kept (children
 *   seen on the site stay in scope; data the site collects stays in scope) and
 *   the difference is reported, so the owner can correct it.
 */
import { PRODUCT_CATEGORIES, catalogFramework, baselineFrameworks } from './catalog.js';

/** Who uses the product (popup checkboxes). */
export const AUDIENCES = Object.freeze({
	consumers: 'General public / consumers',
	businesses: 'Businesses (B2B)',
	children: 'Children under 18',
	students: 'Students / schools',
	patients: 'Patients / health users',
	employees: 'Employees (internal tool)',
	government: 'Government / public sector'
});

/** Data the product collects (popup checkboxes); keys match the product profile's data types. */
export const CONTEXT_DATA = Object.freeze({
	accounts: 'Accounts and sign-in',
	personal_data: 'Names, emails, phone numbers',
	payments: 'Card payments',
	financial: 'Bank or financial details',
	health: 'Health information',
	children: 'Children’s data',
	education_records: 'Student records',
	location: 'Location',
	biometrics: 'Biometrics (face, fingerprint, voice)',
	user_content: 'User uploads and posts',
	ai_inputs: 'Data sent to AI features'
});

/**
 * Standards the owner can ask for. `match` recognises the same standard among
 * researched frameworks, so a requested one is not tested twice.
 */
export const STANDARD_CHOICES = Object.freeze({
	wcag: { label: 'WCAG 2.2 AA (accessibility)', match: /\bwcag\b/i },
	ada: { label: 'ADA (US accessibility)', match: /\bada\b|americans with disabilities/i },
	section508: { label: 'Section 508 (US federal)', match: /section\s*508/i },
	eaa: { label: 'European Accessibility Act', match: /european accessibility act|\beaa\b|en\s*301\s*549/i },
	gdpr: { label: 'GDPR (EU)', match: /^(?!.*\buk\b).*(\bgdpr\b|general data protection regulation)/i },
	ukgdpr: { label: 'UK GDPR / PECR', match: /uk\s*gdpr|\bpecr\b/i },
	ccpa: { label: 'CCPA / CPRA (California)', match: /\bccpa\b|\bcpra\b|california consumer privacy/i },
	dpdp: { label: 'DPDP Act 2023 (India)', match: /\bdpdp\b|digital personal data protection/i },
	coppa: { label: 'COPPA (children, US)', match: /\bcoppa\b|children.s online privacy/i },
	ferpa: { label: 'FERPA (student records, US)', match: /\bferpa\b/i },
	hipaa: { label: 'HIPAA (health data, US)', match: /\bhipaa\b/i },
	pci: { label: 'PCI DSS (card payments)', match: /\bpci\b/i },
	owasp: { label: 'OWASP Top 10 (security)', match: /\bowasp\b/i },
	soc2: { label: 'SOC 2', match: /\bsoc\s*2\b/i },
	iso27001: { label: 'ISO/IEC 27001', match: /27001/i },
	euaiact: { label: 'EU AI Act', match: /ai act/i }
});

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const pick = (value, allowed, max = 20) => [...new Set((Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []).map(item => String(item).trim()).filter(item => Object.hasOwn(allowed, item)))].slice(0, max);

/**
 * Validates the popup's context. Unknown values are dropped, never trusted;
 * returns undefined when the owner gave nothing.
 */
export function normalizeSqaContext(input = {}) {
	const context = {
		businessLocation: text(input.businessLocation, 120) || undefined,
		regions: text(input.regions, 300) || undefined,
		industry: Object.hasOwn(PRODUCT_CATEGORIES, input.industry) ? input.industry : undefined,
		audiences: pick(input.audiences, AUDIENCES),
		data: pick(input.data, CONTEXT_DATA),
		standards: pick(input.standards, STANDARD_CHOICES),
		otherStandards: text(input.otherStandards, 200) || undefined,
		// include (default): test these and anything else that applies. only: test just these, list the rest.
		standardsMode: input.standardsMode === 'only' ? 'only' : 'include',
		focus: text(input.focus, 2000) || undefined
	};
	const given = context.businessLocation || context.regions || context.industry || context.audiences.length || context.data.length || context.standards.length || context.otherStandards || context.focus;
	if (!given) return undefined;
	if (!context.standards.length && !context.otherStandards) context.standardsMode = 'include';
	return context;
}

/** Requested standards other than the fixed choices ("SOC 1, Australian Privacy Act"). */
export const otherStandardNames = context => String(context?.otherStandards ?? '').split(/[,;\n]/).map(item => item.trim()).filter(item => item.length >= 2).slice(0, 6);

/** The context as the agent sees it: the owner's claims, to use and to check. */
export function contextBrief(context) {
	if (!context) return 'The owner gave no project context. Work everything out from the product itself.';
	const lines = [
		context.businessLocation && `Business is based in: ${context.businessLocation}`,
		context.regions && `Users are in: ${context.regions}`,
		context.industry && `Industry: ${PRODUCT_CATEGORIES[context.industry]}`,
		context.audiences.length && `Used by: ${context.audiences.map(key => AUDIENCES[key]).join(', ')}`,
		context.data.length && `Collects: ${context.data.map(key => CONTEXT_DATA[key]).join(', ')}`,
		(context.standards.length || context.otherStandards) && `Wants tested: ${[...context.standards.map(key => STANDARD_CHOICES[key].label), ...otherStandardNames(context)].join(', ')}${context.standardsMode === 'only' ? ' (ONLY these)' : ''}`,
		context.focus && `Owner's note: ${context.focus}`
	].filter(Boolean);
	return `Project context from the owner (their claims: use them, but verify each against the product; where the product shows otherwise, say so and go with the evidence):\n${lines.map(line => `- ${line}`).join('\n')}`;
}

const splitPlaces = value => String(value ?? '').split(/[,;/]|\band\b/).map(item => item.trim()).filter(Boolean);

// Names people use for the same place, so "US" and "United States" are one region.
const PLACE_ALIASES = [
	[/^(us|u\.s\.a?\.?|usa|united states( of america)?|america)$/i, 'united states'],
	[/^(uk|u\.k\.|united kingdom|great britain|britain|england)$/i, 'united kingdom'],
	[/^(eu|e\.u\.|european union|europe)$/i, 'european union'],
	[/^(uae|u\.a\.e\.|united arab emirates)$/i, 'united arab emirates'],
	[/^(ksa|saudi|saudi arabia|kingdom of saudi arabia)$/i, 'saudi arabia'],
	[/^(in|bharat|india)$/i, 'india']
];
const placeKey = place => {
	const clean = String(place).trim().replace(/\s+/g, ' ');
	return PLACE_ALIASES.find(([pattern]) => pattern.test(clean))?.[1] ?? clean.toLowerCase();
};
const samePlace = (a, b) => {
	const x = placeKey(a), y = placeKey(b);
	return x === y || (x.length > 3 && y.length > 3 && (x.includes(y) || y.includes(x)));
};
const uniquePlaces = places => places.filter((place, index) => places.findIndex(other => samePlace(other, place)) === index);

/**
 * Combines the identified product with the owner's context. Returns the merged
 * profile plus the points where they disagree. Safer reading wins on scope:
 * owner-stated regions, users and data are added; site evidence of children or
 * data is never removed because the owner left it out.
 */
export function reconcileProduct(product, context) {
	if (!product) return { product, notes: [] };
	if (!context) return { product, notes: [] };
	const notes = [];
	const merged = { ...product, audience: { ...product.audience }, regions: [...(product.regions ?? [])], dataHandled: [...(product.dataHandled ?? [])], sources: { ...(product.sources ?? {}) } };
	// Regions: the owner's markets and business location both bring their laws into scope.
	const ownerPlaces = uniquePlaces([...splitPlaces(context.regions), ...splitPlaces(context.businessLocation)]);
	merged.regions = uniquePlaces(merged.regions);
	for (const place of ownerPlaces) if (!merged.regions.some(region => samePlace(region, place))) merged.regions.push(place);
	if (ownerPlaces.length && product.regions?.length) {
		const siteOnly = uniquePlaces(product.regions).filter(region => !ownerPlaces.some(place => samePlace(place, region)));
		if (siteOnly.length) notes.push({ field: 'regions', owner: ownerPlaces.join(', '), site: product.regions.join(', '), resolution: `The site also points to ${siteOnly.join(', ')}; its laws are in scope too.` });
	}
	merged.businessLocation = context.businessLocation;
	// Industry: the owner knows their business; a different reading of the site is reported.
	if (context.industry && context.industry !== product.category) {
		if (!product.heuristic) notes.push({ field: 'industry', owner: PRODUCT_CATEGORIES[context.industry], site: PRODUCT_CATEGORIES[product.category] ?? product.category, resolution: 'Tested as the industry you gave; laws for the industry the site suggests were also considered.' });
		merged.alsoCategory = product.category;
		merged.category = context.industry;
		if (product.heuristic) merged.subcategory = PRODUCT_CATEGORIES[context.industry];
	}
	// Audience.
	const audiences = new Set(context.audiences);
	if (audiences.has('children')) merged.audience.children = true;
	if (audiences.has('students')) merged.audience.students = true;
	if (audiences.has('businesses')) merged.audience.businesses = true;
	if (context.audiences.length && !audiences.has('children') && product.audience?.children) {
		notes.push({ field: 'audience', owner: context.audiences.map(key => AUDIENCES[key]).join(', '), site: 'Signs of use by children', resolution: 'Children’s-privacy rules stay in scope because the site suggests children use it.' });
	}
	if (context.audiences.length && (merged.audience.description === 'Not identified' || !merged.audience.description)) merged.audience.description = context.audiences.map(key => AUDIENCES[key]).join(', ');
	merged.ownerAudiences = context.audiences;
	// Data: union; what the site collects but the owner did not list is reported.
	for (const key of context.data) if (!merged.dataHandled.includes(key)) merged.dataHandled.push(key);
	if (context.data.length) {
		const siteOnly = (product.dataHandled ?? []).filter(key => !context.data.includes(key));
		if (siteOnly.length) notes.push({ field: 'data', owner: context.data.map(key => CONTEXT_DATA[key] ?? key).join(', '), site: siteOnly.map(key => CONTEXT_DATA[key] ?? key).join(', '), resolution: 'The site also collects this, so it was assessed too.' });
	}
	return { product: merged, notes };
}

/** Which requested standard a framework is, if any. */
export function requestedKeyOf(framework, context) {
	if (!context) return undefined;
	const name = `${framework.name} ${framework.version ?? ''}`;
	return context.standards.find(key => STANDARD_CHOICES[key].match.test(name));
}

const otherMatches = (framework, name) => {
	const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 1);
	const haystack = framework.name.toLowerCase();
	return words.length > 0 && words.every(word => haystack.includes(word));
};

/**
 * Final framework list. Every requested standard is in it (from research when
 * found there, else from the catalog, else as a named request); each framework
 * says where it came from. With standardsMode "only", frameworks the owner did
 * not ask for are returned separately as suggestions and are not tested.
 */
export function mergeFrameworks(frameworks, context, product) {
	const list = (frameworks ?? []).map(item => ({ ...item, origin: 'found' }));
	if (!context || (!context.standards.length && !context.otherStandards)) return { frameworks: list, suggested: [] };
	for (const key of context.standards) {
		const hit = list.find(item => STANDARD_CHOICES[key].match.test(`${item.name} ${item.version ?? ''}`));
		if (hit) { hit.origin = 'both'; hit.requested = key; continue; }
		const base = catalogFramework(key);
		const fromBaseline = baselineFrameworks(product).find(item => item.id === `F-${key}`);
		list.push({ id: `F-${key}`, ...base, applicability: fromBaseline ? `You asked for this. ${fromBaseline.applicability}` : 'You asked for this standard to be tested; QASE did not find evidence that it is legally required for this product.', mandatory: Boolean(fromBaseline?.mandatory), baseline: true, origin: 'requested', requested: key });
	}
	for (const name of otherStandardNames(context)) {
		const hit = list.find(item => otherMatches(item, name));
		if (hit) { hit.origin = hit.origin === 'found' ? 'both' : hit.origin; hit.requested ??= name; continue; }
		list.push({ id: `F-other-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}`, name, kind: /27001|soc|security|iso/i.test(name) ? 'security' : /access/i.test(name) ? 'accessibility' : 'other', applicability: 'You asked for this standard to be tested.', mandatory: false, baseline: true, origin: 'requested', requested: name });
	}
	if (context.standardsMode !== 'only') return { frameworks: list, suggested: [] };
	return { frameworks: list.filter(item => item.origin !== 'found'), suggested: list.filter(item => item.origin === 'found').map(({ id, name, applicability, mandatory, url }) => ({ id, name, applicability, mandatory, url })) };
}

/** Plain summary of the context for the report and the chat. */
export function contextRows(context) {
	if (!context) return [];
	return [
		['Business location', context.businessLocation],
		['Users are in', context.regions],
		['Industry', context.industry && PRODUCT_CATEGORIES[context.industry]],
		['Used by', context.audiences.map(key => AUDIENCES[key]).join(', ')],
		['Data collected', context.data.map(key => CONTEXT_DATA[key]).join(', ')],
		['Standards requested', [...context.standards.map(key => STANDARD_CHOICES[key].label), ...otherStandardNames(context)].join(', ') + ((context.standards.length || context.otherStandards) ? (context.standardsMode === 'only' ? ' — only these' : ' — plus any others that apply') : '')],
		['Note', context.focus]
	].filter(([, value]) => value && String(value).trim() && !/^ — /.test(value));
}
