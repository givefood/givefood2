// The interactive API documentation at /api/2/docs/ (api2/docs.njk).
//
// The page has one pane (.api_method) per endpoint, all in the HTML, and
// shows one at a time, chosen from the side nav (a <select> on phones). The
// open endpoint is in the URL: #foodbank/search opens pane "foodbank-search";
// no fragment means the default, "foodbank".
//
// Each pane has a "try it" form. Its inputs build the request URL as you
// type, and code samples for that URL in curl, JavaScript, Python, PHP and
// R. Opening a pane runs its request once, unless it's marked data-large
// (a response of megabytes, such as every food bank), and shows the
// response, cut short if it's long, highlighted by highlight.js
// (static/js/highlight.pack.js, which only this page loads). The field
// table below can be filtered and its nested fields folded.
//
// Every page loads this file, so it only sets itself up on the docs page.

// The pane shown when the URL has no #fragment.
const default_method = "foodbank"
// Responses longer than this many characters are cut short in the preview:
// highlighting megabytes of JSON would freeze the page. A cut JSON array
// keeps its first preview_items entries.
const preview_limit = 100000
const preview_items = 3
// Code samples and the copyable URL always use the live site, even when
// the docs are viewed on a preview or local copy.
const api_domain = "https://www.givefood.org.uk"
const status_names = { 200: "OK", 400: "Bad Request", 404: "Not Found", 500: "Server Error" }

// "#foodbank/search" -> "foodbank-search", the pane's id.
function method_id(hash) {
    return hash.replace("#", "").replace("/", "-")
}

function pane_for(id) {
    const pane = document.getElementById(id)
    return pane && pane.classList.contains("api_method") ? pane : null
}

function initApiDocs() {
    if (!document.getElementById("api_methods")) return

    document.querySelectorAll("#api_methods a").forEach((link) => {
        link.addEventListener("click", (event) => {
            event.preventDefault()
            show_method(method_id(link.getAttribute("href")), true)
        })
    })

    const nav_select = document.getElementById("api_nav_select")
    nav_select.addEventListener("change", () => show_method(method_id(nav_select.value), true))

    document.querySelectorAll(".api_method").forEach((pane) => setup_pane(pane))

    window.addEventListener("popstate", () => show_method(current_hash_method(), false))

    show_method(current_hash_method(), false)
}

function current_hash_method() {
    const id = method_id(window.location.hash)
    return pane_for(id) ? id : default_method
}

// Wires up one endpoint's pane: the try-it form, the code sample tabs,
// the copy buttons and the field table.
function setup_pane(pane) {
    pane.dataset.lang = "curl"

    pane.querySelector(".api_try_form").addEventListener("submit", (event) => {
        event.preventDefault()
        run(pane)
    })
    pane.querySelectorAll(".api_method_argument, .api_format").forEach((input) => {
        input.addEventListener("input", () => update_url(pane))
        input.addEventListener("change", () => update_url(pane))
    })
    pane.querySelector(".api_url_copy").addEventListener("click", (event) => {
        copy_text(pane.querySelector(".method_url").value, event.currentTarget, null)
    })
    pane.querySelectorAll(".api_code_tabs [role=tab]").forEach((tab) => {
        tab.addEventListener("click", () => {
            pane.dataset.lang = tab.dataset.lang
            pane.querySelectorAll(".api_code_tabs [role=tab]").forEach((other) => {
                other.setAttribute("aria-selected", other === tab ? "true" : "false")
            })
            update_code(pane)
        })
    })
    const copy_code = pane.querySelector(".api_code_copy")
    copy_code.addEventListener("click", () => {
        copy_text(pane.querySelector(".api_code_sample code").textContent, copy_code, "Copied")
    })

    setup_fields(pane)
    update_url(pane)
}

// Shows one endpoint's pane. push: also add it to the browser history (a
// click), as opposed to following the history (back/forward, page load).
function show_method(id, push) {
    const pane = pane_for(id)
    if (!pane) {
        return
    }
    document.querySelectorAll(".api_method.active").forEach((other) => other.classList.remove("active"))
    pane.classList.add("active")

    const hash = "#" + id.replace("-", "/")
    document.querySelectorAll("#api_methods a").forEach((link) => {
        if (link.getAttribute("href") == hash) {
            link.setAttribute("aria-current", "page")
        } else {
            link.removeAttribute("aria-current")
        }
    })
    document.getElementById("api_nav_select").value = hash.replace("#", "")

    if (push) {
        const target = id == default_method ? window.location.pathname : hash
        history.pushState({}, "", target)
        pane.querySelector("h2").scrollIntoView({ block: "nearest" })
    }

    if (!pane.dataset.ran && !pane.hasAttribute("data-large")) {
        run(pane)
    }
}

