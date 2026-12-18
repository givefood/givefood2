// Per-isolate memo for small, rarely-changing, whole-table reads.
//
// WHY. December 2026 Server-Timing from real visitors: the site's uncached
// pages spend about 94 ms (p75) waiting on D1, and almost none of that is
// query work -- every public query runs in under a millisecond. It is round
// trips. The nearest-N searches (/needs/, /needs/at/<slug>/nearby/, the API
// searches, the MCP tools) each start with a round trip that fetches EVERY
// food bank's or location's coordinates (1,044 and 1,858 rows), about 12,000
// times a day, before they can rank anything. Those lists change when someone
// adds, moves or deletes a food bank in the admin, which is a few times a
// week.
//
// So one warm isolate reads each list once per TTL and ranks from memory
// after that. The same shape, and the same 5 minutes, as
// workers/site/src/middleware/slugRedirect.ts's redirect-map memo, which has
// been in production since September 2026.
//
// STALENESS IS BOUNDED AND HARMLESS. A food bank added in the admin reaches
// the searches within TTL_MS. A deleted one can still be RANKED for up to
// TTL_MS, but the callers hydrate the winners by id afterwards and already
// drop any id that comes back with no row (findLocations.ts's flatMap, github
// #48), so it simply is not shown. The public pages these feed are
// themselves edge-cached for a day, so 5 minutes is well inside what a
// visitor could see anyway.
//
// A FAILED READ IS NOT MEMOISED: the error propagates exactly as it did
// before, and the next request retries.
//
// Values are kept, not promises, so two cold requests racing in one isolate
// both read once rather than sharing a rejection. That costs at most one
// extra read per isolate per TTL, which is nothing.
//
// MODULE-LEVEL STATE OUTLIVES A TEST. vitest.setup.ts calls clearMemo()
// before every test, so a suite that seeds different rows per test sees its
// own rows.

export const MEMO_TTL_MS = 300_000;

const store = new Map<string, { at: number; value: unknown }>();

export async function memoised<T>(key: string, load: () => Promise<T>, ttlMs: number = MEMO_TTL_MS): Promise<T> {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await load();
  store.set(key, { at: Date.now(), value });
  return value;
}

export function clearMemo(): void {
  store.clear();
}
