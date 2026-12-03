/**
 * QA benchmark: runs the QA engine against the QA Lab (a site with seeded,
 * known defects) and scores the run, so every release is measured the same
 * way instead of judged by eye.
 *
 * Score:
 * - found:      seeded defects the run reported (matched by detector and place)
 * - missed:     seeded defects it did not report
 * - false:      findings on /clean, the defect-free control page
 * - unlisted:   other findings (not seeded, not on /clean): reviewed by hand
 * - recall = found / seeded; false rate = false / all findings
 * - minutes and tokens, so speed and cost are tracked with quality
 */
import { SEEDED_DEFECTS } from './fixtureSite.js';

function pathOf(url) {
	try { return new URL(url).pathname; } catch { return ''; }
}

/** The page a seeded defect lives on, or undefined for site-wide (headers). */
function seededPath(defect) {
	const where = defect.where.split(' ')[0];
	return where.startsWith('/') ? where : undefined;
}

/** True when a finding reports this seeded defect. */
export function matchesSeeded(finding, defect) {
	if (finding.detector !== defect.detector) return false;
	const path = seededPath(defect);
	if (!path) return true;
	const at = pathOf(finding.url);
	// Static assets and exposed files are reported on the file's own URL.
	return at === path || (path !== '/' && at.startsWith(path)) || (path === '/' && (at === '/' || at === ''));
}

/** Scores one finished run's verified findings against the seeded defects. */
export function scoreBenchmark(findings = [], { seeded = SEEDED_DEFECTS, minutes, tokens } = {}) {
	const found = [];
	const missed = [];
	const used = new Set();
	for (const defect of seeded) {
		const hit = findings.find(finding => matchesSeeded(finding, defect));
		if (hit) { found.push({ id: defect.id, detector: defect.detector, findingId: hit.id }); used.add(hit.id); }
		else missed.push({ id: defect.id, detector: defect.detector, where: defect.where });
	}
	// One seeded defect can show up as several findings (per viewport, per element): all count as found.
	for (const finding of findings) if (seeded.some(defect => matchesSeeded(finding, defect))) used.add(finding.id);
	const falsePositives = findings.filter(finding => pathOf(finding.url) === '/clean').map(finding => ({ id: finding.id, detector: finding.detector, title: finding.title }));
	const unlisted = findings.filter(finding => !used.has(finding.id) && pathOf(finding.url) !== '/clean').map(finding => ({ id: finding.id, detector: finding.detector, title: finding.title, url: finding.url }));
	const total = findings.length;
	return {
		seeded: seeded.length,
		found: found.length,
		missed: missed.length,
		falsePositives: falsePositives.length,
		unlisted: unlisted.length,
		recall: seeded.length ? Math.round((found.length / seeded.length) * 1000) / 10 : 0,
		falseRate: total ? Math.round((falsePositives.length / total) * 1000) / 10 : 0,
		findings: total,
		minutes: Number.isFinite(minutes) ? Math.round(minutes * 10) / 10 : undefined,
		tokens,
		details: { found, missed, falsePositives, unlisted }
	};
}

/** Change against the previous benchmark: positive = better for recall, negative = better for the rest. */
export function compareBenchmarks(current, previous) {
	if (!previous) return undefined;
	const delta = key => Number.isFinite(current[key]) && Number.isFinite(previous[key]) ? Math.round((current[key] - previous[key]) * 10) / 10 : undefined;
	const before = new Set(previous.details?.found?.map(item => item.id) ?? []);
	const now = new Set(current.details?.found?.map(item => item.id) ?? []);
	return {
		recall: delta('recall'), falsePositives: delta('falsePositives'), minutes: delta('minutes'), tokens: delta('tokens'),
		newlyFound: [...now].filter(id => !before.has(id)),
		newlyMissed: [...before].filter(id => !now.has(id))
	};
}

/** A short plain-text report for the console and the release notes. */
export function benchmarkReport(score, change, { label = 'QA benchmark' } = {}) {
	const sign = value => value > 0 ? `+${value}` : String(value);
	const lines = [
		`${label}`,
		`Found ${score.found}/${score.seeded} seeded defects (${score.recall}% recall)`,
		`False findings on the clean page: ${score.falsePositives} (${score.falseRate}% of ${score.findings} findings)`,
		`Unlisted findings to review: ${score.unlisted}`,
		...(score.minutes !== undefined ? [`Run time: ${score.minutes} min`] : []),
		...(score.tokens !== undefined ? [`Tokens: ${score.tokens}`] : [])
	];
	if (score.details.missed.length) lines.push(`Missed: ${score.details.missed.map(item => `${item.id} (${item.detector})`).join(', ')}`);
	if (change) {
		lines.push(`Since last benchmark: recall ${sign(change.recall ?? 0)} pts, false findings ${sign(change.falsePositives ?? 0)}${change.minutes !== undefined ? `, time ${sign(change.minutes)} min` : ''}`);
		if (change.newlyMissed.length) lines.push(`Now missed (regression): ${change.newlyMissed.join(', ')}`);
		if (change.newlyFound.length) lines.push(`Now found: ${change.newlyFound.join(', ')}`);
	}
	return lines.join('\n');
}
