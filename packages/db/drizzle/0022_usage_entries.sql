CREATE TABLE "cost_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_num" numeric NOT NULL,
	"amount_den" numeric NOT NULL,
	"currency" text NOT NULL,
	"source_ref" text NOT NULL,
	"level" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_xact" text DEFAULT (pg_current_xact_id())::text NOT NULL,
	CONSTRAINT "cost_entries_operation_kind_source_key" UNIQUE("operation_id","kind","source_ref"),
	CONSTRAINT "cost_entries_kind_known" CHECK ("cost_entries"."kind" IN ('metered', 'reconciled', 'adjustment', 'overage')),
	CONSTRAINT "cost_entries_amount_num_integer" CHECK ("cost_entries"."amount_num" = trunc("cost_entries"."amount_num")),
	CONSTRAINT "cost_entries_amount_den_integer" CHECK ("cost_entries"."amount_den" = trunc("cost_entries"."amount_den")),
	CONSTRAINT "cost_entries_amount_den_positive" CHECK ("cost_entries"."amount_den" > 0),
	CONSTRAINT "cost_entries_amount_canonical" CHECK ("cost_entries"."amount_num" BETWEEN -9223372036854775808 AND 9223372036854775807
        AND "cost_entries"."amount_den" <= 9223372036854775807
        AND (("cost_entries"."amount_num" = 0 AND "cost_entries"."amount_den" = 1)
          OR ("cost_entries"."amount_num" <> 0 AND gcd("cost_entries"."amount_num", "cost_entries"."amount_den") = 1))),
	CONSTRAINT "cost_entries_currency_code" CHECK ("cost_entries"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "cost_entries_level" CHECK (("cost_entries"."kind" = 'reconciled') = ("cost_entries"."level" IS NOT NULL)),
	CONSTRAINT "cost_entries_text" CHECK (btrim("cost_entries"."source_ref") <> '' AND ("cost_entries"."level" IS NULL OR btrim("cost_entries"."level") <> ''))
);
--> statement-breakpoint
CREATE TABLE "usage_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_request_id" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_xact" text DEFAULT (pg_current_xact_id())::text NOT NULL,
	CONSTRAINT "usage_records_provider_request_key" UNIQUE("provider","provider_request_id"),
	CONSTRAINT "usage_records_operation_key" UNIQUE("operation_id"),
	CONSTRAINT "usage_records_tokens" CHECK ("usage_records"."input_tokens" >= 0 AND "usage_records"."output_tokens" >= 0 AND btrim("usage_records"."provider_request_id") <> '')
);
--> statement-breakpoint
ALTER TABLE "cost_events" ADD COLUMN "actor_kind" text DEFAULT 'system' NOT NULL;--> statement-breakpoint
ALTER TABLE "cost_events" ADD COLUMN "actor_user_id" uuid;--> statement-breakpoint
ALTER TABLE "cost_entries" ADD CONSTRAINT "cost_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_entries" ADD CONSTRAINT "cost_entries_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_actor_kind_known" CHECK ("cost_events"."actor_kind" IN ('system', 'user'));--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_actor_user" CHECK (("cost_events"."actor_kind" = 'user') = ("cost_events"."actor_user_id" IS NOT NULL));
--> statement-breakpoint
-- LEV-004b-2 (ADR-004b §1, §3). The app reads usage and entries of its org; it never writes them:
-- the SECURITY DEFINER write paths (0023) do, in one transaction with their cost event.
GRANT SELECT ON usage_records, cost_entries TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "usage_records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY usage_records_tenant ON "usage_records" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "cost_entries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cost_entries_tenant ON "cost_entries" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER usage_records_same_org BEFORE INSERT ON "usage_records"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('operation_id:model_operations');
--> statement-breakpoint
CREATE TRIGGER cost_entries_same_org BEFORE INSERT ON "cost_entries"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('operation_id:model_operations');
--> statement-breakpoint
CREATE TRIGGER cost_events_same_org BEFORE INSERT ON "cost_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('actor_user_id:users');
--> statement-breakpoint
CREATE TRIGGER usage_records_append_only BEFORE UPDATE OR DELETE ON "usage_records"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER usage_records_no_truncate BEFORE TRUNCATE ON "usage_records"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_entries_append_only BEFORE UPDATE OR DELETE ON "cost_entries"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_entries_no_truncate BEFORE TRUNCATE ON "cost_entries"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Times and the entry's currency come from the database: recorded_at is the transaction time and
-- the currency is the operation's price currency.
CREATE OR REPLACE FUNCTION stamp_cost_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  cur text;
  prov text;
  st text;
