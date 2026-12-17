/**
 * Safari Network & Runtime Validation Engine — Layer 1 in-page collector
 * (Phase 10 SFN1, ticket #23329).
 *
 * ONE in-page collector script (`__qaseNetMon`) that works on every engine
 * QASE runs — real WebKit (Safari engine) included — because it uses ONLY
 * standards the page itself exposes:
 *
 *   - Resource Timing + PerformanceObserver('resource') live feed
 *   - fetch() / XMLHttpRequest wrapping that PRESERVES original behavior
 *     (metadata capture only — never payloads, never headers, never bodies)
 *   - window 'error' + 'unhandledrejection' listeners
 *     (+ 'rejectionhandled' where exposed → handled rejections are NOT bugs)
 *   - mixed-content observation (insecure subresources actually loaded)
 *   - SecurityPolicyViolationEvent (CSP/SRI, where exposed)
 *
 * Install paths:
 *   - Playwright page: addInitScript (survives navigation) + evaluate (for
 *     the already-loaded document) — see installInPageCollector.
 *   - Safari pageFacade (W3C WebDriver executeScript): see
 *     installInPageCollectorViaFacade (capability 'javascript_execution').
 *
 * Honesty contract: every capability the page does NOT expose is recorded in
 * `limitations` and surfaced through read()/state() — never silently absent.
 * The collector NEVER disables or weakens any browser security feature, and
 * NEVER captures request/response bodies (metadata only).
 *
 * Node-side: drained events convert into the existing runtime log shape
 * (collector.js conventions, masking reused) so the passive engine in
 * server/runtime/engine.js classifies them like any other provider's events
 * — including requestStartedAt/latencyMs stamps that make slow-response
 * detection live.
 */
import { maskSensitive, maskUrl } from './collector.js';

/**
 * The in-page collector source. Self-contained, no dependencies, ES5-safe
 * syntax (runs in WebKit via executeScript and as an init script alike).
 * Idempotent install (window.__qaseNetMon guard, mirrors __qaseMutRec).
 */
