/**
 * Triage: merge duplicates, verify candidates with JEV (or the reasoner when
 * JEV is unavailable), grade severity, and decide what becomes a finding.
 *
 * Decision rule (documented in docs/QA-ENGINE.md), threshold T (default 0.70,
 * QASE_QA_JEV_THRESHOLD) and band B (default 0.50, QASE_QA_JEV_BAND):
 *   JEV probability ≥ T            → finding
 *   B ≤ JEV probability < T        → the brain (reasoner) gives a second opinion;
 *                                    finding only if the brain's probability ≥ T
 *   JEV probability < B            → dismissed
 *   JEV unavailable                → the brain verifies, same threshold
 *   no verifier at all             → detector confidence (or 0.85·own confidence for
 *                                    model-reported issues) must reach T
 * The score recorded on each item is the probability that decided it.
 * Nothing in triage can fail the run: if both models are down, the deterministic
 * confidences are used and the report says verification was unavailable.
 */
import { UNTRUSTED_CONTENT_RULE } from '../untrustedContent.js';
import { mergeCandidates, SEVERITIES, severityRank } from './findings.js';

const SEVERITY_SCALE = ['info', 'low', 'medium', 'high', 'critical'];
const BATCH = 15;

/** What the verifier must know about how QASE tests, so harness side-effects are not reported. */
export const HARNESS_NOTE = 'How QASE tests: it uses a real browser but blocks every write request (POST/PUT/PATCH/DELETE, form submissions) and every navigation to another website (including "Sign in with Google/GitHub" and other SSO hand-offs), unless the owner allowed it. Errors, spinners, "Failed to fetch"/network-error messages or stuck loading states that appear right after submitting a form or clicking a sign-in-with button are caused by this block, not by the site. Fake test values typed into forms are QASE\'s own input.';

const SEVERITY_RUBRIC = [
	'info: no user impact (best-practice note, e.g. missing security.txt)',
	'low: cosmetic or minor (small touch targets, minor contrast shortfall, missing Referrer-Policy, a console warning with no visible effect)',
	'medium: a real but survivable problem (unlabelled form fields, low contrast on body text, disabled pinch-zoom, missing CSP/HSTS/clickjacking protection, a console error, a confusing validation message)',
	'high: breaks an important flow or blocks a group of users (control that cannot be clicked, content unreadable or hidden, a broken page or API, keyboard trap, reflected XSS without exploit proof)',
	'critical: the core flow is blocked for everyone, data is exposed (secrets, personal data) or a vulnerability is exploitable'
];

function summary(item) {
	return [
		`Title: ${item.title}`,
		`Category: ${item.category}; proposed severity: ${item.severity}; source: ${item.source === 'detector' ? `automated check ${item.detector}` : item.source === 'visual' ? 'visual review of a screenshot' : item.source === 'workflow' ? 'the owner\'s own workflow, checked on a screenshot after a reload' : 'exploratory test by an AI tester'}`,
		`Page: ${item.url}${item.viewports?.length ? `; viewports: ${item.viewports.join(', ')}` : ''}${item.selector ? `; element: ${item.selector}` : ''}`,
		`Observed: ${item.actual}`,
		`Expected: ${item.expected}`,
		item.evidence ? `Evidence: ${item.evidence.slice(0, 600)}` : '',
		item.steps?.length ? `Steps: ${item.steps.join(' → ')}` : '',
		item.urls?.length > 1 ? `Seen on ${item.urls.length} pages` : '',
		item.occurrences > 1 ? `Observed ${item.occurrences} times` : '',
		item.variants?.length ? `Also reported as: ${item.variants.join(' | ')}` : '',
		item.data?.harness ? `Harness note: ${item.data.harness}` : ''
	].filter(Boolean).join('\n').slice(0, 3500);
}

