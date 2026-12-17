/** Launcher-only presentation; availability and engines come from the host.
 * Never guess an engine from a browser name or claim a missing row is ready.
 */
export function browserExecutionEngine(row) {
  const engine = row?.executionEngine ?? row?.browserSupport?.engine;
  // UCB-04 (#24463): 'edge' is a first-class engine id (branded Microsoft
  // Edge binary) alongside the bundled engines.
  return ['chromium', 'firefox', 'webkit', 'edge'].includes(engine) ? engine : null;
}

export function focusedBrowserConfiguration(configurations, hybrid = false) {
  const available = configurations.filter(row => row.availability === 'AVAILABLE' && (!hybrid || browserExecutionEngine(row)));
  return available.find(row => row.browserCode === 'chrome' && ['windows', 'macos', 'linux'].includes(row.platform))
    ?? available.find(row => row.browserCode === 'chrome') ?? available[0] ?? null;
}

export function qaBrowserStatus({ fetchState, configurations = [], envIds = [], mode = 'legacy', config, qualificationChecking = false }) {
  const result = (state, title, detail, action, actionLabel) => ({ state, title, detail, action, actionLabel });
  if (fetchState === 'loading') return result('loading', 'Finding your browser…', 'Checking the available browsers and devices. Your selected checks are kept.', null);
  if (fetchState === 'error') return result('blocked', 'Browser list could not load', 'Your setup is saved. Retry the browser list to continue.', 'reload', 'Retry browser list');
  const hybrid = mode === 'hybrid';
  if (hybrid && config?.hybridQa?.status === 'disabled') {
    return result('blocked', 'QA execution unavailable', config.hybridQa.reason || 'The server has disabled Hybrid QA.', null);
  }
  if (hybrid && !config?.hybridQa?.available) return config?.hybridQa?.status === 'qualification_running' && qualificationChecking
    ? result('loading', 'Checking model compatibility…', 'Verifying Opus, JEV and the agent runtime. Your website, browser and selected checks are kept.', 'config', 'Checking compatibility…')
    : result('blocked', 'Model compatibility needs checking', config?.hybridQa?.reason || 'Check model compatibility to continue. Your website, browser and selected checks are kept.', 'config', config?.hybridQa?.status === 'qualification_running' ? 'Check progress' : 'Check model compatibility');
  const recommended = focusedBrowserConfiguration(configurations, hybrid);
  if (hybrid && !envIds.length && !recommended && configurations.some(row => row.availability === 'AVAILABLE')) return result('blocked', 'Browser details need a refresh', 'Available browsers were found, but their execution details need refreshing. Your setup is kept.', 'reload', 'Refresh browser details');
  if (!envIds.length) return recommended
    ? result('blocked', 'Choose a browser for this run', 'Use the recommended browser, or open customization to choose your own.', 'recommended', 'Use recommended browser')
    : result('blocked', 'No supported browser is ready', 'Check your installed browsers or execution provider, then refresh the list. Nothing will run until a browser is available.', 'reload', 'Refresh browser list');
  if (hybrid && envIds.length > 1) return result('blocked', `${envIds.length} browsers selected`, 'A QA run tests one browser configuration at a time. Use one recommended browser; your custom coverage is kept for later.', 'recommended', 'Use one recommended browser');
  const selected = envIds.map(id => configurations.find(row => row.envId === id));
  const invalid = selected.find(row => !row || row.availability !== 'AVAILABLE');
  if (selected.some(row => !row || row.availability !== 'AVAILABLE')) return result('blocked', 'The selected browser is no longer available', invalid?.availabilityReason || 'Refresh browser details or choose another available browser.', recommended ? 'recommended' : 'reload', recommended ? 'Use recommended browser' : 'Refresh browser list');
  if (hybrid && !browserExecutionEngine(selected[0])) return result('blocked', 'Browser details need a refresh', 'This browser is listed as available, but its verified execution details are missing. Refresh the list; your setup is kept.', 'reload', 'Refresh browser details');
  if (selected.length > 1) return result('ready', `${selected.length} browser configurations selected`, 'Each selected configuration will run separately through the existing QA matrix.', 'change', 'Change browsers');
  const row = selected[0];
  const title = [row.browser || 'Browser', row.browserVersion].filter(Boolean).join(' ');
  const device = [row.device, [row.os, row.osVersion].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  // Phase 13 S2 (#23581): Safari availability provenance — REAL Safari on the
  // remote WebDriver endpoint when the resolution upgraded the row, the honest
  // engine-equivalent detail otherwise. Never CDP, never a silent label.
  const safariProvenance = row.browserCode === 'safari'
    ? (row.browserSupport?.realSafari
      ? 'REAL Safari on the remote macOS WebDriver endpoint (Safari uses WebDriver, never CDP). '
      : 'Safari engine label (engine-equivalent WebKit — real Safari requires the remote WebDriver endpoint). ')
    : '';
  // Phase 02 (#24437): Edge provenance — REAL Microsoft Edge via the Edge
  // connection layer when the resolver upgraded the row (msedge channel
  // executable, never a Chromium substitution); honest engine-equivalent
  // label otherwise.
  const edgeProvenance = row.browserCode === 'edge'
    ? (row.browserSupport?.realEdge
      ? 'REAL Microsoft Edge via the Edge connection layer (Playwright msedge channel). '
      : 'Chromium engine label (engine-equivalent — real Edge requires the Edge connection layer). ')
    : '';
  const execution = row.browserCode === 'safari' && row.browserSupport?.realSafari
    ? 'real Safari via WebDriver'
    : ({ browser_emulation: 'Browser emulation. Physical-device coverage requires a separate run.', simulator: 'Browser-engine simulation.', emulator: 'Emulated device.', physical_device: 'Physical device.', virtual_machine: 'Virtual machine.' })[row.executionType] || 'Execution follows the selected environment.';
  return result('ready', title, `${device ? `${device}. ` : ''}${safariProvenance}${edgeProvenance}${execution} Ready for this test run.`, 'change', 'Change browser');
}

export function renderQaBrowserStatus(model, document) {
  const root = document.getElementById('qa-browser-status');
  if (!root) return;
  root.dataset.state = model.state;
  document.getElementById('qa-browser-status-title').textContent = model.title;
  document.getElementById('qa-browser-status-detail').textContent = model.detail;
  document.getElementById('qa-browser-status-badge').textContent = model.state === 'ready' ? 'Ready' : model.state === 'loading' ? 'Checking' : 'Action needed';
  const action = document.getElementById('qa-browser-status-action');
  action.hidden = !model.action; action.disabled = model.state === 'loading';
  action.dataset.action = model.action || ''; action.textContent = model.actionLabel || '';
}
