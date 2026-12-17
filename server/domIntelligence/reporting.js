/**
 * DOM Intelligence — Phase 12 reporting (#22038): one section for the
 * existing QASE reports, built ONLY from recorded session state. Nothing is
 * inferred or fabricated: if no phase module ran, the section is absent and
 * the report is byte-identical to today's.
 *
 * Renders from session.domIntelligence (stashed by the orchestrator wiring
 * in qa/sqa/founder engines) — per-module status, findings by severity,
 * evidence references, honest capability matrix, and the performance
 * summary from the orchestration core.
 */
const MODULE_LABEL = {
	inspection: 'DOM Inspection',
	snapshot: 'DOM Snapshots & Change Detection',
	layout: 'CSS & Layout Analysis',
	accessibility: 'Accessibility Analysis',
	functional: 'Functional & Interaction Testing',
	interaction: 'Unified DOM Interaction Testing',
	dynamic: 'Dynamic DOM & Animation Testing',
	runtime: 'Network & Runtime Diagnostics',
	'scenario-generation': 'AI Test Case Generation',
	'bug-detection': 'Bug Detection & Evidence',
};

const STATUS_ICON = {
	completed: '✓',
	'partially completed': '◐',
	failed: '✗',
	skipped: '—',
	cancelled: '⨯',
};

const STATUS_LABEL = {
	completed: 'Completed',
	'partially completed': 'Partially completed',
	failed: 'Failed',
	skipped: 'Not run',
	cancelled: 'Cancelled',
	pending: 'Not run',
	running: 'Running',
	initializing: 'Starting',
	waiting: 'Waiting',
};
/** The full report block (JSON shape for session.report / report payloads). */
export function domIntelligenceReportBlock(session) {
	const dom = session?.domIntelligence;
	if (!dom || !Array.isArray(dom.modules) || dom.modules.length === 0) return null;
	const modules = dom.modules.map(item => ({
		id: item.id,
		label: MODULE_LABEL[item.id] ?? item.id,
		status: item.status ?? 'pending',
		statusLabel: STATUS_LABEL[item.status] ?? String(item.status),
		checks: item.checks ?? null,
		findings: item.findings ?? 0,
		reason: item.reason ?? null,
		// #25136 Phase 3: raw interaction cycles ride along on the module for
		// the per-engine appendix (rendered only, never aggregated here).
		__interactionRaw: item.id === 'interaction' ? interactionCycles(session) : undefined,
	}));
	const counts = {};
	for (const module of modules) counts[module.status] = (counts[module.status] ?? 0) + 1;
	return {
		version: dom.version ?? '1.0.0',
		enabled: true,
		overallStatus: dom.status ?? 'partially completed',
		modules,
		statusCounts: counts,
		findings: dom.findings ?? { total: 0 },
		evidence: dom.evidence ?? [],
		performance: dom.performance ?? null,
		capabilities: dom.capabilities ?? capabilityMatrix(session),
	};
}

