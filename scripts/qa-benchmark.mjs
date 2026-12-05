#!/usr/bin/env node
/**
 * npm run qa:benchmark — runs the QA engine on the QA Lab (seeded, known
 * defects) and scores it: found, missed, false findings, time and tokens.
 * Each result is saved in reports/benchmarks/ and compared with the last
 * comparable one (same browser, same models).
 *
 *   npm run qa:benchmark
 *   npm run qa:benchmark -- --browser firefox        (chromium, firefox, webkit, chrome, edge, opera, brave)
 *   npm run qa:benchmark -- --device "Pixel 8"         a catalog phone or tablet (its viewport, touch and user agent)
 *   npm run qa:benchmark -- --fail-on-regression     exit 1 if a defect found last time is now missed
 *
 * Uses the models in .env (JEV + reasoning model) when present; without them it
 * measures the automated checks only and says so.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { runBenchmark, browserAvailability } from './lib/benchmarkRun.mjs';
import { compareBenchmarks, benchmarkReport } from '../server/qa/benchmark.js';

const args = process.argv.slice(2);
const failOnRegression = args.includes('--fail-on-regression');
const browser = args[args.indexOf('--browser') + 1] && args.includes('--browser') ? args[args.indexOf('--browser') + 1] : 'chromium';
const device = args.includes('--device') ? args[args.indexOf('--device') + 1] : undefined;
const kind = device ? `${browser}-${device.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : browser;
const dir = path.resolve('reports/benchmarks');
fs.mkdirSync(dir, { recursive: true });

const availability = await browserAvailability(browser, device);
if (!availability.ok) {
	console.error(`Cannot run the benchmark in ${browser}: ${availability.how}`);
	process.exit(2);
}
console.log(`QA benchmark in ${kind} (${availability.how})`);
const score = { ...await runBenchmark({ browser, device, log: line => process.stdout.write(`  · ${line}\n`) }), browser: kind };

const sameKind = item => (item.browser ?? 'chromium') === kind && item.models?.reasoner === score.models.reasoner && item.models?.jev === score.models.jev;
const previous = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))).filter(sameKind).at(-1);
const change = compareBenchmarks(score, previous);
const file = path.join(dir, `${score.at.replace(/[:.]/g, '-')}-${kind}.json`);
fs.writeFileSync(file, `${JSON.stringify({ ...score, change }, null, 2)}\n`);

const label = `QA benchmark — ${score.release} — ${kind}${score.models.reasoner ? '' : ' (automated checks only: no models configured)'}`;
console.log(`\n${benchmarkReport(score, change, { label })}`);
if (score.status !== 'done') console.log(`Run ended "${score.status}"${score.statusDetail ? `: ${score.statusDetail}` : ''}`);
console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
if (failOnRegression && change?.newlyMissed.length) {
	console.error(`Regression: ${change.newlyMissed.join(', ')} found last time, missed now.`);
	process.exit(1);
}
