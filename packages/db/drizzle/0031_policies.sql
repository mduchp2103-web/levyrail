-- LEV-012 slice S2 (ADR-008 §2.1–§2.4; docs/lev-012/spec.md §4): policy versions and the policy
-- decision of an action. No route and no evaluation here: the database stores immutable versions
-- and makes a recorded decision agree with the authorization axis.
-- * policies: the version is assigned by the database from policy_heads, a per-org counter no
--   runtime role can touch; a tenant writes only its own org's policy (an agency reads its
--   clients' policies and writes none); rows never change.
-- * actions.policy_version / policy_decision: set at insert, immutable (guard_actions lists the
--   columns that may change, and these are not among them). ALLOW or DENY always names a version
--   that exists for exactly that org (composite foreign key), and a new action names the org's
--   CURRENT version, or none when the org has no policy. Existing rows: no policy,
--   REQUIRE_APPROVAL (constant default, catalogue only).
-- * ALLOW and DENY are settled in the transaction that creates the action (ADR-008 §2.2): at
--   commit an ALLOW action is no longer PENDING and a DENY action is DENIED.
-- * Scopes policies:write and kill_switch:write belong to a person, like approvals:decide.
CREATE TABLE "policies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"document" jsonb NOT NULL,
	"document_hash" text NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policies_org_id_version_key" UNIQUE("org_id","version"),
	CONSTRAINT "policies_version_positive" CHECK ("policies"."version" >= 1),
	CONSTRAINT "policies_document_object" CHECK (jsonb_typeof("policies"."document") = 'object'),
	CONSTRAINT "policies_document_size" CHECK (pg_column_size("policies"."document") <= 131072),
	CONSTRAINT "policies_document_hash_sha256" CHECK ("policies"."document_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "policy_heads" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "policy_heads_version_positive" CHECK ("policy_heads"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_decide_needs_user";--> statement-breakpoint
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_scopes_known";--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "policy_version" integer;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "policy_decision" text DEFAULT 'REQUIRE_APPROVAL' NOT NULL;--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_heads" ADD CONSTRAINT "policy_heads_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_policy_version_fk" FOREIGN KEY ("org_id","policy_version") REFERENCES "public"."policies"("org_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_policy_decision_known" CHECK ("actions"."policy_decision" IN ('ALLOW', 'DENY', 'REQUIRE_APPROVAL'));--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_policy_decision_needs_version" CHECK ("actions"."policy_version" IS NOT NULL OR "actions"."policy_decision" = 'REQUIRE_APPROVAL');--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_decide_needs_user" CHECK (NOT ("api_keys"."scopes" && ARRAY['approvals:decide', 'policies:write', 'kill_switch:write']::text[]) OR "api_keys"."user_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_scopes_known" CHECK (cardinality("api_keys"."scopes") > 0 AND "api_keys"."scopes" <@ ARRAY['quotes:write', 'quotes:bind', 'events:write', 'connectors:write', 'receipts:read', 'settings:write', 'workflows:write', 'actions:write', 'actions:read', 'approvals:decide', 'policies:write', 'kill_switch:write']::text[]);
--> statement-breakpoint
REVOKE ALL ON "policies", "policy_heads" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "policy_heads" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER policy_heads_no_truncate BEFORE TRUNCATE ON "policy_heads"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
GRANT SELECT, INSERT ON "policies" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "policies" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY policies_read ON "policies" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY policies_write ON "policies" FOR INSERT TO levyrail_app
  WITH CHECK (org_id = app_current_org_id());
--> statement-breakpoint
CREATE TRIGGER policies_append_only BEFORE UPDATE OR DELETE ON "policies"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER policies_no_truncate BEFORE TRUNCATE ON "policies"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Row-level security is checked after BEFORE triggers. An app session writing another org's
-- policy (an agency for its client included) is refused first, with the error row-level security
-- would give, before any trigger takes that org's lock or reads its rows (pattern of 0019).
CREATE FUNCTION check_policy_own_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.current_setting('role') = 'levyrail_app'
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user
                   AND NOT r.rolsuper AND NOT r.rolbypassrls
                   AND pg_catalog.pg_has_role(session_user, 'levyrail_app', 'MEMBER')))
     AND NEW.org_id IS DISTINCT FROM public.app_current_org_id() THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- "0_own_org" sorts before every other trigger name on this table, so it fires first.
CREATE TRIGGER policies_0_own_org BEFORE INSERT ON "policies"
  FOR EACH ROW EXECUTE FUNCTION check_policy_own_org();
--> statement-breakpoint
-- The author is a user of exactly this org (strict and NULL-safe: not the agency exception of
-- check_refs_same_org). Then the version, whatever the caller supplied: the org's counter in
-- policy_heads, incremented under its row lock. Only this function writes that table, so no
-- tenant can hold the lock and stall another org's publish (independent review of this
-- migration; an advisory lock is takeable by anyone, 0027). Concurrent publishes queue in READ
-- COMMITTED and fail with a serialization error (40001) under REPEATABLE READ or SERIALIZABLE.
CREATE FUNCTION stamp_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.created_by_user_id)
       IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('created_by_user_id');
  END IF;
  INSERT INTO public.policy_heads AS h (org_id, version) VALUES (NEW.org_id, 1)
    ON CONFLICT (org_id) DO UPDATE SET version = h.version + 1
    RETURNING h.version INTO NEW.version;
  NEW.created_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER policies_stamp BEFORE INSERT ON "policies"
  FOR EACH ROW EXECUTE FUNCTION stamp_policy();
