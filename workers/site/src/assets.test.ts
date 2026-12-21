import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";

// The public site's CSS and JS are built from workers/site/assets by
// assets/build.mjs into one gf.css and one gf.js (plus dark.css and
// chart-colors.js), on every deploy. These tests build them in memory and
// check the things a broken build or a stale template would get wrong
// without anything else failing.

const SITE = fileURLToPath(new URL("..", import.meta.url));
const ASSETS = join(SITE, "assets");
const STATIC = join(SITE, "dist", "static", "static");
const TEMPLATES = fileURLToPath(new URL("../../../packages/templates/templates", import.meta.url));

type OutputFile = { path: string; text: string };
type BuildResult = { errors: unknown[]; warnings: unknown[]; outputFiles: OutputFile[] };

async function build(): Promise<Map<string, string>> {
  // build.mjs is plain JavaScript run by node; the specifier is a variable so
  // TypeScript doesn't look for its types.
  const specifier = join(ASSETS, "build.mjs");
  const { buildAssets } = (await import(specifier)) as {
    buildAssets: (options: { write: boolean }) => Promise<BuildResult[]>;
  };
  const results = await buildAssets({ write: false });
  for (const result of results) {
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  }
  const files = new Map<string, string>();
  for (const file of results.flatMap((r) => r.outputFiles)) {
    files.set(file.path.slice(STATIC.length + 1), file.text);
  }
  return files;
}

function templates(dir: string = TEMPLATES): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? templates(join(dir, entry.name))
      : entry.name.endsWith(".njk")
        ? [join(dir, entry.name)]
        : [],
  );
}

describe("assets/build.mjs", () => {
  it("builds exactly the four files the templates load, with no errors or warnings", async () => {
    const files = await build();
    expect([...files.keys()].sort()).toEqual(["css/dark.css", "css/gf.css", "js/chart-colors.js", "js/gf.js"]);
  });

  // Where print.css sits decides which rule wins when a print rule and a
  // page's own rule are equally specific (see css/gf.css).
  it("puts the print styles after the shared rules and before the pages' own", async () => {
    const css = (await build()).get("css/gf.css")!;
    const print = css.indexOf("@media print{@page{");
    expect(print).toBeGreaterThan(css.indexOf(".app-bar-close{"));
    expect(print).toBeLessThan(css.indexOf(".timeline{"));
    expect(print).toBeLessThan(css.indexOf(":where(.page-home)"));
  });

  it("wraps gf.js in one function, so its names stay out of the page's global scope", async () => {
    const gf = (await build()).get("js/gf.js")!;
    // Parses (a syntax error would throw here) without running it.
    expect(() => new Function(gf)).not.toThrow();
    expect(gf).toMatch(/^"use strict";\(\(\)=>\{/);
    // The globals inline scripts in templates call.
    for (const name of ["initWebPush", "localiseMapLabels", "showMapFallback", "gfConversion"]) {
      expect(gf).toContain(`window.${name}=`);
    }
  });

  it("keeps chart-colors.js's names global for the dashboards' inline scripts", async () => {
    const charts = (await build()).get("js/chart-colors.js")!;
    expect(charts).toMatch(/\bvar gfChartColors=\[/);
  });

  it("strips the source's comments", async () => {
    const files = await build();
    // Phrases from the first comment in each entry point.
    expect(files.get("js/gf.js")).not.toContain("entry point");
    expect(files.get("css/gf.css")).not.toContain("/*");
  });

  it("scopes each page's rules to its body class, without raising their specificity", async () => {
    const css = (await build()).get("css/gf.css")!;
    expect(css).toContain(":where(.page-home) h1{");
    expect(css).toContain(":where(.page-wfbn) #map{");
    expect(css).toContain(":where(.page-api-docs) pre{");
    // CSS nesting is rewritten for older browsers: no rule is left nested.
    expect(css).not.toMatch(/:where\(\.page-[a-z-]+\)\{/);
  });
});

describe("templates and assets agree", () => {
  const sources = templates().map((path) => ({ path, text: readFileSync(path, "utf8") }));

  it("every /static/css or /static/js file a template loads exists or is built", async () => {
    const built = new Set((await build()).keys());
    const missing: string[] = [];
    for (const { path, text } of sources) {
      for (const match of text.matchAll(/\/static\/((?:css|js)\/[\w.-]+\.(?:css|m?js))/g)) {
        const file = match[1]!;
        if (!built.has(file) && !existsSync(join(STATIC, file))) {
          missing.push(`${path.slice(TEMPLATES.length + 1)}: /static/${file}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("every page scope in the CSS is set by some page, and every page's scope exists", () => {
    const css = readdirSync(join(ASSETS, "css"))
      .map((name) => readFileSync(join(ASSETS, "css", name), "utf8"))
      .join("\n");
    const scopes = new Set([...css.matchAll(/^:where\(\.(page-[a-z-]+)\) \{$/gm)].map((m) => m[1]));
    const used = new Set(
      sources.flatMap(({ text }) => [...text.matchAll(/\{% block body_class %\}([^{]*)\{% endblock %\}/g)].map((m) => m[1])),
    );
    // page.njk's own empty block.
    used.delete("");
    expect([...scopes].sort()).toEqual(["page-api-docs", "page-ar", "page-home", "page-wfbn"]);
    expect([...used].sort()).toEqual([...scopes].sort());
  });
});
