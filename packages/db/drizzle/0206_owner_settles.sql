CREATE TABLE "budget_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"budget_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"operation_id" uuid,
	"block_id" uuid,
	"actor_user_id" uuid,
	"note" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_events_kind_known" CHECK ("budget_events"."kind" IN ('blocked', 'cleared')),
	CONSTRAINT "budget_events_shape" CHECK (CASE "budget_events"."kind"
        WHEN 'blocked' THEN "budget_events"."reason" IS NOT NULL AND num_nonnulls("budget_events"."block_id", "budget_events"."actor_user_id", "budget_events"."note") = 0
        ELSE num_nulls("budget_events"."block_id", "budget_events"."actor_user_id", "budget_events"."note") = 0 AND num_nonnulls("budget_events"."reason", "budget_events"."operation_id") = 0 END)
);
--> statement-breakpoint
ALTER TABLE "budget_events" ADD CONSTRAINT "budget_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_events" ADD CONSTRAINT "budget_events_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_events" ADD CONSTRAINT "budget_events_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_events" ADD CONSTRAINT "budget_events_block_id_budget_events_id_fk" FOREIGN KEY ("block_id") REFERENCES "public"."budget_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_events" ADD CONSTRAINT "budget_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_events_cleared_once" ON "budget_events" USING btree ("block_id");--> statement-breakpoint
CREATE INDEX "budget_events_budget_idx" ON "budget_events" USING btree ("budget_id","occurred_at");
--> statement-breakpoint
-- Hand-written from here. ADR-004d (R5-1, C-5, R3-8, R6-M2): an owner settles a held cost and clears a
-- budget block. The migration number is provisional.
-- * budget_events: append-only; one `blocked` row for every overage, also while the budget is blocked
--   already, and one `cleared` row for each block a person cleared, in the transaction of the change
--   (hard rule 3). The app reads its own org's rows and writes none. A note is content: an erasure
--   turns it into its tombstone.
-- * block_budget(), require_owner(), metered_before(): internal, no runtime role. A trigger gives a
--   block its row when an older body, or a hand, wrote the mark alone.
-- * clear_budget_block() (levyrail_app): an owner clears one block; the budget opens with the last.
-- * apply_cost_event (0054), record_reported_usage (0196) and operator_settle_unknown (0056): the
--   bodies as they were, but for the places marked 0206.
-- An app of the release before works on this: no route calls the settlement yet, and the reports it
-- sends write the new rows by themselves.
REVOKE ALL ON "budget_events" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "budget_events" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "budget_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY budget_events_read ON "budget_events" FOR SELECT TO levyrail_app USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER budget_events_append_only BEFORE UPDATE OR DELETE ON "budget_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER budget_events_no_truncate BEFORE TRUNCATE ON "budget_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER budget_events_same_org BEFORE INSERT ON "budget_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('budget_id:budgets', 'operation_id:model_operations',
    'block_id:budget_events', 'actor_user_id:users');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "budget_events"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'note');
--> statement-breakpoint
INSERT INTO "erasure_columns" ("tbl", "col", "kind", "pos") VALUES ('budget_events', 'note', 'plain', 1);
--> statement-breakpoint
-- A budget that is blocked now: its block has no known cause here, and can be cleared like any other.
INSERT INTO "budget_events" ("id", "org_id", "budget_id", "kind", "reason", "occurred_at")
  SELECT gen_random_uuid(), b.org_id, b.id, 'blocked', b.blocked_reason, b.blocked_at
    FROM "budgets" b WHERE b.blocked_at IS NOT NULL;
