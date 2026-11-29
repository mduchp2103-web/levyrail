-- LEV-012 S1 (ADR-006 §2.1, §2.6, §2.7; ADR-007 §2.1, §2.8; docs/lev-012/spec.md §3).
-- Generic actions: the database checks the FORMAT of an action type and of a verification check;
-- the lists live in code registries. `target_kind` names the shape of the target binding
-- (cms_post: workflow + the four CMS columns; generic: none of the four). `execution_mode` and
-- `evidence_level` exist from the first version. Existing rows are untouched by the column
-- additions (constant defaults live in the catalogue); the defaults stay, so every existing
-- insert keeps producing a managed cms_post row, and a generic row must say so explicitly.
ALTER TABLE "actions" DROP CONSTRAINT "actions_type_known";--> statement-breakpoint
ALTER TABLE "verification_results" DROP CONSTRAINT "verification_results_check_known";--> statement-breakpoint
ALTER TABLE "actions" ALTER COLUMN "workflow_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ALTER COLUMN "site_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ALTER COLUMN "post_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ALTER COLUMN "draft_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ALTER COLUMN "source_draft_digest" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "target_kind" text DEFAULT 'cms_post' NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "execution_mode" text DEFAULT 'managed' NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "evidence_level" text;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_type_format" CHECK ("actions"."type" ~ '^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$');--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_target_kind_known" CHECK ("actions"."target_kind" IN ('cms_post', 'generic'));--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_execution_mode_known" CHECK ("actions"."execution_mode" IN ('managed', 'delegated'));--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_evidence_level_known" CHECK ("actions"."evidence_level" IN ('self_reported', 'observed', 'verified'));--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_target_shape" CHECK (CASE "actions"."target_kind"
        WHEN 'cms_post' THEN num_nulls("actions"."workflow_id", "actions"."site_id", "actions"."post_id", "actions"."draft_version", "actions"."source_draft_digest") = 0
        WHEN 'generic' THEN num_nonnulls("actions"."site_id", "actions"."post_id", "actions"."draft_version", "actions"."source_draft_digest") = 0
        ELSE false END);--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_cms_post_managed" CHECK ("actions"."target_kind" <> 'cms_post' OR "actions"."execution_mode" = 'managed');--> statement-breakpoint
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_check_format" CHECK ("verification_results"."check" ~ '^[a-z][a-z0-9_]{0,63}$');
--> statement-breakpoint
-- ADR-007 §2.8: the evidence level of an action, from its verification status, its execution
-- status and the source of the event that set that execution status. First rule that applies;
-- an unknown source gives NULL (the lowest), never a higher level.
-- `verified` is about an executed effect: without execution SUCCEEDED a VERIFIED status does not
-- give it (C4 review of #183; the verification axis itself has no such precondition, issue #193).
CREATE FUNCTION action_evidence_level(p_verification text, p_execution text, p_outcome_source text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN p_verification = 'VERIFIED' AND p_execution = 'SUCCEEDED' THEN 'verified'
    WHEN p_execution IN ('SUCCEEDED', 'FAILED') AND p_outcome_source IN ('dispatch', 'reconcile') THEN 'observed'
    WHEN p_execution IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') AND p_outcome_source IN ('report', 'operator') THEN 'self_reported'
    ELSE NULL END
$$;
--> statement-breakpoint
-- guard_actions (0013) + evidence_level: NULL on insert, and afterwards changed only by the event
-- trigger, like the status columns. target_kind and execution_mode are immutable like the rest.
-- The session flag is no longer a permission by itself (docs/escapes.md, pattern of #145): anyone
-- who can run SQL can set it. An update passes only from inside a trigger (pg_trigger_depth() > 1:
-- this guard runs one level below apply_action_event) and only for the action that trigger named
-- in the flag.
CREATE OR REPLACE FUNCTION guard_actions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.authorization_status <> 'PENDING' OR NEW.execution_status <> 'NOT_STARTED'
       OR NEW.verification_status <> 'NOT_CHECKED' OR NEW.closed_at IS NOT NULL
       OR NEW.evidence_level IS NOT NULL THEN
      RAISE EXCEPTION 'actions: a new action starts PENDING / NOT_STARTED / NOT_CHECKED with no evidence level'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' OR pg_trigger_depth() < 2
     OR current_setting('levyrail.action_apply', true) IS DISTINCT FROM OLD.id::text
     OR (to_jsonb(NEW) - ARRAY['authorization_status', 'execution_status', 'verification_status', 'closed_at', 'evidence_level'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['authorization_status', 'execution_status', 'verification_status', 'closed_at', 'evidence_level'])
     OR (OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at) THEN
    RAISE EXCEPTION 'actions: state changes only through action_events'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- apply_action_event (0014, transitions unchanged) + evidence_level derived on every event.
CREATE OR REPLACE FUNCTION apply_action_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  a actions%ROWTYPE;
  cur text;
  ok boolean;
  auth text;
  exec text;
  ver text;
  outcome_source text;
BEGIN
  SELECT * INTO a FROM actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('action_id'); END IF;
  cur := CASE NEW.axis WHEN 'authorization' THEN a.authorization_status
                       WHEN 'execution' THEN a.execution_status
                       ELSE a.verification_status END;
  IF NEW.from_status IS DISTINCT FROM cur THEN
    RAISE EXCEPTION 'action %: % is %, not %', a.id, NEW.axis, cur, NEW.from_status
      USING ERRCODE = 'serialization_failure';
  END IF;
  IF a.closed_at IS NOT NULL AND NEW.axis <> 'verification' THEN
    RAISE EXCEPTION 'action %: closed; only verification events may follow', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  ok := CASE NEW.axis
    WHEN 'authorization' THEN
      (cur = 'PENDING' AND NEW.to_status IN ('AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED'))
      OR (cur = 'AUTHORIZED' AND NEW.to_status IN ('INVALIDATED', 'CANCELLED', 'EXPIRED')
          AND a.execution_status IN ('NOT_STARTED', 'QUEUED'))
    WHEN 'execution' THEN
      -- Only a cms_post action can be queued for dispatch. A generic action stays NOT_STARTED
      -- until the delegated transitions exist (ADR-007 §2.3, slice S4): fail closed.
      (cur = 'NOT_STARTED' AND NEW.to_status = 'QUEUED' AND a.authorization_status = 'AUTHORIZED'
          AND a.target_kind = 'cms_post')
      OR (cur = 'QUEUED' AND NEW.to_status = 'NOT_STARTED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'DISPATCHING' AND a.authorization_status = 'AUTHORIZED')
      OR (cur = 'DISPATCHING' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN'))
      -- ADR-001c §1: UNKNOWN → SUCCEEDED only by reconciliation (a read-back proving the
      -- publish); UNKNOWN → FAILED only by a recorded operator decision of a user of this org,
      -- with reason confirmed_not_written and the decision's note and evidence in data.
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'SUCCEEDED' AND NEW.source = 'reconcile')
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'FAILED' AND NEW.source = 'operator'
          AND NEW.actor_kind = 'user' AND NEW.actor_id IS NOT NULL
          AND coalesce(NEW.reason, '') = 'confirmed_not_written'
          AND coalesce(NEW.data->>'note', '') <> ''
          AND coalesce(jsonb_typeof(NEW.data->'evidence'), 'null') IN ('object', 'array', 'string')
          AND coalesce(NEW.data->'evidence', 'null'::jsonb) NOT IN ('{}'::jsonb, '[]'::jsonb, '""'::jsonb)
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN')
  END;
  -- Fail closed: a NULL anywhere in the predicate is a refusal, not a pass.
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: % % → % is not allowed', a.id, NEW.axis, cur, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM action_events WHERE action_id = a.id), 0) + 1;
  auth := CASE WHEN NEW.axis = 'authorization' THEN NEW.to_status ELSE a.authorization_status END;
  exec := CASE WHEN NEW.axis = 'execution' THEN NEW.to_status ELSE a.execution_status END;
  ver := CASE WHEN NEW.axis = 'verification' THEN NEW.to_status ELSE a.verification_status END;
  -- The source of the event that set the current execution status: this event, or the latest
  -- execution event already stored.
  outcome_source := CASE WHEN NEW.axis = 'execution' THEN NEW.source ELSE (
    SELECT e.source FROM action_events e
    WHERE e.action_id = a.id AND e.axis = 'execution' ORDER BY e.seq DESC LIMIT 1) END;
  PERFORM set_config('levyrail.action_apply', a.id::text, true);
  UPDATE actions SET
    authorization_status = auth,
    execution_status = exec,
    verification_status = ver,
    evidence_level = action_evidence_level(ver, exec, outcome_source),
    -- Closed once: execution concluded, or the action ended before dispatch. Never while UNKNOWN.
    closed_at = CASE
      WHEN a.closed_at IS NOT NULL THEN a.closed_at
      WHEN exec IN ('SUCCEEDED', 'FAILED') THEN NEW.occurred_at
      WHEN exec = 'NOT_STARTED' AND auth IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED') THEN NEW.occurred_at
      ELSE NULL END
  WHERE id = a.id;
  PERFORM set_config('levyrail.action_apply', 'off', true);
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- check_publish_attempt (0013), NULL-safe (independent review of 0024; escape pattern of #161).
-- With nullable site_id / post_id, `NEW.site_id <> a.site_id` is NULL for a generic action and
-- never raised: an attempt naming any site, another tenant's included, was accepted. An attempt
-- now exists only for a managed cms_post action, on exactly its site, post and snapshot.
CREATE OR REPLACE FUNCTION check_publish_attempt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  a actions%ROWTYPE;
  dispatches integer;
  attempts integer;
BEGIN
  SELECT * INTO a FROM actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('action_id'); END IF;
  IF (a.target_kind = 'cms_post' AND a.execution_mode = 'managed') IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: only a managed cms_post action has attempts (action %)', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF (a.execution_status = 'DISPATCHING') IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: action % is %, not DISPATCHING', a.id, a.execution_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.site_id = a.site_id AND NEW.post_id = a.post_id AND NEW.snapshot_hash = a.snapshot_hash) IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: target or snapshot differs from action %', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO dispatches FROM action_events
    WHERE action_id = a.id AND axis = 'execution' AND to_status = 'DISPATCHING';
  SELECT count(*) INTO attempts FROM publish_attempts WHERE action_id = a.id;
  IF attempts >= dispatches THEN
    RAISE EXCEPTION 'publish attempt: action % already has an attempt for this dispatch', a.id
      USING ERRCODE = 'unique_violation';
  END IF;
  IF (NEW.attempt_no = attempts + 1) IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: number must be %', attempts + 1 USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- BEFORE triggers run before row-level security checks the new row, and the two triggers above
-- report the action's status in their errors: a session of tenant A that named tenant B's org
-- and action learned B's status (pattern of #150; this was so since 0013). This trigger fires
-- first ("0_visible" sorts before the other names) and gives the RLS error instead. It is
-- SECURITY INVOKER on purpose: a direct insert by an app session runs it as that session's role,
-- while an insert made inside claim_jobs (SECURITY DEFINER, no org context) runs it as the owner.
CREATE FUNCTION check_event_org_visible() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
     AND (SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user) IS NOT TRUE
     AND app_org_visible(NEW.org_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER action_events_0_visible BEFORE INSERT ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION check_event_org_visible();
--> statement-breakpoint
CREATE TRIGGER publish_attempts_0_visible BEFORE INSERT ON "publish_attempts"
  FOR EACH ROW EXECUTE FUNCTION check_event_org_visible();
--> statement-breakpoint
-- Existing rows: evidence_level by the same rule, from their event log. `actions` is the mutable
-- projection of that log; no append-only table is touched. Only this one column changes. The
-- guard above refuses every direct update, so the migration (DDL, owner only) switches it off for
-- this one statement and on again; the table is locked exclusively in between.
ALTER TABLE "actions" DISABLE TRIGGER actions_guard;
--> statement-breakpoint
UPDATE actions a SET evidence_level = l.level
FROM (
  SELECT x.id, action_evidence_level(
    x.verification_status, x.execution_status,
    (SELECT e.source FROM action_events e
     WHERE e.action_id = x.id AND e.axis = 'execution' ORDER BY e.seq DESC LIMIT 1)) AS level
  FROM actions x) l
WHERE l.id = a.id AND l.level IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "actions" ENABLE TRIGGER actions_guard;
