/**
 * BreakBuddy — compact daily-control popup controller
 * Displays live countdown to nextBreakAt, quick interval/duration toggles,
 * Take Break Now, Pause/Resume, and opens the full-tab Options & Library page.
 */

const DEFAULT_SETTINGS = {
  intervalMinutes: 20,
  breakDurationSeconds: 20,
  eyeBreakInterval: 20,
  eyeBreakDuration: 20,
  eyeBreakHeadline: 'Eye Rest Break',
  eyeBreakInstructions: 'Look at something 20 feet (about 6 meters) away for 20 seconds.',
  selectedCharacter: 'cat1',
  selectedAccent: '#38bdf8',
  isPaused: false,
  pausedRemainingMs: null,
  nextBreakAt: null,
  customBreaks: [],
  customCompanions: [],
};

const $ = (id) => document.getElementById(id);

const companionLabelEl = $('active-companion-label');
const statePillEl = $('state-pill');
const ruleLabelEl = $('timer-rule-label');
const cycleLabelEl = $('timer-cycle-label');
const countdownEl = $('next-break-countdown');
const takeBreakBtn = $('take-break-btn');
const pauseResumeBtn = $('pause-resume-btn');
const quickTogglesEl = $('quick-toggles');
const statusEl = $('status');
const openOptionsBtn = $('open-options-btn');

let cachedState = { ...DEFAULT_SETTINGS };
let builtInCompanions = [];
let tickHandle = null;

function setStatus(message, kind) {
  statusEl.textContent = message;
  statusEl.className = `bb-status${kind ? ` ${kind}` : ''}`;
}

function formatDuration(seconds) {
  const safe = Math.max(1, Math.round(Number(seconds) || 0));
  if (safe >= 60 && safe % 60 === 0) return `${safe / 60}m`;
  return `${safe}s`;
}

function formatClock(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

async function loadLibraryCompanions() {
  try {
    const res = await fetch(chrome.runtime.getURL('assets/library.json'));
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.companions)) {
        builtInCompanions = json.companions;
      }
    }
  } catch {
    /* non-fatal */
  }
}

function resolveCompanionName(id) {
  const custom = (cachedState.customCompanions || []).find((c) => c.id === id);
  if (custom) return `${custom.emoji || '🐾'} ${custom.name}`;
  const builtIn = builtInCompanions.find((c) => c.id === id);
  if (builtIn) return `${builtIn.emoji || '🐱'} ${builtIn.name}`;
  return id === 'cat2' ? '😸 Tuxedo Prowl' : '🐱 Ginger Stroll';
}

function renderCountdown() {
  if (cachedState.isPaused) {
    const pausedMs = Number(cachedState.pausedRemainingMs);
    countdownEl.textContent = Number.isFinite(pausedMs) && pausedMs > 0
      ? formatClock(pausedMs)
      : 'Paused';
    countdownEl.classList.add('is-paused');
    return;
  }

  countdownEl.classList.remove('is-paused');
  const nextBreakAt = Number(cachedState.nextBreakAt);
  if (!Number.isFinite(nextBreakAt) || nextBreakAt <= 0) {
    const mins = Number(cachedState.intervalMinutes || cachedState.eyeBreakInterval) || 20;
    countdownEl.textContent = formatClock(mins * 60_000);
    return;
  }

  const remainingMs = Math.max(0, nextBreakAt - Date.now());
  countdownEl.textContent = formatClock(remainingMs);
}

function renderHeaderAndControls() {
  const interval = Number(cachedState.intervalMinutes || cachedState.eyeBreakInterval) || 20;
  const duration = Number(cachedState.breakDurationSeconds || cachedState.eyeBreakDuration) || 20;

  if (/^#[0-9a-fA-F]{3,8}$/.test(cachedState.selectedAccent || '')) {
    document.documentElement.style.setProperty('--bb-accent', cachedState.selectedAccent);
  }

  companionLabelEl.textContent = `Buddy: ${resolveCompanionName(cachedState.selectedCharacter)}`;
  ruleLabelEl.textContent = cachedState.eyeBreakHeadline || '20-20-20 Eye Rest';
  cycleLabelEl.textContent = `${interval}m / ${formatDuration(duration)}`;

  const paused = Boolean(cachedState.isPaused);
  statePillEl.textContent = paused ? 'Paused' : 'Active';
  statePillEl.classList.toggle('is-paused', paused);

  pauseResumeBtn.textContent = paused ? '▶ Resume' : '⏸ Pause';
  pauseResumeBtn.classList.toggle('is-paused', paused);

  renderCountdown();
}

async function applyQuickTimer(intervalMinutes, durationSeconds, label, headline, instructions) {
  const nextSettings = {
    intervalMinutes,
    breakDurationSeconds: durationSeconds,
    eyeBreakInterval: intervalMinutes,
    eyeBreakDuration: durationSeconds,
  };
  if (headline) nextSettings.eyeBreakHeadline = headline;
  if (instructions) nextSettings.eyeBreakInstructions = instructions;

  await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: nextSettings }).catch(() => {});
  await refreshState();
  setStatus(`Active timer: ${label} (${intervalMinutes}m / ${formatDuration(durationSeconds)})`, 'success');
}

