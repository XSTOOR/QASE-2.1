import { createHmac, randomBytes, randomInt } from 'node:crypto';

/**
 * RFC 6238 TOTP + admin recovery codes (Phase 1 of the admin control plane).
 *
 * Pure functions only — persistence and attempt accounting live in the admin
 * auth service. No new dependency: everything is node:crypto.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Default TOTP parameters (RFC 6238 defaults; SHA1, 6 digits, 30s step). */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Accepted clock-skew window, in steps, on either side of "now". */
export const TOTP_WINDOW = 1;

// Recovery codes (#21519): same shape as the user-plane codes — 12 characters
// over the unambiguous alphabet, formatted XXXX-XXXX-XXXX (~60 bits).
const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ADMIN_RECOVERY_CODE_COUNT = 10;

export function generateTotpSecret(bytes = 20) {
	const buffer = randomBytes(bytes);
	let encoded = '';
	for (let index = 0; index < buffer.length; index += 1) {
		encoded += BASE32_ALPHABET[buffer[index] >> 3];
		const low = ((buffer[index] & 0b111) << 2) | ((buffer[index + 1] ?? 0) >> 6);
		encoded += BASE32_ALPHABET[low];
	}
	// Trim the trailing partial group so the length is a multiple of 8 characters
	// without padding bits that some authenticators reject.
	return encoded.slice(0, Math.floor(buffer.length * 8 / 5));
}

export function base32Decode(text) {
	const clean = String(text ?? '').replace(/=+$/, '').toUpperCase().replace(/\s+/g, '');
	if (!/^[A-Z2-7]+$/.test(clean)) throw new Error('Invalid base32 secret.');
	let bits = 0;
	let value = 0;
	const bytes = [];
	for (const char of clean) {
		value = (value << 5) | BASE32_ALPHABET.indexOf(char);
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			bytes.push((value >> bits) & 0xff);
		}
	}
	return Buffer.from(bytes);
}

/** HOTP (RFC 4226) dynamic truncation over HMAC-SHA1. */
function hotp(keyBuffer, counter, digits = TOTP_DIGITS) {
	const counterBuffer = Buffer.alloc(8);
	counterBuffer.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
	counterBuffer.writeUInt32BE(counter % 2 ** 32, 4);
	const digest = createHmac('sha1', keyBuffer).update(counterBuffer).digest();
	const offset = digest[digest.length - 1] & 0x0f;
	const binary = ((digest[offset] & 0x7f) << 24)
		| (digest[offset + 1] << 16)
		| (digest[offset + 2] << 8)
		| digest[offset + 3];
	return String(binary % 10 ** digits).padStart(digits, '0');
}

/** TOTP code for an explicit epoch-second timestamp (test hook). */
export function totpAt(secret, epochSeconds, { step = TOTP_STEP_SECONDS, digits = TOTP_DIGITS } = {}) {
	return hotp(base32Decode(secret), Math.floor(epochSeconds / step), digits);
}

/**
 * Verify a submitted code against the secret with a ±window step skew.
 * Returns the matched step offset (-window..+window) or undefined.
 */
export function verifyTotp(secret, code, {
	step = TOTP_STEP_SECONDS,
	digits = TOTP_DIGITS,
	window = TOTP_WINDOW,
	now = () => Date.now()
} = {}) {
	if (typeof code !== 'string' || !/^\d{6,8}$/.test(code)) return undefined;
	const key = base32Decode(secret);
	const currentStep = Math.floor(now() / 1000 / step);
	for (let offset = -window; offset <= window; offset += 1) {
		const expected = hotp(key, currentStep + offset, digits);
		if (timingSafeEqualText(expected, code)) return offset;
	}
	return undefined;
}

function timingSafeEqualText(a, b) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
	return diff === 0;
}

/** otpauth:// URI for authenticator enrollment. */
export function otpauthUri({ secret, email, issuer = 'QASE Admin' }) {
	// Per the otpauth URI standard the label is "issuer:account" with a literal
	// colon; only the account name is percent-encoded.
	const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
	return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

export function newRecoveryCode() {
	let body = '';
	for (let index = 0; index < 12; index += 1) body += RECOVERY_CODE_ALPHABET[randomInt(RECOVERY_CODE_ALPHABET.length)];
	return `${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

export function normalizeRecoveryCode(value) {
	const compact = String(value ?? '').trim().toUpperCase().replace(/[\s-]+/g, '');
	if (!/^[A-Z0-9]{12}$/.test(compact)) return undefined;
	return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}`;
}
