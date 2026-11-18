CREATE TABLE "legal_holds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"subject_key_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"held_from" timestamp with time zone NOT NULL,
	"held_until" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legal_holds_range" CHECK ("legal_holds"."held_until" IS NULL OR "legal_holds"."held_until" > "legal_holds"."held_from")
);
--> statement-breakpoint
CREATE TABLE "pii_erasure_log" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"subject_key_id" uuid NOT NULL,
	"requested_by" text NOT NULL,
	"reason" text NOT NULL,
	"result" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pii_erasure_log_result_known" CHECK ("pii_erasure_log"."result" IN ('shredded', 'refused_legal_hold', 'already_shredded'))
);
--> statement-breakpoint
CREATE TABLE "pii_subject_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"subject_ref" text NOT NULL,
	"wrapped_dek" "bytea",
	"kek_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"shredded_at" timestamp with time zone,
	"shred_reason" text,
	CONSTRAINT "pii_subject_keys_org_id_subject_ref_key" UNIQUE("org_id","subject_ref"),
	CONSTRAINT "pii_subject_keys_shred_state" CHECK (("pii_subject_keys"."wrapped_dek" IS NULL) = ("pii_subject_keys"."shredded_at" IS NOT NULL) AND ("pii_subject_keys"."shredded_at" IS NULL) = ("pii_subject_keys"."shred_reason" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "pii_values" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"subject_key_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"nonce" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pii_values_nonce_length" CHECK (octet_length("pii_values"."nonce") = 12)
);
--> statement-breakpoint
ALTER TABLE "legal_holds" ADD CONSTRAINT "legal_holds_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legal_holds" ADD CONSTRAINT "legal_holds_subject_key_id_pii_subject_keys_id_fk" FOREIGN KEY ("subject_key_id") REFERENCES "public"."pii_subject_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pii_erasure_log" ADD CONSTRAINT "pii_erasure_log_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pii_erasure_log" ADD CONSTRAINT "pii_erasure_log_subject_key_id_pii_subject_keys_id_fk" FOREIGN KEY ("subject_key_id") REFERENCES "public"."pii_subject_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pii_subject_keys" ADD CONSTRAINT "pii_subject_keys_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pii_values" ADD CONSTRAINT "pii_values_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pii_values" ADD CONSTRAINT "pii_values_subject_key_id_pii_subject_keys_id_fk" FOREIGN KEY ("subject_key_id") REFERENCES "public"."pii_subject_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legal_holds_subject_idx" ON "legal_holds" USING btree ("subject_key_id");--> statement-breakpoint
CREATE INDEX "pii_values_subject_idx" ON "pii_values" USING btree ("subject_key_id");

--> statement-breakpoint
-- Brief 11 PR E. Personal data vault; see docs/privacy/data-map.md.
GRANT SELECT, INSERT ON pii_subject_keys, pii_values, pii_erasure_log, legal_holds TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "pii_subject_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pii_subject_keys_tenant ON "pii_subject_keys" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "pii_values" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pii_values_tenant ON "pii_values" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "pii_erasure_log" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pii_erasure_log_tenant ON "pii_erasure_log" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "legal_holds" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY legal_holds_tenant ON "legal_holds" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER pii_values_append_only BEFORE UPDATE OR DELETE ON "pii_values"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER pii_values_append_only_truncate BEFORE TRUNCATE ON "pii_values"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER pii_erasure_log_append_only BEFORE UPDATE OR DELETE ON "pii_erasure_log"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER pii_erasure_log_append_only_truncate BEFORE TRUNCATE ON "pii_erasure_log"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER legal_holds_append_only BEFORE UPDATE OR DELETE ON "legal_holds"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER legal_holds_append_only_truncate BEFORE TRUNCATE ON "legal_holds"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- pii_subject_keys: no DELETE or TRUNCATE ever; the one allowed UPDATE is the shred
-- (wrapped_dek → NULL, shredded_at and shred_reason set, nothing else changed), and only from
-- inside shred_pii_subject(), which sets a transaction-local flag.
CREATE OR REPLACE FUNCTION guard_pii_subject_keys() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('levyrail.pii_shred', true) IS DISTINCT FROM 'on'
     OR OLD.wrapped_dek IS NULL OR NEW.wrapped_dek IS NOT NULL OR NEW.shredded_at IS NULL
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.subject_ref <> OLD.subject_ref
     OR NEW.kek_id <> OLD.kek_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'pii_subject_keys: the only allowed change is a shred through shred_pii_subject()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pii_subject_keys_guard BEFORE UPDATE OR DELETE ON "pii_subject_keys"
  FOR EACH ROW EXECUTE FUNCTION guard_pii_subject_keys();
--> statement-breakpoint
CREATE TRIGGER pii_subject_keys_guard_truncate BEFORE TRUNCATE ON "pii_subject_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_pii_child_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF org_of('pii_subject_keys', NEW.subject_key_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('subject_key_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pii_values_same_org BEFORE INSERT ON "pii_values"
  FOR EACH ROW EXECUTE FUNCTION check_pii_child_same_org();
--> statement-breakpoint
CREATE TRIGGER pii_erasure_log_same_org BEFORE INSERT ON "pii_erasure_log"
  FOR EACH ROW EXECUTE FUNCTION check_pii_child_same_org();
--> statement-breakpoint
CREATE TRIGGER legal_holds_same_org BEFORE INSERT ON "legal_holds"
  FOR EACH ROW EXECUTE FUNCTION check_pii_child_same_org();
--> statement-breakpoint
-- Crypto-shredding. Runs as owner (the app has no UPDATE right), but only on a key the caller's
-- org may see. Refuses while a legal hold is active. Every attempt is logged.
CREATE OR REPLACE FUNCTION shred_pii_subject(key_id uuid, requested_by text, why text, at timestamptz)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  k pii_subject_keys%ROWTYPE;
  outcome text;
BEGIN
  SELECT * INTO k FROM pii_subject_keys WHERE id = key_id FOR UPDATE;
  IF k.id IS NULL OR NOT app_org_visible(k.org_id) THEN
    RAISE EXCEPTION 'pii subject key % not found', key_id USING ERRCODE = 'no_data_found';
  END IF;
  IF k.wrapped_dek IS NULL THEN
    outcome := 'already_shredded';
  ELSIF EXISTS (SELECT 1 FROM legal_holds h WHERE h.subject_key_id = key_id
                AND h.held_from <= at AND (h.held_until IS NULL OR h.held_until > at)) THEN
    outcome := 'refused_legal_hold';
  ELSE
    PERFORM set_config('levyrail.pii_shred', 'on', true);
    UPDATE pii_subject_keys SET wrapped_dek = NULL, shredded_at = at, shred_reason = why WHERE id = key_id;
    PERFORM set_config('levyrail.pii_shred', 'off', true);
    outcome := 'shredded';
  END IF;
  INSERT INTO pii_erasure_log (id, org_id, subject_key_id, requested_by, reason, result, occurred_at)
    VALUES (gen_random_uuid(), k.org_id, key_id, requested_by, why, outcome, at);
  RETURN outcome;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION shred_pii_subject(uuid, text, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION shred_pii_subject(uuid, text, text, timestamptz) TO levyrail_app;
