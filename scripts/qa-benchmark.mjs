#!/usr/bin/env node
/**
 * npm run qa:benchmark — runs the QA engine on the QA Lab (seeded, known
 * defects) and scores it: found, missed, false findings, time and tokens.
 * Each result is saved in reports/benchmarks/ and compared with the last one.
 *
 * Uses the models configured in .env (JEV + reasoning model) when present;
 * without them it measures the automated checks only and says so.
 *
 *   npm run qa:benchmark                    run, save, compare
 *   npm run qa:benchmark -- --fail-on-regression   exit 1 if a seeded defect found last time is now missed
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { startQaLab } from '../server/qa/fixtureSite.js';
import { runQaEngine } from '../server/qa/engine.js';
import { qaModelSettings } from '../server/qa/models.js';
import { scoreBenchmark, compareBenchmarks, benchmarkReport } from '../server/qa/benchmark.js';

const failOnRegression = process.argv.includes('--fail-on-regression');
const dir = path.resolve('reports/benchmarks');
fs.mkdirSync(dir, { recursive: true });

const lab = await startQaLab();
const env = {
	...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_ASK_CREDENTIALS: 'false',
	QASE_QA_MAX_MINUTES: process.env.QASE_BENCHMARK_MINUTES ?? '12', QASE_QA_MAX_PAGES: process.env.QASE_BENCHMARK_PAGES ?? '8'
};
const settings = qaModelSettings(env);
const session = { id: `benchmark-${Date.now()}`, mode: 'qa', targetUrl: lab.url, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
const runStore = {
	async commit() {}, publish() {},
	async addMessage(s, message) { s.messages.push(message); },
	async addActivity(s, activity) { s.activities.push(activity); if (activity.title) process.stdout.write(`  · ${activity.title}\n`); return activity; },
	async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
	async setStatus(s, status) { s.status = status; }
};
const artifactStore = { save: () => ({ artifactId: `bench-${Math.random().toString(16).slice(2, 8)}` }) };

console.log(`QA benchmark on ${lab.url} — models: reasoning ${settings.reasoner.enabled ? 'on' : 'off'}, JEV ${settings.jev.enabled ? 'on' : 'off'}`);
const started = Date.now();
try {
	await runQaEngine({ session, runStore, record: {}, env, settings, artifactStore });
} finally {
	await lab.close();
}
const minutes = (Date.now() - started) / 60_000;
const usage = session.hybrid?.models ?? session.report?.qaEngine?.models;
const tokens = usage ? Object.values(usage).reduce((sum, item) => sum + (Number(item?.inputTokens) || 0) + (Number(item?.outputTokens) || 0), 0) || undefined : undefined;
const score = { at: new Date().toISOString(), release: JSON.parse(fs.readFileSync('public/release.json', 'utf8')).releaseId, models: { reasoner: settings.reasoner.enabled, jev: settings.jev.enabled }, ...scoreBenchmark(session.findings, { minutes, tokens }) };

const previousFile = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().at(-1);
const previous = previousFile ? JSON.parse(fs.readFileSync(path.join(dir, previousFile), 'utf8')) : undefined;
// Compare like with like: a run without models is not compared with one that had them.
const comparable = previous && previous.models?.reasoner === score.models.reasoner && previous.models?.jev === score.models.jev ? previous : undefined;
const change = compareBenchmarks(score, comparable);
const file = path.join(dir, `${score.at.replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(file, `${JSON.stringify({ ...score, change }, null, 2)}\n`);

console.log(`\n${benchmarkReport(score, change, { label: `QA benchmark — ${score.release}${score.models.reasoner ? '' : ' (automated checks only: no models configured)'}` })}`);
console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
if (failOnRegression && change?.newlyMissed.length) {
	console.error(`Regression: ${change.newlyMissed.join(', ')} found last time, missed now.`);
	process.exit(1);
}
