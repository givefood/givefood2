// Google Ads conversions for the Ad Grants account.
//
// page.njk loads gtag.js and defines window.gtag. A click on an app store
// badge, the WhatsApp link, a phone number, an email address or a food
// bank's website, or a subscribe form being sent, is reported to Google Ads
// as a conversion, so the account can bid for the visits that lead to them.
// Values are notional weights for Maximise conversions, in USD because
// that's the Ad Grants account's currency.

const GF_ADS_CONVERSIONS = {
  download: { send_to: 'AW-448372895/Wws-CJ7NhcUdEJ_B5tUB', value: 5 },
  signup: { send_to: 'AW-448372895/H7vnCJvNhcUdEJ_B5tUB', value: 3 },
  contact: { send_to: 'AW-448372895/9YNGCJjNhcUdEJ_B5tUB', value: 1 },
};

// Sends one conversion. Does nothing if gtag.js hasn't loaded (blocked by an
// ad blocker, say) or the kind is unknown.
function gfConversion(kind) {
  const conversion = GF_ADS_CONVERSIONS[kind];
  if (!conversion || typeof window.gtag !== 'function') return;
  window.gtag('event', 'conversion', {
    send_to: conversion.send_to,
    value: conversion.value,
    currency: 'USD',
    // beacon, so the hit survives the page unloading as the link is followed.
    transport_type: 'beacon',
  });
}
// Global so a page's own inline script can report a conversion too.
window.gfConversion = gfConversion;

// Which kind of conversion a link is, or null if it isn't one.
function gfConversionForLink(link) {
  const href = link.getAttribute('href') || '';
  if (/^https:\/\/apps\.apple\.com\/[^?#]*\/id6755759247(?:$|[/?#])/.test(href)) return 'download';
  if (/^https:\/\/play\.google\.com\/store\/apps\/details\?(.*&)?id=uk\.org\.givefood\.android(?:$|[&#])/.test(href)) return 'download';
  // WhatsApp updates: the link opens a chat with "subscribe <food bank>".
  if (/^https:\/\/wa\.me\/442039206758\b/.test(href)) return 'signup';
  if (/^tel:/i.test(href)) return 'contact';
  // Emailing a food bank counts; emailing Give Food itself doesn't.
  if (/^mailto:/i.test(href)) return /@givefood\.org\.uk\b/i.test(href) ? null : 'contact';
  // Food bank website links carry class="website" (wfbn/foodbank/index.njk).
  if (link.classList.contains('website')) return 'contact';
  return null;
}

// One listener on the document instead of one per link. Capture phase, so
// it runs before anything that might stop the click bubbling.
document.addEventListener('click', (event) => {
  const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
  if (!link) return;
  const kind = gfConversionForLink(link);
  if (kind) gfConversion(kind);
}, true);

// Email and web push subscribe forms post action=subscribe.
document.addEventListener('submit', (event) => {
  const form = event.target;
  if (form && form.querySelector && form.querySelector('input[name="action"][value="subscribe"]')) {
    gfConversion('signup');
  }
}, true);
