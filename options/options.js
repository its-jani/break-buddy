/**
 * BreakBuddy — Full-Tab Options & Companion Video Library Controller
 * Configures 20-20-20 defaults, custom timer profiles, custom headlines,
 * snooze duration, and manages both built-in companions (assets/library.json)
 * and user-uploaded .webm clips persisted in IndexedDB (breakbuddy-media).
 */

const MEDIA_DB_NAME = 'breakbuddy-media';
const MEDIA_DB_VERSION = 1;
const MEDIA_STORE_NAME = 'companions';

const DEFAULT_SETTINGS = {
  intervalMinutes: 20,
  breakDurationSeconds: 20,
  eyeBreakInterval: 20,
  eyeBreakDuration: 20,
  eyeBreakHeadline: 'Eye Rest Break',
  eyeBreakInstructions: 'Look at something 20 feet (about 6 meters) away for 20 seconds.',
  longBreakInterval: 60,
  longBreakDuration: 300,
  longBreakHeadline: 'Move & Create Break',
  longBreakInstructions: 'Stand up, stretch, grab some water — let your body and mind wander for 5 minutes.',
  snoozeMinutes: 5,
  selectedCharacter: 'cat1',
  selectedAccent: '#38bdf8',
  isPaused: false,
  pausedRemainingMs: null,
  nextBreakAt: null,
  customBreaks: [],
  customCompanions: [],
};

const PROFILE_TEMPLATES = {
  deepwork: {
    name: 'Deep Work / Stretch',
    headline: 'Deep Work Stretch',
    instructions: 'Stand up, stretch your back and wrists, and hydrate before your next sprint.',
    intervalMinutes: 45,
    durationSeconds: 60,
  },
  focus: {
    name: 'Focus / Posture Reset',
    headline: 'Posture Check',
    instructions: 'Drop your shoulders, unclench your jaw, and look 20 feet away.',
    intervalMinutes: 30,
    durationSeconds: 30,
  },
};

const $ = (id) => document.getElementById(id);

// Topbar
const topbarDot = $('topbar-dot');
const topbarCountdown = $('topbar-countdown');
const topbarPauseBtn = $('topbar-pause-btn');
const topbarTestBtn = $('topbar-test-btn');

// Core Settings Form
const coreForm = $('core-settings-form');
const eyeIntervalInput = $('eye-interval');
const eyeDurationInput = $('eye-duration');
const snoozeMinutesInput = $('snooze-minutes');
const eyeHeadlineInput = $('eye-headline');
const eyeInstructionsInput = $('eye-instructions');
const longIntervalInput = $('long-interval');
const longDurationInput = $('long-duration');
const longHeadlineInput = $('long-headline');
const reset202020Btn = $('reset-202020-btn');
const coreStatusEl = $('core-status');

// Profiles
const newProfileBtn = $('new-profile-btn');
const profilesListEl = $('profiles-list');
const profilesEmptyEl = $('profiles-empty');

// Profile Modal
const profileModal = $('profile-modal');
const profileModalTitle = $('profile-modal-title');
const profileForm = $('profile-form');
const profileIdInput = $('profile-id');
const profileNameInput = $('profile-name');
const profileHeadlineInput = $('profile-headline');
const profileInstructionsInput = $('profile-instructions');
const profileIntervalInput = $('profile-interval');
const profileDurationInput = $('profile-duration');
const profileDurationUnit = $('profile-duration-unit');
const profileCharacterSelect = $('profile-character');

// Companion Library & Preview
const previewWrap = $('preview-stage-wrap');
const previewNameEl = $('preview-name');
const previewBadgeEl = $('preview-badge');
const stageRunnerEl = $('stage-runner');
const stageVideoEl = $('stage-video');
const stageHeadlineEl = $('stage-headline');
const stageTimerEl = $('stage-timer');
const stageSnoozeEl = $('stage-snooze');
const replayWalkBtn = $('replay-walk-btn');
const companionGridEl = $('companion-grid');

// Upload Form
const uploadForm = $('upload-companion-form');
const uploadFileInput = $('upload-file');
const uploadNameInput = $('upload-name');
const uploadAccentInput = $('upload-accent');
const uploadEmojiInput = $('upload-emoji');
const uploadDescInput = $('upload-desc');
const uploadStatusEl = $('upload-status');

