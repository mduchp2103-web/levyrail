CREATE TABLE "confirmation_anchor_leaves" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"confirmation_signature_id" uuid NOT NULL,
	"confirmation_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"leaf_index" integer NOT NULL,
	"leaf_hash" "bytea" NOT NULL,
	"salt" "bytea" NOT NULL,
	"path" "bytea" NOT NULL,
	CONSTRAINT "confirmation_anchor_leaves_signature_key" UNIQUE("confirmation_signature_id"),
	CONSTRAINT "confirmation_anchor_leaves_batch_index_key" UNIQUE("batch_id","leaf_index"),
	CONSTRAINT "confirmation_anchor_leaves_leaf_index" CHECK ("confirmation_anchor_leaves"."leaf_index" >= 0),
	CONSTRAINT "confirmation_anchor_leaves_leaf_hash_length" CHECK (octet_length("confirmation_anchor_leaves"."leaf_hash") = 32),
	CONSTRAINT "confirmation_anchor_leaves_salt_length" CHECK (octet_length("confirmation_anchor_leaves"."salt") = 32),
	CONSTRAINT "confirmation_anchor_leaves_path_length" CHECK (octet_length("confirmation_anchor_leaves"."path") BETWEEN 128 AND 640 AND octet_length("confirmation_anchor_leaves"."path") % 32 = 0)
);
--> statement-breakpoint
ALTER TABLE "anchor_leaf_slots" DROP CONSTRAINT "anchor_leaf_slots_kind";--> statement-breakpoint
ALTER TABLE "confirmation_anchor_leaves" ADD CONSTRAINT "confirmation_anchor_leaves_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_anchor_leaves" ADD CONSTRAINT "confirmation_anchor_leaves_confirmation_id_receipt_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."receipt_confirmations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_anchor_leaves" ADD CONSTRAINT "confirmation_anchor_leaves_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "confirmation_anchor_leaves_org_idx" ON "confirmation_anchor_leaves" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "confirmation_anchor_leaves_confirmation_idx" ON "confirmation_anchor_leaves" USING btree ("confirmation_id");--> statement-breakpoint
ALTER TABLE "anchor_leaf_slots" ADD CONSTRAINT "anchor_leaf_slots_kind" CHECK ("anchor_leaf_slots"."kind" IN ('receipt', 'verification', 'confirmation'));
--> statement-breakpoint
-- Hand-written from here. ADR-023 §2.1 (third source, amended 25/12/2026) and §6, ADR-034 §3.3: the
-- leaves of confirmation signatures in the daily batch, in the form of verification_anchor_leaves
-- (0166), with its rules: the app reads its org's rows; insert by the owner functions only; one org for
-- the signature, the confirmation and the leaf; signed before the batch's cut; fits its tree; never
-- updated or truncated. Nothing writes a leaf yet: the kind-aware writer comes in the next migration.
-- * A leaf takes its slot in anchor_leaf_slots by the trigger every leaf table has, under the kind
--   'confirmation', so an index is unique over the three kinds.
-- * Erasure (confirmation_erase): the leaf goes with its salt, then its signature, whose payload holds the
--   receipt's hash (as a receipt's signature goes, ADR-018a §2.8).
REVOKE ALL ON "confirmation_anchor_leaves" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "confirmation_anchor_leaves" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT ON "confirmation_anchor_leaves" TO levyrail_app;
--> statement-breakpoint
CREATE POLICY confirmation_anchor_leaves_read ON "confirmation_anchor_leaves" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- 0166 with the third leaf table: what it deletes, and what keeps a slot.
CREATE OR REPLACE FUNCTION anchor_leaf_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user IS DISTINCT FROM (
       SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION '%: written by the anchoring owner functions only', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND pg_catalog.current_setting('levyrail.erasure', true) = 'on' THEN
    IF TG_TABLE_NAME IN ('verification_anchor_leaves', 'confirmation_anchor_leaves')
       AND EXISTS (SELECT 1 FROM public.org_content_erasures e
                    WHERE e.org_id = (pg_catalog.to_jsonb(OLD) ->> 'org_id')::uuid) THEN
      RETURN OLD;
    END IF;
    IF TG_TABLE_NAME = 'anchor_leaf_slots'
       AND NOT EXISTS (SELECT 1 FROM public.receipt_anchor_leaves l
                        WHERE l.batch_id = OLD.batch_id AND l.leaf_index = OLD.leaf_index)
       AND NOT EXISTS (SELECT 1 FROM public.verification_anchor_leaves l
                        WHERE l.batch_id = OLD.batch_id AND l.leaf_index = OLD.leaf_index)
       AND NOT EXISTS (SELECT 1 FROM public.confirmation_anchor_leaves l
                        WHERE l.batch_id = OLD.batch_id AND l.leaf_index = OLD.leaf_index) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER confirmation_anchor_leaves_0_writer BEFORE INSERT OR DELETE ON "confirmation_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION anchor_leaf_guard();
--> statement-breakpoint
CREATE TRIGGER confirmation_anchor_leaves_append_only BEFORE UPDATE ON "confirmation_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER confirmation_anchor_leaves_no_truncate BEFORE TRUNCATE ON "confirmation_anchor_leaves"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER confirmation_anchor_leaves_slot AFTER INSERT OR DELETE ON "confirmation_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION anchor_leaf_slot('confirmation');
--> statement-breakpoint
CREATE FUNCTION confirmation_anchor_leaves_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  size integer;
  cut timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.confirmation_signatures s
                  WHERE s.id = NEW.confirmation_signature_id AND s.org_id = NEW.org_id
                    AND s.confirmation_id = NEW.confirmation_id) THEN
    RAISE EXCEPTION 'confirmation_anchor_leaves: the leaf does not name its signature''s org and confirmation'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT b.tree_size, b.cut_at INTO size, cut FROM public.receipt_anchor_batches b
   WHERE b.id = NEW.batch_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key refuses it
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.confirmation_signatures s
                  WHERE s.id = NEW.confirmation_signature_id AND s.signed_at < cut) THEN
    RAISE EXCEPTION 'confirmation_anchor_leaves: the signature was not signed before its batch''s cut'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.leaf_index >= size THEN
    RAISE EXCEPTION 'confirmation_anchor_leaves: leaf_index is not below its batch''s tree_size'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.octet_length(NEW.path)
     <> 32 * (pg_catalog.length(pg_catalog.ltrim(size::bit(32)::text, '0')) - 1) THEN
    RAISE EXCEPTION 'confirmation_anchor_leaves: path is not 32 × log2(tree_size) bytes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_anchor_leaves_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER confirmation_anchor_leaves_proof BEFORE INSERT ON "confirmation_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION confirmation_anchor_leaves_proof();
