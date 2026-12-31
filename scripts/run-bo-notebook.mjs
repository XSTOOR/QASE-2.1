import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { reviewNotebookEvidence, saveNotebookEvidence } from '../server/qa/businessOutcomes/notebookEvidence.js';

const [command, path, variant] = process.argv.slice(2);
if (!path || !['capture', 'review'].includes(command)) {
	throw new Error('Usage: node scripts/run-bo-notebook.mjs capture <output-directory> [variant] | review <attempt-directory>');
}

if (command === 'review') {
	const { decision, fixtureValidation } = await reviewNotebookEvidence(resolve(path));
	console.log(JSON.stringify({ decision, fixtureValidation }, null, 2));
} else {
	const [{ chromium }, { startBusinessOutcomeNotebook }] = await Promise.all([
		import('playwright'), import('./fixtures/business-outcome-notebook.mjs')
	]);
	const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
	const browser = await chromium.launch();
	try {
		for (const item of variant ? [variant] : ['healthy', 'missing', 'duplicate', 'unavailable']) {
			const app = await startBusinessOutcomeNotebook({ variant: item });
			try {
				const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
				try {
					page.setDefaultTimeout(8000);
					console.log(await saveNotebookEvidence(page, { app, outputDirectory: resolve(path), buildSha, writeAllowed: true }));
				} finally {
					await page.close();
				}
			} finally {
				await app.close();
			}
		}
	} finally {
		await browser.close();
	}
}
