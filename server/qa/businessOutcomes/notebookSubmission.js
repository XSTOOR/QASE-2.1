import { open, readFile } from 'node:fs/promises';
import { formOutcomeObserver } from '../formOutcome.js';
import { checkNotebookRows } from './verdict.js';
import { notebook, resolveNotebookTarget } from './notebookTargets.js';

function blocked(reason, message, status = null) {
	return Object.assign(new Error(message), { verdict: 'blocked', reason, status });
}

async function readNotebookView(page, { timeout, captureIncomplete = false, expectedAccount, profile = notebook } = {}) {
	let settled = true;
	try {
		await page.locator(profile.list + '[data-ready="true"][data-complete="true"][aria-busy="false"], ' + profile.unavailable + ':visible')
			.waitFor({ state: 'attached', timeout });
	} catch (error) {
		if (!captureIncomplete || error.name !== 'TimeoutError') throw error;
		settled = false;
	}
	return page.evaluate(({ settled, expectedAccount, profile }) => {
		const account = document.querySelector(profile.account);
		const list = document.querySelector(profile.list);
		if (!list) return null;
		const banner = document.querySelector(profile.receipt);
		const visible = node => node?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ?? false;
		const alias = visible(account) ? account.innerText.match(/^Signed in as (\S+)$/)?.[1] ?? null : null;
		const receiptText = visible(banner) ? banner.innerText.trim().replace(/\s+/g, ' ') : null;
		if (expectedAccount && alias !== expectedAccount) {
			return { list: { account: alias, documentId: null, ready: false, complete: false, rows: [] }, receiptText };
		}
		const rows = [...list.querySelectorAll('li')].filter(visible).map(row => {
			const title = row.querySelector(profile.rowTitle);
			if (!visible(title) || !row.innerText.endsWith('Reference ' + row.dataset.reference)) {
				throw new Error('The notebook row could not be read.');
			}
			return { reference: row.dataset.reference, label: title.innerText };
		});
		return {
			list: {
				account: alias,
				documentId: list.closest('[data-document-id]')?.dataset.documentId ?? null,
				ready: settled && list.dataset.ready === 'true' && list.getAttribute('aria-busy') === 'false',
				complete: visible(list) && list.dataset.complete === 'true' && rows.length === list.children.length,
				rows
			},
			receiptText
		};
	}, { settled, expectedAccount, profile });
}

