CREATE TABLE "cost_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cost_alerts_kind_known" CHECK ("cost_alerts"."kind" IN ('usage_mismatch'))
);
--> statement-breakpoint
ALTER TABLE "usage_records" DROP CONSTRAINT "usage_records_provider_request_key";--> statement-breakpoint
ALTER TABLE "usage_records" DROP CONSTRAINT "usage_records_operation_key";--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "input_tokens" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "output_tokens" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "source" text DEFAULT 'provider' NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "amount_micros" numeric;--> statement-breakpoint
ALTER TABLE "cost_alerts" ADD CONSTRAINT "cost_alerts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_alerts" ADD CONSTRAINT "cost_alerts_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cost_alerts_org_idx" ON "cost_alerts" USING btree ("org_id","recorded_at");--> statement-breakpoint
CREATE UNIQUE INDEX "usage_records_provider_request_key" ON "usage_records" USING btree ("provider","provider_request_id") WHERE "usage_records"."source" = 'provider';--> statement-breakpoint
CREATE UNIQUE INDEX "usage_records_operation_key" ON "usage_records" USING btree ("operation_id") WHERE "usage_records"."source" = 'provider';--> statement-breakpoint
CREATE UNIQUE INDEX "usage_records_org_reported_key" ON "usage_records" USING btree ("org_id","provider","provider_request_id") WHERE "usage_records"."source" = 'self_reported';--> statement-breakpoint
CREATE INDEX "usage_records_operation_idx" ON "usage_records" USING btree ("operation_id");--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_source_known" CHECK ("usage_records"."source" IN ('provider', 'self_reported'));--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_source_shape" CHECK (("usage_records"."source" = 'provider' AND "usage_records"."input_tokens" IS NOT NULL AND "usage_records"."output_tokens" IS NOT NULL AND "usage_records"."amount_micros" IS NULL) OR ("usage_records"."source" = 'self_reported' AND "usage_records"."input_tokens" IS NULL AND "usage_records"."output_tokens" IS NULL AND "usage_records"."amount_micros" IS NOT NULL AND btrim("usage_records"."provider") <> ''));--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_amount_micros_integer" CHECK ("usage_records"."amount_micros" >= 0 AND "usage_records"."amount_micros" = trunc("usage_records"."amount_micros") AND "usage_records"."amount_micros" <= 9223372036854775807);
--> statement-breakpoint
-- LEV-012 S6a (docs/lev-012/spec.md §8.1; ADR-004b §1–§2; ADR-007 §2.6). Usage is written by
-- two SECURITY DEFINER paths, each in one transaction with its entries and its cost event:
-- record_usage (a `generate` operation, the provider's token counts) and record_reported_usage
-- (an `action` operation, the amounts its executor reported). The runtime role still writes
-- none of these tables.
GRANT SELECT ON cost_alerts TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "cost_alerts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cost_alerts_tenant ON "cost_alerts" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER cost_alerts_same_org BEFORE INSERT ON "cost_alerts"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('operation_id:model_operations');
--> statement-breakpoint
CREATE TRIGGER cost_alerts_append_only BEFORE UPDATE OR DELETE ON "cost_alerts"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_alerts_no_truncate BEFORE TRUNCATE ON "cost_alerts"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- As 0050, with the usage of an `action` operation: self-reported, with no provider to match,
-- at most 50 rows per operation. Provider usage belongs to a `generate` operation, as before.
CREATE OR REPLACE FUNCTION stamp_cost_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur text;
  prov text;
  st text;
  k text;
BEGIN
  NEW.recorded_at := now();
  -- The writing transaction, never the caller's (0022).
  NEW.created_xact := pg_current_xact_id()::text;
  SELECT CASE o.kind WHEN 'action' THEN o.currency ELSE pv.currency END, o.provider, o.cost_status, o.kind
    INTO cur, prov, st, k
    FROM public.model_operations o LEFT JOIN public.price_versions pv ON pv.id = o.price_version_id
    WHERE o.id = NEW.operation_id;
  IF TG_TABLE_NAME = 'usage_records' THEN
    IF NEW.source = 'self_reported' THEN
      IF k IS DISTINCT FROM 'action' OR st IS DISTINCT FROM 'PENDING' THEN
        RAISE EXCEPTION 'usage_records: self-reported usage belongs to a PENDING action operation'
          USING ERRCODE = 'check_violation';
      END IF;
      IF (SELECT count(*) FROM public.usage_records u WHERE u.operation_id = NEW.operation_id) >= 50 THEN
        RAISE EXCEPTION 'usage_records: an operation takes at most 50 usage items'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.provider IS DISTINCT FROM prov OR st IS DISTINCT FROM 'PENDING' THEN
      RAISE EXCEPTION 'usage_records: usage belongs to a PENDING operation of the same provider'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.currency IS DISTINCT FROM cur THEN
      RAISE EXCEPTION 'cost_entries: the currency is not the operation''s price currency'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (CASE NEW.kind WHEN 'metered' THEN st = 'PENDING' WHEN 'overage' THEN st = 'PENDING'
                      WHEN 'reconciled' THEN st = 'METERED' ELSE true END) IS NOT TRUE THEN
      RAISE EXCEPTION 'cost_entries: a % entry does not fit an operation that is %', NEW.kind, st
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- guard_cost_rows (0018) + over_estimate: set once, false → true, only by the cost event that
-- meters the operation.
CREATE OR REPLACE FUNCTION guard_cost_rows() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[];
  op uuid;
  next_status text;
BEGIN
  mutable := CASE TG_TABLE_NAME WHEN 'cost_reservations' THEN ARRAY['status', 'released_at']
                                ELSE ARRAY['cost_status', 'over_estimate'] END;
  IF TG_OP = 'UPDATE' THEN
    op := CASE TG_TABLE_NAME WHEN 'cost_reservations' THEN (to_jsonb(OLD)->>'operation_id')::uuid
                             ELSE (to_jsonb(OLD)->>'id')::uuid END;
    next_status := coalesce(to_jsonb(NEW)->>'status', to_jsonb(NEW)->>'cost_status');
  END IF;
  IF TG_OP <> 'UPDATE' OR pg_trigger_depth() < 2
     OR current_setting('levyrail.cost_apply', true) IS DISTINCT FROM op::text || ':' || next_status
     OR (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable)
     -- RELEASED is final; released_at is set once (as closed_at in guard_actions, 0013).
     OR to_jsonb(OLD)->>'status' = 'RELEASED' OR to_jsonb(OLD)->>'cost_status' = 'RELEASED'
     -- over_estimate is set once, with the metering event (0054), and never cleared.
     OR (to_jsonb(OLD)->>'over_estimate' = 'true' AND to_jsonb(NEW)->>'over_estimate' = 'false')
     OR ((to_jsonb(NEW)->>'over_estimate') IS DISTINCT FROM (to_jsonb(OLD)->>'over_estimate')
         AND next_status IS DISTINCT FROM 'METERED') THEN
    RAISE EXCEPTION '%: changes only through cost_events', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- apply_cost_event (0022) with: the metering of an `action` operation, and the consequences of
-- an overage entry (over_estimate, the budget blocked). Names are now schema-qualified.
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
           AND EXISTS (SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id
                         AND e.kind = 'metered' AND e.created_xact = xact
                         AND e.source_ref = 'operator:' || NEW.id::text
                         AND e.amount_num = r.amount_micros AND e.amount_den = 1))
     -- ADR-004b §3: only a user of the operation's own org settles an unknown outcome.
     OR (r.status = 'PENDING' AND NEW.to_status = 'RELEASED' AND NEW.actor_kind = 'user'
           AND NEW.reason IS NOT DISTINCT FROM 'operator_not_charged'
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
  over := NEW.to_status = 'METERED' AND EXISTS (
    SELECT 1 FROM public.cost_entries e WHERE e.operation_id = NEW.operation_id
      AND e.kind = 'overage' AND e.created_xact = xact);
  UPDATE public.model_operations SET cost_status = NEW.to_status, over_estimate = over_estimate OR over
    WHERE id = NEW.operation_id;
  IF over AND b.blocked_at IS NULL THEN
    UPDATE public.budgets SET blocked_at = now(), blocked_reason = 'overage' WHERE id = b.id;
  END IF;
  PERFORM set_config('levyrail.cost_apply', '', true);
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- record_usage (ADR-004b §2): the provider's usage of a `generate` operation, once.
-- The org comes from app.org_id. Lock order: budget, then reservation. Entries are stamped on
-- the database clock (issue #745 item 1). Returns:
--   'metered'    usage row, metered entry (exact: tokens × the tier of the actual input tokens of
--                the operation's price version), PENDING → METERED; above the hold also an
--                overage entry for the exact difference, over_estimate, the budget blocked;
--   'duplicate'  this request id is already recorded for this operation with these numbers;
--   'mismatch'   the request id is recorded with other numbers or for another operation, or the
--                operation has its usage under another id: nothing changes but a usage_mismatch
--                alert on this operation.
-- Errors, by message prefix (check_violation unless noted): operation_not_found (unknown,
-- another tenant's, or an `action` operation; no org: insufficient_privilege), usage_invalid
-- (invalid_parameter_value), hold_not_pending (no usage recorded and the hold is not PENDING).
-- Usage after the hold's expires_at is metered normally: the hold is PENDING and still counted.
CREATE FUNCTION record_usage(p_operation uuid, p_provider_request_id text, p_input_tokens integer, p_output_tokens integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  o public.model_operations%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  seen public.usage_records%ROWTYPE;
  tier public.price_tiers%ROWTYPE;
  cur text;
  usage_id uuid := gen_random_uuid();
  t timestamptz;
  num numeric;
  den numeric := 1000000;
  g numeric;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_input_tokens IS NULL OR p_output_tokens IS NULL OR p_input_tokens < 0 OR p_output_tokens < 0
     OR regexp_replace(coalesce(p_provider_request_id, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') = '' THEN
    RAISE EXCEPTION 'usage_invalid: a request id and token counts of 0 or more are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO o FROM public.model_operations x
      WHERE x.id = p_operation AND x.org_id = org AND x.kind = 'generate';
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  -- Recorded before? By this request id (for the provider) or for this operation.
  SELECT * INTO seen FROM public.usage_records u
    WHERE u.source = 'provider'
      AND ((u.provider = o.provider AND u.provider_request_id = p_provider_request_id)
           OR u.operation_id = o.id)
    ORDER BY (u.operation_id = o.id) DESC LIMIT 1;
  IF FOUND THEN
    IF seen.operation_id = o.id AND seen.provider_request_id = p_provider_request_id
       AND seen.input_tokens = p_input_tokens AND seen.output_tokens = p_output_tokens THEN
      RETURN 'duplicate';
    END IF;
    -- The alert says what arrived; of the stored row only what belongs to this operation.
    INSERT INTO public.cost_alerts (id, org_id, operation_id, kind, data)
      VALUES (gen_random_uuid(), org, o.id, 'usage_mismatch', jsonb_build_object(
        'provider_request_id', p_provider_request_id,
        'input_tokens', p_input_tokens, 'output_tokens', p_output_tokens,
        'recorded', CASE WHEN seen.operation_id = o.id THEN jsonb_build_object(
          'provider_request_id', seen.provider_request_id,
          'input_tokens', seen.input_tokens, 'output_tokens', seen.output_tokens) END));
    RETURN 'mismatch';
  END IF;
  IF r.status <> 'PENDING' THEN
    RAISE EXCEPTION 'hold_not_pending: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  SELECT pv.currency INTO cur FROM public.price_versions pv WHERE pv.id = o.price_version_id;
  -- The tier of the tokens actually sent (not of the cap): the first whose bound holds them,
  -- else the unbounded one.
  SELECT * INTO tier FROM public.price_tiers pt
    WHERE pt.price_version_id = o.price_version_id
      AND (pt.max_prompt_tokens IS NULL OR pt.max_prompt_tokens >= p_input_tokens)
    ORDER BY pt.max_prompt_tokens NULLS LAST LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'usage_invalid: no price tier for % input tokens', p_input_tokens
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  num := p_input_tokens::numeric * tier.input_micros_per_mtok
       + p_output_tokens::numeric * tier.output_micros_per_mtok;
  IF num = 0 THEN
    den := 1;
  ELSE
    g := gcd(num, den);
    num := div(num, g); -- div: an integer quotient with scale 0
    den := div(den, g);
  END IF;
  t := clock_timestamp();
  BEGIN
    INSERT INTO public.usage_records (id, org_id, operation_id, provider, provider_request_id,
        input_tokens, output_tokens, source)
      VALUES (usage_id, org, o.id, o.provider, p_provider_request_id, p_input_tokens, p_output_tokens,
        'provider');
  EXCEPTION WHEN unique_violation THEN
    -- The id was recorded for an operation of another budget while this call waited (the
    -- budget lock does not serialise those): the same answer as when it is seen above.
    INSERT INTO public.cost_alerts (id, org_id, operation_id, kind, data)
      VALUES (gen_random_uuid(), org, o.id, 'usage_mismatch', jsonb_build_object(
        'provider_request_id', p_provider_request_id,
        'input_tokens', p_input_tokens, 'output_tokens', p_output_tokens, 'recorded', NULL));
    RETURN 'mismatch';
  END;
  INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency,
      source_ref, occurred_at)
    VALUES (gen_random_uuid(), org, o.id, 'metered', num, den, cur, 'usage:' || usage_id::text, t);
  -- Exact comparison with the hold: num/den > amount  ⇔  num > amount × den.
  IF num > r.amount_micros * den THEN
    INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency,
        source_ref, occurred_at)
      VALUES (gen_random_uuid(), org, o.id, 'overage', num - r.amount_micros * den, den, cur,
        'usage:' || usage_id::text, t);
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, occurred_at)
    VALUES (gen_random_uuid(), org, o.id, 'PENDING', 'METERED', t);
  RETURN 'metered';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_usage(uuid, text, integer, integer) FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_usage(uuid, text, integer, integer) TO levyrail_app;
--> statement-breakpoint
-- record_reported_usage (ADR-007 §2.6): what the executor of an `action` operation reported,
-- metered once. p_items is a JSON array of at most 50 objects
--   { "provider": text, "provider_request_id": text, "amount_micros": "<integer string>" }
-- in the operation's currency. One row comes back per item, in order: 'recorded' (a usage row
-- and a metered entry) or 'duplicate' (the org has already recorded this provider and request
-- id, in this list or ever before: not counted). An empty list meters 0. Above the hold: one
-- overage entry for the exact difference, over_estimate, the budget blocked. Then
-- PENDING → METERED (reason self_reported), all in one transaction.
-- Errors as record_usage; usage_invalid names the item. No runtime role may call it: its only
-- caller is the result report (S7), itself SECURITY DEFINER, whose row is the evidence.
CREATE FUNCTION record_reported_usage(p_operation uuid, p_items jsonb)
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
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, occurred_at)
    VALUES (gen_random_uuid(), org, o.id, 'PENDING', 'METERED', 'self_reported', t);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_reported_usage(uuid, jsonb) FROM PUBLIC, levyrail_auth, levyrail_app;
