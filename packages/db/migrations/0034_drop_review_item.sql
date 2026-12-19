-- ==================== 0034_drop_review_item.sql ===========================
-- Drops the admin review queue's table (December 2026). The queue at
-- /admin/review/ (migration 0026) and the admin MCP that filed into it were
-- removed in PR #198, and nothing reads or writes review_item any more.
-- Dropping the table drops its two indexes with it.
DROP TABLE review_item;
