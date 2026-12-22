/* The "under construction" screen: leave as soon as the site is open again. */
(function () {
  'use strict';
  let checking = false;
  async function check() {
    if (checking || document.hidden) return;
    checking = true;
    try {
      const response = await fetch('/api/site-status', { cache: 'no-store' });
      // The front door stays here while only the table addresses are open.
      const status = response.ok ? await response.json() : {};
      const frontDoor = window.location.pathname === '/' || window.location.pathname === '/index.html';
      if (status.open === true && (!frontDoor || status.frontDoorOpen === true)) window.location.replace(window.location.pathname);
    } catch (_) { /* offline or mid-restart: try again later */ }
    checking = false;
  }
  setInterval(check, 45000);
  document.addEventListener('visibilitychange', check);
})();