export const IN_PAGE_COLLECTOR_SOURCE = String.raw`(() => {
  if (window.__qaseNetMon) return { installed: false, already: true };
  var MAX_NET = 300, MAX_ERR = 100, MAX_SEC = 60;
  var net = [], errs = [], secs = [], dropped = 0, seq = 0;
  var limitations = [];
  var listeners = [], observers = [], wrapped = false;

  function wallClock(perfNow) {
    try { return Math.round((performance.timeOrigin || 0) + perfNow); }
    catch (e) { return Date.now(); }
  }
  function pushBounded(arr, max, event) {
    if (arr.length >= max) { dropped++; return false; }
    arr.push(event); return true;
  }
  function resourceTypeOf(initiatorType, url) {
    var t = String(initiatorType || '').toLowerCase();
    if (t === 'xmlhttprequest' || t === 'fetch') return 'xhr';
    if (t === 'script' || t === 'link') {
      if (t === 'link') {
        if (/\.css([?#]|$)/i.test(url || '')) return 'stylesheet';
        return 'link';
      }
      return 'script';
    }
    if (t === 'css') return 'stylesheet';
    if (t === 'img') return 'image';
    if (t === 'font') return 'font';
    if (t === 'video' || t === 'audio' || t === 'media') return 'media';
    if (t === 'beacon') return 'beacon';
    return t || 'other';
  }
  function recordResourceEntry(entry) {
    try {
      if (!entry || !entry.name) return;
      var url = String(entry.name);
      var e = {
        kind: 'net', source: 'resource-timing', id: ++seq,
        url: url, method: 'GET',
        resourceType: resourceTypeOf(entry.initiatorType, url),
        startedAt: wallClock(entry.startTime),
        durationMs: Math.round(entry.duration || 0),
        transferSize: entry.transferSize || 0,
        encodedBodySize: entry.encodedBodySize || 0,
        decodedBodySize: entry.decodedBodySize || 0,
        initiatorType: String(entry.initiatorType || ''),
        ts: Date.now()
      };
      // Mixed content: an insecure subresource actually loaded by an https
      // page. Blocked mixed content creates NO entry — the honest record for
      // "blocked" comes from absence + fetch failures, never a guess.
      try {
        if (location.protocol === 'https:' && /^http:\/\//i.test(url)) {
          pushBounded(secs, MAX_SEC, { kind: 'mixed-content', url: url, state: 'loaded', ts: Date.now() });
        }
      } catch (e2) { /* about:blank etc. */ }
      pushBounded(net, MAX_NET, e);
    } catch (err) { limitations.push('resource-record-failed'); }
  }
  function harvestResources() {
    try {
      var entries = performance.getEntriesByType ? performance.getEntriesByType('resource') : [];
      for (var i = 0; i < entries.length; i++) recordResourceEntry(entries[i]);
    } catch (e) { limitations.push('resource-harvest-unavailable'); }
  }

  // Live feed — buffered entries arrive as they complete.
  try {
    var po = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i++) recordResourceEntry(entries[i]);
    });
    po.observe({ entryTypes: ['resource'] });
    observers.push(po);
  } catch (e) { limitations.push('resource-observer-unavailable'); }

  function recordFetchOutcome(url, method, startedAt, outcome) {
    var e = {
      kind: 'net', source: 'fetch-instrumentation', id: ++seq,
      url: String(url), method: String(method || 'GET').toUpperCase(),
      resourceType: 'xhr', startedAt: startedAt, ts: Date.now()
    };
    if (outcome.error) {
      e.failed = true;
      e.aborted = /abort/i.test(String(outcome.errorName || outcome.error));
      e.failure = String(outcome.error).slice(0, 200);
    } else {
      e.status = outcome.status;
      e.durationMs = Date.now() - startedAt;
      e.completedAt = Date.now();
    }
    pushBounded(net, MAX_NET, e);
  }

  // ---- fetch() wrapping (behavior-preserving: same promise chain, same
  // errors re-thrown, never reads body/headers). ----
  try {
    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        var url = '', method = 'GET';
        try {
          url = (input && typeof input === 'object' && input.url) ? input.url : String(input);
          method = (init && init.method) || (input && input.method) || 'GET';
        } catch (e) { /* keep defaults */ }
        var startedAt = Date.now();
        var promise;
        try { promise = origFetch.apply(window, arguments); }
        catch (err) { recordFetchOutcome(url, method, startedAt, { error: err, errorName: err && err.name }); throw err; }
        return promise.then(function (response) {
          recordFetchOutcome(url, method, startedAt, { status: response && response.status });
          return response;
        }, function (error) {
          recordFetchOutcome(url, method, startedAt, { error: error, errorName: error && error.name });
          throw error;
        });
      };
      wrapped = true;
    } else { limitations.push('fetch-unavailable'); }
  } catch (e) { limitations.push('fetch-instrumentation-failed'); }

  // ---- XMLHttpRequest wrapping (addEventListener only — never replaces
  // existing handlers; metadata capture only). ----
  try {
    var OrigOpen = XMLHttpRequest.prototype.open;
    var OrigSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__qaseXhr = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), startedAt: 0 };
      return OrigOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      var xhr = this, meta = this.__qaseXhr || { method: 'GET', url: '', startedAt: 0 };
      meta.startedAt = meta.startedAt || Date.now();
      var record = function (outcome) {
        var e = {
          kind: 'net', source: 'xhr-instrumentation', id: ++seq,
          url: meta.url, method: meta.method, resourceType: 'xhr',
          startedAt: meta.startedAt, ts: Date.now(),
          durationMs: Date.now() - meta.startedAt, completedAt: Date.now()
        };
        if (outcome.error) { e.failed = true; e.aborted = /abort/i.test(String(outcome.error)); e.failure = String(outcome.error).slice(0, 200); delete e.status; }
        else { e.status = xhr.status; }
        pushBounded(net, MAX_NET, e);
      };
      xhr.addEventListener('loadend', function () { record({}); });
      xhr.addEventListener('error', function () { record({ error: 'network error' }); });
      xhr.addEventListener('abort', function () { record({ error: 'aborted' }); });
      return OrigSend.apply(this, arguments);
    };
    wrapped = true;
  } catch (e) { limitations.push('xhr-instrumentation-failed'); }

  // ---- Runtime error monitoring ----
  function recordError(kind, detail) {
    pushBounded(errs, MAX_ERR, {
      kind: kind, id: ++seq,
      message: String(detail.message || '').slice(0, 500),
      source: detail.source ? String(detail.source).slice(0, 300) : null,
      line: detail.line != null ? detail.line : null,
      column: detail.column != null ? detail.column : null,
      stack: detail.stack ? String(detail.stack).split('\n').slice(0, 8).join('\n').slice(0, 1000) : null,
      ts: Date.now()
    });
  }
  try {
    var onError = function (ev) {
      // Script-resource load failures surface as window 'error' events with
      // a target but no message — Resource Timing/fetch paths own those.
      if (ev && ev.target && ev.target !== window && !ev.message) return;
      recordError('uncaught', { message: ev && ev.message, source: ev && ev.filename, line: ev && ev.lineno, column: ev && ev.colno, stack: ev && ev.error && ev.error.stack });
    };
    window.addEventListener('error', onError);
    listeners.push(['error', onError]);
  } catch (e) { limitations.push('error-listener-unavailable'); }
  try {
    var onRejection = function (ev) {
      var reason = ev && (ev.reason !== undefined ? ev.reason : ev.detail && ev.detail.reason);
      recordError('rejection', { message: reason instanceof Error ? reason.message : String(reason), source: null, stack: reason instanceof Error ? reason.stack : null });
    };
    window.addEventListener('unhandledrejection', onRejection);
    listeners.push(['unhandledrejection', onRejection]);
  } catch (e) { limitations.push('rejection-listener-unavailable'); }
  // Handled rejections (rejectionhandled) prove the app recovered — the
  // matching 'rejection' record is downgraded, never a bug on its own.
  try {
    if (typeof window.dispatchEvent === 'function' && 'onrejectionhandled' in window) {
      var onHandled = function (ev) {
        var reason = ev && (ev.reason !== undefined ? ev.reason : ev.detail && ev.detail.reason);
        var message = reason instanceof Error ? reason.message : String(reason);
        for (var i = errs.length - 1; i >= 0; i--) {
          if (errs[i].kind === 'rejection' && errs[i].message === String(message).slice(0, 500) && Date.now() - errs[i].ts < 60000) {
            errs[i].handled = true; break;
          }
        }
      };
      window.addEventListener('rejectionhandled', onHandled);
      listeners.push(['rejectionhandled', onHandled]);
    } else { limitations.push('rejectionhandled-unavailable'); }
  } catch (e) { limitations.push('rejectionhandled-listener-failed'); }

  // ---- CSP / SRI violations (SecurityPolicyViolationEvent, where exposed) ----
  try {
    if (typeof window.SecurityPolicyViolationEvent === 'function') {
      var onSpv = function (ev) {
        pushBounded(secs, MAX_SEC, {
          kind: 'spv', directive: String(ev.effectiveDirective || ev.directive || ''), blockedUrl: String(ev.blockedURL || ''),
          originalPolicy: String(ev.originalPolicy || '').slice(0, 300),
          disposition: String(ev.disposition || ''), statusCode: ev.statusCode || 0,
          sourceFile: String(ev.sourceFile || '').slice(0, 300), ts: Date.now()
        });
      };
      window.addEventListener('securitypolicyviolation', onSpv);
      listeners.push(['securitypolicyviolation', onSpv]);
    } else { limitations.push('spv-unavailable'); }
  } catch (e) { limitations.push('spv-listener-failed'); }

  // ---- Element-level resource-failure validation (Phase 10 Stage 4) ----
  // Resource Timing tells us WHAT loaded; this pass tells us what the PAGE
  // believes failed — the honest complement. Two channels:
  //   images: complete=true + naturalWidth 0 is the browser's own "broken"
  //           verdict; captures src/srcset/currentSrc for evidence.
  //   fonts:  document.fonts status 'error' entries (spec-exposed failures).
  // Both are read-only observations; both report honestly when the API is
  // missing (limitations), never guess.
  function recordResourceFailure(kind, detail) {
    pushBounded(net, MAX_NET, {
      kind: 'net', source: 'element-validation', id: ++seq,
      url: String(detail.url || ''), method: 'GET',
      resourceType: kind, failed: true,
      failure: detail.failure || 'resource load failed',
      element: detail.element || null, ts: Date.now()
    });
  }
  function validateImageElements() {
    try {
      var imgs = document.querySelectorAll ? document.querySelectorAll('img') : [];
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        try {
          if (img.complete && img.naturalWidth === 0 && img.currentSrc) {
            recordResourceFailure('image', {
              url: img.currentSrc,
              failure: 'image element broken (complete with naturalWidth 0)',
              element: {
                tag: 'IMG', src: String(img.getAttribute('src') || ''),
                srcset: String(img.getAttribute('srcset') || ''),
                currentSrc: String(img.currentSrc || ''),
                naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight,
                complete: true
              }
            });
          }
        } catch (e) { /* one bad element never stops the sweep */ }
      }
    } catch (e) { limitations.push('image-validation-unavailable'); }
  }
  var fontsObserverInstalled = false;
  var onFontsLoadingError = null;
  /** Status sweep only — read-only, safe to repeat on every drain. */
  function sweepFontStatuses() {
    try {
      if (!document.fonts || typeof document.fonts.status !== 'string') { if (limitations.indexOf('document.fonts-unavailable') < 0) limitations.push('document.fonts-unavailable'); return; }
      // Spec-exposed failures: FontFaceSet entries with status 'error'.
      if (typeof document.fonts.values === 'function') {
        var iterator = document.fonts.values();
        if (iterator && typeof iterator.next === 'function') {
          var next = iterator.next();
          while (!next.done) {
            var face = next.value;
            if (face && face.status === 'error') {
              recordResourceFailure('font', {
                url: String(face.src || ''),
                failure: 'font face status error (document.fonts)',
                element: { tag: 'FONT_FACE', family: String(face.family || ''), status: 'error' }
              });
            }
            next = iterator.next();
          }
        }
      }
    } catch (e) { if (limitations.indexOf('font-validation-failed') < 0) limitations.push('font-validation-failed'); }
  }
  function listenForFontsLoadingError() {
    try {
      onFontsLoadingError = function (event) {
        try {
          var faces = (event && event.fontfaces) || [];
          for (var i = 0; i < faces.length; i++) {
            recordResourceFailure('font', {
              url: String(faces[i].src || ''),
              failure: 'font load error (loadingerror event)',
              element: { tag: 'FONT_FACE', family: String(faces[i].family || ''), status: String(faces[i].status || 'error') }
            });
          }
        } catch (e) { /* best effort */ }
      };
      document.fonts.addEventListener('loadingerror', onFontsLoadingError);
      fontsObserverInstalled = true;
    } catch (e) { if (limitations.indexOf('font-listener-failed') < 0) limitations.push('font-listener-failed'); }
  }

  // ---- #24928: media / worker / manifest / favicon element validation ----
  // Media: <video>/<audio> elements carry the browser's own error state
  // (error.code 2/3/4 = network/decode/src-not-supported, read-only).
  // Manifest: <link rel="manifest"> whose fetch failed (network-level
  // failures ride Resource Timing; the element-level complement checks the
  // rel=manifest href exists and did not produce a successful response via
  // getEntriesByName — absence of a Timing entry means it never loaded).
  // Favicon: <link rel~="icon"> elements, same Timing cross-check; when
  // none is declared the default /favicon.ico request is checked.
  function validateMediaElements() {
    try {
      var media = document.querySelectorAll ? document.querySelectorAll('video, audio') : [];
      for (var i = 0; i < media.length; i++) {
        var el = media[i];
        try {
          // Only elements that ATTEMPTED a load (src/currentSrc set) and
          // report the browser's error state are failures — an autoplay
          // block is not a resource failure.
          var hasSrc = Boolean(el.currentSrc || el.getAttribute('src'));
          if (hasSrc && el.error) {
            var codeMap = { 1: 'aborted (MEDIA_ERR_ABORTED)', 2: 'network error (MEDIA_ERR_NETWORK)', 3: 'decode error (MEDIA_ERR_DECODE)', 4: 'src not supported (MEDIA_ERR_SRC_NOT_SUPPORTED)' };
            recordResourceFailure('media', {
              url: String(el.currentSrc || el.getAttribute('src') || ''),
              failure: 'media element error: ' + (codeMap[el.error.code] || String(el.error.code)),
              element: {
                tag: el.tagName, src: String(el.getAttribute('src') || ''),
                currentSrc: String(el.currentSrc || ''),
                error: String(el.error.message || el.error.code || '').slice(0, 200),
                readyState: el.readyState, networkState: el.networkState
              }
            });
          }
        } catch (e) { /* one bad element never stops the sweep */ }
      }
    } catch (e) { if (limitations.indexOf('media-validation-unavailable') < 0) limitations.push('media-validation-unavailable'); }
  }
  function validateManifestAndFavicons() {
    try {
      var entries = (window.performance && performance.getEntriesByType) ? performance.getEntriesByType('resource') : [];
      var loadedUrls = {};
      for (var i = 0; i < entries.length; i++) {
        try { loadedUrls[entries[i].name] = (entries[i].transferSize > 0 || entries[i].responseStatus < 400) ? 1 : 0; } catch (e) { loadedUrls[entries[i].name] = 1; }
      }
      var links = document.querySelectorAll ? document.querySelectorAll('link[rel="manifest"], link[rel~="icon"], link[rel="shortcut icon"]') : [];
      var sawManifest = false, sawIcon = false;
      for (var j = 0; j < links.length; j++) {
        var link = links[j];
        var href = String(link.getAttribute('href') || '');
        if (!href) continue;
        var abs = (typeof URL === 'function') ? String(new URL(href, document.baseURI || location.href).href) : href;
        var rel = String(link.getAttribute('rel') || '').toLowerCase();
        var kind = rel === 'manifest' ? 'manifest' : 'favicon';
        if (kind === 'manifest') sawManifest = true;
        if (kind === 'favicon') sawIcon = true;
        // The resource entry exists and reported a failure status, OR the
        // entry never appeared (blocked/failed before the Timing API saw
        // it — only honest for elements the page declares).
        var status = loadedUrls[abs];
        if (status === 0 || loadedUrls[abs] === undefined) {
          recordResourceFailure(kind, {
            url: abs,
            failure: status === 0
              ? 'resource response reported a failure status'
              : 'no resource timing entry — the fetch never completed',
            element: { tag: 'LINK', rel: rel, href: href }
          });
        }
      }
      // Default favicon: when the page declares no icon link, browsers
      // still request /favicon.ico. A 404 there is informational only —
      // we record it once, honest and low-signal.
      if (!sawIcon && location && location.origin) {
        var faviconUrl = location.origin + '/favicon.ico';
        var fStatus = loadedUrls[faviconUrl];
        if (fStatus === 0) {
          recordResourceFailure('favicon', { url: faviconUrl, failure: 'default favicon request failed', element: { tag: 'DEFAULT', href: faviconUrl } });
        }
      }
      if (sawManifest && !performance.getEntriesByType) { if (limitations.indexOf('resource-timing-unavailable') < 0) limitations.push('resource-timing-unavailable'); }
    } catch (e) { if (limitations.indexOf('link-validation-unavailable') < 0) limitations.push('link-validation-unavailable'); }
  }
  function listenForWorkerErrors() {
    // Dedicated/shared worker SCRIPT failures surface as window 'error'
    // events with a target — the generic error listener skips those. Playwright
    // network-level failures (worker request resourceType) ride the response
    // listeners. In-page: capture Worker constructor failures only.
    try {
      if (typeof window.Worker !== 'function') return;
      var NativeWorker = window.Worker;
      window.Worker = function (scriptUrl, options) {
        try {
          var w = new NativeWorker(scriptUrl, options);
          w.addEventListener('error', function (ev) {
            recordResourceFailure('worker', {
              url: String(scriptUrl),
              failure: 'worker error event: ' + String(ev && (ev.message || ev.filename) || 'unknown'),
              element: { tag: 'WORKER', url: String(scriptUrl) }
            });
          });
          return w;
        } catch (e) {
          recordResourceFailure('worker', {
            url: String(scriptUrl),
            failure: 'Worker construction failed: ' + String(e && e.message || e),
            element: { tag: 'WORKER', url: String(scriptUrl) }
          });
          throw e;
        }
      };
      window.Worker.prototype = NativeWorker.prototype;
      workerListenerInstalled = true;
    } catch (e) { if (limitations.indexOf('worker-listener-failed') < 0) limitations.push('worker-listener-failed'); }
  }
  var workerListenerInstalled = false;

  harvestResources();
  listenForFontsLoadingError(); // install the listener once (events, no re-install)
  sweepFontStatuses(); // initial status sweep (later sweeps run on every drain)
  listenForWorkerErrors(); // #24928: wrap the Worker constructor once (page-lifetime)

  window.__qaseNetMon = {
    read: function () { // DRAIN semantics — resets buffers (mirrors __qaseMutRec)
      validateImageElements(); // late-binding: images settle after install
      sweepFontStatuses();     // late-binding: font statuses settle after install
      validateMediaElements(); // #24928: late-binding: media error state settles after load
      validateManifestAndFavicons(); // #24928: late-binding: manifest/favicon timing cross-check
      var out = { net: net.splice(0), errors: errs.splice(0), security: secs.splice(0), dropped: dropped, limitations: limitations.slice(0), engine: 'in-page' };
      dropped = 0;
      return out;
    },
    peek: function () { // NON-destructive snapshot — mid-cycle readers
      // (engine steps 22/24) inspect without draining the buffers the
      // provider drain at the end of the cycle owns.
      return { net: net.slice(0), errors: errs.slice(0), security: secs.slice(0), dropped: dropped, limitations: limitations.slice(0), engine: 'in-page' };
    },
    state: function () {
      return { installed: true, net: net.length, errors: errs.length, security: secs.length, dropped: dropped, limitations: limitations.slice(0), wrapped: wrapped, fontsObserver: fontsObserverInstalled };
    },
    dispose: function () { // best-effort restore, never throws
      try {
        for (var i = 0; i < observers.length; i++) observers[i].disconnect();
        for (var j = 0; j < listeners.length; j++) window.removeEventListener(listeners[j][0], listeners[j][1]);
        if (window.fetch && window.fetch.__qaseWrapped) window.fetch = origFetchSafe();
        XMLHttpRequest.prototype.open = OrigOpen;
        XMLHttpRequest.prototype.send = OrigSend;
        if (document.fonts && fontsObserverInstalled && onFontsLoadingError && typeof document.fonts.removeEventListener === 'function') {
          try { document.fonts.removeEventListener('loadingerror', onFontsLoadingError); } catch (e2) { /* best effort */ }
        }
      } catch (e) { /* best effort */ }
      try { delete window.__qaseNetMon; } catch (e) { window.__qaseNetMon = undefined; }
      return { disposed: true };
    }
  };
  function origFetchSafe() { return origFetch; }
  // Mark the wrapper so dispose can distinguish it from an app replacement.
  try { window.fetch.__qaseWrapped = true; } catch (e) { /* frozen fetch */ }
  return { installed: true, limitations: limitations.slice(0) };
})()`;