async function verifyWithJev(models, batch, context, signal) {
	const questions = {};
	batch.forEach((item, index) => {
		// Truth and impact are separate questions: a real but minor problem (a missing security
		// header, a small contrast shortfall) is a true defect with low severity, not a false one.
		questions[`g${index}`] = { type: 'noul', instructions: `Is this a TRUE defect: correctly observed, present for real users of the website, and something the site owner should fix? Give the probability that it is true. Judge truth, not severity: impact is rated in a separate question, so a real but minor problem (a missing security header, a small contrast shortfall, a cosmetic misalignment) gets a HIGH probability. Answer LOW only for: false positives of automated tooling, intentional design (e.g. an icon button placed inside a field), screenshots taken mid-animation or mid-scroll, and side-effects of the test harness.\n${HARNESS_NOTE}\n\n${summary(item)}` };
		questions[`s${index}`] = { type: 'score', instructions: `Rate the user impact of this defect using the criteria. Be conservative: most automated accessibility and header findings are medium or low.\n\n${summary(item)}`, criteria: SEVERITY_RUBRIC };
	});
	const answers = await models.decide({ task: 'QA defect triage', target: context.target, pages: context.pages, viewports: context.viewports, harness: HARNESS_NOTE, blockedDuringRun: context.blocked }, questions, { signal });
	if (!answers) return undefined;
	return batch.map((_, index) => ({
		probability: answers[`g${index}`]?.noul,
		severity: Number.isFinite(answers[`s${index}`]?.score) ? SEVERITY_SCALE[Math.max(0, Math.min(4, Math.round(answers[`s${index}`].score)))] : undefined
	}));
}

