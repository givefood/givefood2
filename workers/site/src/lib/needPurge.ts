import type { Context } from "hono";
import { getFoodbankSlugById } from "@givefood/db";
import { AGGREGATE_TAG, foodbankTag } from "@givefood/urls";
import type { AppEnv } from "../types";
import { dbSession } from "./session";

// Enqueues the cache purge for a change to one or more food banks' PUBLIC
// needs: their own pages (fb-<slug>) and the aggregates (fb-all: the
// homepage's "recently updated" panel, the site-wide RSS and GeoJSON, the
// API list endpoints). Every admin route that changes what a visitor sees
// of a need calls this -- the Publish/Unpublish buttons, the new-need and
// edit-need forms, delete, bulk delete and not-pertinent.
//
// IT USED TO LIVE ONLY ON THE PUBLISH BUTTON. A need typed into the new-need
// form with Published ticked (a list phoned or emailed in) purged nothing, so
// on 2026-12-04 Black Country's new list reached its own page -- the jobs
// Worker's translate-need purges fb-black-country after each translation --
// but not the homepage, which carries only fb-all, until an unrelated food
// bank edit purged fb-all half an hour later.
//
// Callers pass only the food banks whose public needs changed: an
// unpublished draft is invisible, and purging for one would flush a food
// bank's whole page set on every save in the review queue.
//
// waitUntil, and a swallowed error: the write has already happened, so a
// failed enqueue must not turn a successful save into an error page. The
// worst case is a stale page until the next purge or TTL.
export async function purgeNeedFoodbanks(c: Context<AppEnv>, foodbankIds: Iterable<number | null>): Promise<void> {
  const ids = [...new Set([...foodbankIds].filter((id): id is number => id !== null))];
  if (ids.length === 0) return;
  const db = dbSession(c);
  const tags = [AGGREGATE_TAG];
  for (const id of ids) {
    const slug = await getFoodbankSlugById(db, id);
    if (slug) tags.push(foodbankTag(slug));
  }
  c.executionCtx.waitUntil(
    c.env.PURGE_Q.send({ tags }).catch((err) => console.error("need: purge enqueue failed", err)),
  );
}
