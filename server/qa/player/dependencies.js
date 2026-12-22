import { open } from 'node:fs/promises';
import { candidate } from '../findings.js';

// Import an operator-provided advisory export for one deployment. Never infer
// dependencies from page text, guess version ranges or fetch metadata from a site.
const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(value) && value.length <= 100;
const packageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;

export function reviewDependencies(bundle, origin) {
	const packages = bundle?.lockfile?.packages;
	if (!origin || bundle?.origin !== origin || !packages || typeof packages !== 'object' || Array.isArray(packages) || !Array.isArray(bundle.advisories)) {
		throw new Error('Expected an origin-matched lockfile and advisory export.');
	}
	const installed = new Map();
	let unknown = 0;
	for (const [path, entry] of Object.entries(packages)) {
		if (!path || entry?.dev === true || entry?.link === true) continue;
		const name = entry?.name ?? path.split('node_modules/').at(-1);
		if (typeof name !== 'string' || !packageName.test(name) || name.length > 214 || !version(entry?.version)) { unknown++; continue; }
		if (!installed.has(name)) installed.set(name, new Set());
		installed.get(name).add(entry.version);
	}
	const matches = new Map();
	let tested = 0;
	for (const advisory of bundle.advisories) {
		if (advisory?.withdrawn) continue;
		if (!/^(CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$/i.test(advisory?.id) || !Array.isArray(advisory.affected)) { unknown++; continue; }
		for (const affected of advisory.affected) {
			const name = affected?.package?.name;
			if (affected?.package?.ecosystem !== 'npm' || !installed.has(name)) continue;
			if (!Array.isArray(affected.versions) || !affected.versions.length) { unknown++; continue; }
			const events = (affected.ranges ?? []).filter(range => ['SEMVER', 'ECOSYSTEM'].includes(range.type)).flatMap(range => range.events ?? []);
			// Multiple branches may have different fixes. Avoid recommending one arbitrarily.
			const fixed = events.length === 2 && events[0].introduced && version(events[1].fixed) ? events[1].fixed : undefined;
			for (const current of installed.get(name)) {
				tested++;
				if (!affected.versions.includes(current)) continue;
				const key = [name, current, advisory.id].join('|');
				if (matches.has(key)) continue;
				const range = fixed && version(events[0].introduced) ? ' from ' + events[0].introduced + ' to before ' + fixed : '';
				matches.set(key, candidate({
					source: 'detector', detector: 'inventory.advisory', category: 'security', severity: 'medium', confidence: 1,
					url: origin, title: name + '@' + current + ' is listed in ' + advisory.id,
					actual: 'The supplied lockfile lists this version. The supplied advisory explicitly includes it' + range + '. Deployment and reachability have not been verified.',
					expected: 'Use a dependency version outside the advisory’s affected versions.',
					evidence: 'Owner-provided npm lockfile and advisory ' + advisory.id + '.',
					fix: fixed ? 'Review the published fix in ' + fixed + ' and test a compatible upgrade.' : 'Consult the advisory for a compatible patched release.',
					data: { key }
				}));
			}
		}
	}
	return { candidates: [...matches.values()], tested, unknown };
}

export async function readDependencyReport(file, origin) {
	const handle = await open(file, 'r');
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid dependency export.');
		return reviewDependencies(JSON.parse(await handle.readFile('utf8')), origin);
	} finally { await handle.close(); }
}
