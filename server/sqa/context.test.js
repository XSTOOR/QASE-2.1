/**
 * Project context: validated, used to widen scope, checked against the site,
 * and every requested standard is tested (or listed, in "only" mode).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeSqaContext, contextBrief, reconcileProduct, mergeFrameworks, contextRows, STANDARD_CHOICES, AUDIENCES, CONTEXT_DATA } from './context.js';
import { createSqaRunState } from './engine.js';
import { buildSqaReport, buildSqaMarkdown, buildSqaHtml } from './report.js';
import { PRODUCT_CATEGORIES } from './catalog.js';
import { DATA_TYPES } from './tools.js';

const product = (extra = {}) => ({ name: 'Bright', category: 'education', subcategory: 'Course platform', summary: 'Courses', audience: { description: 'Kids and parents', children: true, students: true, businesses: false }, regions: ['India'], dataHandled: ['accounts', 'payments'], features: [], evidence: ['/: ages 8-14'], ...extra });

test('context is validated: unknown values are dropped and nothing given means no context', () => {
	assert.equal(normalizeSqaContext({}), undefined);
	assert.equal(normalizeSqaContext({ audiences: ['aliens'], standards: ['made-up'], industry: 'spaceships' }), undefined);
	const context = normalizeSqaContext({ businessLocation: '  India ', regions: 'EU, US', industry: 'education', audiences: ['children', 'x'], data: ['payments', 'secrets'], standards: 'gdpr,hipaa,nope', otherStandards: 'Australian Privacy Act', standardsMode: 'only', focus: 'x'.repeat(3000) });
	assert.equal(context.businessLocation, 'India');
	assert.deepEqual(context.audiences, ['children']);
	assert.deepEqual(context.data, ['payments']);
	assert.deepEqual(context.standards, ['gdpr', 'hipaa']);
	assert.equal(context.standardsMode, 'only');
	assert.equal(context.focus.length, 2000);
	assert.equal(normalizeSqaContext({ regions: 'EU', standardsMode: 'only' }).standardsMode, 'include', '"only" needs a list');
});

test('the old free-text hints still work and fold into the context', () => {
	const state = createSqaRunState({ focus: 'Courses for kids', regions: 'India' });
	assert.equal(state.context.focus, 'Courses for kids');
	assert.equal(state.context.regions, 'India');
	assert.equal(state.regionsHint, 'India');
	assert.ok(state.contextSummary.some(row => row.label === 'Users are in' && row.value === 'India'));
	assert.equal(createSqaRunState({}).context, undefined);
});

test('the agent gets the context as claims to verify, not as facts', () => {
	const brief = contextBrief(normalizeSqaContext({ businessLocation: 'India', standards: ['coppa'], standardsMode: 'only' }));
	assert.match(brief, /verify each against the product/);
	assert.match(brief, /Business is based in: India/);
	assert.match(brief, /COPPA.*ONLY these/);
	assert.match(contextBrief(undefined), /Work everything out from the product/);
});

test('the context widens scope; where the site shows more, the safer reading wins and the difference is reported', () => {
	const context = normalizeSqaContext({ businessLocation: 'Singapore', regions: 'European Union', industry: 'saas', audiences: ['businesses'], data: ['personal_data'] });
	const { product: merged, notes } = reconcileProduct(product(), context);
	assert.deepEqual(merged.regions, ['India', 'European Union', 'Singapore'], 'owner markets and business location are added; site regions kept');
	assert.equal(merged.audience.children, true, 'children seen on the site stay in scope');
	assert.equal(merged.audience.businesses, true);
	assert.ok(merged.dataHandled.includes('payments') && merged.dataHandled.includes('personal_data'));
	assert.equal(merged.category, 'saas', 'the owner knows their industry');
	assert.equal(merged.alsoCategory, 'education');
	const fields = notes.map(note => note.field).sort();
	assert.deepEqual(fields, ['audience', 'data', 'industry', 'regions']);
	assert.match(notes.find(note => note.field === 'audience').resolution, /stay in scope/);
	// No context: unchanged.
	assert.deepEqual(reconcileProduct(product(), undefined).product, product());
});

test('every requested standard is tested; researched ones are kept and tagged', () => {
	const researched = [{ id: 'F1', name: 'WCAG 2.2 Level AA', url: 'https://w3.org', applicability: 'all sites', mandatory: true }, { id: 'F2', name: 'India Digital Personal Data Protection Act, 2023', url: 'https://meity.gov.in', applicability: 'India', mandatory: true }];
	const context = normalizeSqaContext({ standards: ['wcag', 'hipaa'], otherStandards: 'Australian Privacy Act' });
	const { frameworks, suggested } = mergeFrameworks(researched, context, product());
	assert.equal(frameworks.find(item => item.id === 'F1').origin, 'both');
	assert.equal(frameworks.find(item => item.id === 'F2').origin, 'found', 'a law the owner did not list still applies');
	const hipaa = frameworks.find(item => item.requested === 'hipaa');
	assert.equal(hipaa.origin, 'requested');
	assert.match(hipaa.applicability, /did not find evidence that it is legally required/, 'not applicable to an Indian course site — said honestly');
	assert.ok(frameworks.some(item => item.name === 'Australian Privacy Act' && item.origin === 'requested'));
	assert.deepEqual(suggested, []);
	assert.equal(new Set(frameworks.map(item => item.id)).size, frameworks.length, 'ids stay unique');
});

test('"only these" tests just the list and reports the rest as suggestions', () => {
	const researched = [{ id: 'F1', name: 'COPPA', url: 'https://ftc.gov', applicability: 'children', mandatory: true }, { id: 'F2', name: 'EU GDPR', url: 'https://eur-lex.europa.eu', applicability: 'EU users', mandatory: true }];
	const { frameworks, suggested } = mergeFrameworks(researched, normalizeSqaContext({ standards: ['coppa'], standardsMode: 'only' }), product());
	assert.deepEqual(frameworks.map(item => item.name), ['COPPA']);
	assert.deepEqual(suggested.map(item => item.name), ['EU GDPR']);
});

test('the report shows the context, the differences, where each standard came from and the suggestions', () => {
	const state = createSqaRunState({ context: { businessLocation: 'India', standards: ['hipaa'], standardsMode: 'include' } });
	state.product = product();
	state.contextNotes = [{ field: 'audience', owner: 'Businesses', site: 'Signs of use by children', resolution: 'Children’s-privacy rules stay in scope.' }];
	state.frameworks = mergeFrameworks([{ id: 'F1', name: 'WCAG 2.2 Level AA', url: 'https://w3.org', applicability: 'all', mandatory: true }], state.context, state.product).frameworks;
	state.suggestedFrameworks = [{ name: 'EU GDPR', applicability: 'EU users', mandatory: true }];
	const session = { targetUrl: 'https://bright.example/', sqa: state };
	const report = buildSqaReport(session);
	assert.ok(report.context.some(row => row.label === 'Business location' && row.value === 'India'));
	assert.equal(report.contextNotes.length, 1);
	const markdown = buildSqaMarkdown({ ...session, report });
	assert.match(markdown, /## Your project context/);
	assert.match(markdown, /you said: Businesses; the site shows: Signs of use by children/);
	assert.match(markdown, /Requested by you/);
	assert.match(markdown, /Found by Qase/);
	assert.match(markdown, /not tested — you asked to test only your list[\s\S]*EU GDPR/);
	assert.match(buildSqaHtml({ ...session, report }), /Your project context/);
});

test('the popup offers exactly the choices the server accepts', () => {
	const html = fs.readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');
	const popup = html.slice(html.indexOf('id="sqa-start"'), html.indexOf('id="founder-start"'));
	const values = name => [...popup.matchAll(new RegExp(`name="${name}" value="([^"]+)"`, 'g'))].map(match => match[1]);
	assert.deepEqual(values('audiences').sort(), Object.keys(AUDIENCES).sort());
	assert.deepEqual(values('data').sort(), Object.keys(CONTEXT_DATA).sort());
	assert.deepEqual(values('standards').sort(), Object.keys(STANDARD_CHOICES).sort());
	assert.ok(Object.keys(CONTEXT_DATA).every(key => DATA_TYPES.includes(key)), 'context data maps onto the product profile');
	const industries = [...popup.slice(popup.indexOf('id="sqa-industry"'), popup.indexOf('</select>', popup.indexOf('id="sqa-industry"'))).matchAll(/<option value="([^"]*)"/g)].map(match => match[1]).filter(Boolean);
	assert.deepEqual(industries.sort(), Object.keys(PRODUCT_CATEGORIES).sort());
	for (const id of ['sqa-business-location', 'sqa-regions', 'sqa-other-standards', 'sqa-focus', 'sqa-standards-mode']) assert.ok(popup.includes(`id="${id}"`), id);
	const app = fs.readFileSync(new URL('../../public/app.js', import.meta.url), 'utf8');
	assert.match(app, /context: sqaContextPayload\(\)/, 'the launch sends the context');
});

test('context rows skip empty answers', () => {
	assert.deepEqual(contextRows(undefined), []);
	assert.deepEqual(contextRows(normalizeSqaContext({ regions: 'EU' })).map(([label]) => label), ['Users are in']);
});

test('the same region written two ways is one region, not a difference', () => {
	const { product: merged, notes } = reconcileProduct(product({ regions: ['India', 'US'] }), normalizeSqaContext({ businessLocation: 'India', regions: 'India, United States' }));
	assert.deepEqual(merged.regions, ['India', 'US']);
	assert.ok(!notes.some(note => note.field === 'regions'), 'US and United States are the same');
	const eu = reconcileProduct(product({ regions: ['EU', 'UK'] }), normalizeSqaContext({ regions: 'European Union, United Kingdom, Singapore' })).product.regions;
	assert.deepEqual(eu, ['EU', 'UK', 'Singapore']);
});
