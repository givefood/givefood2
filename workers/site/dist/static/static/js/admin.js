function insertAfter(newNode, referenceNode) {
    referenceNode.parentNode.insertBefore(newNode, referenceNode.nextSibling);
}

function titleCase(str) {
    return str.replace(/\w\S*/g, (txt) => {
        return txt.charAt(0).toUpperCase() + txt.substr(1).toLowerCase();
    });
}

function food_titleCase(str) {
    str = titleCase(str);
    str = str.replace(/Uht/g, "UHT");
    str = str.replace(/Bbq/g, "BBQ");
    str = str.replace(/Spf/g, "SPF");
    return str;
}

function csvToLines(str) {
    return str.replace(/, /g, "\n");
}

function slugify(str) {
    str = str.trim().toLowerCase();

    const from = "àáäâèéëêìíïîòóöôùúüûñç·/_,:;";
    const to = "aaaaeeeeiiiioooouuuunc------";
    for (let i = 0; i < from.length; i++) {
        str = str.replace(new RegExp(from.charAt(i), 'g'), to.charAt(i));
    }

    str = str.replace(/[^a-z0-9 -]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-');

    return str;
}

const STREET_WORDS = {
    Rd: "Road", Ave: "Avenue", Ln: "Lane", Cres: "Crescent", Gdns: "Gardens",
    Grn: "Green", Pkwy: "Parkway", Wy: "Way"
};

const LINE_END_WORDS = {
    ...STREET_WORDS,
    St: "Street", Cl: "Close", Ct: "Court", Dr: "Drive", Pl: "Place",
    Sq: "Square", Ter: "Terrace", Cir: "Circle", Pk: "Park", Est: "Estate"
};

const COMPASS_WORDS = { N: "North", S: "South", E: "East", W: "West" };

function address_cleanup(str) {
    const streets = Object.keys(STREET_WORDS).join("|");
    const lineEnds = Object.keys(LINE_END_WORDS).join("|");
    const fullWords = Object.values(LINE_END_WORDS).join("|");

    return str
        .replace(/\bInd (?=Est(?:ate)?\b)/g, "Industrial ")
        .replace(new RegExp(`(\\S )(${streets})\\b\\.?(?!['’])`, "g"), (_, before, word) => before + STREET_WORDS[word])
        .replace(new RegExp(`(\\S )(${lineEnds})\\b\\.?(?= (?:[NSEW]|North|South|East|West)$|$)`, "gm"), (_, before, word) => before + LINE_END_WORDS[word])
        .replace(new RegExp(`\\b(${fullWords}) ([NSEW])$`, "gm"), (_, street, point) => `${street} ${COMPASS_WORDS[point]}`)
        .replace(/^((?:\d\S* )?(?:Great )?)([NSEW])(?= (?!Block\b)[A-Z][a-z])/gm, (_, before, point) => before + COMPASS_WORDS[point]);
}

const DOM = {
    name_field: document.querySelector("#id_name"),
    lat_lng_field: document.querySelector("#id_lat_lng"),
    place_id_field: document.querySelector("#id_place_id"),
    address_field: document.querySelector("#id_address"),
    postcode_field: document.querySelector("#id_postcode"),
    change_text_field: document.querySelector("#id_change_text"),
    excess_change_text: document.querySelector("#id_excess_change_text"),
    fb_name_field: document.querySelector(".form-new-food-bank #id_name"),
    dp_name_field: document.querySelector(".form-new-donation-point #id_name, .form-edit-donation-point #id_name"),
    loc_name_field: document.querySelector("form[class*='food-bank-location'] #id_name"),
    company_field: document.querySelector("#id_company")
};

const API_URLS = {
    geolocation: (address) => `https://maps.googleapis.com/maps/api/geocode/json?region=uk&key=${gmap_geocode_key}&address=${encodeURIComponent(address)}`,
    placeSearch: (query) => `/admin/proxy/gmaps/textsearch/?region=uk&key=${gmap_places_key}&query=${encodeURIComponent(query)}`,
    placeDetail: (placeId) => `/admin/proxy/gmaps/placedetails/?region=uk&key=${gmap_places_key}&placeid=${placeId}`,
    staticMap: (latLng) => `https://maps.googleapis.com/maps/api/staticmap?zoom=15&size=300x300&key=${gmap_static_key}&scale=2&center=${latLng}`,
    foodbankApi: (slug) => `/api/2/foodbank/${slug}/`
};

function createButton(id, text, className = 'button is-info is-light') {
    const div = document.createElement('div');
    div.innerHTML = `<a href='#' id='${id}' class='extra-form-button ${className}'>${text}</a>`;
    return div;
}

function createMapImage(latLng, referenceElement) {
    const mapImg = document.createElement('img');
    mapImg.src = API_URLS.staticMap(latLng);
    insertAfter(mapImg, referenceElement);
    return mapImg;
}

async function fetchJSON(url) {
    try {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        return await response.json();
    } catch (error) {
        console.error('Fetch error:', error);
        throw error;
    }
}

function setLocationFields(lat, lng, placeId) {
    const latLng = `${lat},${lng}`;
    DOM.lat_lng_field.value = latLng;
    DOM.place_id_field.value = placeId;
    createMapImage(latLng, DOM.place_id_field);
}

function setAddressFields(formattedAddress) {
    let address = address_cleanup(formattedAddress.replace(/, /g, "\n"));
    const postcodeMatch = address.match(/[A-Za-z]{1,2}\d{1,2}(?:\s?(?:\d?\w{2}))?/);
    const postcode = postcodeMatch ? postcodeMatch[0] : '';
    
    if (postcode) {
        address = address.replace(" " + postcode, "");
    }
    
    DOM.address_field.value = address;
    DOM.postcode_field.value = postcode;
}

function initCompanyAutoSelect() {
    if (!DOM.company_field || !DOM.dp_name_field) return;

    DOM.dp_name_field.addEventListener("input", () => {
        for (let i = 0; i < DOM.company_field.options.length; i++) {
            if (DOM.dp_name_field.value.includes(DOM.company_field.options[i].value)) {
                DOM.company_field.options[i].selected = true;
            }
        }
    });
}

function initFoodBankNameChecker() {
    if (!DOM.fb_name_field) return;

    const fbNameDupe = document.createElement('div');
    insertAfter(fbNameDupe, DOM.fb_name_field);

    DOM.fb_name_field.addEventListener("keyup", async () => {
        const fbName = DOM.fb_name_field.value;
        const fbSlug = slugify(fbName);
        const apiUrl = API_URLS.foodbankApi(fbSlug);

        try {
            const response = await fetch(apiUrl);
            if (response.status === 404) {
                fbNameDupe.className = "notification is-success";
                fbNameDupe.innerHTML = `No food bank with the name '${fbName}'`;
            } else if (response.status === 200) {
                fbNameDupe.className = "notification is-warning";
                fbNameDupe.innerHTML = `'${fbName}' food bank already exists`;
            }
        } catch (error) {
            console.error('Error checking food bank name:', error);
        }
    });
}

function initDonationPointLookup() {
    if (!DOM.dp_name_field) return;

    const dpLookupBtn = createButton('dp_lookup_btn', 'Lookup Donation Point');
    insertAfter(dpLookupBtn, DOM.dp_name_field);

    dpLookupBtn.addEventListener("click", async (event) => {
        event.preventDefault();

        try {
            const address = `${DOM.dp_name_field.value}, UK`;
            const placeData = await fetchJSON(API_URLS.placeSearch(address));

            if (!placeData.results || placeData.results.length === 0) {
                console.error('No results found');
                return;
            }

            const location = placeData.results[0].geometry.location;
            const placeId = placeData.results[0].place_id;

            setLocationFields(location.lat, location.lng, placeId);

            const placeDetails = await fetchJSON(API_URLS.placeDetail(placeId));
            const result = placeDetails.result;

            setAddressFields(result.formatted_address);

            if (result.formatted_phone_number) {
                const phoneField = document.querySelector("#id_phone_number");
                if (phoneField) {
                    phoneField.value = result.formatted_phone_number;
                }
            }

            if (result.website) {
                const urlField = document.querySelector("#id_url");
                if (urlField) {
                    urlField.value = result.website;
                }
            }

            if (result.opening_hours && result.opening_hours.weekday_text) {
                const openingHoursField = document.querySelector("#id_opening_hours");
                if (openingHoursField) {
                    openingHoursField.value = result.opening_hours.weekday_text.join("\n");
                }
            }

            if (result.wheelchair_accessible_entrance !== undefined) {
                const wheelchairField = document.querySelector("#id_wheelchair_accessible");
                if (wheelchairField) {
                    wheelchairField.value = result.wheelchair_accessible_entrance;
                }
            }
        } catch (error) {
            console.error('Error looking up donation point:', error);
            alert('Error looking up donation point. Please try again.');
        }
    });
}

function initLocationLookup() {
    if (!DOM.loc_name_field) return;

    const locLookupBtn = createButton('loc_lookup_btn', 'Lookup Location');
    insertAfter(locLookupBtn, DOM.loc_name_field);

    locLookupBtn.addEventListener("click", async (event) => {
        event.preventDefault();

        try {
            const address = `${DOM.loc_name_field.value}, UK`;
            const placeData = await fetchJSON(API_URLS.placeSearch(address));

            if (!placeData.results || placeData.results.length === 0) {
                console.error('No results found');
                return;
            }

            const location = placeData.results[0].geometry.location;
            const placeId = placeData.results[0].place_id;

            setLocationFields(location.lat, location.lng, placeId);

            const placeDetails = await fetchJSON(API_URLS.placeDetail(placeId));
            const result = placeDetails.result;

            setAddressFields(result.formatted_address);

            if (result.formatted_phone_number) {
                const phoneField = document.querySelector("#id_phone_number");
                if (phoneField) {
                    phoneField.value = result.formatted_phone_number;
                }
            }
        } catch (error) {
            console.error('Error looking up location:', error);
            alert('Error looking up location. Please try again.');
        }
    });
}

function initLatLngLookup() {
    if (!DOM.lat_lng_field) return;

    const getLatLngBtn = createButton('get_latlng_btn', 'Get Lat/Lng &amp; Place ID');
    insertAfter(getLatLngBtn, DOM.lat_lng_field);

    const latlngBtn = getLatLngBtn.querySelector("#get_latlng_btn");
    latlngBtn.addEventListener("click", async (event) => {
        event.preventDefault();

        try {
            const addressParts = [
                DOM.name_field ? DOM.name_field.value : "",
                DOM.address_field ? DOM.address_field.value.replace(/\n/g, ", ") : "",
                DOM.postcode_field ? DOM.postcode_field.value : ""
            ].filter(part => part.trim() !== "");
            const address = addressParts.join(", ");

            const data = await fetchJSON(API_URLS.geolocation(address));

            if (!data.results || data.results.length === 0) {
                console.error('No results found');
                alert('No location found for this address. Please check the address and try again.');
                return;
            }

            const location = data.results[0].geometry.location;
            const placeId = data.results[0].place_id;

            setLocationFields(location.lat, location.lng, placeId);
        } catch (error) {
            console.error('Error getting lat/lng:', error);
            alert('Error getting location. Please try again.');
        }
    });
}

function initChangeTextButtons() {
    if (!DOM.change_text_field) return;

    const titlecaseBtn = createButton('titlecase_btn', 'Make Titlecase');
    const csvlineBtn = createButton('csvline_btn', 'CSV to Lines');
    const findreplaceBtn = createButton('findreplace_btn', 'Find & Replace');

    insertAfter(csvlineBtn, DOM.change_text_field);
    insertAfter(findreplaceBtn, DOM.change_text_field);
    insertAfter(titlecaseBtn, DOM.excess_change_text);

    document.querySelector("#titlecase_btn").addEventListener("click", (event) => {
        event.preventDefault();
        DOM.change_text_field.value = food_titleCase(DOM.change_text_field.value);
        DOM.excess_change_text.value = food_titleCase(DOM.excess_change_text.value);
    });

    document.querySelector("#csvline_btn").addEventListener("click", (event) => {
        event.preventDefault();
        DOM.change_text_field.value = csvToLines(DOM.change_text_field.value);
    });

    document.querySelector("#findreplace_btn").addEventListener("click", (event) => {
        event.preventDefault();
        const findText = prompt("Find what?");
        if (findText === null) return;
        
        const replaceText = prompt("Replace with what?");
        if (replaceText === null) return;

        const escapedFindText = findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escapedFindText, 'g');
        DOM.change_text_field.value = DOM.change_text_field.value.replace(regex, replaceText);
    });
}

function initNavbarBurger() {
    const navbarBurgers = Array.prototype.slice.call(document.querySelectorAll('.navbar-burger'), 0);

    navbarBurgers.forEach(el => {
        el.addEventListener('click', () => {
            const target = el.dataset.target;
            if (!target) return;
            
            const targetElement = document.getElementById(target);
            if (!targetElement) return;

            el.classList.toggle('is-active');
            targetElement.classList.toggle('is-active');
        });
    });
}

function initAdmin() {
    initNavbarBurger();
    initCompanyAutoSelect();
    initFoodBankNameChecker();
    initDonationPointLookup();
    initLocationLookup();
    initLatLngLookup();
    initChangeTextButtons();
}

initAdmin();
