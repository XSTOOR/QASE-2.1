import { planReplay, runReadOnlyJourney } from './journeyReplay.js';
import { primaryProfile, secureEntryRedirect } from './browser.js';
import { allowedTool } from './pageTools.js';

const kind = 'qa-navigation-journey';
const maxRecords = 30;

// Only offer successfully observed navigation from this exact run. The client
// can select evidence IDs, never supply a target, expected heading or profile.
export function journeyOptions(session) {
	const unavailable = reason => ({ reason, links: [] });
	if (session.mode !== 'qa' || session.status !== 'done' || !allowedTool(session, { unit: 'navigation' }))
		return unavailable('Finish a QA run with Navigation selected to record a journey.');
	if (session.hybrid?.allowWrites || session.hybrid?.signedIn || session.hybrid?.auth?.authorized || session.qaAuth?.authorized
		|| session.allowTestWrites || session.secretNames?.length || session.hybrid?.signedInUrl || session.hybrid?.graph?.auth?.signedIn
		|| session.runtimeFacts?.provider === 'environment')
		return unavailable('Choose a public, read-only run using a local desktop browser.');
	const profile = primaryProfile(session);
	if (profile.isMobile || profile.hasTouch) return unavailable('Replay currently supports desktop navigation.');
	const engine = session.runtimeFacts?.launchedEngineId ?? session.engine;
	const profileInfo = { engine, viewport: profile.viewport, device: profile.label };
	const checks = session.report?.qaEngine?.plan?.scenarios ?? [];
	const entry = URL.canParse(session.targetUrl) && new URL(session.targetUrl);
	if (!entry || entry.username || entry.password || entry.hash || entry.search) return unavailable('Use a public starting URL without sign-in details, query parameters or a fragment.');
	const links = [];
	for (const source of session.hybrid?.plan?.scenarios ?? []) {
		if (source.unit !== 'navigation' || source.sideEffects || !URL.canParse(source.page)) continue;
		const url = new URL(source.page);
		if (url.origin !== entry.origin && secureEntryRedirect(entry, source.page)?.origin !== url.origin) continue;
		const nav = checks.find(check => check.id === source.id && check.unit === 'navigation')?.navigation;
		if (nav?.runId !== session.id || nav.checkId !== source.id) continue;
		for (const control of nav.controls ?? []) {
			const { artifactId, verdict, actual, declared, label, section, heading, status } = control;
			if (typeof artifactId !== 'string' || !artifactId || verdict !== 'passed' || actual !== declared || !(status >= 200 && status < 300)) continue;
			const step = { id: 'link-' + artifactId.toLowerCase(), label, section, heading, expected: actual };
			try {
				planReplay({ start: source.page, access: 'public-read-only', device: 'desktop', engine, steps: [step] });
				links.push({ ...step, source: source.page, artifactId, status });
			} catch { /* Sensitive or unsupported URL and label shapes stay out of recordings. */ }
		}
	}
	return links.length ? { ...profileInfo, links } : unavailable('No verified desktop links with a destination, heading and screenshot were found.');
}

