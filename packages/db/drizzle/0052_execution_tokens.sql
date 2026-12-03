CREATE TABLE "execution_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"snapshot_hash" text NOT NULL,
	"reservation_id" uuid NOT NULL,
	"api_key_id" uuid NOT NULL,
	"kid" text NOT NULL,
	"token_hash" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_xact" text DEFAULT (pg_current_xact_id())::text NOT NULL,
	CONSTRAINT "execution_tokens_action_id_unique" UNIQUE("action_id"),
	CONSTRAINT "execution_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "execution_tokens_hashes" CHECK ("execution_tokens"."snapshot_hash" ~ '^[0-9a-f]{64}$' AND "execution_tokens"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "execution_tokens_kid" CHECK ("execution_tokens"."kid" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "execution_tokens_idempotency_key" CHECK (length("execution_tokens"."idempotency_key") BETWEEN 1 AND 255 AND btrim("execution_tokens"."idempotency_key") <> ''),
	CONSTRAINT "execution_tokens_lifetime" CHECK ("execution_tokens"."expires_at" = date_trunc('second', "execution_tokens"."expires_at") AND "execution_tokens"."expires_at" > "execution_tokens"."issued_at"
        AND "execution_tokens"."expires_at" <= "execution_tokens"."issued_at" + interval '600 seconds'),
	CONSTRAINT "execution_tokens_ends" CHECK (("execution_tokens"."redeemed_at" IS NULL OR "execution_tokens"."redeemed_at" >= "execution_tokens"."issued_at")
        AND ("execution_tokens"."revoked_at" IS NULL OR "execution_tokens"."revoked_at" >= "execution_tokens"."issued_at"))
);
--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_kind_known";--> statement-breakpoint
ALTER TABLE "execution_tokens" ADD CONSTRAINT "execution_tokens_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_tokens" ADD CONSTRAINT "execution_tokens_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_tokens" ADD CONSTRAINT "execution_tokens_reservation_id_cost_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."cost_reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_tokens" ADD CONSTRAINT "execution_tokens_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "execution_tokens_org_live_idx" ON "execution_tokens" USING btree ("org_id","expires_at") WHERE "execution_tokens"."redeemed_at" IS NULL AND "execution_tokens"."revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_kind_known" CHECK ("jobs"."kind" IN ('dispatch', 'reconcile', 'verify', 'token_expiry', 'expire'));
--> statement-breakpoint
-- LEV-012 S5a (docs/lev-012/spec.md §7.1; ADR-007 §2.3, §2.4; ADR-008 §2.5). The execution token
-- is Levyrail's attempt record for an execution it does not perform (rule 5). The database
-- stores the row and enforces the single issue; the HMAC and the token string are code.
--
-- The runtime role reads its org's rows, without token_hash, and writes nothing directly.
ALTER TABLE "execution_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY execution_tokens_tenant ON "execution_tokens" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
GRANT SELECT (id, org_id, action_id, snapshot_hash, reservation_id, api_key_id, kid,
  idempotency_key, issued_at, expires_at, redeemed_at, revoked_at) ON execution_tokens TO levyrail_app;
--> statement-breakpoint
CREATE TRIGGER execution_tokens_same_org BEFORE INSERT ON "execution_tokens"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions',
    'reservation_id:cost_reservations', 'api_key_id:api_keys');
--> statement-breakpoint
-- A new row, whoever inserts it: stamped by the database (issue time on the wall clock, the
-- writing transaction), not yet redeemed or revoked, bound to the action's own snapshot and to
-- the reservation of the action's own cost operation, for a delegated action, by an agent key of
-- the action's own agent. Triggers fire in name order: *_same_org runs first.
CREATE FUNCTION check_execution_token_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
BEGIN
  NEW.issued_at := clock_timestamp();
  NEW.created_xact := pg_current_xact_id()::text;
  IF NEW.redeemed_at IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'execution_tokens: a new token is neither redeemed nor revoked'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO a FROM public.actions WHERE id = NEW.action_id;
  IF (a.execution_mode = 'delegated' AND NEW.snapshot_hash = a.snapshot_hash) IS NOT TRUE THEN
    RAISE EXCEPTION 'execution_tokens: a token is bound to the snapshot of a delegated action'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.cost_reservations cr
                   JOIN public.model_operations o ON o.id = cr.operation_id
                   WHERE cr.id = NEW.reservation_id AND o.action_id = NEW.action_id) THEN
    RAISE EXCEPTION 'execution_tokens: the reservation is not the hold of this action'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.api_keys k
                   WHERE k.id = NEW.api_key_id AND k.org_id = a.org_id
                     AND k.agent_id = a.agent_id AND k.user_id IS NULL) THEN
    RAISE EXCEPTION 'execution_tokens: the key is not an agent key of the action''s agent'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER execution_tokens_start BEFORE INSERT ON "execution_tokens"
  FOR EACH ROW EXECUTE FUNCTION check_execution_token_start();
