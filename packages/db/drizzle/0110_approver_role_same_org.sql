ALTER TABLE "approvals" ADD COLUMN "approver_role" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_approver_role_known" CHECK ("approvals"."approver_role" IN ('approver', 'admin', 'owner'));--> statement-breakpoint
-- ADR-017 slice 1b. Every row before this migration was decided by a user who could do
-- everything, so `approver_role` starts as `owner` (§2.7). From now on the insert trigger below
-- writes it.
--
-- §2.5: the parent exception of check_refs_same_org (0021) closes. Before it does, every
-- column that goes through the users branch is counted for rows that use the exception (a user
-- of another org, which can only be the row org's parent). If there is one, the migration stops:
-- no existing row is silently invalidated. Every row counts, a revoked key's too: stricter than
-- ADR-017 §5 item 1 ("live"), so a row is decided by a person, never assumed harmless. The columns are read from the catalog, so a column
-- added later is never missed.
DO $$
DECLARE
  r record;
  hit boolean;
BEGIN
  FOR r IN
    SELECT DISTINCT t.tgrelid::regclass AS tbl, split_part(a.arg, ':', 1) AS col
      FROM pg_catalog.pg_trigger t
      CROSS JOIN LATERAL unnest(string_to_array(encode(t.tgargs, 'escape'), '\000')) AS a(arg)
     WHERE t.tgfoid = 'public.check_refs_same_org'::regproc
       AND NOT t.tgisinternal
       AND split_part(a.arg, ':', 2) = 'users'
  LOOP
    -- Held until the migration commits, so no row that uses the exception can be inserted
    -- between this count and the replacement of the function below.
    EXECUTE format('LOCK TABLE %s IN SHARE MODE', r.tbl);
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM %s x JOIN public.users u ON u.id = x.%I WHERE u.org_id <> x.org_id)',
      r.tbl, r.col) INTO hit;
    IF hit THEN
      RAISE EXCEPTION '0110: %.% has a row that names a user of the parent org; decide it first (ADR-017 §2.5)',
        r.tbl, r.col USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
-- check_refs_same_org of 0021 without the parent branch: every reference, a user one
-- included, names a row of exactly the row's org. Same rights and search_path as reviewed (0026).
CREATE OR REPLACE FUNCTION check_refs_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  pair text;
  col text;
  tbl text;
  ref uuid;
  ref_org uuid;
BEGIN
  FOREACH pair IN ARRAY TG_ARGV LOOP
    col := split_part(pair, ':', 1);
    tbl := split_part(pair, ':', 2);
    ref := (to_jsonb(NEW) ->> col)::uuid;
    CONTINUE WHEN ref IS NULL;
    ref_org := org_of(tbl::regclass, ref);
    IF ref_org IS DISTINCT FROM NEW.org_id THEN
      PERFORM reject_cross_org(col);
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- §2.6: an approval needs an approver who is a user of exactly the approval's org (the same-org
-- trigger above has checked that) with an allowed role. The users row is taken FOR SHARE, so a
-- concurrent role change waits for the decision, or the decision waits for the change and then
-- reads the new role. Allow-list only: a role added later is refused until a decision adds it.
-- The role is stored on the approval, whatever the caller passed. DEFINER: FOR SHARE needs a
-- right on `users` that the runtime role does not have. Named to run after approvals_same_org.
CREATE FUNCTION check_approver_role() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r text;
BEGIN
  -- The org's erasure gate before the users row (ADR-017a: the gate is always the first lock).
  -- Erasure takes the gate and then updates users rows (erasure_redact); a decision that held
  -- the row and then met the gate on a later guarded write (its action_events row) would
  -- deadlock with it. The result is not read here: the guarded writes refuse an erased org.
  PERFORM public.erasure_pass(NEW.org_id);
  SELECT u.role INTO r FROM public.users u
   WHERE u.id = NEW.approver_user_id AND u.org_id = NEW.org_id
   FOR SHARE;
  IF r IS NULL OR r NOT IN ('owner', 'admin', 'approver') THEN
    RAISE EXCEPTION 'approvals: the approver''s role may not decide in this org'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.approver_role := r;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_approver_role() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER approvals_tenant_role BEFORE INSERT ON "approvals"
  FOR EACH ROW EXECUTE FUNCTION check_approver_role();
