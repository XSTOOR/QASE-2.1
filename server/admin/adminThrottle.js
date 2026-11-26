import { createHash } from 'node:crypto';

/**
 * Admin-plane login throttle (#21519).
 *
 * Pattern of server/authThrottle.js but stricter per the admin spec:
 * 10/IP per 15 minutes, 5/account per 15 minutes.
 */

export function adminThrottleKey(value) {
	return createHash('sha256').update(String(value)).digest('hex');
}

const WINDOW_MS = 15 * 60_000;
const MAX_KEYS = 10_000;

export const ADMIN_IP_LOGIN_LIMIT = 10;
export const ADMIN_ACCOUNT_LOGIN_LIMIT = 5;

export function createAdminThrottle({ now = Date.now } = {}) {
	const windows = new Map();
	const sweep = time => {
		for (const [id, entry] of windows) {
			if (entry.expires <= time) windows.delete(id);
		}
	};
	return (key, limit) => {
		const time = now();
		sweep(time);
		if (!windows.has(key)) {
			if (windows.size >= MAX_KEYS) {
				let toEvict = windows.size - MAX_KEYS + 1;
				for (const id of windows.keys()) {
					if (toEvict-- <= 0) break;
					windows.delete(id);
				}
			}
			windows.set(key, { count: 0, expires: time + WINDOW_MS });
		}
		return ++windows.get(key).count <= limit;
	};
}
