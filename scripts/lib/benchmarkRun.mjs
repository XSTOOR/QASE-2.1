/**
 * One QA benchmark run on the QA Lab, in a chosen browser. Shared by
 * qa-benchmark.mjs (one browser, saved and compared) and qa-browsers.mjs
 * (every browser, side by side).
 */
import fs from 'node:fs';
import { startQaLab } from '../../server/qa/fixtureSite.js';
import { runQaEngine } from '../../server/qa/engine.js';
import { qaModelSettings } from '../../server/qa/models.js';
import { resolveRunRuntime } from '../../server/runRuntime.js';
import { scoreBenchmark } from '../../server/qa/benchmark.js';
import { generateEnvironments } from '../../server/environmentCatalog.js';

const ENGINES = new Set(['chromium', 'firefox', 'webkit']);

/** Session fields that select a browser: an engine id, or a browser brand code (edge, opera, brave, chrome, safari). */
export function browserSelection(browser = 'chromium', device) {
	if (device) {
		// A catalog device ("Pixel 8", "iPhone 15", "Galaxy Tab S9"): its own viewport, touch and user agent.
		const code = ENGINES.has(browser) ? { chromium: 'chrome', firefox: 'firefox', webkit: 'safari' }[browser] : browser;
		const matches = generateEnvironments().filter(env => env.device.toLowerCase() === String(device).toLowerCase());
		if (!matches.length) throw new Error(`No catalog device named "${device}".`);
		const environment = matches.filter(env => env.browserCode === code).at(-1) ?? matches.filter(env => ['chrome', 'safari'].includes(env.browserCode)).at(-1) ?? matches.at(-1);
		return { engine: 'chromium', device: 'desktop', environmentSnapshot: environment };
	}
	if (ENGINES.has(browser)) return { engine: browser };
	return { engine: 'chromium', environmentSnapshot: { browserCode: browser, platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux', deviceType: 'desktop' } };
}

/** How this browser would run here: a real binary, the bundled engine, an emulation, or not at all. */
export async function browserAvailability(browser, device) {
	let selection;
	try { selection = browserSelection(browser, device); } catch (error) { return { ok: false, how: error.message }; }
	try {
		const plan = await resolveRunRuntime({ environment: selection.environmentSnapshot, engine: selection.engine });
		const how = plan.brandedExecutablePath ? `real ${browser} binary` : plan.mode === 'emulated' && selection.environmentSnapshot ? `emulated on ${plan.engineId} (${browser} is not installed)` : `${plan.engineId} engine`;
		return { ok: true, how, emulated: plan.mode === 'emulated' && Boolean(selection.environmentSnapshot) && !plan.brandedExecutablePath };
	} catch (error) {
		return { ok: false, how: error.message };
	}
}

export async function runBenchmark({ browser = 'chromium', device, env: extra = {}, log = () => {} } = {}) {
	const lab = await startQaLab();
	const env = {
		...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_ASK_CREDENTIALS: 'false',
		QASE_QA_MAX_MINUTES: process.env.QASE_BENCHMARK_MINUTES ?? '12', QASE_QA_MAX_PAGES: process.env.QASE_BENCHMARK_PAGES ?? '8', ...extra
	};
	const settings = qaModelSettings(env);
	const session = { id: `benchmark-${browser}-${Date.now()}`, mode: 'qa', targetUrl: lab.url, device: 'desktop', messages: [], activities: [], findings: [], todos: [], ...browserSelection(browser, device) };
	const runStore = {
		async commit() {}, publish() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); if (activity.title) log(activity.title); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status, detail) { s.status = status; if (detail) s.statusDetail = detail; }
	};
	const artifactStore = { save: () => ({ artifactId: `bench-${Math.random().toString(16).slice(2, 8)}` }) };
	const started = Date.now();
	try {
		await runQaEngine({ session, runStore, record: {}, env, settings, artifactStore });
	} finally {
		await lab.close();
	}
	const minutes = (Date.now() - started) / 60_000;
	const usage = session.hybrid?.models;
	const tokens = usage ? Object.values(usage).reduce((sum, item) => sum + (Number(item?.inputTokens) || 0) + (Number(item?.outputTokens) || 0), 0) || undefined : undefined;
	return {
		at: new Date().toISOString(),
		release: JSON.parse(fs.readFileSync('public/release.json', 'utf8')).releaseId,
		browser,
		status: session.status,
		statusDetail: session.statusDetail,
		models: { reasoner: settings.reasoner.enabled, jev: settings.jev.enabled },
		...scoreBenchmark(session.findings, { minutes, tokens })
	};
}
