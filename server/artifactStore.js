import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Phase 22 · persisted evidence artifacts.
 *
 * Every screenshot / video / console-log capture is stored under
 * `.qase/artifacts/<runId>/` with a JSON sidecar carrying the full
 * environment + EXECUTION LEVEL metadata, so no artifact can be mistaken
 * for real-device evidence unless it genuinely is:
 *
 *   { artifactId, type, capturedAt, sessionId, executionLevel,
 *     executionProvider, device, os, osVersion, browser, browserVersion,
 *     viewport, fileName, bytes, contentType }
 *
 * The label always comes from the run's RECORDED runtime facts
 * (session.executionLevel / runtimeFacts.executionLevel), never from the
 * level the user requested.
 */

const ARTIFACT_ROOT = () => path.resolve(process.env.QASE_ARTIFACT_DIR || path.join(process.cwd(), '.qase', 'artifacts'));

const TYPE_BY_EXTENSION = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	webm: 'video/webm',
	mp4: 'video/mp4',
	json: 'application/json',
	txt: 'text/plain',
	log: 'text/plain'
};

function safeId(id) {
	// Session ids are server-generated UUIDs; reject anything path-like.
	return typeof id === 'string' && id !== '.' && id !== '..' && /^[A-Za-z0-9-_.]+$/.test(id) ? id : null;
}

/**
 * Phase 3 (#24591): provenance values that participate in file naming
 * (checkId, projectId, executionId, deviceProfile) are free-form but must be
 * path-safe. The basename + charset strip mirrors the fileName guard: anything
 * that could act as a path fragment is rejected outright (returns null → field
 * omitted).
 */
function safeMetaText(value) {
	if (typeof value !== 'string') return null;
	const text = value.trim().slice(0, 300);
	if (!text || text === '.' || text === '..') return null;
	// Phase 4.3: checkId is a SCOPED identifier (e.g. "navigation:/help",
	// "layout:/mixed:desktop-layout", "NAV-003") — never a file path. The old
	// path.basename() call silently truncated "navigation:/help" to "help",
	// breaking the check→evidence association the Results UI relies on.
	// Scoped ids keep their slash; traversal-shaped values (any ".." segment
	// or backslashes) are still rejected. The value never reaches the
	// filesystem — fileName keeps its own basename guard.
	if (text.includes('..') || text.includes('\\') || /[\u0000-\u001f]/.test(text)) return null;
	return text;
}

/** Path-shaped meta (projectId, executionId, deviceProfile): basename-safe. */
function safeMetaPathText(value) {
	if (typeof value !== 'string') return null;
	const stripped = path.basename(value.trim());
	if (!stripped || stripped === '.' || stripped === '..') return null;
	const text = stripped.slice(0, 300);
	if (/[\\/]/.test(text) || /[\u0000-\u001f]/.test(text)) return null;
	return text;
}

/**
 * Phase 3 (#24591): a page URL is metadata ONLY — it never names a file, so
 * path separators must survive. The guard rejects traversal segments and
 * control characters while keeping the meaningful URL text intact.
 */
function safeMetaUrl(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim().slice(0, 2000);
	if (!trimmed) return null;
	if (trimmed.split(/[\\/]/).some(segment => segment === '..')) return null;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f]/.test(trimmed)) return null;
	return trimmed;
}

/** Stamps honest execution metadata from the session's recorded state. */
	export function executionMetadataFor(session, bridgeExecution = null) {
	const recorded = session?.runtimeFacts?.executionLevel
		?? session?.executionLevel
		?? bridgeExecution?.level
		?? null;
	const provider = session?.runtimeFacts?.provider
		?? session?.executionProviderActual
		?? bridgeExecution?.provider
		?? null;
	// RT5 (#14757): the engine actually launched also travels with the stamp.
	const launchedEngineId = session?.runtimeFacts?.launchedEngineId
		?? bridgeExecution?.launchedEngineId
		?? null;
	return { executionLevel: recorded, executionProvider: provider, launchedEngineId };
}

