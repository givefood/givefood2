// Tidies the URL's #fragment once the page has loaded.
//
// 1. Text fragments. Google and Chrome link to a passage with
//    #:~:text=..., which highlights it. The browser has already scrolled to
//    and highlighted the text by DOMContentLoaded, so the fragment is
//    dropped from the address bar: otherwise it follows the visitor into
//    the links below and into anything they copy and share.
//
// 2. Language switcher. When the page was opened at an #anchor (a tab on
//    the food bank page, say), each link in #langswitcher gets the same
//    anchor, so switching language keeps the visitor where they were.
window.addEventListener('DOMContentLoaded', () => {
  if (window.location.hash.includes(':~:text=')) {
    const url = new URL(window.location.href);
    const textFragmentIndex = url.hash.indexOf(':~:text=');
    // Keep any ordinary anchor in front of the text directive
    // (#section:~:text=... becomes #section).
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
