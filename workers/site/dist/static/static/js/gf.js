window.addEventListener('DOMContentLoaded', () => {
  if (window.location.hash.includes(':~:text=')) {
    
    const url = new URL(window.location.href);
    
    const textFragmentIndex = url.hash.indexOf(':~:text=');
    
    url.hash = url.hash.substring(0, textFragmentIndex);

    history.replaceState(null, '', url.toString());
  }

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
const GF_ADS_CONVERSIONS = {
  download: { send_to: 'AW-448372895/Wws-CJ7NhcUdEJ_B5tUB', value: 5 },
  signup: { send_to: 'AW-448372895/H7vnCJvNhcUdEJ_B5tUB', value: 3 },
  contact: { send_to: 'AW-448372895/9YNGCJjNhcUdEJ_B5tUB', value: 1 },
};

function gfConversion(kind) {
  const conversion = GF_ADS_CONVERSIONS[kind];
  if (!conversion || typeof window.gtag !== 'function') return;
  window.gtag('event', 'conversion', {
    send_to: conversion.send_to,
    value: conversion.value,
    currency: 'USD',
    transport_type: 'beacon',
  });
}
window.gfConversion = gfConversion;

function gfConversionForLink(link) {
  const href = link.getAttribute('href') || '';
  if (/^https:\/\/apps\.apple\.com\/[^?#]*\/id6755759247(?:$|[/?#])/.test(href)) return 'download';
  if (/^https:\/\/play\.google\.com\/store\/apps\/details\?(.*&)?id=uk\.org\.givefood\.android(?:$|[&#])/.test(href)) return 'download';
  if (/^https:\/\/wa\.me\/442039206758\b/.test(href)) return 'signup';
  if (/^tel:/i.test(href)) return 'contact';
  if (/^mailto:/i.test(href)) return /@givefood\.org\.uk\b/i.test(href) ? null : 'contact';
  if (link.classList.contains('website')) return 'contact';
  return null;
}

document.addEventListener('click', (event) => {
  const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
  if (!link) return;
  const kind = gfConversionForLink(link);
  if (kind) gfConversion(kind);
}, true);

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

window.addEventListener('beforeprint', () => {
  const bare = (value) => value.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
  document.querySelectorAll('a[href]').forEach((link) => {
    const href = link.getAttribute('href');
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) return;
    let url;
    try {
      url = new URL(link.href);
    } catch {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    if (url.searchParams.get('ref') === 'givefood.org.uk') url.searchParams.delete('ref');
    const full = url.toString();
    link.dataset.printUrl = bare(link.textContent.trim()) === bare(full) ? '' : full;
  });
});