async function verifyWithReasoner(models, batch, context, signal, purpose = 'triage') {
	const result = await models.json([
		{ role: 'system', content: `You triage automated QA results for a website. For each candidate decide how likely it is a TRUE defect (0–1): correctly observed, present for real users, something the owner should fix. Judge truth, not severity: a real but minor problem gets a high probability and a low severity. Give a low probability only to false positives of tooling, intentional design, mid-animation or mid-scroll screenshots and harness side-effects. Give a low probability, too, to anything that is not a defect a user or the owner would agree is wrong: a guess ("likely", "could", "might"), a best-practice preference with no effect on users, a date judged against your training data instead of today's date, or a check that misread the page. Each finding you keep must say what is wrong, where, and what the user would see or suffer. Then grade its severity. ${HARNESS_NOTE}\nSeverity scale:\n${SEVERITY_RUBRIC.join('\n')}\nAnswer JSON only: {"results":[{"index":0,"probability":0.0,"severity":"medium","reason":"one sentence"}]}\n${UNTRUSTED_CONTENT_RULE}` },
		{ role: 'user', content: `Site: ${context.target}\n\n${batch.map((item, index) => `### Candidate ${index}\n${summary(item)}`).join('\n\n')}` }
	], { maxTokens: 3000, signal, purpose });
	if (!Array.isArray(result?.results)) return undefined;
	return batch.map((_, index) => {
		const entry = result.results.find(item => Number(item?.index) === index);
		const probability = Number(entry?.probability);
		return { probability: Number.isFinite(probability) ? Math.max(0, Math.min(1, probability)) : undefined, severity: SEVERITIES.includes(entry?.severity) ? entry.severity : undefined, reason: entry?.reason };
	});
}

// What a text-only verdict cannot judge well: claims about what the page looks like or does on screen.
const SEEN_CATEGORIES = new Set(['layout', 'visual', 'animation', 'functional', 'navigation']);

/**
 * Second look with the screenshot: a JEV verdict is made from text, so a visual
 * claim it dismissed (overlapping text, a dialog that never opened) is shown to
 * the brain with its evidence screenshot, and the brain's judgement decides.
 */
async function visualSecondLook(models, items, context, signal) {
	const results = [];
	for (let start = 0; start < items.length; start += 4) {
		const batch = items.slice(start, start + 4);
		const content = [{ type: 'text', text: `Site: ${context.target}\nA text-only check doubted these results. Each comes with the screenshot taken when it was observed. Look at the screenshot and decide how likely each is a TRUE defect a real user would see (0–1). Intentional design (decorative overlap, a deliberate effect) is not a defect; a measured problem the screenshot confirms is. Answer JSON only: {"results":[{"index":0,"probability":0.0,"severity":"medium","reason":"one sentence"}]}` }];
		batch.forEach((item, index) => {
			content.push({ type: 'text', text: `### Candidate ${index}\n${summary(item)}` });
			content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${item.image.toString('base64')}` } });
		});
		const result = await models.json([
			{ role: 'system', content: `You verify automated QA results for a website using screenshots. ${HARNESS_NOTE}\nSeverity scale:\n${SEVERITY_RUBRIC.join('\n')}\n${UNTRUSTED_CONTENT_RULE}` },
			{ role: 'user', content }
		], { maxTokens: 1500, signal, purpose: 'escalation' });
		if (!Array.isArray(result?.results)) break;
		batch.forEach((item, index) => {
			const entry = result.results.find(candidate => Number(candidate?.index) === index);
			const probability = Number(entry?.probability);
			if (Number.isFinite(probability)) results.push({ item, probability: Math.max(0, Math.min(1, probability)), severity: SEVERITIES.includes(entry?.severity) ? entry.severity : undefined, reason: entry?.reason });
		});
	}
	return results;
}

export async function triage({ candidates, models, context, signal, deadline = Infinity, log = () => {}, onDecision = () => {}, threshold = 0.7, escalationBand = [0.5, threshold] }) {
	// Partition before title-based merging. An unverified observation from a
	// different page must never inherit another page's browser proof.
	const measured = [], review = [];
	for (const item of candidates) {
		const proof = item.data?.landmark;
		const verified = item.source === 'detector' && item.detector === 'keyboard.no_main'
			&& item.url && item.url === item.data?.key && item.evidence && proof?.stableDocument === true
			&& proof.before === 0 && proof.after === 0 && proof.tabs > 0 && proof.status >= 200 && proof.status < 300;
		// Only treat contrast as deterministic when the computed opaque
		// colours and both independent pixel samples agree.
		const samples = item.data?.contrastProof;
		const contrast = item.source === 'detector' && item.detector === 'page.low_contrast'
			&& item.artifactId && item.evidence && Array.isArray(samples) && samples.length > 0
			&& samples.every(({ readings, ratio, required, opaque }) => opaque && [3, 4.5].includes(required)
				&& Number.isFinite(ratio) && ratio >= 1 && ratio < required && readings?.length === 2
				&& readings.every(r => Number.isFinite(r) && r < required && Math.abs(r - ratio) < 0.001));
		(verified || contrast ? measured : review).push(item);
	}
	const browserVerified = mergeCandidates(measured);
	for (const item of browserVerified) item.verification = { by: 'browser', probability: 1, reason: item.detector === 'page.low_contrast'
		? 'Computed colours and two rendered measurements agreed below the required contrast.'
		: 'The main role was absent on both browser inspections of each affected page.' };
	const merged = [...browserVerified, ...mergeCandidates(review)].sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || b.confidence - a.confidence);
	const stats = { candidates: candidates.length, merged: merged.length, verifiedBy: new Set(), unverified: 0, modelFallback: 0 };
	if (browserVerified.length) stats.verifiedBy.add('browser');
	// High-confidence deterministic checks with exact evidence do not need a model's opinion,
	// but they still get one when there is budget, so severity can be graded.
	// An explicit owner-supplied path and a recorded final document are directly comparable.
	const queue = merged.filter(item => !browserVerified.includes(item) && item.detector !== 'navigation.wrong_destination').slice(0, 120);
	for (let start = 0; start < queue.length; start += BATCH) {
		const batch = queue.slice(start, start + BATCH);
		if (Date.now() >= deadline) break;
		let verdicts;
		let by;
		if (models.jevAvailable()) {
			verdicts = await verifyWithJev(models, batch, context, signal);
			if (verdicts) by = 'jev';
		}
		if (!verdicts && models.reasonerAvailable()) {
			verdicts = await verifyWithReasoner(models, batch, context, signal);
			if (verdicts) by = 'reasoner';
		}
		if (by) stats.verifiedBy.add(by);
		if (!verdicts) {
			stats.modelFallback += batch.length;
			log('No verifier available for a triage batch; using deterministic confidence.');
			continue;
		}
		batch.forEach((item, index) => {
			const verdict = verdicts[index];
			if (verdict?.probability !== undefined) item.verification = { probability: verdict.probability, severity: verdict.severity, by, reason: verdict.reason };
		});
	}
	// Escalation: JEV verdicts in the uncertain band get a second opinion from the reasoner,
	// which decides. Logged so the report can show which model settled each case.
	const uncertain = queue.filter(item => item.verification?.by === 'jev' && item.verification.probability >= escalationBand[0] && item.verification.probability < threshold).slice(0, 60);
	stats.escalated = 0;
	if (uncertain.length && models.reasonerAvailable() && Date.now() < deadline) {
		for (let start = 0; start < uncertain.length; start += BATCH) {
			const batch = uncertain.slice(start, start + BATCH);
			const verdicts = await verifyWithReasoner(models, batch, context, signal, 'escalation');
			onDecision({ task: 'escalation', model: verdicts ? 'reasoner' : 'none', reason: `${batch.length} JEV verdict(s) from ${escalationBand[0]} up to the ${threshold} threshold`, outcome: verdicts ? 'reasoner decided' : 'reasoner unavailable; JEV verdict kept' });
			if (!verdicts) break;
			stats.verifiedBy.add('reasoner');
			batch.forEach((item, index) => {
				const verdict = verdicts[index];
				if (verdict?.probability === undefined) return;
				item.verification = { probability: verdict.probability, severity: verdict.severity ?? item.verification.severity, by: 'reasoner', reason: verdict.reason, escalatedFrom: { by: 'jev', probability: item.verification.probability } };
				stats.escalated++;
			});
		}
	} else if (uncertain.length) {
		onDecision({ task: 'escalation', model: 'none', reason: `${uncertain.length} uncertain JEV verdict(s); reasoner unavailable`, outcome: 'JEV verdict kept', fallback: true });
	}
	// Visual claims a text-only verdict dismissed get a second look with their screenshot.
	stats.secondLook = 0;
	if (context.evidenceImage && models.visionAvailable?.() && Date.now() < deadline) {
		const doubted = queue.filter(item => item.verification && (item.verification.by === 'jev' || item.verification.escalatedFrom) && !item.verification.screenshot && item.verification.probability < threshold && SEEN_CATEGORIES.has(item.category) && severityRank(item.severity) <= severityRank('medium'))
			.map(item => ({ item, image: item.artifactId ? context.evidenceImage(item.artifactId) : undefined }))
			.filter(entry => entry.image).slice(0, 16);
		if (doubted.length) {
			const looked = await visualSecondLook(models, doubted.map(entry => Object.assign(entry.item, { image: entry.image })), context, signal).catch(() => []);
			for (const entry of doubted) delete entry.item.image;
			onDecision({ task: 'escalation', model: looked.length ? 'reasoner' : 'none', modality: 'image+text', reason: `${doubted.length} visual result(s) doubted by a text-only verdict; checked against their screenshots`, outcome: looked.length ? `brain decided ${looked.length}` : 'brain unavailable; JEV verdict kept' });
			for (const { item, probability, severity, reason } of looked) {
				item.verification = { probability, severity: severity ?? item.verification.severity, by: 'reasoner', reason, escalatedFrom: { by: 'jev', probability: item.verification.probability }, screenshot: true };
				stats.secondLook++;
				stats.verifiedBy.add('reasoner');
			}
		}
	}
	const promoted = [];
	const dismissed = [];
	for (const item of merged) {
		const verification = item.verification;
		let score;
		// The verifier's probability decides; detector confidence only decides when nothing verified it.
		if (verification) score = verification.probability;
		else { stats.unverified++; score = item.source === 'detector' ? item.confidence : 0.85 * item.confidence; }
		item.score = Math.round(score * 100) / 100;
		item.threshold = threshold;
		if (verification?.severity) {
			const proposed = SEVERITY_SCALE.indexOf(item.severity), graded = SEVERITY_SCALE.indexOf(verification.severity);
			// Model-sourced items take the verifier's grade. A detector's severity comes from a
			// measured rule: the verifier may lower it one step, or raise it one step only when it
			// rates the impact at least two steps higher.
			if (item.source !== 'detector') item.severity = verification.severity;
			else if (graded < proposed || graded - proposed >= 2) item.severity = SEVERITY_SCALE[proposed + Math.sign(graded - proposed)];
		}
		(score >= threshold ? promoted : dismissed).push(item);
	}
	stats.threshold = threshold;
	stats.band = escalationBand[0];
	return { findings: promoted, dismissed, stats: { ...stats, verifiedBy: [...stats.verifiedBy] } };
}
