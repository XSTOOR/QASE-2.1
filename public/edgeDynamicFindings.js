'use strict';
/**
 * PHASE 09 (#24368) — Edge Dynamic DOM & Animation findings panel.
 *
 * Pure computation + render pair over the real edgeDynamic cycles the
 * execution engine stashed on session.domIntelPhaseReports.edgeDynamic.
 * Findings come from the per-route cycleReport findings arrays (the
 * dynamic engine's qa/findings candidates with unique fingerprint ids);
 * statuses ride session.edgeDynIssueStatuses (PATCH API from P5; default
 * 'open' attached here).
 *
 * Filters per the Phase 09 prompt: severity, category, animation type,
 * DOM change type, WCAG impact, browser, page URL, test status,
 * execution date. All honest: a facet only appears when real values for
 * it exist in the run's findings.
 *
 * Rendered through the evidence workspace's create(tag, className, text)
 * factory — same contract as networkRuntimeFindings.js.
 */

import { EDGE_DYN_ISSUE_STATUSES, EDGE_DYN_ISSUE_STATUS_DEFAULT, EDGE_DYN_ISSUE_STATUS_LABELS } from './edgeDynamicIssueStatuses.js';

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4, informational: 4 };

/**
 * Collect the run's edge-dynamic findings: flattens the per-route
 * cycleReport findings (rerun copies fold in as revalidation evidence —
 * occurrences merged, never double-counted as separate rows).
 * Sorted severity-first. Returns [] when the run has no findings.
 */
