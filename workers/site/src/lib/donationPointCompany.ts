import { slugify } from "@givefood/templates";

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