function renderQuickToggles() {
  quickTogglesEl.replaceChildren();

  const currentInterval = Number(cachedState.intervalMinutes || cachedState.eyeBreakInterval) || 20;
  const currentDuration = Number(cachedState.breakDurationSeconds || cachedState.eyeBreakDuration) || 20;

  // 1. Default 20-20-20 Toggle
  const defaultRow = document.createElement('div');
  defaultRow.className = 'bb-quick-item';

  const defaultBtn = document.createElement('button');
  defaultBtn.type = 'button';
  const isDefaultActive = currentInterval === 20 && currentDuration === 20;
  defaultBtn.className = `bb-quick-toggle${isDefaultActive ? ' is-active' : ''}`;

  const defaultName = document.createElement('span');
  defaultName.className = 'bb-quick-name';
  defaultName.textContent = '20-20-20 Eye Rest';

  const defaultMeta = document.createElement('span');
  defaultMeta.className = 'bb-quick-meta';
  defaultMeta.textContent = '20m / 20s';

  defaultBtn.append(defaultName, defaultMeta);
  defaultBtn.addEventListener('click', () => {
    applyQuickTimer(
      20,
      20,
      '20-20-20 Eye Rest',
      'Eye Rest Break',
      'Look at something 20 feet (about 6 meters) away for 20 seconds.'
    );
  });

  defaultRow.append(defaultBtn);
  quickTogglesEl.append(defaultRow);

  // 2. Active Custom Profiles
  const customBreaks = Array.isArray(cachedState.customBreaks) ? cachedState.customBreaks : [];
  const enabledCustoms = customBreaks.filter((b) => b.enabled !== false);

  if (enabledCustoms.length === 0) {
    const hint = document.createElement('p');
    hint.className = 'bb-empty-hint';
    hint.textContent = 'Add Deep Work or Stretch profiles in Settings.';
    quickTogglesEl.append(hint);
    return;
  }

  for (const profile of enabledCustoms) {
    const row = document.createElement('div');
    row.className = 'bb-quick-item';

    const btn = document.createElement('button');
    btn.type = 'button';
    const matchesCurrent =
      currentInterval === Number(profile.intervalMinutes) &&
      currentDuration === Number(profile.durationSeconds);
    btn.className = `bb-quick-toggle${matchesCurrent ? ' is-active' : ''}`;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'bb-quick-name';
    nameSpan.textContent = profile.name || profile.headline || 'Custom Break';

    const metaSpan = document.createElement('span');
    metaSpan.className = 'bb-quick-meta';
    metaSpan.textContent = `${profile.intervalMinutes}m / ${formatDuration(profile.durationSeconds)}`;

    btn.append(nameSpan, metaSpan);
    btn.addEventListener('click', () => {
      applyQuickTimer(
        Number(profile.intervalMinutes) || 20,
        Number(profile.durationSeconds) || 20,
        profile.name || 'Custom Break',
        profile.headline || profile.name,
        profile.instructions
      );
    });

    const fireBtn = document.createElement('button');
    fireBtn.type = 'button';
    fireBtn.className = 'bb-quick-fire';
    fireBtn.textContent = '⚡';
    fireBtn.title = `Start "${profile.name}" now`;
    fireBtn.setAttribute('aria-label', `Start ${profile.name} now`);
    fireBtn.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({
        type: 'TRIGGER_MANUAL_BREAK',
        profile: {
          id: profile.id,
          breakType: 'custom',
          name: profile.headline || profile.name,
          headline: profile.headline || profile.name,
          instructions: profile.instructions,
          durationSeconds: profile.durationSeconds,
          characterTheme: profile.character || cachedState.selectedCharacter,
        },
      }).catch(() => {});
      window.close();
    });

    row.append(btn, fireBtn);
    quickTogglesEl.append(row);
  }
}

async function refreshState() {
  const data = await chrome.storage.local.get(DEFAULT_SETTINGS);
  cachedState = { ...DEFAULT_SETTINGS, ...data };
  renderHeaderAndControls();
  renderQuickToggles();
}

takeBreakBtn.addEventListener('click', async () => {
  const duration = Number(cachedState.breakDurationSeconds || cachedState.eyeBreakDuration) || 20;
  await chrome.runtime.sendMessage({
    type: 'TRIGGER_MANUAL_BREAK',
    profile: {
      id: 'eye',
      breakType: 'eye',
      name: cachedState.eyeBreakHeadline || 'Eye Rest Break',
      headline: cachedState.eyeBreakHeadline || 'Eye Rest Break',
      instructions: cachedState.eyeBreakInstructions,
      durationSeconds: duration,
      characterTheme: cachedState.selectedCharacter,
    },
  }).catch(() => {});
  window.close();
});

pauseResumeBtn.addEventListener('click', async () => {
  const type = cachedState.isPaused ? 'RESUME_BREAKS' : 'PAUSE_BREAKS';
  await chrome.runtime.sendMessage({ type }).catch(() => {});
  await refreshState();
  setStatus(cachedState.isPaused ? 'Break schedule paused' : 'Break schedule resumed ✓', 'success');
});

openOptionsBtn.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    cachedState[key] = change.newValue;
  }
  renderHeaderAndControls();
  if (changes.customBreaks || changes.intervalMinutes || changes.breakDurationSeconds) {
    renderQuickToggles();
  }
});

async function init() {
  await loadLibraryCompanions();
  await refreshState();
  tickHandle = setInterval(renderCountdown, 1000);
}

window.addEventListener('unload', () => {
  if (tickHandle !== null) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
});

init();