function capabilityMatrix(session) {
	// Honest capability matrix — from recorded facts only.
	const facts = session?.runtimeFacts ?? {};
	const engine = facts.engine ?? facts.launchedEngine ?? null;
	const chromium = /chrom/i.test(String(engine ?? ''));
	// Phase 09 Stage 2 (#23931): dynamic-module rows read the REAL stashed
	// cycle reports (session.domIntelPhaseReports.dynamic). No cycles → the
	// module did not run (skipped honestly), never a fabricated supported:true.
	const dynamicCycles = Array.isArray(session?.domIntelPhaseReports?.dynamic)
		? session.domIntelPhaseReports.dynamic.filter(Boolean)
		: [];
	const dynamicRan = dynamicCycles.length > 0;
	const dynamicFailed = dynamicCycles.some(r => r.status === 'failed');
	const layoutApi = dynamicCycles.some(r => r.summary?.layoutShiftCapability === 'layout-instability-api');
	const animationRan = dynamicCycles.some(r => (r.summary?.animationEvents ?? 0) > 0);
	const webkit = /webkit/i.test(String(engine ?? ''));
	return [
		{ capability: 'CDP DOM inspection, snapshots, CSS, animation domains', supported: chromium, note: chromium ? 'CDP-enabled engine detected' : 'Non-Chromium engine: CDP-dependent phases were skipped honestly' },
		{ capability: 'axe-core accessibility analysis', supported: true, note: 'Runs in-page, engine-independent' },
		{ capability: 'Layout analysis (CSS/overlap/overflow)', supported: true, note: 'Runs in-page, engine-independent' },
		{ capability: 'Functional interaction testing', supported: true, note: 'Playwright-driven' },
		{ capability: 'Dynamic DOM monitoring (MutationObserver, shadow DOM, iframes)', supported: dynamicRan && !dynamicFailed, note: dynamicRan ? `${dynamicCycles.length} dynamic cycle(s) ran` : 'Dynamic module did not run (opt-in; no cycles recorded)' },
		{ capability: 'CSS animation & transition monitoring (WAAPI + lifecycle events)', supported: animationRan, note: animationRan ? 'Animation records captured in-run' : (dynamicRan ? 'No animation records captured in this run' : 'Dynamic module did not run') },
		{ capability: 'Layout Instability API (official layout-shift entries)', supported: layoutApi, note: layoutApi ? 'Layout Instability API supported and used' : (dynamicRan ? (webkit ? 'Not exposed by this WebKit build — geometry approximation used honestly' : 'Capability not recorded in this run') : 'Dynamic module did not run') },
		{ capability: 'Navigation animation, skeleton, lazy-loading & infinite-scroll validation', supported: dynamicRan && !dynamicFailed, note: dynamicRan ? 'Phase 09 service validation ran in-cycle' : 'Dynamic module did not run (opt-in)' },
		{ capability: 'Video recording of DOM runs', supported: false, note: 'Not supported in this release' },
	];
}

/**
 * #25136 Phase 3: the stashed raw interaction cycle reports — the ONLY source
 * for per-engine detail lines. Absent stash → [] → no appendix lines.
 */
function interactionCycles(session) {
	const raw = session?.domIntelPhaseReports?.interaction;
	return Array.isArray(raw) ? raw.filter(Boolean) : [];
}

/**
 * #25136 Phase 3: per-engine honest line for the interaction module. Reads
 * ONLY the stashed raw cycle reports (session.domIntelPhaseReports.interaction)
 * — crossEngine rows, safariWebDriver unavailability, per-engine step counts.
 * Nothing is inferred: no stash → no line.
 */
function interactionEngineLine(module) {
	const raw = module.__interactionRaw;
	const out = [];
	if (Array.isArray(raw)) {
		for (const report of raw) {
			if (!report || typeof report !== 'object') continue;
			if (Array.isArray(report.crossEngine) && report.crossEngine.length) {
				const rows = report.crossEngine.map(row => `${row.engine}: ${row.status}`).join(', ');
				out.push(`  - Cross-engine fan-out — ${rows} (unavailable engines recorded honestly, never simulated)`);
			}
			if (report.safariWebDriver) {
				const sw = report.safariWebDriver;
				out.push(`  - Safari WebDriver: ${sw.available === true ? 'available' : (sw.status ?? 'unavailable')}${sw.reason ? ` — ${String(sw.reason).slice(0, 160)}` : ''}`);
			}
			if (report.engine && report.summary?.stepsExecuted != null) {
				out.push(`  - Engine ${report.engine}: ${report.summary.stepsExecuted} step(s)${report.summary.refused ? `, ${report.summary.refused} refused` : ''}`);
			}
		}
	}
	return out.length ? out.join('\n') : null;
}

