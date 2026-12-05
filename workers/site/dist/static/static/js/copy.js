document.querySelectorAll("[data-copy]").forEach((button) => {
    const field = document.getElementById(button.dataset.copy);
    const label = button.querySelector("[data-copy-label]");
    const text = label.textContent;
    field.addEventListener("focus", () => field.select());
    button.addEventListener("click", () => {
        navigator.clipboard.writeText(field.value).then(() => {
            label.textContent = "Copied";
            setTimeout(() => { label.textContent = text; }, 2000);
        });
    });
});
