import { open } from 'node:fs/promises';
import { formOutcomeObserver } from '../formOutcome.js';
import { checkNotebookRows } from './verdict.js';

async function readNotebookView(page, { timeout, captureIncomplete = false } = {}) {
	let settled = true;
	try {
		await page.locator('#notes[data-ready="true"][data-complete="true"][aria-busy="false"], #notes-unavailable:visible')
			.waitFor({ state: 'attached', timeout });
	} catch (error) {
		if (!captureIncomplete || error.name !== 'TimeoutError') throw error;
		settled = false;
	}
	return page.evaluate(settled => {
		const account = document.querySelector('#notebook-account');
		const list = document.querySelector('#notes');
		if (!list) return null;
		const banner = document.querySelector('#note-receipt');
		const visible = node => node?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ?? false;
		const rows = [...list.querySelectorAll('li')].filter(visible).map(row => {
			const title = row.querySelector('.note-title');
			if (!visible(title) || !row.innerText.endsWith('Reference ' + row.dataset.reference)) {
				throw new Error('The notebook row could not be read.');
			}
			return { reference: row.dataset.reference, label: title.innerText };
		});
		return {
			list: {
				account: visible(account) ? account.innerText.match(/^Signed in as (\S+)$/)?.[1] ?? null : null,
				documentId: list.closest('[data-document-id]')?.dataset.documentId ?? null,
				ready: settled && list.dataset.ready === 'true' && list.getAttribute('aria-busy') === 'false',
				complete: visible(list) && list.dataset.complete === 'true' && rows.length === list.children.length,
				rows
			},
			receiptText: visible(banner) ? banner.innerText.trim().replace(/\s+/g, ' ') : null
		};
	}, settled);
}

export async function readNotebookList(page) {
	return (await readNotebookView(page))?.list ?? null;
}

function notebookTarget(url) {
	const target = new URL(url);
	if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port ||
		target.href !== target.origin + '/notes') {
		throw new Error('Expected the approved loopback notebook URL.');
	}
	return target;
}

async function reserveAttempt(attemptPath, origin, account) {
	const marker = await open(attemptPath, 'wx').catch(error => {
		if (error.code === 'EEXIST') throw new Error('The notebook attempt is already reserved.', { cause: error });
		throw error;
	});
	try {
		await marker.writeFile(JSON.stringify({ caseId: 'BO-001', origin, account, state: 'reserved' }) + '\n');
		await marker.sync();
	} finally {
		await marker.close();
	}
}

