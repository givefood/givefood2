-- ==================== 0027_normalise_constituency.sql ======================
-- Removes the copies of ParliamentaryConstituency fields that food banks,
-- locations and donation points each kept: the constituency's name and slug,
-- and its MP's name, party and member id. Same reasoning, and the same
-- view-based shape, as 0019_drop_foodbank_cache.sql: a copy left over from
-- the original App Engine datastore, refreshed only when the CHILD was saved.
--
-- WHY, CONCRETELY. Nothing in the Workers port ever refreshed the copies, and
-- the admin constituency form edits only the constituency row. Measured
-- against production on 2026-12-10, before a one-off re-copy: 787 of 1,022
-- open food banks, 1,437 locations and 4,790 donation points still named
-- their pre-July-2024 MP (Hillingdon: Boris Johnson), and every API 1/2,
-- MCP and CSV dump response carried those values. Reading through a join
-- means a constituency edit is the only edit there is.
--
-- `parliamentary_constituency_id` STAYS: it is the foreign key the views
-- join on, and the constituency pages filter by it. It gains an index on
-- each table; the old indexes were on the slug copy, which nothing filters
-- by any more (the constituency pages already filter by id).
--
-- The output column names of the views are unchanged, so the readers -- the
-- API serialisers, templates, dumps, MCP -- need no change beyond reading
-- from a view instead of a base table.

DROP VIEW IF EXISTS foodbanklocation_full;
DROP VIEW IF EXISTS foodbankdonationpoint_full;
DROP VIEW IF EXISTS foodbank_full;

DROP INDEX IF EXISTS foodbank_parlcon_slug_idx;
DROP INDEX IF EXISTS loc_parlcon_slug_idx;
DROP INDEX IF EXISTS dp_parlcon_slug_idx;

ALTER TABLE foodbank DROP COLUMN parliamentary_constituency_name;
ALTER TABLE foodbank DROP COLUMN parliamentary_constituency_slug;
ALTER TABLE foodbank DROP COLUMN mp;
ALTER TABLE foodbank DROP COLUMN mp_party;
ALTER TABLE foodbank DROP COLUMN mp_parl_id;

ALTER TABLE foodbanklocation DROP COLUMN parliamentary_constituency_name;
ALTER TABLE foodbanklocation DROP COLUMN parliamentary_constituency_slug;
ALTER TABLE foodbanklocation DROP COLUMN mp;
ALTER TABLE foodbanklocation DROP COLUMN mp_party;
ALTER TABLE foodbanklocation DROP COLUMN mp_parl_id;

ALTER TABLE foodbankdonationpoint DROP COLUMN parliamentary_constituency_name;
ALTER TABLE foodbankdonationpoint DROP COLUMN parliamentary_constituency_slug;
ALTER TABLE foodbankdonationpoint DROP COLUMN mp;
ALTER TABLE foodbankdonationpoint DROP COLUMN mp_party;
ALTER TABLE foodbankdonationpoint DROP COLUMN mp_parl_id;

CREATE INDEX foodbank_parlcon_id_idx ON foodbank(parliamentary_constituency_id);
CREATE INDEX loc_parlcon_id_idx      ON foodbanklocation(parliamentary_constituency_id);
CREATE INDEX dp_parlcon_id_idx       ON foodbankdonationpoint(parliamentary_constituency_id);

-- LEFT JOIN, as in 0019: a row with no constituency (Jersey, Guernsey, the
-- Isle of Man, or one not yet geocoded) keeps its row with NULLs, exactly
-- as the copied columns read before.
CREATE VIEW foodbank_full AS
  SELECT f.*,
         p.name       AS parliamentary_constituency_name,
         p.slug       AS parliamentary_constituency_slug,
         p.mp         AS mp,
         p.mp_party   AS mp_party,
         p.mp_parl_id AS mp_parl_id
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
