/**
 * BreakBuddy — Background service worker (Manifest V3)
 * Owns the break schedule via chrome.alarms and broadcasts break triggers
 * to every tab across every browser window.
 * Event-driven with 0% idle CPU and zero polling loops.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Built-in profile ids (stable alarm-name suffixes).
const EYE_BREAK_ID = 'eye';
const LONG_BREAK_ID = 'long';

/** Prefix for dynamic break alarms. */
const BREAK_ALARM_PREFIX = 'break_alarm_';
const BREAK_TIMER_ALARM = 'break-timer';

/** Default overlay durations (seconds) — user-customisable via settings. */
const EYE_BREAK_DURATION = 20; // 20-second eye rest (20-20-20 rule)
const LONG_BREAK_DURATION = 300; // 5-minute movement / creative break

const BREAK_TYPES = {
  eye: 'eye',
  long: 'long',
  custom: 'custom',
};

const DEFAULT_SETTINGS = {
  intervalMinutes: 20, // default work interval
  breakDurationSeconds: EYE_BREAK_DURATION, // default break duration
  eyeBreakInterval: 20, // minutes between eye breaks
  eyeBreakDuration: EYE_BREAK_DURATION, // seconds the eye overlay lasts
  longBreakInterval: 60, // minutes between long breaks
  longBreakDuration: LONG_BREAK_DURATION, // seconds the long overlay lasts
  selectedCharacter: 'cat1', // 'cat1' | 'cat2' — must match assets/<theme>_walk.webm
};

// Shape of a stored custom break profile:
// { id, name, intervalMinutes, durationSeconds, character, enabled }
const DEFAULT_CUSTOM_BREAKS = [];

/** Storage keys used across the app. */
const STORAGE_KEYS = { ...DEFAULT_SETTINGS, customBreaks: DEFAULT_CUSTOM_BREAKS };

// ---------------------------------------------------------------------------
// Break profile model
// ---------------------------------------------------------------------------

/**
 * Build the complete list of break profiles — the two built-in presets plus
 * every user-created custom break — resolved from persisted storage.
 */
async function getBreakProfiles() {
  const data = await chrome.storage.local.get(STORAGE_KEYS);

  const presets = [
    {
      id: EYE_BREAK_ID,
      breakType: BREAK_TYPES.eye,
      name: 'Eye Rest Break',
      intervalMinutes: data.eyeBreakInterval || data.intervalMinutes || 20,
      durationSeconds: data.eyeBreakDuration || data.breakDurationSeconds || EYE_BREAK_DURATION,
      character: data.selectedCharacter,
      enabled: true,
    },
    {
      id: LONG_BREAK_ID,
      breakType: BREAK_TYPES.long,
      name: 'Move & Create Break',
      intervalMinutes: data.longBreakInterval,
      durationSeconds: data.longBreakDuration,
      character: data.selectedCharacter,
      enabled: true,
    },
  ];

  const customs = (Array.isArray(data.customBreaks) ? data.customBreaks : []).map((cb) => ({
    id: cb.id,
    breakType: BREAK_TYPES.custom,
    name: cb.name || 'Custom Break',
    intervalMinutes: cb.intervalMinutes,
    durationSeconds: cb.durationSeconds,
    character: cb.character || data.selectedCharacter || 'cat1',
    enabled: cb.enabled !== false,
  }));

  return [...presets, ...customs];
}

/** Resolve a single profile by id, or null if it no longer exists. */
async function findBreakProfile(id) {
  const profiles = await getBreakProfiles();
  return profiles.find((profile) => profile.id === id) || null;
}

// ---------------------------------------------------------------------------
// Alarm scheduling
// ---------------------------------------------------------------------------

/**
 * Ensures the single deterministic 20-minute break-timer alarm is scheduled.
 * Never overwrites an active alarm unless explicitly requested (e.g. reset).
 */
async function ensureBreakTimerAlarm(forceReset = false) {
  const existing = await chrome.alarms.get(BREAK_TIMER_ALARM);
  if (!existing || forceReset) {
    const data = await chrome.storage.local.get(['intervalMinutes', 'eyeBreakInterval']);
    const minutes = Math.max(1, Number(data.intervalMinutes || data.eyeBreakInterval) || 20);
    await chrome.alarms.create(BREAK_TIMER_ALARM, {
      delayInMinutes: minutes,
      periodInMinutes: minutes,
    });
    const nextBreakAt = Date.now() + minutes * 60_000;
    await chrome.storage.local.set({ nextBreakAt });
    console.info(`[BreakBuddy] ${BREAK_TIMER_ALARM} scheduled for ${minutes}m (nextBreakAt: ${nextBreakAt})`);
  }
}

/**
 * Schedule alarms for every enabled profile without disrupting existing alarms.
 */
