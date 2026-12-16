/**
 * TabUnloader — Manifest V3 service worker.
 *
 * Responsibilities:
 *  - Startup protection: keep session-restored tabs unloaded until the user
 *    activates them (strongest behavior Chrome's APIs allow — see README).
 *  - Inactivity unloading: discard loaded inactive tabs after the configured
 *    timeout using chrome.alarms-driven sweeps (no long-lived timers/polling).
 *  - Manual controls & statistics for the popup via runtime messaging.
 *  - Event-driven state, persisted in chrome.storage.session so it survives
 *    service-worker suspension; chrome.storage.local holds user settings.
 *
 * Unloading uses chrome.tabs.discard(); tabs are closed only by an explicit
 * user-requested close action in the duplicate-tabs popup.
 */

import {
  SETTINGS_KEY,
  DEFAULT_SETTINGS,
  normalizeSettings,
  effectiveTimeoutSeconds,
  formatTimeout,
  autoEligible,
  manualEligible,
  isInternalUrl,
  hostnameOf,
  urlExcluded,
  groupDuplicateTabs
} from './common.js';

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */

const RUNTIME_KEY = 'tuRuntime';
const SWEEP_ALARM = 'tabunloader-sweep';
const MAX_CLOSED_TAB_HISTORY = 25;
const TAB_UNLOAD_MENU_ID = 'tabunloader-unload-tab';
const TAB_PROTECTION_MENU_ID = 'tabunloader-toggle-protection';
const TAB_PROTECT_15_MIN_MENU_ID = 'tabunloader-protect-15-minutes';
const TAB_PROTECT_1_HOUR_MENU_ID = 'tabunloader-protect-1-hour';
const TAB_UNLOAD_SITE_MENU_ID = 'tabunloader-unload-site-tabs';
const TAB_SHOW_ORIGINAL_MENU_ID = 'tabunloader-show-original';
const SWEEP_PERIOD_MIN = 0.5; // Chrome's minimum alarm period in packaged extensions
const STARTUP_PHASE_MS = 3 * 60 * 1000; // collect "restored" candidates for 3 minutes
const AUTO_RETRY_COOLDOWN_MS = 8 * 1000;
// Retries back off exponentially and are never abandoned: Chrome refuses to
// discard a tab while its navigation is in flight, so a tab that lost three
// races in a row used to be given up on permanently and stayed loaded for the
// rest of the session. It must still be unloaded once the page settles.
const MAX_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
// Tab/window events also sweep, so an already-expired tab is unloaded the moment
// the user interacts with the browser instead of waiting for the next alarm.
// Throttled so fast tab switching stays cheap.
const MIN_EVENT_SWEEP_INTERVAL_MS = 10 * 1000;
const BADGE_COLOR = '#2563eb';

/**
 * autoEligible() reasons that must NOT block the startup gate or a manual
 * bulk unload — those features are explicitly user-controlled and independent
 * of the inactivity timer.
 */
const POLICY_ONLY_REASONS = new Set([
  'paused',
  'auto-unload-disabled',
  'timeout-never'
]);

/* ------------------------------------------------------------------ *
 * In-memory runtime state (mirrored to chrome.storage.session)
 * ------------------------------------------------------------------ */

function freshRuntime() {
  return {
    pendingStartup: false, // startup pass not yet executed this browser session
    startupPhaseEnd: 0, // candidate collection window after startup
    startupSet: new Set(), // restored tabs that must stay unloaded until activated
    activated: new Set(), // tabs the user explicitly activated this session
    created: new Set(), // tabs created during this session (not restored)
    loaded: new Set(), // tabs observed loading/complete this session
    protectedIds: new Set(), // user-protected tabs (session scope)
    protectionExpiry: new Map(), // timed protection: tabId -> expiration timestamp
    closedTabUndo: [], // explicitly closed tabs, newest first
    closedTabRedo: [], // tabs restored by Undo, newest first
    inactiveSince: new Map(), // tabId -> ms timestamp when it became inactive
    attempts: new Map(), // tabId -> failed discard attempts since last activation
    lastAttemptAt: new Map(), // tabId -> ms timestamp (memory only, anti-thrash)
    lastActiveByWindow: new Map(), // windowId -> tabId
    lastFocusedWindow: null,
    paused: false, // session pause of automatic inactivity unloading
    stats: { auto: 0, manual: 0, failed: 0 }
  };
}

function serializeRuntime(rt) {
  return {
    pendingStartup: rt.pendingStartup,
    startupPhaseEnd: rt.startupPhaseEnd,
    startupSet: [...rt.startupSet],
    activated: [...rt.activated],
    created: [...rt.created],
    loaded: [...rt.loaded],
    protectedIds: [...rt.protectedIds],
    protectionExpiry: Object.fromEntries(rt.protectionExpiry),
    closedTabUndo: rt.closedTabUndo.map((tab) => ({ ...tab })),
    closedTabRedo: rt.closedTabRedo.map((tab) => ({ ...tab })),
    inactiveSince: Object.fromEntries(rt.inactiveSince),
    attempts: Object.fromEntries(rt.attempts),
    lastActiveByWindow: Object.fromEntries(rt.lastActiveByWindow),
    lastFocusedWindow: rt.lastFocusedWindow,
    paused: rt.paused,
    stats: { ...rt.stats }
  };
}

function deserializeRuntime(raw) {
  const rt = freshRuntime();
  if (!raw || typeof raw !== 'object') return rt;
  const arr = (v) => (Array.isArray(v) ? v.filter((n) => Number.isInteger(n)) : []);
  const entries = (v) =>
    v && typeof v === 'object'
      ? Object.entries(v).filter(([k]) => Number.isInteger(Number(k)))
      : [];
  rt.pendingStartup = Boolean(raw.pendingStartup);
  rt.startupPhaseEnd = Number(raw.startupPhaseEnd) || 0;
  rt.startupSet = new Set(arr(raw.startupSet));
  rt.activated = new Set(arr(raw.activated));
  rt.created = new Set(arr(raw.created));
  rt.loaded = new Set(arr(raw.loaded));
  rt.protectedIds = new Set(arr(raw.protectedIds));
  rt.protectionExpiry = new Map(
    entries(raw.protectionExpiry).map(([k, v]) => [Number(k), Number(v) || 0])
  );
  const normalizeClosedStack = (value) => (Array.isArray(value) ? value : [])
    .filter((tab) => tab && typeof tab.url === 'string' && tab.url)
    .slice(0, MAX_CLOSED_TAB_HISTORY)
    .map((tab) => ({
      url: tab.url,
      title: typeof tab.title === 'string' ? tab.title : '',
      windowId: Number.isInteger(tab.windowId) ? tab.windowId : undefined,
      index: Number.isInteger(tab.index) ? tab.index : undefined,
      sessionId: typeof tab.sessionId === 'string' ? tab.sessionId : null,
      tabId: Number.isInteger(tab.tabId) ? tab.tabId : null
    }));
  rt.closedTabUndo = normalizeClosedStack(raw.closedTabUndo);
  rt.closedTabRedo = normalizeClosedStack(raw.closedTabRedo);
  if (rt.closedTabUndo.length === 0 && raw.lastClosedTab?.url) {
    rt.closedTabUndo.push({
      url: raw.lastClosedTab.url,
      title: typeof raw.lastClosedTab.title === 'string' ? raw.lastClosedTab.title : '',
      windowId: Number.isInteger(raw.lastClosedTab.windowId) ? raw.lastClosedTab.windowId : undefined,
      index: Number.isInteger(raw.lastClosedTab.index) ? raw.lastClosedTab.index : undefined,
      sessionId: typeof raw.lastClosedTab.sessionId === 'string' ? raw.lastClosedTab.sessionId : null,
      tabId: null
    });
  }
  rt.inactiveSince = new Map(entries(raw.inactiveSince).map(([k, v]) => [Number(k), Number(v) || 0]));
  rt.attempts = new Map(entries(raw.attempts).map(([k, v]) => [Number(k), Number(v) || 0]));
  rt.lastActiveByWindow = new Map(
    entries(raw.lastActiveByWindow).map(([k, v]) => [Number(k), Number(v)])
  );
  rt.lastFocusedWindow = Number.isInteger(raw.lastFocusedWindow) ? raw.lastFocusedWindow : null;
  rt.paused = Boolean(raw.paused);
  rt.stats = {
    auto: Number(raw.stats?.auto) || 0,
    manual: Number(raw.stats?.manual) || 0,
    failed: Number(raw.stats?.failed) || 0
  };
  return rt;
}

