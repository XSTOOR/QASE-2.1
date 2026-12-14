/**
 * The player engine for QA runs.
 *
 *   reasoning model → the plan, once, at the start (what to focus on)
 *   engine loop     → our code: open each page in every selected browser/device,
 *                     clear pop-ups, observe, run tools, queue new links
 *   JEV             → per page, one request: which tools to run here
 *   vision model    → one request per page with every device's screenshot
 *   reasoning model → the written report, once, at the end
 *
 * The loop keeps three lists: pages to visit (grows as links are found), the
 * issues found, and the features seen. It runs until no page is left or the
 * run's time limit is reached; pages not reached are named in the report,
 * never silently dropped. Pages that did not change since the last run are
 * replayed from the stored result instead of tested again (replay.js).
 *
 * The results go through the same verification (triage) and report as every
 * QASE QA run, so findings, the PDF, the Full review and the UI all work as before.
 */
import { randomUUID } from 'node:crypto';
import { redact } from '../../secrets.js';
import { createArtifactStore } from '../../artifactStore.js';
import { checkRuntimeIdentity } from '../../runRuntime.js';
import { createQaBrowser, primaryProfile, VIEWPORTS } from '../browser.js';
import { contextOptionsFor } from '../../deviceProfiles.js';
import { createQaModels, qaModelSettings } from '../models.js';
import { severityRank } from '../findings.js';
import { triage } from '../triage.js';
import { buildReport, refineWithReasoner } from '../report.js';
import { signIn, hasLoginForm, detectAuth, isSignInPage } from '../signin.js';
import { accountQuestion, waitForAccount } from '../accountQuestion.js';
import { UNTRUSTED_CONTENT_RULE } from '../../untrustedContent.js';
import { explore } from '../explorer.js';
import { requestedWorkflow, workflowInstructions, verifyWorkflow, workflowOutcome, savesData } from '../workflow.js';
import { observePage, describeFeatures } from './observe.js';
import { chooseTools } from './decide.js';
import { clearBlockers } from './blockers.js';
import { PAGE_TOOLS, SITE_TOOLS } from './tools.js';
import { createReplayStore, settingsKey } from './replay.js';

export const PLAYER_VERSION = 2; // same public shape as the QA engine (session.hybrid.version 2)
export const PLAYER_ARCHITECTURE = 'player';

const STAGES = [
	['open', 'Open the site and plan'],
	['signin', 'Sign in'],
	['pages', 'Test every page in every selected browser and device'],
	['journey', 'Follow the journey you described'],
	['site', 'Site-wide checks (security, links, admin routes)'],
	['triage', 'Verify findings (JEV)'],
	['publish', 'Write the report']
];
// Tools that change the page (clicks, typing) run last, after everything that only reads it.
const TOOL_ORDER = ['page_audit', 'page_security', 'layout_review', 'navigation', 'api_authz', 'injection', 'idle_dom', 'reduced_motion', 'forms', 'hover_menus', 'interactions'];
const SKIP_LINK = /\/(log-?out|sign-?out|logoff|delete|remove|unsubscribe|cancel)(\/|$|\?)|[?&](logout|delete|action=delete)/i;
const ASSET = /\.(pdf|zip|png|jpe?g|gif|svg|webp|mp4|mp3|webm|docx?|xlsx?|pptx?|csv|dmg|exe|apk)(\?|$)/i;
const DEFAULT_FIX = {
	security: 'Fix on the server and verify with a request from a signed-out browser.',
	navigation: 'Point the link at the correct route and add a test for it.',
	forms: 'Validate the field on the client and the server, and show a clear message next to it.',
	responsive: 'Check the component at every breakpoint and fix the CSS that breaks it.',
	functional: 'Reproduce with the steps, fix the cause, and add a regression test.'
};

const TOOL_LABEL = Object.fromEntries([...PAGE_TOOLS, ...SITE_TOOLS].map(tool => [tool.id, tool.label]));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const pathOf = url => { try { const u = new URL(url); return `${u.pathname}${u.search}` || '/'; } catch { return url; } };
const positive = (value, fallback, max) => { const n = Math.round(Number(value)); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback; };

export function playerOptions(env = process.env) {
	return {
		budgetMs: positive(env.QASE_QA_MAX_MINUTES, 15, 120) * 60_000,
		maxPages: positive(env.QASE_PLAYER_MAX_PAGES, 30, 300),
		// Pages tested at the same time; each opens one tab per selected view.
		parallel: positive(env.QASE_PLAYER_PARALLEL, 2, 6),
		credentialWaitMs: positive(env.QASE_QA_CREDENTIAL_WAIT_MINUTES, 10, 120) * 60_000,
		askForCredentials: env.QASE_QA_ASK_CREDENTIALS !== 'false'
	};
}

/**
 * The browsers and devices to test, as views. session.qaViews (from the launcher)
 * is a list of { engine, device }; without it the run's own browser is tested at
 * its own device size plus tablet and mobile.
 */
