// gf.js: the entry point for the public site's JavaScript.
//
// assets/build.mjs bundles this file and everything it imports into one
// minified static/js/gf.js, which page.njk loads (deferred) at the end of
// every public page. The files here are the readable source: edit them, not
// the built file, which isn't in git.
//
// Every public page gets every feature, so each one checks for its own
// elements and does nothing on a page without them. Each file is its own
// module scope, so their names can't clash with each other or with a
// page's inline scripts; the few functions inline scripts call are put on
// window at the bottom.
//
// Libraries stay as separate files in static/js and are loaded by the
// pages that need them: MapLibre, ECharts (with chart-colors.js),
// highlight.js, htmx (admin). Order matters only for the map: gf.js is
// the last script on the page, so MapLibre's module has run before init().

import './hash-links.js';
import './ads-conversions.js';
import './app-bar.js';
import './print-links.js';
import './includes.js';
import './foodbank-menu.js';
import './tabs.js';
import './copy.js';
import './api-docs.js';
import { initWebPush } from './webpush.js';
import { init, localiseMapLabels, showMapFallback } from './maps.js';

// Called from inline scripts in templates:
// initWebPush from wfbn/foodbank/includes/subscribe.njk, the other two from
// wfbn/constituency/index.njk's own map.
window.initWebPush = initWebPush;
window.localiseMapLabels = localiseMapLabels;
window.showMapFallback = showMapFallback;

// Maps, the location button and address autocomplete. Pages used to call
// this from the old wfbn.js's onload; it's the same moment, the end of the
// deferred scripts, before DOMContentLoaded.
init();