BEGIN
  NEW.recorded_at := now();
  -- The writing transaction, never the caller's: evidence is "written by this transaction"
  -- (Codex review of #162 at 2e88b7b: equal start times do not identify a transaction).
  NEW.created_xact := pg_current_xact_id()::text;
  SELECT pv.currency, o.provider, o.cost_status INTO cur, prov, st
    FROM model_operations o JOIN price_versions pv ON pv.id = o.price_version_id
    WHERE o.id = NEW.operation_id;
  IF TG_TABLE_NAME = 'usage_records' THEN
    IF NEW.provider IS DISTINCT FROM prov OR st IS DISTINCT FROM 'PENDING' THEN
      RAISE EXCEPTION 'usage_records: usage belongs to a PENDING operation of the same provider'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.currency IS DISTINCT FROM cur THEN
      RAISE EXCEPTION 'cost_entries: the currency is not the operation''s price currency'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Metering and its overage happen while the call is PENDING; reconciliation once METERED; an
    -- adjustment at any time, a released operation included (ADR-004b §3).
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
CREATE TRIGGER usage_records_stamp BEFORE INSERT ON "usage_records"
  FOR EACH ROW EXECUTE FUNCTION stamp_cost_rows();
--> statement-breakpoint
CREATE TRIGGER cost_entries_stamp BEFORE INSERT ON "cost_entries"
  FOR EACH ROW EXECUTE FUNCTION stamp_cost_rows();
--> statement-breakpoint
-- The cost axis with its evidence (amends 0020, ADR-004b §1, §3):
--   PENDING → METERED     by the system: a usage record and its metered entry ('usage:<id>'), both
--                         written by this transaction; by a user of the operation's org: reason
--                         operator_charged_at_cap, a note, and a metered entry of this
--                         transaction equal to the cap, sourced 'operator:<event id>';
--   METERED → RECONCILED  only with a reconciled entry written by this transaction;
--   PENDING → RELEASED    by the system only for a documented provider rejection, or by a user of
--                         the operation's own org with reason operator_not_charged and a note.
-- Every other transition is the system's (independent review of 0022 at 13d5854).
CREATE OR REPLACE FUNCTION apply_cost_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  r cost_reservations%ROWTYPE;
  b budgets%ROWTYPE;
  ok boolean;
  note text;
  xact text := pg_current_xact_id()::text;
BEGIN
  SELECT bu.* INTO b FROM budgets bu JOIN cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = NEW.operation_id AND cr.org_id = NEW.org_id FOR UPDATE OF bu;
  SELECT * INTO r FROM cost_reservations
    WHERE operation_id = NEW.operation_id AND org_id = NEW.org_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cost event: no reservation for this operation'
      USING ERRCODE = 'check_violation';
  END IF;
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
             AND EXISTS (SELECT 1 FROM cost_entries e WHERE e.operation_id = NEW.operation_id
                           AND e.kind = 'reconciled' AND e.created_xact = xact))
       -- Metering from usage: the usage record and its metered entry, both of this transaction.
       OR (r.status = 'PENDING' AND NEW.to_status = 'METERED'
             AND EXISTS (SELECT 1 FROM usage_records u JOIN cost_entries e
                           ON e.operation_id = u.operation_id AND e.source_ref = 'usage:' || u.id::text
                         WHERE u.operation_id = NEW.operation_id AND u.created_xact = xact
                           AND e.kind = 'metered' AND e.created_xact = xact))))
     -- ADR-004b §3, charged at the cap: a user of the operation's own org, reason
     -- operator_charged_at_cap, a note, and a metered entry of this transaction equal to the cap
     -- whose source is this decision ('operator:<event id>').
     OR (r.status = 'PENDING' AND NEW.to_status = 'METERED' AND NEW.actor_kind = 'user'
           AND NEW.reason IS NOT DISTINCT FROM 'operator_charged_at_cap'
           AND regexp_replace(coalesce(note, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') <> ''
           AND EXISTS (SELECT 1 FROM cost_entries e WHERE e.operation_id = NEW.operation_id
                         AND e.kind = 'metered' AND e.created_xact = xact
                         AND e.source_ref = 'operator:' || NEW.id::text
                         AND e.amount_num = r.amount_micros AND e.amount_den = 1))
     -- ADR-004b §3: only a user of the operation's own org settles an unknown outcome.
     OR (r.status = 'PENDING' AND NEW.to_status = 'RELEASED' AND NEW.actor_kind = 'user'
           AND NEW.reason IS NOT DISTINCT FROM 'operator_not_charged'
           AND regexp_replace(coalesce(note, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') <> '');
  IF NEW.actor_kind = 'user' AND (SELECT u.org_id FROM users u WHERE u.id = NEW.actor_user_id)
       IS DISTINCT FROM NEW.org_id THEN
    ok := false;
  END IF;
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'cost event: % → % is not allowed here', r.status, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.recorded_at := now();
  NEW.seq := coalesce((SELECT max(seq) FROM cost_events WHERE operation_id = NEW.operation_id), 0) + 1;
  PERFORM set_config('levyrail.cost_apply', NEW.operation_id::text || ':' || NEW.to_status, true);
  UPDATE cost_reservations SET
    status = NEW.to_status,
    released_at = CASE WHEN NEW.to_status = 'RELEASED' THEN now() ELSE NULL END
  WHERE id = r.id AND released_at IS NULL;
  UPDATE model_operations SET cost_status = NEW.to_status WHERE id = NEW.operation_id;
  PERFORM set_config('levyrail.cost_apply', '', true);
  RETURN NEW;
END
$$;
