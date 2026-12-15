/**
 * Overlap checks in the page audit: real overlaps are reported; a fixed header
 * over content that has scrolled beneath it (design) is not.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { pageAudit } from './pageAudit.js';

const page = (bodyPadding, headerBackground = '#111') => `<!doctype html><html lang="en"><head><title>T</title><style>
	body{margin:0;font:16px sans-serif;padding-top:${bodyPadding}px}
	header{position:fixed;top:0;left:0;right:0;height:72px;background:${headerBackground};color:#fff;display:flex;align-items:center;padding:0 20px}
	main p{margin:0 20px 16px}</style></head><body><header><a href="/">Brand</a></header>
	<main><h1 style="margin:8px 20px">Build software with engineers</h1>${'<p>Paragraph of copy that is long enough to read.</p>'.repeat(80)}</main></body></html>`;

const underHeader = issues => issues.filter(issue => /hidden under the fixed header/.test(issue.title));

test('page audit: content hidden under a fixed header at the top is reported; scrolled-under content and a padded page are not', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		await tab.setContent(page(0));
		const broken = await tab.evaluate(pageAudit, {});
		assert.equal(underHeader(broken.issues ?? broken).length, 1, JSON.stringify((broken.issues ?? broken).map(issue => issue.title)));
		await tab.setContent(page(80));
		assert.equal(underHeader((await tab.evaluate(pageAudit, {})).issues ?? []).length, 0, 'content starts below the header');
		await tab.evaluate(() => window.scrollTo(0, 1500));
		const scrolled = await tab.evaluate(pageAudit, {});
		assert.equal(underHeader(scrolled.issues ?? scrolled).length, 0, 'content scrolled under a fixed header is design');
		assert.equal((scrolled.issues ?? scrolled).filter(issue => ['text_obscured', 'text_overlap', 'control_obscured'].includes(issue.kind)).length, 0, JSON.stringify((scrolled.issues ?? scrolled).map(issue => issue.title)));
		await tab.setContent(page(0, 'transparent'));
		assert.equal(underHeader((await tab.evaluate(pageAudit, {})).issues ?? []).length, 0, 'a see-through bar whose text does not land on the text below is design');
	} finally { await browser.close(); }
});
