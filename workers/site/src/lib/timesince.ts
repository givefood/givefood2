import { translate } from "@givefood/templates";
import { pyNow } from "@givefood/models";

// Port of django.utils.timesince.timesince() (English locale only, the
// only locale the JSON API ever serves -- see resolveLanguage.ts). Read
// directly from the installed Django source (django/utils/timesince.py) to
// port exactly, not paraphrased: calendar-aware year/month arithmetic (a
// year is genuinely 12 months, not 365.25 days), up to 2 adjacent units,
// singular/plural per unit, spaces within each unit replaced with U+00A0
// (avoid_wrapping) before joining with ", ".
const UNITS: Array<{ key: string; seconds: number; singular: string; plural: string }> = [
  { key: "year", seconds: 0, singular: "year", plural: "years" },
  { key: "month", seconds: 0, singular: "month", plural: "months" },
  { key: "week", seconds: 604800, singular: "week", plural: "weeks" },
  { key: "day", seconds: 86400, singular: "day", plural: "days" },
  { key: "hour", seconds: 3600, singular: "hour", plural: "hours" },
  { key: "minute", seconds: 60, singular: "minute", plural: "minutes" },
];
const CHUNK_SECONDS = [604800, 86400, 3600, 60]; // week, day, hour, minute -- matches Django's TIME_CHUNKS
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function unitText(count: number, unit: (typeof UNITS)[number]): string {
  const word = count === 1 ? unit.singular : unit.plural;
  return `${count} ${word}`; // avoid_wrapping: the one space in "N word" becomes U+00A0
}

// D1 timestamps are naive UTC text ("YYYY-MM-DD HH:MM:SS.ffffff" or with a
// "T"), matching PLAN.md §4.4/§7.4.6 -- Django itself runs with TZ=UTC when
// USE_TZ=False, so parsing as UTC and comparing against a Worker's `now`
// (also UTC; Workers have no other local timezone) reproduces the same
// naive-datetime arithmetic Django's timesince does.
function parseUtc(s: string): Date {
  const [datePart, rawTimePart] = s.split(/[ T]/);
  // A date-only value (no space, no "T" at all) is real: confirmed live
  // against production D1 data (a foodbank list page 500'd on it) -- some
  // stored dates genuinely have no time component. rawTimePart is then
  // undefined, not an empty string, so this can't be a `|| ""` default on
  // the split result itself; midnight is the only sane reading of "just a
  // date" anyway.
  //
  // A "Z" suffix (any app-written value: pyNow() always
  // appends one) has to come off the WHOLE time part before splitting on
  // "." -- left in place, it either contaminates the fractional-seconds
  // digits (padEnd/slice keep the "Z" character, Number() of it is NaN) or,
  // when there's no "." at all, contaminates the seconds field itself
  // ("00Z" as a Number is NaN). D1's own naive-format values (no "Z") are
  // untouched by this replace.
  const timePart = rawTimePart === undefined ? "00:00:00" : rawTimePart.replace(/Z$/, "");
  const [year, month, day] = (datePart as string).split("-").map(Number);
  const [hms, frac] = timePart.split(".");
  const [hour, minute, second] = (hms as string).split(":").map(Number);
  const millis = frac ? Math.floor(Number(frac.padEnd(6, "0").slice(0, 6)) / 1000) : 0;
  return new Date(Date.UTC(year as number, (month as number) - 1, day, hour, minute, second, millis));
}

