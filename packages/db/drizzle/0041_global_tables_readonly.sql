-- Issue #316 (hard rule 2: default deny). 0002 granted the tenant role INSERT on two global
-- reference tables of the earlier tax product, `fx_rates` and `rule_packs`. They have no org and
-- no row-level security, so any session that could run SQL as `levyrail_app` (every tenant
-- route, an injected one included) could add a rate or a rule pack that every tenant reads.
-- The tenant role keeps SELECT, like the other global tables (`jurisdictions`,
-- `price_versions`, `price_tiers`, `model_limits`); a seed or an operator job inserts as the
-- owner. No grant is added; REVOKE of a privilege that is not held is a no-op, so it is safe to
-- run on a database where an earlier clean-up already did it.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON fx_rates, rule_packs FROM levyrail_app;