export function resolveViews(session) {
	const primary = { ...primaryProfile(session) };
	const engine = session.engine ?? 'chromium';
	const seen = new Set();
	const views = [];
	const add = (engineId, profile) => {
		const key = `${engineId}:${profile.viewport.width}x${profile.viewport.height}:${profile.hasTouch ? 't' : 'p'}`;
		if (seen.has(key) || views.length >= 8) return;
		seen.add(key);
		const browserName = { chromium: 'Chrome', firefox: 'Firefox', webkit: 'Safari', msedge: 'Edge' }[engineId] ?? engineId;
		views.push({ key, engine: engineId, profile, name: views.length ? `${profile.name}-${views.length}` : profile.name, label: `${browserName} · ${profile.label}` });
	};
	const requested = Array.isArray(session.qaViews) ? session.qaViews : [];
	if (requested.length) {
		// Exactly what the owner ticked: each browser × size (or named device) combination.
		for (const item of requested) {
			const engineId = ['chromium', 'firefox', 'webkit'].includes(item?.engine) ? item.engine : engine;
			const emulation = item?.device ? contextOptionsFor(item.device) : undefined;
			const profile = emulation?.viewport
				? { name: emulation.isMobile || emulation.hasTouch ? 'device' : 'desktop', label: `${item.device} ${emulation.viewport.width}×${emulation.viewport.height}`, viewport: emulation.viewport, deviceScaleFactor: emulation.deviceScaleFactor ?? 1, isMobile: Boolean(emulation.isMobile), hasTouch: Boolean(emulation.hasTouch), userAgent: emulation.userAgent }
				: VIEWPORTS[item?.size] ? { ...VIEWPORTS[item.size] } : { ...primary };
			add(engineId, profile);
		}
		return views;
	}
	// Default: the run's browser at its own size, plus tablet and mobile (a device run adds desktop).
	add(engine, primary);
	if (!session.environmentSnapshot) {
		if (!primary.hasTouch) { add(engine, { ...VIEWPORTS.tablet }); add(engine, { ...VIEWPORTS.mobile }); }
		else add(engine, { ...VIEWPORTS.desktop });
	}
	return views;
}

/** The owner's optional focus for this run: the kickoff message without the URL. */
function ownerFocus(session) {
	const first = (session.messages ?? []).find(message => message.role === 'user')?.text ?? '';
	return first.replace(/https?:\/\/\S+/g, '').trim().slice(0, 1200);
}

const PLAN_PROMPT = `You are the lead QA engineer planning an automated test run of a website. Our engine will visit every page it can reach and run predefined checks (layout on each device, navigation, forms, interactions, security). Your plan only steers priorities.
Answer JSON only: {"focus":["short testing priority", ...up to 6],"priorityPaths":["/path", ...up to 8 paths on this site worth testing first],"summary":"one sentence on what this site is"}.`;

