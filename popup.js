/**
 * TabUnloader — popup controller.
 * Reads settings from chrome.storage.local, live tab state from the service
 * worker (which uses tabs.query — never triggering page loads), and sends
 * user actions to the service worker for safe, single-owner execution.
 */

import {
  SETTINGS_KEY,
  normalizeSettings,
  applyTheme,
  describeTab,
  formatTimeout,
  effectiveTimeoutSeconds,
  TIMEOUT_PRESETS,
  isInternalUrl,
  urlExcluded
} from './common.js';

const $ = (id) => document.getElementById(id);
const MAX_CLOSED_TAB_HISTORY = 25;

let settings = normalizeSettings(null);
let snapshot = null;
let currentTab = null;
let confirmAllUntil = 0;
let switchAwayUntil = 0;

/* ---------------- helpers ---------------- */

function feedback(message, kind = 'ok') {
  const el = $('feedback');
  el.textContent = message || '';
  el.className = `feedback ${kind}`;
  if (message) setTimeout(() => { el.textContent = ''; }, 7000);
}

function makeDuplicateActionButton(action, label, pathData) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'duplicate-action';
  button.dataset.action = action;
  button.setAttribute('aria-label', label);
  button.title = label;

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('width', '16');
  icon.setAttribute('height', '16');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = pathData;
  button.appendChild(icon);
  return button;
}

function makeDuplicateOpenButton(tab, role) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'duplicate-open';
  button.dataset.action = 'activateTab';
  button.setAttribute('aria-label', `Open ${role} tab: ${tab.title || tab.url}`);
  button.title = `Open ${tab.title || tab.url}`;

  const label = document.createElement('span');
  label.className = 'duplicate-label';
  label.textContent = role === 'original' ? 'Original' : 'Duplicate';
  const info = document.createElement('span');
  info.className = 'duplicate-info';
  info.textContent = tab.title || tab.url;
  info.title = tab.url;
  button.append(label, info);
  return button;
}

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    return { ok: false, message: String(err?.message || err) };
  }
}

async function saveSettings(patch) {
  settings = normalizeSettings({ ...settings, ...patch });
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  applyTheme(settings.theme);
  render();
}

function protectedSet() {
  return new Set(snapshot?.protectedIds || []);
}

function loadedSet() {
  return new Set(snapshot?.loadedIds || []);
}

/* ---------------- rendering ---------------- */

