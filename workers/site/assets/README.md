# Public site CSS and JavaScript

The readable source of the public site's own CSS and JavaScript. `build.mjs`
bundles and minifies it into `../dist/static/static/`, which the Worker
serves:

| source | built file | loaded by |
|---|---|---|
| `css/gf.css` and what it imports (print styles included) | `static/css/gf.css` | every page (`page.njk`), and the admin |
| `css/dark.css` | `static/css/dark.css` | every page that has a dark theme, in dark mode only |
| `js/gf.js` and what it imports | `static/js/gf.js` | every page, last; admin pages with tabs or a map |
| `js/chart-colors.js` | `static/js/chart-colors.js` | dashboards, right after ECharts |

The build runs before every deploy, version upload and `wrangler dev` (the
build command in `wrangler.jsonc`), so the built files aren't in git. To
build by hand: `pnpm --filter @givefood/site build:assets`.

Edit these files, never the built ones. Comments are welcome: the build
strips them.

Every page loads all of it, so:

- **CSS for one page** goes in a file wrapped in `:where(.page-NAME) { ... }`,
  and that page sets `{% block body_class %}page-NAME{% endblock %}`. See
  `css/gf.css` for why `:where()`.
- **JavaScript for one page** checks for its own elements first and does
  nothing without them. Each file is a module, so its names stay private; a
  function an inline template script needs goes on `window` in `js/gf.js`.

Libraries (Bulma, MapLibre, ECharts, highlight.js, htmx) aren't built here.
They live in `../dist/static/static/` as their projects ship them, and only
the pages that use them load them.

`src/assets.test.ts` builds everything in memory and checks the output, and
that every CSS or JS file a template links to exists.