/** True when the given drain-result shape looks like a real collector read. */
export function isCollectorDrain(value) {
	return Boolean(value) && typeof value === 'object' && Array.isArray(value.net) && Array.isArray(value.errors);
}

/** Unwraps W3C executeScript / safariResult shapes to the raw value. */
function unwrapEvaluateResult(result) {
	if (result && typeof result === 'object') {
		if ('value' in result && result.value !== undefined) return result.value;
		if (result.data && 'value' in result.data && result.data.value !== undefined) return result.data.value;
	}
	return result;
}

/**
 * Installs the collector on a Playwright page: addInitScript (every future
 * document) + immediate evaluate (the already-loaded document).
 * @param {object} page Playwright Page.
 */
export async function installInPageCollector(page) {
	if (!page?.addInitScript || !page?.evaluate) throw new TypeError('installInPageCollector requires a Playwright page.');
	await page.addInitScript({ content: IN_PAGE_COLLECTOR_SOURCE });
	// Re-install idempotently for the live document (the guard no-ops if the
	// init script already ran for this document).
	return unwrapEvaluateResult(await page.evaluate(IN_PAGE_COLLECTOR_SOURCE));
}

/** Drains (read + reset) the collector on a Playwright page. */
export async function drainInPageCollector(page) {
	if (!page?.evaluate) throw new TypeError('drainInPageCollector requires a Playwright page.');
	const drained = unwrapEvaluateResult(await page.evaluate(() => (window.__qaseNetMon ? window.__qaseNetMon.read() : null)));
	return isCollectorDrain(drained) ? drained : null;
}