export function collectEdgeDynamicFindings(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.edgeDynamic)
		? session.domIntelPhaseReports.edgeDynamic.filter(Boolean)
		: [];
	if (!cycles.length) return [];
	const statuses = session?.edgeDynIssueStatuses ?? {};
	const rows = [];
	const byFingerprint = new Map();

	const addFinding = (finding, { subcategoryId, route, rerunOf = null, runContext }) => {
		const fingerprint = finding?.fingerprint ?? finding?.id;
		if (!fingerprint) return;
		const existing = byFingerprint.get(fingerprint);
		if (existing) {
			// Merge occurrences; a rerun copy becomes revalidation evidence.
			existing.occurrences = (existing.occurrences ?? 1) + 1;
			if (rerunOf) existing.revalidatedAt = finding.detectedAt ?? new Date().toISOString();
			return;
		}
		const row = {
			id: `edyn-${fingerprint}`,
			fingerprint,
			title: finding.title ?? finding.category ?? 'Dynamic behavior observation',
			category: finding.category ?? null,
			severity: String(finding.severity ?? 'info').toLowerCase(),
			subcategoryId: subcategoryId ?? null,
			pageUrl: route?.url ?? finding.pageUrl ?? null,
			routePath: route?.path ?? null,
			testStatus: route?.status ?? null,
			animationType: finding.animationType ?? finding.details?.animationType ?? null,
			animationState: finding.animationState ?? null,
			domChangeType: finding.domChangeType ?? finding.details?.domChangeType ?? (finding.category ? null : null),
			wcagImpact: finding.wcagImpact ?? finding.details?.wcagImpact ?? null,
			remediation: finding.remediation ?? finding.fix ?? null,
			reason: finding.reason ?? null,
			occurrences: 1,
			detectedAt: finding.detectedAt ?? finding.observedAt ?? null,
			elementFingerprint: finding.elementFingerprint ?? finding.details?.elementFingerprint ?? null,
			falsePositiveRisk: Boolean(finding.falsePositiveRisk),
			domEvidence: finding.domEvidence ?? finding.details?.domEvidence ?? null,
			prevState: finding.prevState ?? finding.details?.prevState ?? null,
			currState: finding.currState ?? finding.details?.currState ?? null,
			evidence: Array.isArray(finding.evidence) ? finding.evidence : [],
			screenshotArtifactIds: [
				// Real dynamic findings carry the artifact reference TOP-LEVEL
				// (candidate.artifactId, server/qa/findings.js) — the primary
				// path. The evidence[] blocks are the richer staged-capture
				// shape (server/dynamic/evidence.js) — secondary.
				finding.artifactId,
				...(Array.isArray(finding.evidence) ? finding.evidence : [])
					.map(e => e?.screenshotArtifactId)
			].filter(Boolean),
			rerunOf: rerunOf ?? null,
			revalidatedAt: null,
			runContext: runContext ?? null
		};
		// Status lookup happens AFTER the id is assigned (the literal above
		// cannot reference the row it is defining).
		row.status = statuses[row.id] ?? statuses[fingerprint] ?? EDGE_DYN_ISSUE_STATUS_DEFAULT;
		byFingerprint.set(fingerprint, row);
		rows.push(row);
	};

	for (const cycle of cycles) {
		for (const sub of cycle.subcategories ?? []) {
			for (const route of sub.routes ?? []) {
				const runContext = route.cycleReport?.runContext ?? null;
				const routeFindings = Array.isArray(route.cycleReport?.findings) ? route.cycleReport.findings : [];
				// The cycle report's CLASSIFICATIONS carry the rich detector
				// detail (animationType/animationState, prevState/currState,
				// defectKind, element fingerprint) that the flattened qa
				// candidate shape drops. Index them so each finding can
				// re-attach its own classification's detail — matched on the
				// evidence artifact or element fingerprint, never guessed.
				const classifications = Array.isArray(route.cycleReport?.classifications) ? route.cycleReport.classifications : [];
				const classificationFor = finding => {
					const artifact = finding.artifactId ?? null;
					const element = finding?.data?.elementFingerprint ?? null;
					return classifications.find(c => (artifact && c?.details?.evidenceRef === artifact)
						|| (element && c?.details?.elementFingerprint === element)) ?? null;
				};
				// Route-level findings: findings on clean fixtures carry the
				// honest falsePositiveRisk flag from the runner. A route with
				// rerunOf is a revalidation copy — its findings merge into the
				// original row as revalidation evidence.
				const flagged = route.falsePositiveRisk === true;
				for (const finding of routeFindings) {
					const classification = classificationFor(finding);
					const detail = classification?.details ?? {};
					addFinding({
						...finding,
						animationType: finding.animationType ?? detail.animationType ?? null,
						animationState: finding.animationState ?? detail.animationState ?? null,
						domChangeType: finding.domChangeType ?? detail.domChangeType ?? detail.defectKind ?? null,
						wcagImpact: finding.wcagImpact ?? detail.wcagImpact ?? null,
						prevState: finding.prevState ?? detail.prevState ?? null,
						currState: finding.currState ?? detail.currState ?? detail.state ?? null,
						domEvidence: finding.domEvidence ?? (detail.elementFingerprint || detail.archetypeLabel
							? { selector: detail.elementFingerprint ?? null, tagName: detail.archetypeLabel ?? null }
							: null),
						remediation: finding.remediation ?? finding.fix ?? null,
						falsePositiveRisk: finding.falsePositiveRisk ?? flagged
					}, {
						subcategoryId: sub.subcategoryId, route, rerunOf: route.rerunOf ?? null, runContext
					});
				}
			}
		}
	}

	rows.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
	return rows;
}

/** True when the finding carries evidence the prev/current DOM state
 *  comparison can render (P4 spec: "View DOM changes"). */
export function hasStateComparison(finding) {
	return Boolean(finding?.prevState && finding?.currState)
		|| Boolean(finding?.domEvidence && (finding.domEvidence.tagName || finding.domEvidence.visible !== undefined));
}

/**
 * Filter rows by the panel's facet state. Unknown/absent facet values pass
 * (they never match a filter value, so an unset filter shows everything).
 */
