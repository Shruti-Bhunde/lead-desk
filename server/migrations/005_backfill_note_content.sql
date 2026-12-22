-- Backfill note content missed by migration 003's inverted WHERE clause.
-- Existing non-null content values are preserved.
UPDATE notes SET content = body WHERE content IS NULL;
