// The sticky "Get the app" bar at the bottom of the page on phones
// (includes/appbar.njk, styled in css/app-bar.css).
//
// The bar is in the HTML but starts hidden. It's shown on:
// - Android browsers, but not WebViews ("; wv)"), which are most likely
//   inside an app, ours included;
// - iPhone browsers other than Safari. Safari already shows Apple's Smart
//   App Banner from the apple-itunes-app meta tag in page.njk.
// It isn't shown when the site runs as an installed web app, or once the
// visitor has closed it (remembered for good in localStorage).
//
// On the first page of a visit it waits until the visitor scrolls 200px,
// so it doesn't cover the page before they've read anything; from the
// second page on (counted in sessionStorage) it shows straight away.
//
// appBar.test.ts runs this file against a fake DOM, so keep it free of
// imports and exports.
(() => {
  const bar = document.getElementById('app-bar');
  if (!bar) return;
  const closedKey = 'gf-app-bar-closed';
  // Storage can throw (Safari private browsing, blocked cookies). If we
  // can't remember a close, don't show a bar that can't stay closed.
  try {
    if (localStorage.getItem(closedKey)) return;
  } catch (e) {
    return;
  }
  const ua = navigator.userAgent;
  const android = /Android/.test(ua) && !/; wv\)/.test(ua);
  const iphoneNotSafari = /iPhone|iPod/.test(ua) && /CriOS|FxiOS|EdgiOS|OPT\/|DuckDuckGo/.test(ua);
  if (!android && !iphoneNotSafari) return;
  if (window.matchMedia('(display-mode: standalone)').matches) return;
  // Only the store badge for this phone's platform.
  const badge = bar.querySelector(`[data-platform="${android ? 'android' : 'ios'}"]`);
  if (badge) badge.hidden = false;

  // has-app-bar adds bottom padding to the body so the bar never covers the
  // end of the page.
  const show = () => {
    bar.hidden = false;
    document.body.classList.add('has-app-bar');
  };
  let views = 1;
  try {
    views = Number(sessionStorage.getItem('gf-app-bar-views') || 0) + 1;
    sessionStorage.setItem('gf-app-bar-views', String(views));
  } catch (e) {}
  if (views > 1) {
    show();
  } else {
    const onScroll = () => {
      if (window.scrollY < 200) return;
      window.removeEventListener('scroll', onScroll);
      show();
    };
    window.addEventListener('scroll', onScroll, { passive: true });
  }

  bar.querySelector('.app-bar-close').addEventListener('click', () => {
    bar.hidden = true;
    document.body.classList.remove('has-app-bar');
    try {
      localStorage.setItem(closedKey, '1');
    } catch (e) {}
  });
})();