let state = { ...DEFAULT_SETTINGS };
let builtInCompanions = [];
let customCompanionRecords = [];
let previewCompanionId = 'cat1';
let previewObjectUrl = null;
let countdownTick = null;

// ---------------------------------------------------------------------------
// IndexedDB (`breakbuddy-media`) Helpers
// ---------------------------------------------------------------------------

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

async function getAllIDBCompanions() {
  const db = await openMediaDB();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(MEDIA_STORE_NAME, 'readonly');
      const store = tx.objectStore(MEDIA_STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function putIDBCompanion(record) {
  const db = await openMediaDB();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MEDIA_STORE_NAME, 'readwrite');
      const store = tx.objectStore(MEDIA_STORE_NAME);
      const req = store.put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function deleteIDBCompanion(id) {
  const db = await openMediaDB();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MEDIA_STORE_NAME, 'readwrite');
      const store = tx.objectStore(MEDIA_STORE_NAME);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Formatting & Status Helpers
// ---------------------------------------------------------------------------

function setInlineStatus(el, message, kind) {
  el.textContent = message;
  el.className = `bb-inline-status${kind ? ` ${kind}` : ''}`;
}

function readInt(input, fallback, max) {
  const n = Math.floor(Number(input.value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max || n);
}

function formatDuration(seconds) {
  const safe = Math.max(1, Math.round(Number(seconds) || 0));
  if (safe >= 60 && safe % 60 === 0) return `${safe / 60}m`;
  return `${safe}s`;
}

function formatClock(msOrSec, isSeconds = false) {
  const totalSec = isSeconds ? Math.max(0, Math.floor(msOrSec)) : Math.max(0, Math.ceil(msOrSec / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Topbar Countdown
// ---------------------------------------------------------------------------

function renderTopbarCountdown() {
  if (state.isPaused) {
    topbarDot.classList.add('is-paused');
    const pausedMs = Number(state.pausedRemainingMs);
    topbarCountdown.textContent = Number.isFinite(pausedMs) && pausedMs > 0
      ? `${formatClock(pausedMs)} (Paused)`
      : 'Paused';
    topbarPauseBtn.textContent = '▶ Resume';
    return;
  }

  topbarDot.classList.remove('is-paused');
  topbarPauseBtn.textContent = '⏸ Pause';

  const nextAt = Number(state.nextBreakAt);
  if (!Number.isFinite(nextAt) || nextAt <= 0) {
    topbarCountdown.textContent = formatClock((state.intervalMinutes || 20) * 60, true);
    return;
  }
  topbarCountdown.textContent = formatClock(Math.max(0, nextAt - Date.now()));
}

topbarPauseBtn.addEventListener('click', async () => {
  const type = state.isPaused ? 'RESUME_BREAKS' : 'PAUSE_BREAKS';
  await chrome.runtime.sendMessage({ type }).catch(() => {});
  await loadStorageState();
  renderTopbarCountdown();
});

topbarTestBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({
    type: 'TRIGGER_MANUAL_BREAK',
    profile: {
      id: 'eye',
      breakType: 'eye',
      name: state.eyeBreakHeadline || 'Eye Rest Break',
      headline: state.eyeBreakHeadline || 'Eye Rest Break',
      instructions: state.eyeBreakInstructions,
      durationSeconds: Number(state.breakDurationSeconds || state.eyeBreakDuration) || 20,
      characterTheme: state.selectedCharacter,
    },
  }).catch(() => {});
  setInlineStatus(coreStatusEl, 'Triggered live break overlay across open tabs ⚡', 'success');
});

// ---------------------------------------------------------------------------
// Core 20-20-20 Settings
// ---------------------------------------------------------------------------

function populateCoreForm() {
  eyeIntervalInput.value = state.intervalMinutes || state.eyeBreakInterval || 20;
  eyeDurationInput.value = state.breakDurationSeconds || state.eyeBreakDuration || 20;
  snoozeMinutesInput.value = state.snoozeMinutes || 5;
  eyeHeadlineInput.value = state.eyeBreakHeadline || DEFAULT_SETTINGS.eyeBreakHeadline;
  eyeInstructionsInput.value = state.eyeBreakInstructions || DEFAULT_SETTINGS.eyeBreakInstructions;

  longIntervalInput.value = state.longBreakInterval || 60;
  longDurationInput.value = Math.max(1, Math.round((state.longBreakDuration || 300) / 60));
  longHeadlineInput.value = state.longBreakHeadline || DEFAULT_SETTINGS.longBreakHeadline;
}

reset202020Btn.addEventListener('click', () => {
  eyeIntervalInput.value = 20;
  eyeDurationInput.value = 20;
  snoozeMinutesInput.value = 5;
  eyeHeadlineInput.value = DEFAULT_SETTINGS.eyeBreakHeadline;
  eyeInstructionsInput.value = DEFAULT_SETTINGS.eyeBreakInstructions;
  setInlineStatus(coreStatusEl, 'Restored 20-20-20 inputs — click “Save & Reset Break Timer” to apply.', 'success');
});

coreForm.addEventListener('submit', async (event) => {
  event.preventDefault();

  const eyeInt = readInt(eyeIntervalInput, 20, 180);
  const eyeDur = readInt(eyeDurationInput, 20, 600);
  const snooze = readInt(snoozeMinutesInput, 5, 60);
  const longInt = readInt(longIntervalInput, 60, 240);
  const longDurSec = readInt(longDurationInput, 5, 60) * 60;
  const eyeHeadline = eyeHeadlineInput.value.trim() || DEFAULT_SETTINGS.eyeBreakHeadline;
  const eyeInstructions = eyeInstructionsInput.value.trim() || DEFAULT_SETTINGS.eyeBreakInstructions;
  const longHeadline = longHeadlineInput.value.trim() || DEFAULT_SETTINGS.longBreakHeadline;

  const updated = {
    intervalMinutes: eyeInt,
    breakDurationSeconds: eyeDur,
    eyeBreakInterval: eyeInt,
    eyeBreakDuration: eyeDur,
    snoozeMinutes: snooze,
    eyeBreakHeadline: eyeHeadline,
    eyeBreakInstructions: eyeInstructions,
    longBreakInterval: longInt,
    longBreakDuration: longDurSec,
    longBreakHeadline: longHeadline,
  };

  await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: updated }).catch(() => {});
  await loadStorageState();
  renderPreviewHud();
  setInlineStatus(coreStatusEl, `Saved — break timer reset to ${eyeInt}m / ${eyeDur}s ✓`, 'success');
});

// ---------------------------------------------------------------------------
// Custom Timer Profiles
// ---------------------------------------------------------------------------

function allCompanions() {
  const customEntries = customCompanionRecords.map((c) => ({
    ...c,
    builtIn: false,
  }));
  return [...builtInCompanions, ...customEntries];
}

function getCompanionLabel(id) {
  const comp = allCompanions().find((c) => c.id === id);
  return comp ? `${comp.emoji || '🐾'} ${comp.name}` : '🐱 Ginger Stroll';
}

function populateCharacterSelect(selectEl, selectedId) {
  const list = allCompanions();
  selectEl.replaceChildren();
  for (const comp of list) {
    const opt = document.createElement('option');
    opt.value = comp.id;
    opt.textContent = `${comp.emoji || '🐾'} ${comp.name}`;
    selectEl.appendChild(opt);
  }
  selectEl.value = list.some((c) => c.id === selectedId) ? selectedId : (list[0]?.id || 'cat1');
}

async function saveCustomBreaks(nextList) {
  await chrome.storage.local.set({ customBreaks: nextList });
  await chrome.runtime.sendMessage({ type: 'UPDATE_ALL_BREAKS', resetTimer: false }).catch(() => {});
  state.customBreaks = nextList;
  renderProfiles();
}

function renderProfiles() {
  const list = Array.isArray(state.customBreaks) ? state.customBreaks : [];
  profilesListEl.replaceChildren();
  profilesEmptyEl.hidden = list.length > 0;

  for (const profile of list) {
    const li = document.createElement('li');
    li.className = `bb-profile-item${profile.enabled === false ? ' is-disabled' : ''}`;

    const left = document.createElement('div');
    left.className = 'bb-profile-left';

    const switchLabel = document.createElement('label');
    switchLabel.className = 'switch';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = profile.enabled !== false;
    checkbox.setAttribute('aria-label', `Enable ${profile.name}`);
    const slider = document.createElement('span');
    slider.className = 'slider';
    switchLabel.append(checkbox, slider);

    const textWrap = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'bb-profile-title';
    title.textContent = profile.name;
    const meta = document.createElement('div');
    meta.className = 'bb-profile-meta';
    const headlineNote = profile.headline && profile.headline !== profile.name ? ` · "${profile.headline}"` : '';
    meta.textContent = `Every ${profile.intervalMinutes}m · ${formatDuration(profile.durationSeconds)} · ${getCompanionLabel(profile.character)}${headlineNote}`;
    textWrap.append(title, meta);

    left.append(switchLabel, textWrap);

    const actions = document.createElement('div');
    actions.className = 'bb-profile-actions';

    const applyMainBtn = document.createElement('button');
    applyMainBtn.type = 'button';
    applyMainBtn.className = 'bb-btn ghost small';
    applyMainBtn.textContent = 'Set as Primary';
    applyMainBtn.title = 'Apply this interval & headline to the main break timer';
    applyMainBtn.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({
        type: 'UPDATE_SETTINGS',
        settings: {
          intervalMinutes: profile.intervalMinutes,
          breakDurationSeconds: profile.durationSeconds,
          eyeBreakInterval: profile.intervalMinutes,
          eyeBreakDuration: profile.durationSeconds,
          eyeBreakHeadline: profile.headline || profile.name,
          eyeBreakInstructions: profile.instructions || DEFAULT_SETTINGS.eyeBreakInstructions,
          selectedCharacter: profile.character || state.selectedCharacter,
        },
      }).catch(() => {});
      await loadStorageState();
      setInlineStatus(coreStatusEl, `Primary schedule updated to “${profile.name}” ✓`, 'success');
    });

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'bb-btn ghost small';
    testBtn.textContent = '⚡ Test';
    testBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({
        type: 'TRIGGER_MANUAL_BREAK',
        profile: {
          id: profile.id,
          breakType: 'custom',
          name: profile.headline || profile.name,
          headline: profile.headline || profile.name,
          instructions: profile.instructions,
          durationSeconds: profile.durationSeconds,
          characterTheme: profile.character || state.selectedCharacter,
        },
      }).catch(() => {});
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'bb-btn ghost small';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openProfileModal(profile));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'bb-btn danger-ghost small';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      const next = (state.customBreaks || []).filter((b) => b.id !== profile.id);
      await saveCustomBreaks(next);
    });

    checkbox.addEventListener('change', async () => {
      const next = (state.customBreaks || []).map((b) =>
        b.id === profile.id ? { ...b, enabled: checkbox.checked } : b
      );
      await saveCustomBreaks(next);
    });

    actions.append(applyMainBtn, testBtn, editBtn, delBtn);
    li.append(left, actions);
    profilesListEl.appendChild(li);
  }
}