// The request path and query from the form: path parameters replace
// {name} in data-method-url, the rest become the query string. Commas and
// spaces are kept readable. format= is left out when it's the default
// (the first option).
function build_url(pane) {
    let path = pane.dataset.methodUrl
    const query = []
    pane.querySelectorAll(".api_method_argument").forEach((input) => {
        const value = input.value.trim()
        if (input.dataset.in == "path") {
            path = path.replace("{" + input.name + "}", encodeURIComponent(value))
        } else if (value) {
            query.push(input.name + "=" + encodeURIComponent(value).replace(/%2C/g, ",").replace(/%20/g, "+"))
        }
    })
    const format_select = pane.querySelector(".api_format")
    const format = format_select.value
    if (format_select.selectedIndex > 0) {
        query.push("format=" + format)
    }
    return path + (query.length ? "?" + query.join("&") : "")
}

function update_url(pane) {
    const full_url = api_domain + build_url(pane)
    pane.querySelector(".method_url").value = full_url
    pane.querySelector(".openurl").href = full_url
    update_code(pane)
}

// The code sample for the current URL in the chosen language. JSON and
// GeoJSON responses are parsed in the sample, and CSV in R; the rest read as
// text.
function update_code(pane) {
    const url = pane.querySelector(".method_url").value
    const format = pane.querySelector(".api_format").value
    const json = format == "json" || format == "geojson"
    const lang = pane.dataset.lang
    let code
    if (lang == "js") {
        code = "const response = await fetch(\n  \"" + url + "\"\n);\nconst data = await response." + (json ? "json" : "text") + "();"
    } else if (lang == "python") {
        code = "import requests\n\nresponse = requests.get(\n    \"" + url + "\"\n)\ndata = response." + (json ? "json()" : "text")
    } else if (lang == "php") {
        code = (json ? "$response" : "$data") + " = file_get_contents(\n    \"" + url + "\"\n);" + (json ? "\n$data = json_decode($response, true);" : "")
    } else if (lang == "r" && format == "csv") {
        code = "data <- read.csv(\n  \"" + url + "\"\n)"
    } else if (lang == "r") {
        code = json ? "library(jsonlite)\n\ndata <- fromJSON(\n  \"" + url + "\"\n)" : "data <- paste(\n  readLines(\"" + url + "\", warn = FALSE),\n  collapse = \"\\n\"\n)"
    } else {
        code = "curl \"" + url + "\""
    }
    pane.querySelector(".api_code_sample code").textContent = code
}

function copy_text(text, button, done_label) {
    navigator.clipboard.writeText(text).then(() => {
        if (done_label) {
            const label = button.textContent
            button.textContent = done_label
            setTimeout(() => { button.textContent = label }, 1500)
        }
    }).catch(() => {})
}

function size_text(bytes) {
    if (bytes < 1024) {
        return bytes + " bytes"
    }
    if (bytes < 1024 * 1024) {
        return Math.round(bytes / 1024) + " KB"
    }
    return (bytes / 1024 / 1024).toFixed(1) + " MB"
}