export function filterEdgeDynamicFindings(rows, filters = {}) {
	return (rows ?? []).filter(row => {
		if (filters.severity && row.severity !== filters.severity) return false;
		if (filters.category && String(row.category ?? '') !== filters.category) return false;
		if (filters.animationType && String(row.animationType ?? '') !== filters.animationType) return false;
		if (filters.domChangeType && String(row.domChangeType ?? '') !== filters.domChangeType) return false;
		if (filters.wcagImpact && String(row.wcagImpact ?? '') !== filters.wcagImpact) return false;
		if (filters.browser) {
			const brand = row.runContext?.browserName ?? '';
			if (!brand.toLowerCase().includes(filters.browser.toLowerCase())) return false;
		}
		if (filters.pageUrl && !String(row.pageUrl ?? '').toLowerCase().includes(filters.pageUrl.toLowerCase())) return false;
		if (filters.testStatus && String(row.testStatus ?? '') !== filters.testStatus) return false;
		if (filters.status && row.status !== filters.status) return false;
		if (filters.date) {
			const detected = row.detectedAt ? new Date(row.detectedAt) : null;
			if (!detected || Number.isNaN(detected.getTime()) || detected.toISOString().slice(0, 10) !== filters.date) return false;
		}
		if (filters.search) {
			const haystack = [row.title, row.reason, row.category, row.pageUrl, row.subcategoryId].filter(Boolean).join(' ').toLowerCase();
			if (!haystack.includes(filters.search.toLowerCase())) return false;
		}
		return true;
	});
}

/** Facet choices: real values from the rows only, deduped, sorted. */
export function edgeDynamicFacetChoices(rows) {
	const choices = { severity: [], category: [], animationType: [], domChangeType: [], wcagImpact: [], browser: [], pageUrl: [], testStatus: [], status: [] };
	const collect = (key, value) => {
		if (value == null || value === '') return;
		if (!choices[key].includes(value)) choices[key].push(value);
	};
	for (const row of rows ?? []) {
		collect('severity', row.severity);
		collect('category', row.category);
		collect('animationType', row.animationType);
		collect('domChangeType', row.domChangeType);
		collect('wcagImpact', row.wcagImpact);
		const brand = row.runContext?.browserName;
		if (brand && !choices.browser.includes(brand)) choices.browser.push(brand);
		collect('pageUrl', row.pageUrl);
		collect('testStatus', row.testStatus);
		collect('status', row.status);
	}
	return choices;
}

/**
 * Render the findings panel card. panelState outlives re-renders (the
 * workspace closure pattern); rerender re-invokes the parent render.
 * setStatus(issueId, status) → the PATCH API hook from app.js (P5);
 * onRerun(finding) → the rerun API hook (P5).
 */