--> statement-breakpoint
-- A new action is decided by the org's current policy version (ADR-008 §2.2 "the active version
-- at that moment"): policy_version equals the org's head, and is null exactly when the org has no
-- policy. A stale or cached version cannot decide, and "no policy" cannot be claimed once one
-- exists. An app session is refused first for an org it cannot see, with the row-level-security
-- error, so the check tells nothing about another tenant's policy.
CREATE FUNCTION check_action_policy_current() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.current_setting('role') = 'levyrail_app'
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user
                   AND NOT r.rolsuper AND NOT r.rolbypassrls
                   AND pg_catalog.pg_has_role(session_user, 'levyrail_app', 'MEMBER')))
     AND public.app_org_visible(NEW.org_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.policy_version IS DISTINCT FROM
       (SELECT h.version FROM public.policy_heads h WHERE h.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'actions: policy_version is not the current policy version of the organization'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_policy_current BEFORE INSERT ON "actions"
  FOR EACH ROW EXECUTE FUNCTION check_action_policy_current();
--> statement-breakpoint
-- ALLOW and DENY never wait: checked at commit of the transaction that inserted the action.
CREATE FUNCTION check_action_policy_resolved() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s text;
BEGIN
  IF NEW.policy_decision = 'REQUIRE_APPROVAL' THEN RETURN NULL; END IF;
  SELECT a.authorization_status INTO s FROM public.actions a WHERE a.id = NEW.id;
  IF ((NEW.policy_decision = 'ALLOW' AND s <> 'PENDING')
      OR (NEW.policy_decision = 'DENY' AND s = 'DENIED')) IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: policy decision % is not settled in the transaction that created it (authorization %)',
      NEW.id, NEW.policy_decision, s USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER actions_policy_resolved AFTER INSERT ON "actions"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_action_policy_resolved();
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_policy_own_org(), stamp_policy(), check_action_policy_current(),
  check_action_policy_resolved() FROM PUBLIC;
--> statement-breakpoint
-- An approval row only for an action that needs one: ALLOW is authorized by its policy, DENY is
-- final. (0013's checks unchanged; search_path with pg_temp last, 0026.)
CREATE OR REPLACE FUNCTION check_approval() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE a public.actions%ROWTYPE;
BEGIN
  SELECT * INTO a FROM public.actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('action_id'); END IF;
  IF a.authorization_status <> 'PENDING' THEN
    RAISE EXCEPTION 'approval: action % is %, not PENDING', a.id, a.authorization_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF a.policy_decision IS DISTINCT FROM 'REQUIRE_APPROVAL' THEN
    RAISE EXCEPTION 'approval: the policy decided % for action %; no approval applies', a.policy_decision, a.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.snapshot_hash <> a.snapshot_hash THEN
    RAISE EXCEPTION 'approval: the decision was made on another snapshot than action %', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- Evidence of an authorization event at commit (replaces the AUTHORIZED rule of 0013):
--   → AUTHORIZED, source 'policy': the action's decision is ALLOW, the actor is the system, and
--     it is the action's first authorization event (PENDING →);
--   → AUTHORIZED, any other source: the decision is REQUIRE_APPROVAL and an approve row exists on
--     the action's snapshot hash (as before);
--   → DENIED: source 'policy', actor system, and the decision is DENY;
--   PENDING → anything, for an ALLOW or DENY action: only its decision (AUTHORIZED or DENIED).
-- The QUEUED rule is unchanged. A NULL anywhere refuses.
CREATE OR REPLACE FUNCTION check_action_event_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
  ok boolean;
BEGIN
  IF NEW.axis = 'authorization' THEN
    SELECT * INTO a FROM public.actions WHERE id = NEW.action_id;
    -- The first step of a decided action is the policy's: ALLOW → AUTHORIZED, DENY → DENIED.
    -- It cannot end REJECTED, CANCELLED or EXPIRED in place of its decision.
    IF NEW.from_status = 'PENDING' AND a.policy_decision IS DISTINCT FROM 'REQUIRE_APPROVAL'
       AND ((a.policy_decision = 'ALLOW' AND NEW.to_status = 'AUTHORIZED')
            OR (a.policy_decision = 'DENY' AND NEW.to_status = 'DENIED')) IS NOT TRUE THEN
      RAISE EXCEPTION 'action %: % (source %) without its evidence: policy decision %',
        NEW.action_id, NEW.to_status, NEW.source, a.policy_decision
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.axis = 'authorization' AND NEW.to_status IN ('AUTHORIZED', 'DENIED') THEN
    IF NEW.to_status = 'DENIED' THEN
      ok := NEW.source = 'policy' AND NEW.actor_kind = 'system' AND a.policy_decision = 'DENY';
    ELSIF NEW.source = 'policy' THEN
      ok := a.policy_decision = 'ALLOW' AND NEW.actor_kind = 'system' AND NEW.from_status = 'PENDING'
        AND NOT EXISTS (SELECT 1 FROM public.action_events e
                        WHERE e.action_id = NEW.action_id AND e.axis = 'authorization' AND e.seq < NEW.seq);
    ELSE
      -- The message of 0013 is kept for the case 0013 knew.
      IF NOT EXISTS (
           SELECT 1 FROM public.approvals p
           WHERE p.action_id = NEW.action_id AND p.decision = 'approve' AND p.snapshot_hash = a.snapshot_hash) THEN
        RAISE EXCEPTION 'action %: AUTHORIZED without an approve decision on its snapshot', NEW.action_id
          USING ERRCODE = 'check_violation';
      END IF;
      ok := a.policy_decision = 'REQUIRE_APPROVAL';
    END IF;
    IF ok IS NOT TRUE THEN
      RAISE EXCEPTION 'action %: % (source %) without its evidence: policy decision %',
        NEW.action_id, NEW.to_status, NEW.source, a.policy_decision
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- Judged on the state at commit: if the action is still QUEUED, a runnable (queued or
  -- claimed) dispatch job must exist; a job cancelled in the same transaction does not count.
  IF NEW.axis = 'execution' AND NEW.to_status = 'QUEUED'
     AND (SELECT x.execution_status FROM public.actions x WHERE x.id = NEW.action_id) = 'QUEUED'
     AND NOT EXISTS (
       SELECT 1 FROM public.jobs j WHERE j.action_id = NEW.action_id AND j.kind = 'dispatch'
         AND j.status IN ('queued', 'claimed')) THEN
    RAISE EXCEPTION 'action %: QUEUED without a runnable dispatch job', NEW.action_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
