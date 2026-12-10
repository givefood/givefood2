-- ============ 0028_normalise_counts_bounds_need_lines.sql ===================
-- Four more copies, after 0019 (food bank fields on children) and 0027
-- (constituency fields). Like those, each is something Django's save()
-- recomputed from other rows and the Workers port never did, so each has
-- been frozen since the August 2026 launch. Measured against production on
-- 2026-12-10:
--
-- 1. foodbank.no_locations / no_donation_points -- counts of the food bank's
--    locations and donation points. 25 and 181 of 1,022 open food banks were
--    wrong, and the six food banks created since launch had a NULL donation
--    point count. They gate the Locations / Donation points tabs and 404 those
--    pages, so /needs/at/pontypridd/locations/ and
--    /needs/at/ballymena-north/locations/ were 404ing over real locations.
--    Now computed in foodbank_full, counting OPEN rows, from the existing
--    (foodbank_id, slug) indexes. Same column names, so readers of the view
--    are unchanged.
--
-- 2. foodbank.bounds_north/south/east/west and footprint -- the box around
--    the food bank's own pin plus its open locations and donation points, and
--    that box's area. 36 of 1,016 boxes no longer matched the pins, and the
--    six newest food banks had none. Worked out at read time instead (a
--    MIN/MAX over a handful of rows); footprint is only read by the dumps.
--
-- 3. NOT A DROP: foodbanklocation.is_closed / foodbankdonationpoint.is_closed
--    stay, for the reason 0019 gives (the hottest queries filter on them with
--    partial indexes). They have no edit field of their own; the food bank
--    edit now copies its is_closed down. This re-syncs the one row that had
--    drifted (a donation point still open under a closed food bank).
--
-- 4. foodbankchangeline.foodbank_id / foodbankchangetranslation.foodbank_id --
--    copies of the need's food bank. Moving a need to another food bank left
--    them pointing at the old one, and nothing read the translation copy at
--    all. Readers now join through foodbankchange. Deleting a need also left
--    its lines and translations behind: 17 orphaned lines and 25 orphaned
--    translations are deleted here, and need deletes now take them too.

UPDATE foodbanklocation SET is_closed = 1
 WHERE is_closed = 0 AND foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
UPDATE foodbankdonationpoint SET is_closed = 1
 WHERE is_closed = 0 AND foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);

DELETE FROM foodbankchangeline
 WHERE NOT EXISTS (SELECT 1 FROM foodbankchange c WHERE c.id = foodbankchangeline.need_id);
DELETE FROM foodbankchangetranslation
 WHERE NOT EXISTS (SELECT 1 FROM foodbankchange c WHERE c.id = foodbankchangetranslation.need_id);

DROP VIEW IF EXISTS foodbank_full;

ALTER TABLE foodbank DROP COLUMN no_locations;
ALTER TABLE foodbank DROP COLUMN no_donation_points;
ALTER TABLE foodbank DROP COLUMN bounds_north;
ALTER TABLE foodbank DROP COLUMN bounds_south;
ALTER TABLE foodbank DROP COLUMN bounds_east;
ALTER TABLE foodbank DROP COLUMN bounds_west;
ALTER TABLE foodbank DROP COLUMN footprint;

ALTER TABLE foodbankchangeline DROP COLUMN foodbank_id;
ALTER TABLE foodbankchangetranslation DROP COLUMN foodbank_id;

CREATE VIEW foodbank_full AS
  SELECT f.*,
         p.name       AS parliamentary_constituency_name,
         p.slug       AS parliamentary_constituency_slug,
         p.mp         AS mp,
         p.mp_party   AS mp_party,
         p.mp_parl_id AS mp_parl_id,
         (SELECT COUNT(*) FROM foodbanklocation l
           WHERE l.foodbank_id = f.id AND l.is_closed = 0)      AS no_locations,
         (SELECT COUNT(*) FROM foodbankdonationpoint d
           WHERE d.foodbank_id = f.id AND d.is_closed = 0)      AS no_donation_points
    FROM foodbank f
    LEFT JOIN parliamentaryconstituency p ON p.id = f.parliamentary_constituency_id;