export function timesince(dateInput: string | Date, now: Date = new Date()): string {
  const d = typeof dateInput === "string" ? parseUtc(dateInput) : dateInput;

  const sinceSeconds = Math.floor((now.getTime() - d.getTime()) / 1000);
  if (sinceSeconds <= 0) return unitText(0, UNITS[5] as (typeof UNITS)[number]);

  let totalMonths = (now.getUTCFullYear() - d.getUTCFullYear()) * 12 + (now.getUTCMonth() - d.getUTCMonth());
  const dTimeOfDay = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  const nowTimeOfDay = now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds();
  if (d.getUTCDate() > now.getUTCDate() || (d.getUTCDate() === now.getUTCDate() && dTimeOfDay > nowTimeOfDay)) {
    totalMonths -= 1;
  }
  const years = Math.floor(totalMonths / 12);
  const months = totalMonths - years * 12;

  let pivot: Date;
  if (years || months) {
    let pivotYear = d.getUTCFullYear() + years;
    let pivotMonth = d.getUTCMonth() + 1 + months; // 1-indexed, matching Django's d.month + months
    if (pivotMonth > 12) {
      pivotMonth -= 12;
      pivotYear += 1;
    }
    const pivotDay = Math.min(MONTH_DAYS[pivotMonth - 1] as number, d.getUTCDate());
    pivot = new Date(
      Date.UTC(pivotYear, pivotMonth - 1, pivotDay, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()),
    );
  } else {
    pivot = d;
  }

  let remainingSeconds = (now.getTime() - pivot.getTime()) / 1000;
  const partials = [years, months];
  for (const chunk of CHUNK_SECONDS) {
    const count = Math.floor(remainingSeconds / chunk);
    partials.push(count);
    remainingSeconds -= chunk * count;
  }

  const firstNonZero = partials.findIndex((v) => v !== 0);
  if (firstNonZero === -1) return unitText(0, UNITS[5] as (typeof UNITS)[number]);

  const result: string[] = [];
  const depth = 2;
  let i = firstNonZero;
  while (i < UNITS.length && result.length < depth) {
    const value = partials[i] as number;
    if (value === 0) break;
    result.push(unitText(value, UNITS[i] as (typeof UNITS)[number]));
    i += 1;
  }

  return result.join(", ");
}

// givefood/views.py's frag() "last-updated" branch:
//   timesince_text = timesince(Foodbank.objects.latest("modified").modified)
//   if timesince_text == "0 %s" % (_("minutes")):
//       frag_text = _("Under a minute ago")
//   else:
//       frag_text = "%s %s" % (timesince_text, _("ago"))
//
// Reuses the API's own timesince() above for the actual calendar math
// (same algorithm, not a second implementation) and wraps it with the
// two words this app's own .po catalogues DO carry translations for
// ("ago" / "Under a minute ago" -- both explicit _() calls in the Django
// view). The comparison against the literal English "0 minutes" is safe
// regardless of locale: timesince() itself is English-only by design (see
// its own header comment), so this never exposes an untranslated unit
// word to the page -- only the two wrapper words below are ever rendered,
// and those ARE properly localised.
//
// TRANSLATION GAP, documented not silently dropped: the unit words inside
// timesince()'s own output ("hour", "day", "week"...) are NOT in this
// app's catalogues -- Django's timesince() pulls those from Django's own
// bundled core translations, which were never part of what got extracted
// into packages/templates/locale/*/django.po. They render in English on
// every locale until/unless that catalogue gap is closed separately (out
// of scope for WP 4.4 -- a Django-core-translations import, not an app
// string). PLAN.md's own §10.4 also notes this field's "parity assertion
// is shape-only" -- the text is inherently time-varying between the
// moment two implementations compute it, so byte parity was never
// realistic regardless of translation completeness.
// Each "N unit" part goes through the catalogue on its own ("%(count)s day"
// / "%(count)s days"), then the joined parts through "%(time)s ago", so a
// language can put the number, the unit and "ago" in its own order. The
// space after the number stays a U+00A0, as in unitText().
const UNIT_MSGIDS: Record<string, [string, string]> = {
  year: ["%(count)s year", "%(count)s years"],
  month: ["%(count)s month", "%(count)s months"],
  week: ["%(count)s week", "%(count)s weeks"],
  day: ["%(count)s day", "%(count)s days"],
  hour: ["%(count)s hour", "%(count)s hours"],
  minute: ["%(count)s minute", "%(count)s minutes"],
};

function translatePart(part: string, catalogue: Record<string, string>): string {
  const m = /^(\d+)\u00A0(\w+?)s?$/.exec(part);
  const unit = m ? UNITS.find((u) => u.key === m[2]) : undefined;
  if (!m || !unit) return part;
  const count = Number(m[1]);
  const msgids = UNIT_MSGIDS[unit.key] as [string, string];
  return translate(catalogue, msgids[count === 1 ? 0 : 1], { count }).replace(/^(\d+) /, "$1\u00A0");
}

export function timesinceAgo(modifiedIso: string, now: Date, catalogue: Record<string, string>): string {
  const raw = timesince(modifiedIso, now);
  if (raw === "0\u00A0minutes") return translate(catalogue, "Under a minute ago");
  const time = raw
    .split(", ")
    .map((part) => translatePart(part, catalogue))
    .join(", ");
  return translate(catalogue, "%(time)s ago", { time });
}
