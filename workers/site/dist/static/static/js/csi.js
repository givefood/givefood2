document.addEventListener("DOMContentLoaded", (event) => {
    document.querySelectorAll("*[data-include]").forEach((element) => {
        const url = element.getAttribute("data-include");
        const updateInterval = parseInt(element.getAttribute("data-update"), 10);
        let lastLoaded = 0;

        const loadContent = () => {
            lastLoaded = Date.now();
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
