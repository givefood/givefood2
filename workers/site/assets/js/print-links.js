// Printed pages show each link's full address after its text, since a
// link can't be clicked on paper. css/print.css prints a[data-print-url]
// with ::after { content: attr(data-print-url) }; this fills that attribute
// in just before the browser prints.
//
// Not done for in-page anchors, mailto:, tel: or javascript: links. A link
// whose text already is its address (give or take https:// and www.) gets
// an empty data-print-url, so the address isn't printed twice. The
// ?ref=givefood.org.uk we add to food bank website links is taken off:
// it's noise on paper.
window.addEventListener('beforeprint', () => {
  const bare = (value) => value.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
  document.querySelectorAll('a[href]').forEach((link) => {
    const href = link.getAttribute('href');
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) return;
    let url;
    try {
      // link.href, not the attribute: the browser has already resolved it
      // against the page, so relative links print as full addresses.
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
