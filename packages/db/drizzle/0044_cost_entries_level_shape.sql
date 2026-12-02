-- LEV-014, issue #283 (C3): a stored cost_entries.level always fits the token of the public
-- receipt contract (docs/api-spec-v1.md §4.9). Nothing writes a level yet (the reconciliation
-- write path is not built), so no existing row can fail the new constraint.
ALTER TABLE "cost_entries" ADD CONSTRAINT "cost_entries_level_shape" CHECK ("cost_entries"."level" IS NULL OR "cost_entries"."level" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');