document.querySelectorAll('[data-template]').forEach((chip) => {
  chip.addEventListener('click', async () => {
    const tpl = PROFILE_TEMPLATES[chip.dataset.template];
    if (!tpl) return;
    const next = [
      ...(state.customBreaks || []),
      {
        id: `custom_${Date.now()}`,
        name: tpl.name,
        headline: tpl.headline,
        instructions: tpl.instructions,
        intervalMinutes: tpl.intervalMinutes,
        durationSeconds: tpl.durationSeconds,
        character: state.selectedCharacter || 'cat1',
        enabled: true,
      },
    ];
    await saveCustomBreaks(next);
  });
});

function openProfileModal(profile) {
  profileForm.reset();
  populateCharacterSelect(profileCharacterSelect, profile?.character || state.selectedCharacter);

  if (profile) {
    profileModalTitle.textContent = 'Edit Timer Profile';
    profileIdInput.value = profile.id;
    profileNameInput.value = profile.name || '';
    profileHeadlineInput.value = profile.headline || profile.name || '';
    profileInstructionsInput.value = profile.instructions || '';
    profileIntervalInput.value = profile.intervalMinutes || 20;
    if (profile.durationSeconds >= 60 && profile.durationSeconds % 60 === 0) {
      profileDurationUnit.value = 'min';
      profileDurationInput.value = profile.durationSeconds / 60;
    } else {
      profileDurationUnit.value = 'sec';
      profileDurationInput.value = profile.durationSeconds || 20;
    }
  } else {
    profileModalTitle.textContent = 'New Timer Profile';
    profileIdInput.value = '';
    profileIntervalInput.value = 45;
    profileDurationInput.value = 60;
    profileDurationUnit.value = 'sec';
  }

  profileModal.hidden = false;
  profileNameInput.focus();
}

