-- ===================== 0030_drop_is_closed.sql =============================
-- Second step: drops is_closed from food banks, locations and donation
-- points. 0029 deleted every closed row, and nothing reads or writes the
-- column any more.
--
-- DEPLOY ORDER: apply 0029, deploy the code, then apply this. The code
-- before this change filters on is_closed everywhere, so it must not be
-- running when the column goes; the code after it no longer sets is_closed
-- on insert, so until this is applied a new food bank, location or donation
-- point would fail the column's NOT NULL.
--
-- The views are dropped and made again around the column drops, as 0027 and
-- 0028 do. foodbank_full's counts no longer need to leave closed rows out.

DROP INDEX IF EXISTS foodbank_closed_edited_idx;
DROP INDEX IF EXISTS foodbank_open_latlng_idx;
DROP INDEX IF EXISTS loc_open_latlng_idx;
DROP INDEX IF EXISTS loc_open_dp_latlng_idx;
DROP INDEX IF EXISTS dp_open_latlng_idx;

DROP VIEW IF EXISTS foodbank_full;
DROP VIEW IF EXISTS foodbanklocation_full;
DROP VIEW IF EXISTS foodbankdonationpoint_full;

ALTER TABLE foodbank DROP COLUMN is_closed;
ALTER TABLE foodbanklocation DROP COLUMN is_closed;
ALTER TABLE foodbankdonationpoint DROP COLUMN is_closed;

CREATE VIEW foodbank_full AS
  SELECT f.*,
         p.name       AS parliamentary_constituency_name,
         p.slug       AS parliamentary_constituency_slug,
         p.mp         AS mp,
         p.mp_party   AS mp_party,
         p.mp_parl_id AS mp_parl_id,
         (SELECT COUNT(*) FROM foodbanklocation l
           WHERE l.foodbank_id = f.id)      AS no_locations,
         (SELECT COUNT(*) FROM foodbankdonationpoint d
           WHERE d.foodbank_id = f.id)      AS no_donation_points
    FROM foodbank f
    LEFT JOIN parliamentaryconstituency p ON p.id = f.parliamentary_constituency_id;

CREATE VIEW foodbanklocation_full AS
  SELECT l.*,
         f.name          AS foodbank_name,
         f.slug          AS foodbank_slug,
         f.network       AS foodbank_network,
         f.phone_number  AS foodbank_phone_number,
         f.contact_email AS foodbank_email,
         p.name          AS parliamentary_constituency_name,
         p.slug          AS parliamentary_constituency_slug,
         p.mp            AS mp,
         p.mp_party      AS mp_party,
         p.mp_parl_id    AS mp_parl_id
    FROM foodbanklocation l
    LEFT JOIN foodbank f ON f.id = l.foodbank_id
    LEFT JOIN parliamentaryconstituency p ON p.id = l.parliamentary_constituency_id;

CREATE VIEW foodbankdonationpoint_full AS
  SELECT d.*,
         f.name       AS foodbank_name,
         f.slug       AS foodbank_slug,
         f.network    AS foodbank_network,
         p.name       AS parliamentary_constituency_name,
         p.slug       AS parliamentary_constituency_slug,
         p.mp         AS mp,
         p.mp_party   AS mp_party,
         p.mp_parl_id AS mp_parl_id
    FROM foodbankdonationpoint d
    LEFT JOIN foodbank f ON f.id = d.foodbank_id
    LEFT JOIN parliamentaryconstituency p ON p.id = d.parliamentary_constituency_id;
