/**
 * BreakBuddy — content script
 * Injects a fully transparent Shadow DOM break layer into web pages and
 * responds to break state synchronization.
 *
 * Performance & Resource Guarantees:
 * - 0% idle CPU and near-zero RAM overhead between breaks.
 * - Lazy mount: Zero DOM nodes, styles, or videos injected while activeBreak is null.
 * - Hardware decoder & blob disposal: video element src cleared, load() called,
 *   and blob URLs revoked via URL.revokeObjectURL on dismissal.
 * - Read-only countdown: zero storage writes during the 1-second tick loop.
 * - Instant frame restoration for mid-break tab switches.
 */

(() => {
  if (window.__breakBuddyContentLoaded) return; // guard against double injection
  window.__breakBuddyContentLoaded = true;

  const ROOT_ID = 'break-buddy-root';
  const ACTIVE_CLASS = 'break-buddy-active';

  /** Interval id of the currently running countdown (if any). */
  let activeTimer = null;
  /** Reference to the active <video> element for clean decoder buffer teardown. */
  let currentVideo = null;
  /** Blob URL allocated for custom IndexedDB companion video (revoked on dismiss). */
  let currentObjectUrl = null;
  /** Monotonic token to prevent stale async companion loads from mounting or leaking. */
  let activeRenderToken = 0;
  /** Tracks currently mounted break epoch so duplicate triggers don't restart animation. */
  let currentBreakEndsAt = null;
  /** Cached built-in library metadata (loaded lazily on first break). */
  let cachedLibrary = null;

  const pendingTimeouts = new Set();
  const pendingAnimationFrames = new Set();

  function clearAllTimers() {
    if (activeTimer !== null) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
    for (const id of pendingTimeouts) {
      clearTimeout(id);
    }
    pendingTimeouts.clear();
    for (const id of pendingAnimationFrames) {
      cancelAnimationFrame(id);
    }
    pendingAnimationFrames.clear();
  }

  const BREAK_COPY = {
    eye: {
      title: 'Eye Rest Break',
      instructions: 'Look at something 20 feet (about 6 meters) away for 20 seconds.',
      emoji: '\u{1F440}', // 👀
    },
    long: {
      title: 'Move & Create Break',
      instructions: 'Stand up, stretch, grab some water — let your body and mind wander for 5 minutes.',
      emoji: '\u{1F3C3}', // 🏃
    },
    custom: {
      title: 'Time for a Break',
      instructions: 'Step away for a moment and come back refreshed.',
      emoji: '\u{2615}', // ☕
    },
  };

  const DEFAULT_ACCENT = '#38bdf8';

  /** Format seconds as mm:ss for the countdown display (e.g. 300 -> "05:00"). */
  function formatCountdown(totalSeconds) {
    const safe = Math.max(0, Math.floor(totalSeconds));
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  /** Revoke any active Blob URL immediately. */
  function revokeCurrentObjectUrl() {
    if (currentObjectUrl) {
      try {
        URL.revokeObjectURL(currentObjectUrl);
      } catch {
        /* ignore */
      }
      currentObjectUrl = null;
    }
  }

  /**
   * Remove the overlay, release video decoder hardware buffers, revoke blob URLs,
   * clear all timer handles, and remove host from DOM.
   * @param {{notifyStorage?: boolean}} [opts]
   */
  function dismissOverlay(opts = {}) {
    activeRenderToken += 1;
    currentBreakEndsAt = null;
    clearAllTimers();

    if (currentVideo) {
      try {
        currentVideo.pause();
        currentVideo.removeAttribute('src');
        currentVideo.load();
      } catch {
        /* ignore */
      }
      currentVideo = null;
    }

    revokeCurrentObjectUrl();

    const host = document.getElementById(ROOT_ID);
    if (host) {
      host.remove();
    }
    document.documentElement.classList.remove(ACTIVE_CLASS);

    if (opts.notifyStorage) {
      chrome.storage.local.set({ activeBreak: null }).catch(() => {});
    }
  }

  function isContextAlive() {
    try {
      return !!(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function getLibraryCompanions() {
    if (cachedLibrary) return cachedLibrary;
    try {
      const res = await fetch(chrome.runtime.getURL('assets/library.json'));
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json.companions)) {
          cachedLibrary = json.companions;
          return cachedLibrary;
        }
      }
    } catch {
      /* fallback below */
    }
    return [
      { id: 'cat1', file: 'assets/cat1_walk.webm', accent: '#38bdf8', emoji: '🐱', builtIn: true },
      { id: 'cat2', file: 'assets/cat2_walk.webm', accent: '#fb923c', emoji: '😸', builtIn: true },
    ];
  }

  /**
   * Resolve either a built-in companion from assets/library.json or a custom
   * user-uploaded IndexedDB blob (fetched via background service worker).
   */
  async function resolveCompanionMedia(characterTheme) {
    const builtIns = await getLibraryCompanions();
    const theme = characterTheme || 'cat1';
    const builtIn = builtIns.find((c) => c.id === theme);
    if (builtIn) {
      return {
        src: chrome.runtime.getURL(builtIn.file),
        emoji: builtIn.emoji,
        isBlob: false,
      };
    }

    // Try resolving custom companion from IndexedDB via background worker
    try {
      const response = await chrome.runtime.sendMessage({ type: 'GET_COMPANION_MEDIA', id: theme });
      if (response?.ok && response.base64) {
        const bytes = base64ToUint8Array(response.base64);
        const blob = new Blob([bytes], { type: response.mimeType || 'video/webm' });
        const objectUrl = URL.createObjectURL(blob);
        return {
          src: objectUrl,
          emoji: response.emoji,
          isBlob: true,
        };
      }
    } catch {
      /* fall through to default companion */
    }

    const fallback = builtIns[0];
    return {
      src: chrome.runtime.getURL(fallback.file),
      emoji: fallback.emoji,
      isBlob: false,
    };
  }

  /**
   * Load the walking character animation into the overlay stage.
   * If isMidBreak is true, skips walk-in and locks directly onto the resting frame.
   */
  async function populateStage(stage, characterTheme, emojiFallback, isMidBreak, renderToken) {
    const media = await resolveCompanionMedia(characterTheme);

    // If the overlay was dismissed or replaced while awaiting IndexedDB/fetch, clean up immediately.
    if (renderToken !== activeRenderToken || !stage.isConnected) {
      if (media.isBlob) {
        try {
          URL.revokeObjectURL(media.src);
        } catch {
          /* ignore */
        }
      }
      return;
    }

    if (media.isBlob) {
      currentObjectUrl = media.src;
    }
    if (media.emoji) {
      emojiFallback.textContent = media.emoji;
    }

    const video = document.createElement('video');
    currentVideo = video;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.preload = 'auto';
    video.src = media.src;
    video.alt = '';

    if (isMidBreak) {
      video.autoplay = false;
      video.loop = false;

      const jumpToRestingFrame = () => {
        const tail = Number(video.duration);
        if (Number.isFinite(tail) && tail > 0) {
          video.currentTime = tail;
        } else {
          video.currentTime = 2.8;
        }
        video.pause();
        emojiFallback.style.display = 'none';
      };

      video.addEventListener('loadedmetadata', jumpToRestingFrame, { once: true });
      video.addEventListener('canplay', jumpToRestingFrame, { once: true });
      if (video.duration) {
        jumpToRestingFrame();
      }
    } else {
      video.autoplay = true;
      video.loop = false;

      video.addEventListener('playing', () => {
        emojiFallback.style.display = 'none';
      });

      video.addEventListener('timeupdate', () => {
        const tail = Number(video.duration);
        if (!Number.isFinite(tail) || video.paused) return;
        if (video.currentTime >= tail - 0.15) {
          video.pause();
          video.currentTime = tail;
        }
      });

      video.addEventListener('ended', () => video.pause());
    }

    video.addEventListener('error', () => {
      video.remove();
      if (currentVideo === video) currentVideo = null;
      if (media.isBlob) revokeCurrentObjectUrl();
    });

    stage.appendChild(video);
  }

  /**
   * Build and attach the transparent break layer inside an isolated Shadow DOM.
   * Lazy: Only runs when a break is actively occurring.
   */
  function createBreakOverlay(breakType, durationSeconds, characterTheme, options = {}) {
    const duration = Number(durationSeconds) || 20;
    const breakEndsAt = Number(options.breakEndsAt) || (Date.now() + duration * 1000);

    // Avoid tearing down and re-animating if this exact break is already mounted
    if (document.getElementById(ROOT_ID) && currentBreakEndsAt === breakEndsAt) {
      return null;
    }

    dismissOverlay({ notifyStorage: false });

    const renderToken = activeRenderToken;
    currentBreakEndsAt = breakEndsAt;

    const breakStartTime = breakEndsAt - duration * 1000;
    const elapsed = Date.now() - breakStartTime;
    const isMidBreak = elapsed > 1000;

    const initialRemaining = Math.max(0, Math.ceil((breakEndsAt - Date.now()) / 1000));
    if (initialRemaining <= 0) {
      dismissOverlay({ notifyStorage: true });
      return null;
    }

    const copy = BREAK_COPY[breakType] ?? BREAK_COPY.custom;
    const titleText = options.title || copy.title;
    const instructionsText = options.instructions || copy.instructions;
    const snoozeMinutes = Math.max(1, Number(options.snoozeMinutes) || 5);
    const accentColor = /^#[0-9a-fA-F]{3,8}$/.test(options.accent || '') ? options.accent : DEFAULT_ACCENT;

    // --- Host element (lazy mounted) ---------------------------------------
    const host = document.createElement('div');
    host.id = ROOT_ID;
    host.style.cssText = [
      'position:fixed',
      'inset:0',
      'width:100vw',
      'height:100vh',
      'z-index:2147483647',
      'pointer-events:none',
      'margin:0',
      'padding:0',
      'border:0',
      'display:block',
      'background:transparent',
    ].join(';');

    const shadow = host.attachShadow({ mode: 'open' });

    // --- Scoped styles -----------------------------------------------------
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; display: block; position: fixed; inset: 0; --bb-accent: ${accentColor}; }
      *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

      .bb-blocker {
        position: absolute;
        inset: 0;
        background: transparent;
        pointer-events: auto;
        touch-action: none;
      }

      .bb-dock {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 1rem;
        padding: 2vh 2vw;
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        color: #f2f4f8;
        text-align: center;
      }

      .bb-stage {
        position: relative;
        flex: 0 0 auto;
        width: min(92vw, 1200px);
        min-height: 5rem;
        display: flex;
        align-items: center;
        justify-content: center;
        transform: translateX(-100vw);
        animation: bb-walk-in 2.5s cubic-bezier(0.22, 0.68, 0.24, 1) forwards;
      }

      .bb-stage.bb-instant {
        transform: none !important;
        animation: none !important;
      }

      .bb-stage video {
        display: block;
        width: min(92vw, 1200px);
        max-height: 82vh;
        aspect-ratio: 16 / 9;
        object-fit: contain;
        background: transparent;
        filter: none;
      }

      .bb-character-emoji {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: clamp(4rem, 18vw, 12rem);
        line-height: 1;
      }

      .bb-card {
        pointer-events: none;
        flex: 0 0 auto;
        width: min(92vw, 1200px);
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.35rem;
        opacity: 0;
        transform: translateY(0.6rem);
        animation: bb-badge-in 450ms ease-out 2.1s forwards;
      }

      .bb-card.bb-instant {
        opacity: 1 !important;
        transform: none !important;
        animation: none !important;
      }

      .bb-title {
        font-size: clamp(3rem, 6vw, 4.5rem);
        font-weight: 900;
        text-transform: uppercase;
        letter-spacing: 2px;
        line-height: 1.05;
        color: #ffffff;
        text-shadow: 0 2px 6px rgba(0, 0, 0, 0.85), 0 0 28px rgba(0, 0, 0, 0.55);
      }

      .bb-instructions {
        max-width: 30ch;
        font-size: clamp(1rem, 2.2vw, 1.5rem);
        font-weight: 700;
        line-height: 1.35;
        color: #e6edf6;
        text-shadow: 0 2px 6px rgba(0, 0, 0, 0.85);
      }

      .bb-countdown {
        font-variant-numeric: tabular-nums;
        font-size: clamp(6rem, 16vw, 8rem);
        font-weight: 900;
        letter-spacing: 2px;
        line-height: 1;
        color: var(--bb-accent);
        text-shadow: 0 4px 14px rgba(0, 0, 0, 0.85), 0 0 46px rgba(56, 189, 248, 0.35);
      }

      .bb-actions {
        display: flex;
        gap: 0.5rem;
        flex-wrap: wrap;
      }

      .bb-btn {
        pointer-events: auto;
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.28);
        border-radius: 999px;
        padding: 0.7rem 1.7rem;
        font-size: 1.05rem;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 1px;
        font-family: inherit;
        cursor: pointer;
        transition: transform 120ms ease, background 120ms ease, border-color 120ms ease;
      }

      .bb-btn:hover { transform: translateY(-1px); }
      .bb-btn:focus-visible { outline: 2px solid var(--bb-accent); outline-offset: 2px; }

      .bb-btn--snooze {
        background: var(--bb-accent);
        color: #09131c;
        border-color: rgba(255, 255, 255, 0.45);
      }
      .bb-btn--snooze:hover { filter: brightness(1.08); }

      .bb-btn--skip {
        background: rgba(15, 23, 42, 0.78);
        color: #e2e8f0;
      }
      .bb-btn--skip:hover { background: rgba(15, 23, 42, 0.92); color: #ffffff; }

      .bb-note {
        font-size: 1rem;
        font-weight: 700;
        color: #bae6fd;
        text-shadow: 0 2px 6px rgba(0, 0, 0, 0.85);
        min-height: 1.2em;
      }

      @media (prefers-reduced-motion: reduce) {
        .bb-stage, .bb-card {
          animation: none !important;
          transform: none !important;
          opacity: 1 !important;
        }
      }

      @media (max-width: 720px) {
        .bb-card { gap: 0.25rem; }
        .bb-title { font-size: clamp(2.25rem, 9vw, 3rem); }
        .bb-countdown { font-size: clamp(4rem, 20vw, 6rem); }
        .bb-btn { padding: 0.55rem 1.2rem; font-size: 0.95rem; }
      }

      @keyframes bb-walk-in {
        from { transform: translateX(-100vw); }
        to { transform: translateX(0); }
      }

      @keyframes bb-badge-in {
        from { opacity: 0; transform: translateY(0.6rem); }
        to { opacity: 1; transform: translateY(0); }
      }
    `;

    // --- DOM Structure -----------------------------------------------------
    const blocker = document.createElement('div');
    blocker.className = 'bb-blocker';

    const dock = document.createElement('div');
    dock.className = 'bb-dock';

    const stage = document.createElement('div');
    stage.className = `bb-stage${isMidBreak ? ' bb-instant' : ''}`;
    stage.dataset.character = characterTheme || 'cat1';

    const emoji = document.createElement('div');
    emoji.className = 'bb-character-emoji';
    emoji.textContent = options.emoji || copy.emoji;
    stage.appendChild(emoji);

    const card = document.createElement('div');
    card.className = `bb-card${isMidBreak ? ' bb-instant' : ''}`;

    const title = document.createElement('h1');
    title.className = 'bb-title';
    title.textContent = titleText;

    const instructions = document.createElement('p');
    instructions.className = 'bb-instructions';
    instructions.textContent = instructionsText;

    const countdown = document.createElement('div');
    countdown.className = 'bb-countdown';
    countdown.setAttribute('role', 'timer');
    countdown.setAttribute('aria-live', 'polite');
    countdown.textContent = formatCountdown(initialRemaining);

    const snoozeBtn = document.createElement('button');
    snoozeBtn.type = 'button';
    snoozeBtn.className = 'bb-btn bb-btn--snooze';
    snoozeBtn.textContent = `Snooze (${snoozeMinutes}m)`;

    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.className = 'bb-btn bb-btn--skip';
    skipBtn.textContent = 'Skip Break';

    const note = document.createElement('div');
    note.className = 'bb-note';

    snoozeBtn.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({
          type: 'SNOOZE',
          breakType,
          profileId: options.profileId,
          minutes: snoozeMinutes,
          durationSeconds: duration,
          characterTheme,
          title: options.title,
          instructions: options.instructions,
          accent: accentColor,
          emoji: options.emoji,
        });
      } catch {
        /* context invalid */
      }
      dismissOverlay({ notifyStorage: true });
    });

    skipBtn.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ type: 'SKIP' });
      } catch {
        /* context invalid */
      }
      dismissOverlay({ notifyStorage: true });
    });

    const actions = document.createElement('div');
    actions.className = 'bb-actions';
    actions.append(snoozeBtn, skipBtn);

    card.append(title, instructions, countdown, actions, note);
    dock.append(stage, card);
    shadow.append(style, blocker, dock);

    // Attach to page before async stage media resolve so stage.isConnected is true
    document.body.appendChild(host);
    document.documentElement.classList.add(ACTIVE_CLASS);

    // Resolve and mount built-in or custom IndexedDB companion video
    populateStage(stage, characterTheme, emoji, isMidBreak, renderToken);

    blocker.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
    blocker.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

    // --- Read-only countdown tick ------------------------------------------
    activeTimer = setInterval(() => {
      const now = Date.now();
      const remainingSec = Math.max(0, Math.ceil((breakEndsAt - now) / 1000));
      countdown.textContent = formatCountdown(remainingSec);

      if (remainingSec <= 0) {
        dismissOverlay({ notifyStorage: true });
      }
    }, 1000);

    return { host, shadow, dismiss: dismissOverlay };
  }

  // --- Synchronization & Messaging ---------------------------------------
  if (!isContextAlive()) {
    window.__breakBuddyContentLoaded = false;
    return;
  }

  // Cross-tab synchronization via chrome.storage.onChanged
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.activeBreak) {
      const newVal = changes.activeBreak.newValue;
      if (newVal && newVal.breakEndsAt > Date.now()) {
        createBreakOverlay(newVal.breakType, newVal.durationSeconds, newVal.characterTheme, newVal);
      } else {
        dismissOverlay({ notifyStorage: false });
      }
    }
  });

  // Re-sync on visibility change (switching tabs mid-break)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      chrome.storage.local.get('activeBreak').then(({ activeBreak }) => {
        if (activeBreak && activeBreak.breakEndsAt > Date.now()) {
          createBreakOverlay(activeBreak.breakType, activeBreak.durationSeconds, activeBreak.characterTheme, activeBreak);
        } else if (document.getElementById(ROOT_ID)) {
          dismissOverlay({ notifyStorage: false });
        }
      });
    }
  });

  // Check on initial script load
  chrome.storage.local.get('activeBreak').then(({ activeBreak }) => {
    if (activeBreak && activeBreak.breakEndsAt > Date.now()) {
      createBreakOverlay(activeBreak.breakType, activeBreak.durationSeconds, activeBreak.characterTheme, activeBreak);
    }
  });

  // Background broadcast handler
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'TRIGGER_BREAK') {
      chrome.storage.local.get('activeBreak').then(({ activeBreak }) => {
        const breakEndsAt = activeBreak?.breakEndsAt || (Date.now() + (message.durationSeconds || 20) * 1000);
        createBreakOverlay(message.breakType, message.durationSeconds, message.characterTheme, {
          title: message.title,
          instructions: message.instructions,
          profileId: message.profileId,
          accent: message.accent,
          emoji: message.emoji,
          snoozeMinutes: message.snoozeMinutes,
          breakEndsAt,
        });
      });
      sendResponse({ ok: true });
    }
    return false;
  });

  window.__breakBuddy = { createBreakOverlay, dismissOverlay, formatCountdown };
})();
