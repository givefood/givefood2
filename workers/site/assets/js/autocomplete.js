// Place and postcode suggestions under the address box on the homepage,
// the country pages, /needs/ and the most requested pages (the field with
// id="address_field").
//
// As the visitor types, /aac/?q=... returns up to ten matches as a bare JSON
// array with short keys, to keep the payload small:
//   n  name ("Leeds", "LS1 4AP")
//   l  "lat,lng"
//   t  type: "p" for a place, anything else for a postcode
//   c  county, places only ("Leeds, West Yorkshire")
// Picking one fills the hidden #lat_lng_field, so the search goes straight
// to that point instead of geocoding the text again.
//
// To make typing feel instant, after each result we also ask /aac/next/ for
// the results of every possible next keystroke (the "hint"). If the next
// character typed is in the hint, its results show at once, and the normal
// request still runs to correct them.
//
// The dropdown follows the ARIA combobox pattern: arrow keys move through
// the options, Enter picks one, Escape closes the list.

// State for the one address box a page has.
let autocompleteDropdown = null;
let autocompleteTimeout = null;
let autocompleteAbortController = null;

// The query the current hint was fetched for, and its results keyed by the
// next character (upper case).
let hintQuery = null;
let hintNext = null;
let hintAbortController = null;

// The hinted results for `query`, if it's the hinted query plus one more
// character. Otherwise null.
function takeHint(query) {
    if (!hintQuery || !hintNext) return null;
    if (query.length !== hintQuery.length + 1) return null;
    if (!query.toUpperCase().startsWith(hintQuery.toUpperCase())) return null;
    return hintNext[query.slice(-1).toUpperCase()] || null;
}

// Fetches the hint for the next keystroke after `query`. Low priority and
// errors ignored: it's only ever a head start.
function prefetchNext(query) {
    if (hintAbortController) hintAbortController.abort();
    hintAbortController = new AbortController();
    fetch(`/aac/next/?q=${encodeURIComponent(query)}`, {
        signal: hintAbortController.signal,
        priority: 'low',
        credentials: 'same-origin',
    })
        .then((response) => (response.ok ? response.json() : null))
        .then((payload) => {
            if (payload && payload.next) {
                hintQuery = query;
                hintNext = payload.next;
            }
        })
        .catch(() => {});
}

// Called once by maps.js's init() on every page; does nothing on pages
// without an address box.
export function initAutocomplete() {
    const addressField = document.querySelector("#address_field");
    if (addressField) {
        initAddressAutocomplete(addressField);
    }
}

function initAddressAutocomplete(addressField) {
    const latLngField = document.querySelector("#lat_lng_field");
    
    // Already set up.
    if (document.getElementById('autocomplete-dropdown')) {
        return;
    }

    autocompleteDropdown = document.createElement('div');
    autocompleteDropdown.id = 'autocomplete-dropdown';
    autocompleteDropdown.className = 'autocomplete-dropdown';
    autocompleteDropdown.setAttribute('role', 'listbox');
    autocompleteDropdown.setAttribute('aria-label', 'Address suggestions');
    addressField.parentNode.insertBefore(autocompleteDropdown, addressField.nextSibling);

    addressField.setAttribute('role', 'combobox');
    addressField.setAttribute('aria-autocomplete', 'list');
    addressField.setAttribute('aria-expanded', 'false');
    addressField.setAttribute('aria-controls', 'autocomplete-dropdown');

    addressField.addEventListener('input', (event) => {
        const query = event.target.value.trim();

        if (autocompleteTimeout) {
            clearTimeout(autocompleteTimeout);
        }

        if (autocompleteAbortController) {
            autocompleteAbortController.abort();
        }

        // The text no longer matches a picked suggestion, so forget its
        // coordinates and let the search geocode what's typed.
        if (latLngField) {
            latLngField.value = '';
        }

        // Suggestions start at two characters. The real request waits 100ms
        // so fast typing doesn't send one per keystroke.
        if (query.length > 1) {
            const hint = takeHint(query);
            if (hint) {
                displayAutocomplete(hint, addressField, latLngField);
            }
            autocompleteTimeout = setTimeout(() => {
                fetchAutocomplete(query, addressField, latLngField);
            }, 100);
        } else {
            hintQuery = null;
            hintNext = null;
            hideAutocomplete(addressField);
        }
    });

    addressField.addEventListener('keydown', (event) => handleAutocompleteKeydown(event, addressField, latLngField));

    // A click anywhere else closes the list.
    document.addEventListener('click', (event) => {
        if (addressField && autocompleteDropdown && 
            !addressField.contains(event.target) && 
            !autocompleteDropdown.contains(event.target)) {
            hideAutocomplete(addressField);
        }
    });
}