function closeProfileModal() {
  profileModal.hidden = true;
}

newProfileBtn.addEventListener('click', () => openProfileModal(null));
profileModal.querySelectorAll('[data-close-modal]').forEach((el) => {
  el.addEventListener('click', closeProfileModal);
});

profileForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = profileNameInput.value.trim();
  if (!name) return;

  const intervalMinutes = readInt(profileIntervalInput, 30, 600);
  const rawDur = readInt(profileDurationInput, 30, 3600);
  const durationSeconds = profileDurationUnit.value === 'min' ? rawDur * 60 : rawDur;
  const headline = profileHeadlineInput.value.trim() || name;
  const instructions = profileInstructionsInput.value.trim();
  const character = profileCharacterSelect.value || state.selectedCharacter || 'cat1';

  const existingId = profileIdInput.value;
  let next;
  if (existingId) {
    next = (state.customBreaks || []).map((b) =>
      b.id === existingId
        ? { ...b, name, headline, instructions, intervalMinutes, durationSeconds, character }
        : b
    );
  } else {
    next = [
      ...(state.customBreaks || []),
      {
        id: `custom_${Date.now()}`,
        name,
        headline,
        instructions,
        intervalMinutes,
        durationSeconds,
        character,
        enabled: true,
      },
    ];
  }

  await saveCustomBreaks(next);
  closeProfileModal();
});

