import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { ITEM_CATEGORIES } from "../../lib/itemCategories";
import { apiResponse, SECONDS_IN_DAY } from "../../lib/apiResponse";

// GET /items/ (github #81) -- new, with no Django original: the item
// categories /locations/search/?item= accepts, in display order, so the
// apps' "By item" picker follows the site rather than shipping its own copy
// of the list. The same 49 names, in the same order, as the website's
// /needs/ "by item" dropdown -- both read lib/itemCategories.ts.
//
// A list of plain strings, not objects: a category IS its name (the `item`
// parameter takes exactly these strings), so there is nothing else to say
// about one yet.
export const api2ItemsApp = new Hono<AppEnv>();

api2ItemsApp.get("/items/", (c) => {
  const format = c.req.query("format") ?? "json";
  // A day, like the other endpoints whose data only changes with a deploy
  // or a rare edit; the list changes only with a code change.
  return apiResponse([...ITEM_CATEGORIES], "items", format, SECONDS_IN_DAY);
});