async function scheduleAllBreaks(forceReset = false) {
  // Ensure the primary eye rest alarm
  await ensureBreakTimerAlarm(forceReset);

  // Clear existing custom/preset profile alarms (excluding break-timer)
  const allAlarms = await chrome.alarms.getAll();
  const toClear = allAlarms
    .filter((a) => a.name.startsWith(BREAK_ALARM_PREFIX))
    .map((a) => chrome.alarms.clear(a.name));
  await Promise.all(toClear);

  const profiles = await getBreakProfiles();
  let scheduled = 0;

  for (const profile of profiles) {
    if (!profile.enabled) continue;
    // The eye break is managed deterministically by BREAK_TIMER_ALARM
    if (profile.id === EYE_BREAK_ID) continue;

    const minutes = Math.max(1, Number(profile.intervalMinutes) || 1);
    await chrome.alarms.create(`${BREAK_ALARM_PREFIX}${profile.id}`, { periodInMinutes: minutes });
    scheduled += 1;
  }

  console.info(`[BreakBuddy] ${scheduled} additional profile alarm(s) scheduled`);
}

// ---------------------------------------------------------------------------
// Alarm firing
// ---------------------------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BREAK_TIMER_ALARM) {
    dispatchBreakById(EYE_BREAK_ID);
  } else if (alarm.name.startsWith(BREAK_ALARM_PREFIX)) {
    const id = alarm.name.slice(BREAK_ALARM_PREFIX.length);
    dispatchBreakById(id);
  } else {
    // Snooze / ad-hoc one-shot alarms fire their stored break once.
    handleScheduledBreakAlarm(alarm);
  }
});

/** Resolve a profile by id and broadcast its break across all windows. */
async function dispatchBreakById(id) {
  const profile = await findBreakProfile(id);
  if (!profile) return; // profile was deleted before the alarm fired

  const durationSeconds = Number(profile.durationSeconds) || EYE_BREAK_DURATION;
  const intervalMinutes = Number(profile.intervalMinutes) || 20;
  const now = Date.now();

  console.info(`[BreakBuddy] "${profile.name}" break due (${durationSeconds}s)`);

  // Persist active break state for wall-clock synchronization across tabs
  await chrome.storage.local.set({
    activeBreak: {
      breakEndsAt: now + durationSeconds * 1000,
      durationSeconds,
      breakType: profile.breakType,
      characterTheme: profile.character,
      title: profile.name,
      instructions: profile.instructions || (profile.breakType === BREAK_TYPES.custom ? CUSTOM_BREAK_INSTRUCTIONS : undefined),
      profileId: profile.id,
    },
    nextBreakAt: now + intervalMinutes * 60_000,
  });

  broadcastProfile(profile);
}

// ---------------------------------------------------------------------------
// Multi-window broadcasting & messaging
// ---------------------------------------------------------------------------

/** Internal pages (chrome://, edge://, web store, ...) cannot host content scripts. */
const UNSUPPORTED_URL = /^(chrome|edge|chrome-extension|edge-extension|about|devtools|view-source|chrome-search):/;

/** Fallback subtitle for custom breaks that have no bespoke copy. */
const CUSTOM_BREAK_INSTRUCTIONS = 'Pause, reset, and come back fresher — this break is just for you.';

/**
 * Broadcast a resolved break profile (preset or custom) to every window.
 */
function broadcastProfile(profile) {
  const isCustom = profile.breakType === BREAK_TYPES.custom;
  return broadcastBreak(profile.breakType, profile.durationSeconds, profile.character || profile.characterTheme, {
    profileId: profile.id,
    title: isCustom ? profile.name : undefined,
    instructions: isCustom ? profile.instructions || CUSTOM_BREAK_INSTRUCTIONS : undefined,
  });
}

/**
 * Broadcast a TRIGGER_BREAK message to every tab in every window.
 */
async function broadcastBreak(breakType, durationSeconds, characterTheme, options = {}) {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  const theme = characterTheme || settings.selectedCharacter;

  const tabs = await chrome.tabs.query({});
  const targets = tabs.filter((tab) => tab.id !== undefined && tab.url && !UNSUPPORTED_URL.test(tab.url));

  const message = {
    type: 'TRIGGER_BREAK',
    breakType,
    durationSeconds,
    characterTheme: theme,
    profileId: options.profileId,
    title: options.title,
    instructions: options.instructions,
  };

  const deliveries = targets.map(async (tab) => {
    try {
      await chrome.tabs.sendMessage(tab.id, message);
    } catch {
      // Content script not yet present — inject and retry once.
      try {
        await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['styles/overlay.css'] });
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['scripts/content.js'] });
        await chrome.tabs.sendMessage(tab.id, message);
      } catch {
        // Unscriptable page — skip quietly.
      }
    }
  });

  await Promise.allSettled(deliveries);
  console.info(`[BreakBuddy] broadcast ${options.title || breakType} break to ${targets.length} tab(s)`);
}

/**
 * Persist updated preset settings and resync alarms.
 */
