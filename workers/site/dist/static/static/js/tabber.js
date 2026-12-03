function changetab(section) {
    // An empty hash (going Back to the page's bare URL fires hashchange with
    // location.hash "") or one that isn't a valid class name ("#1", "#a b")
    // would make querySelector throw, so escape it and bail out early.
    if (!section) {
        return false
    }
    const selector = "." + CSS.escape(section)
    const panel = document.querySelector(selector)
    if (!panel) {
        // A hash that isn't one of this page's tabs
        return false
    }
    document.querySelectorAll(".tabs li").forEach(item => {
        item.classList.remove("is-active")
    })
    panel.parentNode.classList.add("is-active")

    // Update aria-selected for all tabs
    document.querySelectorAll(".tabs a[role='tab']").forEach(tab => {
        tab.setAttribute("aria-selected", "false")
    })
    
    document.querySelectorAll(".sections .tabcontent").forEach(hidepanel)
    document.querySelectorAll(selector).forEach(item => {
        item.classList.remove("is-hidden")
        item.removeAttribute("hidden")
        // Panels loaded on demand listen for this with hx-trigger="showtab once"
        item.dispatchEvent(new CustomEvent("showtab"))
    })

    const activeTab = document.querySelector("a[data-tab='" + CSS.escape(section) + "']")
    if (activeTab) {
        activeTab.parentNode.classList.add("is-active")
        activeTab.setAttribute("aria-selected", "true")
    }
    
    window.location.hash = section
    return true
}

// Panels marked data-findable are hidden with hidden="until-found" rather than
// display:none, so the browser's find-in-page can still search them. When it
// finds a match in one, beforematch fires and we switch to that tab. Only for
// panels with no padding, border or background of their own: until-found
// hides the contents but leaves the panel's own box drawn.
function hidepanel(item) {
    if ("findable" in item.dataset) {
        item.setAttribute("hidden", "until-found")
    } else {
        item.classList.add("is-hidden")
    }
}

document.querySelectorAll(".tabcontent[data-findable]").forEach(panel => {
    panel.addEventListener("beforematch", () => {
        const tab = document.querySelector("a[aria-controls='" + CSS.escape(panel.id) + "']")
        if (tab) {
            changetab(tab.dataset.tab)
        }
    })
})

document.querySelectorAll(".tabs a").forEach(item => {
    item.addEventListener("click", event => {
        changetab(item.dataset.tab)
    })
})

addEventListener("hashchange", (event) => {
    changetab(window.location.hash.replace("#", ""))
})

function opendeeplinkedtab() {
    if (window.location.hash) {
        window.dispatchEvent(new HashChangeEvent("hashchange"))
    }
}

// Wait for DOMContentLoaded so that htmx has wired up its triggers before a
// deep linked tab asks it to load one of the panels. This script is deferred,
// which runs at readyState "interactive", so only "complete" means we have
// already missed the event.
if (document.readyState === "complete") {
    opendeeplinkedtab()
} else {
    addEventListener("DOMContentLoaded", opendeeplinkedtab)
}