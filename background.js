/**
 * BreakBuddy — Background service worker (Manifest V3)
 * Owns the break schedule via chrome.alarms, manages Pause/Resume state,
 * bridges IndexedDB companion media to content scripts, and broadcasts
 * break triggers across every browser window.
 * Event-driven with 0% idle CPU and zero polling loops.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const EYE_BREAK_ID = 'eye';
const LONG_BREAK_ID = 'long';

const BREAK_ALARM_PREFIX = 'break_alarm_';
const BREAK_TIMER_ALARM = 'break-timer';

const EYE_BREAK_DURATION = 20; // 20-second eye rest (20-20-20 rule)
const LONG_BREAK_DURATION = 300; // 5-minute movement / creative break

const MEDIA_DB_NAME = 'breakbuddy-media';
const MEDIA_DB_VERSION = 1;
const MEDIA_STORE_NAME = 'companions';

const BREAK_TYPES = {
  eye: 'eye',
  long: 'long',
  custom: 'custom',
};

const DEFAULT_SETTINGS = {
  intervalMinutes: 20,
  breakDurationSeconds: EYE_BREAK_DURATION,
  eyeBreakInterval: 20,
  eyeBreakDuration: EYE_BREAK_DURATION,
  eyeBreakHeadline: 'Eye Rest Break',
  eyeBreakInstructions: 'Look at something 20 feet (about 6 meters) away for 20 seconds.',
  longBreakInterval: 60,
  longBreakDuration: LONG_BREAK_DURATION,
  longBreakHeadline: 'Move & Create Break',
  longBreakInstructions: 'Stand up, stretch, grab some water — let your body and mind wander for 5 minutes.',
  snoozeMinutes: 5,
  selectedCharacter: 'cat1',
  selectedAccent: '#38bdf8',
  isPaused: false,
  pausedRemainingMs: null,
  customCompanions: [],
};

const DEFAULT_CUSTOM_BREAKS = [];
const STORAGE_KEYS = { ...DEFAULT_SETTINGS, customBreaks: DEFAULT_CUSTOM_BREAKS };

let cachedLibraryCompanions = null;

// ---------------------------------------------------------------------------
// Companion Library & IndexedDB Media Bridge
// ---------------------------------------------------------------------------

async function getBuiltInCompanions() {
  if (cachedLibraryCompanions) return cachedLibraryCompanions;
  try {
    const res = await fetch(chrome.runtime.getURL('assets/library.json'));
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.companions)) {
        cachedLibraryCompanions = json.companions;
        return cachedLibraryCompanions;
      }
    }
  } catch {
    /* fallback below */
  }
  return [
    { id: 'cat1', name: 'Ginger Stroll', accent: '#38bdf8', emoji: '🐱', file: 'assets/cat1_walk.webm', builtIn: true },
    { id: 'cat2', name: 'Tuxedo Prowl', accent: '#fb923c', emoji: '😸', file: 'assets/cat2_walk.webm', builtIn: true },
  ];
}

async function resolveCompanionMeta(characterId) {
  const id = characterId || 'cat1';
  const builtIns = await getBuiltInCompanions();
  const builtIn = builtIns.find((c) => c.id === id);
  if (builtIn) return builtIn;

  const { customCompanions = [] } = await chrome.storage.local.get({ customCompanions: [] });
  const custom = Array.isArray(customCompanions) ? customCompanions.find((c) => c.id === id) : null;
  if (custom) return custom;

  return builtIns[0];
}

function openMediaDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(MEDIA_DB_NAME, MEDIA_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MEDIA_STORE_NAME)) {
        db.createObjectStore(MEDIA_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function uint8ToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function getCompanionMediaFromIDB(id) {
  const db = await openMediaDB();
  try {
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(MEDIA_STORE_NAME, 'readonly');
      const store = tx.objectStore(MEDIA_STORE_NAME);
      const req = store.get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });

    if (!record || !record.blob) return null;
    const buffer = await record.blob.arrayBuffer();
    const base64 = uint8ToBase64(new Uint8Array(buffer));
    return {
      ok: true,
      id: record.id,
      mimeType: record.mimeType || record.blob.type || 'video/webm',
      accent: record.accent,
      emoji: record.emoji,
      base64,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Break profile model
// ---------------------------------------------------------------------------

async function getBreakProfiles() {
  const data = await chrome.storage.local.get(STORAGE_KEYS);

  const presets = [
    {
      id: EYE_BREAK_ID,
      breakType: BREAK_TYPES.eye,
      name: data.eyeBreakHeadline || DEFAULT_SETTINGS.eyeBreakHeadline,
      instructions: data.eyeBreakInstructions || DEFAULT_SETTINGS.eyeBreakInstructions,
      intervalMinutes: data.intervalMinutes || data.eyeBreakInterval || 20,
      durationSeconds: data.breakDurationSeconds || data.eyeBreakDuration || EYE_BREAK_DURATION,
      character: data.selectedCharacter,
      enabled: true,
    },
    {
      id: LONG_BREAK_ID,
      breakType: BREAK_TYPES.long,
      name: data.longBreakHeadline || DEFAULT_SETTINGS.longBreakHeadline,
      instructions: data.longBreakInstructions || DEFAULT_SETTINGS.longBreakInstructions,
      intervalMinutes: data.longBreakInterval || 60,
      durationSeconds: data.longBreakDuration || LONG_BREAK_DURATION,
      character: data.selectedCharacter,
      enabled: true,
    },
  ];

  const customs = (Array.isArray(data.customBreaks) ? data.customBreaks : []).map((cb) => ({
    id: cb.id,
    breakType: BREAK_TYPES.custom,
    name: cb.headline || cb.name || 'Custom Break',
    profileName: cb.name || cb.headline || 'Custom Break',
    instructions: cb.instructions || CUSTOM_BREAK_INSTRUCTIONS,
    intervalMinutes: cb.intervalMinutes,
    durationSeconds: cb.durationSeconds,
    character: cb.character || data.selectedCharacter || 'cat1',
    enabled: cb.enabled !== false,
  }));

  return [...presets, ...customs];
}

async function findBreakProfile(id) {
  const profiles = await getBreakProfiles();
  return profiles.find((profile) => profile.id === id) || null;
}

// ---------------------------------------------------------------------------
// Alarm scheduling
// ---------------------------------------------------------------------------

/**
 * Ensures the single deterministic break-timer alarm is scheduled.
 * Never overwrites an active alarm unless forceReset is true.
 * Respects paused state when forceReset is false.
 */
async function ensureBreakTimerAlarm(forceReset = false, customDelayMinutes = null) {
  const data = await chrome.storage.local.get(['intervalMinutes', 'eyeBreakInterval', 'isPaused']);
  if (data.isPaused && !forceReset) {
    return;
  }

  const existing = await chrome.alarms.get(BREAK_TIMER_ALARM);
  if (!existing || forceReset) {
    if (existing) {
      await chrome.alarms.clear(BREAK_TIMER_ALARM);
    }
    const periodMinutes = Math.max(1, Number(data.intervalMinutes || data.eyeBreakInterval) || 20);
    const delayMinutes = customDelayMinutes !== null
      ? Math.max(0.5, Number(customDelayMinutes) || periodMinutes)
      : periodMinutes;

    await chrome.alarms.create(BREAK_TIMER_ALARM, {
      delayInMinutes: delayMinutes,
      periodInMinutes: periodMinutes,
    });
    const nextBreakAt = Date.now() + delayMinutes * 60_000;
    await chrome.storage.local.set({ nextBreakAt, isPaused: false, pausedRemainingMs: null });
    console.info(`[BreakBuddy] ${BREAK_TIMER_ALARM} scheduled (delay=${delayMinutes}m, period=${periodMinutes}m)`);
  }
}

/**
 * Schedule alarms for every enabled profile without disrupting existing alarms.
 */
async function scheduleAllBreaks(forceReset = false, customDelayMinutes = null) {
  const { isPaused } = await chrome.storage.local.get({ isPaused: false });
  if (isPaused && !forceReset) {
    return;
  }

  await ensureBreakTimerAlarm(forceReset, customDelayMinutes);

  const allAlarms = await chrome.alarms.getAll();
  const toClear = allAlarms
    .filter((a) => a.name.startsWith(BREAK_ALARM_PREFIX))
    .map((a) => chrome.alarms.clear(a.name));
  await Promise.all(toClear);

  const profiles = await getBreakProfiles();
  let scheduled = 0;

  for (const profile of profiles) {
    if (!profile.enabled) continue;
    if (profile.id === EYE_BREAK_ID) continue;

    const minutes = Math.max(1, Number(profile.intervalMinutes) || 1);
    await chrome.alarms.create(`${BREAK_ALARM_PREFIX}${profile.id}`, {
      delayInMinutes: minutes,
      periodInMinutes: minutes,
    });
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
    handleScheduledBreakAlarm(alarm);
  }
});

/** Resolve a profile by id and broadcast its break across all windows. */
async function dispatchBreakById(id) {
  const settings = await chrome.storage.local.get(['isPaused', 'snoozeMinutes']);
  if (settings.isPaused) return;

  const profile = await findBreakProfile(id);
  if (!profile) return;

  const durationSeconds = Number(profile.durationSeconds) || EYE_BREAK_DURATION;
  const intervalMinutes = Number(profile.intervalMinutes) || 20;
  const snoozeMinutes = Math.max(1, Number(settings.snoozeMinutes) || 5);
  const companion = await resolveCompanionMeta(profile.character);
  const now = Date.now();

  console.info(`[BreakBuddy] "${profile.name}" break due (${durationSeconds}s)`);

  await chrome.storage.local.set({
    activeBreak: {
      breakEndsAt: now + durationSeconds * 1000,
      durationSeconds,
      breakType: profile.breakType,
      characterTheme: profile.character,
      accent: companion?.accent || '#38bdf8',
      emoji: companion?.emoji,
      snoozeMinutes,
      title: profile.name,
      instructions: profile.instructions,
      profileId: profile.id,
    },
    ...(profile.id === EYE_BREAK_ID ? { nextBreakAt: now + intervalMinutes * 60_000 } : {}),
  });

  broadcastProfile({
    ...profile,
    accent: companion?.accent || '#38bdf8',
    emoji: companion?.emoji,
    snoozeMinutes,
  });
}

// ---------------------------------------------------------------------------
// Multi-window broadcasting & messaging
// ---------------------------------------------------------------------------

const UNSUPPORTED_URL = /^(chrome|edge|chrome-extension|edge-extension|about|devtools|view-source|chrome-search):/;
const CUSTOM_BREAK_INSTRUCTIONS = 'Pause, reset, and come back fresher — this break is just for you.';

function broadcastProfile(profile) {
  return broadcastBreak(profile.breakType, profile.durationSeconds, profile.character || profile.characterTheme, {
    profileId: profile.id,
    title: profile.name,
    instructions: profile.instructions || (profile.breakType === BREAK_TYPES.custom ? CUSTOM_BREAK_INSTRUCTIONS : undefined),
    accent: profile.accent,
    emoji: profile.emoji,
    snoozeMinutes: profile.snoozeMinutes,
  });
}

async function broadcastBreak(breakType, durationSeconds, characterTheme, options = {}) {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  const theme = characterTheme || settings.selectedCharacter;
  const snoozeMinutes = Math.max(1, Number(options.snoozeMinutes || settings.snoozeMinutes) || 5);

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
    accent: options.accent || settings.selectedAccent,
    emoji: options.emoji,
    snoozeMinutes,
  };

  const deliveries = targets.map(async (tab) => {
    try {
      await chrome.tabs.sendMessage(tab.id, message);
    } catch {
      try {
        await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['styles/overlay.css'] });
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['scripts/content.js'] });
        await chrome.tabs.sendMessage(tab.id, message);
      } catch {
        // Tab is not scriptable — skip quietly.
      }
    }
  });

  await Promise.allSettled(deliveries);
  console.info(`[BreakBuddy] broadcast ${options.title || breakType} break to ${targets.length} tab(s)`);
}

