/**
 * axe-core injection + run (DOM Intelligence Phase 6, #22035).
 *
 * The axe source is read from node_modules (no CDN fetch — the page never
 * asks the network for anything) and injected via page.addScriptTag.
 * CSP that blocks script injection is reported honestly as a skipped
 * axe pass — custom checks still run.
 *
 * Engine-agnostic: axe works on Chromium, Firefox, and WebKit alike.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { A11Y_STATUS } from './status.js';

const AXE_SOURCE_PATH = path.join(process.cwd(), 'node_modules', 'axe-core', 'axe.min.js');

let cachedSource = null;

async function loadAxeSource() {
	if (cachedSource) return cachedSource;
	cachedSource = await readFile(AXE_SOURCE_PATH, 'utf8');
	return cachedSource;
}

/**
 * Injects axe-core and runs it. Returns an honest result:
 * { ok, axeVersion, results } on success; { ok: false, skipped, reason }
 * when injection is blocked (CSP) or the page is unusable.
 */
export async function runAxe(page, { timeoutMs = 10000 } = {}) {
	if (!page?.addScriptTag || !page?.evaluate) return { ok: false, skipped: true, reason: 'page script APIs unavailable' };
	let source;
	try {
		source = await loadAxeSource();
	} catch (error) {
		return { ok: false, skipped: true, reason: `axe-core source unavailable: ${String(error?.message ?? error).slice(0, 120)}` };
	}
	try {
		await page.addScriptTag({ content: source });
	} catch (error) {
		return { ok: false, skipped: true, reason: `axe injection blocked (page CSP?): ${String(error?.message ?? error).slice(0, 160)}` };
	}
	try {
		const result = await Promise.race([
			page.evaluate(async () => {
				const run = await window.axe.run(document, { resultTypes: ['violations', 'incomplete'] });
				return {
					axeVersion: window.axe?.version ?? null,
					violations: (run.violations ?? []).map(violation => ({
						id: violation.id,
						impact: violation.impact ?? null,
						help: violation.help,
						nodes: (violation.nodes ?? []).slice(0, 50).map(node => ({
							target: Array.isArray(node.target) ? node.target.map(String).slice(0, 4) : [String(node.target ?? '').slice(0, 200)],
							html: String(node.html ?? '').slice(0, 300),
							summary: node.failureSummary ? String(node.failureSummary).slice(0, 300) : null,
						})),
					})),
					incomplete: (run.incomplete ?? []).map(item => ({
						id: item.id,
						impact: item.impact ?? null,
						help: item.help,
						nodes: (item.nodes ?? []).slice(0, 20).map(node => ({
							target: Array.isArray(node.target) ? node.target.map(String).slice(0, 4) : [String(node.target ?? '').slice(0, 200)],
						})),
					})),
				};
			}),
			new Promise((_, reject) => setTimeout(() => reject(new Error(`axe.run timed out after ${timeoutMs}ms`)), timeoutMs)),
		]);
		return { ok: true, ...result };
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}
