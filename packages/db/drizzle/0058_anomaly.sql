CREATE TABLE "anomaly_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"rule" text NOT NULL,
	"api_key_id" uuid,
	"budget_id" uuid,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"observed" integer NOT NULL,
	"threshold" integer NOT NULL,
	"observed_micros" numeric,
	"limit_micros" numeric,
	"kill_switch_id" uuid,
	"switch_scope" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "anomaly_alerts_rule_known" CHECK ("anomaly_alerts"."rule" IN ('spend_rate', 'failure_burst', 'overage')),
	CONSTRAINT "anomaly_alerts_subject" CHECK (CASE "anomaly_alerts"."rule"
        WHEN 'failure_burst' THEN "anomaly_alerts"."api_key_id" IS NOT NULL AND "anomaly_alerts"."budget_id" IS NULL
        ELSE "anomaly_alerts"."api_key_id" IS NULL AND "anomaly_alerts"."budget_id" IS NOT NULL END),
	CONSTRAINT "anomaly_alerts_micros" CHECK (("anomaly_alerts"."rule" = 'spend_rate') = ("anomaly_alerts"."observed_micros" IS NOT NULL) AND ("anomaly_alerts"."rule" = 'spend_rate') = ("anomaly_alerts"."limit_micros" IS NOT NULL)),
	CONSTRAINT "anomaly_alerts_observed_micros_integer" CHECK ("anomaly_alerts"."observed_micros" = trunc("anomaly_alerts"."observed_micros")),
	CONSTRAINT "anomaly_alerts_limit_micros_integer" CHECK ("anomaly_alerts"."limit_micros" = trunc("anomaly_alerts"."limit_micros")),
	CONSTRAINT "anomaly_alerts_counts" CHECK ("anomaly_alerts"."observed" >= 0 AND "anomaly_alerts"."threshold" >= 1 AND "anomaly_alerts"."window_end" > "anomaly_alerts"."window_start"),
	CONSTRAINT "anomaly_alerts_switch_scope" CHECK (CASE WHEN "anomaly_alerts"."kill_switch_id" IS NULL THEN "anomaly_alerts"."switch_scope" IS NULL
        ELSE "anomaly_alerts"."switch_scope" = CASE "anomaly_alerts"."rule" WHEN 'failure_burst' THEN 'api_key' ELSE 'org' END END),
	CONSTRAINT "anomaly_alerts_no_switch_for_overage" CHECK ("anomaly_alerts"."rule" <> 'overage' OR "anomaly_alerts"."kill_switch_id" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "anomaly_locks" (
	"org_id" uuid PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "anomaly_settings" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"spend_rate_enabled" boolean DEFAULT true NOT NULL,
	"spend_rate_threshold" integer DEFAULT 50 NOT NULL,
	"spend_rate_auto_switch" boolean DEFAULT false NOT NULL,
	"failure_burst_enabled" boolean DEFAULT true NOT NULL,
	"failure_burst_threshold" integer DEFAULT 5 NOT NULL,
	"failure_burst_auto_switch" boolean DEFAULT true NOT NULL,
	"overage_enabled" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "anomaly_settings_spend_rate_threshold" CHECK ("anomaly_settings"."spend_rate_threshold" BETWEEN 1 AND 100),
	CONSTRAINT "anomaly_settings_failure_burst_threshold" CHECK ("anomaly_settings"."failure_burst_threshold" BETWEEN 1 AND 1000)
);
--> statement-breakpoint
CREATE TABLE "anomaly_settings_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"settings" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "anomaly_settings_events_object" CHECK (jsonb_typeof("anomaly_settings_events"."settings") = 'object')
);
--> statement-breakpoint
ALTER TABLE "kill_switches" DROP CONSTRAINT "kill_switches_actor_kind_known";--> statement-breakpoint
ALTER TABLE "kill_switches" DROP CONSTRAINT "kill_switches_scope_shape";--> statement-breakpoint
ALTER TABLE "kill_switches" DROP CONSTRAINT "kill_switches_actor_shape";--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ADD CONSTRAINT "anomaly_alerts_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_locks" ADD CONSTRAINT "anomaly_locks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_settings" ADD CONSTRAINT "anomaly_settings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_settings_events" ADD CONSTRAINT "anomaly_settings_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomaly_settings_events" ADD CONSTRAINT "anomaly_settings_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "anomaly_alerts_org_idx" ON "anomaly_alerts" USING btree ("org_id","recorded_at");--> statement-breakpoint
CREATE INDEX "anomaly_alerts_key_idx" ON "anomaly_alerts" USING btree ("api_key_id","recorded_at");--> statement-breakpoint
CREATE INDEX "anomaly_alerts_budget_idx" ON "anomaly_alerts" USING btree ("budget_id","rule","recorded_at");--> statement-breakpoint
CREATE INDEX "anomaly_settings_events_org_idx" ON "anomaly_settings_events" USING btree ("org_id","recorded_at");--> statement-breakpoint
CREATE INDEX "action_events_bad_end_idx" ON "action_events" USING btree ("recorded_at","org_id") WHERE "action_events"."axis" = 'execution' AND "action_events"."to_status" IN ('FAILED', 'UNKNOWN');--> statement-breakpoint
CREATE INDEX "cost_entries_recorded_idx" ON "cost_entries" USING btree ("recorded_at");--> statement-breakpoint
CREATE INDEX "cost_reservations_created_idx" ON "cost_reservations" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_actor_kind_known" CHECK ("kill_switches"."actor_kind" IN ('user', 'operator', 'system'));--> statement-breakpoint
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_scope_shape" CHECK (CASE "kill_switches"."scope"
        WHEN 'global' THEN num_nonnulls("kill_switches"."org_id", "kill_switches"."api_key_id") = 0 AND "kill_switches"."actor_kind" = 'operator'
        WHEN 'org' THEN "kill_switches"."org_id" IS NOT NULL AND "kill_switches"."api_key_id" IS NULL AND "kill_switches"."actor_kind" IN ('user', 'operator', 'system')
        WHEN 'api_key' THEN num_nulls("kill_switches"."org_id", "kill_switches"."api_key_id") = 0 AND "kill_switches"."actor_kind" IN ('user', 'system')
        ELSE false END);--> statement-breakpoint
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_actor_shape" CHECK (CASE "kill_switches"."actor_kind"
        WHEN 'user' THEN "kill_switches"."actor_user_id" IS NOT NULL AND "kill_switches"."actor_label" IS NULL
        WHEN 'operator' THEN "kill_switches"."actor_user_id" IS NULL AND "kill_switches"."actor_label" IS NOT NULL
        WHEN 'system' THEN "kill_switches"."actor_user_id" IS NULL AND "kill_switches"."actor_label" = 'anomaly'
          AND "kill_switches"."state" = 'on' AND "kill_switches"."reason" IN ('anomaly:spend_rate', 'anomaly:failure_burst')
        ELSE false END);
