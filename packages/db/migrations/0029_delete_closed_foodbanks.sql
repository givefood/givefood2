-- ================= 0029_delete_closed_foodbanks.sql ========================
-- First of two steps that remove "closed" as a state a food bank can be in.
-- A food bank that stops running is now deleted, the same way the admin's
-- Delete button deletes one (and re-added if it ever comes back), so the
-- food banks still marked closed are deleted here, with everything the
-- admin delete takes with them (foodbankAdmin.ts deleteFoodbankCascade).
-- Orders are kept and unassigned, as that delete does.
--
-- This step changes no schema the running code reads, so it is safe to apply
-- before the code that stops reading is_closed is deployed: that code only
-- ever filtered these rows out. 0030 drops the columns afterwards.
--
-- Locations and donation points never had a closed state of their own: each
-- copied its food bank's (0028), so they go with their food bank.
--
-- The partial (latitude, longitude) indexes the nearest-N scans use are all
-- `WHERE is_closed = 0`, which the queries stop saying, so plain ones are
-- added here, before that code ships. 0030 drops the old ones.

DELETE FROM foodbankhit
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM foodbankchangeline
 WHERE need_id IN (SELECT id FROM foodbankchange
                    WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1));
DELETE FROM foodbankchangetranslation
 WHERE need_id IN (SELECT id FROM foodbankchange
                    WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1));
DELETE FROM foodbankchange
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM foodbanklocation
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM foodbankarticle
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM foodbanksubscriber
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM foodbankdonationpoint
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM foodbankdiscrepancy
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM charityyear
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM crawlitem
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM review_item
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
UPDATE orders SET foodbank_id = NULL
 WHERE foodbank_id IN (SELECT id FROM foodbank WHERE is_closed = 1);
DELETE FROM foodbank WHERE is_closed = 1;

CREATE INDEX IF NOT EXISTS foodbank_latlng_idx ON foodbank(latitude, longitude);
CREATE INDEX IF NOT EXISTS loc_latlng_idx      ON foodbanklocation(latitude, longitude);
CREATE INDEX IF NOT EXISTS loc_dp_latlng_idx   ON foodbanklocation(latitude, longitude) WHERE is_donation_point = 1;
CREATE INDEX IF NOT EXISTS dp_latlng_idx       ON foodbankdonationpoint(latitude, longitude);