/** Markdown section for report.md (qa) and the SQA/Founder exports. */
export function domIntelligenceMarkdown(session) {
	const block = domIntelligenceReportBlock(session);
	if (!block) return '';
	const lines = ['', '## DOM Intelligence Engine', ''];
	lines.push(`Status: **${STATUS_LABEL[block.overallStatus] ?? block.overallStatus}** — ${block.modules.length} module(s): ${Object.entries(block.statusCounts).map(([status, count]) => `${count} ${STATUS_LABEL[status] ?? status.toLowerCase()}`).join(', ')}.`, '');
	for (const module of modules2Lines(block)) lines.push(...module);
	if (block.findings?.total) {
		lines.push(`**Findings:** ${block.findings.total} total${block.findings.occurrences != null ? ` (${block.findings.occurrences} occurrences)` : ''}${block.findings.duplicatesMerged ? `, ${block.findings.duplicatesMerged} duplicate(s) merged` : ''}`, '');
	}
	if (Array.isArray(block.evidence) && block.evidence.length) {
		lines.push('**Evidence:**', ...block.evidence.slice(0, 40).map(item => `- ${item}`), '');
	}
	const caps = block.capabilities;
	if (Array.isArray(caps) && caps.length) {
		lines.push('**Capability matrix**', '', ...caps.map(item => `- ${item.supported ? '✓' : '✗'} ${item.capability} — ${item.note}`), '');
	}
	if (block.performance?.totalModuleMs != null) {
		const perModule = (block.performance.perModule ?? [])
			.map(item => `${item.moduleId}: ${item.durationMs}ms${item.outcome === 'failed' ? ' (failed)' : ''}`)
			.join(', ');
		lines.push(`**Performance:** total module time ${block.performance.totalModuleMs}ms${perModule ? ` (${perModule})` : ''}.`, '');
		if (Array.isArray(block.performance.bottlenecks) && block.performance.bottlenecks.length) {
			lines.push(...block.performance.bottlenecks.map(item => `- ⚠ ${item}`), '');
		}
	}
	return lines.join('\n');
}

function modules2Lines(block) {
	return block.modules.map(module => {
		const icon = STATUS_ICON[module.status] ?? '—';
		const checks = module.checks ? ` — ${module.checks.passed ?? 0}/${module.checks.total ?? 0} checks passed${module.checks.failed ? `, ${module.checks.failed} failed` : ''}` : '';
		const findings = module.findings ? `, ${module.findings} finding(s)` : '';
		const reason = module.reason ? ` — ${module.reason}` : '';
		const lines = [`- ${icon} **${module.label}:** ${module.statusLabel}${checks}${findings}${reason}`];
		// Phase 10: runtime vocabulary breakdown (additive; only when present).
		if (module.id === 'runtime' && module.checks?.confidenceCounts) {
			const c = module.checks.confidenceCounts;
			const cc = `high ${c.high ?? 0}, medium ${c.medium ?? 0}, low ${c.low ?? 0}, uncorrelated ${c.uncorrelated ?? 0}`;
			lines.push(`  - Correlation confidence: ${cc}`);
			const lc = module.checks.requestLifecycleCounts ?? {};
			const lcText = Object.entries(lc).map(([state, count]) => `${state} ${count}`).join(', ');
			if (lcText) lines.push(`  - Request lifecycle: ${lcText}`);
			if (module.checks.repeats) lines.push(`  - Repeated failed/slow targets: ${module.checks.repeats} (verification only, never auto-bugs)`);
			if (module.checks.monitoringSessionId) lines.push(`  - Monitoring session: ${module.checks.monitoringSessionId} (${module.checks.monitoringStatus ?? 'not recorded'})`);
			if (module.checks.reproSteps) lines.push(`  - Reproduction steps captured for ${module.checks.reproSteps} finding(s)`);
		}
		// #25136 Phase 3: unified interaction step taxonomy + per-engine
		// breakdown (additive; only when the counts are present).
		if (module.id === 'interaction' && module.checks) {
			const c = module.checks;
			const parts = [];
			if (c.total != null) parts.push(`${c.total} step(s) executed`);
			if (c.passed != null) parts.push(`${c.passed} passed`);
			if (c.failed) parts.push(`${c.failed} failed`);
			if (c.skipped) parts.push(`${c.skipped} refused/skipped`);
			if (c.unavailable) parts.push(`${c.unavailable} unavailable`);
			if (parts.length) lines.push(`  - Steps: ${parts.join(', ')}`);
			const restrictionLine = interactionEngineLine(module);
			if (restrictionLine) lines.push(restrictionLine);
		}
		return lines;
	});
}