// The text a suggestion puts in the box: places get their county.
function formatAutocompleteItem(item) {
    if (item.t === 'p') {
        return `${item.n}, ${item.c}`;
    }
    return item.n;
}

async function fetchAutocomplete(query, addressField, latLngField) {
    if (autocompleteAbortController) {
        autocompleteAbortController.abort();
    }
    
    autocompleteAbortController = new AbortController();
    
    try {
        const response = await fetch(`/aac/?q=${encodeURIComponent(query)}`, {
            signal: autocompleteAbortController.signal
        });
        if (!response.ok) {
            hideAutocomplete(addressField);
            return;
        }

        const results = await response.json();
        displayAutocomplete(results, addressField, latLngField);

        prefetchNext(query);
    } catch (error) {
        if (error.name === 'AbortError') {
            return;
        }
        console.warn('Autocomplete fetch failed:', error);
        hideAutocomplete(addressField);
    }
}

function displayAutocomplete(results, addressField, latLngField) {
    if (!results || results.length === 0) {
        hideAutocomplete(addressField);
        return;
    }

    autocompleteDropdown.innerHTML = '';

    // A row without a name or coordinates would be useless to pick.
    const validResults = results.filter(item => item && item.n && item.l);
    
    if (validResults.length === 0) {
        hideAutocomplete(addressField);
        return;
    }

    validResults.forEach((item, index) => {
        const div = document.createElement('div');
        div.className = 'autocomplete-item';
        div.id = `autocomplete-item-${index}`;
        div.setAttribute('role', 'option');
        div.setAttribute('data-index', index);
        div.setAttribute('data-lat-lng', item.l);
        
        // textContent, never innerHTML: names come from the database.
        if (item.t === 'p') {
            const nameSpan = document.createElement('span');
            nameSpan.textContent = item.n;
            const countySpan = document.createElement('span');
            countySpan.className = 'autocomplete-county';
            countySpan.textContent = `, ${item.c}`;
            div.appendChild(nameSpan);
            div.appendChild(countySpan);
        } else {
            div.textContent = item.n;
        }

        div.addEventListener('click', () => selectAutocompleteItem(item, addressField, latLngField));
        div.addEventListener('mouseenter', () => {
            setActiveAutocompleteItem(index, addressField);
        });

        autocompleteDropdown.appendChild(div);
    });

    autocompleteDropdown.style.display = 'block';
    addressField.setAttribute('aria-expanded', 'true');
}

function hideAutocomplete(addressField) {
    if (autocompleteDropdown) {
        autocompleteDropdown.style.display = 'none';
        autocompleteDropdown.innerHTML = '';
    }
    if (addressField) {
        addressField.setAttribute('aria-expanded', 'false');
        addressField.removeAttribute('aria-activedescendant');
    }
}

function setActiveAutocompleteItem(index, addressField) {
    const items = autocompleteDropdown.querySelectorAll('.autocomplete-item');
    items.forEach((el, i) => {
        if (i === index) {
            el.classList.add('active');
            el.setAttribute('aria-selected', 'true');
            addressField.setAttribute('aria-activedescendant', el.id);
        } else {
            el.classList.remove('active');
            el.setAttribute('aria-selected', 'false');
        }
    });
}

function selectAutocompleteItem(item, addressField, latLngField) {
    addressField.value = formatAutocompleteItem(item);

    if (latLngField) {
        latLngField.value = item.l;
    }

    hideAutocomplete(addressField);
}

// Arrow keys, Enter and Escape while the list is open. Anything else
// is left to the text box.
function handleAutocompleteKeydown(event, addressField, latLngField) {
    if (!autocompleteDropdown || autocompleteDropdown.style.display === 'none') {
        return;
    }

    const items = autocompleteDropdown.querySelectorAll('.autocomplete-item');
    if (items.length === 0) return;

    const activeItem = autocompleteDropdown.querySelector('.autocomplete-item.active');
    let activeIndex = activeItem ? parseInt(activeItem.getAttribute('data-index')) : -1;

    switch (event.key) {
        case 'ArrowDown':
            event.preventDefault();
            if (activeIndex === -1) {
                activeIndex = 0;
            } else {
                activeIndex = Math.min(activeIndex + 1, items.length - 1);
            }
            break;
        case 'ArrowUp':
            event.preventDefault();
            if (activeIndex <= 0) {
                return;
            }
            activeIndex = activeIndex - 1;
            break;
        case 'Enter':
            if (activeItem) {
                event.preventDefault();
                const latLng = activeItem.getAttribute('data-lat-lng');
                const text = activeItem.textContent;
                addressField.value = text;
                if (latLngField) {
                    latLngField.value = latLng;
                }
                hideAutocomplete(addressField);
            }
            return;
        case 'Escape':
            hideAutocomplete(addressField);
            return;
        default:
            return;
    }

    setActiveAutocompleteItem(activeIndex, addressField);
}
