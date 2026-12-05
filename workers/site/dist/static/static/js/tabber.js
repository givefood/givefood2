function changetab(section) {
    if (!section) {
        return false
    }
    const selector = "." + CSS.escape(section)
    const panel = document.querySelector(selector)
    if (!panel) {
        return false
    }
    document.querySelectorAll(".tabs li").forEach(item => {
        item.classList.remove("is-active")
    })
    panel.parentNode.classList.add("is-active")

    document.querySelectorAll(".tabs a[role='tab']").forEach(tab => {
        tab.setAttribute("aria-selected", "false")
    })
    
    document.querySelectorAll(".sections .tabcontent").forEach(hidepanel)
    document.querySelectorAll(selector).forEach(item => {
        item.classList.remove("is-hidden")
        item.removeAttribute("hidden")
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

if (document.readyState === "complete") {
    opendeeplinkedtab()
} else {
    addEventListener("DOMContentLoaded", opendeeplinkedtab)
}
