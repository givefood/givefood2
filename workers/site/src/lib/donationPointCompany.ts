import { slugify } from "@givefood/templates";
import { DONATION_POINT_COMPANIES } from "./adminFormFields";

// github #89: the chain a donation point is at, for the apps' company icon
// (/static/img/co/{company_slug}.png).
//
// `company_slug` is slugify(company) with the templates' Django-faithful
// slugify, NOT the stored company_slug column. The public donation points
// page builds the icon path the same way (wfbn/foodbank/donationpoints.njk:
// `donation_point.company|slugify`), and it is the one of the two that
// always matches the icon files: in production the column agrees with it on
// every row that has one, but one open Sainsbury's (sainsburys-local-the-cut,
// last saved by Django in Sept 2025) has company set and company_slug NULL.
// @givefood/models' slugify would be wrong here: it hyphenates the
// apostrophe ("sainsbury-s"), and there is no sainsbury-s.png.
//
// Blank or whitespace-only company means "not at a chain", same as NULL:
// both fields are then null.
export function donationPointCompany(company: string | null | undefined): {
  company: string | null;
  company_slug: string | null;
} {
  if (!company?.trim()) return { company: null, company_slug: null };
  return { company, company_slug: slugify(company) };
}

function normaliseName(value: string): string {
  return value.replace(/[\u2018\u2019`]/g, "'").toLowerCase();
}

function companyPattern(company: string): RegExp {
  const body = normaliseName(company)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/'/g, "'?")
    .replace(/[- ]/g, "[- ]?");
  return new RegExp(`(?<![a-z])${body}(?![a-z])`);
}

const COMPANY_PATTERNS = DONATION_POINT_COMPANIES.map((company) => ({ company, pattern: companyPattern(company) }));

// The admin form's company <select> is filled in by admin.js's
// initCompanyAutoSelect() only when an "input" event fires on the name
// field, and only on an exact, case-sensitive substring. A name set any
// other way (autofill, a script, "Best-one", "Sainsburys") saved with no
// company: 12 chain-named donation points added in Dec 2026 had none.
// This is the server-side fallback for a blank company: the chain the
// name names, case-insensitively, as a whole word, with apostrophe,
// hyphen and space variants. The longest match wins, so a name holding
// two chains picks the more specific one. null when it names none.
export function companyFromName(name: string | null | undefined): string | null {
  if (!name) return null;
  const normalised = normaliseName(name);
  let best: string | null = null;
  for (const { company, pattern } of COMPANY_PATTERNS) {
    if (pattern.test(normalised) && (!best || company.length > best.length)) best = company;
  }
  return best;
}