--> statement-breakpoint
CREATE TRIGGER confirmation_anchor_leaves_same_org BEFORE INSERT ON "confirmation_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('confirmation_signature_id:confirmation_signatures',
    'confirmation_id:receipt_confirmations');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "confirmation_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION confirmation_erase(p_orgs uuid[]) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n bigint;
  c jsonb := '{}'::jsonb;
BEGIN
  DELETE FROM public.evidence_packs p WHERE p.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('evidence_packs_deleted', n);
  -- the leaves with their salts (and, by their own trigger, their slots), before their signatures
  DELETE FROM public.confirmation_anchor_leaves l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('confirmation_anchor_leaves_deleted', n);
  DELETE FROM public.confirmation_signatures s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('confirmation_signatures_deleted', n);
  DELETE FROM public.client_confirmation_emails m WHERE m.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('client_confirmation_emails_deleted', n);
  INSERT INTO public.confirmation_events (id, org_id, type, request_id, occurred_at)
    SELECT pg_catalog.gen_random_uuid(), q.org_id, 'confirmation.request_voided', q.id, pg_catalog.clock_timestamp()
      FROM public.confirmation_requests q WHERE q.org_id = ANY (p_orgs) AND q.status = 'open';
  UPDATE public.confirmation_requests q
     SET email = NULL, token_hash = NULL,
         closed_at = coalesce(q.closed_at, pg_catalog.clock_timestamp()),
         status = CASE WHEN q.status = 'open' THEN 'voided' ELSE q.status END
   WHERE q.org_id = ANY (p_orgs) AND (q.email IS NOT NULL OR q.token_hash IS NOT NULL OR q.status = 'open');
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('confirmation_requests_redacted', n);
  UPDATE public.receipt_confirmations x SET receipt_payload_sha256 = NULL
   WHERE x.org_id = ANY (p_orgs) AND x.receipt_payload_sha256 IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN c || pg_catalog.jsonb_build_object('receipt_confirmations_redacted', n);
END
$$;
