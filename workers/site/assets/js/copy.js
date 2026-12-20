// Copy buttons: a button with data-copy="<id>" copies the value of the
// field with that id to the clipboard (the MCP server address on /api/).
//
//   <input id="mcp_url" value="https://www.givefood.org.uk/mcp" readonly>
//   <button data-copy="mcp_url"><span data-copy-label>Copy</span></button>
//
// The label says "Copied" for two seconds after a copy. Focusing the field
// selects all of it, for people who'd rather copy it themselves.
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