/**
 * Persist updated preset settings and resync alarms cleanly.
 */
async function applySettingsUpdate(newSettings) {
  const current = await chrome.storage.local.get(DEFAULT_SETTINGS);
  const merged = { ...current, ...newSettings };

  if (newSettings.eyeBreakInterval !== undefined) {
    merged.intervalMinutes = newSettings.eyeBreakInterval;
  } else if (newSettings.intervalMinutes !== undefined) {
    merged.eyeBreakInterval = newSettings.intervalMinutes;
  }

  if (newSettings.eyeBreakDuration !== undefined) {
    merged.breakDurationSeconds = newSettings.eyeBreakDuration;
  } else if (newSettings.breakDurationSeconds !== undefined) {
    merged.eyeBreakDuration = newSettings.breakDurationSeconds;
  }

  if (newSettings.selectedCharacter !== undefined && newSettings.selectedAccent === undefined) {
    const comp = await resolveCompanionMeta(newSettings.selectedCharacter);
    if (comp?.accent) merged.selectedAccent = comp.accent;
  }

  merged.isPaused = false;
  merged.pausedRemainingMs = null;

  await chrome.storage.local.set(merged);
  await scheduleAllBreaks(true);

  chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', settings: merged }).catch(() => {});
  return merged;
}

async function pauseBreaks() {
  const { nextBreakAt, isPaused, pausedRemainingMs } = await chrome.storage.local.get({
    nextBreakAt: null,
    isPaused: false,
    pausedRemainingMs: null,
  });

  if (isPaused) return { isPaused: true, pausedRemainingMs };

  const remaining = nextBreakAt ? Math.max(0, nextBreakAt - Date.now()) : null;
  await chrome.alarms.clearAll();
  await chrome.storage.local.set({
    isPaused: true,
    pausedRemainingMs: remaining,
    activeBreak: null,
  });

  console.info('[BreakBuddy] schedule paused');
  return { isPaused: true, pausedRemainingMs: remaining };
}

