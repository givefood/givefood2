// Tabs: Bulma's .tabs strip switching between panels on the same page.
//
// Markup (wfbn/index.njk, the subscribe box, dash/beautybanks.njk and
// several admin pages):
//
//   <div class="tabs"><ul>
//     <li class="is-active"><a data-tab="email" role="tab" aria-controls="email-panel">...</a></li>
//   </ul></div>
//   <div class="sections">
//     <div class="email tabcontent" role="tabpanel" id="email-panel">...</div>
//   </div>
//
// A tab's data-tab names its panel's class. The open tab is also put in the
// URL's #fragment, so it can be linked to and survives a reload, and the
// browser's back button steps through tabs.
//
// Hidden panels normally get Bulma's is-hidden (display:none). A panel
// marked data-findable gets hidden="until-found" instead, so the browser's
// find-in-page can search it: when a match is found inside, the browser
// fires beforematch on the panel and we switch to its tab.
//
// Every page loads this file, so it only sets itself up on a page that has
// tabs. Without that, any #anchor on any page would be read as a tab name.

// Shows the tab named `section`. Returns false if there's no such tab.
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

    // Hide every panel, then show every element with the tab's class (a
    // tab can have more than one).
    document.querySelectorAll(".sections .tabcontent").forEach(hidepanel)
    document.querySelectorAll(selector).forEach(item => {
        item.classList.remove("is-hidden")
        item.removeAttribute("hidden")
        // Lets a panel do work only once it's visible, such as drawing a
        // map or chart that needs its real size.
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

// Opens the tab named in the URL when the page loads.
function opendeeplinkedtab() {
    if (window.location.hash) {
        window.dispatchEvent(new HashChangeEvent("hashchange"))
    }
}

if (document.querySelector(".tabs a[data-tab]")) {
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

    // Clicking a tab sets the #fragment, which lands here; so do the back
    // and forward buttons and links to #tab on the same page.
    addEventListener("hashchange", (event) => {
        changetab(window.location.hash.replace("#", ""))
    })

    if (document.readyState === "complete") {
        opendeeplinkedtab()
    } else {
        addEventListener("DOMContentLoaded", opendeeplinkedtab)
    }
}