let settings = normalizeSettings(null);
let rt = freshRuntime();

/* ------------------------------------------------------------------ *
 * Boot / persistence
 * ------------------------------------------------------------------ */

let readyPromise = null;
let flushTimer = null;
let sweepInFlight = null;
let lastFlushed = '';

function ensureReady() {
  if (!readyPromise) {
    readyPromise = init().catch((err) => {
      readyPromise = null; // allow retry on next wake
      throw err;
    });
  }
  return readyPromise;
}

async function init() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  settings = normalizeSettings(stored[SETTINGS_KEY]);
  if (!stored[SETTINGS_KEY]) {
    // First run: materialize defaults so the options page has a source of truth.
    await chrome.storage.local.set({ [SETTINGS_KEY]: { ...DEFAULT_SETTINGS } });
  }
  const session = await chrome.storage.session.get(RUNTIME_KEY);
  rt = session[RUNTIME_KEY] ? deserializeRuntime(session[RUNTIME_KEY]) : freshRuntime();
  lastFlushed = JSON.stringify(serializeRuntime(rt));
  await ensureAlarm();
  initBadge();
  void refreshBadge();
}

/**
 * Persist runtime state, skipping the write when nothing changed (keeps
 * storage writes minimal on idle sweeps).
 */
async function flush() {
  const payload = serializeRuntime(rt);
  const json = JSON.stringify(payload);
  if (json === lastFlushed) return;
  try {
    await chrome.storage.session.set({ [RUNTIME_KEY]: payload });
    lastFlushed = json;
  } catch (err) {
    console.warn('TabUnloader: could not persist runtime state', err);
  }
}

/** Debounced persist for chatty events (tab loading). */
function scheduleFlush() {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flush();
  }, 400);
}

/** One recurring alarm drives all scheduled work (Chrome minimum: 30s). */
async function ensureAlarm() {
  try {
    const existing = await chrome.alarms.get(SWEEP_ALARM);
    // Recreating an existing alarm restarts its schedule, which would postpone
    // every sweep whenever the worker wakes up frequently — only create it when
    // it is genuinely missing.
    if (!existing) {
      await chrome.alarms.create(SWEEP_ALARM, {
        delayInMinutes: SWEEP_PERIOD_MIN,
        periodInMinutes: SWEEP_PERIOD_MIN
      });
    }
  } catch (err) {
    console.warn('TabUnloader: could not create sweep alarm', err);
  }
}

/* ------------------------------------------------------------------ *
 * Toolbar badge — how many tabs are currently holding memory
 * ------------------------------------------------------------------ */

let badgeReady = false;
let badgeTimer = null;
let duplicateBadgeTimer = null;
const DUPLICATE_BADGE_COLOR = '#dc2626';

function initBadge() {
  if (badgeReady || !chrome.action?.setBadgeText) return;
  badgeReady = true;
  try {
    void chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  } catch {
    /* cosmetic only */
  }
}

async function setBadge(loadedCount) {
  initBadge();
  try {
    await chrome.action?.setBadgeText({ text: loadedCount > 0 ? String(loadedCount) : '' });
  } catch {
    /* the action API can be unavailable — never fail a sweep over the badge */
  }
}

async function refreshBadge() {
  try {
    const tabs = await chrome.tabs.query({});
    await setBadge(tabs.filter((t) => !t.discarded).length);
    await updateDuplicateBadges(tabs);
  } catch (err) {
    console.warn('TabUnloader badge update failed', err);
  }
}

/** Debounced badge refresh for chatty tab events. */
function scheduleBadge() {
  if (badgeTimer !== null) return;
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    void refreshBadge();
  }, 800);
}

async function updateDuplicateBadges(tabs) {
  const loadedCount = tabs.filter((tab) => !tab.discarded).length;
  const duplicates = new Set(
    groupDuplicateTabs(tabs).flatMap((group) => group.duplicates.map((tab) => tab.id))
  );

  await Promise.all(tabs.map(async (tab) => {
    const tabId = tab.id;
    const isDuplicate = duplicates.has(tabId);
    await Promise.all([
      chrome.action.setBadgeText({
        tabId,
        text: isDuplicate ? 'DUP' : loadedCount > 0 ? String(loadedCount) : ''
      }),
      chrome.action.setBadgeBackgroundColor({
        tabId,
        color: isDuplicate ? DUPLICATE_BADGE_COLOR : BADGE_COLOR
      })
    ]);
  }));
}

async function refreshDuplicateBadges() {
  try {
    const tabs = await chrome.tabs.query({});
    await setBadge(tabs.filter((tab) => !tab.discarded).length);
    await updateDuplicateBadges(tabs);
  } catch (err) {
    console.warn('TabUnloader duplicate badge update failed', err);
  }
}

function scheduleDuplicateBadges() {
  if (duplicateBadgeTimer !== null) return;
  duplicateBadgeTimer = setTimeout(() => {
    duplicateBadgeTimer = null;
    void refreshDuplicateBadges();
  }, 150);
}

/* ------------------------------------------------------------------ *
 * Core logic
 * ------------------------------------------------------------------ */

function sweepContext() {
  return { settings, protectedIds: rt.protectedIds, paused: rt.paused };
}

/** Reasons allowed by the startup gate / manual bulk unload. */
function policyAllows(tab) {
  const verdict = autoEligible(tab, sweepContext());
  return verdict.ok || POLICY_ONLY_REASONS.has(verdict.reason);
}

/**
 * Mark a tab as a session-restored candidate that must stay unloaded until
 * the user activates it. Called at startup and throughout the startup phase.
 */
function markStartupCandidate(tab) {
  if (!settings.startupProtection) return;
  if (rt.activated.has(tab.id)) return;
  if (tab.discarded) return; // already unloaded — nothing to gate
  if (tab.active && settings.loadActiveTabOnStartup) {
    rt.startupSet.delete(tab.id); // user opted to let the initial tab load
    return;
  }
  // Tabs with an opener were created by the user (e.g. middle-click), not restored.
  if (Number.isInteger(tab.openerTabId) && tab.openerTabId >= 0) {
    rt.created.add(tab.id);
    return;
  }
  rt.startupSet.add(tab.id);
}