--> statement-breakpoint
-- The exact sum of an operation's metered entries but for one source, as num/den in lowest terms.
CREATE FUNCTION metered_before(p_operation uuid, p_but_source text)
RETURNS TABLE (num numeric, den numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e record;
  g numeric;
BEGIN
  num := 0; den := 1;
  FOR e IN SELECT ce.amount_num, ce.amount_den FROM public.cost_entries ce
             WHERE ce.operation_id = p_operation AND ce.kind = 'metered'
               AND ce.source_ref IS DISTINCT FROM p_but_source LOOP
    num := num * e.amount_den + e.amount_num * den;
    den := den * e.amount_den;
    g := gcd(num, den);
    -- div(): exact, and without the 20 decimals of `/`.
    IF g > 1 THEN num := div(num, g); den := div(den, g); END IF;
  END LOOP;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
-- A person with the role `owner` of exactly this org. The erasure gate before the users row, and that row
-- FOR SHARE, as check_admin_actor (0111): a change of role waits for the write, or the write for it.
CREATE FUNCTION require_owner(p_org uuid, p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r text;
BEGIN
  PERFORM public.erasure_pass(p_org);
  SELECT u.role INTO r FROM public.users u WHERE u.id = p_user AND u.org_id = p_org FOR SHARE;
  IF r IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'not_owner: only an owner of this org decides about its money'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
--> statement-breakpoint
-- One block: its row, always; the budget's mark, once. The caller holds the budget's row.
CREATE FUNCTION block_budget(p_budget uuid, p_operation uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.budget_events (id, org_id, budget_id, kind, reason, operation_id, occurred_at)
    SELECT gen_random_uuid(), b.org_id, b.id, 'blocked', p_reason, p_operation, clock_timestamp()
      FROM public.budgets b WHERE b.id = p_budget;
  UPDATE public.budgets SET blocked_at = now(), blocked_reason = p_reason
    WHERE id = p_budget AND blocked_at IS NULL;
END
$$;
--> statement-breakpoint
-- A budget is never blocked without a block to clear: a report that ran the bodies of the release before
-- while this migration waited for it writes the mark alone, and so would a hand. A block is in force when
-- it is not cleared and not older than the mark: a mark taken away by hand ends the blocks before it.
CREATE FUNCTION budget_block_has_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.budget_events e WHERE e.budget_id = NEW.id AND e.kind = 'blocked'
                    AND e.occurred_at >= NEW.blocked_at
                    AND NOT EXISTS (SELECT 1 FROM public.budget_events x WHERE x.block_id = e.id)) THEN
    INSERT INTO public.budget_events (id, org_id, budget_id, kind, reason, occurred_at)
      VALUES (gen_random_uuid(), NEW.org_id, NEW.id, 'blocked', NEW.blocked_reason, NEW.blocked_at);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER budgets_block_has_event AFTER UPDATE ON "budgets"
  FOR EACH ROW WHEN (OLD.blocked_at IS NULL AND NEW.blocked_at IS NOT NULL)
  EXECUTE FUNCTION budget_block_has_event();
--> statement-breakpoint
-- clear_budget_block (ADR-004d §2.2 point 3): one block, by an owner of the session's org, with a note.
-- A block cleared already gives its stored clearing and writes nothing. `budget_open` says whether any
-- block is left. Errors by prefix: block_not_found (unknown, not a block, another org's, a user of
-- another org), clear_invalid (no note), not_owner.
CREATE FUNCTION clear_budget_block(p_block uuid, p_user uuid, p_note text)
RETURNS TABLE (block_id uuid, cleared_at timestamptz, cleared_by uuid, note text, budget_open boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  org uuid := public.app_current_org_id();
  bu uuid;
  c public.budget_events%ROWTYPE;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'block_not_found: no org in the session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF regexp_replace(coalesce(p_note, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') = '' THEN
    RAISE EXCEPTION 'clear_invalid: a note is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT e.budget_id INTO bu FROM public.budget_events e
    WHERE e.id = p_block AND e.org_id = org AND e.kind = 'blocked';
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = org) THEN
    RAISE EXCEPTION 'block_not_found: no such block' USING ERRCODE = 'check_violation';
  END IF;
  -- The budget's row first, as every writer of the budget: two clearings, or a clearing and a report,
  -- come one after the other.
  PERFORM 1 FROM public.budgets b WHERE b.id = bu FOR UPDATE;
  PERFORM public.require_owner(org, p_user);
  SELECT * INTO c FROM public.budget_events e WHERE e.block_id = p_block;
  IF NOT FOUND THEN
    INSERT INTO public.budget_events AS n (id, org_id, budget_id, kind, block_id, actor_user_id, note, occurred_at)
      VALUES (gen_random_uuid(), org, bu, 'cleared', p_block, p_user, p_note, clock_timestamp())
      RETURNING n.* INTO c;
    UPDATE public.budgets b SET blocked_at = NULL, blocked_reason = NULL
      WHERE b.id = bu AND b.blocked_at IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.budget_events e WHERE e.budget_id = bu AND e.kind = 'blocked'
           AND e.occurred_at >= b.blocked_at
           AND NOT EXISTS (SELECT 1 FROM public.budget_events x WHERE x.block_id = e.id));
  END IF;
  RETURN QUERY SELECT p_block, c.occurred_at, c.actor_user_id, c.note,
    (SELECT b.blocked_at IS NULL FROM public.budgets b WHERE b.id = bu);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION metered_before(uuid, text), require_owner(uuid, uuid), block_budget(uuid, uuid, text),
  budget_block_has_event(), clear_budget_block(uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION clear_budget_block(uuid, uuid, text) TO levyrail_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION apply_cost_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r public.cost_reservations%ROWTYPE;
  b public.budgets%ROWTYPE;
  op_kind text;
  over boolean;
  ok boolean;
  note text;
  xact text := pg_current_xact_id()::text;
  -- 0206: what was metered before this decision, exact (num/den in lowest terms).
  mn numeric;
  md numeric;
BEGIN
  SELECT bu.* INTO b FROM public.budgets bu JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = NEW.operation_id AND cr.org_id = NEW.org_id FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations
    WHERE operation_id = NEW.operation_id AND org_id = NEW.org_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cost event: no reservation for this operation'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT o.kind INTO op_kind FROM public.model_operations o WHERE o.id = NEW.operation_id;
  IF NEW.from_status IS DISTINCT FROM r.status THEN
    RAISE EXCEPTION 'cost event: operation % is %, not %', NEW.operation_id, r.status, NEW.from_status
      USING ERRCODE = 'check_violation'; -- not 40001: a stale event is not worth retrying
  END IF;
  -- IS NOT TRUE: a NULL anywhere refuses instead of slipping through.
  -- The note of an operator decision: a JSON string with a non-space character (Unicode spaces too).
  note := CASE WHEN jsonb_typeof(NEW.data->'note') = 'string' THEN NEW.data->>'note' END;
  IF NEW.actor_kind = 'user' THEN
    SELECT m.num, m.den INTO mn, md
      FROM public.metered_before(NEW.operation_id, 'operator:' || NEW.id::text) m;
  END IF;
  ok := (NEW.actor_kind = 'system' AND (
          (r.status = 'RESERVED' AND NEW.to_status = 'PENDING'
             AND r.expires_at > clock_timestamp() AND b.blocked_at IS NULL)
       OR (r.status = 'RESERVED' AND NEW.to_status = 'RELEASED' AND btrim(coalesce(NEW.reason, '')) <> '')
       OR (r.status = 'PENDING' AND NEW.to_status = 'RELEASED'
             AND NEW.reason IS NOT DISTINCT FROM 'provider_rejected'
             AND (NEW.data->>'http_status') IN ('400', '401', '403', '404', '413', '429')
             AND btrim(coalesce(NEW.data->>'error_class', '')) <> '')
       OR (r.status = 'METERED' AND NEW.to_status = 'RECONCILED'
             AND EXISTS (SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id
                           AND e.kind = 'reconciled' AND e.created_xact = xact))
       -- Metering from usage: the usage record and its metered entry, both of this transaction.
       -- An `action` operation is metered from what its executor reported, which may be nothing
       -- (an empty report meters 0): every metered entry it has is then one of this transaction
       -- and of a usage record of this transaction. (S7 adds the report row as its evidence;
       -- until then no runtime role can reach this path.)
       OR (r.status = 'PENDING' AND NEW.to_status = 'METERED' AND op_kind = 'action'
             AND NEW.reason IS NOT DISTINCT FROM 'self_reported'
             AND NOT EXISTS (SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id
                               AND e.kind = 'metered'
                               AND NOT EXISTS (SELECT 1 FROM public.usage_records u
                                                 WHERE u.operation_id = e.operation_id
                                                   AND e.source_ref = 'usage:' || u.id::text
                                                   AND u.created_xact = xact AND e.created_xact = xact)))
       OR (r.status = 'PENDING' AND NEW.to_status = 'METERED' AND op_kind = 'generate'
             AND EXISTS (SELECT 1 FROM public.usage_records u JOIN public.cost_entries e
                           ON e.operation_id = u.operation_id AND e.source_ref = 'usage:' || u.id::text
                         WHERE u.operation_id = NEW.operation_id AND u.created_xact = xact
                           AND e.kind = 'metered' AND e.created_xact = xact))))
     -- ADR-004b §3, charged at the cap: a user of the operation's own org, reason
     -- operator_charged_at_cap, a note, and a metered entry of this transaction equal to the cap
     -- whose source is this decision ('operator:<event id>').
     OR (r.status = 'PENDING' AND NEW.to_status = 'METERED' AND NEW.actor_kind = 'user'
           AND NEW.reason IS NOT DISTINCT FROM 'operator_charged_at_cap'
           AND regexp_replace(coalesce(note, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') <> ''
           -- 0206 (ADR-004d §2.4): the entry is the hold less what was metered already, exactly;
           -- none when that is the hold or more.
           AND CASE WHEN mn >= r.amount_micros * md THEN
                 NOT EXISTS (SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id
                               AND e.source_ref = 'operator:' || NEW.id::text)
               ELSE EXISTS (SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id
                         AND e.kind = 'metered' AND e.created_xact = xact
                         AND e.source_ref = 'operator:' || NEW.id::text
                         AND e.amount_num = r.amount_micros * md - mn AND e.amount_den = md) END)
     -- 0206 (ADR-004d §2.4): the rest was not charged: METERED at what was metered already.
     OR (r.status = 'PENDING' AND NEW.to_status = 'METERED' AND NEW.actor_kind = 'user'
           AND NEW.reason IS NOT DISTINCT FROM 'operator_rest_not_charged'
           AND regexp_replace(coalesce(note, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') <> ''
           AND mn > 0)
     -- ADR-004b §3: only a user of the operation's own org settles an unknown outcome.
     OR (r.status = 'PENDING' AND NEW.to_status = 'RELEASED' AND NEW.actor_kind = 'user'
           AND NEW.reason IS NOT DISTINCT FROM 'operator_not_charged'
           -- 0206: RELEASED keeps its one meaning, nothing was spent.
           AND mn = 0
           AND regexp_replace(coalesce(note, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') <> '');
  IF NEW.actor_kind = 'user' AND (SELECT u.org_id FROM public.users u WHERE u.id = NEW.actor_user_id)
       IS DISTINCT FROM NEW.org_id THEN
    ok := false;
  END IF;
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'cost event: % → % is not allowed here', r.status, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.recorded_at := now();
  NEW.seq := coalesce((SELECT max(seq) FROM public.cost_events WHERE operation_id = NEW.operation_id), 0) + 1;
  PERFORM set_config('levyrail.cost_apply', NEW.operation_id::text || ':' || NEW.to_status, true);
  UPDATE public.cost_reservations SET
    status = NEW.to_status,
    released_at = CASE WHEN NEW.to_status = 'RELEASED' THEN now() ELSE NULL END
  WHERE id = r.id AND released_at IS NULL;
  -- ADR-004b §1: an overage entry written with the metering marks the operation and blocks the
  -- budget, in this transaction (the budget row is locked above).
  -- 0206: an overage written earlier, with a held report (0196), marks the operation now and
  -- blocks nothing a second time: that report has blocked the budget already.
  over := NEW.to_status = 'METERED' AND EXISTS (
    SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id
      AND e.kind = 'overage' AND e.created_xact = xact);
  UPDATE public.model_operations SET cost_status = NEW.to_status,
      over_estimate = over_estimate OR (NEW.to_status = 'METERED' AND EXISTS (
        SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id AND e.kind = 'overage'))
    WHERE id = NEW.operation_id;
  IF over THEN
    PERFORM public.block_budget(b.id, NEW.operation_id, 'overage');
  END IF;
  PERFORM set_config('levyrail.cost_apply', '', true);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_reported_usage(p_operation uuid, p_items jsonb)
RETURNS TABLE (item integer, provider text, provider_request_id text, status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  org uuid := public.app_current_org_id();
  o public.model_operations%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  it jsonb;
  n integer := 0;
  amount numeric;
  total numeric := 0;
  usage_id uuid;
  t timestamptz;
  p text;
  rid text;
  holder uuid;
  held jsonb := '[]'::jsonb;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) > 50 THEN
    RAISE EXCEPTION 'usage_invalid: usage is a list of at most 50 items'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO o FROM public.model_operations x
      WHERE x.id = p_operation AND x.org_id = org AND x.kind = 'action';
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status <> 'PENDING' THEN
    RAISE EXCEPTION 'hold_not_pending: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  -- 0196 (C-4): a hold left PENDING by usage held elsewhere waits for an operator; it is not
  -- reported a second time.
  IF EXISTS (SELECT 1 FROM public.cost_alerts ca
               WHERE ca.operation_id = o.id AND ca.kind = 'usage_held_elsewhere')
     OR EXISTS (SELECT 1 FROM public.usage_records u WHERE u.operation_id = o.id) THEN
    RAISE EXCEPTION 'hold_not_pending: this operation''s usage is already reported'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Every item is checked before anything is written.
  FOR it IN SELECT e FROM jsonb_array_elements(p_items) AS x(e) LOOP
    n := n + 1;
    IF jsonb_typeof(it) <> 'object'
       OR coalesce(jsonb_typeof(it->'provider'), '') <> 'string' OR btrim(it->>'provider') = ''
       OR coalesce(jsonb_typeof(it->'provider_request_id'), '') <> 'string'
       OR btrim(it->>'provider_request_id') = ''
       OR coalesce(jsonb_typeof(it->'amount_micros'), '') <> 'string'
       -- Digits only (no sign, point or exponent), at most the 19 of the bigint range.
       OR (it->>'amount_micros') !~ '^(0|[1-9][0-9]{0,18})$'
       OR (it->>'amount_micros')::numeric > 9223372036854775807 THEN
      RAISE EXCEPTION 'usage_invalid: item % needs a provider, a provider_request_id and amount_micros as an integer string within the bigint range', n
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;
  t := clock_timestamp();
  n := 0;
  FOR it IN SELECT e FROM jsonb_array_elements(p_items) AS x(e) LOOP
    n := n + 1;
    p := it->>'provider';
    rid := it->>'provider_request_id';
    item := n; provider := p; provider_request_id := rid;
    amount := (it->>'amount_micros')::numeric;
    usage_id := gen_random_uuid();
    status := 'recorded';
    -- The unique index decides (org, provider, request id), also against a report of the same
    -- org on another budget that commits while this one runs.
    BEGIN
      INSERT INTO public.usage_records (id, org_id, operation_id, provider, provider_request_id,
          source, amount_micros)
        VALUES (usage_id, org, o.id, p, rid, 'self_reported', amount);
    EXCEPTION WHEN unique_violation THEN
      status := 'duplicate';
      -- 0196 (C-4, hard rule 7): an id held by a row of ANOTHER operation is not this
      -- operation's metering. The item is kept for an operator and the hold stays PENDING.
      SELECT u.operation_id INTO holder FROM public.usage_records u
        WHERE u.org_id = org AND u.provider = p AND u.provider_request_id = rid
          AND u.source = 'self_reported';
      IF holder IS DISTINCT FROM o.id THEN
        held := held || jsonb_build_array(jsonb_build_object('provider', p,
          'provider_request_id', rid, 'amount_micros', it->>'amount_micros', 'held_by', holder));
      END IF;
    END;
    IF status = 'recorded' THEN
      INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den,
          currency, source_ref, occurred_at)
        VALUES (gen_random_uuid(), org, o.id, 'metered', amount, 1, o.currency,
          'usage:' || usage_id::text, t);
      total := total + amount;
    END IF;
    RETURN NEXT;
  END LOOP;
  IF total > r.amount_micros THEN
    INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den,
        currency, source_ref, occurred_at)
      VALUES (gen_random_uuid(), org, o.id, 'overage', total - r.amount_micros, 1, o.currency,
        'reported', t);
  END IF;
  IF jsonb_array_length(held) > 0 THEN
    INSERT INTO public.cost_alerts (id, org_id, operation_id, kind, data)
      VALUES (gen_random_uuid(), org, o.id, 'usage_held_elsewhere', jsonb_build_object('items', held));
    -- No METERED event here, so apply_cost_event cannot see the overage entry: an overage of the
    -- recorded items blocks the budget as it would have (ADR-004b §1). over_estimate changes only
    -- with the METERED event (guard_cost_rows), so it waits for the operator's settlement.
    IF total > r.amount_micros THEN
      PERFORM public.block_budget(r.budget_id, o.id, 'overage');
    END IF;
    RETURN;
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, occurred_at)
    VALUES (gen_random_uuid(), org, o.id, 'PENDING', 'METERED', 'self_reported', t);
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION operator_settle_unknown(p_operation uuid, p_user uuid, p_decision text, p_note text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  o public.model_operations%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  ev uuid := gen_random_uuid();
  t timestamptz;
  cur text;
  mn numeric;
  md numeric;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('not_charged', 'charged_at_cap')
     OR regexp_replace(coalesce(p_note, ''), '[[:space:]  -​　]', '', 'g') = '' THEN
    RAISE EXCEPTION 'settle_invalid: a decision (not_charged or charged_at_cap) and a note are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The action's own row first (the lock order of the result report: action, budget,
  -- reservation). While its execution is DISPATCHING the outcome is not unknown yet: the token
  -- is live or about to end, and a report may still bring the real cost.
  PERFORM 1 FROM public.actions a
    WHERE a.id = (SELECT x.action_id FROM public.model_operations x
                    WHERE x.id = p_operation AND x.org_id = org)
    FOR UPDATE;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO o FROM public.model_operations x WHERE x.id = p_operation AND x.org_id = org;
  END IF;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = org) THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  -- 0206 (ADR-004d §2.1): the person who answers for the money, checked here and not only by the route.
  PERFORM public.require_owner(org, p_user);
  IF o.kind = 'action' AND (SELECT a.execution_status FROM public.actions a WHERE a.id = o.action_id)
       = 'DISPATCHING' THEN
    RAISE EXCEPTION 'outcome_not_unknown: the execution is still open; its report or its token''s expiry comes first'
      USING ERRCODE = 'check_violation';
  END IF;
  -- 0206 (ADR-004d §2.2): a generation call may still bring its usage for an hour after its start.
  IF o.kind = 'generate' AND r.status = 'PENDING' AND EXISTS (
       SELECT 1 FROM public.cost_events e WHERE e.operation_id = o.id AND e.to_status = 'PENDING'
          AND e.recorded_at > clock_timestamp() - interval '1 hour') THEN
    RAISE EXCEPTION 'outcome_not_unknown: the call started less than an hour ago; its usage may still come'
      USING ERRCODE = 'check_violation';
  END IF;
  -- 0206: a hold whose call has not started is not settled; nothing about it is unknown yet.
  IF r.status = 'RESERVED' THEN
    RAISE EXCEPTION 'outcome_not_unknown: the call has not started' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status <> 'PENDING' THEN
    RAISE EXCEPTION 'hold_not_pending: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  t := clock_timestamp();
  -- 0206 (ADR-004d §2.4): what was metered already is never counted again (hard rule 7).
  SELECT m.num, m.den INTO mn, md FROM public.metered_before(o.id, NULL) m;
  IF p_decision = 'charged_at_cap' AND mn < r.amount_micros * md THEN
    cur := CASE o.kind WHEN 'action' THEN o.currency
      ELSE (SELECT pv.currency FROM public.price_versions pv WHERE pv.id = o.price_version_id) END;
    INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency,
        source_ref, occurred_at)
      VALUES (gen_random_uuid(), org, o.id, 'metered', r.amount_micros * md - mn, md, cur, 'operator:' || ev::text, t);
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, data,
      occurred_at, actor_kind, actor_user_id)
    VALUES (ev, org, o.id, 'PENDING',
      CASE WHEN p_decision = 'charged_at_cap' OR mn > 0 THEN 'METERED' ELSE 'RELEASED' END,
      CASE WHEN p_decision = 'charged_at_cap' THEN 'operator_charged_at_cap'
           WHEN mn > 0 THEN 'operator_rest_not_charged' ELSE 'operator_not_charged' END,
      jsonb_build_object('note', p_note), t, 'user', p_user);
END
$$;