// ---------------------------------------------------------------------------
// Companion Video Library & Live Interactive Stage
// ---------------------------------------------------------------------------

function revokePreviewUrl() {
  if (previewObjectUrl) {
    try {
      URL.revokeObjectURL(previewObjectUrl);
    } catch {
      /* ignore */
    }
    previewObjectUrl = null;
  }
}

function renderPreviewHud() {
  const comp = allCompanions().find((c) => c.id === previewCompanionId) || allCompanions()[0];
  const accent = comp?.accent || state.selectedAccent || '#38bdf8';
  previewWrap.style.setProperty('--bb-preview-accent', accent);

  stageHeadlineEl.textContent = (state.eyeBreakHeadline || 'EYE REST BREAK').toUpperCase();
  stageTimerEl.textContent = formatClock(state.breakDurationSeconds || 20, true);
  stageSnoozeEl.textContent = `Snooze (${state.snoozeMinutes || 5}m)`;
}

function triggerStageWalkAnimation() {
  stageRunnerEl.classList.remove('is-walking');
  void stageRunnerEl.offsetWidth; // trigger reflow to restart CSS walk animation
  stageRunnerEl.classList.add('is-walking');
}

function previewCompanion(id) {
  const list = allCompanions();
  const comp = list.find((c) => c.id === id) || list[0];
  if (!comp) return;

  previewCompanionId = comp.id;
  previewNameEl.textContent = `${comp.emoji || '🐾'} ${comp.name}`;
  previewBadgeEl.textContent = comp.builtIn ? 'Built-in' : 'IndexedDB Upload';
  renderPreviewHud();

  revokePreviewUrl();
  stageVideoEl.pause();

  if (comp.builtIn) {
    stageVideoEl.src = chrome.runtime.getURL(comp.file);
  } else if (comp.blob) {
    previewObjectUrl = URL.createObjectURL(comp.blob);
    stageVideoEl.src = previewObjectUrl;
  }

  stageVideoEl.currentTime = 0;
  stageVideoEl.play().catch(() => {});
  triggerStageWalkAnimation();
}

