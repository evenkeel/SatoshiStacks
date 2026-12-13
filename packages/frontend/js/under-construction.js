/* The "under construction" screen: leave as soon as the site is open again. */
(function () {
  'use strict';
  let checking = false;
  async function check() {
    if (checking || document.hidden) return;
    checking = true;
    try {
      const response = await fetch('/api/site-status', { cache: 'no-store' });
      if (response.ok && (await response.json()).open === true) window.location.replace('/');
    } catch (_) { /* offline or mid-restart: try again later */ }
    checking = false;
  }
  setInterval(check, 45000);
  document.addEventListener('visibilitychange', check);
})();