async function applySettingsUpdate(newSettings) {
  const merged = { ...DEFAULT_SETTINGS, ...newSettings };
  if (merged.eyeBreakInterval) merged.intervalMinutes = merged.eyeBreakInterval;
  if (merged.eyeBreakDuration) merged.breakDurationSeconds = merged.eyeBreakDuration;
  await chrome.storage.local.set(merged);
  await scheduleAllBreaks(true);

  // Best-effort ping so popups/tabs can refresh their state.
  chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', settings: merged }).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  switch (message?.type) {
    case 'UPDATE_SETTINGS':
      applySettingsUpdate(message.settings ?? {}).then(() => sendResponse({ ok: true }));
      return true;

    case 'UPDATE_ALL_BREAKS':
      scheduleAllBreaks(true).then(() => sendResponse({ ok: true }));
      return true;

    case 'TRIGGER_MANUAL_BREAK': {
      const p = message.profile || {};
      const durationSeconds = Number(p.durationSeconds) || DEFAULT_SETTINGS.eyeBreakDuration;
      const intervalMinutes = Number(p.intervalMinutes) || DEFAULT_SETTINGS.eyeBreakInterval;
      const now = Date.now();
      const profileId = p.id || 'manual';
      const breakType = p.breakType || BREAK_TYPES.custom;
      const characterTheme = p.characterTheme || p.character || DEFAULT_SETTINGS.selectedCharacter;
      const title = p.name || 'Break';

      chrome.storage.local.set({
        activeBreak: {
          breakEndsAt: now + durationSeconds * 1000,
          durationSeconds,
          breakType,
          characterTheme,
          title,
          instructions: p.instructions,
          profileId,
        },
        nextBreakAt: now + intervalMinutes * 60_000,
      }).then(() => {
        broadcastProfile({
          id: profileId,
          breakType,
          name: title,
          durationSeconds,
          character: characterTheme,
          instructions: p.instructions,
        });
      });

      sendResponse({ ok: true });
      return false;
    }

    case 'SNOOZE': {
      const snoozeMinutes = Math.max(1, Number(message.minutes) || 5);
      const profileId = message.profileId || message.breakType || BREAK_TYPES.eye;
      const descriptor = {
        breakType: message.breakType || BREAK_TYPES.eye,
        durationSeconds: Number(message.durationSeconds) || DEFAULT_SETTINGS.eyeBreakDuration,
        characterTheme: message.characterTheme,
        title: message.title,
        instructions: message.instructions,
      };

      // Clear activeBreak so all tabs dismiss overlay
      chrome.storage.local.set({
        activeBreak: null,
        nextBreakAt: Date.now() + snoozeMinutes * 60_000,
      });

      chrome.alarms.create(`snooze:${profileId}`, { delayInMinutes: snoozeMinutes });
      chrome.storage.session.set({ [`pendingSnooze:${profileId}`]: descriptor });
      sendResponse({ ok: true, snoozeMinutes });
      return false;
    }

    case 'SKIP':
    case 'SKIP_BREAK': {
      // Clear activeBreak and re-arm the deterministic interval
      chrome.storage.local.get(['intervalMinutes', 'eyeBreakInterval']).then((stored) => {
        const minutes = Math.max(1, Number(stored.intervalMinutes || stored.eyeBreakInterval) || 20);
        chrome.storage.local.set({
          activeBreak: null,
          nextBreakAt: Date.now() + minutes * 60_000,
        });
        chrome.alarms.create(BREAK_TIMER_ALARM, { delayInMinutes: minutes, periodInMinutes: minutes });
      });
      sendResponse({ ok: true });
      return false;
    }

    default:
      return false;
  }
});

/** Handle one-shot snooze alarms created by SNOOZE requests. */
async function handleScheduledBreakAlarm(alarm) {
  const match = /^snooze:(.+)$/.exec(alarm.name);
  if (!match) return;

  const profileId = match[1];
  const key = `pendingSnooze:${profileId}`;
  const stored = await chrome.storage.session.get(key);
  const pending = stored[key];
  await chrome.storage.session.remove(key);
  if (!pending) return;

  const now = Date.now();
  await chrome.storage.local.set({
    activeBreak: {
      breakEndsAt: now + pending.durationSeconds * 1000,
      durationSeconds: pending.durationSeconds,
      breakType: pending.breakType,
      characterTheme: pending.characterTheme,
      title: pending.title,
      instructions: pending.instructions,
      profileId,
    },
  });

  broadcastBreak(pending.breakType, pending.durationSeconds, pending.characterTheme, {
    profileId,
    title: pending.title,
    instructions: pending.instructions,
  });
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  // Populate defaults only if unset
  const stored = await chrome.storage.local.get(STORAGE_KEYS);
  const toSet = {};

  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    if (stored[key] === undefined) {
      toSet[key] = val;
    }
  }

  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
  }

  // Ensure deterministic 20-minute break timer without clobbering existing
  await scheduleAllBreaks(false);
  console.info('[BreakBuddy] installed — defaults guarded and alarms verified');
});

chrome.runtime.onStartup.addListener(async () => {
  // Service worker restart safety net: make sure alarms still exist.
  const existing = await chrome.alarms.getAll();
  if (existing.length === 0) {
    await scheduleAllBreaks(false);
  }
});
