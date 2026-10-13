-- Back the v1.6.0 compound delta-sync cursor with a covering index.
-- The pull query became:
--   WHERE username = ? AND (updated_at > ? OR (updated_at = ? AND id > ?))
--   ORDER BY updated_at ASC, id ASC
-- Extending the index to (username, updated_at, id) makes that a pure index range
-- scan with no separate id-sort, even when a single push stamps thousands of items
-- with the same updated_at (the large re-sync / password-change case). The old
-- 2-column index is a strict left-prefix of this one, so it becomes redundant.
CREATE INDEX IF NOT EXISTS idx_items_user_updated_id ON items(username, updated_at, id);
DROP INDEX IF EXISTS idx_items_user_updated;
