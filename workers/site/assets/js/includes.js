// Client-side includes: fills an element from a URL after the page loads.
//
//   <span data-include="/frag/need-hits/" data-update="130"></span>
//
// fetches the URL and puts the response (an HTML fragment) inside the
// element. Used for the small live figures in the footer and on a few
// pages, so the page itself can be cached for a long time while these stay
// fresh. With data-update="N" it fetches again every N seconds, but only
// while the tab is visible: a hidden tab doesn't poll, and catches up as
// soon as it's shown again if it's missed an update.
document.addEventListener("DOMContentLoaded", (event) => {
    document.querySelectorAll("*[data-include]").forEach((element) => {
        const url = element.getAttribute("data-include");
        const updateInterval = parseInt(element.getAttribute("data-update"), 10);
        let lastLoaded = 0;

        const loadContent = () => {
            lastLoaded = Date.now();
            // priority low: these never matter more than the page's own
            // images and scripts. cache default lets the browser use its
            // HTTP cache per the fragment's own Cache-Control.
            fetch(url, {cache: 'default', priority: 'low', credentials: 'same-origin'}).then((response) => {
                response.text().then((text) => {
                    element.innerHTML = text;
                });
            });
        };

        loadContent();

        if (updateInterval > 0) {
            const intervalMs = updateInterval * 1000;
            setInterval(() => {
                if (!document.hidden) {
                    loadContent();
                }
            }, intervalMs);
            document.addEventListener("visibilitychange", () => {
                if (!document.hidden && Date.now() - lastLoaded >= intervalMs) {
                    loadContent();
                }
            });
        }
    });
});