/** Use one browser page and the same attemptPath for every invocation of a logical attempt. */
export async function submitNotebookNote(page, { url, account, label, attemptPath, writeAllowed, saveArtifact }) {
	if (writeAllowed !== true) throw new Error('The notebook write requires explicit authorization.');
	const target = notebookTarget(url);
	if (typeof label !== 'string' || !/\S/u.test(label) || Array.from(label).length > 100) {
		throw new Error('Expected a nonblank notebook title of at most 100 characters.');
	}
	await reserveAttempt(attemptPath, target.origin, account.alias);

	const endpoint = target.origin + '/api/notes';
	let permitted = false;
	let acceptedRequest;
	let createRequests = 0;
	async function guardCreate(route) {
		const request = route.request();
		if (request.method() !== 'POST') return route.fallback();
		createRequests++;
		let payload;
		try { payload = request.postDataJSON(); } catch { return route.abort(); }
		if (!permitted || acceptedRequest || request.isNavigationRequest() ||
			request.frame() !== page.mainFrame() || page.url() !== target.href || payload?.title !== label) {
			return route.abort();
		}
		acceptedRequest = request;
		await route.continue();
	}
	await page.route(endpoint, guardCreate);
	let button;
	try {
		await page.goto(target.href);
		if (page.url() === target.origin + '/login') {
			await page.getByLabel('Email').fill(account.email);
			await page.getByLabel('Password').fill(account.password);
			await page.getByRole('button', { name: 'Sign in' }).click();
			await page.waitForURL(target.href);
		}
		async function authorizedView() {
			if (page.url() !== target.href) throw new Error('The notebook opened an unexpected page.');
			const view = await readNotebookList(page);
			if (view?.account !== account.alias || !view.ready || !view.complete || !view.documentId ||
				view.rows.some(row => row.label === label)) {
				throw new Error('The notebook account or starting list could not be verified.');
			}
			return view;
		}
		const before = await authorizedView();
		const form = page.locator('#add-note');
		const action = await form.evaluate(node => ({ url: node.action, method: node.method }));
		if (action.url !== endpoint || action.method !== 'post') throw new Error('Unexpected notebook form action.');
		const title = form.getByLabel('Note title');
		if (await title.inputValue() !== '') throw new Error('Expected an empty note title field.');
		button = await form.getByRole('button', { name: 'Add note' }).elementHandle();
		const observer = formOutcomeObserver(page, saveArtifact, { path: '/notes', form: 1 });
		await observer.observe(button, () => button.click());
		const validation = observer.outcomes[0]?.validation;
		if (!validation || createRequests !== 0) throw new Error('The blank submission did not stop at browser validation.');
		const previousReceipt = await page.locator('#note-receipt').innerText();
		await title.fill(label);
		const current = await authorizedView();
		if (current.documentId !== before.documentId) throw new Error('The notebook document changed before submission.');

		permitted = true;
		const [response] = await Promise.all([
			page.waitForResponse(candidate => candidate.request() === acceptedRequest, { timeout: 8000 }),
			observer.observe(button, () => button.click())
		]);
		if (createRequests !== 1) throw new Error('Expected exactly one notebook create.');
		const { id, title: savedTitle } = await response.json();
		const outcome = observer.outcomes[0];
		const view = page.url() === target.href ? await readNotebookView(page) : null;
		const afterSave = view?.list ?? null;
		const observedReceipt = outcome?.receipt;
		const receipt = view && observedReceipt?.kind === 'in-page' && observedReceipt.heading === view.receiptText
			? {
				reference: observedReceipt.reference,
				fresh: view.receiptText !== previousReceipt.trim().replace(/\s+/g, ' '),
				visible: true
			}
			: null;
		let savedRow = null;
		if (response.status() === 201 && receipt?.fresh && receipt.reference === id && savedTitle === label &&
			!before.rows.some(row => row.reference === id) &&
			afterSave?.account === account.alias && afterSave.documentId === before.documentId &&
			afterSave.ready && afterSave.complete && !checkNotebookRows(afterSave, id, label, 'afterSave')) {
			savedRow = afterSave.rows.find(row => row.reference === id);
		}
		return {
			before, createRequests, status: response.status(),
			record: { id, title: savedTitle }, outcome, receipt, afterSave, savedRow
		};
	} finally {
		try {
			await button?.dispose();
		} finally {
			if (!page.isClosed()) await page.unroute(endpoint, guardCreate);
		}
	}
}

/** Refresh a verified save in its existing browser session and capture the visible list. */
export async function reloadNotebookAfterSave(page, { url, save, timeoutMs = 8000 }) {
	const target = notebookTarget(url);
	if (!save?.savedRow || page.url() !== target.href) {
		throw new Error('Reload requires an immediate save match on the approved notebook page.');
	}
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError('Expected a positive reload timeout in milliseconds.');
	const deadline = performance.now() + timeoutMs;
	let blockedWrites = 0;
	async function allowRead(route) {
		if (['GET', 'HEAD'].includes(route.request().method())) return route.fallback();
		blockedWrites++;
		await route.abort();
	}
	const navigation = { method: null, status: null, issue: null };
	await page.route('**/*', allowRead);
	try {
		let view;
		try {
			const response = await page.reload({ waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - performance.now()) });
			navigation.method = response?.request().method() ?? null;
			navigation.status = response?.status() ?? null;
			if (navigation.method === 'GET' && response.ok() && page.url() === target.href) {
				view = await readNotebookView(page, {
					timeout: Math.max(1, deadline - performance.now()), captureIncomplete: true
				});
			} else {
				navigation.issue = 'reload_unverified';
			}
		} catch (error) {
			if (error.name !== 'TimeoutError') throw error;
			navigation.issue = 'reload_timeout';
		}
		if (blockedWrites) navigation.issue = 'reload_write_blocked';
		if (!view && !navigation.issue) navigation.issue = 'list_unavailable';
		return { navigation, afterReload: navigation.issue ? null : view.list };
	} finally {
		if (!page.isClosed()) await page.unroute('**/*', allowRead);
	}
}