/** Non-draining state probe. */
export async function inPageCollectorState(page) {
	if (!page?.evaluate) throw new TypeError('inPageCollectorState requires a Playwright page.');
	const state = unwrapEvaluateResult(await page.evaluate(() => (window.__qaseNetMon ? window.__qaseNetMon.state() : null)));
	return state ?? null;
}

/** Best-effort in-page cleanup (restores fetch/XHR, removes listeners). */
export async function disposeInPageCollector(page) {
	if (!page?.evaluate) return { disposed: false, reason: 'no page' };
	try {
		return unwrapEvaluateResult(await page.evaluate(() => (window.__qaseNetMon ? window.__qaseNetMon.dispose() : { disposed: false, reason: 'not installed' })));
	} catch {
		return { disposed: false, reason: 'evaluate failed (page closed or navigation)' };
	}
}

/**
 * Installs the collector through the Safari pageFacade (W3C executeScript).
 * The facade enforces its own script cap + destructive-script guard; this
 * source never touches storage/cookies so it passes by construction.
 * Marked trusted for the Safari script-trust gate (Phase 14 #24100): the
 * literal is a frozen module constant authored by this module — page data
 * never interpolates into it.
 * @param {object} facade Safari pageFacade ({ evaluate }).
 */
export async function installInPageCollectorViaFacade(facade) {
	if (typeof facade?.evaluate !== 'function') throw new TypeError('installInPageCollectorViaFacade requires a facade with evaluate().');
	const { trustedScript } = await import('../safari/trustedProbe.js');
	const result = unwrapEvaluateResult(await facade.evaluate(trustedScript(IN_PAGE_COLLECTOR_SOURCE)));
	return result ?? { installed: false, reason: 'no result' };
}

