CREATE TABLE "inbox_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"source" text NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload_hash" text NOT NULL,
	"payload_pii_id" uuid,
	CONSTRAINT "inbox_events_org_id_source_event_id_key" UNIQUE("org_id","source","event_id"),
	CONSTRAINT "inbox_events_payload_hash_sha256" CHECK ("inbox_events"."payload_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "inbox_processing" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"inbox_event_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"result" text NOT NULL,
	"error" text,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_processing_event_attempt_key" UNIQUE("inbox_event_id","attempt"),
	CONSTRAINT "inbox_processing_result_known" CHECK ("inbox_processing"."result" IN ('created', 'observed', 'duplicate', 'conflict', 'invalid')),
	CONSTRAINT "inbox_processing_attempt_positive" CHECK ("inbox_processing"."attempt" >= 1)
);
--> statement-breakpoint
CREATE TABLE "outbox_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"outbox_event_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"attempt" integer NOT NULL,
	"status" text NOT NULL,
	"status_code" integer,
	"error" text,
	"delivered_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_deliveries_event_endpoint_seq_key" UNIQUE("outbox_event_id","endpoint_id","seq"),
	CONSTRAINT "outbox_deliveries_status_known" CHECK ("outbox_deliveries"."status" IN ('pending', 'claimed', 'delivered', 'retry', 'failed')),
	CONSTRAINT "outbox_deliveries_due_time" CHECK (("outbox_deliveries"."status" IN ('pending', 'claimed', 'retry')) = ("outbox_deliveries"."next_attempt_at" IS NOT NULL)),
	CONSTRAINT "outbox_deliveries_delivered_at" CHECK (("outbox_deliveries"."status" = 'delivered') = ("outbox_deliveries"."delivered_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"event" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoint_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_endpoint_events_kind_known" CHECK ("webhook_endpoint_events"."kind" IN ('activated', 'deactivated'))
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoints" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"url" text NOT NULL,
	"secret_pii_id" uuid NOT NULL,
	"event_types" text[] NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_endpoints_url_https" CHECK ("webhook_endpoints"."url" ~ '^https://[^\s]+$'),
	CONSTRAINT "webhook_endpoints_event_types_nonempty" CHECK (cardinality("webhook_endpoints"."event_types") > 0)
);
--> statement-breakpoint
ALTER TABLE "inbox_events" ADD CONSTRAINT "inbox_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_events" ADD CONSTRAINT "inbox_events_payload_pii_id_pii_values_id_fk" FOREIGN KEY ("payload_pii_id") REFERENCES "public"."pii_values"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_processing" ADD CONSTRAINT "inbox_processing_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_processing" ADD CONSTRAINT "inbox_processing_inbox_event_id_inbox_events_id_fk" FOREIGN KEY ("inbox_event_id") REFERENCES "public"."inbox_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_outbox_event_id_outbox_events_id_fk" FOREIGN KEY ("outbox_event_id") REFERENCES "public"."outbox_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoint_events" ADD CONSTRAINT "webhook_endpoint_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoint_events" ADD CONSTRAINT "webhook_endpoint_events_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_secret_pii_id_pii_values_id_fk" FOREIGN KEY ("secret_pii_id") REFERENCES "public"."pii_values"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_deliveries_due_idx" ON "outbox_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_endpoints_org_idx" ON "webhook_endpoints" USING btree ("org_id");
--> statement-breakpoint
-- Brief 15 PR B. Inbox, outbox and delivery log are append-only and tenant-isolated.
GRANT SELECT, INSERT ON inbox_events, inbox_processing, outbox_events, outbox_deliveries, webhook_endpoints TO levyrail_app;
--> statement-breakpoint
GRANT SELECT ON webhook_endpoint_events TO levyrail_app;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inbox_events', 'inbox_processing', 'outbox_events', 'outbox_deliveries',
                           'webhook_endpoints', 'webhook_endpoint_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I TO levyrail_app USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id))', t || '_tenant', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['inbox_events', 'inbox_processing', 'outbox_events', 'outbox_deliveries',
                           'webhook_endpoint_events'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_append_only_change()', t || '_append_only', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['inbox_events', 'inbox_processing', 'outbox_events', 'outbox_deliveries',
                           'webhook_endpoints', 'webhook_endpoint_events'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change()', t || '_append_only_truncate', t);
  END LOOP;
END
$$;
--> statement-breakpoint
-- The same CloudEvent id is stored once per org.
CREATE UNIQUE INDEX outbox_events_org_event_id_key ON outbox_events (org_id, (event ->> 'id'));
--> statement-breakpoint
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_cloudevent_shape
  CHECK (jsonb_typeof(event) = 'object' AND event ->> 'id' IS NOT NULL AND event ->> 'type' IS NOT NULL);
--> statement-breakpoint
-- webhook_endpoints: only `active` may change, only through set_webhook_endpoint_active().
CREATE OR REPLACE FUNCTION guard_webhook_endpoints() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('levyrail.webhook_active', true) IS DISTINCT FROM 'on'
     OR NEW.active = OLD.active
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.url <> OLD.url
     OR NEW.secret_pii_id <> OLD.secret_pii_id OR NEW.event_types <> OLD.event_types
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'webhook_endpoints: the only allowed change is active, through set_webhook_endpoint_active()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER webhook_endpoints_guard BEFORE UPDATE OR DELETE ON "webhook_endpoints"
  FOR EACH ROW EXECUTE FUNCTION guard_webhook_endpoints();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_webhook_endpoint_active(p_id uuid, p_active boolean, at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e webhook_endpoints%ROWTYPE;
BEGIN
  SELECT * INTO e FROM webhook_endpoints WHERE id = p_id FOR UPDATE;
  IF e.id IS NULL OR NOT app_org_visible(e.org_id) THEN
    RAISE EXCEPTION 'webhook endpoint % not found', p_id USING ERRCODE = 'no_data_found';
  END IF;
  IF e.active = p_active THEN RETURN false; END IF;
  PERFORM set_config('levyrail.webhook_active', 'on', true);
  UPDATE webhook_endpoints SET active = p_active WHERE id = p_id;
  PERFORM set_config('levyrail.webhook_active', 'off', true);
  INSERT INTO webhook_endpoint_events (id, org_id, endpoint_id, kind, occurred_at)
    VALUES (gen_random_uuid(), e.org_id, p_id, CASE WHEN p_active THEN 'activated' ELSE 'deactivated' END, at);
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION set_webhook_endpoint_active(uuid, boolean, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_webhook_endpoint_active(uuid, boolean, timestamptz) TO levyrail_app;
--> statement-breakpoint
-- Children must belong to the same org as their parent (and the secret to the endpoint's org).
CREATE OR REPLACE FUNCTION check_outbox_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME = 'inbox_processing' THEN
    IF org_of('inbox_events', NEW.inbox_event_id) IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('inbox_event_id'); END IF;
  ELSIF TG_TABLE_NAME = 'inbox_events' THEN
    IF NEW.payload_pii_id IS NOT NULL AND org_of('pii_values', NEW.payload_pii_id) IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('payload_pii_id'); END IF;
  ELSIF TG_TABLE_NAME = 'webhook_endpoints' THEN
    IF org_of('pii_values', NEW.secret_pii_id) IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('secret_pii_id'); END IF;
  ELSIF TG_TABLE_NAME = 'webhook_endpoint_events' THEN
    IF org_of('webhook_endpoints', NEW.endpoint_id) IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('endpoint_id'); END IF;
  ELSE
    IF org_of('outbox_events', NEW.outbox_event_id) IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('outbox_event_id'); END IF;
    IF org_of('webhook_endpoints', NEW.endpoint_id) IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('endpoint_id'); END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inbox_events', 'inbox_processing', 'webhook_endpoints', 'webhook_endpoint_events', 'outbox_deliveries'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION check_outbox_same_org()', t || '_same_org', t);
  END LOOP;
END
$$;
--> statement-breakpoint
-- Workers claim due deliveries across orgs. SKIP LOCKED means two workers never take the same
-- row; the unique (event, endpoint, seq) is the second guard. A claim is a lease: if the worker
-- dies, the claimed row falls due again when the lease ends (at-least-once).
CREATE OR REPLACE FUNCTION claim_due_deliveries(p_limit integer, p_now timestamptz, p_lease_seconds integer)
RETURNS TABLE (delivery_id uuid, org_id uuid, outbox_event_id uuid, endpoint_id uuid, seq integer, attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d outbox_deliveries%ROWTYPE;
        new_id uuid;
BEGIN
  FOR d IN
    SELECT o.* FROM outbox_deliveries o
    WHERE o.status IN ('pending', 'retry', 'claimed') AND o.next_attempt_at <= p_now
      AND NOT EXISTS (SELECT 1 FROM outbox_deliveries n
                      WHERE n.outbox_event_id = o.outbox_event_id AND n.endpoint_id = o.endpoint_id AND n.seq > o.seq)
    ORDER BY o.next_attempt_at, o.id
    LIMIT p_limit
    FOR UPDATE OF o SKIP LOCKED
  LOOP
    -- The row may have been superseded between the scan and the lock.
    CONTINUE WHEN EXISTS (SELECT 1 FROM outbox_deliveries n
                          WHERE n.outbox_event_id = d.outbox_event_id AND n.endpoint_id = d.endpoint_id AND n.seq > d.seq);
    INSERT INTO outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, next_attempt_at, recorded_at)
      VALUES (gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1,
              d.attempt + 1, 'claimed',
              p_now + make_interval(secs => p_lease_seconds), p_now)
      ON CONFLICT ON CONSTRAINT outbox_deliveries_event_endpoint_seq_key DO NOTHING
      RETURNING id INTO new_id;
    IF new_id IS NOT NULL THEN
      delivery_id := new_id; org_id := d.org_id; outbox_event_id := d.outbox_event_id;
      endpoint_id := d.endpoint_id; seq := d.seq + 1; attempt := d.attempt + 1;
      RETURN NEXT;
    END IF;
    new_id := NULL;
  END LOOP;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_due_deliveries(integer, timestamptz, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_due_deliveries(integer, timestamptz, integer) TO levyrail_app;