function render() {
  const counts = snapshot?.counts || {};
  const paused = Boolean(snapshot?.paused);
  const stats = snapshot?.stats || { auto: 0, manual: 0, failed: 0 };
  const timeout = effectiveTimeoutSeconds(settings);

  applyTheme(settings.theme);

  // Header status
  let statusText;
  if (!settings.autoUnload) statusText = 'Automatic unloading: off';
  else if (paused) statusText = 'Automatic unloading: paused';
  else if (timeout === 0) statusText = 'Automatic unloading: never (timer set to Never)';
  else statusText = `Automatic unloading: on · after ${formatTimeout(timeout)}`;
  $('header-status').textContent = statusText;

  // Startup protection
  $('startup-toggle').checked = Boolean(settings.loadActiveTabOnStartup);
  const startupBadge = $('startup-badge');
  if (!settings.startupProtection) {
    startupBadge.textContent = 'Off';
    startupBadge.className = 'badge warn';
  } else {
    const waiting = counts.waiting ?? 0;
    const guarded = counts.guarded ?? 0;
    if (guarded > 0) {
      startupBadge.textContent = `On · ${guarded} restored still loaded`;
      startupBadge.className = 'badge warn';
    } else {
      startupBadge.textContent = waiting > 0 ? `On · ${waiting} waiting` : 'On';
      startupBadge.className = 'badge ok';
    }
  }

  // Inactivity controls
  $('auto-toggle').checked = Boolean(settings.autoUnload);
  const autoBadge = $('auto-badge');
  autoBadge.textContent = paused ? 'Paused' : settings.autoUnload ? 'On' : 'Off';
  autoBadge.className = `badge ${paused ? 'warn' : settings.autoUnload ? 'ok' : 'err'}`;

  const select = $('timeout-select');
  const isPreset = TIMEOUT_PRESETS.includes(settings.inactivitySeconds);
  select.value = settings.customMode ? 'custom' : String(isPreset ? settings.inactivitySeconds : 'custom');
  $('custom-note').classList.toggle('hidden', !settings.customMode);

  const pauseBtn = $('pause-btn');
  pauseBtn.textContent = paused ? 'Resume automatic unloading' : 'Pause automatic unloading';
  pauseBtn.disabled = !settings.autoUnload;

  // Dashboard
  $('stat-total').textContent = counts.total ?? '–';
  $('stat-loaded').textContent = counts.loaded ?? '–';
  $('stat-unloaded').textContent = counts.unloaded ?? '–';
  $('stat-protected').textContent = counts.protected ?? '–';
  $('stat-detail').textContent =
    `Waiting for activation: ${counts.waiting ?? 0} · Excluded by rules: ${counts.excluded ?? 0} · ` +
    `This session — auto-unloaded: ${stats.auto}, manually: ${stats.manual}, failed attempts: ${stats.failed}`;

  // "Still loaded" breakdown — why every loaded tab is holding memory.
  const loadedTabs = Array.isArray(snapshot?.loadedTabs) ? snapshot.loadedTabs : [];
  const loadedSection = $('loaded-section');
  const loadedList = $('loaded-list');
  if (loadedTabs.length === 0) {
    loadedSection.classList.add('hidden');
  } else {
    loadedSection.classList.remove('hidden');
    loadedList.textContent = '';
    const shown = loadedTabs.slice(0, 10);
    for (const item of shown) {
      const li = document.createElement('li');
      const host = document.createElement('span');
      host.className = 'loaded-host';
      host.textContent = item.host;
      const reason = document.createElement('span');
      reason.className = `loaded-reason${item.active ? ' accent-text' : ''}`;
      reason.textContent = item.reason;
      li.append(host, reason);
      loadedList.appendChild(li);
    }
    if (loadedTabs.length > shown.length) {
      const li = document.createElement('li');
      li.className = 'muted small';
      li.textContent = `+${loadedTabs.length - shown.length} more loaded tab(s)`;
      loadedList.appendChild(li);
    }
    $('loaded-tip').classList.toggle('hidden', !(settings.inactivitySeconds > 30 || settings.customMode));
  }

  const duplicateGroups = Array.isArray(snapshot?.duplicateGroups) ? snapshot.duplicateGroups : [];
  const duplicateList = $('duplicate-list');
  duplicateList.textContent = '';
  $('duplicate-count').textContent = String(
    duplicateGroups.reduce((count, group) => count + group.duplicates.length, 0)
  );
  const undoStack = Array.isArray(snapshot?.closedTabUndo) ? snapshot.closedTabUndo : [];
  const redoStack = Array.isArray(snapshot?.closedTabRedo) ? snapshot.closedTabRedo : [];
  const nextUndo = undoStack[0];
  const nextRedo = redoStack[0];
  $('undo-closed-row').classList.toggle('hidden', !nextUndo && !nextRedo);
  $('undo-close-tab').textContent = `Undo${undoStack.length ? ` (${undoStack.length})` : ''}`;
  $('undo-close-tab').disabled = !nextUndo;
  $('redo-close-tab').textContent = `Redo${redoStack.length ? ` (${redoStack.length})` : ''}`;
  $('redo-close-tab').disabled = !nextRedo;
  $('last-closed-title').textContent = nextUndo || nextRedo
    ? `Next: ${(nextUndo || nextRedo).title || (nextUndo || nextRedo).url}`
    : '';
  $('last-closed-title').title = (nextUndo || nextRedo)?.url || '';
  $('duplicate-empty').classList.toggle('hidden', duplicateGroups.length > 0);
  for (const group of duplicateGroups) {
    const groupHeader = document.createElement('li');
    groupHeader.className = 'duplicate-group-header';
    const groupLabel = document.createElement('span');
    groupLabel.className = 'muted small';
    groupLabel.textContent = `${group.duplicates.length} duplicate tab${group.duplicates.length === 1 ? '' : 's'}`;
    const closeGroupButton = document.createElement('button');
    closeGroupButton.type = 'button';
    closeGroupButton.className = 'btn compact duplicate-group-close';
    closeGroupButton.dataset.action = 'closeDuplicateTabs';
    closeGroupButton.dataset.originalTabId = String(group.original.id);
    closeGroupButton.textContent = `Close all (${group.duplicates.length})`;
    closeGroupButton.disabled = group.duplicates.length > MAX_CLOSED_TAB_HISTORY;
    if (closeGroupButton.disabled) {
      closeGroupButton.title = `Close at most ${MAX_CLOSED_TAB_HISTORY} duplicates at once to keep the action undoable.`;
    }
    groupHeader.append(groupLabel, closeGroupButton);
    duplicateList.appendChild(groupHeader);

    const tabs = [
      { ...group.original, role: 'original' },
      ...group.duplicates.map((tab) => ({ ...tab, role: 'duplicate' }))
    ];
    for (const tab of tabs) {
      const row = document.createElement('li');
      row.className = `duplicate-row duplicate-tab-row ${tab.role}-row`;
      row.dataset.role = tab.role;
      row.dataset.tabId = String(tab.id);
      const openButton = makeDuplicateOpenButton(tab, tab.role);
      const viewButton = makeDuplicateActionButton(
        'activateTab',
        `View ${tab.role} tab: ${tab.title || tab.url}`,
        '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/>'
      );
      const keepButton = makeDuplicateActionButton(
        'keepDuplicateTab',
        `Keep this tab and close the other ${group.duplicates.length} duplicate tab(s)`,
        '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>'
      );
      keepButton.classList.add('duplicate-keep');
      keepButton.disabled = group.duplicates.length > MAX_CLOSED_TAB_HISTORY;
      if (keepButton.disabled) {
        keepButton.title = `Close at most ${MAX_CLOSED_TAB_HISTORY} duplicates at once to keep the action undoable.`;
      }
      const closeButton = makeDuplicateActionButton(
        'closeTab',
        `Close ${tab.role} tab: ${tab.title || tab.url}`,
        '<path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
      );
      closeButton.classList.add('duplicate-close');
      row.append(openButton, keepButton, viewButton, closeButton);
      duplicateList.appendChild(row);
    }
  }

  const memEl = $('memory-estimate');
  if (settings.showMemoryEstimate) {
    memEl.classList.remove('hidden');
    memEl.textContent =
      `Rough estimate (not measured): ~${(counts.unloaded ?? 0) * settings.estimateMBPerTab} MB ` +
      `(${settings.estimateMBPerTab} MB × ${counts.unloaded ?? 0} unloaded tabs). Chrome does not ` +
      `expose per-tab memory to extensions, so treat this as an approximation only.`;
  } else {
    memEl.classList.add('hidden');
  }

  // Current tab
  const badge = $('tab-badge');
  if (!currentTab) {
    badge.textContent = 'Unknown';
    badge.className = 'badge warn';
    $('tab-title').textContent = 'No active tab found';
    $('tab-url').textContent = '';
    $('protection-expiry').classList.add('hidden');
  } else {
    const desc = describeTab(currentTab, {
      settings,
      protectedIds: protectedSet(),
      loadedIds: loadedSet()
    });
    const duplicateIds = new Set(
      duplicateGroups.flatMap((group) => group.duplicates.map((tab) => tab.id))
    );
    badge.textContent = duplicateIds.has(currentTab.id) ? 'Duplicate tab' : desc.label;
    badge.className = `badge ${duplicateIds.has(currentTab.id) ? 'warn' : badgeClassFor(desc.state)}`;
    $('tab-title').textContent = currentTab.title || '(untitled)';
    $('tab-url').textContent = currentTab.url || '';
    const expiresAt = Number(snapshot?.protectionExpiry?.[currentTab.id]);
    const expiryNote = $('protection-expiry');
    if (protectedSet().has(currentTab.id) && expiresAt > Date.now()) {
      expiryNote.textContent = `Temporary protection expires in ${formatTimeout(
        Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000))
      )}.`;
      expiryNote.classList.remove('hidden');
    } else {
      expiryNote.classList.add('hidden');
    }
  }

  // Actions
  const unloadCurrent = $('unload-current');
  const switchAwayMode = Date.now() < switchAwayUntil;
  unloadCurrent.textContent = switchAwayMode
    ? 'Switch away \u0026 unload this tab'
    : 'Unload this tab';
  unloadCurrent.classList.toggle('danger', switchAwayMode);
  unloadCurrent.disabled =
    !currentTab || currentTab.discarded || isInternalUrl(currentTab?.url);

  const unloadAll = $('unload-all');
  const confirming = Date.now() < confirmAllUntil;
  const eligibleCount = counts.unloadable ?? 0;
  unloadAll.textContent = confirming
    ? 'Confirm: unload them now'
    : eligibleCount > 0
      ? `Unload ${eligibleCount} inactive tab${eligibleCount === 1 ? '' : 's'}`
      : 'Unload all eligible inactive tabs';
  unloadAll.classList.toggle('danger', confirming);
  // Stay clickable whenever there is anything to act on: protections can leave
  // nothing eligible, and the click then reports what was skipped and why
  // instead of leaving a dead button (which looked like "no tabs are loaded").
  unloadAll.disabled = (counts.candidates ?? 0) === 0 && !confirming;

  const protectBtn = $('protect-current');
  const isProtected = currentTab ? protectedSet().has(currentTab.id) : false;
  const isExcluded = currentTab ? urlExcluded(currentTab.url, settings.exclusions) : false;
  protectBtn.disabled = !currentTab;
  protectBtn.textContent = isProtected
    ? 'Unprotect this tab'
    : isExcluded
      ? 'Unprotect (remove site rule)'
      : 'Protect this tab';

  const keepBtn = $('keep-loaded');
  keepBtn.disabled = !currentTab || isInternalUrl(currentTab?.url);
  keepBtn.textContent =
    settings.keepLoadedMode === 'permanent'
      ? 'Keep this tab loaded (always)'
      : 'Keep this tab loaded (session)';
}