/**
 * Try to discard one tab. kind: 'startup' | 'auto' | 'manual'.
 * Verifies the result — Chrome resolves with undefined when it refuses.
 */
async function discardTab(tab, kind) {
  const now = Date.now();
  const isAutomatic = kind !== 'manual';

  if (isAutomatic) {
    const fails = rt.attempts.get(tab.id) || 0;
    const cooldown = Math.min(MAX_RETRY_COOLDOWN_MS, AUTO_RETRY_COOLDOWN_MS * 2 ** Math.min(fails, 6));
    const last = rt.lastAttemptAt.get(tab.id) || 0;
    if (now - last < cooldown) return { ok: false, reason: 'cooldown' };
    rt.lastAttemptAt.set(tab.id, now);
    rt.attempts.set(tab.id, fails + 1);
  }

  try {
    const result = await chrome.tabs.discard(tab.id);
    if (result && result.discarded) {
      if (kind === 'manual') rt.stats.manual += 1;
      else rt.stats.auto += 1;
      rt.inactiveSince.delete(tab.id);
      rt.attempts.delete(tab.id);
      rt.lastAttemptAt.delete(tab.id);
      return { ok: true };
    }
    rt.stats.failed += 1;
    return {
      ok: false,
      reason: 'chrome-refused',
      message: tab.active
        ? 'Chrome does not allow discarding the active tab.'
        : 'Chrome refused to discard this tab (it may be internal, already reloading, or restricted).'
    };
  } catch (err) {
    rt.stats.failed += 1;
    const message = String(err?.message || err);
    if (/cannot be discarded|cannot discard/i.test(message)) {
      return { ok: false, reason: 'not-discardable', message: 'Chrome reports this tab cannot be discarded.' };
    }
    return { ok: false, reason: 'error', message };
  }
}

function prune(aliveTabs) {
  const alive = new Set(aliveTabs.map((t) => t.id));
  for (const set of [rt.startupSet, rt.activated, rt.created, rt.loaded, rt.protectedIds]) {
    for (const id of set) if (!alive.has(id)) set.delete(id);
  }
  for (const map of [rt.protectionExpiry, rt.inactiveSince, rt.attempts, rt.lastAttemptAt]) {
    for (const id of map.keys()) if (!alive.has(id)) map.delete(id);
  }
  for (const [windowId, tabId] of rt.lastActiveByWindow) {
    if (!alive.has(tabId)) rt.lastActiveByWindow.delete(windowId);
  }
}

function expireTimedProtections(now) {
  let changed = false;
  for (const [tabId, expiry] of rt.protectionExpiry) {
    if (expiry > now) continue;
    rt.protectionExpiry.delete(tabId);
    rt.protectedIds.delete(tabId);
    changed = true;
  }
  return changed;
}

/** Startup gate: discard restored tabs that are not discarded yet. */
async function gatePass(tabs) {
  if (!settings.startupProtection || rt.startupSet.size === 0) return;
  for (const tab of tabs) {
    if (!rt.startupSet.has(tab.id)) continue;
    if (rt.activated.has(tab.id)) {
      rt.startupSet.delete(tab.id); // user opened it → normal rules apply from now on
      continue;
    }
    if (tab.active && settings.loadActiveTabOnStartup) {
      rt.startupSet.delete(tab.id);
      continue;
    }
    if (tab.discarded) {
      // Already unloaded. Keep guarding it for the whole session: Chrome's
      // session-restore machinery can re-navigate a restored tab at any point
      // (not just in the first minutes), and a tab the user never opened must
      // go back to being unloaded. Activation removes it from this set.
      continue;
    }
    if (tab.active) continue; // active tabs cannot be discarded by Chrome
    if (isInternalUrl(tab.url)) continue; // chrome:// and friends
    if (!policyAllows(tab)) continue; // protected / excluded / pinned / audio rules
    await discardTab(tab, 'startup');
  }
}

/**
 * The recurring sweep. Runs every 30s via chrome.alarms and exits early
 * (without any tabs.query) when there is no scheduled work.
 */
async function doSweep() {
  await ensureReady();
  const now = Date.now();
  const startupNow = rt.pendingStartup;
  const inStartupPhase = now <= rt.startupPhaseEnd;
  const timeout = effectiveTimeoutSeconds(settings);
  const autoOn = settings.autoUnload && !rt.paused && timeout > 0;

  if (!startupNow && !inStartupPhase && rt.startupSet.size === 0 && !autoOn && rt.protectionExpiry.size === 0) {
    return; // nothing to do — no tab query, no work
  }

  const tabs = await chrome.tabs.query({});
  rt.pendingStartup = false;
  prune(tabs);
  expireTimedProtections(now);

  if (settings.startupProtection) {
    if (startupNow || inStartupPhase) {
      for (const tab of tabs) markStartupCandidate(tab);
    }
    await gatePass(tabs);
  }

  if (autoOn) {
    const ctx = sweepContext();
    for (const tab of tabs) {
      if (tab.active) {
        rt.lastActiveByWindow.set(tab.windowId, tab.id);
        rt.inactiveSince.delete(tab.id);
        continue;
      }
      if (tab.discarded) {
        rt.inactiveSince.delete(tab.id);
        continue;
      }
      const since = rt.inactiveSince.get(tab.id);
      if (since === undefined) {
        rt.inactiveSince.set(tab.id, now); // first observed inactive → start the timer
        continue;
      }
      if (now - since < timeout * 1000) continue;
      if (!autoEligible(tab, ctx).ok) continue;
      await discardTab(tab, 'auto');
    }
  } else {
    // Still track basic inactivity transitions cheaply for correct resumption.
    for (const tab of tabs) {
      if (tab.active) {
        rt.lastActiveByWindow.set(tab.windowId, tab.id);
        rt.inactiveSince.delete(tab.id);
      } else if (!tab.discarded && !rt.inactiveSince.has(tab.id)) {
        rt.inactiveSince.set(tab.id, now);
      }
    }
  }

  await flush();
  void refreshBadge(); // after the discards, so the badge shows the new total
}

let lastSweepAt = 0;

function runSweep() {
  if (sweepInFlight) return sweepInFlight;
  sweepInFlight = doSweep().finally(() => {
    sweepInFlight = null;
    lastSweepAt = Date.now();
  });
  return sweepInFlight;
}

/**
 * Sweep triggered by a tab/window event. Unloading then reacts to what the user
 * just did (switching away, closing a tab, focusing another window) instead of
 * lagging until the next 30 s alarm. Throttled to keep it cheap.
 */
function requestSweep() {
  if (Date.now() - lastSweepAt < MIN_EVENT_SWEEP_INTERVAL_MS) return;
  void runSweep().catch((e) => console.warn('TabUnloader sweep failed', e));
}

/* ------------------------------------------------------------------ *
 * Runtime messages (popup / options)
 * ------------------------------------------------------------------ */

