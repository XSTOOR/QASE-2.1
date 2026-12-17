/**
 * PHASE 10N (#24355) — Web-vitals & performance analysis on REAL Edge
 * sessions.
 *
 * Gaps this fills (spec phase10n-p2, ticket 3):
 *   - FCP / LCP / CLS / INP collected via in-page PerformanceObserver
 *     (paint / largest-contentful-paint / layout-shift / event) — this is
 *     LAB data measured inside a synthetic QASE session and is recorded
 *     with `lab: true`; it is NEVER presented as production field data.
 *   - Navigation timing (PerformanceNavigationTiming): DNS/TLS/TTFB etc.
 *   - Resource size/transfer analysis: decoded/encoded/transfer sizes,
 *     cache usage, duplicate downloads — thresholds configurable, never
 *     fixed assumptions.
 *
 * Honesty contract:
 *   - Unsupported entry types are reported as not-collected with a reason;
 *     no vitals value is ever fabricated.
 *   - Everything is metadata — no payloads, no headers stored.
 *
 * The in-page script is self-contained ES5-safe source (the same
 * convention as the inPageCollector) installed via addInitScript +
 * evaluate; it owns ONLY the vitals observers (no duplicate listeners of
 * the netMon collector) and is disconnected on dispose.
 */

/** ES5-safe in-page vitals collector. Guarded by window.__qaseVitals. */
const VITALS_COLLECTOR_SOURCE = `(() => {
  if (window.__qaseVitals) return { installed: false, already: true };
  var observers = [];
  var limitations = [];
  var paint = {};          // first-contentful-paint / navigation start refs
  var lcp = null;          // { value, ts }
  var cls = 0;             // cumulative layout-shift score
  var inp = null;          // worst interaction latency (event timing)
  var interactions = 0;
  var navTiming = null;
  var support = { paint: false, lcp: false, cls: false, inp: false, nav: false };

  function supportIssue(kind) {
    var label = kind + '-unsupported';
    if (limitations.indexOf(label) < 0) limitations.push(label);
  }

  // ---- paint (FCP) ----
  // buffered:true replays paint entries to observers registered AFTER the
  // paint happened — required because QASE installs the collector after
  // navigation (openPage → engine cycle), and Edge does not replay buffered
  // entries to late observe() calls without the explicit flag.
  try {
    var paintObs = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].name === 'first-contentful-paint') {
          paint.firstContentfulPaintMs = entries[i].startTime;
        }
      }
    });
    try { paintObs.observe({ type: 'paint', buffered: true }); }
    catch (e2) { paintObs.observe({ entryTypes: ['paint'] }); }
    observers.push(paintObs);
    support.paint = true;
  } catch (e) { supportIssue('paint'); }

  // ---- largest-contentful-paint ----
  try {
    var lcpObs = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      if (entries.length) {
        var last = entries[entries.length - 1];
        lcp = { value: last.startTime, size: last.size || 0, ts: Date.now() };
      }
    });
    try { lcpObs.observe({ type: 'largest-contentful-paint', buffered: true }); }
    catch (e2) { lcpObs.observe({ entryTypes: ['largest-contentful-paint'] }); }
    observers.push(lcpObs);
    support.lcp = true;
  } catch (e) { supportIssue('lcp'); }

  // ---- layout-shift (CLS) ----
  try {
    var clsObs = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i++) {
        if (!entries[i].hadRecentInput) cls += entries[i].value;
      }
    });
    try { clsObs.observe({ type: 'layout-shift', buffered: true }); }
    catch (e2) { clsObs.observe({ entryTypes: ['layout-shift'] }); }
    observers.push(clsObs);
    support.cls = true;
  } catch (e) { supportIssue('cls'); }

  // ---- event timing (INP proxy: worst slow interaction) ----
  try {
    var evObs = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].duration) {
          interactions++;
          if (!inp || entries[i].duration > inp.value) {
            inp = { value: entries[i].duration, ts: Date.now() };
          }
        }
      }
    });
    evObs.observe({ entryTypes: ['event'] });
    observers.push(evObs);
    support.inp = true;
  } catch (e) { supportIssue('inp'); }

  // ---- navigation timing ----
  function harvestNavTiming() {
    try {
      if (performance.getEntriesByType) {
        var navs = performance.getEntriesByType('navigation');
        if (navs && navs.length) {
          var n = navs[0];
          navTiming = {
            startTime: n.startTime,
            dnsMs: Math.max(0, (n.domainLookupEnd || 0) - (n.domainLookupStart || 0)),
            tcpMs: Math.max(0, (n.connectEnd || 0) - (n.connectStart || 0)),
            tlsMs: n.secureConnectionStart ? Math.max(0, (n.connectEnd || 0) - n.secureConnectionStart) : 0,
            ttfbMs: Math.max(0, (n.responseStart || 0) - (n.requestStart || 0)),
            domContentLoadedMs: n.domContentLoadedEventEnd || 0,
            loadMs: n.loadEventEnd || 0,
            transferSize: n.transferSize || 0
          };
          support.nav = true;
        } else { supportIssue('nav'); }
      } else { supportIssue('nav'); }
    } catch (e) { supportIssue('nav'); }
  }
  harvestNavTiming();
  if (document.readyState !== 'complete') {
    document.addEventListener('load', function () { harvestNavTiming(); paint.fallback = true; }, { once: true });
  }

  window.__qaseVitals = {
    read: function () { // DRAIN semantics — one-shot snapshot of vitals
      return {
        paint: paint.firstContentfulPaintMs !== undefined ? { fcpMs: paint.firstContentfulPaintMs } : null,
        lcp: lcp ? { value: lcp.value, size: lcp.size } : null,
        cls: cls > 0 || support.cls ? { value: Math.round(cls * 1000) / 1000 } : null,
        inp: inp ? { value: inp.value, interactions: interactions } : (support.inp ? { value: null, interactions: interactions } : null),
        navigation: navTiming,
        support: support,
        limitations: limitations.slice(0)
      };
    },
    state: function () {
      return { installed: true, support: support, limitations: limitations.slice(0) };
    },
    dispose: function () {
      try { for (var i = 0; i < observers.length; i++) observers[i].disconnect(); }
      catch (e) { /* best effort */ }
      try { delete window.__qaseVitals; } catch (e) { window.__qaseVitals = undefined; }
      return { disposed: true };
    }
  };
  return { installed: true, support: support, limitations: limitations.slice(0) };
})()`;

