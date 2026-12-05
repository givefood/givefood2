window.addEventListener('DOMContentLoaded', () => {
  // Check if the hash (the part after #) contains the text fragment
  if (window.location.hash.includes(':~:text=')) {
    
    // Create a URL object to easily manipulate the URL
    const url = new URL(window.location.href);
    
    // Find the starting position of the text fragment
    const textFragmentIndex = url.hash.indexOf(':~:text=');
    
    // Set the hash to only be the part *before* the text fragment.
    // If the fragment was the only thing, url.hash becomes an empty string.
    url.hash = url.hash.substring(0, textFragmentIndex);

    // Use history.replaceState to update the URL in the browser bar
    // without reloading the page or adding a new history entry.
    history.replaceState(null, '', url.toString());
  }

  // Add the anchor from the current URL to the language switcher links
  const anchor = window.location.hash;
  if (anchor) {
    const langSwitcherLinks = document.querySelectorAll('#langswitcher a');
    langSwitcherLinks.forEach(link => {
      const linkUrl = new URL(link.href, window.location.origin);
      linkUrl.hash = anchor;
      link.href = linkUrl.toString();
    });
  }
});
// Google Ads conversions, for the Ad Grants account (customer 504-183-3435).
// The Google tag itself loads on every page from page.njk; this only tells
// it when someone does one of the three things the account bids for. Each
// send_to is a conversion action's label, from Goals > Conversions > the
// action > Tag setup. Ad Grants requires at least one real conversion a
// month and conversion-based bidding, so if these break the account falls
// out of compliance: a page view doesn't count.
//
// Values are relative weights for Maximise conversion value bidding, in the
// account's currency. App installs are weighted highest on purpose.
const GF_ADS_CONVERSIONS = {
  download: { send_to: 'AW-448372895/Wws-CJ7NhcUdEJ_B5tUB', value: 5 }, // App download
  signup: { send_to: 'AW-448372895/H7vnCJvNhcUdEJ_B5tUB', value: 3 },   // Alert sign-up
  contact: { send_to: 'AW-448372895/9YNGCJjNhcUdEJ_B5tUB', value: 1 },  // Contact food bank
};

function gfConversion(kind) {
  const conversion = GF_ADS_CONVERSIONS[kind];
  if (!conversion || typeof window.gtag !== 'function') return;
  window.gtag('event', 'conversion', {
    send_to: conversion.send_to,
    value: conversion.value,
    currency: 'USD',
    // Most of these links leave the page, so send it in a way that
    // survives the navigation.
    transport_type: 'beacon',
  });
}
window.gfConversion = gfConversion;

// Which conversion, if any, following this link counts as.
function gfConversionForLink(link) {
  const href = link.getAttribute('href') || '';
  if (/^https:\/\/apps\.apple\.com\/[^?#]*\/id6755759247(?:$|[/?#])/.test(href)) return 'download';
  if (/^https:\/\/play\.google\.com\/store\/apps\/details\?(.*&)?id=uk\.org\.givefood\.android(?:$|[&#])/.test(href)) return 'download';
  if (/^https:\/\/wa\.me\/442039206758\b/.test(href)) return 'signup';
  if (/^tel:/i.test(href)) return 'contact';
  // Our own address isn't a food bank.
  if (/^mailto:/i.test(href)) return /@givefood\.org\.uk\b/i.test(href) ? null : 'contact';
  // A food bank's own website, on its pages.
  if (link.classList.contains('website')) return 'contact';
  return null;
}

document.addEventListener('click', (event) => {
  const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
  if (!link) return;
  const kind = gfConversionForLink(link);
  if (kind) gfConversion(kind);
}, true);

// The email form for a food bank's shopping list updates
// (wfbn/foodbank/includes/subscribe.njk). Web push counts in webpush.js,
// once the browser has actually subscribed.
document.addEventListener('submit', (event) => {
  const form = event.target;
  if (form && form.querySelector && form.querySelector('input[name="action"][value="subscribe"]')) {
    gfConversion('signup');
  }
}, true);

(() => {
  const bar = document.getElementById('app-bar');
  if (!bar) return;
  const closedKey = 'gf-app-bar-closed';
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
  const badge = bar.querySelector(`[data-platform="${android ? 'android' : 'ios'}"]`);
  if (badge) badge.hidden = false;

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