/** Drains the collector through the Safari pageFacade. */
export async function drainInPageCollectorViaFacade(facade) {
	if (typeof facade?.evaluate !== 'function') throw new TypeError('drainInPageCollectorViaFacade requires a facade with evaluate().');
	const { trustedScript } = await import('../safari/trustedProbe.js');
	const drained = unwrapEvaluateResult(await facade.evaluate(trustedScript('return window.__qaseNetMon ? window.__qaseNetMon.read() : null;')));
	return isCollectorDrain(drained) ? drained : null;
}

/** Best-effort cleanup through the Safari pageFacade. */
export async function disposeInPageCollectorViaFacade(facade) {
	if (typeof facade?.evaluate !== 'function') return { disposed: false, reason: 'no facade' };
	const { trustedScript } = await import('../safari/trustedProbe.js');
	try {
		return unwrapEvaluateResult(await facade.evaluate(trustedScript('return window.__qaseNetMon ? window.__qaseNetMon.dispose() : { disposed: false, reason: "not installed" };'))) ?? { disposed: false };
	} catch {
		return { disposed: false, reason: 'evaluate failed' };
	}
}

// ---------------------------------------------------------------------------
// Node-side conversion: drained in-page events → existing log/record shapes.
// Masking is applied HERE (fail-closed) so no un-masked URL or message can
// survive into any persisted record.
// ---------------------------------------------------------------------------

