// Refreshes workers/site/src/data/bank-holidays.json from gov.uk.
//
// The site bundles a static copy of https://www.gov.uk/bank-holidays.json
// (imported by workers/site/src/lib/openingHours.ts for the donation-point
// holiday banners). gov.uk adds one-off holidays at short notice -- jubilees,
// coronations, Scotland's 2026 World Cup holiday -- so a once-a-year manual
// copy misses them. .github/workflows/bank-holidays.yml runs this monthly and
// opens a PR when the feed has changed.
//
// The file is written byte for byte as gov.uk serves it, after checking its
// shape, so the diff in the PR is gov.uk's change and nothing else.
//
// Usage: node tools/bank-holidays/refresh.mjs
// Env (all optional): SUMMARY_PATH  where to write a Markdown change summary
//                     GITHUB_OUTPUT set by Actions; gets changed=true|false
import { readFile, writeFile, appendFile } from "node:fs/promises";

const FEED = "https://www.gov.uk/bank-holidays.json";
const TARGET = new URL("../../workers/site/src/data/bank-holidays.json", import.meta.url);
const DIVISIONS = ["england-and-wales", "scotland", "northern-ireland"];

function validate(data) {
  const keys = Object.keys(data ?? {});
  if (keys.join() !== DIVISIONS.join()) throw new Error(`unexpected divisions: ${keys.join(", ")}`);
  for (const key of DIVISIONS) {
    const { division, events } = data[key];
    if (division !== key) throw new Error(`${key}: division field is ${JSON.stringify(division)}`);
    if (!Array.isArray(events) || events.length === 0) throw new Error(`${key}: no events`);
    for (const e of events) {
      const ok =
        typeof e.title === "string" &&
        e.title !== "" &&
        typeof e.date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(e.date) &&
        typeof e.notes === "string" &&
        typeof e.bunting === "boolean";
      if (!ok) throw new Error(`${key}: malformed event ${JSON.stringify(e)}`);
    }
  }
}

const label = (e) => `${e.date} ${e.title}${e.notes ? ` (${e.notes})` : ""}`;
const keyOf = (e) => JSON.stringify([e.date, e.title, e.notes, e.bunting]);

function summarise(oldData, newData) {
  const lines = [
    `Automated refresh of \`workers/site/src/data/bank-holidays.json\` from ${FEED}.`,
    "",
    "| Division | Events | Runs to | Added | Removed |",
    "|---|---|---|---|---|",
  ];
  const details = [];
  for (const key of DIVISIONS) {
    const before = oldData?.[key]?.events ?? [];
    const after = newData[key].events;
    const beforeKeys = new Set(before.map(keyOf));
    const afterKeys = new Set(after.map(keyOf));
    const added = after.filter((e) => !beforeKeys.has(keyOf(e)));
    const removed = before.filter((e) => !afterKeys.has(keyOf(e)));
    const last = after.map((e) => e.date).sort().at(-1);
    lines.push(`| ${key} | ${before.length} → ${after.length} | ${last} | ${added.length} | ${removed.length} |`);
    for (const e of added) details.push(`- **${key}** added: ${label(e)}`);
    for (const e of removed) details.push(`- **${key}** removed: ${label(e)}`);
  }
  lines.push("");
  if (details.length) lines.push(...details);
  else lines.push("No events added or removed; the change is formatting or ordering only.");
  lines.push(
    "",
    "Removals of past dates are usually gov.uk trimming old years and are harmless. Check any removed future date before merging.",
  );
  return lines.join("\n") + "\n";
}

async function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

const res = await fetch(FEED, { headers: { accept: "application/json" } });
if (!res.ok) throw new Error(`${FEED} answered ${res.status}`);
const fresh = await res.text();
const newData = JSON.parse(fresh);
validate(newData);

const current = await readFile(TARGET, "utf8").catch(() => null);
if (current === fresh) {
  console.log("bank-holidays.json is already current");
  await setOutput("changed", "false");
} else {
  let oldData = null;
  try {
    oldData = current === null ? null : JSON.parse(current);
  } catch {
    // An unreadable old copy is replaced like any other; the summary just shows no "before".
  }
  await writeFile(TARGET, fresh);
  const summary = summarise(oldData, newData);
  console.log(summary);
  if (process.env.SUMMARY_PATH) await writeFile(process.env.SUMMARY_PATH, summary);
  await setOutput("changed", "true");
}