function buildCounts(tabs) {
  const ctx = sweepContext();
  const counts = {
    total: tabs.length,
    loaded: 0,
    unloaded: 0,
    waiting: 0,
    protected: 0,
    excluded: 0,
    active: 0,
    internal: 0,
    unloadable: 0,
    candidates: 0,
    guarded: 0
  };
  for (const tab of tabs) {
    if (!tab.discarded && rt.startupSet.has(tab.id)) {
      counts.guarded += 1; // restored tab still loaded under startup guard
    }
    if (tab.discarded) {
      counts.unloaded += 1;
      if (!rt.loaded.has(tab.id)) counts.waiting += 1;
    } else {
      counts.loaded += 1;
    }
    if (tab.active) counts.active += 1;
    if (isInternalUrl(tab.url)) counts.internal += 1;
    if (rt.protectedIds.has(tab.id)) counts.protected += 1;
    if (urlExcluded(tab.url, settings.exclusions)) counts.excluded += 1;
    if (!tab.active && !tab.discarded && !isInternalUrl(tab.url)) {
      counts.candidates += 1; // anything "Unload all" could act on at all
      if (manualEligible(tab, ctx).ok) counts.unloadable += 1;
    }
  }
  return counts;
}

/** Human-readable explanations for why a tab is still loaded. */
const LOADED_REASON_TEXT = {
  'active-or-already-unloaded': 'Active in its window',
  'cannot-be-discarded': 'Cannot be discarded',
  'protected-by-user': 'Protected by you',
  'excluded-by-rules': 'Site is in your exclusions',
  pinned: 'Pinned',
  'playing-audio': 'Playing audio',
  paused: 'Automatic unloading paused',
  'auto-unload-disabled': 'Automatic unloading is off',
  'timeout-never': 'Timeout is set to Never'
};

/**
 * Per-tab breakdown of why each loaded tab is still loaded — lets the user
 * hunt down the last remaining memory consumers instead of guessing.
 */
function buildLoadedBreakdown(tabs) {
  const timeout = effectiveTimeoutSeconds(settings);
  const now = Date.now();
  const out = [];
  for (const tab of tabs) {
    if (tab.discarded || isInternalUrl(tab.url)) continue;
    const verdict = autoEligible(tab, sweepContext());
    let reason;
    if (verdict.ok) {
      const since = rt.inactiveSince.get(tab.id);
      const idleFor = since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
      reason =
        timeout === 0
          ? 'Eligible (timer set to Never)'
          : idleFor >= timeout
            ? 'Eligible — unloads at the next check'
            : `Idle ${idleFor}s of ${formatTimeout(timeout)}`;
    } else {
      const expiry = rt.protectionExpiry.get(tab.id);
      reason =
        verdict.reason === 'protected-by-user' && expiry
          ? `Protected for ${formatTimeout(Math.max(1, Math.ceil((expiry - now) / 1000)))}`
          : LOADED_REASON_TEXT[verdict.reason] || verdict.reason;
    }
    out.push({
      id: tab.id,
      host: hostnameOf(tab.url) || tab.url,
      reason,
      active: Boolean(tab.active),
      windowId: tab.windowId
    });
  }
  out.sort((a, b) => Number(b.active) - Number(a.active) || a.host.localeCompare(b.host));
  return out;
}

async function findRecentClosedSession(tab, previousSessionIds) {
  try {
    const recentlyClosed = await chrome.sessions.getRecentlyClosed({ maxResults: 25 });
    const match = recentlyClosed.find((session) => {
      if (!session.sessionId || previousSessionIds.has(session.sessionId)) return false;
      const closedTabs = session.tab ? [session.tab] : session.window?.tabs || [];
      return closedTabs.some((closedTab) =>
        closedTab.url === tab.url && (!tab.title || closedTab.title === tab.title)
      );
    });
    return match?.sessionId || null;
  } catch (err) {
    console.warn('TabUnloader could not find a restore session for the closed tab', err);
    return null;
  }
}

async function closeTabAndRecord(tabId, expectedDuplicateUrl = null) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, message: 'Tab no longer exists.' };
  if (expectedDuplicateUrl && duplicateUrlKey(tab.url) !== expectedDuplicateUrl) {
    return { ok: false, message: 'The tab changed since the duplicate list was loaded.' };
  }

  const previousSessionIds = await chrome.sessions.getRecentlyClosed({ maxResults: MAX_CLOSED_TAB_HISTORY })
    .then((sessions) => new Set(sessions.map((session) => session.sessionId).filter(Boolean)))
    .catch((err) => {
      console.warn('TabUnloader could not inspect recently closed tabs before closing', err);
      return new Set();
    });
  const closedEntry = {
    url: tab.url || '',
    title: tab.title || '',
    ...(Number.isInteger(tab.windowId) ? { windowId: tab.windowId } : {}),
    ...(Number.isInteger(tab.index) ? { index: tab.index } : {}),
    sessionId: null,
    tabId: null
  };
  const previousUndoStack = rt.closedTabUndo;
  const previousRedoStack = rt.closedTabRedo;
  rt.closedTabUndo = [closedEntry, ...previousUndoStack].slice(0, MAX_CLOSED_TAB_HISTORY);
  rt.closedTabRedo = [];
  await flush();
  try {
    await chrome.tabs.remove(tabId);
  } catch (err) {
    rt.closedTabUndo = previousUndoStack;
    rt.closedTabRedo = previousRedoStack;
    await flush();
    return { ok: false, message: String(err?.message || err) };
  }
  closedEntry.sessionId = await findRecentClosedSession(tab, previousSessionIds);
  await flush();
  return {
    ok: true,
    message: 'Tab closed. You can undo this from the popup.',
    lastClosedTab: { title: tab.title || tab.url, url: tab.url }
  };
}