export function appendEdgeDynamicFindingsPanel(root, create, rows, { session, panelState = {}, rerender = () => {}, setStatus, onRerun } = {}) {
	if (!rows?.length) return;
	const card = create('section', 'qe-card');
	card.setAttribute('data-edge-dynamic-findings', 'true');
	card.append(create('h3', '', 'Edge Dynamic DOM & Animation Findings'));

	// Status actions come from the status vocabulary; labels for buttons.
	const filters = panelState.filters ??= { severity: '', category: '', animationType: '', domChangeType: '', wcagImpact: '', browser: '', pageUrl: '', testStatus: '', status: '', search: '' };

	const visible = filterEdgeDynamicFindings(rows, filters);
	const facetChoices = edgeDynamicFacetChoices(rows);

	// Filter bar — only facets with real values render selects.
	const filterBar = create('div', 'qe-filter-bar');
	const addSelect = (key, label, choices, toLabel = value => String(value)) => {
		if (!choices.length) return;
		const select = create('label', 'qe-filter');
		select.append(`${label}: `);
		const box = create('select', 'qe-filter-select');
		const all = create('option', '', `all`);
		all.value = '';
		box.append(all);
		for (const value of choices) {
			const option = create('option', '', toLabel(value));
			option.value = value;
			box.append(option);
		}
		box.value = filters[key] ?? '';
		box.addEventListener('change', () => {
			filters[key] = box.value;
			rerender();
		});
		select.append(box);
		filterBar.append(select);
	};
	addSelect('severity', 'Severity', facetChoices.severity);
	addSelect('category', 'Category', facetChoices.category);
	addSelect('animationType', 'Animation type', facetChoices.animationType);
	addSelect('domChangeType', 'DOM change', facetChoices.domChangeType);
	addSelect('wcagImpact', 'WCAG impact', facetChoices.wcagImpact);
	addSelect('browser', 'Browser', facetChoices.browser);
	addSelect('testStatus', 'Test status', facetChoices.testStatus);
	addSelect('status', 'Review status', facetChoices.status, value => EDGE_DYN_ISSUE_STATUS_LABELS[value] ?? value);
	// Page URL facet is free-text (too many distinct values for a select).
	{
		const search = create('label', 'qe-filter');
		search.append('Page URL: ');
		const input = create('input', 'qe-filter-input');
		input.type = 'search';
		input.placeholder = 'Filter by page URL';
		input.value = filters.pageUrl ?? '';
		input.addEventListener('input', () => {
			filters.pageUrl = input.value;
			rerender();
		});
		search.append(input);
		filterBar.append(search);
	}
	{
		const search = create('label', 'qe-filter');
		search.append('Search: ');
		const input = create('input', 'qe-filter-input');
		input.type = 'search';
		input.placeholder = 'Search findings';
		input.value = filters.search ?? '';
		input.addEventListener('input', () => {
			filters.search = input.value;
			rerender();
		});
		search.append(input);
		filterBar.append(search);
	}
	// Execution-date facet: datalist of real dates + a date input.
	{
		const dates = [...new Set((rows ?? []).map(r => r.detectedAt ? new Date(r.detectedAt).toISOString().slice(0, 10) : null).filter(Boolean))].sort().reverse();
		if (dates.length) {
			const label = create('label', 'qe-filter');
			label.append('Date: ');
			const input = create('input', 'qe-filter-input');
			input.type = 'date';
			input.value = filters.date ?? '';
			input.min = dates.at(-1);
			input.max = dates[0];
			input.addEventListener('change', () => {
				filters.date = input.value;
				rerender();
			});
			label.append(input);
			filterBar.append(label);
		}
	}

	const header = create('p', 'qe-count-line');
	header.append(`${visible.length} shown of ${rows.length} finding${rows.length === 1 ? '' : 's'}`);
	card.append(header, filterBar);

	if (!visible.length) {
		const empty = create('p', 'qe-empty');
		empty.append('No findings match the current filters.');
		card.append(empty);
		root.append(card);
		return;
	}

	for (const finding of visible) {
		const row = create('article', 'qe-finding qe-edge-dynamic-finding');
		row.dataset.findingId = finding.id;

		const head = create('div', 'qe-finding-head');
		const badge = create('span', `qe-badge sev-${finding.severity}`, finding.severity);
		head.append(badge, create('strong', '', ` ${finding.title}`));
		if (finding.subcategoryId) head.append(create('span', 'qx-gate qx-gate-neutral', ` ${finding.subcategoryId}`));
		row.append(head);

		const meta = create('dl', 'qe-meta');
		const addMeta = (label, value) => {
			if (value == null || value === '') return;
			const dt = create('dt', '', label);
			const dd = create('dd', '', String(value));
			meta.append(dt, dd);
		};
		addMeta('Category', finding.category);
		addMeta('Status', EDGE_DYN_ISSUE_STATUS_LABELS[finding.status] ?? finding.status);
		if (finding.runContext?.browserName) addMeta('Browser', finding.runContext.browserName);
		addMeta('Page', finding.pageUrl ?? finding.routePath);
		addMeta('Test status', finding.testStatus);
		if (finding.animationType) addMeta('Animation type', finding.animationType);
		if (finding.animationState) addMeta('Animation state', finding.animationState);
		if (finding.domChangeType) addMeta('DOM change', finding.domChangeType);
		if (finding.wcagImpact) addMeta('WCAG impact', finding.wcagImpact);
		if (finding.elementFingerprint) addMeta('Element', finding.elementFingerprint);
		addMeta('Occurrences', finding.occurrences);
		if (finding.detectedAt) {
			try { addMeta('Detected', new Date(finding.detectedAt).toISOString().replace('T', ' ').slice(0, 19)); } catch { /* unparseable date stays hidden */ }
		}
		if (finding.revalidatedAt) addMeta('Revalidated', finding.revalidatedAt);
		if (finding.falsePositiveRisk) addMeta('Flag', 'possible false positive (expected-behavior scenario)');
		row.append(meta);

		if (finding.reason) row.append(create('p', '', finding.reason));
		if (finding.remediation) {
			const fix = create('p', 'qe-remediation');
			fix.append(create('strong', '', 'Remediation: '), finding.remediation);
			row.append(fix);
		}

		// Prev/current DOM state comparison (P4 spec: "View DOM changes").
		if (hasStateComparison(finding)) {
			const stateBlock = create('details', 'qe-details');
			stateBlock.append(create('summary', '', 'View DOM changes (previous → current)'));
			const table = create('dl', 'qe-state-comparison');
			const keys = [...new Set([...Object.keys(finding.prevState ?? {}), ...Object.keys(finding.currState ?? {})])];
			for (const key of keys) {
				const label = create('dt', '', key);
				const value = create('dd', '', `${formatStateValue(finding.prevState?.[key])} → ${formatStateValue(finding.currState?.[key])}`);
				table.append(label, value);
			}
			if (finding.domEvidence?.tagName || finding.domEvidence?.selector) {
				const label = create('dt', '', 'element');
				const value = create('dd', '', [finding.domEvidence.tagName, finding.domEvidence.selector, finding.domEvidence.role ? `role=${finding.domEvidence.role}` : null].filter(Boolean).join(' '));
				table.append(label, value);
			}
			stateBlock.append(table);
			row.append(stateBlock);
		}

		// Evidence: real screenshots only (artifact ids from the store).
		const artifactBase = `/api/sessions/${encodeURIComponent(session?.id ?? '')}/artifacts`;
		const shots = (finding.screenshotArtifactIds ?? []).slice(0, 4);
		if (shots.length) {
			const evidence = create('div', 'qe-finding-actions');
			for (const artifactId of shots) {
				const link = create('a', 'qe-link', 'Screenshot');
				link.href = `${artifactBase}/${encodeURIComponent(artifactId)}`;
				link.target = '_blank';
				link.rel = 'noopener';
				evidence.append(link);
			}
			row.append(evidence);
		} else {
			row.append(create('small', 'qe-muted', 'No screenshot captured for this finding.'));
		}

		// Status lifecycle buttons (Fixed / Open / Ignored / Requires
		// Revalidation) + rerun action — only when the hooks exist (P5).
		const actions = create('div', 'qe-finding-actions');
		if (typeof setStatus === 'function') {
			for (const status of EDGE_DYN_ISSUE_STATUSES) {
				if (status === finding.status) continue;
				const button = create('button', 'qe-action', `Mark ${EDGE_DYN_ISSUE_STATUS_LABELS[status]}`);
				button.addEventListener('click', async event => {
					button.disabled = true;
					try {
						await setStatus(finding.id, status);
					} catch {
						event.target.textContent = 'Save failed';
					} finally {
						button.disabled = false;
					}
				});
				actions.append(button);
			}
		}
		if (typeof onRerun === 'function') {
			const rerunButton = create('button', 'qe-action', 'Rerun this test');
			rerunButton.addEventListener('click', async event => {
				rerunButton.disabled = true;
				try {
					await onRerun(finding);
				} catch {
					event.target.textContent = 'Rerun failed';
				} finally {
					rerunButton.disabled = false;
				}
			});
			actions.append(rerunButton);
		}
		if (actions.children.length) row.append(actions);

		card.append(row);
	}

	root.append(card);
}

function formatStateValue(value) {
	if (value === undefined) return '—';
	if (value === null) return 'absent';
	if (typeof value === 'object') return JSON.stringify(value).slice(0, 80);
	return String(value).slice(0, 80);
}
