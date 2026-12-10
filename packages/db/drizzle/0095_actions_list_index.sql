-- The list of GET /v1/actions (api-spec §4.8): an org's actions by creation time, ties by id.
-- Ascending and read backwards, which is exactly ORDER BY created_at DESC, id DESC.
-- A plain CREATE INDEX: it blocks writes to actions while it builds. The table is small today,
-- and the migrator runs each file in a transaction, where CONCURRENTLY is not allowed.
CREATE INDEX "actions_org_created_idx" ON "actions" USING btree ("org_id","created_at","id");