export function registerJourneyRoutes(app, { services, environment, requireSession, requireDeveloperPlusGuarded }) {
	const active = new Set();
	const base = '/api/sessions/:id/qa-journeys';
	const store = services.artifacts;
	function history(id) {
		return store.list(id).filter(m => m.type === kind).slice(0, maxRecords).map(m => {
			const file = store.get(id, m.artifactId);
			if (!file) throw new Error('Journey history is unavailable.');
			return { ...JSON.parse(file.bytes.toString()), id: m.artifactId, capturedAt: m.capturedAt };
		});
	}
	const eligible = async (req, res) => {
		const session = await requireSession(req, res);
		if (!session) return;
		if (req.auth?.userId && req.auth.userId !== session.ownerUserId) {
			res.status(404).json({ error: 'No such session.' });
			return;
		}
		if (!store || session.mode !== 'qa' || session.status !== 'done') {
			res.status(409).json({ error: 'Journey recording needs a completed QA run with evidence storage.' });
			return;
		}
		return session;
	};
	app.get(base, async (req, res) => {
		const session = await eligible(req, res);
		if (!session) return;
		res.set('Cache-Control', 'no-store');
		res.json({ ...journeyOptions(session), history: history(session.id) });
	});
	app.post(base, async (req, res) => {
		if (!requireDeveloperPlusGuarded(req, res, 'qa-journey', req.params.id)) return;
		const session = await eligible(req, res);
		if (!session) return;
		const { id } = session;
		const { action, controls, recordingId, edit, requestId } = req.body ?? {};
		const reject = error => res.status(422).json({ error });
		if (!['record', 'replay'].includes(action) || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId))
			return reject('Choose Record or Replay with a new request ID.');
		const fields = action === 'replay' ? ['action','requestId','recordingId','edit'] : ['action','requestId','controls'];
		if (Object.keys(req.body).some(key => !fields.includes(key))
			|| (edit != null && Object.keys(edit).some(key => !['stepId','label'].includes(key))))
			return reject('Only verified links and link labels can be selected.');
		const options = journeyOptions(session);
		if (options.reason) return reject(options.reason);
		const records = history(id);
		const duplicate = records.find(row => row.requestId === requestId);
		if (duplicate) return res.json(duplicate);
		if (records.length >= maxRecords) return reject('This run has reached its journey history limit.');
		if (active.has(id)) return res.status(409).json({ error: 'A replay is already running for this report.' });
		let data;
		if (action === 'record') {
			if (!Array.isArray(controls) || !controls.length || controls.length > 20 || new Set(controls).size !== controls.length)
				return reject('Choose a connected sequence of up to 20 different links.');
			const selected = controls.map(key => options.links.find(link => link.artifactId === key));
			if (selected.some((s, i) => !s || (i && s.source !== new URL(selected[i - 1].expected, selected[i - 1].source).href)
				|| !store.get(id, s.artifactId))) return reject('Each step must follow the previous page and have original evidence.');
			const plan = planReplay({ start: selected[0].source, engine: options.engine, device: 'desktop',
				access: 'public-read-only', steps: selected });
			data = { runId: id, recording: { ...plan, runId: id }, results: selected.map(s => ({
				stepId: s.id, revision: 1, state: 'passed', actual: s.expected, status: s.status, artifactId: s.artifactId
			})), viewport: options.viewport, runtime: options.engine };
		} else {
			const parent = records.find(row => row.id === recordingId);
			const saved = parent?.recording;
			if (!saved || saved.engine !== options.engine || parent.viewport.width !== options.viewport.width
				|| parent.viewport.height !== options.viewport.height || !options.links.some(link => link.source === saved.start))
				return reject('Choose a valid recording from this report.');
			const spec = structuredClone(saved);
			if (edit != null) {
				const step = spec.steps.find(s => s.id === edit.stepId);
				if (!step || typeof edit.label !== 'string') return reject('Choose a step and a replacement label.');
				step.label = edit.label.trim();
			}
			let attempted;
			try { attempted = planReplay(spec, saved); }
			catch { return reject('Use a short public link label without sensitive information.'); }
			if (services.matrixOrchestrator?.canStartImmediately?.() === false || active.size >= 2)
				return res.status(503).json({ error: 'All replay browsers are busy. Try again shortly.' });
			active.add(id);
			try {
				data = await runReadOnlyJourney({ spec, saved, sourceSession: session, env: environment,
					save: async ({ runId, stepId, bytes, viewport, engine, browserVersion, executionLevel }) => store.save({
						id, environmentSnapshot: { ...session.environmentSnapshot, browser: engine, browserVersion },
						runtimeFacts: { launchedEngineId: engine, provider: 'local', executionLevel }
					}, { type: 'screenshot', fileName: 'journey.jpg', bytes, executionId: runId, checkId: stepId, viewport,
						label: 'Navigation replay · ' + stepId }).artifactId });
				if (!data.recording) data.attempted = attempted;
			} catch {
				return res.status(502).json({ error: 'Replay stopped before QASE could verify the journey. Check the public start page and browser availability.' });
			} finally { active.delete(id); }
		}
		const record = { action, requestId, sourceId: recordingId && action === 'replay' ? recordingId : undefined, ...data };
		const meta = store.save({ id }, { type: kind, fileName: 'journey.json', bytes: Buffer.from(JSON.stringify(record)),
			executionId: data.runId, label: action === 'record' ? 'Saved navigation journey' : 'Navigation replay result' });
		res.status(201).json({ ...record, id: meta.artifactId, capturedAt: meta.capturedAt });
	});
}