function duplicateUrlKey(rawUrl) {
  try {
    const url = new URL(rawUrl);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

async function restorePreviouslyActiveTab(tab) {
  if (!Number.isInteger(tab?.id)) return;
  try {
    await chrome.tabs.get(tab.id);
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
  } catch (err) {
    console.warn('TabUnloader could not return focus to the previously active tab', err);
  }
}

async function handleMessage(msg) {
  await ensureReady();
  if (expireTimedProtections(Date.now())) {
    await flush();
    requestSweep();
  }
  switch (msg?.type) {
    case 'snapshot': {
      const tabs = await chrome.tabs.query({});
      prune(tabs);
      expireTimedProtections(Date.now());
      await flush();
      return {
        ok: true,
        settings,
        paused: rt.paused,
        stats: { ...rt.stats },
        protectedIds: [...rt.protectedIds],
        protectionExpiry: Object.fromEntries(rt.protectionExpiry),
        closedTabUndo: rt.closedTabUndo.map(({ title, url }) => ({ title, url })),
        closedTabRedo: rt.closedTabRedo.map(({ title, url }) => ({ title, url })),
        loadedIds: [...rt.loaded],
        counts: buildCounts(tabs),
        loadedTabs: buildLoadedBreakdown(tabs),
        duplicateGroups: groupDuplicateTabs(tabs).map((group) => ({
          url: group.url,
          original: {
            id: group.original.id,
            title: group.original.title || group.original.url,
            url: group.original.url,
            windowId: group.original.windowId
          },
          duplicates: group.duplicates.map((tab) => ({
            id: tab.id,
            title: tab.title || tab.url,
            url: tab.url,
            windowId: tab.windowId
          }))
        })),
        startupActive: rt.pendingStartup || Date.now() <= rt.startupPhaseEnd
      };
    }

    case 'showOriginal': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      const tabs = await chrome.tabs.query({});
      const group = groupDuplicateTabs(tabs).find(
        (item) => item.duplicates.some((tab) => tab.id === tabId)
      );
      if (!group) return { ok: false, message: 'No matching original tab is open.' };
      if (group.original.windowId !== tabs.find((tab) => tab.id === tabId)?.windowId) {
        await chrome.windows.update(group.original.windowId, { focused: true });
      }
      await chrome.tabs.update(group.original.id, { active: true });
      return { ok: true, originalTabId: group.original.id };
    }

    case 'activateTab': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'Tab no longer exists.' };
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.tabs.update(tabId, { active: true });
      return { ok: true, tabId };
    }

    case 'closeTab': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      return closeTabAndRecord(tabId);
    }

    case 'closeDuplicateTabs': {
      const originalTabId = Number(msg.originalTabId);
      if (!Number.isInteger(originalTabId)) return { ok: false, message: 'Invalid original tab id.' };
      const tabs = await chrome.tabs.query({});
      const group = groupDuplicateTabs(tabs).find((item) => item.original.id === originalTabId);
      if (!group) return { ok: false, message: 'This duplicate group is no longer open.' };
      if (group.duplicates.length > MAX_CLOSED_TAB_HISTORY) {
        return {
          ok: false,
          message: `This group has more than ${MAX_CLOSED_TAB_HISTORY} duplicates. Close a smaller batch to keep it undoable.`
        };
      }

      const results = [];
      for (const duplicate of group.duplicates) {
        results.push(await closeTabAndRecord(duplicate.id, group.url));
      }
      const closedCount = results.filter((result) => result.ok).length;
      const failedCount = results.length - closedCount;
      if (closedCount === 0) {
        return {
          ok: false,
          message: results[0]?.message || 'No duplicate tabs could be closed.'
        };
      }
      return {
        ok: true,
        complete: failedCount === 0,
        closedCount,
        message: failedCount === 0
          ? `Closed ${closedCount} duplicate tab(s). Undo will restore them in reverse order.`
          : `Closed ${closedCount} duplicate tab(s); ${failedCount} could not be closed.`
      };
    }

    case 'keepDuplicateTab': {
      const keepTabId = Number(msg.tabId);
      if (!Number.isInteger(keepTabId)) return { ok: false, message: 'Invalid tab id.' };
      const tabs = await chrome.tabs.query({});
      const group = groupDuplicateTabs(tabs).find((item) =>
        item.original.id === keepTabId ||
        item.duplicates.some((tab) => tab.id === keepTabId)
      );
      if (!group) return { ok: false, message: 'This duplicate group is no longer open.' };
      if (group.duplicates.length > MAX_CLOSED_TAB_HISTORY) {
        return {
          ok: false,
          message: `This group has more than ${MAX_CLOSED_TAB_HISTORY} duplicates. Close a smaller batch to keep it undoable.`
        };
      }

      const groupTabs = [group.original, ...group.duplicates];
      const keepTab = groupTabs.find((tab) => tab.id === keepTabId);
      if (!keepTab) return { ok: false, message: 'The selected tab is no longer in this group.' };
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const results = [];
      for (const tab of groupTabs) {
        if (tab.id !== keepTabId) {
          results.push(await closeTabAndRecord(tab.id, group.url));
        }
      }

      const closedCount = results.filter((result) => result.ok).length;
      const failedCount = results.length - closedCount;
      if (closedCount === 0) {
        return {
          ok: false,
          message: results[0]?.message || 'No other duplicate tabs could be closed.'
        };
      }

      let focusFailed = false;
      if (activeTab && activeTab.id !== keepTabId && groupTabs.some((tab) => tab.id === activeTab.id)) {
        try {
          await chrome.windows.update(keepTab.windowId, { focused: true });
          await chrome.tabs.update(keepTabId, { active: true });
        } catch (err) {
          focusFailed = true;
          console.warn('TabUnloader could not activate the kept duplicate tab', err);
        }
      }
      const complete = failedCount === 0 && !focusFailed;
      const message = failedCount
        ? `Kept the selected tab and closed ${closedCount}; ${failedCount} other duplicate tab(s) could not be closed.`
        : focusFailed
          ? `Kept the selected tab and closed ${closedCount} others, but could not switch to it.`
          : `Kept the selected tab and closed ${closedCount} other duplicate tab(s). Undo restores them in reverse order.`;
      return { ok: true, complete, closedCount, message };
    }

    case 'undoCloseTab': {
      const entry = rt.closedTabUndo[0];
      if (!entry) return { ok: false, message: 'There are no closed tabs to undo.' };
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const tabsBeforeRestore = await chrome.tabs.query({});
      let restoredTabId = null;
      if (entry.sessionId) {
        try {
          const restored = await chrome.sessions.restore(entry.sessionId);
          if (restored) {
            const restoredTabs = await chrome.tabs.query({});
            const existingIds = new Set(tabsBeforeRestore.map((tab) => tab.id));
            const newlyRestored = restoredTabs.find((tab) =>
              !existingIds.has(tab.id) &&
              tab.url === entry.url &&
              (!entry.title || tab.title === entry.title)
            );
            const restoredSessionTab = restored.tab ||
              restored.window?.tabs?.find((tab) =>
                tab.url === entry.url && (!entry.title || tab.title === entry.title)
              );
            restoredTabId = newlyRestored?.id ??
              (Number.isInteger(restoredSessionTab?.id) ? restoredSessionTab.id : null);
          }
        } catch (err) {
          console.warn('TabUnloader session restore failed; reopening the saved URL instead', err);
        }
      }
      let restoredBySession = Boolean(restoredTabId);
      if (!restoredTabId) {
        if (!entry.url || isInternalUrl(entry.url)) {
          return { ok: false, message: 'Chrome cannot restore this tab and its saved URL cannot be reopened.' };
        }
        try {
          const createdTab = await chrome.tabs.create({
            url: entry.url,
            active: false,
            ...(Number.isInteger(entry.windowId) ? { windowId: entry.windowId } : {}),
            ...(Number.isInteger(entry.index) ? { index: entry.index } : {})
          });
          restoredTabId = createdTab.id;
        } catch (err) {
          return { ok: false, message: `Could not reopen the tab: ${String(err?.message || err)}` };
        }
      }

      await restorePreviouslyActiveTab(activeTab);
      rt.closedTabUndo.shift();
      rt.closedTabRedo.unshift({ ...entry, tabId: restoredTabId, sessionId: null });
      rt.closedTabRedo = rt.closedTabRedo.slice(0, MAX_CLOSED_TAB_HISTORY);
      await flush();
      return {
        ok: true,
        restored: restoredBySession ? 'session' : 'url',
        message: restoredBySession
          ? 'Tab restored in the background. You can redo this action from the popup.'
          : 'Tab reopened in the background from its saved URL; its previous page state could not be restored.'
      };
    }

    case 'redoCloseTab': {
      const entry = rt.closedTabRedo[0];
      if (!entry) return { ok: false, message: 'There are no undone tab closes to redo.' };
      if (!Number.isInteger(entry.tabId)) {
        return { ok: false, message: 'Could not identify the restored tab to close again.' };
      }
      const tab = await chrome.tabs.get(entry.tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'The restored tab is no longer open.' };
      const previousSessionIds = await chrome.sessions.getRecentlyClosed({ maxResults: MAX_CLOSED_TAB_HISTORY })
        .then((sessions) => new Set(sessions.map((session) => session.sessionId).filter(Boolean)))
        .catch((err) => {
          console.warn('TabUnloader could not inspect recently closed tabs before redo', err);
          return new Set();
        });
      const previousUndoStack = rt.closedTabUndo.slice();
      rt.closedTabRedo.shift();
      rt.closedTabUndo.unshift({ ...entry, tabId: null, sessionId: null });
      rt.closedTabUndo = rt.closedTabUndo.slice(0, MAX_CLOSED_TAB_HISTORY);
      await flush();
      try {
        await chrome.tabs.remove(tab.id);
      } catch (err) {
        rt.closedTabUndo = previousUndoStack;
        rt.closedTabRedo.unshift(entry);
        await flush();
        return { ok: false, message: String(err?.message || err) };
      }
      rt.closedTabUndo[0].sessionId = await findRecentClosedSession(tab, previousSessionIds);
      await flush();
      return { ok: true, message: 'Redo complete. You can undo this close from the popup.' };
    }

    case 'unloadContextTab': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      let tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'Tab no longer exists.' };
      if (tab.discarded) return { ok: false, message: 'This tab is already unloaded.' };
      if (isInternalUrl(tab.url)) {
        return { ok: false, message: 'Chrome does not allow unloading browser pages.' };
      }

      let switchedAway = false;
      if (tab.active) {
        const windowTabs = (await chrome.tabs.query({ windowId: tab.windowId }))
          .sort((a, b) => a.index - b.index);
        const index = windowTabs.findIndex((item) => item.id === tabId);
        const next = windowTabs[index + 1] || windowTabs[index - 1];
        if (!next) {
          return { ok: false, message: 'This is the only tab in the window, so Chrome cannot unload it.' };
        }
        await chrome.tabs.update(next.id, { active: true });
        tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab) return { ok: false, message: 'Tab no longer exists.' };
        switchedAway = true;
      }

      const res = await discardTab(tab, 'manual');
      await flush();
      void refreshBadge();
      if (!res.ok) {
        return { ok: false, message: res.message || 'Chrome did not permit discarding this tab.' };
      }
      return {
        ok: true,
        message: switchedAway
          ? 'Switched to another tab and unloaded this one. It stays open.'
          : 'Tab unloaded. It stays open and reloads when you activate it.'
      };
    }

    case 'unloadSiteTabs': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      const sourceTab = await chrome.tabs.get(tabId).catch(() => null);
      if (!sourceTab) return { ok: false, message: 'Tab no longer exists.' };
      const host = hostnameOf(sourceTab.url);
      if (!host) return { ok: false, message: 'This tab has no website hostname.' };

      const tabs = await chrome.tabs.query({});
      const matchingTabs = tabs.filter((tab) => tab.id !== tabId && hostnameOf(tab.url) === host);
      const ctx = sweepContext();
      let discarded = 0;
      let failed = 0;
      let skipped = 0;

      for (const tab of matchingTabs) {
        const verdict = manualEligible(tab, ctx);
        if (!verdict.ok) {
          skipped += 1;
          continue;
        }
        const res = await discardTab(tab, 'manual');
        if (res.ok) discarded += 1;
        else failed += 1;
      }

      await flush();
      void refreshBadge();
      const summary = `Unloaded ${discarded} of ${matchingTabs.length} other tab(s) on ${host}` +
        `${failed ? `; ${failed} failed` : ''}${skipped ? `; ${skipped} protected, active, or already unloaded` : ''}.`;
      return { ok: true, discarded, failed, skipped, message: summary };
    }

    case 'unloadTab': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'Tab no longer exists.' };
      let target = tab;
      let switchedToOriginal = false;
      if (tab.active) {
        const tabs = await chrome.tabs.query({});
        const group = groupDuplicateTabs(tabs).find(
          (item) => item.duplicates.some((duplicate) => duplicate.id === tabId)
        );
        if (!group) {
          return { ok: false, message: 'Chrome does not allow discarding the active tab. Switch away and try again.' };
        }
        if (group.original.windowId !== tab.windowId) {
          await chrome.windows.update(group.original.windowId, { focused: true });
        }
        await chrome.tabs.update(group.original.id, { active: true });
        target = await chrome.tabs.get(tabId);
        switchedToOriginal = true;
      }
      const res = await discardTab(target, 'manual');
      await flush();
      void refreshBadge();
      if (res.ok) {
        return {
          ok: true,
          message: switchedToOriginal
            ? 'Moved to the original tab and unloaded this duplicate.'
            : 'Tab unloaded. It stays open and reloads when you activate it.'
        };
      }
      return { ok: false, message: res.message || 'Chrome did not permit discarding this tab.' };
    }

    case 'unloadCurrent': {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab) return { ok: false, message: 'No active tab found.' };

      // Chrome never discards the focused tab. With explicit user consent we
      // switch to a neighbouring tab first, then discard the original one.
      if (msg.switchAway && tab.active) {
        const windowTabs = (await chrome.tabs.query({ windowId: tab.windowId })).sort(
          (a, b) => a.index - b.index
        );
        const idx = windowTabs.findIndex((t) => t.id === tab.id);
        const next = windowTabs[idx + 1] || windowTabs[idx - 1];
        if (!next) {
          return { ok: false, message: 'This is the only tab in the window — nothing to switch to.' };
        }
        await chrome.tabs.update(next.id, { active: true });
        const fresh = await chrome.tabs.get(tab.id).catch(() => null);
        if (!fresh) return { ok: false, message: 'Tab no longer exists.' };
        const res = await discardTab(fresh, 'manual');
        await flush();
        void refreshBadge();
        if (res.ok) {
          return {
            ok: true,
            switched: true,
            message:
              'Switched to the next tab and unloaded this one. It stays open and reloads when you click it again.'
          };
        }
        return { ok: false, message: res.message || 'Chrome did not permit discarding this tab.' };
      }

      const res = await discardTab(tab, 'manual');
      await flush();
      void refreshBadge();
      if (res.ok) {
        return { ok: true, message: 'Tab unloaded. It stays open and reloads when you activate it.' };
      }
      if (tab.active) {
        return {
          ok: false,
          message:
            'Chrome does not allow discarding the tab that is currently in focus. Switch away from it and TabUnloader will unload it once the inactivity period elapses, or use "Unload all eligible inactive tabs".'
        };
      }
      return { ok: false, message: res.message || 'Chrome did not permit discarding this tab.' };
    }

    case 'unloadAll': {
      const tabs = await chrome.tabs.query({});
      prune(tabs);
      const ctx = sweepContext();
      let discarded = 0;
      let failed = 0;
      const skipped = new Map(); // reason → count, so the popup can explain
      for (const tab of tabs) {
        if (tab.active || tab.discarded || isInternalUrl(tab.url)) continue;
        const verdict = manualEligible(tab, ctx);
        if (!verdict.ok) {
          skipped.set(verdict.reason, (skipped.get(verdict.reason) || 0) + 1);
          continue;
        }
        const res = await discardTab(tab, 'manual');
        if (res.ok) discarded += 1;
        else failed += 1;
      }
      await flush();
      void refreshBadge();
      const skippedTotal = [...skipped.values()].reduce((a, b) => a + b, 0);
      return {
        ok: true,
        discarded,
        failed,
        skipped: skippedTotal,
        skippedText: [...skipped]
          .map(([reason, count]) => `${count} ${(LOADED_REASON_TEXT[reason] || reason).toLowerCase()}`)
          .join(', ')
      };
    }

    case 'setProtected': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      if (msg.value) rt.protectedIds.add(tabId);
      else rt.protectedIds.delete(tabId);
      rt.protectionExpiry.delete(tabId);
      await flush();
      return { ok: true, protectedIds: [...rt.protectedIds] };
    }

    case 'toggleTabProtection': {
      const tabId = Number(msg.tabId);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'Tab no longer exists.' };
      const protectedNow = !rt.protectedIds.has(tabId);
      if (protectedNow) rt.protectedIds.add(tabId);
      else rt.protectedIds.delete(tabId);
      rt.protectionExpiry.delete(tabId);
      await flush();
      if (!protectedNow) requestSweep();
      return {
        ok: true,
        protected: protectedNow,
        message: protectedNow
          ? 'Tab protected from automatic unloading for this session.'
          : 'Tab protection removed; normal automatic-unload rules apply.'
      };
    }

    case 'protectTabForDuration': {
      const tabId = Number(msg.tabId);
      const durationMinutes = Number(msg.durationMinutes);
      if (!Number.isInteger(tabId)) return { ok: false, message: 'Invalid tab id.' };
      if (![15, 60].includes(durationMinutes)) {
        return { ok: false, message: 'Unsupported protection duration.' };
      }
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'Tab no longer exists.' };
      const expiresAt = Date.now() + durationMinutes * 60 * 1000;
      rt.protectedIds.add(tabId);
      rt.protectionExpiry.set(tabId, expiresAt);
      await flush();
      return {
        ok: true,
        protected: true,
        expiresAt,
        message: `Tab protected for ${durationMinutes === 60 ? '1 hour' : '15 minutes'}.`
      };
    }

    case 'togglePause': {
      rt.paused = !rt.paused;
      await flush();
      return { ok: true, paused: rt.paused };
    }

    case 'setPaused': {
      rt.paused = Boolean(msg.value);
      await flush();
      return { ok: true, paused: rt.paused };
    }

    case 'keepLoaded': {
      const tabId = Number(msg.tabId);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'Tab no longer exists.' };
      if (settings.keepLoadedMode === 'permanent') {
        const host = hostnameOf(tab.url);
        if (!host) return { ok: false, message: 'This page has no website host to protect.' };
        const next = normalizeSettings({
          ...settings,
          exclusions: [...settings.exclusions, host]
        });
        await chrome.storage.local.set({ [SETTINGS_KEY]: next });
        settings = next;
        rt.protectionExpiry.delete(tabId);
        await flush();
        return {
          ok: true,
          mode: 'permanent',
          message: `Protected: every tab on ${host} will stay loaded.`
        };
      }
      rt.protectedIds.add(tabId);
      rt.protectionExpiry.delete(tabId);
      await flush();
      return { ok: true, mode: 'temporary', message: 'This tab is protected for this session.' };
    }

    case 'removeSiteRule': {
      const tabId = Number(msg.tabId);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ok: false, message: 'Tab no longer exists.' };
      const host = hostnameOf(tab.url);
      const next = normalizeSettings({
        ...settings,
        exclusions: settings.exclusions.filter((p) => p.replace(/^\*\./, '') !== host)
      });
      await chrome.storage.local.set({ [SETTINGS_KEY]: next });
      settings = next;
      await flush();
      return { ok: true, message: host ? `Removed the rule for ${host}.` : 'No rule removed.' };
    }

    case 'getSettings':
      return { ok: true, settings };

    default:
      return { ok: false, message: 'Unknown message.' };
  }
}