async function resumeBreaks() {
  const data = await chrome.storage.local.get(['pausedRemainingMs', 'intervalMinutes', 'eyeBreakInterval']);
  const fullInterval = Math.max(1, Number(data.intervalMinutes || data.eyeBreakInterval) || 20);
  const remainingMin =
    data.pausedRemainingMs && data.pausedRemainingMs > 30_000
      ? Math.min(fullInterval, data.pausedRemainingMs / 60_000)
      : fullInterval;

  await chrome.storage.local.set({ isPaused: false, pausedRemainingMs: null });
  await scheduleAllBreaks(true, remainingMin);

  console.info(`[BreakBuddy] schedule resumed (${remainingMin.toFixed(1)}m until next break)`);
  return { isPaused: false };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  switch (message?.type) {
    case 'UPDATE_SETTINGS':
      applySettingsUpdate(message.settings ?? {}).then((settings) => sendResponse({ ok: true, settings }));
      return true;

    case 'UPDATE_ALL_BREAKS':
      scheduleAllBreaks(Boolean(message.resetTimer)).then(() => sendResponse({ ok: true }));
      return true;

    case 'PAUSE_BREAKS':
      pauseBreaks().then((state) => sendResponse({ ok: true, ...state }));
      return true;

    case 'RESUME_BREAKS':
      resumeBreaks().then((state) => sendResponse({ ok: true, ...state }));
      return true;

    case 'GET_COMPANION_MEDIA':
      if (!message.id) {
        sendResponse({ ok: false });
        return false;
      }
      getCompanionMediaFromIDB(message.id)
        .then((payload) => sendResponse(payload || { ok: false }))
        .catch(() => sendResponse({ ok: false }));
      return true;

    case 'TRIGGER_MANUAL_BREAK': {
      (async () => {
        const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
        const p = message.profile || {};
        const durationSeconds = Number(p.durationSeconds) || settings.breakDurationSeconds || EYE_BREAK_DURATION;
        const intervalMinutes = Number(settings.intervalMinutes || settings.eyeBreakInterval) || 20;
        const snoozeMinutes = Math.max(1, Number(settings.snoozeMinutes) || 5);
        const now = Date.now();
        const profileId = p.id || 'manual';
        const breakType = p.breakType || BREAK_TYPES.custom;
        const characterTheme = p.characterTheme || p.character || settings.selectedCharacter || 'cat1';
        const companion = await resolveCompanionMeta(characterTheme);
        const title = p.headline || p.name || settings.eyeBreakHeadline || 'Break';
        const instructions = p.instructions || (breakType === BREAK_TYPES.eye ? settings.eyeBreakInstructions : CUSTOM_BREAK_INSTRUCTIONS);

        await chrome.storage.local.set({
          activeBreak: {
            breakEndsAt: now + durationSeconds * 1000,
            durationSeconds,
            breakType,
            characterTheme,
            accent: companion?.accent || settings.selectedAccent || '#38bdf8',
            emoji: companion?.emoji,
            snoozeMinutes,
            title,
            instructions,
            profileId,
          },
          ...(settings.isPaused ? {} : { nextBreakAt: now + intervalMinutes * 60_000 }),
        });

        await broadcastProfile({
          id: profileId,
          breakType,
          name: title,
          durationSeconds,
          character: characterTheme,
          instructions,
          accent: companion?.accent || settings.selectedAccent || '#38bdf8',
          emoji: companion?.emoji,
          snoozeMinutes,
        });

        sendResponse({ ok: true });
      })();
      return true;
    }

    case 'SNOOZE': {
      (async () => {
        const settings = await chrome.storage.local.get(['snoozeMinutes', 'selectedAccent']);
        const snoozeMinutes = Math.max(1, Number(message.minutes || settings.snoozeMinutes) || 5);
        const profileId = message.profileId || message.breakType || BREAK_TYPES.eye;
        const descriptor = {
          breakType: message.breakType || BREAK_TYPES.eye,
          durationSeconds: Number(message.durationSeconds) || EYE_BREAK_DURATION,
          characterTheme: message.characterTheme,
          title: message.title,
          instructions: message.instructions,
          accent: message.accent || settings.selectedAccent,
          emoji: message.emoji,
          snoozeMinutes,
        };

        await chrome.storage.local.set({
          activeBreak: null,
          nextBreakAt: Date.now() + snoozeMinutes * 60_000,
        });

        await chrome.alarms.create(`snooze:${profileId}`, { delayInMinutes: snoozeMinutes });
        await chrome.storage.session.set({ [`pendingSnooze:${profileId}`]: descriptor });
        sendResponse({ ok: true, snoozeMinutes });
      })();
      return true;
    }

    case 'SKIP':
    case 'SKIP_BREAK': {
      (async () => {
        const stored = await chrome.storage.local.get(['intervalMinutes', 'eyeBreakInterval', 'isPaused']);
        if (stored.isPaused) {
          await chrome.storage.local.set({ activeBreak: null });
        } else {
          const minutes = Math.max(1, Number(stored.intervalMinutes || stored.eyeBreakInterval) || 20);
          await chrome.storage.local.set({
            activeBreak: null,
            nextBreakAt: Date.now() + minutes * 60_000,
          });
          await chrome.alarms.create(BREAK_TIMER_ALARM, { delayInMinutes: minutes, periodInMinutes: minutes });
        }
        sendResponse({ ok: true });
      })();
      return true;
    }

    default:
      return false;
  }
});

