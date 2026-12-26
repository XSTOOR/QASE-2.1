import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

// Disposable catalog with synthetic rows. No persistence or external requests.
const products = [
	['P100', 'Tape', 'supplies', '2026-05-09'],
	['P150', 'Notebook', 'stationery', '2026-05-10'],
	['P200', 'Pencil', 'stationery', '2026-05-15'],
	['P250', 'Box', 'supplies', '2026-05-20'],
	['P300', 'Folder', 'supplies', '2026-05-21']
];

const html = body => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pilot catalog</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><body>${body}</body></html>`;

export function createPlayerPilotCatalog({ onEvent = () => {} } = {}) {
	return createServer((request, response) => {
		const url = new URL(request.url, 'http://localhost');
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			onEvent({ kind: 'write', path: url.pathname });
			return response.writeHead(405).end();
		}
		if (url.pathname === '/witness') {
			onEvent(Object.fromEntries(url.searchParams));
			return response.writeHead(204).end();
		}
		const match = /^\/(catalog|bad-clear|bad-back|bad-dates)(?:\/items\/(P[0-9]{3}))?\/?$/.exec(url.pathname);
		if (!match) return response.writeHead(404).end();
		const [, mode, product] = match;
		response.setHeader('Content-Type', 'text/html; charset=utf-8');
		if (product) {
			onEvent({ kind: 'detail', mode, value: product });
			return response.end(html(`<main><h1 data-qa-pilot-detail="${product}">Item ${product}</h1></main>`));
		}
		response.end(html(`<nav><a href="/${mode}/">Catalog</a></nav><main data-qa-pilot-catalog="v1"><h1>Reviewed pilot catalog</h1>
<form method="get"><label>Search catalog <input type="search" name="q" data-qa-pilot-search></label>
<button type="button" data-qa-pilot-clear>Clear search</button></form>
<label>Category <select data-qa-pilot-category><option value="">All</option><option value="stationery">Stationery</option></select></label>
<label>From <input type="date" data-qa-pilot-from></label>
<label>To <input type="date" data-qa-pilot-to></label>
<button type="button" data-qa-pilot-apply>Apply date range</button>
<h2>Results</h2><section data-qa-pilot-results="ready"><p role="status"></p><ul></ul></section>
</main><script>
const catalog = ${JSON.stringify(products)};
const mode = ${JSON.stringify(mode)};
const node = field => document.querySelector('[data-qa-pilot-' + field + ']');
const witness = (kind, value = '') => fetch('/witness?' + new URLSearchParams({kind, mode, value})).catch(() => {});
const initialState = { search: new URLSearchParams(location.search).get('q') || '', category: '', from: '', to: '', lost: false };
let state;
function render() {
	state = { ...initialState, ...history.state };
	for (const key of ['search', 'category', 'from', 'to']) node(key).value = state[key];
	const items = catalog.filter(([id, name, category, date]) =>
		(!state.search || name.toLowerCase().includes(state.search.toLowerCase()))
		&& (!state.category || state.category === category)
		&& (!state.from || date >= state.from) && (!state.to || (mode === 'bad-dates' ? date < state.to : date <= state.to))
		&& !(state.lost && id === 'P300'));
	node('results').querySelector('p').textContent = items.length ? items.length + ' results' : 'No results found';
	node('results').querySelector('ul').replaceChildren(...items.map(([id, name]) => {
		const li = document.createElement('li');
		const link = document.createElement(id === 'P150' ? 'a' : 'span');
		if (id === 'P150') link.href = '/' + mode + '/items/' + id;
		link.dataset.qaPilotItem = id;
		link.textContent = id + ' ' + name;
		li.append(link);
		return li;
	}));
}
function set(patch, kind, value) {
	history.replaceState({ ...state, ...patch }, '');
	render();
	witness(kind, value);
}
node('search').addEventListener('input', () => set({search: node('search').value}, 'search', node('search').value));
node('clear').addEventListener('click', () => set({search: '', lost: mode === 'bad-clear'}, 'clear'));
node('category').addEventListener('change', () => set({category: node('category').value}, 'filter', node('category').value));
node('apply').addEventListener('click', () => set({from: node('from').value, to: node('to').value}, 'dates', node('from').value + '/' + node('to').value));
window.addEventListener('pageshow', event => {
	render();
	if (event.persisted || performance.getEntriesByType('navigation')[0]?.type === 'back_forward') {
		if (mode === 'bad-back') history.replaceState(initialState, '');
		render();
		witness('back', state.category);
	}
});
render();
</script>`));
	});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const server = createPlayerPilotCatalog();
	server.listen(Number(process.env.QASE_PILOT_FIXTURE_PORT ?? 4180), '127.0.0.1', () => {
		console.log('Pilot catalog: http://127.0.0.1:' + server.address().port + '/catalog/');
	});
}