const DEFAULT_CONVERT_LIMITS = {
	maxResponses: 400,
	maxFailed: 200,
	maxErrors: 100,
	maxSecurity: 60,
};

/**
 * Converts one drained collector read into the runtime engine's log shape.
 * Pure function; reuse of collector.js masking (single philosophy).
 *
 * @param {object} drained  { net, errors, security, dropped, limitations }
 * @param {object} [context] { stepId }
 * @returns {object} log-shaped { console, pageErrors, failedRequests, responses, security, inPage, summary, limitations }
 */
export function inPageEventsToLog(drained, { stepId = null, limits = {} } = {}) {
	const effective = { ...DEFAULT_CONVERT_LIMITS, ...limits };
	const log = {
		console: [], pageErrors: [], failedRequests: [], responses: [], security: [],
		inPage: { source: 'in-page-collector', dropped: 0, limitations: [] },
	};
	if (!isCollectorDrain(drained)) return log;
	const summary = { requests: 0, failedRequests: 0, runtimeExceptions: 0, rejections: 0, handledRejections: 0, securityObservations: 0, slowCandidates: 0 };

	// ---- Network events → responses / failedRequests ----
	// Dedupe within the drain by (url, method, startedAt second bucket): the
	// fetch path records a request once, but Resource Timing may describe the
	// same request again after completion.
	const seen = new Set();
	const netKey = e => `${e.url}|${e.method ?? 'GET'}|${Math.floor((e.startedAt ?? e.ts ?? 0) / 1000)}`;
	for (const event of drained.net ?? []) {
		const key = netKey(event);
		if (seen.has(key)) continue;
		seen.add(key);
		const url = maskUrl(event.url);
		const base = {
			url,
			method: String(event.method ?? '').slice(0, 10) || 'GET',
			resourceType: String(event.resourceType ?? 'other').slice(0, 40),
			ts: event.ts ?? event.completedAt ?? null,
			requestStartedAt: typeof event.startedAt === 'number' ? event.startedAt : null,
			latencyMs: typeof event.durationMs === 'number' ? Math.round(event.durationMs) : null,
			source: 'in-page',
		};
		if (event.failed) {
			if (log.failedRequests.length >= effective.maxFailed) { log.inPage.dropped++; continue; }
			summary.failedRequests++;
			const aborted = Boolean(event.aborted) || /abort|cancel/i.test(String(event.failure ?? ''));
			log.failedRequests.push({ ...base, failure: maskSensitive(event.failure ?? 'network failure', { maxTextLength: 200 }), aborted, ts: base.ts });
		} else {
			if (log.responses.length >= effective.maxResponses) { log.inPage.dropped++; continue; }
			const status = typeof event.status === 'number' ? event.status : null;
			// Resource Timing entries carry no status — they are honest
			// timing evidence, classified as informational (status null).
			if (status != null) summary.requests++;
			log.responses.push({ ...base, status, resourceTiming: event.source === 'resource-timing' ? {
				transferSize: event.transferSize ?? 0, encodedBodySize: event.encodedBodySize ?? 0, decodedBodySize: event.decodedBodySize ?? 0,
				initiatorType: String(event.initiatorType ?? ''), durationMs: base.latencyMs,
			} : undefined });
		}
	}
	if (drained.dropped) log.inPage.dropped += drained.dropped;

	// ---- Runtime errors → pageErrors / console channels ----
	for (const event of drained.errors ?? []) {
		if (log.pageErrors.length >= effective.maxErrors) { log.inPage.dropped++; continue; }
		// Handled rejections stay recorded but are never defect candidates
		// (the app recovered — the honest outcome).
		if (event.kind === 'rejection') {
			if (event.handled) summary.handledRejections++;
			else summary.rejections++;
		} else {
			summary.runtimeExceptions++;
		}
		log.pageErrors.push({
			message: maskSensitive(event.message, { maxTextLength: 1000 }),
			stack: event.stack ? maskSensitive(event.stack, { maxTextLength: 2000 }) : undefined,
			source: maskUrl(event.source) ?? undefined,
			line: event.line ?? undefined,
			column: event.column ?? undefined,
			ts: event.ts ?? null,
			rejection: event.kind === 'rejection',
			handled: event.kind === 'rejection' ? Boolean(event.handled) : undefined,
			sourceChannel: 'in-page',
		});
	}

	// ---- Security observations ----
	for (const event of drained.security ?? []) {
		if (log.security.length >= effective.maxSecurity) { log.inPage.dropped++; continue; }
		summary.securityObservations++;
		log.security.push({
			kind: event.kind === 'spv' ? 'csp-or-sri-violation' : 'mixed-content',
			// 'loaded' means the insecure resource WAS loaded — the only
			// directly observable mixed-content state on a live page.
			state: event.state ?? (event.kind === 'spv' ? event.disposition : undefined) ?? null,
			url: maskUrl(event.url ?? event.blockedUrl),
			directive: event.directive ? String(event.directive).slice(0, 100) : null,
			ts: event.ts ?? null,
		});
	}

	log.inPage.limitations = (drained.limitations ?? []).map(l => String(l).slice(0, 100));
	log.summary = summary;
	return log;
}

/**
 * Merges a converted in-page log into an existing browser-layer page log
 * (Layer 3 provider input) without exceeding the page-log caps.
 * In-place merge; returns the same log object.
 */
export function mergeInPageLog(log, converted, { maxPerList = 500 } = {}) {
	if (!log || typeof log !== 'object' || !converted) return log;
	const push = (list, items) => {
		if (!Array.isArray(list)) return;
		for (const item of Array.isArray(items) ? items : []) {
			if (list.length >= maxPerList) break;
			if (!list.some(existing => existing?.url === item.url && existing?.ts === item.ts && existing?.status === item.status)) list.push(item);
		}
	};
	push(log.responses, converted.responses);
	push(log.failedRequests, converted.failedRequests);
	push(log.pageErrors, converted.pageErrors);
	// Security observations are a NEW channel — the existing engines ignore
	// unknown channels safely; the runtime engine reads it (SFN3).
	log.security = [...(log.security ?? []), ...(converted.security ?? [])].slice(0, 100);
	if (converted.inPage?.limitations?.length) {
		log.inPageLimitations = [...(log.inPageLimitations ?? []), ...converted.inPage.limitations].slice(0, 20);
	}
	return log;
}
