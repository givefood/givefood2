import type { Context } from "hono";
import type { AppEnv } from "../types";

// cy/ga/gd only -- this app serves 4 languages total (PLAN.md §2.7.1), not
// Django's 21. packages/db/migrations/0006_need_translations.sql has the
// 19-vs-3 accounting.
const TRANSLATE_LANGUAGES = ["cy", "ga", "gd"] as const;

// The background work every published need gets, whichever of the three routes
// published it: the Publish button, the new-need form with Published ticked,
// and any save of the edit form that leaves the need published.
//
// Translation follows givefood/models/needs.py:305-317, where `do_translate =
// self.published` fires on every such save. Categorisation is ours (Dec 2026):
// Django left it to a person. The consumer skips a need that is already
// categorised, so re-publishing never overwrites a person's choices.
export async function enqueuePublishedNeedJobs(c: Context<AppEnv>, needId: number): Promise<void> {
  await c.env.JOBS_Q.sendBatch([
    { body: { type: "categorise-need", needId } },
    ...TRANSLATE_LANGUAGES.map((language) => ({ body: { type: "translate-need", needId, language } })),
  ]);
}
