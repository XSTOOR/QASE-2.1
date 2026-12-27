function isTimeout(error) {
	const code = error?.cause?.code ?? error?.code;
	return error?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code);
}

/** Retries only a timed-out read. Both the first read and retry share a deadline. */
export async function readLink({ run, deadline = Infinity, signal, timeoutMs, retry = false }) {
	let attempts = 0;
	let result;
	while (attempts < (retry ? 2 : 1)) {
		const ms = Math.floor(Math.min(timeoutMs, deadline - Date.now()));
		if (ms <= 0 || signal?.aborted) break;
		attempts++;
		const timeout = AbortSignal.timeout(ms);
		const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
		let onAbort;
		try {
			const cancelled = new Promise((_, reject) => {
				onAbort = () => reject(requestSignal.reason);
				requestSignal.addEventListener('abort', onAbort, { once: true });
				if (requestSignal.aborted) onAbort();
			});
			const response = await Promise.race([Promise.resolve().then(() => run(requestSignal)), cancelled]);
			return { ...response, attempts };
		} catch (error) {
			result = { error: String(error?.cause?.code ?? error?.message ?? error).slice(0, 80), attempts };
			if (signal?.aborted || (!timeout.aborted && !isTimeout(error))) break;
		} finally {
			requestSignal.removeEventListener('abort', onAbort);
		}
	}
	return result ?? { error: 'Link check reached its deadline or was stopped', attempts };
}
