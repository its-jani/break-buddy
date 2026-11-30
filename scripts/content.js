/**
 * BreakBuddy — content script
 * Injects a fully transparent Shadow DOM break layer into web pages and
 * responds to break state synchronization.
 *
 * Performance-optimized:
 * - 0% idle CPU and near-zero RAM overhead between breaks.
 * - Lazy mount: Zero DOM nodes, styles, or videos injected while activeBreak is null.
 * - Hardware decoder disposal: video element src removed and load() invoked upon dismissal.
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

  const pendingTimeouts = new Set();
  const pendingAnimationFrames = new Set();

  function setManagedTimeout(fn, delay) {
    const id = setTimeout(() => {
      pendingTimeouts.delete(id);
      fn();
    }, delay);
    pendingTimeouts.add(id);
    return id;
  }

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

  /** Format seconds as mm:ss for the countdown display (e.g. 300 -> "05:00"). */
  function formatCountdown(totalSeconds) {
    const safe = Math.max(0, Math.floor(totalSeconds));
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  /**
   * Remove the overlay, immediately release video decoder hardware buffers,
   * clear all timer handles, and remove host from DOM.
   * @param {{notifyStorage?: boolean}} [opts]
   */
  function dismissOverlay(opts = {}) {
    clearAllTimers();

    // Release Chromium hardware video decoder buffers immediately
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

    const host = document.getElementById(ROOT_ID);
    if (host) {
      host.remove();
    }
    document.documentElement.classList.remove(ACTIVE_CLASS);

    // Only write activeBreak: null once when explicitly requested (e.g. countdown 0, Snooze, Skip)
    if (opts.notifyStorage) {
      chrome.storage.local.set({ activeBreak: null }).catch(() => {});
    }
  }

  /** Character themes that have a matching assets/<theme>_walk.webm file. */
  const VALID_CHARACTERS = ['cat1', 'cat2'];
  const DEFAULT_CHARACTER = 'cat1';

  function isContextAlive() {
    try {
      return !!(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  /**
   * Load the walking character animation into the overlay stage.
   * If isMidBreak is true, skips walk-in and locks directly onto the resting frame.
   * @param {HTMLElement} stage
   * @param {string} characterTheme
   * @param {HTMLElement} emojiFallback
   * @param {boolean} isMidBreak
   */
  function populateStage(stage, characterTheme, emojiFallback, isMidBreak) {
    const theme = VALID_CHARACTERS.includes(characterTheme) ? characterTheme : DEFAULT_CHARACTER;
    const src = chrome.runtime.getURL(`assets/${theme}_walk.webm`);

    const video = document.createElement('video');
    currentVideo = video;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.preload = 'auto';
    video.src = src;
    video.alt = '';

    if (isMidBreak) {
      // Jump directly to resting frame without walking in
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
      // Normal walk-in entrance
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
          video.currentTime = tail; // park on final resting frame
        }
      });

      video.addEventListener('ended', () => video.pause());
    }

    video.addEventListener('error', () => {
      video.remove();
      if (currentVideo === video) currentVideo = null;
    });

    stage.appendChild(video);
  }

  /**
   * Build and attach the transparent break layer inside an isolated Shadow DOM.
   * Lazy: Only runs when a break is actively occurring.
   */
  function createBreakOverlay(breakType, durationSeconds, characterTheme, options = {}) {
    dismissOverlay({ notifyStorage: false }); // Clean up any existing overlay

    const duration = Number(durationSeconds) || 20;
    const breakEndsAt = Number(options.breakEndsAt) || (Date.now() + duration * 1000);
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
      :host { all: initial; display: block; position: fixed; inset: 0; }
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
        color: #38bdf8;
        text-shadow: 0 4px 14px rgba(0, 0, 0, 0.85), 0 0 46px rgba(56, 189, 248, 0.45);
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
      .bb-btn:focus-visible { outline: 2px solid #7dd3fc; outline-offset: 2px; }

      .bb-btn--snooze {
        background: #0ea5e9;
        color: #04222f;
        border-color: rgba(255, 255, 255, 0.45);
      }
      .bb-btn--snooze:hover { background: #38bdf8; }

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
    stage.dataset.character = VALID_CHARACTERS.includes(characterTheme)
      ? characterTheme
      : DEFAULT_CHARACTER;

    const emoji = document.createElement('div');
    emoji.className = 'bb-character-emoji';
    emoji.textContent = copy.emoji;
    stage.appendChild(emoji);

    // Populate video
    populateStage(stage, characterTheme, emoji, isMidBreak);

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

    // Snooze / Skip controls
    const snoozeBtn = document.createElement('button');
    snoozeBtn.type = 'button';
    snoozeBtn.className = 'bb-btn bb-btn--snooze';
    snoozeBtn.textContent = 'Snooze (5m)';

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
          minutes: 5,
          durationSeconds: duration,
          characterTheme,
          title: options.title,
          instructions: options.instructions,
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

    // Attach to page
    document.body.appendChild(host);
    document.documentElement.classList.add(ACTIVE_CLASS);

    blocker.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
    blocker.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

    // --- Read-only countdown tick ------------------------------------------
    // Strictly read-only: does not write to storage during tick
    activeTimer = setInterval(() => {
      const now = Date.now();
      const remainingSec = Math.max(0, Math.ceil((breakEndsAt - now) / 1000));
      countdown.textContent = formatCountdown(remainingSec);

      if (remainingSec <= 0) {
        // Break completed: dismiss and notify storage once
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
        if (!document.getElementById(ROOT_ID)) {
          createBreakOverlay(newVal.breakType, newVal.durationSeconds, newVal.characterTheme, newVal);
        }
      } else {
        // Break ended, snoozed, or skipped by another tab
        dismissOverlay({ notifyStorage: false });
      }
    }
  });

  // Re-sync on visibility change (switching tabs mid-break)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      chrome.storage.local.get('activeBreak').then(({ activeBreak }) => {
        if (activeBreak && activeBreak.breakEndsAt > Date.now()) {
          if (!document.getElementById(ROOT_ID)) {
            createBreakOverlay(activeBreak.breakType, activeBreak.durationSeconds, activeBreak.characterTheme, activeBreak);
          }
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
          breakEndsAt,
        });
      });
      sendResponse({ ok: true });
    }
    return false;
  });

  window.__breakBuddy = { createBreakOverlay, dismissOverlay, formatCountdown };
})();