function badgeClassFor(state) {
  switch (state) {
    case 'active':
    case 'loaded':
      return 'ok';
    case 'waiting':
      return 'accent';
    case 'protected':
    case 'excluded':
      return 'warn';
    case 'unloaded':
      return '';
    default:
      return 'err';
  }
}

/* ---------------- data ---------------- */

async function refresh() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  settings = normalizeSettings(stored[SETTINGS_KEY]);
  snapshot = await send({ type: 'snapshot' });
  if (!snapshot?.ok) {
    feedback(snapshot?.message || 'Could not read extension state.', 'err');
    snapshot = null;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  currentTab = tab || null;
  render();
}

let duplicateRefreshTimer = null;
function schedulePopupRefresh() {
  if (duplicateRefreshTimer !== null) clearTimeout(duplicateRefreshTimer);
  duplicateRefreshTimer = setTimeout(() => {
    duplicateRefreshTimer = null;
    void refresh();
  }, 150);
}

/* ---------------- events ---------------- */

$('startup-toggle').addEventListener('change', (e) => {
  void saveSettings({ loadActiveTabOnStartup: e.target.checked });
});

$('auto-toggle').addEventListener('change', (e) => {
  void saveSettings({ autoUnload: e.target.checked });
});

$('timeout-select').addEventListener('change', (e) => {
  const value = e.target.value;
  if (value === 'custom') {
    void saveSettings({ customMode: true });
    feedback('Custom timeout is edited in Settings.', 'info');
  } else {
    void saveSettings({ inactivitySeconds: Number(value), customMode: false });
  }
});

