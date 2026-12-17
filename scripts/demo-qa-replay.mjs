import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runReadOnlyJourney } from '../server/qa/journeyReplay.js';

export async function demoSite() {
	const events = [];
	let mode = 'original';
	const server = createServer((req, res) => {
		events.push([req.method, req.url]);
		const label = mode === 'renamed' ? 'View details' : 'Details';
		const link = '<a href="/details">' + label + '</a>';
		const pages = {
			'/': '<header><a href="/catalog">Catalog</a></header>'
				+ (mode === 'footer-duplicate' ? '<footer><a href="/catalog">Catalog</a></footer>' : ''),
			'/catalog': '<h1>Catalog</h1><main>' + link + (mode === 'duplicate' ? link : '') + '</main>'
				+ (mode === 'write' ? '<script>fetch("/save",{method:"POST"}).catch(()=>{})</script>' : ''),
			'/details': '<h1>' + (mode === 'wrong' ? 'Different product' : 'Product details') + '</h1>'
		};
		res.writeHead(mode === 'unavailable' && req.url === '/' ? 503 : pages[req.url] ? 200 : 404, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
		res.end('<title>' + (req.url === '/details' ? 'Details' : 'Journey demo') + '</title><link rel="icon" href="data:,">' + (pages[req.url] ?? 'Missing'));
	});
	await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
	const spec = { start: 'http://127.0.0.1:' + server.address().port + '/', access: 'public-read-only', engine: 'firefox', device: 'desktop',
		steps: [
			{ id: 'catalog', label: 'Catalog', section: 'header', expected: '/catalog', heading: 'Catalog' },
			{ id: 'details', label: 'Details', section: 'main', expected: '/details', heading: 'Product details' }
		] };
	return { events, spec, setMode: value => { mode = value; }, close: () => server.close(),
		env: { NODE_ENV: 'development', QASE_ALLOW_PRIVATE_NETWORK: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } };
}

async function demo(dir) {
	await mkdir(dir, { recursive: true });
	const site = await demoSite();
	try {
		let saved;
		for (const name of ['record', 'replay', 'revised']) {
			const spec = structuredClone(site.spec);
			if (name === 'revised') {
				site.setMode('renamed');
				spec.steps[1].label = 'View details';
			}
			const start = site.events.length;
			const outcome = await runReadOnlyJourney({ spec, saved, env: site.env, save: async ({ runId, stepId, bytes }) => {
				const file = runId + '-' + stepId + '.jpg';
				await writeFile(join(dir, file), bytes, { flag: 'wx' });
				return file;
			} });
			const events = site.events.slice(start);
			const resultFile = join(dir, name + '.json');
			await writeFile(resultFile, JSON.stringify({ ...outcome, events }, null, 2) + '\n', { flag: 'wx' });
			console.log(name, outcome.runId, outcome.results.map(s => [s.stepId, s.revision, s.state, s.reason]));
			if (!outcome.recording || events.some(([method]) => method !== 'GET')) throw Error('Read-only journey did not complete');
			saved = JSON.parse(await readFile(resultFile, 'utf8')).recording;
		}
	} finally { site.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (!process.argv[2]) throw Error('Provide a new output directory outside the checkout.');
	await demo(resolve(process.argv[2]));
}
