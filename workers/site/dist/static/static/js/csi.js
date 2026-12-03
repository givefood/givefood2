document.addEventListener("DOMContentLoaded", (event) => {
    document.querySelectorAll("*[data-include]").forEach((element) => {
        const url = element.getAttribute("data-include");
        const updateInterval = parseInt(element.getAttribute("data-update"), 10);
        let lastLoaded = 0;

        // Low priority: these are small footer fragments, so they shouldn't
        // compete with anything the page needs to render.
        const loadContent = () => {
            lastLoaded = Date.now();
            fetch(url, {cache: 'default', priority: 'low', credentials: 'same-origin'}).then((response) => {
                response.text().then((text) => {
                    element.innerHTML = text;
                });
            });
        };

        // Load content initially
        loadContent();

        // Refresh every data-update seconds, but only while the tab is
        // visible. A tab left open in the background doesn't poll; when it
        // comes back into view it catches up straight away if it's due.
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
