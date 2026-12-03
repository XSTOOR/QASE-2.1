#!/usr/bin/env node
/**
 * npm run qa:browsers — runs the QA benchmark in every browser this machine
 * can run (Chromium, Firefox, WebKit and the installed Chrome, Edge, Opera,
 * Brave) and prints them side by side, so a browser that crashes, stalls or
 * misses defects the others find shows up at once.
 *
 *   npm run qa:browsers
 *   npm run qa:browsers -- firefox edge     only these
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { runBenchmark, browserAvailability } from './lib/benchmarkRun.mjs';

const ALL = ['chromium', 'firefox', 'webkit', 'chrome', 'edge', 'opera', 'brave'];
const picked = process.argv.slice(2).filter(arg => !arg.startsWith('-'));
const browsers = picked.length ? picked : ALL;
const rows = [];
for (const browser of browsers) {
	const availability = await browserAvailability(browser);
	if (!availability.ok || availability.emulated) {
		rows.push({ browser, how: availability.ok ? availability.how : `not available: ${availability.how}`, skipped: true });
		console.log(`– ${browser}: skipped (${rows.at(-1).how})`);
		continue;
	}
	console.log(`▶ ${browser} (${availability.how})`);
	try {
		const score = await runBenchmark({ browser, env: { QASE_BENCHMARK_MINUTES: process.env.QASE_BENCHMARK_MINUTES ?? '8' } });
		rows.push({ browser, how: availability.how, ...score });
		console.log(`  ${score.status}: found ${score.found}/${score.seeded}, ${score.falsePositives} false, ${score.minutes} min`);
	} catch (error) {
		rows.push({ browser, how: availability.how, error: String(error?.message ?? error).split('\n')[0] });
		console.log(`  crashed: ${rows.at(-1).error}`);
	}
}

const ran = rows.filter(row => !row.skipped && !row.error);
const missedBy = new Map();
for (const row of ran) for (const item of row.details.missed) missedBy.set(item.id, [...(missedBy.get(item.id) ?? []), row.browser]);
console.log('\nBrowser     Status   Found   False  Minutes  How');
for (const row of rows) {
	const cells = row.skipped ? ['skipped', '', '', ''] : row.error ? ['crashed', '', '', ''] : [row.status, `${row.found}/${row.seeded}`, String(row.falsePositives), String(row.minutes)];
	console.log(`${row.browser.padEnd(11)} ${cells[0].padEnd(8)} ${cells[1].padEnd(7)} ${cells[2].padEnd(6)} ${cells[3].padEnd(8)} ${row.error ?? row.how}`);
}
// Defects missed in some browsers but found in others: a browser-specific gap in QASE (or a real browser difference).
const partial = [...missedBy].filter(([, list]) => list.length < ran.length);
if (partial.length) {
	console.log('\nFound in some browsers only:');
	for (const [id, list] of partial) console.log(`  ${id}: missed in ${list.join(', ')}`);
}
const dir = path.resolve('reports/benchmarks');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-browsers.json`);
fs.writeFileSync(file, `${JSON.stringify(rows.map(({ details, ...row }) => ({ ...row, missed: details?.missed?.map(item => item.id) })), null, 2)}\n`);
console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
if (rows.some(row => row.error || (row.status && row.status !== 'done'))) process.exitCode = 1;