--> statement-breakpoint
-- LEV-019 (docs/debut/f4-anomaly-kill-switch-spec.md; ADR-008 §2.5a): anomaly alerts and the
-- automatic kill switch.
-- * kill_switches.actor_kind gains 'system': label 'anomaly', no user, state 'on' only, scope
--   org or api_key, reason 'anomaly:<rule>' (the constraints above). The restrictive read
--   policy of 0042 is unchanged, so a tenant reads a system row no more than an operator's:
--   it learns who set a switch from kill_switch_set_by() and from the alert that names it.
-- * anomaly_settings (one row per org; absent = the column defaults), anomaly_settings_events
--   and anomaly_alerts (append-only). No runtime role writes any of them: set_anomaly_settings()
--   (a user of the session's org) and scan_anomalies() (the worker's tick) are the only writers.
-- * scan_anomalies() takes no argument and evaluates fixed rules over the rows of each org by
--   itself, so it is safe for levyrail_app (the worker has no role of its own). It turns a
--   switch on through apply_kill_switch (same gate and hold locks as a person's), never off.
-- * anomaly_locks: one row per org, locked FOR UPDATE SKIP LOCKED while a scan evaluates the
--   org: two scans never evaluate one org at once, so one burst gives one alert.
REVOKE ALL ON "anomaly_settings", "anomaly_settings_events", "anomaly_alerts", "anomaly_locks" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "anomaly_settings", "anomaly_settings_events", "anomaly_alerts" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "anomaly_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "anomaly_settings_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "anomaly_alerts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "anomaly_locks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY anomaly_settings_read ON "anomaly_settings" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY anomaly_settings_events_read ON "anomaly_settings_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY anomaly_alerts_read ON "anomaly_alerts" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER anomaly_alerts_append_only BEFORE UPDATE OR DELETE ON "anomaly_alerts"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER anomaly_alerts_no_truncate BEFORE TRUNCATE ON "anomaly_alerts"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER anomaly_settings_events_append_only BEFORE UPDATE OR DELETE ON "anomaly_settings_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER anomaly_settings_events_no_truncate BEFORE TRUNCATE ON "anomaly_settings_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER anomaly_alerts_same_org BEFORE INSERT ON "anomaly_alerts"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('api_key_id:api_keys', 'budget_id:budgets', 'kill_switch_id:kill_switches');
--> statement-breakpoint
-- Strict: a user of exactly org_id (not of its agency), and the database clock.
CREATE FUNCTION stamp_anomaly_settings_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.actor_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('actor_user_id');
  END IF;
  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER anomaly_settings_events_stamp BEFORE INSERT ON "anomaly_settings_events"
  FOR EACH ROW EXECUTE FUNCTION stamp_anomaly_settings_event();
--> statement-breakpoint
-- 0042's apply_kill_switch, with one change: the operator's "on" (the account lock) is written
-- also over an automatic "on", as over the customer's own.
CREATE OR REPLACE FUNCTION apply_kill_switch(p_scope text, p_org uuid, p_api_key uuid, p_state text,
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
  IF public.kill_switch_passed() THEN
    -- Its hold row against a setter's gate is the cycle the single pass avoids (review of #496, F2).
    RAISE EXCEPTION 'kill switch: a switch is not set in a transaction that made a guarded insert'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'kill switch: a switch is set under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.kill_switch_locks (scope_key) VALUES (lock_key) ON CONFLICT DO NOTHING;
  INSERT INTO public.kill_switch_gates (scope_key) VALUES (lock_key) ON CONFLICT DO NOTHING;
  -- The gate first, kept to commit: from here on no new guarded insert of this scope gets
  -- through. Then the hold row: waits only for the inserts that already hold it shared.
  PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = lock_key FOR UPDATE;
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
  -- 0042: a user cannot change the org switch of a locked org, on or off (ADR-005 §2.4). Checked
  -- here, under the switch's locks, so it cannot race with lock_account.
  IF p_scope = 'org' AND p_actor_kind = 'user' AND cur.state = 'on' AND cur.actor_kind = 'operator' THEN
    RAISE EXCEPTION 'account_locked: the organization is locked by the operator'
      USING ERRCODE = 'LRW02';
  END IF;
  -- 0042: the operator's "on" is written also over the customer's own "on": without that row
  -- the org would be stopped but not locked.
  IF coalesce(cur.state, 'off') = p_state
     AND NOT (p_scope = 'org' AND p_actor_kind = 'operator' AND p_state = 'on'
              AND cur.actor_kind IN ('user', 'system')) THEN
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
-- 0045's set_account_lock, with one addition: an unlock restores an automatic switch too.
CREATE OR REPLACE FUNCTION set_account_lock(p_account uuid, p_state text, p_actor_label text, p_reason text)
RETURNS SETOF public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid;
  k text;
  locked boolean;
  r public.kill_switches%ROWTYPE;
  lock_seq bigint;
  prev public.kill_switches%ROWTYPE;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'account lock: set under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_account IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = p_account) THEN
    RAISE EXCEPTION 'account lock: organization not found' USING ERRCODE = 'no_data_found';
  END IF;
  FOR o IN SELECT g.id FROM public.organizations g
            WHERE g.id = p_account OR g.parent_org_id = p_account ORDER BY g.id LOOP
    k := 'org:' || o::text;
    INSERT INTO public.kill_switch_locks (scope_key) VALUES (k) ON CONFLICT DO NOTHING;
    INSERT INTO public.kill_switch_gates (scope_key) VALUES (k) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = k FOR UPDATE;
    locked := public.org_locked(o);
    -- Reason and label are checked by apply_kill_switch; an org that needs no row is skipped
    -- only after one org was written or checked, so validate once up front as well.
    IF locked = (p_state = 'on') THEN
      IF NOT public.kill_switch_note_ok(p_reason, 500) OR NOT public.kill_switch_note_ok(p_actor_label, 200) THEN
        RAISE EXCEPTION 'account lock: a reason (1 to 500 characters) and an operator label (1 to 200) are required, not blank, no API key or long token'
          USING ERRCODE = 'check_violation';
      END IF;
      CONTINUE;
    END IF;
    -- 0045: the org-switch row written just before the lock row. Read before the "off" row, under
    -- the gate taken above, so no other setter of this org's switch can be in between.
    prev := NULL;
    IF p_state = 'off' THEN
      SELECT s.seq INTO lock_seq FROM public.kill_switches s
        WHERE s.scope = 'org' AND s.org_id = o ORDER BY s.seq DESC LIMIT 1;
      SELECT s.* INTO prev FROM public.kill_switches s
        WHERE s.scope = 'org' AND s.org_id = o AND s.seq < lock_seq ORDER BY s.seq DESC LIMIT 1;
    END IF;
    r := public.apply_kill_switch('org', o, NULL, p_state, 'operator', NULL, p_actor_label, p_reason);
    INSERT INTO public.auth_events (id, org_id, kind, occurred_at)
      VALUES (gen_random_uuid(), o,
              CASE p_state WHEN 'on' THEN 'account_locked' ELSE 'account_unlocked' END,
              clock_timestamp());
    RETURN NEXT r;
    -- 0045: the customer's own switch was on before the lock: it is on again, with their user and
    -- their reason, in this transaction (nobody else ever sees it off).
    -- The actor_kind test is defence in depth: today the row before a lock row is never an operator's
    -- "on" (a locked org is not locked again), and an operator's switch must never come back as a user's.
    IF p_state = 'off' AND prev.state = 'on' AND prev.actor_kind = 'user' THEN
      r := public.apply_kill_switch('org', o, NULL, 'on', 'user', prev.actor_user_id, NULL, prev.reason);
      RETURN NEXT r;
    END IF;
    -- 0058: an automatic switch that was on before the lock is on again too: only a person of
    -- the org turns it off (ADR-008 §2.5a), never an unlock.
    IF p_state = 'off' AND prev.state = 'on' AND prev.actor_kind = 'system' THEN
      r := public.apply_kill_switch('org', o, NULL, 'on', 'system', NULL, 'anomaly', prev.reason);
      RETURN NEXT r;
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
-- The settings of the session's org (app.org_id; never an argument), set by a user of exactly
-- that org: an agent key has no user, so it can never weaken its own guard (spec §3).
CREATE FUNCTION set_anomaly_settings(p_actor_user uuid, p_spend_rate_enabled boolean,
  p_spend_rate_threshold integer, p_spend_rate_auto_switch boolean, p_failure_burst_enabled boolean,
  p_failure_burst_threshold integer, p_failure_burst_auto_switch boolean, p_overage_enabled boolean)
RETURNS public.anomaly_settings
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.anomaly_settings%ROWTYPE;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'anomaly settings: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'anomaly settings: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num_nulls(p_spend_rate_enabled, p_spend_rate_threshold, p_spend_rate_auto_switch,
               p_failure_burst_enabled, p_failure_burst_threshold, p_failure_burst_auto_switch,
               p_overage_enabled) > 0
     OR p_spend_rate_threshold NOT BETWEEN 1 AND 100
     OR p_failure_burst_threshold NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'anomaly settings: every value is required; thresholds are 1 to 100 per cent and 1 to 1000 actions'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.anomaly_settings AS s (org_id, spend_rate_enabled, spend_rate_threshold,
      spend_rate_auto_switch, failure_burst_enabled, failure_burst_threshold,
      failure_burst_auto_switch, overage_enabled, updated_at)
    VALUES (o, p_spend_rate_enabled, p_spend_rate_threshold, p_spend_rate_auto_switch,
      p_failure_burst_enabled, p_failure_burst_threshold, p_failure_burst_auto_switch,
      p_overage_enabled, clock_timestamp())
    ON CONFLICT (org_id) DO UPDATE SET
      spend_rate_enabled = EXCLUDED.spend_rate_enabled,
      spend_rate_threshold = EXCLUDED.spend_rate_threshold,
      spend_rate_auto_switch = EXCLUDED.spend_rate_auto_switch,
      failure_burst_enabled = EXCLUDED.failure_burst_enabled,
      failure_burst_threshold = EXCLUDED.failure_burst_threshold,
      failure_burst_auto_switch = EXCLUDED.failure_burst_auto_switch,
      overage_enabled = EXCLUDED.overage_enabled,
      updated_at = EXCLUDED.updated_at
    RETURNING s.* INTO r;
  INSERT INTO public.anomaly_settings_events (id, org_id, actor_user_id, settings)
    VALUES (gen_random_uuid(), o, p_actor_user, to_jsonb(r) - 'org_id' - 'updated_at');
  RETURN r;
END
$$;
--> statement-breakpoint
-- Internal: one met rule of one org, under the org's anomaly lock (taken by scan_anomalies).
-- Returns 1 when an alert row was written.
-- * A switch is already on for the scope: one alert since it was last turned off, no switch row.
-- * Off and p_auto: the switch is turned on (apply_kill_switch) and the alert names its row. If
--   its locks do not come within lock_timeout the alert is written without it (at most one per
--   window) and the next scan tries again.
-- * Otherwise (alert only; overage always): at most one alert per window.
CREATE FUNCTION record_anomaly(p_org uuid, p_rule text, p_api_key uuid, p_budget uuid,
  p_window_start timestamptz, p_window_end timestamptz, p_window interval, p_observed integer,
  p_threshold integer, p_observed_micros numeric, p_limit_micros numeric, p_auto boolean)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  sc text := CASE p_rule WHEN 'failure_burst' THEN 'api_key' ELSE 'org' END;
  cur public.kill_switches%ROWTYPE;
  r public.kill_switches%ROWTYPE;
  t_off timestamptz;
  since timestamptz;
  ks uuid;
BEGIN
  IF sc = 'api_key' THEN
    SELECT s.* INTO cur FROM public.kill_switches s
      WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = p_api_key
      ORDER BY s.seq DESC LIMIT 1;
    SELECT max(s.occurred_at) INTO t_off FROM public.kill_switches s
      WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = p_api_key AND s.state = 'off';
  ELSE
    SELECT s.* INTO cur FROM public.kill_switches s
      WHERE s.scope = 'org' AND s.org_id = p_org ORDER BY s.seq DESC LIMIT 1;
    SELECT max(s.occurred_at) INTO t_off FROM public.kill_switches s
      WHERE s.scope = 'org' AND s.org_id = p_org AND s.state = 'off';
  END IF;
  t_off := coalesce(t_off, '-infinity');
  since := greatest(t_off, p_window_end - p_window);
  IF p_rule <> 'overage' AND cur.state = 'on' THEN
    since := t_off;
  ELSIF p_rule <> 'overage' AND p_auto THEN
    BEGIN
      r := public.apply_kill_switch(sc, p_org, p_api_key, 'on', 'system', NULL, 'anomaly',
                                    'anomaly:' || p_rule);
      IF r.actor_kind = 'system' AND r.id IS DISTINCT FROM cur.id THEN
        ks := r.id;
      ELSE
        since := t_off;  -- a person turned it on in between
      END IF;
    EXCEPTION WHEN lock_not_available THEN
      NULL;  -- the alert is still written (once per window); the next scan tries the switch again
    END;
  END IF;
  IF ks IS NULL AND EXISTS (
       SELECT 1 FROM public.anomaly_alerts a
        WHERE a.org_id = p_org AND a.rule = p_rule AND a.recorded_at > since
          AND a.api_key_id IS NOT DISTINCT FROM p_api_key
          AND a.budget_id IS NOT DISTINCT FROM p_budget) THEN
    RETURN 0;
  END IF;
  INSERT INTO public.anomaly_alerts (id, org_id, rule, api_key_id, budget_id, window_start,
      window_end, observed, threshold, observed_micros, limit_micros, kill_switch_id, switch_scope,
      recorded_at)
    VALUES (gen_random_uuid(), p_org, p_rule, p_api_key, p_budget, p_window_start, p_window_end,
      p_observed, p_threshold, p_observed_micros, p_limit_micros, ks,
      CASE WHEN ks IS NOT NULL THEN sc END, clock_timestamp());
  RETURN 1;
END
$$;
--> statement-breakpoint
-- Internal: the rules of spec §2 for one org, over that org's rows only, on the database clock.
-- Events before the subject's switch was last turned off do not count (spec §4).
CREATE FUNCTION scan_org_anomalies(p_org uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  st public.anomaly_settings%ROWTYPE;
  t timestamptz := clock_timestamp();
  n integer := 0;
  k uuid;
  b public.budgets%ROWTYPE;
  t_off timestamptz;
  w0 timestamptz;
  cnt integer;
  held numeric;
  l numeric;
  d numeric;
  scaled numeric;
  total numeric;
BEGIN
  SELECT s.* INTO st FROM public.anomaly_settings s WHERE s.org_id = p_org;
  IF NOT FOUND THEN
    st.spend_rate_enabled := true; st.spend_rate_threshold := 50; st.spend_rate_auto_switch := false;
    st.failure_burst_enabled := true; st.failure_burst_threshold := 5;
    st.failure_burst_auto_switch := true; st.overage_enabled := true;
  END IF;

  IF st.failure_burst_enabled THEN
    FOR k IN SELECT DISTINCT a.api_key_id
               FROM public.action_events e JOIN public.actions a ON a.id = e.action_id
              WHERE e.org_id = p_org AND e.axis = 'execution' AND e.to_status IN ('FAILED', 'UNKNOWN')
                AND e.recorded_at > t - interval '15 minutes' AND a.api_key_id IS NOT NULL
              ORDER BY 1 LOOP
      SELECT coalesce(max(s.occurred_at), '-infinity') INTO t_off FROM public.kill_switches s
        WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = k AND s.state = 'off';
      w0 := greatest(t - interval '15 minutes', t_off);
      SELECT count(DISTINCT a.id) INTO cnt
        FROM public.action_events e JOIN public.actions a ON a.id = e.action_id
       WHERE e.org_id = p_org AND e.axis = 'execution' AND e.to_status IN ('FAILED', 'UNKNOWN')
         AND e.recorded_at > w0 AND e.recorded_at <= t
         AND a.api_key_id = k AND a.execution_status IN ('FAILED', 'UNKNOWN');
      IF cnt >= st.failure_burst_threshold THEN
        n := n + public.record_anomaly(p_org, 'failure_burst', k, NULL, w0, t, interval '15 minutes',
                                       cnt, st.failure_burst_threshold, NULL, NULL,
                                       st.failure_burst_auto_switch);
      END IF;
    END LOOP;
  END IF;

  IF st.spend_rate_enabled OR st.overage_enabled THEN
    SELECT coalesce(max(s.occurred_at), '-infinity') INTO t_off FROM public.kill_switches s
      WHERE s.scope = 'org' AND s.org_id = p_org AND s.state = 'off';
    FOR b IN SELECT x.* FROM public.budgets x WHERE x.org_id = p_org AND x.period = 'month'
              ORDER BY x.id LOOP
      IF st.overage_enabled THEN
        w0 := t - interval '60 minutes';
        SELECT count(DISTINCT ce.operation_id) INTO cnt
          FROM public.cost_entries ce JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
         WHERE cr.budget_id = b.id AND ce.kind = 'overage' AND ce.recorded_at > w0 AND ce.recorded_at <= t;
        IF cnt >= 1 THEN
          n := n + public.record_anomaly(p_org, 'overage', NULL, b.id, w0, t, interval '60 minutes',
                                         cnt, 1, NULL, NULL, false);
        END IF;
      END IF;
      IF st.spend_rate_enabled AND b.limit_micros > 0 THEN
        w0 := greatest(t - interval '60 minutes', t_off);
        -- Held: what the reserve step counts as held now, of the holds made in the window.
        SELECT coalesce(sum(cr.amount_micros), 0) INTO held FROM public.cost_reservations cr
         WHERE cr.budget_id = b.id AND cr.created_at > w0 AND cr.created_at <= t
           AND ((cr.status = 'RESERVED' AND cr.expires_at > t) OR cr.status = 'PENDING');
        -- Spent: the entries recorded in the window, chosen as the reserve step chooses them
        -- (0050): adjustments, and reconciled where the operation has one, else metered. Exact:
        -- every fraction is brought to the least common denominator; nothing is divided.
        l := 1;
        FOR d IN SELECT DISTINCT ce.amount_den
                   FROM public.cost_entries ce JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
                  WHERE cr.budget_id = b.id AND ce.recorded_at > w0 AND ce.recorded_at <= t LOOP
          l := lcm(l, d);
        END LOOP;
        SELECT coalesce(sum(ce.amount_num * div(l, ce.amount_den)), 0) INTO scaled
          FROM public.cost_entries ce JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
         WHERE cr.budget_id = b.id AND ce.recorded_at > w0 AND ce.recorded_at <= t
           AND (ce.kind = 'adjustment'
                OR ce.kind = CASE WHEN EXISTS (SELECT 1 FROM public.cost_entries r
                                                WHERE r.operation_id = ce.operation_id AND r.kind = 'reconciled')
                                  THEN 'reconciled' ELSE 'metered' END);
        total := held * l + greatest(scaled, 0);  -- in units of 1/l micro
        IF total > 0 AND total * 100 >= st.spend_rate_threshold::numeric * b.limit_micros * l THEN
          n := n + public.record_anomaly(p_org, 'spend_rate', NULL, b.id, w0, t, interval '60 minutes',
                 least(div(total * 100, b.limit_micros * l), 2147483647)::integer,
                 st.spend_rate_threshold, div(total + l - 1, l), b.limit_micros,
                 st.spend_rate_auto_switch);
        END IF;
      END IF;
    END LOOP;
  END IF;
  RETURN n;
END
$$;
--> statement-breakpoint
-- The worker's tick (spec §6): every org with a bad end, a hold or a cost entry in the last 60
-- minutes, in id order, each under its anomaly lock; an org another scan holds is skipped.
-- Each org is evaluated in its own subtransaction: an error in one org undoes that org's alert
-- and switch only, and the org is reported in failed_orgs; the others keep theirs (review of
-- #793). Returns the number of alerts written. READ COMMITTED only (as a switch); a wait for a
-- switch's locks is bounded (2 s unless the caller set its own lock_timeout).
CREATE FUNCTION scan_anomalies(OUT alerts integer, OUT failed_orgs uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  o uuid;
BEGIN
  alerts := 0;
  failed_orgs := '{}';
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'anomaly scan: READ COMMITTED only' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('lock_timeout') IN ('0', '0ms') THEN
    PERFORM set_config('lock_timeout', '2s', true);
  END IF;
  FOR o IN SELECT c.org_id FROM (
             SELECT e.org_id FROM public.action_events e
              WHERE e.recorded_at > t - interval '60 minutes' AND e.axis = 'execution'
                AND e.to_status IN ('FAILED', 'UNKNOWN')
             UNION SELECT cr.org_id FROM public.cost_reservations cr
              WHERE cr.created_at > t - interval '60 minutes'
             UNION SELECT ce.org_id FROM public.cost_entries ce
              WHERE ce.recorded_at > t - interval '60 minutes') c
           ORDER BY 1 LOOP
    INSERT INTO public.anomaly_locks (org_id) VALUES (o) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM public.anomaly_locks x WHERE x.org_id = o FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    BEGIN
      alerts := alerts + public.scan_org_anomalies(o);
    EXCEPTION WHEN OTHERS THEN
      failed_orgs := failed_orgs || o;
      RAISE WARNING 'anomaly scan: organization % failed: % (%)', o, SQLERRM, SQLSTATE;
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
-- Who set each switch of an org the session can see, by its latest row: 'person', 'system' or
-- 'operator' (the account lock, which the tenant meets as account_locked anyway). Never a
-- reason, a label or a user id; an org the session cannot see is refused, as kill_switch_state.
CREATE FUNCTION kill_switch_set_by(p_org uuid)
RETURNS TABLE (scope text, api_key_id uuid, state text, set_by text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF public.app_org_visible(p_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'kill switch: organization not visible' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT DISTINCT ON (s.scope, s.api_key_id) s.scope, s.api_key_id, s.state,
      CASE s.actor_kind WHEN 'user' THEN 'person' ELSE s.actor_kind END
    FROM public.kill_switches s
    WHERE s.org_id = p_org AND s.scope IN ('org', 'api_key')
    ORDER BY s.scope, s.api_key_id, s.seq DESC;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION kill_switch_set_by(uuid), stamp_anomaly_settings_event(),
  set_anomaly_settings(uuid, boolean, integer, boolean, boolean, integer, boolean, boolean),
  record_anomaly(uuid, text, uuid, uuid, timestamptz, timestamptz, interval, integer, integer, numeric, numeric, boolean),
  scan_org_anomalies(uuid), scan_anomalies() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  set_anomaly_settings(uuid, boolean, integer, boolean, boolean, integer, boolean, boolean),
  scan_anomalies(), kill_switch_set_by(uuid) TO levyrail_app;
