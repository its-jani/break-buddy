/* BreakBuddy landing: page-local behaviour.
   The scroll-craft engine is mounted untouched; everything bespoke lives here. */
(() => {
  'use strict';

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;

  /* ---------------------------------------------------------------- engine -- */
  if (window.ScrollCraft) ScrollCraft.mount(document.body);

  /* ------------------------------------------------------------- hero cat -- */
  const heroCat = document.getElementById('hero-cat');
  if (heroCat) {
    heroCat.loop = false;
    if (!reduceMotion) {
      const play = () => {
        const p = heroCat.play();
        if (p && p.catch) p.catch(() => {});
      };
      play();
    }
  }

  /* ------------------------------------------------------ hero pointer depth -- */
  const hero = document.querySelector('.hero');
  if (hero && finePointer && !reduceMotion) {
    let raf = 0, tx = 0, ty = 0, cx = 0, cy = 0;
    const loop = () => {
      cx += (tx - cx) * 0.12;
      cy += (ty - cy) * 0.12;
      hero.style.setProperty('--hx', cx.toFixed(3));
      hero.style.setProperty('--hy', cy.toFixed(3));
      raf = (Math.abs(tx - cx) > 0.001 || Math.abs(ty - cy) > 0.001) ? requestAnimationFrame(loop) : 0;
    };
    const aim = (e) => {
      const r = hero.getBoundingClientRect();
      tx = ((e.clientX - r.left) / r.width - 0.5) * 2;
      ty = ((e.clientY - r.top) / r.height - 0.5) * 2;
      if (!raf) raf = requestAnimationFrame(loop);
    };
    hero.addEventListener('pointermove', aim, { passive: true });
    hero.addEventListener('pointerleave', () => { tx = 0; ty = 0; if (!raf) raf = requestAnimationFrame(loop); });
  }

  /* ------------------------------------------------------------- act pill -- */
  const pill = document.querySelector('[data-act-pill]');
  const pillFill = document.querySelector('[data-act-fill]');
  const actEls = [...document.querySelectorAll('[data-sc-act]')];
  const actLinks = new Map([...document.querySelectorAll('[data-act-link]')].map((a) => [a.dataset.actLink, a]));

  function updatePill() {
    if (!pill) return;
    const vh = innerHeight;
    const y = scrollY || 0;
    const max = Math.max(document.documentElement.scrollHeight - vh, 1);

    pill.classList.toggle('is-visible', y > vh * 0.6);

    let active = actEls[0];
    actEls.forEach((a) => {
      const top = a.getBoundingClientRect().top + y;
      if (top <= y + vh * 0.55) active = a;
    });
    actEls.forEach((a) => {
      const link = actLinks.get(a.id);
      if (!link) return;
      if (a === active) link.setAttribute('aria-current', 'step');
      else link.removeAttribute('aria-current');
    });
    if (pillFill) pillFill.style.transform = 'scaleX(' + Math.min(1, Math.max(0, y / max)).toFixed(4) + ')';
  }

  /* --------------------------------------------------------- break booth -- */
  const compAct = document.querySelector('.act--companion');
  const cat = document.getElementById('booth-cat');
  const overlay = document.getElementById('booth-overlay');
  const barTime = document.getElementById('booth-time');
  const bigTime = document.getElementById('booth-count');
  const status = document.getElementById('booth-status');
  const startBtn = document.getElementById('booth-start');
  const snoozeBtn = document.getElementById('booth-snooze');
  const skipBtn = document.getElementById('booth-skip');
  const companionBtns = [...document.querySelectorAll('[data-companion]')];

  const CATS = { ginger: './assets/cat1_walk_enc.mp4', tuxedo: './assets/cat2_walk_enc.mp4' };
  const WALK_MS = 2800;
  const BREAK_MS = 20000;
  const SNOOZE_MS = 5 * 60 * 1000;

  let companion = 'ginger';
  let catSource = '';
  let breakEndsAt = 0;
  let nextBreakAt = 0;
  let breaking = false;
  let ticker = 0;
  let walkTimer = 0;

  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };

  function loadCat() {
    if (!cat || catSource === companion) return;
    catSource = companion;
    cat.src = CATS[companion];
    cat.load();
  }

  function walk() {
    if (!cat) return;
    clearTimeout(walkTimer);
    cat.classList.remove('is-walking');

    if (reduceMotion) {
      try { cat.pause(); } catch (e) {}
      return;
    }

    loadCat();

    const begin = () => {
      try { cat.currentTime = 0; } catch (e) {}
      const dur = isFinite(cat.duration) && cat.duration > 0 ? cat.duration : 10;
      cat.playbackRate = Math.min(4, Math.max(1, dur / (WALK_MS / 1000)));
      const p = cat.play();
      if (p && p.catch) p.catch(() => {});
      void cat.offsetWidth;
      cat.classList.add('is-walking');
    };
    if (cat.readyState >= 2) begin();
    else cat.addEventListener('loadeddata', begin, { once: true });

    walkTimer = setTimeout(() => { try { cat.pause(); } catch (e) {} }, WALK_MS + 120);
  }

  function paintClock() {
    const now = Date.now();
    if (breaking) {
      const left = Math.max(0, breakEndsAt - now);
      if (barTime) barTime.textContent = fmt(left);
      if (bigTime) bigTime.textContent = fmt(left);
      if (left <= 0) finishBreak('Done. Look far.');
    } else if (nextBreakAt) {
      const left = Math.max(0, nextBreakAt - now);
      if (barTime) barTime.textContent = fmt(left);
      if (status) status.textContent = 'Snoozed, next break in ' + fmt(left);
      if (left <= 0) { nextBreakAt = 0; startBreak(); }
    }
  }

  function openOverlay() {
    if (!overlay) return;
    overlay.classList.add('is-open');
    overlay.inert = false;
    overlay.removeAttribute('inert');
    overlay.setAttribute('aria-hidden', 'false');
  }

  function closeOverlay() {
    if (!overlay) return;
    const hadFocus = overlay.contains(document.activeElement);
    overlay.classList.remove('is-open');
    overlay.inert = true;
    overlay.setAttribute('inert', '');
    overlay.setAttribute('aria-hidden', 'true');
    if (hadFocus && startBtn) startBtn.focus();
  }

  function startBreak() {
    breaking = true;
    nextBreakAt = 0;
    breakEndsAt = Date.now() + BREAK_MS;
    openOverlay();
    if (status) status.textContent = 'Break running, wall-clock synced';
    walk();
    if (!ticker) ticker = setInterval(paintClock, 200);
    paintClock();
  }

  function finishBreak(message) {
    breaking = false;
    breakEndsAt = 0;
    closeOverlay();
    if (status) status.textContent = message || 'Ready when you are';
    if (barTime) barTime.textContent = '00:20';
    if (bigTime) bigTime.textContent = '00:20';
    if (!nextBreakAt && ticker) { clearInterval(ticker); ticker = 0; }
  }

  function snooze() {
    breaking = false;
    breakEndsAt = 0;
    nextBreakAt = Date.now() + SNOOZE_MS;
    closeOverlay();
    if (barTime) barTime.textContent = '05:00';
    if (status) status.textContent = 'Snoozed, next break in 05:00';
    if (!ticker) ticker = setInterval(paintClock, 250);
    paintClock();
  }

  if (startBtn) startBtn.addEventListener('click', startBreak);
  if (snoozeBtn) snoozeBtn.addEventListener('click', snooze);
  if (skipBtn) skipBtn.addEventListener('click', () => finishBreak('Skipped. Back to your page.'));

  companionBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.companion;
      if (!next || next === companion) return;
      companion = next;
      companionBtns.forEach((b) => {
        const on = b === btn;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-pressed', String(on));
      });
      walk();
    });
  });

  /* ---------------------------------------- cat entrance driven by --sc-p -- */
  let entrancePlayed = false;
  function maybeWalk() {
    if (!compAct || entrancePlayed) return;
    const p = parseFloat(compAct.style.getPropertyValue('--sc-p')) || 0;
    if (p > 0.14) { entrancePlayed = true; walk(); }
  }

  /* ---------------------------------------------------------- store slots -- */
  document.querySelectorAll('[data-store-url]').forEach((slot) => {
    const url = (slot.getAttribute('data-store-url') || '').trim();
    if (!url) return;
    const a = document.createElement('a');
    a.className = slot.className;
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.innerHTML = slot.innerHTML;
    a.removeAttribute('aria-disabled');
    slot.replaceWith(a);
  });

  /* ----------------------------------------------------------- one rAF tick -- */
  let ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      updatePill();
      maybeWalk();
    });
  }
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('resize', onScroll);
  updatePill();
})();