--> statement-breakpoint
-- Rows are never deleted. The only change, for anyone: redeemed_at and revoked_at are each set
-- once, to a value, and never cleared or moved.
CREATE FUNCTION guard_execution_tokens() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE'
     OR (to_jsonb(NEW) - ARRAY['redeemed_at', 'revoked_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['redeemed_at', 'revoked_at'])
     OR (OLD.redeemed_at IS NOT NULL AND NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'execution_tokens: a token row only gains redeemed_at or revoked_at, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER execution_tokens_guard BEFORE UPDATE OR DELETE ON "execution_tokens"
  FOR EACH ROW EXECUTE FUNCTION guard_execution_tokens();
--> statement-breakpoint
CREATE TRIGGER execution_tokens_no_truncate BEFORE TRUNCATE ON "execution_tokens"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- The execution axis (amends 0028). For a delegated action:
--   NOT_STARTED → DISPATCHING  only with source 'token', while AUTHORIZED, and with the token row
--                              of this transaction (the attempt is recorded before the call);
--   QUEUED                     never (and no dispatch job, below).
-- For a managed action nothing changes.
CREATE OR REPLACE FUNCTION apply_action_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
  cur text;
  ok boolean;
  auth text;
  exec text;
  ver text;
  outcome_source text;
BEGIN
  SELECT * INTO a FROM public.actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('action_id'); END IF;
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
      -- Only a managed cms_post action can be queued for dispatch.
      (cur = 'NOT_STARTED' AND NEW.to_status = 'QUEUED' AND a.authorization_status = 'AUTHORIZED'
          AND a.target_kind = 'cms_post' AND a.execution_mode = 'managed')
      OR (cur = 'QUEUED' AND NEW.to_status = 'NOT_STARTED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'DISPATCHING' AND a.authorization_status = 'AUTHORIZED')
      -- ADR-007 §2.3: a delegated execution starts with its token, in the token's transaction.
      OR (cur = 'NOT_STARTED' AND NEW.to_status = 'DISPATCHING' AND a.execution_mode = 'delegated'
          AND a.authorization_status = 'AUTHORIZED' AND NEW.source = 'token'
          AND EXISTS (SELECT 1 FROM public.execution_tokens t
                        WHERE t.action_id = a.id AND t.created_xact = pg_current_xact_id()::text))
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
          AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
    -- Verification is about an executed effect (rule 6, issue #193): an event on this axis is
    -- accepted only once execution has SUCCEEDED.
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN') AND a.execution_status = 'SUCCEEDED'
  END;
  -- Fail closed: a NULL anywhere in the predicate is a refusal, not a pass.
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: % % → % is not allowed', a.id, NEW.axis, cur, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM public.action_events WHERE action_id = a.id), 0) + 1;
  auth := CASE WHEN NEW.axis = 'authorization' THEN NEW.to_status ELSE a.authorization_status END;
  exec := CASE WHEN NEW.axis = 'execution' THEN NEW.to_status ELSE a.execution_status END;
  ver := CASE WHEN NEW.axis = 'verification' THEN NEW.to_status ELSE a.verification_status END;
  outcome_source := CASE WHEN NEW.axis = 'execution' THEN NEW.source ELSE (
    SELECT e.source FROM public.action_events e
    WHERE e.action_id = a.id AND e.axis = 'execution' ORDER BY e.seq DESC LIMIT 1) END;
  PERFORM set_config('levyrail.action_apply', a.id::text, true);
  UPDATE public.actions SET
    authorization_status = auth,
    execution_status = exec,
    verification_status = ver,
    evidence_level = public.action_evidence_level(ver, exec, outcome_source),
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
-- A job fits the mode of its action: a delegated action never has a dispatch job (Levyrail
-- sends nothing), and only a delegated action has a token_expiry job. A token_expiry job of a
-- managed action is refused at insert. A dispatch job of a delegated action is refused at
-- commit: its transaction is the one that queues the action, and that event is refused first,
-- with the message the callers of 0024 already know.
CREATE FUNCTION check_job_fits_mode() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  mode text;
BEGIN
  SELECT a.execution_mode INTO mode FROM public.actions a WHERE a.id = NEW.action_id;
  IF ((NEW.kind = 'dispatch' AND mode = 'managed')
      OR (NEW.kind = 'token_expiry' AND mode = 'delegated')) IS NOT TRUE THEN
    RAISE EXCEPTION 'jobs: a % job does not fit this action''s execution mode', NEW.kind
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_execution_token_start(), guard_execution_tokens(),
  check_job_fits_mode() FROM PUBLIC;
--> statement-breakpoint
-- AFTER INSERT: the same-org check of the BEFORE triggers has already refused a foreign action.
CREATE TRIGGER jobs_token_expiry_fits_mode AFTER INSERT ON "jobs"
  FOR EACH ROW WHEN (NEW.kind = 'token_expiry') EXECUTE FUNCTION check_job_fits_mode();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER jobs_dispatch_fits_mode AFTER INSERT ON "jobs"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind = 'dispatch')
  EXECUTE FUNCTION check_job_fits_mode();
--> statement-breakpoint
-- ADR-007 §2.4: at commit, a delegated action that is DISPATCHING has a runnable token_expiry
-- job (the mirror of the dispatch rule of ADR-001a §1). No delegated action stays DISPATCHING
-- for ever. Checked when the action changes and when a token_expiry job closes.
CREATE FUNCTION check_token_expiry_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  -- One function for both tables: the column is read by name from the row as JSON.
  target uuid := (to_jsonb(NEW)->>(CASE TG_TABLE_NAME WHEN 'jobs' THEN 'action_id' ELSE 'id' END))::uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.actions a
               WHERE a.id = target AND a.execution_mode = 'delegated'
                 AND a.execution_status = 'DISPATCHING')
     AND NOT EXISTS (SELECT 1 FROM public.jobs j
                       WHERE j.action_id = target AND j.kind = 'token_expiry'
                         AND j.status IN ('queued', 'claimed')) THEN
    RAISE EXCEPTION 'action %: DISPATCHING without an open token_expiry job', target
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_token_expiry_job() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER actions_token_expiry_job AFTER INSERT OR UPDATE ON "actions"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.execution_mode = 'delegated')
  EXECUTE FUNCTION check_token_expiry_job();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER jobs_token_expiry_end AFTER UPDATE ON "jobs"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.kind = 'token_expiry' AND NEW.status IN ('done', 'cancelled'))
  EXECUTE FUNCTION check_token_expiry_job();
--> statement-breakpoint
-- issue_execution_token (ADR-007 §2.3). The org comes from app.org_id. Lock order: the action's
-- own row, then the kill switch pass (spec §5.1: no other row lock before it), then the budget
-- and the reservation (start_call). Errors, by message prefix (check_violation unless noted):
--   action_not_found       unknown action, another tenant's, or a key that is not an agent key of
--                          the action's own agent (one answer for all three); no org in the
--                          session (insufficient_privilege);
--   token_already_issued   a token exists and the idempotency key is another one;
--   action_not_executable  not delegated, not AUTHORIZED, expired, or execution not NOT_STARTED
--                          (the message names the state);
--   kill_switch_active     SQLSTATE LRW01, as the attempt insert of 0039;
--   token_lifetime         p_expires_at is not a whole second in (now, now + 600 s] on the
--                          database clock, read after the locks (invalid_parameter_value);
--   hold_expired, budget_blocked, hold_not_reserved   from start_call (0051).
-- A call with the idempotency key of the stored row returns that row, replayed = true, and
-- writes nothing — also under a kill switch and after expiry (the row says what it is now).
CREATE FUNCTION issue_execution_token(p_action uuid, p_token_id uuid, p_api_key uuid, p_kid text,
  p_token_hash text, p_expires_at timestamptz, p_idempotency_key text)
RETURNS TABLE (token_id uuid, action_id uuid, org_id uuid, snapshot_hash text, reservation_id uuid,
  kid text, issued_at timestamptz, expires_at timestamptz, redeemed_at timestamptz,
  revoked_at timestamptz, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  tok public.execution_tokens%ROWTYPE;
  hold public.cost_reservations%ROWTYPE;
  covering text;
  t timestamptz;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'action_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = org FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
       SELECT 1 FROM public.api_keys k
         WHERE k.id = p_api_key AND k.org_id = org AND k.agent_id = a.agent_id
           AND k.user_id IS NULL AND k.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'action_not_found: no such action' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO tok FROM public.execution_tokens x WHERE x.action_id = a.id;
  IF FOUND THEN
    IF tok.idempotency_key IS DISTINCT FROM p_idempotency_key THEN
      RAISE EXCEPTION 'token_already_issued: this action already has its token'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN QUERY SELECT tok.id, tok.action_id, tok.org_id, tok.snapshot_hash, tok.reservation_id,
      tok.kid, tok.issued_at, tok.expires_at, tok.redeemed_at, tok.revoked_at, true;
    RETURN;
  END IF;
  IF a.execution_mode <> 'delegated' THEN
    RAISE EXCEPTION 'action_not_executable: the action is managed' USING ERRCODE = 'check_violation';
  END IF;
  IF a.authorization_status <> 'AUTHORIZED' THEN
    RAISE EXCEPTION 'action_not_executable: authorization is %', a.authorization_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF a.execution_status <> 'NOT_STARTED' THEN
    RAISE EXCEPTION 'action_not_executable: execution is %', a.execution_status
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.kill_switch_pass(a.org_id);
  covering := coalesce(public.kill_switch_covering(a.org_id, p_api_key),
                       public.kill_switch_covering(a.org_id, a.api_key_id));
  IF covering IS NOT NULL THEN
    RAISE EXCEPTION 'kill_switch_active: execution tokens are stopped (%)', covering
      USING ERRCODE = 'LRW01';
  END IF;
  -- One wall-clock instant, after the locks: the action and the token are judged against it.
  t := clock_timestamp();
  IF (a.expires_at > t) IS NOT TRUE THEN
    RAISE EXCEPTION 'action_not_executable: the action has expired' USING ERRCODE = 'check_violation';
  END IF;
  IF (p_expires_at = date_trunc('second', p_expires_at) AND p_expires_at > t
      AND p_expires_at <= t + interval '600 seconds') IS NOT TRUE THEN
    RAISE EXCEPTION 'token_lifetime: a token expires on a whole second, at most 600 s from now'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT cr.* INTO hold FROM public.cost_reservations cr
    JOIN public.model_operations o ON o.id = cr.operation_id
    WHERE o.action_id = a.id AND o.kind = 'action';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'action_not_executable: the action has no hold' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.execution_tokens (id, org_id, action_id, snapshot_hash, reservation_id,
      api_key_id, kid, token_hash, idempotency_key, issued_at, expires_at)
    VALUES (p_token_id, org, a.id, a.snapshot_hash, hold.id, p_api_key, p_kid, p_token_hash,
      p_idempotency_key, t, p_expires_at)
    RETURNING * INTO tok;
  INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status,
      actor_kind, source, occurred_at)
    VALUES (gen_random_uuid(), org, a.id, 'execution', 'NOT_STARTED', 'DISPATCHING',
      'system', 'token', tok.issued_at);
  PERFORM public.start_call(hold.operation_id);
  INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
    VALUES (gen_random_uuid(), org, 'token_expiry', a.id, p_expires_at);
  RETURN QUERY SELECT tok.id, tok.action_id, tok.org_id, tok.snapshot_hash, tok.reservation_id,
    tok.kid, tok.issued_at, tok.expires_at, tok.redeemed_at, tok.revoked_at, false;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION issue_execution_token(uuid, uuid, uuid, text, text, timestamptz, text)
  FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION issue_execution_token(uuid, uuid, uuid, text, text, timestamptz, text)
  TO levyrail_app;
--> statement-breakpoint
-- ADR-008 §2.5: turning a switch on revokes the live tokens of its scope, in the setter's
-- transaction (which holds the gate: no issue of that scope gets through meanwhile). A revoked
-- token is not reported against (S7) and its token_expiry job ends the execution UNKNOWN.
-- An api_key switch covers the tokens that key asked for and those of actions it proposed.
CREATE FUNCTION revoke_tokens_on_kill_switch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.execution_tokens t SET revoked_at = clock_timestamp()
    WHERE t.revoked_at IS NULL AND t.redeemed_at IS NULL
      AND (NEW.scope = 'global'
        OR (NEW.scope = 'org' AND t.org_id = NEW.org_id)
        OR (NEW.scope = 'api_key' AND t.org_id = NEW.org_id
            AND (t.api_key_id = NEW.api_key_id
              OR EXISTS (SELECT 1 FROM public.actions a
                           WHERE a.id = t.action_id AND a.api_key_id = NEW.api_key_id))));
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION revoke_tokens_on_kill_switch() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER kill_switches_revoke_tokens AFTER INSERT ON "kill_switches"
  FOR EACH ROW WHEN (NEW.state = 'on') EXECUTE FUNCTION revoke_tokens_on_kill_switch();