export async function readNotebookList(page) {
	return (await readNotebookView(page))?.list ?? null;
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
export async function submitNotebookNote(page, { url, account, label, attemptPath, writeAllowed, saveArtifact, captureBefore, authorizeWrite }) {
	if (writeAllowed !== true) throw blocked('write_not_authorized', 'The notebook write requires explicit authorization.');
	const { target, profile } = resolveNotebookTarget(url);
	const alias = account?.alias;
	if (!['A', 'B'].includes(alias)) throw blocked('account_unverified', 'Expected an approved notebook account.');
	if (typeof label !== 'string' || !/\S/u.test(label) || Array.from(label).length > 100) {
		throw new Error('Expected a nonblank notebook title of at most 100 characters.');
	}
	await reserveAttempt(attemptPath, target.origin, alias);

	const endpoint = target.origin + profile.createPath;
	const noteRoute = url => url.origin === target.origin && url.pathname === profile.createPath;
	let permitted = false;
	let acceptedRequest;
	const dispatched = Promise.withResolvers();
	let createRequests = 0;
	async function guardCreate(route) {
		const request = route.request();
		if (request.method() !== 'POST') return route.fallback();
		createRequests++;
		let payload;
		try { payload = request.postDataJSON(); } catch { return route.abort(); }
		if (!permitted || acceptedRequest || request.url() !== endpoint || request.isNavigationRequest() ||
			request.frame() !== page.mainFrame() || page.url() !== target.href || payload?.title !== label) {
			return route.abort();
		}
		acceptedRequest = request;
		dispatched.resolve(request);
		// Chromium can silently resend a POST on a reused connection after a socket reset.
		// Forward the browser's exact request once and deliver only the server's response.
		let response;
		try {
			response = await route.fetch({
				headers: { ...request.headers(), 'x-notebook-account': alias },
				maxRetries: 0, maxRedirects: 0, timeout: 7000
			});
		} catch {
			if (!page.isClosed()) await route.abort('failed');
			return;
		}
		try {
			if (page.isClosed()) return;
			if (response.status() >= 300 && response.status() < 400) await route.abort('failed');
			else await route.fulfill({ response });
		} finally {
			await response.dispose();
		}
	}
	// This dedicated page must keep rejecting delayed POSTs even after this function returns.
	await page.route(noteRoute, guardCreate);
	let button;
	try {
		await page.goto(target.href);
		if (page.url() === target.origin + profile.loginPath) {
			await page.getByLabel('Email').fill(account.email);
			await page.getByLabel('Password').fill(account.password);
			await page.getByRole('button', { name: 'Sign in' }).click();
			await page.waitForURL(target.href);
		}
		async function authorizedView() {
			if (page.url() !== target.href) throw new Error('The notebook opened an unexpected page.');
			const view = (await readNotebookView(page, { expectedAccount: alias, captureIncomplete: true, profile }))?.list;
			if (view?.account !== alias) {
				const error = blocked('account_unverified', 'The notebook account or starting list could not be verified.');
				error.blockedView = view;
				throw error;
			}
			if (!view.ready || !view.complete || !view.documentId || view.rows.some(row => row.label === label)) {
				throw Object.assign(new Error('The starting list could not be verified.'), {
					verdict: 'inconclusive', blockedView: view
				});
			}
			return view;
		}
		const before = await authorizedView();
		await captureBefore?.(before);
		const form = page.locator(profile.form);
		const action = await form.evaluate(node => ({ url: node.action, method: node.method }));
		if (action.url !== endpoint || action.method !== 'post') throw new Error('Unexpected notebook form action.');
		const title = form.getByLabel(profile.titleLabel);
		if (await title.inputValue() !== '') throw new Error('Expected an empty note title field.');
		button = await form.getByRole('button', { name: profile.submitLabel }).elementHandle();
		const observer = formOutcomeObserver(page, saveArtifact, { path: profile.path, form: 1 });
		await observer.observe(button, () => button.click());
		const validation = observer.outcomes[0]?.validation;
		if (!validation || createRequests !== 0) throw new Error('The blank submission did not stop at browser validation.');
		const previousReceipt = await page.locator(profile.receipt).innerText();
		await title.fill(label);
		const current = await authorizedView();
		if (current.documentId !== before.documentId) throw new Error('The notebook document changed before submission.');
		if (authorizeWrite && !await authorizeWrite()) {
			throw blocked('write_not_authorized', 'The notebook write approval could not be revalidated.');
		}

		// The reservation survives a failed connection, partial body or browser shutdown.
		// The page guard outlives this function. Capture can still observe late
		// retries while taking screenshots, even when the server saw one POST.
		const unknown = (status = null) => ({
			before, get createRequests() { return createRequests; }, state: 'unknown', status, record: { id: null, title: null },
			outcome: { validation }, receipt: null, afterSave: null, savedRow: null
		});
		let timer;
		const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 8000); });
		async function observeCreate() {
			await observer.observe(button, () => button.click());
			const request = await dispatched.promise;
			const response = await request.response();
			if (!response) return null;
			const status = response.status();
			if (status === 401 || status === 403) {
				throw blocked('account_unverified', 'The notebook session no longer authorizes this save.', status);
			}
			const body = status === 201 ? await response.json().catch(() => null) : null;
			return { status, body };
		}
		let response;
		permitted = true;
		try {
			response = await Promise.race([observeCreate(), deadline]);
		} catch (error) {
			if (!acceptedRequest || !page.isClosed() || error.verdict) throw error;
		} finally {
			permitted = false;
			clearTimeout(timer);
		}
		if (createRequests !== 1) {
			throw Object.assign(new Error('Expected exactly one notebook create.'), {
				verdict: 'inconclusive', reason: createRequests > 1 ? 'repeat_write_blocked' : 'submission_unverified',
				createRequests, status: response?.status ?? null
			});
		}
		if (!acceptedRequest) throw new Error('The notebook create was refused before dispatch.');
		if (!response?.body?.id || typeof response.body.title !== 'string') return unknown(response?.status);
		const { id, title: savedTitle } = response.body;
		const outcome = observer.outcomes[0];
		const view = page.url() === target.href
			? await readNotebookView(page, { expectedAccount: alias, captureIncomplete: true, profile }) : null;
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
		if (receipt?.fresh && receipt.reference === id && savedTitle === label &&
			!before.rows.some(row => row.reference === id) &&
			afterSave?.account === alias && afterSave.documentId === before.documentId &&
			afterSave.ready && afterSave.complete && !checkNotebookRows(afterSave, id, label, 'afterSave')) {
			savedRow = afterSave.rows.find(row => row.reference === id);
		}
		return {
			before, get createRequests() { return createRequests; }, state: 'responded', status: response.status,
			record: { id, title: savedTitle }, outcome, receipt, afterSave, savedRow
		};
	} finally {
		permitted = false;
		if (!page.isClosed()) await button?.dispose();
	}
}

