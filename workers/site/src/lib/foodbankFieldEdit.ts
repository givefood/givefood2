import { FOODBANK_NETWORKS, isValidEmail } from "./adminFormFields";

// One food bank field set to one value, outside the full edit form: the check
// page's Use button (routes/admin/useAi.ts) and the review queue's Accept
// (routes/admin/review.ts). Both write a value something else found, so both
// get the same per-field rules here rather than two copies drifting apart.
//
// The ten detail fields are gfadmin/views.py:1313-1360 foodbank_use_ai_detail's
// ALLOWED_FIELDS. `network` is the review queue's addition: a closed set of
// three, checked against the edit form's own options.
export const USE_AI_FIELDS = [
  "phone_number",
  "contact_email",
  "charity_number",
  "facebook_page",
  "bankuet_slug",
  "rss_url",
  "news_url",
  "donation_points_url",
  "locations_url",
  "contacts_url",
] as const;

export const REVIEWABLE_FIELDS = [...USE_AI_FIELDS, "network"] as const;
export type ReviewableField = (typeof REVIEWABLE_FIELDS)[number];

export const FIELD_LABELS: Record<ReviewableField, string> = {
  phone_number: "Phone",
  contact_email: "Email",
  charity_number: "Charity number",
  facebook_page: "Facebook",
  bankuet_slug: "Bankuet",
  rss_url: "RSS URL",
  news_url: "News URL",
  donation_points_url: "Donation points URL",
  locations_url: "Locations URL",
  contacts_url: "Contacts URL",
  network: "Network",
};

export const URL_FIELDS: ReadonlySet<string> = new Set(["rss_url", "news_url", "donation_points_url", "locations_url", "contacts_url"]);

export function isReviewableField(field: string): field is ReviewableField {
  return (REVIEWABLE_FIELDS as readonly string[]).includes(field);
}

function isValidUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export type FieldValueResult = { ok: true; value: string } | { ok: false; error: string };

// The value as it would be stored, or why it cannot be. An empty value clears
// the field, as the Use button always has.
export function cleanFieldValue(field: ReviewableField, raw: string): FieldValueResult {
  let value = raw;
  if (field === "phone_number" && value) value = value.replace(/\s+/g, "");
  if (field === "contact_email" && value && !isValidEmail(value)) return { ok: false, error: "Invalid email format" };
  if (URL_FIELDS.has(field) && value && !isValidUrl(value)) return { ok: false, error: "Invalid URL format" };
  if (field === "network" && value && !(FOODBANK_NETWORKS as readonly string[]).includes(value)) {
    return { ok: false, error: `Network must be one of ${FOODBANK_NETWORKS.join(", ")}` };
  }
  return { ok: true, value };
}

// Whether two values are the same for the purpose of "has this field moved on
// since Claude looked": trimmed, NULL and empty alike, and phone numbers
// without their spaces, which is how they are stored.
export function sameFieldValue(field: string, a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (v: string | null | undefined) => {
    const t = (v ?? "").trim();
    return field === "phone_number" ? t.replace(/\s+/g, "") : t;
  };
  return norm(a) === norm(b);
}