export function createArtifactStore({ root = ARTIFACT_ROOT, now = () => Date.now() } = {}) {
	// RT5 (#14757): root is resolved ONCE at store creation (a literal path
	// or a factory function) — the store then owns a fixed root, so multiple
	// stores in one process stay isolated and every operation targets the
	// same directory. (Previously the injected root was silently ignored and
	// all stores shared the cwd default — tests passed only via accidental
	// accumulation across runs.)
	const resolvedRoot = typeof root === 'function' ? root() : root;
	const directoryFor = (sessionId) => path.join(resolvedRoot, sessionId);
	function writeSidecar(dir, meta) {
		const file = path.join(dir, `${meta.artifactId}.json`);
		const temporary = `${file}.${crypto.randomUUID()}.tmp`;
		try {
			fs.writeFileSync(temporary, JSON.stringify(meta, null, 2), { flag: 'wx', mode: 0o600 });
			fs.renameSync(temporary, file);
		} finally {
			fs.rmSync(temporary, { force: true });
		}
	}

	function readSidecar(dir, artifactId) {
		const sidecarPath = path.join(dir, `${artifactId}.json`);
		if (!fs.existsSync(sidecarPath)) return null;
		try {
			const meta = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
			if (meta?.artifactId !== artifactId || meta.sessionId !== path.basename(dir)
				|| typeof meta.fileName !== 'string' || !meta.fileName
				|| path.basename(meta.fileName) !== meta.fileName || /[\\/]/.test(meta.fileName)
				|| ['.', '..'].includes(meta.fileName) || typeof meta.contentType !== 'string'
				|| !Number.isFinite(meta.bytes) || typeof meta.capturedAt !== 'string') return null;
			return meta;
		} catch {
			return null;
		}
	}

function guessContentType(fileName) {
	const ext = fileName.split('.').pop()?.toLowerCase();
	return TYPE_BY_EXTENSION[ext] ?? 'application/octet-stream';
}

/**
 * P14-2 (#25129): integrity digest of the stored bytes. Computed once at save
 * time and persisted in the sidecar; `get()` recomputes and compares so a
 * tampered/mismatched file is reported honestly instead of served.
 */
function digestOf(buffer) {
	return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * P14-2 (#25129): magic-byte sniff for the image types the platform actually
 * produces (png/jpeg only — no new dependencies, no broad sniffing). Returns
 * a corrected content type when the extension claims an image the bytes are
 * not, or null when the bytes look like no image at all. Used to validate,
 * never to invent: a non-image file keeps its extension-based type.
 */
function sniffImageType(buffer) {
	if (Buffer.isBuffer(buffer) && buffer.length >= 4) {
		// PNG: 89 50 4E 47 0D 0A 1A 0A
		if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
		// JPEG: FF D8 FF
		if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
	}
	return null;
}

/**
 * P14-2 (#25129): validates extension-claimed image bytes against their magic
 * bytes. Returns the honest content type: the sniffed type when the bytes are
 * a real image, the extension-based type otherwise (a .png artifact whose
 * bytes are actually a JPEG reports image/jpeg — never silently wrong).
 */
function honestImageContentType(buffer, fileName, extensionType) {
	const sniffed = sniffImageType(buffer);
	if (!sniffed) return extensionType; // not an image at all — keep the recorded type
	if (extensionType === 'image/png' || extensionType === 'image/jpeg') {
		// The artifact is declared an image; the bytes must be one too.
		return sniffed;
	}
	// Extension says non-image but the bytes are a real image — report the image.
	return sniffed;
}

/** Read-side integrity verdict shared by get() and the integrity check. */
function integrityOf(bytes, meta) {
	if (!meta.integrity?.sha256) return { verified: false, reason: 'missing-digest' };
	if (typeof meta.integrity.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(meta.integrity.sha256)) {
		return { verified: false, reason: 'invalid-digest' };
	}
	if (digestOf(bytes) === meta.integrity.sha256) return { verified: true, reason: null };
	return { verified: false, reason: 'checksum-mismatch' };
}

	return {
		/**
		 * Stores one artifact for a run and stamps execution metadata.
		 * `bytes` may be a Buffer or base64 string (data: URLs tolerated).
		 * Phase 3 (#24591): optional provenance fields — checkId, projectId,
		 * executionId, scrollPosition, deviceProfile, url. Each is stamped onto
		 * the sidecar ONLY when provided; absent fields are never emitted, so
		 * all new saves carry the integrity digest even without optional fields.
		 */
		save(session, { type, fileName, bytes, environment = null, bridgeExecution = null, label = null,
			checkId = null, projectId = null, executionId = null, scrollPosition = null, deviceProfile = null, url = null,
			viewport = null, controlIndex = null }) {
			const sessionId = safeId(session?.id);
			if (!sessionId) throw new Error('A valid session id is required.');
			if (!bytes || (Buffer.isBuffer(bytes) && bytes.length === 0)) {
				throw new Error('Artifact bytes are required.');
			}
			const dir = directoryFor(sessionId);
			fs.mkdirSync(dir, { recursive: true });

			let artifactId;
			do { artifactId = `ART-${crypto.randomBytes(4).toString('hex').toUpperCase()}`; }
			while (fs.existsSync(path.join(dir, `${artifactId}.json`)));
			const safeName = path.basename(fileName ?? `artifact-${artifactId}`);
			const storedName = `${artifactId}-${safeName}`;
			const buffer = Buffer.isBuffer(bytes)
				? bytes
				: Buffer.from(String(bytes).replace(/^data:[^,]*,/, ''), 'base64');
			fs.writeFileSync(path.join(dir, storedName), buffer, { flag: 'wx', mode: 0o600 });

			const env = environment ?? session?.environmentSnapshot ?? null;
			const execution = executionMetadataFor(session, bridgeExecution);
			const meta = {
				artifactId,
				type: type ?? 'screenshot',
				label: label ?? null,
				fileName: storedName,
				originalFileName: safeName,
				bytes: buffer.length,
				contentType: honestImageContentType(buffer, safeName, guessContentType(safeName)),
				// P14-2 (#25129): persisted integrity digest — verified on every
				// read; additive so legacy sidecars without it stay readable
				// (their reads report unverified, never fabricated as clean).
				integrity: { algorithm: 'sha256', sha256: digestOf(buffer) },
				capturedAt: new Date(now()).toISOString(),
				sessionId,
				environmentId: env?.envId ?? null,
				device: env?.device ?? env?.deviceLabel ?? null,
				os: env?.os ?? env?.platform ?? null,
				osVersion: env?.osVersion ?? null,
				// RT5 (#14757, reviewer WARN fix): browser identity prefers the
				// RUNTIME-DETECTED truth (branded binary actually launched +
				// its detected version, and the engine that ran) over the
				// catalog/environment snapshot label — an artifact must state
				// what really executed, not what was requested.
				browser: session?.runtimeFacts?.brandedBinary?.brand ?? env?.browser ?? null,
				browserVersion: session?.runtimeFacts?.brandedBinary?.detectedVersion ?? env?.browserVersion ?? null,
				launchedEngine: session?.runtimeFacts?.launchedEngineId ?? execution.launchedEngineId ?? null,
				observedUserAgent: session?.runtimeFacts?.userAgent ?? null,
				viewport: viewport ?? session?.runtimeFacts?.viewport ?? env?.screenResolution ?? null,
				// Phase 4.3: checkId is validated by safeMetaText in the provenance
				// block below — an invalid id (traversal, backslash, control chars)
				// must be omitted from BOTH the in-memory meta and the disk sidecar
				// (the raw spread here previously overwrote the sanitized value).
				...(checkId && safeMetaText(checkId) ? { checkId: safeMetaText(checkId) } : {}),
				...(checkId && Number.isInteger(controlIndex) && controlIndex >= 0 ? { controlIndex } : {}),
				executionLevel: execution.executionLevel,
				executionProvider: execution.executionProvider,
				// Phase D3: attestation travels with the evidence so every
				// artifact header can show device/OS/browser/runtime session.
				...(session?.runtimeFacts?.attestation ? { attestation: session.runtimeFacts.attestation } : {}),
				...((session?.deviceSessionId ?? session?.runtimeFacts?.runtimeSessionId) ? {
					runtimeSessionId: session?.deviceSessionId ?? session?.runtimeFacts?.runtimeSessionId
				} : {}),
				// Evidence header line: "<EXEC TYPE> · device · OS · browser · Runtime RT-XXXX"
				evidenceHeader: [
					execution.executionLevel === 'REAL_DEVICE' ? 'REAL DEVICE'
						: execution.executionLevel === 'VIRTUAL_DEVICE' ? 'VIRTUAL DEVICE'
						: execution.executionLevel === 'SIMULATED' ? 'SIMULATED' : null,
					env?.device ?? env?.deviceLabel ?? null,
					[env?.os ?? env?.platform, env?.osVersion].filter(Boolean).join(' ') || null,
					[env?.browser, env?.browserVersion].filter(Boolean).join(' ') || null,
					(session?.deviceSessionId ?? session?.runtimeFacts?.runtimeSessionId)
						? `Runtime ${session?.deviceSessionId ?? session?.runtimeFacts?.runtimeSessionId}` : null
				].filter(Boolean).join(' · ') || null,
				...((session?.permissionScenario ?? env?.permissionScenario) ? {
					permissionScenario: session?.permissionScenario ?? env?.permissionScenario
				} : {}),
				// Phase 3 (#24591): evidence provenance. checkId is sanitized
				// through the same basename guard that protects fileName, so a
				// hostile id can never traverse paths even when it names files.
				// A guard that rejects emits NO key (not key:null) — the sidecar
				// shape stays strictly additive.
				...((checkId && safeMetaText(checkId)) ? { checkId: safeMetaText(checkId) } : {}),
				...((projectId && safeMetaPathText(projectId)) ? { projectId: safeMetaPathText(projectId) } : {}),
				...((executionId && safeMetaPathText(executionId)) ? { executionId: safeMetaPathText(executionId) } : {}),
				...((deviceProfile && safeMetaPathText(deviceProfile)) ? { deviceProfile: safeMetaPathText(deviceProfile) } : {}),
				...((url && safeMetaUrl(url)) ? { url: safeMetaUrl(url) } : {}),
				// scrollPosition is a plain geometry object ({scrollTop, ...});
				// stored as-is (JSON-safe by construction from page.evaluate).
				...(scrollPosition && typeof scrollPosition === 'object' ? { scrollPosition } : {}),
				// Upstream (Dec-16 integration): controlIndex only when a
				// non-negative integer is given (guarded at the call site too).
				...(Number.isInteger(controlIndex) && controlIndex >= 0 ? { controlIndex } : {})
			};
			writeSidecar(dir, meta);
			return meta;
		},

		/** Lists a run's artifacts (metadata only, newest first). */
		list(sessionId) {
			const id = safeId(sessionId);
			if (!id) return [];
			const dir = directoryFor(id);
			if (!fs.existsSync(dir)) return [];
			return fs.readdirSync(dir)
				.filter(name => /^ART-[A-F0-9]{8}\.json$/.test(name))
				.map(name => readSidecar(dir, name.slice(0, -5)))
				.filter(Boolean)
				.sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)));
		},

		/** Returns { meta, bytes } or null when unknown. */
		get(sessionId, artifactId) {
			const id = safeId(sessionId);
			const art = safeId(artifactId);
			if (!id || !art) return null;
			const dir = directoryFor(id);
			const meta = readSidecar(dir, art);
			if (!meta) return null;
			const filePath = path.join(dir, meta.fileName);
			if (!fs.existsSync(filePath)) return null;
			const bytes = fs.readFileSync(filePath);
			const integrity = integrityOf(bytes, meta);
			if (!integrity.verified) {
				const failure = new Error(`Artifact integrity failure (${integrity.reason}) for ${art}.`);
				failure.code = 'QASE_ARTIFACT_INTEGRITY';
				failure.artifactId = art;
				failure.sessionId = id;
				failure.reason = integrity.reason;
				throw failure;
			}
			return { meta, bytes };
		},

		/**
		 * P14-2 (#25129): read with an explicit integrity verdict instead of a
		 * throw — used by listing/reporting surfaces that must not explode on
		 * a tampered file. Returns { meta, bytes, integrity } or null when
		 * unknown; integrity.verified is false (with reason) for a mismatch.
		 */
		getWithIntegrity(sessionId, artifactId) {
			const id = safeId(sessionId);
			const art = safeId(artifactId);
			if (!id || !art) return null;
			const dir = directoryFor(id);
			const meta = readSidecar(dir, art);
			if (!meta) return null;
			const filePath = path.join(dir, meta.fileName);
			if (!fs.existsSync(filePath)) return null;
			const bytes = fs.readFileSync(filePath);
			return { meta, bytes, integrity: integrityOf(bytes, meta) };
		},

		/** Removes an uncommitted artifact after a failed run update. */
		remove(sessionId, artifactId) {
			if (!safeId(sessionId) || !safeId(artifactId)) return;
			const dir = directoryFor(sessionId);
			const meta = readSidecar(dir, artifactId);
			if (!meta) return;
			fs.rmSync(path.join(dir, `${artifactId}.json`), { force: true });
			fs.rmSync(path.join(dir, meta.fileName), { force: true });
		},

		/** Removes every artifact for a run (used on run deletion). */
		removeAll(sessionId) {
			const id = safeId(sessionId);
			if (!id) return false;
			const dir = directoryFor(id);
			if (!fs.existsSync(dir)) return false;
			fs.rmSync(dir, { recursive: true, force: true });
			return true;
		}
	};
}

