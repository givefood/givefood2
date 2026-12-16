-- ================== 0031_foodbank_lookup_indexes.sql ======================
-- Indexes for per-food-bank and per-need lookups that were scanning
-- (December 2026). Additive only: no table, row or existing index changes.
--
-- Live D1 query insights, 7 days to 16 Dec 2026:
--
--   getArticlesByFoodbankId          26,414 calls   11,941 rows/call
--   needAdmin crawl item by need_id     354 calls  170,365 rows/call
--   needAdmin translation count         309 calls   19,696 rows/call
--
-- foodbankarticle had no index on foodbank_id, so one food bank's articles
-- came from walking the whole table's date index newest first and filtering.
-- (foodbank_id, published_date DESC) serves WHERE foodbank_id = ? ORDER BY
-- published_date DESC directly. DESC as in 0024: entries are
-- (foodbank_id, published_date DESC, rowid ASC), so tied dates keep the rowid
-- order they had.
--
-- crawlitem and foodbankchangetranslation had no index led by need_id (the
-- translation one is (language, need_id)).
--
-- The other heavy per-food-bank reads, of foodbankchange, needed no index:
-- change_foodbank_created_idx already fits them. They are fixed in the
-- queries instead (`+published`, see needs.ts).
CREATE INDEX article_foodbank_published_idx ON foodbankarticle(foodbank_id, published_date DESC);
CREATE INDEX crawlitem_need_idx ON crawlitem(need_id);
CREATE INDEX fct_need_idx ON foodbankchangetranslation(need_id);
