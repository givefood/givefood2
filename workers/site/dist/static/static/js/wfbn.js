const addressField = document.querySelector("#address_field");
const latLngField = document.querySelector("#lat_lng_field");
const useMyLocationBtn = document.querySelector("#usemylocationbtn");
const addressForm = document.querySelector("#addressform");
const mapElement = document.querySelector("#map");

let map;
let currentPopup = null;

const layers = {
    'donationpoints': {
        'icon': 'dpmrkr',
        'size': 0.15,
        'filter': 'd',
    },
    'locations': {
        'icon': 'locmrkr',
        'size': 0.2,
        'filter': 'l',
    },
    'foodbanks': {
        'icon': 'orgmrkr',
        'size': 0.25,
        'filter': 'f',
    },
};
const layerList = Object.keys(layers);

function init() {
    if (mapElement && typeof window.gfMapConfig !== 'undefined') {
        initMap();
    }

    if (useMyLocationBtn) {
        initLocationButton();
    }

    if (typeof initAutocomplete === 'function') {
        initAutocomplete();
    }
}

function initLocationButton() {
    useMyLocationBtn.addEventListener("click", (event) => {
        event.preventDefault();
        useMyLocationBtn.classList.add("working");
        
        const url = useMyLocationBtn.getAttribute("data-url");
        
        if (navigator.geolocation) {
            navigator.geolocation.getCurrentPosition((position) => {
                const lat = position.coords.latitude;
                const lng = position.coords.longitude;
                if (addressField) {
                    addressField.value = "";
                }
                window.location = `${url}?lat_lng=${lat},${lng}`;
            });
        }
    });
}