async function readOnlyVisit(page, target, profile, expectedAccount, timeoutMs, { recovery = false } = {}) {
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
			const options = { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - performance.now()) };
			const response = recovery ? await page.goto(target.href, options) : await page.reload(options);
			navigation.method = response?.request().method() ?? null;
			navigation.status = response?.status() ?? null;
			if (navigation.method === 'GET' && response.ok() && page.url() === target.href) {
				view = await readNotebookView(page, {
					timeout: Math.max(1, deadline - performance.now()), captureIncomplete: true, expectedAccount, profile
				});
			} else if (page.url() === target.origin + profile.loginPath || [401, 403].includes(navigation.status)) {
				navigation.issue = 'account_unverified';
				view = { list: { account: null, documentId: null, ready: false, complete: false, rows: [] } };
			} else {
				navigation.issue = 'reload_unverified';
			}
		} catch (error) {
			if (error.name !== 'TimeoutError') throw error;
			navigation.issue = 'reload_timeout';
		}
		if (blockedWrites) navigation.issue = 'reload_write_blocked';
		if (!view && !navigation.issue) navigation.issue = 'list_unavailable';
		return { navigation, list: blockedWrites ? null : view?.list ?? null };
	} finally {
		if (!recovery && !page.isClosed()) await page.unroute('**/*', allowRead);
	}
}

/** Refresh a verified save in its existing browser session and capture the visible list. */
export async function reloadNotebookAfterSave(page, { url, save, timeoutMs = 8000 }) {
	const { target, profile } = resolveNotebookTarget(url);
	if (!save?.savedRow || page.url() !== target.href) {
		throw new Error('Reload requires an immediate save match on the approved notebook page.');
	}
	const { navigation, list } = await readOnlyVisit(page, target, profile, save.before.account, timeoutMs);
	return { navigation, afterReload: list };
}

/** Recovery can inspect the list, never recover a lost receipt or repeat a submission. */
export async function inspectNotebookAttempt(page, { url, account, attemptPath, timeoutMs = 8000 }) {
	const { target, profile } = resolveNotebookTarget(url);
	const marker = JSON.parse(await readFile(attemptPath, 'utf8'));
	if (marker?.caseId !== 'BO-001' || marker.state !== 'reserved' || marker.origin !== target.origin ||
		!marker.account || marker.account !== account?.alias) {
		throw new Error('The reserved notebook attempt does not match this account and origin.');
	}
	const visit = await readOnlyVisit(page, target, profile, marker.account, timeoutMs, { recovery: true });
	if (visit.list && visit.list.account !== marker.account) {
		throw blocked('account_unverified', 'The reserved notebook account is no longer active.');
	}
	return visit;
}