$('custom-edit').addEventListener('click', () => void chrome.runtime.openOptionsPage());

$('pause-btn').addEventListener('click', async () => {
  const res = await send({ type: 'togglePause' });
  if (res?.ok) {
    feedback(res.paused ? 'Automatic unloading paused for this session.' : 'Automatic unloading resumed.', 'info');
    if (snapshot) snapshot.paused = res.paused;
    render();
  } else {
    feedback(res?.message || 'Could not change pause state.', 'err');
  }
});

$('unload-current').addEventListener('click', async () => {
  const usingSwitchAway = Date.now() < switchAwayUntil;
  const res = await send({ type: 'unloadCurrent', switchAway: usingSwitchAway });
  if (!res?.ok && currentTab?.active && /currently in focus/.test(res?.message || '')) {
    // Chrome refuses to discard the focused tab — offer the explicit fallback.
    switchAwayUntil = Date.now() + 6000;
    feedback(
      'Chrome cannot unload the tab you are currently on. Click the button again to switch to the next tab and unload this one.',
      'info'
    );
    render();
    setTimeout(render, 6100);
    return;
  }
  switchAwayUntil = 0;
  feedback(res?.message || (res?.ok ? 'Tab unloaded.' : 'Could not unload the tab.'), res?.ok ? 'ok' : 'err');
  await refresh();
});