/**
 * #25136 Phase 3: interaction per-engine appendix for the PDF HTML —
 * rendered ONLY from the stashed raw cycles. No stash → empty string
 * (byte-identical section for runs without the module).
 */
function interactionHtmlAppendix(block, esc) {
	const module = block.modules.find(m => m.id === 'interaction');
	if (!module) return '';
	const items = [];
	const raw = Array.isArray(module.__interactionRaw) ? module.__interactionRaw : [];
	for (const report of raw) {
		if (!report || typeof report !== 'object') continue;
		if (report.engine && report.summary?.stepsExecuted != null) {
			items.push(`<li>Engine <strong>${esc(report.engine)}</strong>: ${esc(report.summary.stepsExecuted)} step(s) executed${report.summary.refused ? `, ${esc(report.summary.refused)} refused` : ''}</li>`);
		}
		if (Array.isArray(report.crossEngine) && report.crossEngine.length) {
			for (const row of report.crossEngine) {
				items.push(`<li>Fan-out <strong>${esc(row.engine)}</strong>: ${esc(row.status)}${row.reason ? ` — <span class="muted">${esc(String(row.reason).slice(0, 160))}</span>` : ''}</li>`);
			}
		}
		if (report.safariWebDriver) {
			const sw = report.safariWebDriver;
			items.push(`<li>Safari WebDriver: ${esc(sw.available === true ? 'available' : (sw.status ?? 'unavailable'))}${sw.reason ? ` — <span class="muted">${esc(String(sw.reason).slice(0, 160))}</span>` : ''}</li>`);
		}
	}
	if (!items.length) return '';
	return `<p><strong>Unified DOM Interaction Testing — per-engine detail</strong></p><ul>${items.join('')}</ul>`;
}

/** HTML section for report.pdf (buildReportHtml) — same content, escaped. */
export function domIntelligenceHtml(session) {
	const block = domIntelligenceReportBlock(session);
	if (!block) return '';
	const esc = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
	const rows = block.modules.map(module => {
		const tone = module.status === 'completed' ? 'positive' : ['failed'].includes(module.status) ? 'negative' : module.status === 'skipped' ? 'neutral' : 'warning';
		const checks = module.checks ? `${module.checks.passed ?? 0}/${module.checks.total ?? 0} checks` : '—';
		return `<tr><td><strong>${esc(module.label)}</strong></td><td><span class="status-pill status-${tone}">${esc(module.statusLabel.toUpperCase())}</span></td><td>${esc(checks)}</td><td>${esc(module.findings ?? 0)}</td><td class="muted">${esc(module.reason ?? '')}</td></tr>`;
	}).join('');
	const caps = (block.capabilities ?? []).map(item => `<li><strong>${item.supported ? '✓' : '✗'}</strong> ${esc(item.capability)} — <span class="muted">${esc(item.note)}</span></li>`).join('');
	return `<section><h2>DOM Intelligence Engine</h2>
<p>Status: <strong>${esc(STATUS_LABEL[block.overallStatus] ?? block.overallStatus)}</strong> — ${block.modules.length} module(s).</p>
<table class="result-table"><thead><tr><th>Module</th><th>Status</th><th>Checks</th><th>Findings</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table>
${interactionHtmlAppendix(block, esc)}
${block.findings?.total ? `<p><strong>Findings:</strong> ${esc(block.findings.total)} total${block.findings.duplicatesMerged ? `, ${esc(block.findings.duplicatesMerged)} duplicate(s) merged` : ''}.</p>` : ''}
${Array.isArray(block.evidence) && block.evidence.length ? `<p><strong>Evidence:</strong></p><ul>${block.evidence.slice(0, 40).map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
${caps ? `<p><strong>Capability matrix</strong></p><ul>${caps}</ul>` : ''}
${block.performance?.totalModuleMs != null ? `<p class="muted">Total module time ${esc(block.performance.totalModuleMs)}ms.</p>` : ''}
</section>`;
}