/* ------------------------------------------------------------------ *
 * Listeners (registered synchronously at top level, per MV3 guidance)
 * ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, message: String(err?.message || err) }));
  return true; // async response
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SWEEP_ALARM) void runSweep().catch((e) => console.warn('TabUnloader sweep failed', e));
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await ensureReady();
    // Session restoration begins here: mark and act as early as the API allows.
    rt.pendingStartup = true;
    rt.startupPhaseEnd = Date.now() + STARTUP_PHASE_MS;
    await flush();
    await runSweep();
  })().catch((e) => console.warn('TabUnloader startup handling failed', e));
});

chrome.runtime.onInstalled.addListener((details) => {
  registerTabContextMenus();
  void (async () => {
    await ensureReady();
    if (details.reason === 'install') {
      // A browser startup never coincides with a fresh install: do not treat
      // existing tabs as "restored" and discard them out from under the user.
      rt.pendingStartup = false;
      rt.startupPhaseEnd = 0;
      await flush();
      await runSweep();
      void chrome.runtime.openOptionsPage();
    } else {
      // update / chrome_update: re-verify state after the worker restarts.
      rt.pendingStartup = false;
      await flush();
      await runSweep();
    }
  })().catch((e) => console.warn('TabUnloader install handling failed', e));
});

function registerTabContextMenus() {
  if (!chrome.contextMenus?.removeAll || !chrome.contextMenus?.create) return;
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) {
      console.warn('TabUnloader could not reset the tab context menu', chrome.runtime.lastError.message);
      return;
    }
    const items = [
      {
        id: TAB_UNLOAD_MENU_ID,
        title: 'Unload this tab',
        contexts: ['tab']
      },
      {
        id: TAB_PROTECTION_MENU_ID,
        title: 'Toggle tab protection',
        contexts: ['tab']
      },
      {
        id: TAB_PROTECT_15_MIN_MENU_ID,
        title: 'Protect this tab for 15 minutes',
        contexts: ['tab']
      },
      {
        id: TAB_PROTECT_1_HOUR_MENU_ID,
        title: 'Protect this tab for 1 hour',
        contexts: ['tab']
      },
      {
        id: TAB_UNLOAD_SITE_MENU_ID,
        title: 'Unload other tabs on this site',
        contexts: ['tab']
      },
      {
        id: TAB_SHOW_ORIGINAL_MENU_ID,
        title: 'Show original tab',
        contexts: ['tab']
      }
    ];
    for (const item of items) {
      chrome.contextMenus.create(item, () => {
        if (chrome.runtime.lastError) {
          console.warn(
            `TabUnloader could not add the "${item.title}" menu item`,
            chrome.runtime.lastError.message
          );
        }
      });
    }
  });
}

if (chrome.contextMenus?.onClicked?.addListener) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (
      ![
        TAB_UNLOAD_MENU_ID,
        TAB_PROTECTION_MENU_ID,
        TAB_PROTECT_15_MIN_MENU_ID,
        TAB_PROTECT_1_HOUR_MENU_ID,
        TAB_UNLOAD_SITE_MENU_ID,
        TAB_SHOW_ORIGINAL_MENU_ID
      ].includes(info.menuItemId) ||
      !Number.isInteger(tab?.id)
    ) return;
    const typeByMenuId = {
      [TAB_UNLOAD_MENU_ID]: 'unloadContextTab',
      [TAB_PROTECTION_MENU_ID]: 'toggleTabProtection',
      [TAB_PROTECT_15_MIN_MENU_ID]: 'protectTabForDuration',
      [TAB_PROTECT_1_HOUR_MENU_ID]: 'protectTabForDuration',
      [TAB_UNLOAD_SITE_MENU_ID]: 'unloadSiteTabs',
      [TAB_SHOW_ORIGINAL_MENU_ID]: 'showOriginal'
    };
    const type = typeByMenuId[info.menuItemId];
    const durationMinutes = info.menuItemId === TAB_PROTECT_15_MIN_MENU_ID
      ? 15
      : info.menuItemId === TAB_PROTECT_1_HOUR_MENU_ID
        ? 60
        : undefined;
    void handleMessage({ type, tabId: tab.id, durationMinutes })
      .then((result) => {
        if (!result?.ok) {
          console.warn('TabUnloader tab menu action failed:', result?.message || 'Unknown error.');
        } else if (type !== 'unloadContextTab' && result?.message) {
          console.info(`TabUnloader: ${result.message}`);
        }
      })
      .catch((err) => console.warn('TabUnloader tab menu action failed:', err));
  });
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  void (async () => {
    await ensureReady();
    const now = Date.now();
    const prev = rt.lastActiveByWindow.get(activeInfo.windowId);
    if (prev !== undefined && prev !== activeInfo.tabId) rt.inactiveSince.set(prev, now);
    rt.lastActiveByWindow.set(activeInfo.windowId, activeInfo.tabId);
    rt.activated.add(activeInfo.tabId); // explicit user activation
    rt.startupSet.delete(activeInfo.tabId);
    rt.inactiveSince.delete(activeInfo.tabId);
    rt.attempts.delete(activeInfo.tabId); // fresh cycle → allow future attempts
    rt.lastAttemptAt.delete(activeInfo.tabId);
    await flush();
    requestSweep(); // the tab we just left may already be past its timeout
    scheduleBadge();
  })().catch((e) => console.warn('TabUnloader activation handling failed', e));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') scheduleDuplicateBadges();
  if (changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  void (async () => {
    await ensureReady();
    const now = Date.now();
    // Chrome refuses to discard a tab while a navigation is in flight, so every
    // fresh load clears that tab's retry backoff — this is also what lets the
    // startup gate try again when Chrome re-navigates a restored tab. We never
    // initiate loads ourselves, so this cannot loop.
    rt.attempts.delete(tabId);
    rt.lastAttemptAt.delete(tabId);
    rt.loaded.add(tabId); // page has started/finished loading this session
    scheduleBadge();
    if (tab.active) {
      rt.inactiveSince.delete(tabId);
    } else if (!rt.inactiveSince.has(tabId)) {
      rt.inactiveSince.set(tabId, now);
    }
    // Startup gate: a restored tab began loading in the background.
    if (
      settings.startupProtection &&
      rt.startupSet.has(tabId) &&
      !rt.activated.has(tabId) &&
      !tab.active &&
      !tab.discarded &&
      !isInternalUrl(tab.url) &&
      policyAllows(tab)
    ) {
      await discardTab(tab, 'startup');
      await flush();
      return;
    }
    // Group load guard: Chrome eagerly loads every tab inside a tab group
    // when the group is opened. The user does not want those background
    // loads kept alive — re-discard the group members they never activated,
    // right away. Tabs with an opener were deliberately opened by the user
    // (middle-click / target=_blank) and are left alone.
    if (
      settings.groupTabGuard &&
      Number.isInteger(tab.groupId) &&
      tab.groupId > 0 &&
      !rt.startupSet.has(tabId) && // the startup gate above owns guarded restored tabs
      !rt.activated.has(tabId) &&
      !(Number.isInteger(tab.openerTabId) && tab.openerTabId >= 0) && // deliberate user open
      !tab.active &&
      !tab.discarded &&
      !isInternalUrl(tab.url) &&
      policyAllows(tab)
    ) {
      // Chrome refuses discards while a load is in flight; the backoff was
      // already cleared above, so the 'complete' event retries naturally.
      await discardTab(tab, 'group');
      await flush();
      return;
    }
    scheduleFlush();
  })().catch((e) => console.warn('TabUnloader update handling failed', e));
});

chrome.tabs.onCreated.addListener((tab) => {
  void (async () => {
    await ensureReady();
    scheduleDuplicateBadges();
    rt.created.add(tab.id);
    if (tab.active) {
      rt.activated.add(tab.id);
      rt.startupSet.delete(tab.id);
    }
    await flush();
    scheduleBadge();
  })().catch((e) => console.warn('TabUnloader create handling failed', e));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    await ensureReady(); // never track state for closed tabs
    scheduleDuplicateBadges();
    rt.startupSet.delete(tabId);
    rt.activated.delete(tabId);
    rt.created.delete(tabId);
    rt.loaded.delete(tabId);
    rt.protectedIds.delete(tabId);
    rt.protectionExpiry.delete(tabId);
    rt.inactiveSince.delete(tabId);
    rt.attempts.delete(tabId);
    rt.lastAttemptAt.delete(tabId);
    for (const [windowId, id] of rt.lastActiveByWindow) {
      if (id === tabId) rt.lastActiveByWindow.delete(windowId);
    }
    await flush();
    requestSweep();
    scheduleBadge();
  })().catch((e) => console.warn('TabUnloader remove handling failed', e));
});

chrome.tabs.onReplaced.addListener(() => scheduleDuplicateBadges());

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return; // browser unfocused: timers keep running
  void (async () => {
    await ensureReady();
    const prevWindow = rt.lastFocusedWindow;
    rt.lastFocusedWindow = windowId;
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (!tab) {
      await flush();
      return;
    }
    rt.inactiveSince.delete(tab.id); // newly focused window's tab is visible now
    if (prevWindow !== null && prevWindow !== windowId) {
      const prevTab = rt.lastActiveByWindow.get(prevWindow);
      if (prevTab !== undefined && prevTab !== tab.id) rt.inactiveSince.set(prevTab, Date.now());
    }
    rt.lastActiveByWindow.set(windowId, tab.id);
    await flush();
    requestSweep(); // the window we left may hold an expired tab
  })().catch((e) => console.warn('TabUnloader focus handling failed', e));
});

// Settings changed (options page, popup, or this worker) → apply immediately.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[SETTINGS_KEY]) return;
  settings = normalizeSettings(changes[SETTINGS_KEY].newValue);
  // Recalculate eligibility right away instead of waiting for the next alarm.
  void runSweep().catch((e) => console.warn('TabUnloader resweep failed', e));
});

// First wake of this worker: initialize and schedule recurring work.
registerTabContextMenus();
void ensureReady().catch((e) => console.warn('TabUnloader initialization failed', e));
void ensureReady().then(() => refreshDuplicateBadges()).catch((e) => {
  console.warn('TabUnloader initial duplicate scan failed', e);
});
