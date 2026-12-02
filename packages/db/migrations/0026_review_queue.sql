-- ================== 0026_review_queue.sql ================================
-- The review queue behind /admin/review/ (December 2026).
--
-- Claude checks food banks against their live websites and other public
-- sources through the admin MCP, and files what it finds here: a proposed
-- change to one field, a flag for something it cannot settle itself (a
-- possible closure, a new location), or "nothing to change". It cannot write
-- to a food bank. Only the maintainer's Accept on /admin/review/ applies a
-- change, through the same validation as the check page's Use button.
--
-- One row per proposal. `old_value` is the value Claude saw when it looked:
-- Accept refuses to apply a change if the food bank no longer holds it, so an
-- edit made in the admin since then is never overwritten. The row is kept
-- after a decision, as the record of what was changed, when, and on what
-- evidence -- and so an accepted change can be undone.
--
--   kind     change | flag | none
--   status   pending | accepted | rejected | dismissed | stale | undone
--            `stale` = accepted, but the stored value had moved on, so it was
--            not applied.
CREATE TABLE review_item (
  id INTEGER PRIMARY KEY,
  foodbank_id INTEGER NOT NULL,
  batch TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('change', 'flag', 'none')),
  field TEXT,
  old_value TEXT,
  new_value TEXT,
  title TEXT NOT NULL,
  detail TEXT,
  source_url TEXT,
  evidence TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'dismissed', 'stale', 'undone')),
  created TEXT NOT NULL,
  decided TEXT,
  decided_by TEXT
);

-- The queue page asks "which food bank has the oldest pending item" and "what
-- is pending for this food bank"; the MCP asks "is this food bank already in
-- the queue". All three are answered from this index.
CREATE INDEX review_item_status_foodbank_idx ON review_item(status, foodbank_id, created);
CREATE INDEX review_item_foodbank_idx ON review_item(foodbank_id, created);