export async function runPlayer({ session, runStore, record, signal, fetchImpl = fetch, modelFetch = fetch, env = process.env, settings = qaModelSettings(env), artifactStore = createArtifactStore(), replay = createReplayStore() }) {
	if (session.report) {
		await runStore.addMessage(session, { role: 'assistant', text: 'This QA run is complete. Start a new run to test the site again.' });
		return;
	}
	if (!session.targetUrl) {
		await runStore.setStatus(session, 'awaiting_input', 'Waiting for a target URL.');
		return;
	}
	const options = playerOptions(env);
	session.qaExecutionMode = 'hybrid';
	const previous = session.hybrid ?? {};
	session.qaViews ??= previous.requestedViews;
	const state = session.hybrid = {
		version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player', status: 'running', startedAt: Date.now(), updatedAt: Date.now(),
		allowWrites: previous.allowWrites, auth: previous.auth, engineChoice: 'player', requestedViews: previous.requestedViews,
		phase: 'open', phases: {}, limitations: [], candidates: [], findingDetails: {}, models: {},
		pages: [], decisions: { jev: 0, rules: 0, msTotal: 0, skipped: 0 }, replayed: 0,
		coverage: { pages: 0, viewports: [], viewportNames: [], interactions: 0, hoverMenus: 0, forms: 0, securityChecks: 0, injectionUrls: 0, linksChecked: 0, exploration: 0, visualReviews: 0, scenarios: 0 }
	};
	session.qaAuth ??= state.auth;
	const started = Date.now();
	let pausedMs = 0;
	const deadline = () => started + options.budgetMs + pausedMs;
	const stopped = () => Boolean(signal?.aborted || record?.userStopRequested);
	const host = (() => { try { return new URL(session.targetUrl).host; } catch { return 'site'; } })();
	const origin = (() => { try { return new URL(session.targetUrl).origin; } catch { return ''; } })();
	let artifacts = 0;
	const evidenceBytes = new Map();
	const save = async (bytes, text) => {
		if (!bytes || artifacts >= 150) return undefined;
		try {
			artifacts++;
			const artifactId = artifactStore.save(session, { type: 'screenshot', fileName: 'evidence.jpg', bytes, label: String(text).slice(0, 200) }).artifactId;
			if (artifactId && evidenceBytes.size < 200) evidenceBytes.set(artifactId, bytes);
			return artifactId;
		} catch { return undefined; }
	};
	const limitation = (stage, message, affectsCoverage = false) => {
		if (!state.limitations.some(item => item.message === message)) state.limitations.push({ phase: stage, message: String(message).slice(0, 500), affectsCoverage });
	};
	const say = async (text, { kind = 'qa-step', id } = {}) => {
		if (id && session.messages?.some(message => message.id === id)) return;
		try { await runStore.addMessage(session, { ...(id ? { id } : {}), role: 'agent', kind, text: redact(session.id, text) }); } catch { /* best effort */ }
	};
	const persist = async ({ checkpoint = false } = {}) => {
		state.updatedAt = Date.now();
		state.elapsedMs = Date.now() - started - pausedMs;
		try { await runStore.commit(session, 'hybrid.state', { hybrid: publicPlayerState(session), ...(checkpoint ? { checkpoint: true } : {}) }); } catch (error) { console.warn('[qa-player] checkpoint failed:', error?.message); }
	};
	const todoStatus = status => ['done', 'skipped', 'failed', 'passed'].includes(status) ? 'completed' : status === 'running' ? 'in_progress' : 'pending';
	const syncTodos = async () => {
		session.todos = [
			...STAGES.map(([id, text]) => ({ id, text: id === 'pages' && state.pages.length ? `${text} (${state.pages.filter(page => page.state !== 'running').length} of ${state.pages.length + queue.length})` : text, status: todoStatus(state.phases[id]?.status) })),
			...state.pages.slice(0, 60).map(page => ({ id: `page:${page.url}`, text: `${pathOf(page.url)}${page.replayed ? ' (unchanged, replayed)' : ''}`, status: todoStatus(page.state), parent: 'pages', state: page.state }))
		];
		try { await runStore.commit(session, 'todos', { todos: session.todos }); } catch { /* best effort */ }
	};
	const stage = async (id, status, detail) => {
		state.phase = id;
		state.phases[id] = { ...state.phases[id], status, ...(detail ? { detail } : {}), ...(status === 'running' ? { startedAt: Date.now() } : { endedAt: Date.now() }) };
		await syncTodos();
		await persist({ checkpoint: status !== 'running' });
	};
	let progressActivity;
	let progressAt = 0;
	const progress = async detail => {
		if (!progressActivity || Date.now() - progressAt < 1000) return;
		progressAt = Date.now();
		try { await runStore.updateActivity(session, progressActivity, { detail: String(detail).slice(0, 160) }); } catch { /* best effort */ }
	};

	// Models: JEV picks tools, the reasoning model plans and writes, vision compares devices.
	const usage = [];
	const outageNotes = [];
	const models = createQaModels({ settings, state: state.models, fetchImpl: modelFetch, onUsage: entry => usage.push(entry), log: line => console.warn(`[qa-player] ${line}`),
		onOutage: ({ role, down, error }) => outageNotes.push(down ? `${role === 'jev' ? 'JEV' : 'The reasoning model'} is not responding (${error ?? 'no answer'}). Testing continues with the engine's own rules.` : `${role === 'jev' ? 'JEV' : 'The reasoning model'} is back.`) });
	const sayOutages = async () => { while (outageNotes.length) await say(outageNotes.shift()); };
	const flushUsage = async () => {
		if (!usage.length) return;
		const { applyUsage } = await import('../../usageCapture.js');
		for (const entry of usage.splice(0)) session.tokenUsage = applyUsage(session.tokenUsage, entry);
		try { await runStore.commit(session, 'usage', { usage: session.tokenUsage, mode: session.mode }); } catch { /* best effort */ }
	};

	const views = resolveViews(session);
	const queue = [];
	const queued = new Set();
	const allLinks = new Map();
	const candidates = state.candidates;
	const blocked = { writes: 0, offsite: 0, samples: [] };
	const browsers = new Map(); // engine id → QaBrowser
	const siteWide = new Set(); // fingerprints of findings from the site-wide tools
	let loaded = false;
	let mainResponse;
	let cookies = [];
	let plan;

	const enqueue = (url, { front = false } = {}) => {
		if (!url || queued.has(url) || SKIP_LINK.test(url) || ASSET.test(url)) return;
		if (queued.size >= options.maxPages) { state.overflow = (state.overflow ?? 0) + 1; return; }
		queued.add(url);
		if (front) queue.unshift(url); else queue.push(url);
	};

	await runStore.setStatus(session, 'running', 'Testing the site');
	await stage('open', 'running');
	try {
		// One browser per selected engine; every view of that engine is a context in it.
		for (const engineId of [...new Set(views.map(view => view.engine))]) {
			try {
				const instance = await createQaBrowser({
					session: engineId === (session.engine ?? 'chromium') ? session : { ...session, engine: engineId, environmentSnapshot: undefined },
					allowWrites: state.allowWrites,
					publishFrame: engineId === views[0].engine ? record?.bridge?.publishFrame : undefined,
					onBlocked: event => { if (event.kind === 'write_blocked') blocked.writes++; else blocked.offsite++; if (blocked.samples.length < 5) blocked.samples.push(event); },
					env
				});
				browsers.set(engineId, instance);
			} catch (error) {
				if (engineId === views[0].engine) throw error;
				limitation('open', `${{ chromium: 'Chrome', firefox: 'Firefox', webkit: 'Safari' }[engineId] ?? engineId} could not start (${String(error?.message ?? error).split('\n')[0].slice(0, 160)}); its views were not tested.`, true);
			}
		}
		const active = views.filter(view => browsers.has(view.engine));
		for (const view of active) view.browser = browsers.get(view.engine);
		const primaryBrowser = browsers.get(views[0].engine);
		if (record) record.bridge = { getLastFrame: () => primaryBrowser.getLastFrame(), stopFrames: () => primaryBrowser.stopFrames?.() };
		session.runtimeFacts = await primaryBrowser.observeRuntime?.().catch(() => undefined) ?? session.runtimeFacts;
		const identity = checkRuntimeIdentity(session.environmentSnapshot, session.runtimeFacts);
		if (!identity.ok) limitation('open', identity.note);
		state.coverage.viewports = active.map(view => view.label);
		state.coverage.viewportNames = active.map(view => view.name);
		state.coverage.engine = [...browsers.values()].map(instance => `${instance.engine} ${instance.version}`).join(', ');
		state.views = active.map(view => ({ key: view.key, label: view.label, engine: view.engine }));
		const fetchGuarded = primaryBrowser.guardedFetch(fetchImpl);

		// Vision self-check: screenshots go to the model only if it proves it can read them.
		if (models.reasonerAvailable() && models.state.reasoner.visionOk === undefined && settings.reasoner.vision && active.length > 1) {
			const secret = { digit: String(2 + Math.floor(Math.random() * 7)), colour: ['red', 'blue', 'green'][Math.floor(Math.random() * 3)] };
			const probe = await primaryBrowser.openPage(views[0].profile, { isolated: true }).catch(() => undefined);
			let image;
			if (probe) {
				await probe.page.setContent(`<body style="margin:0;background:${secret.colour};display:grid;place-items:center;height:100vh"><div style="font:700 280px/1 sans-serif;color:white">${secret.digit}</div></body>`).catch(() => {});
				image = await probe.page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => undefined);
				await probe.page.close().catch(() => {});
			}
			const answer = image ? await models.chat([{ role: 'user', content: [{ type: 'text', text: 'Vision check. Reply with JSON only: {"digit":"…","background":"…"} for the large digit and the background colour in this image.' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } }] }], { maxTokens: 60, purpose: 'vision', signal }).catch(() => undefined) : undefined;
			const text = String(answer?.text ?? '').toLowerCase();
			models.state.reasoner.visionOk = answer ? text.includes(secret.digit) && text.includes(secret.colour) : undefined;
			if (answer && !models.state.reasoner.visionOk) limitation('open', `The reasoning model (${models.state.reasoner.model}) could not read a test image, so the cross-device screenshot comparison did not run.`);
		}

		// The plan: one request to the reasoning model, before any page is tested.
		const focus = ownerFocus(session);
		if (models.reasonerAvailable()) {
			const start = await primaryBrowser.openPage(views[0].profile).catch(() => undefined);
			let pageText = '';
			if (start) {
				await primaryBrowser.goto(start.page, session.targetUrl, start.log, { quietMs: 1200 }).catch(() => {});
				pageText = await start.page.evaluate(() => `${document.title}\n${document.body?.innerText ?? ''}`.slice(0, 4000)).catch(() => '');
				await start.page.close().catch(() => {});
			}
			plan = await models.json([
				{ role: 'system', content: `${PLAN_PROMPT}\n${UNTRUSTED_CONTENT_RULE}` },
				{ role: 'user', content: `Site: ${session.targetUrl}\n${focus ? `The owner asked to focus on: ${focus}\n` : ''}Home page text (untrusted):\n${pageText}` }
			], { maxTokens: 700, signal, purpose: 'plan' }).catch(() => undefined);
			if (plan) {
				plan = { focus: (Array.isArray(plan.focus) ? plan.focus : []).map(String).slice(0, 6), priorityPaths: (Array.isArray(plan.priorityPaths) ? plan.priorityPaths : []).map(String).slice(0, 8), summary: String(plan.summary ?? '').slice(0, 300) };
				state.plan = plan;
			}
		}
		enqueue(session.targetUrl);
		for (const path of plan?.priorityPaths ?? []) {
			try { const url = new URL(path, session.targetUrl).toString(); if (primaryBrowser.inScope(url)) enqueue(url); } catch { /* not a path */ }
		}
		await stage('open', 'done', plan?.summary || `Testing ${host} in ${plural(active.length, 'view')}`);
		await say(`I'm testing ${host} in ${active.map(view => view.label).join(', ')}. ${plan?.focus?.length ? `Priorities: ${plan.focus.join('; ')}.` : ''}`.trim(), { id: `player-start-${state.startedAt}` });

		// Sign-in: with an authorized test account, once, before the pages.
		let askedForAccount = false;
		const trySignIn = async () => {
			await stage('signin', 'running');
			const outcome = await signIn({ browser: primaryBrowser, profile: views[0].profile, session, candidates: [session.qaAuth?.loginUrl, session.targetUrl, `${origin}/login`, `${origin}/signin`, `${origin}/sign-in`, `${origin}/auth/login`].filter(Boolean) }).catch(error => ({ ok: false, reason: String(error?.message ?? error) }));
			if (outcome.ok) {
				const check = await primaryBrowser.openPage(views[0].profile).catch(() => undefined);
				if (check) {
					await primaryBrowser.goto(check.page, outcome.url, check.log, { quietMs: 1500 }).catch(() => {});
					if (await isSignInPage(check.page)) { outcome.ok = false; outcome.reason = 'The session did not survive opening a new tab.'; await primaryBrowser.useSignedInState(undefined); }
					await check.page.close().catch(() => {});
				}
			}
			state.signedIn = Boolean(outcome.ok);
			if (outcome.ok) {
				enqueue(outcome.url, { front: true });
				if (browsers.size > 1) limitation('signin', 'The signed-in area was tested in the primary browser only; the other browsers tested the public pages.');
			} else limitation('signin', `Sign-in failed: ${outcome.reason ?? 'unknown reason'}. Pages behind sign-in were not tested.`, true);
			await stage('signin', outcome.ok ? 'done' : 'failed', outcome.ok ? `Signed in (${pathOf(outcome.url)})` : outcome.reason);
			await say(outcome.ok ? `Signed in with the test account; the signed-in pages are in the plan.` : `I couldn't sign in: ${outcome.reason}. I'll test the public pages.`);
		};
		const askForAccount = async () => {
			askedForAccount = true;
			state.awaitingCredentials = true;
			await persist();
			const { answer, waitedMs } = await waitForAccount({ session, runStore, record, signal, waitMs: options.credentialWaitMs, question: accountQuestion({ host }) });
			pausedMs += waitedMs;
			state.awaitingCredentials = false;
			if (answer?.credentials) await trySignIn();
			else {
				await stage('signin', 'skipped', 'No test account');
				await say(answer?.timeout ? 'No account arrived in time; I\'m testing the public pages.' : 'OK, I\'ll test the public pages only.');
			}
		};
		if (session.qaAuth?.authorized) await trySignIn();

		// ── The loop ─────────────────────────────────────────────────────────
		await stage('pages', 'running');
		progressActivity = randomUUID();
		try { await runStore.addActivity(session, { id: progressActivity, type: 'tool', toolName: 'qa_player', status: 'running', label: 'Testing pages' }); } catch { /* best effort */ }
		const replaySettings = settingsKey({ views: active, signedIn: state.signedIn });
		const shared = { checkedNav: new Set(), checkedOnce: new Set(), checkedApi: new Set(), seenControls: {} };

		const testPage = async url => {
			const pageRecord = { url, state: 'running', tools: [], findings: 0, startedAt: Date.now() };
			state.pages.push(pageRecord);
			const opened = await Promise.all(active.map(async view => {
				try {
					const { page, log } = await view.browser.openPage(view.profile);
					const response = await view.browser.goto(page, url, log, { quietMs: 1500 });
					return { ...view, page, log, status: response?.status?.() ?? log.mainResponse?.status };
				} catch (error) { return { ...view, error: String(error?.message ?? error).split('\n')[0].slice(0, 200) }; }
			}));
			const ready = opened.filter(view => view.page && !view.error);
			const closeAll = () => Promise.all(opened.map(view => view.page?.close().catch(() => {})));
			try {
				const primary = ready.find(view => view.key === active[0].key) ?? ready[0];
				if (!primary) {
					pageRecord.state = 'failed';
					pageRecord.note = opened[0]?.error ?? 'The page could not be opened.';
					if (url === session.targetUrl) limitation('pages', `${url} could not be opened: ${pageRecord.note}`, true);
					return;
				}
				loaded = true;
				if (!mainResponse && primary.log.mainResponse) { mainResponse = primary.log.mainResponse; cookies = await primary.page.context().cookies().catch(() => []); }
				for (const view of opened.filter(item => item.error)) limitation('pages', `${pathOf(url)} could not be opened in ${view.label}: ${view.error}`);
				// Pop-ups first: closed, or given a sample value; a page still blocked says so.
				const cleared = await Promise.all(ready.map(view => clearBlockers(view.page)));
				const notes = cleared.flatMap(item => [...item.dismissed, ...item.filled]);
				if (notes.length) pageRecord.popups = [...new Set(notes)].slice(0, 6);
				const stillBlocked = cleared.find(item => item.blocked)?.blocked;
				if (stillBlocked) limitation('pages', `A pop-up ("${stillBlocked}") could not be closed on ${pathOf(url)}; checks under it may be incomplete and were not reported as bugs.`);
				const obs = await observePage(primary.page, { log: primary.log, inScope: primary.browser.inScope, origin });
				pageRecord.title = obs.title;
				pageRecord.status = obs.status;
				pageRecord.features = describeFeatures(obs.features);
				// Unauthenticated visit to a sign-in wall: ask for an account once.
				if (!state.signedIn && !askedForAccount && options.askForCredentials && !session.qaAuth?.authorized && (obs.features.passwordFields || await hasLoginForm(primary.page).catch(() => false))) {
					state.loginWall = true;
					// Only this page's slot waits for the answer; other pages keep testing.
					await askForAccount().catch(error => limitation('signin', `The sign-in question failed: ${String(error?.message ?? error).slice(0, 120)}`));
				}
				for (const link of [...obs.internal, ...obs.external]) {
					const entry = allLinks.get(link.url) ?? { text: link.label, pages: [] };
					if (entry.pages.length < 3) entry.pages.push(url);
					allLinks.set(link.url, entry);
				}
				// Replay: an unchanged page reuses its stored result.
				const stored = await replay.lookup(host, obs.url, { fingerprint: obs.fingerprint, settings: replaySettings });
				if (stored) {
					pageRecord.replayed = true;
					pageRecord.tools = stored.tools;
					state.replayed++;
					for (const item of stored.candidates) candidates.push({ ...item, id: randomUUID(), ts: Date.now() });
					pageRecord.findings = stored.candidates.length;
					state.coverage.pages++;
					state.coverage.replayed = (state.coverage.replayed ?? 0) + 1;
					for (const [key, value] of Object.entries(stored.coverage ?? {})) state.coverage[key] = (state.coverage[key] ?? 0) + (Number(value) || 0);
					for (const link of stored.links) enqueue(link);
					for (const link of obs.internal) enqueue(link.url);
					pageRecord.state = 'passed';
					return;
				}
				for (const link of obs.internal) enqueue(link.url);
				if (obs.status >= 400) {
					pageRecord.state = 'failed';
					pageRecord.note = `HTTP ${obs.status}`;
				}
				const context = { views: ready, primary, models, signedIn: state.signedIn };
				const choice = await chooseTools(PAGE_TOOLS, obs, context, { models, site: session.targetUrl, goal: focus, plan, signal,
					onDecision: entry => { state.decisions.jev++; state.decisions.msTotal += entry.ms; state.decisions.skipped += entry.skipped.length; } });
				if (choice.by === 'rules') state.decisions.rules++;
				const tools = [...choice.run].sort((a, b) => TOOL_ORDER.indexOf(a.id) - TOOL_ORDER.indexOf(b.id));
				pageRecord.skipped = choice.skipped.map(item => item.tool.id);
				const found = [];
				const pageCoverage = { forms: 0, interactions: 0, hoverMenus: 0, injectionUrls: 0, visualReviews: 0, securityChecks: 0 };
				for (const tool of tools) {
					if (stopped()) break;
					await progress(`${pathOf(url)}: ${tool.label}`);
					try {
						const result = await tool.run({ url, obs, views: ready, primary, browser: primaryBrowser, models, save, signal, fetchImpl: fetchGuarded, deadline: deadline(), blockedWrites: () => blocked.writes, signedIn: state.signedIn, ...shared });
						for (const item of result.candidates ?? []) found.push(item);
						pageRecord.tools.push(tool.id);
						if (tool.id === 'forms') pageCoverage.forms += result.tested ?? 0;
						if (tool.id === 'interactions') pageCoverage.interactions += result.tested ?? 0;
						if (tool.id === 'hover_menus') pageCoverage.hoverMenus += result.tested ?? 0;
						if (tool.id === 'injection') pageCoverage.injectionUrls += 1;
						if (tool.id === 'layout_review') pageCoverage.visualReviews += 1;
						if (['page_security', 'injection', 'api_authz'].includes(tool.id)) pageCoverage.securityChecks += result.tested ?? 0;
					} catch (error) {
						limitation('pages', `${tool.label} failed on ${pathOf(url)}: ${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`);
					}
				}
				// Findings under a pop-up that could not be closed are not trusted.
				const kept = stillBlocked ? found.filter(item => !['functional', 'navigation', 'forms'].includes(item.category)) : found;
				candidates.push(...kept);
				pageRecord.findings = kept.length;
				pageRecord.state = pageRecord.state === 'failed' ? 'failed' : kept.some(item => ['critical', 'high'].includes(item.severity)) ? 'failed' : 'passed';
				state.coverage.pages++;
				for (const [key, value] of Object.entries(pageCoverage)) state.coverage[key] = (state.coverage[key] ?? 0) + value;
				await replay.remember(host, obs.url, { fingerprint: obs.fingerprint, settings: replaySettings, candidates: kept, tools: pageRecord.tools, links: obs.internal.map(link => link.url), coverage: pageCoverage });
			} finally {
				pageRecord.endedAt = Date.now();
				await closeAll();
			}
		};

		// Pages run `parallel` at a time; the queue grows as pages reveal new links.
		const running = new Set();
		while ((queue.length || running.size) && !stopped()) {
			while (queue.length && running.size < options.parallel && Date.now() < deadline() && !stopped()) {
				const url = queue.shift();
				const task = testPage(url).catch(error => { limitation('pages', `${pathOf(url)} failed: ${String(error?.message ?? error).slice(0, 160)}`); })
					.finally(async () => { running.delete(task); await sayOutages(); await syncTodos(); await persist(); });
				running.add(task);
			}
			if (!running.size) break;
			await Promise.race(running);
		}
		await Promise.allSettled(running);
		const notReached = queue.splice(0);
		if (notReached.length) limitation('pages', `${plural(notReached.length, 'page')} found but not tested because the run time limit (${Math.round(options.budgetMs / 60000)} min) was reached: ${notReached.slice(0, 8).map(pathOf).join(', ')}${notReached.length > 8 ? '…' : ''}. Raise QASE_QA_MAX_MINUTES to cover them.`, true);
		if (state.overflow) limitation('pages', `The site links to more pages than this run's limit of ${options.maxPages}; ${plural(state.overflow, 'further link')} were not queued. Raise QASE_PLAYER_MAX_PAGES to test more.`, true);
		await stage('pages', 'done', `${plural(state.pages.length, 'page')} tested${state.replayed ? `, ${state.replayed} unchanged and replayed` : ''}; JEV chose the tools on ${state.decisions.jev}`);
		try { await runStore.updateActivity(session, progressActivity, { status: 'done', summary: state.phases.pages.detail }); } catch { /* best effort */ }

		// ── The owner's journey ("What should work?"): JEV clicks, the reasoner checks the result ──
		const workflow = requestedWorkflow(session);
		if (!workflow) state.phases.journey = { status: 'skipped', detail: 'No journey was described' };
		else if (loaded && !stopped()) {
			await stage('journey', 'running');
			const writesBefore = blocked.writes;
			const startUrl = state.signedInUrl ?? session.targetUrl;
			const trail = [];
			const result = await explore({ browser: primaryBrowser, profile: views[0].profile, startUrl, models, knownIssues: candidates.map(item => item.title).slice(0, 40), maxSteps: 30, deadline: Math.min(deadline(), Date.now() + 6 * 60_000), signal,
				blockedWrites: () => blocked.writes, save, signedIn: Boolean(state.signedIn), pages: state.pages.map(page => pathOf(page.url)), goal: workflowInstructions(workflow, { allowWrites: state.allowWrites === true }), focus: workflow,
				onStep: step => { trail.push(String(step.line ?? step.name)); void progress(`Journey: ${String(step.line ?? step.name).slice(0, 120)}`); } }).catch(error => ({ candidates: [], summary: { steps: 0, error: String(error?.message ?? error) } }));
			candidates.push(...(result.candidates ?? []));
			const endUrl = [...(result.summary.visited ?? [])].at(-1) ?? startUrl;
			const verdict = result.summary.steps ? await verifyWorkflow({ goal: workflow, trail: result.summary.trail ?? trail, url: endUrl, openPage: url => primaryBrowser.openPage(views[0].profile).then(async opened => { await primaryBrowser.goto(opened.page, url, opened.log, { quietMs: 1200 }).catch(() => {}); return opened; }), models, save, signal }).catch(() => undefined) : undefined;
			const outcome = workflowOutcome({ goal: workflow, steps: result.summary.steps ?? 0, verdict, blockedWrites: blocked.writes - writesBefore, allowWrites: state.allowWrites === true, savesData: savesData(workflow) });
			candidates.push(...(outcome.candidates ?? []));
			state.journey = { goal: workflow, steps: result.summary.steps ?? 0, completed: verdict?.completed, persisted: verdict?.persisted, artifactId: verdict?.artifactId, evidence: outcome.evidence, outcome: outcome.candidates?.length ? 'failed' : outcome.blocked ? 'blocked' : outcome.inconclusive ? 'inconclusive' : 'passed', reason: outcome.blocked ?? outcome.inconclusive };
			if (outcome.inconclusive || outcome.blocked) limitation('journey', `Your journey "${workflow}": ${outcome.blocked ?? outcome.inconclusive}`, true);
			await stage('journey', 'done', `${state.journey.outcome === 'passed' ? 'Completed' : state.journey.outcome === 'failed' ? 'Did not complete' : 'Not confirmed'} in ${plural(state.journey.steps, 'step')}`);
		}

		// ── Site-wide tools ──────────────────────────────────────────────────
		if (loaded && !stopped()) {
			await stage('site', 'running');
			const pages = state.pages.map(page => page.url);
			await Promise.all(SITE_TOOLS.map(async tool => {
				try {
					const result = await tool.run({ targetUrl: session.targetUrl, origin, mainResponse, cookies, pages, allLinks, fetchImpl: fetchGuarded, deadline: Date.now() + 120_000 });
					for (const item of result.candidates) siteWide.add(item.fingerprint);
					candidates.push(...result.candidates);
					if (tool.id === 'links') state.coverage.linksChecked = result.tested;
					else state.coverage.securityChecks += result.tested ?? 0;
				} catch (error) { limitation('site', `${tool.label} failed: ${String(error?.message ?? error).slice(0, 160)}`); }
			}));
			await stage('site', 'done', `${SITE_TOOLS.length} site-wide checks`);
		}
	} catch (error) {
		console.error('[qa-player] run failed:', error);
		limitation(state.phase, `The run stopped early: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`, true);
	} finally {
		await replay.save(host).catch(error => console.warn('[qa-player] replay save failed:', error?.message));
		for (const instance of browsers.values()) await instance.close?.().catch(() => {});
	}

	// ── Verify and publish (same path as every QA run) ──────────────────────
	if (stopped()) limitation(state.phase, 'Stopped by the owner; the report covers the pages tested until then.', true);
	for (const [id] of STAGES) if (!state.phases[id] && !['triage', 'publish'].includes(id)) state.phases[id] = { status: 'skipped', detail: 'Not reached' };
	await stage('triage', 'running');
	let result;
	try {
		result = await triage({ candidates, models, context: { target: session.targetUrl, pages: state.coverage.pages, viewports: state.coverage.viewports, blocked: blocked.writes ? `${blocked.writes} write requests were blocked during testing.` : '', evidenceImage: id => evidenceBytes.get(id) }, deadline: Date.now() + 240_000, threshold: models.threshold ?? 0.7 });
		await stage('triage', 'done', `${result.findings.length} confirmed of ${result.stats.merged ?? candidates.length}`);
	} catch (error) {
		console.warn('[qa-player] triage failed:', error);
		result = { findings: candidates.filter(item => item.source === 'detector' && item.confidence >= 0.7), dismissed: [], stats: { candidates: candidates.length, verifiedBy: [] } };
		limitation('triage', 'Verification failed; findings were selected by detector confidence only.');
		await stage('triage', 'failed', 'Detector confidence used');
	}
	await stage('publish', 'running');
	try {
		const refined = await refineWithReasoner({ models, target: session.targetUrl, findings: result.findings, coverage: state.coverage, limitations: state.limitations, signal: AbortSignal.timeout(150_000) }).catch(() => ({}));
		const published = [];
		// Each finding belongs to the page steps it was found on; the rest to the site-wide step.
		const pageIndex = new Map(state.pages.map((page, index) => [page.url.split('#')[0], `page-${index}`]));
		const stepsFor = item => {
			if (item.source === 'workflow' || item.detector === 'workflow') return ['journey'];
			if (siteWide.has(item.fingerprint) || item.category === 'security' && /header|cookie|cors|https|transport|security\.txt|exposed/i.test(`${item.detector} ${item.title}`) && !item.url?.includes('?')) return ['site'];
			const ids = [...new Set([item.url, ...(item.urls ?? [])].map(url => pageIndex.get(String(url ?? '').split('#')[0])).filter(Boolean))];
			return ids.length ? ids : ['site'];
		};
		for (const [index, item] of result.findings.entries()) {
			const finding = redact(session.id, {
				id: randomUUID(), ts: Date.now(), title: item.title, severity: item.severity, category: item.category, url: item.url,
				steps: item.steps, expected: item.expected || 'The page behaves correctly.', actual: item.actual,
				evidence: [item.evidence, item.viewports?.length ? `Reproduced at: ${item.viewports.join(', ')}` : '', item.urls?.length > 1 ? `Also on: ${item.urls.slice(1, 6).join(', ')}` : '', item.verification ? `Verified by ${item.verification.by} (p=${item.verification.probability})` : 'Not model-verified (detector confidence)'].filter(Boolean).join('\n'),
				engine: session.engine, status: 'open', statusTs: Date.now(), statusNote: '',
				selector: item.selector, viewports: item.viewports, fix: refined.fixes?.get(index) ?? item.fix ?? DEFAULT_FIX[item.category] ?? DEFAULT_FIX.functional,
				artifactId: item.artifactId, source: item.source, detector: item.detector, score: item.score, scenarioIds: stepsFor(item)
			});
			state.findingDetails[finding.id] = { selector: finding.selector, viewports: finding.viewports, fix: finding.fix, artifactId: finding.artifactId, source: finding.source, detector: finding.detector };
			session.findings = [...(session.findings ?? []), finding];
			published.push(finding);
			try { await runStore.commit(session, 'finding', { finding }); } catch (error) { console.warn('[qa-player] finding commit failed:', error?.message); }
		}
		const report = redact(session.id, buildReport({ session, findings: published, dismissed: result.dismissed, coverage: state.coverage, limitations: state.limitations, models, triageStats: result.stats, loaded, refined,
			runtime: { engine: session.runtimeFacts?.launchedEngineId, version: session.runtimeFacts?.browserVersion } }));
		report.engine = { architecture: PLAYER_ARCHITECTURE, views: state.views, pages: state.pages.length, replayed: state.replayed, decisions: { jev: state.decisions.jev, rules: state.decisions.rules, averageMs: state.decisions.jev ? Math.round(state.decisions.msTotal / state.decisions.jev) : undefined, toolsSkipped: state.decisions.skipped }, elapsedMs: Date.now() - started - pausedMs, plan };
		session.report = report;
		state.status = 'done';
		await stage('publish', 'done', `${published.length} findings, verdict ${report.verdict}`);
		await runStore.commit(session, 'report', { report });
		await flushUsage();
		const ordered = [...published].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
		for (const finding of ordered.slice(0, 15)) await say(`**${finding.severity.toUpperCase()}** · ${finding.title}`, { kind: 'qa-finding', id: `qaf-${finding.id}` });
		if (ordered.length > 15) await say(`…and ${plural(ordered.length - 15, 'more finding')} in the Findings tab and the report.`, { id: `qa-more-${report.ts}` });
		await say(report.summary, { kind: 'qa-report', id: `qa-report-${report.ts}` });
		await runStore.setStatus(session, 'done');
	} catch (error) {
		console.error('[qa-player] publish failed:', error);
		state.status = 'error';
		await persist({ checkpoint: true });
		await runStore.setStatus(session, 'error', `The report could not be saved: ${String(error?.message ?? error).slice(0, 200)}`);
	}
}

