import { fullNameFoodbank } from "@givefood/models";

// github #96: `full_name` / `foodbank_full_name` on API 2, the food bank's
// display name ("Camden Foodbank") for the iOS and Android apps, so they don't
// copy fullNameFoodbank()'s rules and its DONT_APPEND_FOOD_BANK list.
//
// Null-safe because most of these names come through a view's LEFT JOIN
// (foodbankchange_full, foodbanklocation_full, foodbankdonationpoint_full):
// a row whose food bank is gone has a NULL name, typed `string` or not, and
// fullNameFoodbank(null) would publish "null Foodbank". A missing name stays
// null, like the `name` beside it.
export function foodbankFullName(name: string | null | undefined): string | null {
  return name == null ? null : fullNameFoodbank(name);
}
