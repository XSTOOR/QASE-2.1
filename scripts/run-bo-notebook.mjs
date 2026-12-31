import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { reviewNotebookEvidence, reviewNotebookRecheck, saveNotebookEvidence } from '../server/qa/businessOutcomes/notebookEvidence.js';

const [command, path, variant] = process.argv.slice(2);
if (!path || !['capture', 'review', 'recheck', 'review-recheck'].includes(command)) {
	throw new Error('Usage: node scripts/run-bo-notebook.mjs capture <output-directory> [variant] | recheck <output-directory> | review <attempt-directory> | review-recheck <attempt-directory>');
}

if (command === 'review') {
	const { decision, fixtureValidation, navigation, stop } = await reviewNotebookEvidence(resolve(path));
	console.log(JSON.stringify({ decision, fixtureValidation, navigation, stop }, null, 2));
} else if (command === 'review-recheck') {
	const { original, recheck } = await reviewNotebookRecheck(resolve(path));
	console.log(JSON.stringify({
		original: original.decision, recheck: recheck.outcome, navigation: recheck.navigation,
		fixtureValidation: recheck.fixtureValidation
	}, null, 2));
} else {
	const [{ chromium }, { startBusinessOutcomeNotebook }] = await Promise.all([
		import('playwright'), import('./fixtures/business-outcome-notebook.mjs')
	]);
	const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
	const browser = await chromium.launch();
	try {
		const variants = command === 'recheck' ? ['missing'] :
			variant ? [variant] : ['healthy', 'missing', 'duplicate', 'unavailable'];
		for (const item of variants) {
			const app = await startBusinessOutcomeNotebook({ variant: item });
			try {
				const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
				try {
					page.setDefaultTimeout(8000);
					console.log(await saveNotebookEvidence(page, {
						app, outputDirectory: resolve(path), buildSha, writeAllowed: true, recheckMissing: command === 'recheck'
					}));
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