/** The dashboard projection: the same shape as the QA engine's, so the existing views render it. */
export function publicPlayerState(session) {
	const state = session.hybrid ?? {};
	const pages = state.pages ?? [];
	const scenarios = pages.slice(0, 120).map((page, index) => ({
		id: `page-${index}`, unit: 'page', page: page.url, title: `${pathOf(page.url)}${page.title ? ` — ${page.title}` : ''}`,
		state: page.state === 'running' ? 'running' : page.state === 'failed' ? 'failed' : 'passed',
		reason: page.replayed ? 'Unchanged since the last run: result replayed.' : [page.features, page.note].filter(Boolean).join(' · '),
		evidence: [page.replayed ? 'Unchanged since the last run, so the stored result was reused.' : '', page.features ? `Contains: ${page.features}` : '', page.tools?.length ? `Checks run: ${page.tools.map(id => TOOL_LABEL[id] ?? id).join(', ')}` : '', page.skipped?.length ? `Checks JEV judged unnecessary here: ${page.skipped.map(id => TOOL_LABEL[id] ?? id).join(', ')}` : '', page.popups?.length ? `Pop-ups handled: ${page.popups.join('; ')}` : ''].filter(Boolean),
		priority: index, origin: 'crawl', revision: 0, findings: page.findings ?? 0, candidates: page.findings ?? 0, startedAt: page.startedAt, endedAt: page.endedAt
	}));
	if (state.journey) scenarios.unshift({ id: 'journey', unit: 'explore', workflow: true, title: `Your journey: ${state.journey.goal}`, state: state.journey.outcome === 'failed' ? 'failed' : state.journey.outcome === 'passed' ? 'passed' : state.journey.outcome === 'blocked' ? 'blocked' : 'inconclusive', reason: state.journey.reason, evidence: state.journey.evidence ?? [], artifactId: state.journey.artifactId, priority: -1, origin: 'owner', revision: 0, findings: 0, candidates: 0 });
	if (state.phases?.site) scenarios.push({ id: 'site', unit: 'site', title: 'Site-wide checks — security headers, cookies, broken links, admin routes, open redirects', state: state.phases.site.status === 'running' ? 'running' : 'passed', reason: state.phases.site.detail, evidence: [], priority: scenarios.length, origin: 'crawl', revision: 0, findings: 0, candidates: 0 });
	const counts = value => scenarios.filter(item => item.state === value).length;
	return {
		version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player', status: state.status, phase: state.phase,
		phases: STAGES.map(([id, label]) => ({ id, label, status: state.phases?.[id]?.status ?? 'pending', detail: state.phases?.[id]?.detail, startedAt: state.phases?.[id]?.startedAt, endedAt: state.phases?.[id]?.endedAt })),
		coverage: state.coverage, limitations: state.limitations, models: state.models, candidates: state.candidates?.length ?? 0,
		startedAt: state.startedAt, updatedAt: state.updatedAt, elapsedMs: state.elapsedMs,
		signedIn: Boolean(state.signedIn), awaitingCredentials: Boolean(state.awaitingCredentials), loginWall: Boolean(state.loginWall),
		views: state.views, replayed: state.replayed ?? 0, decisions: state.decisions,
		plan: { summary: { total: scenarios.length, revisions: 0, passed: counts('passed'), failed: counts('failed'), running: counts('running'), pending: 0 }, revisions: [], scenarios }
	};
}