$('unload-all').addEventListener('click', async () => {
  // Only ask for confirmation when the click will actually unload something.
  if ((snapshot?.counts?.unloadable ?? 0) > 0 && Date.now() >= confirmAllUntil) {
    confirmAllUntil = Date.now() + 5000;
    feedback('Click again to confirm — eligible inactive tabs will be unloaded (never the active one).', 'info');
    render();
    setTimeout(render, 5100);
    return;
  }
  confirmAllUntil = 0;
  const res = await send({ type: 'unloadAll' });
  if (res?.ok) {
    const parts = [`${res.discarded} tab(s) unloaded`];
    if (res.failed) parts.push(`${res.failed} could not be unloaded`);
    if (res.skipped) parts.push(`${res.skipped} skipped (${res.skippedText})`);
    feedback(parts.join(' · '), res.failed || res.skipped ? 'info' : 'ok');
  } else {
    feedback(res?.message || 'Unload-all failed.', 'err');
  }
  await refresh();
});

$('protect-current').addEventListener('click', async () => {
  if (!currentTab) return;
  if (protectedSet().has(currentTab.id)) {
    const res = await send({ type: 'setProtected', tabId: currentTab.id, value: false });
    feedback(res?.ok ? 'Tab unprotected — normal rules apply again.' : res?.message, res?.ok ? 'ok' : 'err');
  } else if (urlExcluded(currentTab.url, settings.exclusions)) {
    const res = await send({ type: 'removeSiteRule', tabId: currentTab.id });
    feedback(res?.message || 'Done.', res?.ok ? 'ok' : 'err');
  } else {
    const res = await send({ type: 'setProtected', tabId: currentTab.id, value: true });
    feedback(res?.ok ? 'Tab protected from automatic unloading.' : res?.message, res?.ok ? 'ok' : 'err');
  }
  await refresh();
});

$('keep-loaded').addEventListener('click', async () => {
  if (!currentTab) return;
  const res = await send({ type: 'keepLoaded', tabId: currentTab.id });
  feedback(res?.message || (res?.ok ? 'Tab kept loaded.' : 'Could not update protection.'), res?.ok ? 'ok' : 'err');
  await refresh();
});

$('open-options').addEventListener('click', () => void chrome.runtime.openOptionsPage());