/**
 * Phase 3 (#24591): before/after evidence pairs for fix verification.
 * Stores two REAL screenshots — `${checkId}-before.png` and
 * `${checkId}-after.png` — through the normal save path, so both carry full
 * sidecar provenance (checkId, browser, viewport, execution stamps) plus the
 * supplied meta. No placeholder buffers: empty or missing bytes throw, and a
 * failed second save removes the first half so no orphaned half-pairs remain.
 */
export function saveEvidencePair(store, session, { checkId, before, after, label = null, ...meta } = {}) {
	const id = safeMetaText(checkId);
	if (!id) throw new Error('A valid check id is required for an evidence pair.');
	if (!before || (Buffer.isBuffer(before) && before.length === 0)) throw new Error('The before screenshot bytes are required.');
	const beforeMeta = store.save(session, { type: 'screenshot', fileName: `${id}-before.png`, bytes: before, label, checkId: id, ...meta });
	try {
		if (!after || (Buffer.isBuffer(after) && after.length === 0)) throw new Error('The after screenshot bytes are required.');
		const afterMeta = store.save(session, { type: 'screenshot', fileName: `${id}-after.png`, bytes: after, label, checkId: id, ...meta });
		return { before: beforeMeta, after: afterMeta };
	} catch (error) {
		// Never leave an orphaned before-half standing in for a pair.
		try { store.remove(session?.id, beforeMeta.artifactId); } catch { /* best effort */ }
		throw error;
	}
}
