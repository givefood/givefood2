-- ======================= 0035_placerefresh.sql =============================
-- When workers/jobs' place refresh last asked Google Places about a place:
-- its photo, opening hours (donation points only) and business status. One
-- row per refreshed food bank, location or donation point; no row means
-- never, and those go first.
--
-- A table of its own rather than a column on the three place tables, whose
-- rows are read with SELECT * into the public API, the dumps and the page
-- code. This is bookkeeping for one job and should not show up anywhere
-- else. No foreign keys, as everywhere here; a row left behind by a deleted
-- place is never matched again and costs nothing.
CREATE TABLE placerefresh (
  owner_table TEXT    NOT NULL,  -- 'foodbank' | 'foodbanklocation' | 'foodbankdonationpoint'
  owner_id    INTEGER NOT NULL,
  refreshed   TEXT    NOT NULL,  -- pyNow() text, compares as text
  PRIMARY KEY (owner_table, owner_id)
);