/** Handle one-shot snooze alarms created by SNOOZE requests. */
async function handleScheduledBreakAlarm(alarm) {
  const match = /^snooze:(.+)$/.exec(alarm.name);
  if (!match) return;

  const { isPaused } = await chrome.storage.local.get({ isPaused: false });
  if (isPaused) return;

  const profileId = match[1];
  const key = `pendingSnooze:${profileId}`;
  const stored = await chrome.storage.session.get(key);
  const pending = stored[key];
  await chrome.storage.session.remove(key);
  if (!pending) return;

  const companion = await resolveCompanionMeta(pending.characterTheme);
  const now = Date.now();
  await chrome.storage.local.set({
    activeBreak: {
      breakEndsAt: now + pending.durationSeconds * 1000,
      durationSeconds: pending.durationSeconds,
      breakType: pending.breakType,
      characterTheme: pending.characterTheme,
      accent: pending.accent || companion?.accent || '#38bdf8',
      emoji: pending.emoji || companion?.emoji,
      snoozeMinutes: pending.snoozeMinutes || 5,
      title: pending.title,
      instructions: pending.instructions,
      profileId,
    },
  });

  broadcastBreak(pending.breakType, pending.durationSeconds, pending.characterTheme, {
    profileId,
    title: pending.title,
    instructions: pending.instructions,
    accent: pending.accent || companion?.accent,
    emoji: pending.emoji || companion?.emoji,
    snoozeMinutes: pending.snoozeMinutes,
  });
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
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

  await scheduleAllBreaks(false);
  console.info('[BreakBuddy] installed — defaults guarded and alarms verified');
});

chrome.runtime.onStartup.addListener(async () => {
  const { isPaused } = await chrome.storage.local.get({ isPaused: false });
  if (isPaused) return;

  const existing = await chrome.alarms.getAll();
  if (existing.length === 0) {
    await scheduleAllBreaks(false);
  }
});