$('duplicate-list').addEventListener('contextmenu', (event) => {
  const row = event.target.closest('.duplicate-tab-row[data-role="duplicate"]');
  if (!row) return;
  event.preventDefault();
  const menu = $('duplicate-context-menu');
  menu.dataset.tabId = row.dataset.tabId;
  menu.classList.remove('hidden');
  const bounds = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(event.clientX, window.innerWidth - bounds.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(event.clientY, window.innerHeight - bounds.height - 4))}px`;
});

$('duplicate-list').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (button?.dataset.action === 'closeDuplicateTabs') {
    const originalTabId = Number(button.dataset.originalTabId);
    if (!Number.isInteger(originalTabId)) return;
    button.disabled = true;
    const result = await send({ type: 'closeDuplicateTabs', originalTabId });
    feedback(
      result?.message || (result?.ok ? 'Duplicates closed.' : 'Could not close the duplicates.'),
      result?.ok && result?.complete !== false ? 'ok' : 'err'
    );
    await refresh();
    return;
  }

  const row = event.target.closest('.duplicate-tab-row');
  if (!row) return;
  const action = button?.dataset.action || 'activateTab';
  const tabId = Number(row.dataset.tabId);
  if (!Number.isInteger(tabId)) return;
  const result = await send({ type: action, tabId });
  if (!result?.ok) {
    feedback(result?.message || `Could not ${action === 'closeTab' ? 'close' : 'open'} tab.`, 'err');
    return;
  }
  if (action === 'closeTab' || action === 'keepDuplicateTab') {
    feedback(
      result.message || (action === 'closeTab' ? 'Tab closed.' : 'Duplicate tabs cleaned up.'),
      result.complete === false ? 'err' : 'ok'
    );
    await refresh();
  }
});

$('undo-close-tab').addEventListener('click', async () => {
  await runCloseHistoryAction('undoCloseTab');
});

$('redo-close-tab').addEventListener('click', async () => {
  await runCloseHistoryAction('redoCloseTab');
});

async function runCloseHistoryAction(type) {
  $('undo-close-tab').disabled = true;
  $('redo-close-tab').disabled = true;
  const result = await send({ type });
  feedback(
    result?.message || (result?.ok ? 'Done.' : 'Could not update tab history.'),
    result?.ok ? 'ok' : 'err'
  );
  await refresh();
}

$('duplicate-context-menu').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const menu = $('duplicate-context-menu');
  const tabId = Number(menu.dataset.tabId);
  const action = button.dataset.action;
  menu.classList.add('hidden');
  const result = await send({ type: action, tabId });
  if (action === 'showOriginal') {
    feedback(result?.ok ? 'Moved to the original tab.' : result?.message || 'Could not find the original tab.', result?.ok ? 'ok' : 'err');
  } else {
    feedback(result?.message || (result?.ok ? 'Tab unloaded.' : 'Could not unload the tab.'), result?.ok ? 'ok' : 'err');
    await refresh();
  }
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('#duplicate-context-menu')) {
    $('duplicate-context-menu').classList.add('hidden');
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') $('duplicate-context-menu').classList.add('hidden');
});

$('copy-diagnostics').addEventListener('click', async () => {
  await refresh(); // make sure the snapshot is current
  const desc = currentTab
    ? describeTab(currentTab, { settings, protectedIds: protectedSet(), loadedIds: loadedSet() })
    : null;
  const text = [
    `TabUnloader diagnostics — ${new Date().toISOString()}`,
    `UA: ${navigator.userAgent}`,
    `Settings: ${JSON.stringify(settings)}`,
    `Paused: ${Boolean(snapshot?.paused)}`,
    `Session stats (auto/manual/failed): ${JSON.stringify(snapshot?.stats)}`,
    `Counts: ${JSON.stringify(snapshot?.counts)}`,
    `Startup gate active: ${Boolean(snapshot?.startupActive)}`,
    `Protected tab ids: ${JSON.stringify(snapshot?.protectedIds || [])}`,
    `Current tab: ${currentTab ? JSON.stringify({ id: currentTab.id, url: currentTab.url, active: currentTab.active, discarded: currentTab.discarded, pinned: currentTab.pinned, audible: currentTab.audible }) : 'none'} → ${desc ? desc.label : 'n/a'}`
  ].join('\n');
  try {
    await navigator.clipboard.writeText(text);
    feedback('Diagnostics copied to the clipboard — paste it where you need help.', 'ok');
  } catch (err) {
    feedback(`Could not copy diagnostics: ${err?.message || err}`, 'err');
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SETTINGS_KEY]) {
    settings = normalizeSettings(changes[SETTINGS_KEY].newValue);
    render();
  }
});

chrome.tabs.onCreated.addListener(schedulePopupRefresh);
chrome.tabs.onRemoved.addListener(schedulePopupRefresh);
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === 'complete') schedulePopupRefresh();
});

void refresh();
