import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createSqaTestServer } from '../sqa-test-runtime.mjs';

export async function openResults(t, session, {artifactRoot} = {}) {
	const directory = await mkdtemp(path.join(tmpdir(), 'qase-pass-count-'));
	const runtime = await createSqaTestServer(directory, {env:artifactRoot ? {QASE_ARTIFACT_DIR:artifactRoot} : {}});
	t.after(async () => { await runtime.stop(); await rm(directory, { recursive: true, force: true, maxRetries: 4 }); });
	await mkdir(path.join(directory, '.qase'));
	const stored = { title: session.title ?? 'Search retry', findings: session.findings ?? [], activities: [], todos: [], messages: [], createdAt: Date.now(), updatedAt: Date.now(),
		qaExecutionMode: session.qaExecutionMode, id: session.id, mode: 'qa', status: 'done', targetUrl: session.targetUrl, report: session.report, hybrid: session.hybrid };
	await writeFile(path.join(directory, '.qase', 'sessions.json'), JSON.stringify([stored]));
	await runtime.start();
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.route('**/*', route => new URL(route.request().url()).origin === runtime.base ? route.continue() : route.abort());
	await page.goto(runtime.base + '/#/runs/' + session.id + '/results');
	await page.getByRole('tab', { name: 'Results', exact: true }).click();
	const results = page.locator('#qa-report-evidence');
	await results.getByRole('heading', { name: 'QA results' }).waitFor();
	return results;
}
