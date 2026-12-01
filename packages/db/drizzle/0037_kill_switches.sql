-- LEV-012 slice S3a (ADR-008 §2.5 as amended 30/11; docs/lev-012/spec.md §5.1): the kill switch,
-- its audit trail and its locks. Nothing is stopped here: the stop of managed dispatch (attempt
-- insert, claim_jobs) is S3b, the worker S3c, execution tokens S5.
-- * kill_switches: one append-only row per change; the state of a switch is its latest row by
--   seq. No runtime role inserts. set_kill_switch() writes the org and api_key scopes for a user
--   of exactly the org of the session; set_global_kill_switch() is the operator's and is granted
--   to no runtime role. A tenant reads its own org and key rows, never a global row;
--   kill_switch_covers() tells it the covering scope only.
-- * kill_switch_locks: the rows the switch locks ('global', 'org:<uuid>'). A setter takes its
--   row FOR UPDATE before it reads the state, so changes of one scope queue, and S3b's guarded
--   inserts will take the same rows FOR SHARE. No runtime role has any privilege on the table:
--   unlike an advisory lock (0027) nobody outside the owner's functions can take these.
-- * actions.api_key_id: the key that proposed the action; a key of the action's org; immutable
--   (guard_actions lists the columns that may change, and this is not among them).
-- * A reason and an operator label stay for ever, so one rule for the CHECK constraints and the
--   setters (kill_switch_note_ok, created first because the table's constraints call it): not
--   blank once whitespace, control and invisible characters are removed; at most p_max
--   characters; no API key, also when it is upper-cased or broken up by such characters; and no
--   run of 40 or more token characters (the secret part of a key alone, a hash, a bearer token).
--   A last net only (issue #298): the route tells a person not to paste secrets.
CREATE FUNCTION kill_switch_note_ok(p_note text, p_max integer) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(char_length(p_note) <= p_max
    AND bare.t <> ''
    AND bare.t !~* 'lr_(test|live)_[0-9a-z]{8}_?[0-9a-z_-]{20}'
    AND p_note !~ '[0-9A-Za-z_-]{40}', false)
  FROM (SELECT regexp_replace(p_note, '[[:space:][:cntrl:]\u0085 ­ᅟᅠ ᠎ -‏ -  -⁤　ㅤ﻿]', '', 'g') AS t) bare
$$;
--> statement-breakpoint
CREATE TABLE "kill_switch_locks" (
	"scope_key" text PRIMARY KEY NOT NULL,
	CONSTRAINT "kill_switch_locks_scope_key_format" CHECK ("kill_switch_locks"."scope_key" = 'global' OR "kill_switch_locks"."scope_key" ~ '^org:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
);
--> statement-breakpoint
CREATE TABLE "kill_switches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "kill_switches_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope" text NOT NULL,
	"org_id" uuid,
	"api_key_id" uuid,
	"state" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" uuid,
	"actor_label" text,
	"reason" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kill_switches_seq_unique" UNIQUE("seq"),
	CONSTRAINT "kill_switches_scope_known" CHECK ("kill_switches"."scope" IN ('global', 'org', 'api_key')),
	CONSTRAINT "kill_switches_state_known" CHECK ("kill_switches"."state" IN ('on', 'off')),
	CONSTRAINT "kill_switches_actor_kind_known" CHECK ("kill_switches"."actor_kind" IN ('user', 'operator')),
	CONSTRAINT "kill_switches_scope_shape" CHECK (CASE "kill_switches"."scope"
        WHEN 'global' THEN num_nonnulls("kill_switches"."org_id", "kill_switches"."api_key_id") = 0 AND "kill_switches"."actor_kind" = 'operator'
        WHEN 'org' THEN "kill_switches"."org_id" IS NOT NULL AND "kill_switches"."api_key_id" IS NULL AND "kill_switches"."actor_kind" = 'user'
        WHEN 'api_key' THEN num_nulls("kill_switches"."org_id", "kill_switches"."api_key_id") = 0 AND "kill_switches"."actor_kind" = 'user'
        ELSE false END),
	CONSTRAINT "kill_switches_actor_shape" CHECK (CASE "kill_switches"."actor_kind"
        WHEN 'user' THEN "kill_switches"."actor_user_id" IS NOT NULL AND "kill_switches"."actor_label" IS NULL
        WHEN 'operator' THEN "kill_switches"."actor_user_id" IS NULL AND "kill_switches"."actor_label" IS NOT NULL
        ELSE false END),
	CONSTRAINT "kill_switches_reason_note" CHECK ("kill_switches"."reason" IS NULL OR kill_switch_note_ok("kill_switches"."reason", 500)),
	CONSTRAINT "kill_switches_actor_label_note" CHECK ("kill_switches"."actor_label" IS NULL OR kill_switch_note_ok("kill_switches"."actor_label", 200))
);
--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "kill_switches_switch_seq_idx" ON "kill_switches" USING btree ("scope","org_id","api_key_id","seq");--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
INSERT INTO "kill_switch_locks" ("scope_key") VALUES ('global');
--> statement-breakpoint
REVOKE ALL ON "kill_switches", "kill_switch_locks" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "kill_switch_locks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "kill_switches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Every column but seq: one counter for the whole table, whose gaps would tell a tenant how
-- many changes other orgs and the operator made in between (review of #434). A tenant orders
-- its rows by occurred_at.
GRANT SELECT ("id", "scope", "org_id", "api_key_id", "state", "actor_kind", "actor_user_id",
  "actor_label", "reason", "occurred_at") ON "kill_switches" TO levyrail_app;
--> statement-breakpoint
CREATE POLICY kill_switches_read ON "kill_switches" FOR SELECT TO levyrail_app
  USING (scope <> 'global' AND app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER kill_switches_append_only BEFORE UPDATE OR DELETE ON "kill_switches"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER kill_switches_no_truncate BEFORE TRUNCATE ON "kill_switches"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- A row lock (FOR SHARE, FOR UPDATE) fires no trigger; a real change of a lock row does.
CREATE TRIGGER kill_switch_locks_append_only BEFORE UPDATE OR DELETE ON "kill_switch_locks"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER kill_switch_locks_no_truncate BEFORE TRUNCATE ON "kill_switch_locks"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Every row, whoever inserts it: the key and the acting user belong to exactly org_id (strict
-- and NULL-safe; not the agency exception of check_refs_same_org), and the time is the
-- database clock at the insert, not the start of a transaction that waited for the lock.
CREATE FUNCTION stamp_kill_switch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.api_key_id IS NOT NULL AND (SELECT k.org_id FROM public.api_keys k WHERE k.id = NEW.api_key_id)
       IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('api_key_id');
  END IF;
  IF NEW.actor_user_id IS NOT NULL AND (SELECT u.org_id FROM public.users u WHERE u.id = NEW.actor_user_id)
       IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('actor_user_id');
  END IF;
  NEW.occurred_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER kill_switches_stamp BEFORE INSERT ON "kill_switches"
  FOR EACH ROW EXECUTE FUNCTION stamp_kill_switch();
--> statement-breakpoint
-- The key of an action belongs to exactly the action's org (check_refs_same_org is strict for
-- every table but users). A separate trigger: the arguments of actions_same_org stay as they
-- are. Its name sorts AFTER actions_policy_current (0031), which refuses an org the session
-- cannot see with the row-level-security error: so the answer for another org never depends on
-- whose key was named (independent review; the pattern of escape #150).
CREATE TRIGGER actions_same_org_api_key BEFORE INSERT ON "actions"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('api_key_id:api_keys');
--> statement-breakpoint
-- Internal: the widest switch that is on for this org and key (global, then org, then api_key),
-- or null. No visibility check and no lock: callers are the owner's functions only (S3b calls it
-- after taking the shared row locks). VOLATILE, so under READ COMMITTED each call reads a
-- fresh snapshot. A key is matched together with its org: a key named with another org's id
-- covers nothing.
CREATE FUNCTION kill_switch_covering(p_org uuid, p_api_key uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT s.state FROM public.kill_switches s WHERE s.scope = 'global'
        ORDER BY s.seq DESC LIMIT 1) = 'on' THEN
    RETURN 'global';
  END IF;
  IF (SELECT s.state FROM public.kill_switches s WHERE s.scope = 'org' AND s.org_id = p_org
        ORDER BY s.seq DESC LIMIT 1) = 'on' THEN
    RETURN 'org';
  END IF;
  IF (SELECT s.state FROM public.kill_switches s
        WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = p_api_key
        ORDER BY s.seq DESC LIMIT 1) = 'on' THEN
    RETURN 'api_key';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- What a tenant may know (ADR-008 §2.5): the covering scope of an org it can see, or null.
-- No reason, label, actor or time leaves it; an org the session cannot see is refused.
CREATE FUNCTION kill_switch_covers(p_org uuid, p_api_key uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF public.app_org_visible(p_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'kill switch: organization not visible' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN public.kill_switch_covering(p_org, p_api_key);
END
$$;
--> statement-breakpoint
-- Internal: appends a change unless the switch is already in that state, under the exclusive
-- lock of its scope's row (created on first use for an org). The lock is taken BEFORE the state
-- is read and held to commit, so changes of one scope are serial and seq order is commit order.
-- READ COMMITTED only: an older snapshot would decide on a state that is no longer the latest.
-- Reason and label are checked first, so a call that changes nothing is held to the same rule.
-- Returns the switch's current row; all null when it was never switched and stays off.
CREATE FUNCTION apply_kill_switch(p_scope text, p_org uuid, p_api_key uuid, p_state text,
  p_actor_kind text, p_actor_user uuid, p_actor_label text, p_reason text)
RETURNS public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  lock_key text := CASE WHEN p_scope = 'global' THEN 'global' ELSE 'org:' || p_org::text END;
  cur public.kill_switches%ROWTYPE;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('on', 'off') THEN
    RAISE EXCEPTION 'kill switch: state is on or off' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.kill_switch_note_ok(p_reason, 500) THEN
    RAISE EXCEPTION 'kill switch: a reason is required: 1 to 500 characters, not blank, no API key or long token'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor_kind = 'operator' AND NOT public.kill_switch_note_ok(p_actor_label, 200) THEN
    RAISE EXCEPTION 'kill switch: an operator label is required: 1 to 200 characters, not blank, no API key or long token'
      USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'kill switch: a switch is set under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.kill_switch_locks (scope_key) VALUES (lock_key) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM public.kill_switch_locks l WHERE l.scope_key = lock_key FOR UPDATE;
  -- One branch per scope, with plain equalities: each reads the end of one index range
  -- (IS NOT DISTINCT FROM would scan every org's history while the lock is held).
  IF p_scope = 'global' THEN
    SELECT s.* INTO cur FROM public.kill_switches s WHERE s.scope = 'global'
      ORDER BY s.seq DESC LIMIT 1;
  ELSIF p_scope = 'org' THEN
    SELECT s.* INTO cur FROM public.kill_switches s WHERE s.scope = 'org' AND s.org_id = p_org
      ORDER BY s.seq DESC LIMIT 1;
  ELSE
    SELECT s.* INTO cur FROM public.kill_switches s
      WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = p_api_key
      ORDER BY s.seq DESC LIMIT 1;
  END IF;
  IF coalesce(cur.state, 'off') = p_state THEN
    RETURN cur;
  END IF;
  INSERT INTO public.kill_switches
      (id, scope, org_id, api_key_id, state, actor_kind, actor_user_id, actor_label, reason)
    VALUES (gen_random_uuid(), p_scope, p_org, p_api_key, p_state, p_actor_kind, p_actor_user,
            p_actor_label, p_reason)
    RETURNING * INTO cur;
  RETURN cur;
END
$$;
--> statement-breakpoint
-- The org and api_key scopes, for a user of exactly the org of the session (app.org_id, set
-- from the credential; never an argument). An agency user cannot switch its client, and a
-- session of the agency cannot switch with a client's user. A key of another org and a key
-- that does not exist give the same answer.
-- The result is the switch's current row WITHOUT seq (all null when it was never switched and
-- stays off): the value a SECURITY DEFINER function returns is not subject to the column grant,
-- and seq is one counter for every org (re-review of #434).
CREATE FUNCTION set_kill_switch(p_scope text, p_api_key uuid, p_state text, p_actor_user uuid,
  p_reason text)
RETURNS TABLE (id uuid, scope text, org_id uuid, api_key_id uuid, state text, actor_kind text,
  actor_user_id uuid, actor_label text, reason text, occurred_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  o uuid := public.app_current_org_id();
  r public.kill_switches%ROWTYPE;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'kill switch: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (p_scope = 'org' AND p_api_key IS NULL) OR (p_scope = 'api_key' AND p_api_key IS NOT NULL) THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'kill switch: scope is org (no key) or api_key (with a key)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'kill switch: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_api_key IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.api_keys k WHERE k.id = p_api_key AND k.org_id = o) THEN
    RAISE EXCEPTION 'kill switch: api key not found' USING ERRCODE = 'no_data_found';
  END IF;
  r := public.apply_kill_switch(p_scope, o, p_api_key, p_state, 'user', p_actor_user, NULL, p_reason);
  RETURN QUERY SELECT r.id, r.scope, r.org_id, r.api_key_id, r.state, r.actor_kind,
    r.actor_user_id, r.actor_label, r.reason, r.occurred_at;
END
$$;
--> statement-breakpoint
-- The global scope: an operations command, no public route. Executable by the owner only until
-- an operator role exists; never by a runtime role.
CREATE FUNCTION set_global_kill_switch(p_state text, p_actor_label text, p_reason text)
RETURNS public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN public.apply_kill_switch('global', NULL, NULL, p_state, 'operator', NULL, p_actor_label, p_reason);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION stamp_kill_switch(), kill_switch_note_ok(text, integer),
  kill_switch_covering(uuid, uuid),
  kill_switch_covers(uuid, uuid),
  apply_kill_switch(text, uuid, uuid, text, text, uuid, text, text),
  set_kill_switch(text, uuid, text, uuid, text), set_global_kill_switch(text, text, text)
  FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION kill_switch_covers(uuid, uuid), set_kill_switch(text, uuid, text, uuid, text)
  TO levyrail_app;