/** Installs the vitals collector into a live Playwright page. */
export async function installWebVitalsCollector(page) {
	if (!page?.evaluate) throw new TypeError('installWebVitalsCollector requires a Playwright page.');
	try { await page.addInitScript(VITALS_COLLECTOR_SOURCE); } catch { /* navigated already — evaluate below still applies */ }
	const result = await page.evaluate(VITALS_COLLECTOR_SOURCE);
	return result ?? { installed: false, reason: 'evaluate returned nothing' };
}

/** Reads (drains) the current vitals snapshot. */
export async function readWebVitals(page) {
	if (!page?.evaluate) throw new TypeError('readWebVitals requires a Playwright page.');
	try {
		const raw = await page.evaluate(() => (window.__qaseVitals ? window.__qaseVitals.read() : null));
		return raw ?? null;
	} catch { return null; }
}

/** Best-effort cleanup — disconnects every vitals observer. */
export async function disposeWebVitalsCollector(page) {
	if (!page?.evaluate) return { disposed: false, reason: 'no page' };
	try {
		return await page.evaluate(() => (window.__qaseVitals ? window.__qaseVitals.dispose() : { disposed: false, reason: 'not installed' }));
	} catch { return { disposed: false, reason: 'evaluate failed (page closed or navigation)' }; }
}

/**
 * Classification: lab vitals + thresholds → honest observations.
 * Returns entries with `lab: true` (never field data claims) and explicit
 * `notCollected` reasons where the browser did not expose a metric.
 */
export function classifyWebVitals(vitals, thresholds = {}) {
	const t = {
		fcpWarningMs: thresholds.fcpWarningMs ?? 1800,
		lcpWarningMs: thresholds.lcpWarningMs ?? 2500,
		clsWarning: thresholds.clsWarning ?? 0.1,
		inpWarningMs: thresholds.inpWarningMs ?? 200,
	};
	const observations = [];
	const push = (metric, severity, message, evidence) => {
		observations.push({ metric, severity, message, evidence, lab: true });
	};

	if (!vitals) {
		push('vitals', 'info', 'Web vitals were not collected in this session.', { notCollected: 'no vitals snapshot' });
		return { observations, lab: true };
	}

	// FCP
	if (vitals.paint?.fcpMs !== undefined && vitals.paint?.fcpMs !== null) {
		const fcp = vitals.paint.fcpMs;
		if (fcp > t.fcpWarningMs) push('fcp', 'warning', `First Contentful Paint ${Math.round(fcp)}ms exceeds the ${t.fcpWarningMs}ms threshold.`, { fcpMs: Math.round(fcp) });
		else push('fcp', 'info', `First Contentful Paint ${Math.round(fcp)}ms (lab).`, { fcpMs: Math.round(fcp) });
	} else {
		push('fcp', 'info', 'FCP not collected in this session.', { notCollected: vitals.support?.paint === false ? 'paint entry type unsupported by the browser' : 'no paint entry observed before drain' });
	}

	// LCP
	if (vitals.lcp?.value !== undefined && vitals.lcp?.value !== null) {
		const lcp = vitals.lcp.value;
		if (lcp > t.lcpWarningMs) push('lcp', 'warning', `Largest Contentful Paint ${Math.round(lcp)}ms exceeds the ${t.lcpWarningMs}ms threshold.`, { lcpMs: Math.round(lcp), elementSize: vitals.lcp.size });
		else push('lcp', 'info', `Largest Contentful Paint ${Math.round(lcp)}ms (lab).`, { lcpMs: Math.round(lcp), elementSize: vitals.lcp.size });
	} else {
		push('lcp', 'info', 'LCP not collected in this session.', { notCollected: vitals.support?.lcp === false ? 'largest-contentful-paint entry type unsupported by the browser' : 'no LCP candidate observed before drain' });
	}

	// CLS
	if (vitals.cls?.value !== undefined && vitals.cls?.value !== null) {
		const cls = vitals.cls.value;
		if (cls > t.clsWarning) push('cls', 'warning', `Cumulative Layout Shift ${cls} exceeds the ${t.clsWarning} threshold.`, { cls: cls });
		else push('cls', 'info', `Cumulative Layout Shift ${cls} (lab).`, { cls: cls });
	} else {
		push('cls', 'info', 'CLS not collected in this session.', { notCollected: vitals.support?.cls === false ? 'layout-shift entry type unsupported by the browser' : 'no layout shifts observed (stable page)' });
	}

	// INP — honest when no interaction occurred.
	if (vitals.inp?.value !== undefined && vitals.inp?.value !== null) {
		const inp = vitals.inp.value;
		if (inp > t.inpWarningMs) push('inp', 'warning', `Worst interaction latency ${Math.round(inp)}ms exceeds the ${t.inpWarningMs}ms INP threshold.`, { inpMs: Math.round(inp), interactions: vitals.inp.interactions });
		else push('inp', 'info', `Worst interaction latency ${Math.round(inp)}ms across ${vitals.inp.interactions ?? 0} interaction(s) (lab).`, { inpMs: Math.round(inp), interactions: vitals.inp.interactions });
	} else {
		push('inp', 'info', 'INP not collected — no interaction occurred during the monitoring window.', { notCollected: vitals.support?.inp === false ? 'event timing unsupported by the browser' : 'no interaction observed in the window' });
	}

	return { observations, lab: true };
}