stageVideoEl.addEventListener('timeupdate', () => {
  const tail = Number(stageVideoEl.duration);
  if (!Number.isFinite(tail) || stageVideoEl.paused) return;
  if (stageVideoEl.currentTime >= tail - 0.15) {
    stageVideoEl.pause();
    stageVideoEl.currentTime = tail;
  }
});

replayWalkBtn.addEventListener('click', () => {
  stageVideoEl.currentTime = 0;
  stageVideoEl.play().catch(() => {});
  triggerStageWalkAnimation();
});

document.querySelectorAll('[data-backdrop-btn]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.backdropBtn;
    previewWrap.dataset.backdrop = mode;
    document.querySelectorAll('[data-backdrop-btn]').forEach((b) => {
      b.classList.toggle('is-active', b === btn);
    });
  });
});

async function selectActiveCompanion(comp) {
  await chrome.runtime.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: {
      selectedCharacter: comp.id,
      selectedAccent: comp.accent || '#38bdf8',
    },
  }).catch(() => {});
  await loadStorageState();
  previewCompanion(comp.id);
  renderCompanionGrid();
  setInlineStatus(coreStatusEl, `Active companion switched to ${comp.name} ✓`, 'success');
}

function renderCompanionGrid() {
  const list = allCompanions();
  companionGridEl.replaceChildren();

  for (const comp of list) {
    const isSelected = state.selectedCharacter === comp.id;
    const card = document.createElement('article');
    card.className = `bb-comp-card${isSelected ? ' is-selected' : ''}`;

    const top = document.createElement('div');
    top.className = 'bb-comp-top';

    const title = document.createElement('div');
    title.className = 'bb-comp-title';
    const swatch = document.createElement('span');
    swatch.className = 'bb-swatch';
    swatch.style.background = comp.accent || '#38bdf8';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = `${comp.emoji || '🐾'} ${comp.name}`;
    title.append(swatch, nameSpan);

    const badge = document.createElement('span');
    badge.className = 'bb-tag';
    badge.textContent = isSelected ? 'Active' : (comp.builtIn ? 'Built-in' : 'Custom');

    top.append(title, badge);

    const desc = document.createElement('p');
    desc.className = 'bb-comp-desc';
    desc.textContent = comp.description || 'Transparent companion animation clip.';

    const actions = document.createElement('div');
    actions.className = 'bb-comp-actions';

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = `bb-btn small ${isSelected ? 'ghost' : 'primary'}`;
    selectBtn.textContent = isSelected ? '✓ Active' : 'Set Active';
    selectBtn.addEventListener('click', () => selectActiveCompanion(comp));

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'bb-btn ghost small';
    prevBtn.textContent = 'Preview';
    prevBtn.addEventListener('click', () => previewCompanion(comp.id));

    actions.append(selectBtn, prevBtn);

    if (!comp.builtIn) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'bb-btn danger-ghost small';
      delBtn.textContent = 'Remove';
      delBtn.addEventListener('click', async () => {
        await deleteIDBCompanion(comp.id);
        customCompanionRecords = await getAllIDBCompanions();
        const nextMeta = customCompanionRecords.map(({ id, name, description, accent, emoji, mimeType, size, createdAt }) => ({
          id,
          name,
          description,
          accent,
          emoji,
          mimeType,
          size,
          createdAt,
        }));
        const fallbackUpdate = state.selectedCharacter === comp.id
          ? { customCompanions: nextMeta, selectedCharacter: 'cat1', selectedAccent: '#38bdf8' }
          : { customCompanions: nextMeta };
        await chrome.storage.local.set(fallbackUpdate);
        await loadStorageState();
        previewCompanion(state.selectedCharacter);
        renderCompanionGrid();
        renderProfiles();
      });
      actions.append(delBtn);
    }

    card.append(top, desc, actions);
    companionGridEl.appendChild(card);
  }
}

uploadForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const file = uploadFileInput.files?.[0];
  if (!file) {
    setInlineStatus(uploadStatusEl, 'Select a .webm video file first.', 'error');
    return;
  }

  const isWebm = file.type === 'video/webm' || file.name.toLowerCase().endsWith('.webm');
  if (!isWebm) {
    setInlineStatus(uploadStatusEl, 'Please upload a valid .webm video (VP8/VP9 alpha recommended).', 'error');
    return;
  }

  if (file.size > 40 * 1024 * 1024) {
    setInlineStatus(uploadStatusEl, 'Video exceeds 40 MB limit for instant overlay loading.', 'error');
    return;
  }

  const name = uploadNameInput.value.trim() || file.name.replace(/\.webm$/i, '');
  const description = uploadDescInput.value.trim() || 'User-uploaded transparent .webm companion.';
  const accent = uploadAccentInput.value || '#a78bfa';
  const emoji = uploadEmojiInput.value.trim() || '🐾';
  const id = `custom_comp_${Date.now()}`;

  const record = {
    id,
    name,
    description,
    accent,
    emoji,
    mimeType: file.type || 'video/webm',
    size: file.size,
    createdAt: Date.now(),
    blob: file,
  };

  try {
    await putIDBCompanion(record);
    customCompanionRecords = await getAllIDBCompanions();
    const metaList = customCompanionRecords.map(({ blob: _b, ...meta }) => meta);
    await chrome.storage.local.set({ customCompanions: metaList });
    await loadStorageState();

    uploadForm.reset();
    uploadAccentInput.value = '#a78bfa';
    uploadEmojiInput.value = '🐾';

    renderCompanionGrid();
    renderProfiles();
    previewCompanion(id);
    setInlineStatus(uploadStatusEl, `Saved “${name}” to breakbuddy-media IndexedDB ✓`, 'success');
  } catch (err) {
    setInlineStatus(uploadStatusEl, `Upload failed: ${err?.message || 'IndexedDB error'}`, 'error');
  }
});

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

async function loadBuiltInLibrary() {
  try {
    const res = await fetch(chrome.runtime.getURL('assets/library.json'));
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.companions)) {
        builtInCompanions = json.companions;
        return;
      }
    }
  } catch {
    /* fallback below */
  }
  builtInCompanions = [
    {
      id: 'cat1',
      name: 'Ginger Stroll',
      description: 'Calm striped tabby that trots across your screen and settles to rest.',
      file: 'assets/cat1_walk.webm',
      accent: '#38bdf8',
      emoji: '🐱',
      builtIn: true,
    },
    {
      id: 'cat2',
      name: 'Tuxedo Prowl',
      description: 'Playful companion with a smooth walk-in cadence and quiet resting pose.',
      file: 'assets/cat2_walk.webm',
      accent: '#fb923c',
      emoji: '😸',
      builtIn: true,
    },
  ];
}

async function loadStorageState() {
  const data = await chrome.storage.local.get(DEFAULT_SETTINGS);
  state = { ...DEFAULT_SETTINGS, ...data };
  if (/^#[0-9a-fA-F]{3,8}$/.test(state.selectedAccent || '')) {
    document.documentElement.style.setProperty('--bb-accent', state.selectedAccent);
  }
  populateCoreForm();
  renderTopbarCountdown();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    state[key] = change.newValue;
  }
  renderTopbarCountdown();
  if (changes.selectedCharacter || changes.selectedAccent) {
    if (/^#[0-9a-fA-F]{3,8}$/.test(state.selectedAccent || '')) {
      document.documentElement.style.setProperty('--bb-accent', state.selectedAccent);
    }
    renderCompanionGrid();
    renderPreviewHud();
  }
});

async function init() {
  await loadBuiltInLibrary();
  customCompanionRecords = await getAllIDBCompanions().catch(() => []);
  await loadStorageState();

  renderProfiles();
  renderCompanionGrid();
  previewCompanion(state.selectedCharacter || 'cat1');

  countdownTick = setInterval(renderTopbarCountdown, 1000);
}

window.addEventListener('unload', () => {
  if (countdownTick !== null) {
    clearInterval(countdownTick);
    countdownTick = null;
  }
  revokePreviewUrl();
});

init();
