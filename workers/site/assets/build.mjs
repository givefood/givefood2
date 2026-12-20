// Builds the public site's CSS and JavaScript from the readable source in
// this folder into the static files the Worker serves.
//
//   css/gf.css           -> dist/static/static/css/gf.css     (bundle,
//                                                     print.css included)
//   css/dark.css         -> dist/static/static/css/dark.css
//   js/gf.js             -> dist/static/static/js/gf.js       (bundle)
//   js/chart-colors.js   -> dist/static/static/js/chart-colors.js
//
// Everything is minified: comments and whitespace go, so comment the source
// freely. The output is not in git (see the root .gitignore).
//
// Runs before every deploy, version upload and `wrangler dev`, from the
// build command in wrangler.jsonc, and by hand with
// `pnpm --filter @givefood/site build:assets`.
//
// Libraries (Bulma, MapLibre, ECharts, highlight.js, htmx...) are not built
// here. They're committed to dist/static/static as their projects ship
// them, already minified, and loaded only by the pages that need them.

import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "dist", "static", "static");

// The oldest browsers the output must work in. esbuild rewrites anything
// newer that it can into an older form: chiefly CSS nesting, which the
// page-scoped stylesheets use (see css/gf.css) and which Safari only fully
// supports from 17.2 and Chrome from 120.
const target = ["chrome109", "edge109", "firefox115", "safari15", "ios15"];

const common = {
  bundle: true,
  minify: true,
  target,
  logLevel: "warning",
  // Licence comments: our files have none, and libraries aren't built here.
  legalComments: "none",
};

// Builds everything. `write: false` returns the files instead of writing
// them (the tests use that).
export async function buildAssets({ write = true } = {}) {
  const base = { ...common, write };
  return Promise.all([
    build({
      ...base,
      entryPoints: [join(here, "css", "gf.css"), join(here, "css", "dark.css")],
      outdir: join(out, "css"),
      // Fonts and images are referenced by their site path (/static/...)
      // and served as they are; don't try to find or inline them.
      external: ["/static/*"],
    }),
    build({
      ...base,
      entryPoints: [join(here, "js", "gf.js")],
      outdir: join(out, "js"),
      // One function wrapping everything, so nothing leaks into the page's
      // global scope except what gf.js puts on window itself.
      format: "iife",
    }),
    // Not a bundle and no format: its top-level names (gfChartColors) must
    // stay global for the dashboards' inline scripts, and esbuild only keeps
    // top-level names as they are when it isn't wrapping the file.
    build({
      ...base,
      bundle: false,
      entryPoints: [join(here, "js", "chart-colors.js")],
      outdir: join(out, "js"),
    }),
  ]);
}

// Run as a script (node assets/build.mjs), not imported.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await buildAssets();
}