function slugify(str) {
    str = str.replace(/^\s+|\s+$/g, "").toLowerCase();

    const from = "àáäâèéëêìíïîòóöôùúüûñç·/_,:;";
    const to = "aaaaeeeeiiiioooouuuunc------";
    
    for (let i = 0; i < from.length; i++) {
        str = str.replace(new RegExp(from.charAt(i), "g"), to.charAt(i));
    }

    str = str
        .replace(/[^a-z0-9 -]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-");

    return str;
}

function initMap() {
    const config = window.gfMapConfig;
    
    const hasPosition = typeof config.lat !== "undefined" && typeof config.lng !== "undefined";
    
    const mapOptions = {
        container: 'map',
        style: 'https://maptiles.opencommons.uk/styles/' + (window.gfMapDark ? 'dark' : 'bright'),
        attributionControl: false,
        cooperativeGestures: true,
        generateId: true,
    };

    if (hasPosition) {
        mapOptions.center = [parseFloat(config.lng), parseFloat(config.lat)];
        mapOptions.zoom = config.zoom || 13;
    } else if (config.bounds) {
        mapOptions.bounds = [
            [config.bounds.west, config.bounds.south],
            [config.bounds.east, config.bounds.north]
        ];
        mapOptions.fitBoundsOptions = {
            padding: 50,
            maxZoom: config.max_zoom || 15,
        };
    } else {
        mapOptions.center = [-4, 55.4];
        mapOptions.zoom = 5;
    }
    
    try {
        map = new maplibregl.Map(mapOptions);
    } catch (err) {
        map = null;
        showMapFallback(mapElement);
        return;
    }

    const showMap = hideMapUntilMarked(map);

    localiseMapLabels(map);

    map.addControl(new maplibregl.AttributionControl({
        compact: true,
    }));

    const nav = new maplibregl.NavigationControl();
    map.addControl(nav, 'top-right');

    const needsBoundsFetch = !hasPosition && !config.bounds && Boolean(config.geojson);
    const geojsonPromise = needsBoundsFetch ? fetchGeoJSON(config.geojson) : null;

    map.on('load', async () => {
        const orgimg = await map.loadImage('/static/img/mapmarkers/red.png');
        const locimg = await map.loadImage('/static/img/mapmarkers/yellow.png');
        const dpimg = await map.loadImage('/static/img/mapmarkers/blue.png');

        map.addImage('orgmrkr', orgimg.data);
        map.addImage('locmrkr', locimg.data);
        map.addImage('dpmrkr', dpimg.data);

        const geojsonData = geojsonPromise ? await geojsonPromise : null;

        map.addSource('givefood', {
            type: 'geojson',
            data: geojsonData || config.geojson,
        });

        for (const [layer, props] of Object.entries(layers)) {
            map.addLayer({
                'id': layer,
                'type': 'symbol',
                'source': 'givefood',
                'layout': {
                    'icon-image': props.icon,
                    'icon-size': props.size,
                    'icon-allow-overlap': true,
                    'text-field': ['step', ['zoom'], '', 10, ['get', 'name']],
                    'text-offset': [1, 0],
                    'text-anchor': 'left',
                    'text-size': 12,
                    'text-max-width': 15,
                    'text-optional': true,
                },
                'paint': {
                    'text-color': window.gfMapDark ? '#e6e8ec' : '#333',
                    'text-halo-color': window.gfMapDark ? '#14161a' : '#fff',
                    'text-halo-width': 1,
                },
                'filter': ['==', 'type', props.filter],
            });
        }

        map.addLayer({
            'id': 'service-area',
            'type': 'fill',
            'source': 'givefood',
            'paint': {
                'fill-color': '#f7a723',
                'fill-opacity': 0.2,
            },
            'filter': ['==', 'type', 'lb'],
        });

        map.addLayer({
            'id': 'service-area-outline',
            'type': 'line',
            'source': 'givefood',
            'paint': {
                'line-color': '#f7a723',
                'line-width': 1,
            },
            'filter': ['==', 'type', 'lb'],
        });

        map.addLayer({
            'id': 'constituency',
            'type': 'fill',
            'source': 'givefood',
            'paint': {
                'fill-color': '#000',
                'fill-opacity': 0.1,
            },
            'filter': ['has', 'PCON24NM'],
        });

        map.addLayer({
            'id': 'constituency-outline',
            'type': 'line',
            'source': 'givefood',
            'paint': {
                'line-color': '#000',
                'line-width': 1,
            },
            'filter': ['has', 'PCON24NM'],
        });

        if (geojsonData) {
            fitMapToBoundsFromGeoJSON(geojsonData);
        }

        if (hasPosition && config.location_marker === true) {
            addLocationMarker(parseFloat(config.lat), parseFloat(config.lng));
        }

        addMapLegend();

        const onRender = () => {
            if (!map.isSourceLoaded('givefood')) return;
            map.off('render', onRender);
            setTimeout(showMap, 400);
        };
        map.on('render', onRender);
    });

    map.on('mouseenter', layerList, () => {
        map.getCanvas().style.cursor = 'pointer';
    });

    map.on('mouseleave', layerList, () => {
        map.getCanvas().style.cursor = '';
    });

    map.on('click', layerList, (e) => {
        handleMarkerClick(e);
    });

    map.on('click', 'constituency', (e) => {
        if (config.onClick === 'navigate') {
            const pcon24cd = e.features[0].properties.PCON24CD;
            if (pcon24cd) {
                window.location = '/write/to-by-code/' + encodeURIComponent(pcon24cd) + '/';
            }
        }
    });

    map.on('click', 'service-area', (e) => {
        handleServiceAreaClick(e);
    });

    map.on('mouseenter', 'service-area', () => {
        map.getCanvas().style.cursor = 'pointer';
    });

    map.on('mouseleave', 'service-area', () => {
        map.getCanvas().style.cursor = '';
    });

    map.on('mouseenter', 'constituency', () => {
        if (config.onClick === 'navigate') {
            map.getCanvas().style.cursor = 'pointer';
        }
    });

    map.on('mouseleave', 'constituency', () => {
        map.getCanvas().style.cursor = '';
    });
}

function hideMapUntilMarked(map) {
    const canvas = map.getCanvas();
    canvas.style.opacity = '0';
    const show = () => {
        canvas.style.transition = 'opacity 0.2s';
        canvas.style.opacity = '';
    };
    setTimeout(show, 5000);
    return show;
}

function localiseMapLabels(map) {
    const lang = document.documentElement.lang;
    if (!lang || lang === 'en') return;

    const apply = () => {
        for (const layer of map.getStyle().layers) {
            if (layer.type !== 'symbol') continue;
            const field = map.getLayoutProperty(layer.id, 'text-field');
            if (!field || !JSON.stringify(field).includes('name')) continue;
            map.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:' + lang], field]);
        }
    };

    if (map.isStyleLoaded()) {
        apply();
    } else {
        map.once('style.load', apply);
    }
}

function handleServiceAreaClick(e) {
    const properties = e.features[0].properties;
    const name = properties.name;
    const url = properties.url;
    const foodbank = properties.foodbank;

    const html = buildPopupContent(name, 'lb', null, url, foodbank);

    if (currentPopup) {
        currentPopup.remove();
    }

    currentPopup = new maplibregl.Popup()
        .setLngLat(e.lngLat)
        .setHTML(html)
        .addTo(map);
}

function handleMarkerClick(e) {
    const config = window.gfMapConfig;
    
    if (config.onClick === 'navigate') {
        handleNavigationClick(e);
        return;
    }

    const coordinates = e.features[0].geometry.coordinates.slice();
    const properties = e.features[0].properties;
    const name = properties.name;
    const type = properties.type;
    const address = properties.address;
    const url = properties.url;
    const foodbank = properties.foodbank;

    while (Math.abs(e.lngLat.lng - coordinates[0]) > 180) {
        coordinates[0] += e.lngLat.lng > coordinates[0] ? 360 : -360;
    }

    const html = buildPopupContent(name, type, address, url, foodbank);

    if (currentPopup) {
        currentPopup.remove();
    }

    currentPopup = new maplibregl.Popup()
        .setLngLat(coordinates)
        .setHTML(html)
        .addTo(map);
}

function handleNavigationClick(e) {
    const pcon24cd = e.features[0].properties.PCON24CD;
    if (pcon24cd) {
        window.location = '/write/to-by-code/' + encodeURIComponent(pcon24cd) + '/';
    }
}

function buildPopupContent(name, type, address, url, foodbank) {
    let html = "<div class='popup-title'>" + name + "</div>";
    
    if (address) {
        html += "<address>" + address.replace(/(\r\n|\r|\n)/g, '<br>') + "</address>";
    }
    
    if (type !== "f") {
        const foodbankSlug = slugify(foodbank);
        if (type === "l") {
            html += "<p>Part of ";
        } else if (type === "d") {
            html += "<p>Donation point for ";
        } else if (type === "lb") {
            html += "<p>Location boundary for ";
        }
        html += "<a href='/needs/at/" + foodbankSlug + "/'>" + foodbank + "</a> Food Bank.</p>";
    }
    
    html += "<a href='" + url + "' class='button is-info is-small is-light'>More Information</a>";

    return html;
}

async function fetchGeoJSON(geojsonUrl) {
    try {
        const response = await fetch(geojsonUrl);
        if (!response.ok) return null;

        return await response.json();
    } catch (e) {
        console.warn('Failed to fetch GeoJSON for bounds calculation:', e);
        return null;
    }
}

function fitMapToBoundsFromGeoJSON(data) {
    try {
        if (!data || !data.features || data.features.length === 0) return;
        
        const bounds = new maplibregl.LngLatBounds();
        
        data.features.forEach((feature) => {
            if (feature.geometry.type === 'Point') {
                bounds.extend(feature.geometry.coordinates);
            } else if (feature.geometry.type === 'Polygon') {
                feature.geometry.coordinates[0].forEach((coord) => {
                    bounds.extend(coord);
                });
            } else if (feature.geometry.type === 'MultiPolygon') {
                feature.geometry.coordinates.forEach((polygon) => {
                    polygon[0].forEach((coord) => {
                        bounds.extend(coord);
                    });
                });
            }
        });

        if (!bounds.isEmpty()) {
            const maxZoom = window.gfMapConfig.max_zoom || 15;
            map.fitBounds(bounds, {
                padding: 50,
                maxZoom: maxZoom,
            });
        }
    } catch (e) {
        console.warn('Failed to calculate bounds from GeoJSON:', e);
    }
}

function addLocationMarker(lat, lng) {
    const el = document.createElement('div');
    el.className = 'location-marker';
    el.style.width = '14px';
    el.style.height = '14px';
    el.style.borderRadius = '50%';
    el.style.backgroundColor = '#4385F4';
    el.style.border = '2px solid #fff';
    el.style.boxShadow = '0 0 4px rgba(0,0,0,0.3)';

    new maplibregl.Marker({ element: el })
        .setLngLat([lng, lat])
        .addTo(map);
}

function showMapFallback(el) {
    const fallback = document.querySelector("#mapfallback");
    if (!fallback) {
        el.style.display = 'none';
        return;
    }
    el.replaceChildren(fallback.content.cloneNode(true));
    el.classList.add('has-map-fallback');
}

function addMapLegend() {
    const legendTemplate = document.querySelector("#legendtemplate");
    
    if (legendTemplate) {
        const legendClone = legendTemplate.content.cloneNode(true);
        const legend = legendClone.querySelector("#legend");
        
        if (mapElement) {
            mapElement.appendChild(legend);
            legend.style.display = 'block';
            legend.style.position = 'absolute';
            legend.style.bottom = '3px';
            legend.style.left = '3px';
            legend.style.zIndex = '1';
        }
    }
}

function move_map(lat, lng, zoom) {
    if (typeof map === "undefined" || !map) {
        return;
    }

    map.flyTo({
        center: [lng, lat],
        zoom: zoom,
    });
}