/**
 * Resource size/transfer analysis from drained Resource Timing entries
 * (the inPage collector's net events carry resourceTiming payloads).
 * Duplicate downloads reuse the existing repeatAnalysis semantics (url
 * key); thresholds are always passed in, never assumed.
 */
// Strip query/fragment and credentials from a URL before persistence —
// query strings can carry tokens, and raw URLs never reach the report.
function maskResourceUrl(url) {
	if (typeof url !== 'string' || !url) return '';
	const stripped = url.split('#')[0].split('?')[0];
	try {
		const u = new URL(stripped);
		return u.origin + u.pathname;
	} catch {
		return stripped;
	}
}

export function analyzeResourceSizes(netEvents = [], thresholds = {}) {
	const t = {
		largeResourceBytes: thresholds.largeResourceBytes ?? 1_500_000,
		slowResourceMs: thresholds.slowResourceMs ?? 1500,
	};
	const findings = [];
	const seen = new Map();
	for (const event of netEvents) {
		const timing = event?.resourceTiming;
		if (!timing) continue;
		const url = maskResourceUrl(event.url);
		const entry = {
			url,
			transferSize: timing.transferSize ?? null,
			encodedBodySize: timing.encodedBodySize ?? null,
			decodedBodySize: timing.decodedBodySize ?? null,
			durationMs: event.latencyMs ?? timing.durationMs ?? null,
		};
		if (entry.decodedBodySize !== null && entry.decodedBodySize > t.largeResourceBytes) {
			findings.push({
				category: 'resource-size',
				severity: 'warning',
				message: `Resource ${(entry.decodedBodySize / 1000).toFixed(0)}KB decoded exceeds the ${(t.largeResourceBytes / 1000).toFixed(0)}KB threshold.`,
				evidence: entry,
			});
		}
		if (entry.durationMs !== null && entry.durationMs > t.slowResourceMs) {
			findings.push({
				category: 'slow-resource',
				severity: 'info',
				message: `Resource load took ${Math.round(entry.durationMs)}ms (threshold ${t.slowResourceMs}ms).`,
				evidence: entry,
			});
		}
		// Uncached: transferSize > 0 means bytes crossed the network;
		// 0 with a body means cache-served.
		if (entry.transferSize !== null && entry.transferSize === 0 && entry.decodedBodySize > 0) {
			findings.push({ category: 'cache-hit', severity: 'info', message: 'Resource served from cache (transferSize 0).', evidence: entry });
		}
		// Duplicate download key (path only — query strings differ per fetch).
		try {
			const key = new URL(url, 'http://x.invalid').pathname;
			if (seen.has(key) && (entry.transferSize ?? 0) > 0) {
				findings.push({ category: 'duplicate-download', severity: 'warning', message: `Resource downloaded more than once during the session (${key}).`, evidence: { ...entry, occurrences: seen.get(key) + 1 } });
				seen.set(key, seen.get(key) + 1);
			} else if (!seen.has(key)) seen.set(key, 1);
		} catch { /* relative or invalid url — skip dedupe keying */ }
	}
	return { findings, thresholds: t, analyzed: netEvents.filter(e => e?.resourceTiming).length };
}
