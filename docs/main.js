// main.js – signature move for BreakBuddy landing page
(() => {
  const video = document.querySelector('.hero video.cat');
  const toggleBtn = document.getElementById('toggleCat');
  const startBtn = document.getElementById('startBreak');
  const snoozeBtn = document.getElementById('snooze');
  const skipBtn = document.getElementById('skip');
  const timerEl = document.querySelector('.timer');
  const catSources = [
    video.getAttribute('data-sc-src'),
    video.getAttribute('data-sc-src-2')
  ];
  let current = 0;
  const switchCat = () => {
    current = (current + 1) % catSources.length;
    video.src = catSources[current];
    video.load();
    video.play();
  };
  toggleBtn.addEventListener('click', switchCat);

  // Simple break simulator – shows timer countdown for 20 seconds then hides overlay
  const startBreak = () => {
    let remaining = 20;
    timerEl.textContent = `00:${remaining.toString().padStart(2, '0')}`;
    const interval = setInterval(() => {
      remaining--;
      timerEl.textContent = `00:${remaining.toString().padStart(2, '0')}`;
      if (remaining <= 0) {
        clearInterval(interval);
        // reset UI
        timerEl.textContent = '00:20';
        // optional: hide overlay (not implemented to keep page simple)
      }
    }, 1000);
  };
  startBtn.addEventListener('click', startBreak);

  // Snooze – simply restart the 20‑second timer after 5 min (demo: 5 s)
  snoozeBtn.addEventListener('click', () => {
    setTimeout(startBreak, 5000); // 5 s instead of 5 min for demo
  });

  // Skip – hide timer overlay instantly (demo: just reset timer)
  skipBtn.addEventListener('click', () => {
    timerEl.textContent = '00:20';
  });
})();