// Runs the pane's request and shows the status, size, time and response.
async function run(pane) {
    pane.dataset.ran = "1"
    const url = build_url(pane)
    const format = pane.querySelector(".api_format").value
    const status = pane.querySelector(".api_status")
    const result = pane.querySelector("pre.result")
    const code = result.querySelector("code")
    const button = pane.querySelector(".api_try_form button[type=submit]")
    status.className = "api_status"
    status.textContent = "Loading..."
    button.classList.add("is-loading")
    const started = performance.now()
    try {
        const response = await fetch(url)
        const text = await response.text()
        const took = Math.round(performance.now() - started)
        status.classList.add(response.ok ? "is-ok" : "is-error")
        status.textContent = response.status + " " + (status_names[response.status] || response.statusText) + " · " + size_text(new Blob([text]).size) + " · " + took + " ms"
        if (text) {
            const language = format == "geojson" || !response.ok ? "json" : format
            // highlight.pack.js does not know CSV, so that is left plain.
            code.className = language == "csv" ? "nohighlight" : "language-" + language
            code.textContent = preview_text(text, language)
            // highlight.js skips an element it has already highlighted.
            delete code.dataset.highlighted
            if (window.hljs) {
                hljs.highlightElement(code)
            }
            result.hidden = false
        } else {
            code.textContent = ""
            result.hidden = true
            status.textContent += " · empty response"
        }
    } catch (error) {
        status.classList.add("is-error")
        status.textContent = "The request failed. Check your connection and try again."
        result.hidden = true
    }
    button.classList.remove("is-loading")
}

// The response as shown: whole if it's short, otherwise the first few
// items of a JSON array or GeoJSON FeatureCollection, or the first fifth of
// anything else, cut at a line break.
function preview_text(text, format) {
    if (text.length <= preview_limit) {
        return text
    }
    const open_note = "Open the URL above to see all of it."
    if (format == "json") {
        try {
            const data = JSON.parse(text)
            if (Array.isArray(data) && data.length > preview_items) {
                const more = data.length - preview_items
                return JSON.stringify(data.slice(0, preview_items), null, 2) + "\n\n// ...and " + more.toLocaleString() + " more. " + open_note
            }
            if (data && Array.isArray(data.features) && data.features.length > preview_items) {
                const more = data.features.length - preview_items
                data.features = data.features.slice(0, preview_items)
                return JSON.stringify(data, null, 2) + "\n\n// ...and " + more.toLocaleString() + " more features. " + open_note
            }
        } catch {
        }
    }
    const cut = text.lastIndexOf("\n", preview_limit / 5)
    return text.slice(0, cut > 0 ? cut : preview_limit / 5) + "\n\n...cut short. " + open_note
}

// The field table: a text filter, and fold/unfold for nested fields (rows
// with class depth-1, depth-2...).
function setup_fields(pane) {
    const rows = Array.from(pane.querySelectorAll(".field_table tbody tr"))
    const filter = pane.querySelector(".field_filter")
    const toggle_all = pane.querySelector(".field_toggle_all")
    const none = pane.querySelector(".field_none")
    const toggles = pane.querySelectorAll(".field_toggle")

    if (toggles.length) {
        toggle_all.hidden = false
    }
    toggles.forEach((toggle) => toggle.setAttribute("aria-expanded", "false"))

    const apply = () => {
        const term = filter.value.trim().toLowerCase()
        const open = []
        let shown = 0
        const keep = new Set()
        if (term) {
            rows.forEach((row) => {
                if (row.dataset.key.toLowerCase().includes(term)) {
                    const parts = row.dataset.key.split(".")
                    for (let i = 1; i <= parts.length; i++) {
                        keep.add(parts.slice(0, i).join("."))
                    }
                }
            })
        }
        rows.forEach((row) => {
            const depth = Number(row.dataset.depth)
            open.length = depth
            let visible
            if (term) {
                visible = keep.has(row.dataset.key)
            } else {
                visible = open.every((is_open) => is_open)
            }
            const toggle = row.querySelector(".field_toggle")
            open.push(toggle ? toggle.getAttribute("aria-expanded") == "true" : false)
            row.hidden = !visible
            if (visible) {
                shown++
            }
        })
        none.hidden = shown > 0
        const all_open = Array.from(toggles).every((toggle) => toggle.getAttribute("aria-expanded") == "true")
        toggle_all.textContent = all_open ? "Collapse all" : "Expand all"
    }

    toggles.forEach((toggle) => {
        toggle.addEventListener("click", () => {
            toggle.setAttribute("aria-expanded", toggle.getAttribute("aria-expanded") == "true" ? "false" : "true")
            apply()
        })
    })
    toggle_all.addEventListener("click", () => {
        const expand = toggle_all.textContent == "Expand all"
        toggles.forEach((toggle) => toggle.setAttribute("aria-expanded", expand ? "true" : "false"))
        apply()
    })
    filter.addEventListener("input", apply)
    apply()
}

document.addEventListener("DOMContentLoaded", () => initApiDocs())
