(() => {
  const key = 'oclex_cookie_choice_v1';
  const lifetime = 180 * 24 * 60 * 60 * 1000;

  const banner = document.createElement('section');
  banner.className = 'cookie-banner';
  banner.setAttribute('aria-labelledby', 'cookie-banner-title');
  banner.tabIndex = -1;
  banner.hidden = true;
  banner.innerHTML = `
    <div class="cookie-banner-copy">
      <h2 id="cookie-banner-title">Cookie choices</h2>
      <p>We use essential cookies and browser storage for sign-in and booking. You can choose whether to allow optional analytics and advertising measurement.</p>
      <details class="cookie-banner-details">
        <summary>Learn more</summary>
        <p>Browser storage remembers your cookie choice and helps you resume a booking. Sign-in uses a session cookie. Google Maps helps you enter addresses and Stripe handles checkout.</p>
        <p>Optional analytics would measure how people use the site. Advertising measurement would help us understand which ads lead to bookings. You can change your choice anytime in Cookie settings.</p>
      </details>
    </div>
    <div class="cookie-banner-actions">
      <button type="button" data-cookie-choice="declined">Decline</button>
      <button type="button" data-cookie-choice="accepted">Accept</button>
    </div>`;

  const settings = document.createElement('button');
  settings.type = 'button';
  settings.className = 'cookie-settings-link';
  settings.textContent = 'Cookie settings';
  settings.setAttribute('aria-controls', 'oclex-cookie-banner');
  banner.id = 'oclex-cookie-banner';
  document.querySelector('[data-cookie-settings]').append(settings);
  document.body.append(banner);

  let returnFocus;
  function showBanner() {
    banner.hidden = false;
    settings.setAttribute('aria-expanded', 'true');
  }

  settings.addEventListener('click', () => {
    returnFocus = settings;
    showBanner();
    banner.focus();
  });

  banner.addEventListener('click', event => {
    const choice = event.target.dataset.cookieChoice;
    if (!choice) return;
    try {
      localStorage.setItem(key, JSON.stringify({ choice, expires: Date.now() + lifetime }));
    } catch {
      // The banner can still be dismissed when browser storage is unavailable.
    }
    banner.hidden = true;
    settings.setAttribute('aria-expanded', 'false');
    const focusTarget = returnFocus || settings;
    focusTarget.focus({ preventScroll: true });
    returnFocus = undefined;
  });

  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(key));
  } catch {
    // An invalid or unavailable preference is treated as a first visit.
  }
  if (saved?.expires > Date.now() && ['accepted', 'declined'].includes(saved.choice)) {
    settings.setAttribute('aria-expanded', 'false');
  } else {
    showBanner();
  }
})();
