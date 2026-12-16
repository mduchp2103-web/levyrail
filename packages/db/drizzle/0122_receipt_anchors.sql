CREATE TABLE "receipt_anchor_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"chain" text NOT NULL,
	"attempt" integer NOT NULL,
	"from_address" text NOT NULL,
	"raw_tx" "bytea" NOT NULL,
	"tx_id" text NOT NULL,
	"nonce" bigint,
	"recent_blockhash" text,
	"last_valid_block_height" bigint,
	"recorded_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"sent_at" timestamp with time zone,
	"fee_paid" bigint,
	"made_by" text NOT NULL,
	CONSTRAINT "receipt_anchor_attempts_tx_id_key" UNIQUE("tx_id"),
	CONSTRAINT "receipt_anchor_attempts_attempt_key" UNIQUE("batch_id","chain","attempt"),
	CONSTRAINT "receipt_anchor_attempts_chain_known" CHECK ("receipt_anchor_attempts"."chain" IN ('eip155:8453', 'eip155:84532', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1')),
	CONSTRAINT "receipt_anchor_attempts_attempt" CHECK ("receipt_anchor_attempts"."attempt" >= 1),
	CONSTRAINT "receipt_anchor_attempts_raw_tx_size" CHECK (octet_length("receipt_anchor_attempts"."raw_tx") BETWEEN 1 AND 4096),
	CONSTRAINT "receipt_anchor_attempts_by_chain" CHECK (CASE WHEN "receipt_anchor_attempts"."chain" LIKE 'eip155:%' THEN "receipt_anchor_attempts"."from_address" ~ '^0x[0-9a-f]{40}$' AND "receipt_anchor_attempts"."tx_id" ~ '^0x[0-9a-f]{64}$' AND "receipt_anchor_attempts"."nonce" IS NOT NULL AND "receipt_anchor_attempts"."nonce" >= 0 AND "receipt_anchor_attempts"."recent_blockhash" IS NULL AND "receipt_anchor_attempts"."last_valid_block_height" IS NULL ELSE "receipt_anchor_attempts"."from_address" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' AND "receipt_anchor_attempts"."tx_id" ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$' AND "receipt_anchor_attempts"."nonce" IS NULL AND "receipt_anchor_attempts"."recent_blockhash" IS NOT NULL AND "receipt_anchor_attempts"."recent_blockhash" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' AND "receipt_anchor_attempts"."last_valid_block_height" IS NOT NULL AND "receipt_anchor_attempts"."last_valid_block_height" >= 0 END),
	CONSTRAINT "receipt_anchor_attempts_fee_paid" CHECK ("receipt_anchor_attempts"."fee_paid" IS NULL OR "receipt_anchor_attempts"."fee_paid" >= 0),
	CONSTRAINT "receipt_anchor_attempts_sent_at" CHECK ("receipt_anchor_attempts"."sent_at" IS NULL OR "receipt_anchor_attempts"."sent_at" >= "receipt_anchor_attempts"."recorded_at"),
	CONSTRAINT "receipt_anchor_attempts_made_by" CHECK (kill_switch_note_ok("receipt_anchor_attempts"."made_by", 200))
);
--> statement-breakpoint
CREATE TABLE "receipt_anchor_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"period" date NOT NULL,
	"cut_at" timestamp with time zone NOT NULL,
	"tree_size" integer NOT NULL,
	"root" "bytea" NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	"build_job_id" uuid NOT NULL,
	CONSTRAINT "receipt_anchor_batches_period_key" UNIQUE("period"),
	CONSTRAINT "receipt_anchor_batches_tree_size" CHECK ("receipt_anchor_batches"."tree_size" BETWEEN 16 AND 2097152 AND ("receipt_anchor_batches"."tree_size" & ("receipt_anchor_batches"."tree_size" - 1)) = 0),
	CONSTRAINT "receipt_anchor_batches_root_length" CHECK (octet_length("receipt_anchor_batches"."root") = 32),
	CONSTRAINT "receipt_anchor_batches_cut" CHECK (("receipt_anchor_batches"."cut_at" AT TIME ZONE 'UTC') = date_trunc('day', "receipt_anchor_batches"."cut_at" AT TIME ZONE 'UTC') AND "receipt_anchor_batches"."period" = ("receipt_anchor_batches"."cut_at" AT TIME ZONE 'UTC')::date - 1)
);
--> statement-breakpoint
CREATE TABLE "receipt_anchor_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"chain" text,
	"seq" integer NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"evidence" jsonb,
	"made_by" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "receipt_anchor_events_seq_key" UNIQUE("batch_id","seq"),
	CONSTRAINT "receipt_anchor_events_seq" CHECK ("receipt_anchor_events"."seq" >= 1),
	CONSTRAINT "receipt_anchor_events_chain_known" CHECK ("receipt_anchor_events"."chain" IN ('eip155:8453', 'eip155:84532', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1')),
	CONSTRAINT "receipt_anchor_events_state_known" CHECK ("receipt_anchor_events"."state" IN ('built', 'pending', 'sent', 'anchored', 'expired', 'failed', 'unknown')),
	CONSTRAINT "receipt_anchor_events_reason_known" CHECK ("receipt_anchor_events"."reason" IS NULL OR "receipt_anchor_events"."reason" IN ('insufficient_funds', 'fee_cap', 'sources_disagree', 'not_found', 'nonce_consumed', 'manual_rebroadcast', 'manual_replacement', 'key_alert_cleared')),
	CONSTRAINT "receipt_anchor_events_built" CHECK (("receipt_anchor_events"."state" = 'built') = ("receipt_anchor_events"."chain" IS NULL) AND ("receipt_anchor_events"."state" <> 'built' OR "receipt_anchor_events"."reason" IS NULL)),
	CONSTRAINT "receipt_anchor_events_evidence" CHECK (("receipt_anchor_events"."evidence" IS NOT NULL) = ("receipt_anchor_events"."state" = 'anchored') AND ("receipt_anchor_events"."evidence" IS NULL OR jsonb_typeof("receipt_anchor_events"."evidence") = 'object')),
	CONSTRAINT "receipt_anchor_events_made_by" CHECK (kill_switch_note_ok("receipt_anchor_events"."made_by", 200))
);
--> statement-breakpoint
CREATE TABLE "receipt_anchor_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"batch_id" uuid,
	"chain" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_after" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_token" uuid,
	"claims" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_anchor_jobs_kind_known" CHECK ("receipt_anchor_jobs"."kind" IN ('anchor_build', 'anchor_send', 'anchor_check')),
	CONSTRAINT "receipt_anchor_jobs_status_known" CHECK ("receipt_anchor_jobs"."status" IN ('queued', 'claimed', 'done', 'cancelled')),
	CONSTRAINT "receipt_anchor_jobs_chain_known" CHECK ("receipt_anchor_jobs"."chain" IN ('eip155:8453', 'eip155:84532', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1')),
	CONSTRAINT "receipt_anchor_jobs_lease" CHECK (("receipt_anchor_jobs"."status" = 'claimed') = ("receipt_anchor_jobs"."lease_until" IS NOT NULL) AND ("receipt_anchor_jobs"."status" = 'claimed') = ("receipt_anchor_jobs"."claim_token" IS NOT NULL)),
	CONSTRAINT "receipt_anchor_jobs_key" CHECK (CASE WHEN "receipt_anchor_jobs"."kind" = 'anchor_build' THEN "receipt_anchor_jobs"."batch_id" IS NULL AND "receipt_anchor_jobs"."chain" IS NULL ELSE "receipt_anchor_jobs"."batch_id" IS NOT NULL AND "receipt_anchor_jobs"."chain" IS NOT NULL END),
	CONSTRAINT "receipt_anchor_jobs_claims" CHECK ("receipt_anchor_jobs"."claims" >= 0)
);
--> statement-breakpoint
CREATE TABLE "receipt_anchor_leaves" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"signature_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"leaf_index" integer NOT NULL,
	"leaf_hash" "bytea" NOT NULL,
	"salt" "bytea" NOT NULL,
	"path" "bytea" NOT NULL,
	CONSTRAINT "receipt_anchor_leaves_signature_key" UNIQUE("signature_id"),
	CONSTRAINT "receipt_anchor_leaves_batch_index_key" UNIQUE("batch_id","leaf_index"),
	CONSTRAINT "receipt_anchor_leaves_leaf_index" CHECK ("receipt_anchor_leaves"."leaf_index" >= 0),
	CONSTRAINT "receipt_anchor_leaves_leaf_hash_length" CHECK (octet_length("receipt_anchor_leaves"."leaf_hash") = 32),
	CONSTRAINT "receipt_anchor_leaves_salt_length" CHECK (octet_length("receipt_anchor_leaves"."salt") = 32),
	CONSTRAINT "receipt_anchor_leaves_path_length" CHECK (octet_length("receipt_anchor_leaves"."path") BETWEEN 128 AND 672 AND octet_length("receipt_anchor_leaves"."path") % 32 = 0)
);
--> statement-breakpoint
ALTER TABLE "receipt_anchor_attempts" ADD CONSTRAINT "receipt_anchor_attempts_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_batches" ADD CONSTRAINT "receipt_anchor_batches_build_job_id_receipt_anchor_jobs_id_fk" FOREIGN KEY ("build_job_id") REFERENCES "public"."receipt_anchor_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_events" ADD CONSTRAINT "receipt_anchor_events_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" ADD CONSTRAINT "receipt_anchor_jobs_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ADD CONSTRAINT "receipt_anchor_leaves_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ADD CONSTRAINT "receipt_anchor_leaves_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ADD CONSTRAINT "receipt_anchor_leaves_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_anchor_attempts_from_idx" ON "receipt_anchor_attempts" USING btree ("from_address","chain");--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_anchor_jobs_one_queued" ON "receipt_anchor_jobs" USING btree ("batch_id","chain") WHERE "receipt_anchor_jobs"."status" = 'queued' AND "receipt_anchor_jobs"."kind" <> 'anchor_build';--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_anchor_jobs_one_queued_build" ON "receipt_anchor_jobs" USING btree ("kind") WHERE "receipt_anchor_jobs"."status" = 'queued' AND "receipt_anchor_jobs"."kind" = 'anchor_build';--> statement-breakpoint
CREATE INDEX "receipt_anchor_jobs_due_idx" ON "receipt_anchor_jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "receipt_anchor_leaves_org_idx" ON "receipt_anchor_leaves" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "receipt_anchor_leaves_action_idx" ON "receipt_anchor_leaves" USING btree ("action_id");
--> statement-breakpoint
-- Hand-written from here. ADR-023 §2, §3, §5.3, §6 (PR 3a of §10 item 3): the anchoring tables,
-- their row-level security, grants and guards, and the erasure of the leaves. Nothing writes them
-- yet: the owner functions (anchor_batch_input, record_anchor_batch, anchor_next_nonce,
-- record_anchor_attempt, record_anchor_state, record_anchor_manual) and the queue's claim
-- functions come in PR 3b, the worker's jobs in PR 4.
--
-- Shape (where §6 leaves it to C1):
-- * receipt_anchor_jobs is the anchor queue, global and apart from `jobs` (§6 "Jobs"): the columns
--   `jobs` uses to claim (status, run_after, lease_until, claim_token, claims). anchor_build has
--   no batch and no chain; anchor_send and anchor_check have both. One queued job per (batch,
--   chain) and one queued build, by two partial unique indexes (the pattern of 0115).
-- * receipt_anchor_batches.build_job_id references the anchor_build job that built it.
-- * receipt_anchor_events.seq counts 1, 2, … per batch across its chains (unique (batch_id, seq)).
-- * The leaf's path length is checked against its batch's tree_size by a BEFORE INSERT trigger
--   (receipt_anchor_leaves_proof), not a deferred constraint: a leaf is never updated and a batch
--   never changes, so the insert is the only time it can go wrong.
-- * The same-tenant check of a leaf: check_refs_same_org (signature and action in the leaf's
--   org), and receipt_anchor_leaves_proof (the signature exists, with the leaf's org and action).
-- * C1 choice: signature_id has no foreign key. PostgreSQL checks a foreign key into
--   receipt_signatures before that table's append-only TRUNCATE trigger runs, so one would change
--   how a TRUNCATE of it is refused (0114's tests). The trigger checks the signature at insert;
--   a signature is never updated, and is deleted only by erasure, which deletes its leaf first.
--
-- C1 choices (the ADR is silent or the conservative reading was taken):
-- * "ops role" in the grants table of §6 is read as the ops script, which runs as the tables'
--   owner (as for receipt_signing_keys, 0114): levyrail_ops keeps no table privilege (0046). So
--   receipt_anchor_attempts, receipt_anchor_events and receipt_anchor_jobs have RLS on, no policy
--   and no grant: only their owner reads or writes them. A read grant to an ops role, if one is
--   wanted, is a later migration.
-- * levyrail_worker is a member of levyrail_app (0107) and inherits its SELECT on the batches and
--   on its org's leaves (under the same policy). A grant cannot be taken from one member only; the
--   worker reads leaves through its owner functions in PR 3b all the same.
-- * chain is one of the four networks of §5.1 (Base, Base Sepolia, Solana, Solana devnet); another
--   network is a new migration. Per chain, from_address, tx_id, nonce (EVM) and the blockhash and
--   last_valid_block_height (Solana) are checked; EVM addresses and hashes are lower case.
-- * receipt_anchor_attempts.recent_blockhash (Solana) is stored, as §5.3 item 1 records it.
-- * receipt_anchor_events.made_by: `worker` or the person, as on attempts (§5.3 item 4: a manual
--   step is recorded with the person's name). Both are checked with kill_switch_note_ok (0037).
-- * The reasons are exactly those §6 lists; evidence is stored with `anchored` and only there.
-- * Times are the database's: built_at and recorded_at are statement_timestamp() of the insert,
--   and sent_at the statement_timestamp() of the update that sets it, whatever the writer passes.
--   An attempt is inserted with sent_at and fee_paid both null.
-- * "One live attempt per (batch, chain)" depends on the state, which lives in the events, so its
--   index or check comes with record_anchor_attempt in PR 3b; here (batch, chain, attempt) is unique.
REVOKE ALL ON receipt_anchor_batches, receipt_anchor_leaves, receipt_anchor_attempts,
  receipt_anchor_events, receipt_anchor_jobs FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_batches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The global batch: hashes and a count, read by the API and (through levyrail_app) the worker.
GRANT SELECT ON receipt_anchor_batches TO levyrail_app;
--> statement-breakpoint
CREATE POLICY receipt_anchor_batches_read ON "receipt_anchor_batches" FOR SELECT TO levyrail_app
  USING (true);
--> statement-breakpoint
-- The leaves: a tenant reads its own org's rows only.
GRANT SELECT ON receipt_anchor_leaves TO levyrail_app;
--> statement-breakpoint
CREATE POLICY receipt_anchor_leaves_read ON "receipt_anchor_leaves" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- Only the tables' owner inserts (the pattern of 0114): the writers are owner functions (PR 3b).
-- Append-only: no update, delete or truncate, with two exceptions. A leaf is deleted by erasure
-- (levyrail.erasure on, its org erased), as erasure_apply does below. An attempt's sent_at and
-- fee_paid are each set once from null (§6), sent_at to the time of that update.
-- TG_ARGV[0], when given, names the column that takes the time of the insert.
CREATE FUNCTION receipt_anchor_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o jsonb;
  n jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user IS DISTINCT FROM (
         SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
          WHERE c.oid = TG_RELID) THEN
      RAISE EXCEPTION '%: written by the anchoring owner functions only', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    n := pg_catalog.to_jsonb(NEW);
    IF TG_TABLE_NAME = 'receipt_anchor_attempts'
       AND (n -> 'sent_at' <> 'null'::jsonb OR n -> 'fee_paid' <> 'null'::jsonb) THEN
      RAISE EXCEPTION 'receipt_anchor_attempts: an attempt is recorded before it is sent (sent_at and fee_paid null)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF TG_NARGS = 0 THEN
      RETURN NEW;
    END IF;
    RETURN pg_catalog.jsonb_populate_record(NEW,
      pg_catalog.jsonb_build_object(TG_ARGV[0], pg_catalog.statement_timestamp()));
  END IF;
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'receipt_anchor_leaves'
     AND pg_catalog.current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e
                  WHERE e.org_id = (pg_catalog.to_jsonb(OLD) ->> 'org_id')::uuid) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'receipt_anchor_attempts' THEN
    o := pg_catalog.to_jsonb(OLD);
    n := pg_catalog.to_jsonb(NEW);
    IF (n - 'sent_at' - 'fee_paid') = (o - 'sent_at' - 'fee_paid')
       AND (o -> 'sent_at' = 'null'::jsonb OR n -> 'sent_at' = o -> 'sent_at')
       AND (o -> 'fee_paid' = 'null'::jsonb OR n -> 'fee_paid' = o -> 'fee_paid') THEN
      IF o -> 'sent_at' = 'null'::jsonb AND n -> 'sent_at' <> 'null'::jsonb THEN
        RETURN pg_catalog.jsonb_populate_record(NEW,
          pg_catalog.jsonb_build_object('sent_at', pg_catalog.statement_timestamp()));
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'receipt_anchor_attempts: only sent_at and fee_paid may be set, each once from null'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_anchor_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_0_writer BEFORE INSERT ON "receipt_anchor_batches"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard('built_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_0_writer BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_attempts_0_writer BEFORE INSERT ON "receipt_anchor_attempts"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard('recorded_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_events_0_writer BEFORE INSERT ON "receipt_anchor_events"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard('recorded_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_batches"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_attempts_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_attempts"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_events_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_events"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_no_truncate BEFORE TRUNCATE ON "receipt_anchor_batches"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_no_truncate BEFORE TRUNCATE ON "receipt_anchor_leaves"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_attempts_no_truncate BEFORE TRUNCATE ON "receipt_anchor_attempts"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_events_no_truncate BEFORE TRUNCATE ON "receipt_anchor_events"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
-- A batch names the build job that made it.
CREATE FUNCTION receipt_anchor_batches_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.receipt_anchor_jobs j
                  WHERE j.id = NEW.build_job_id AND j.kind = 'anchor_build') THEN
    RAISE EXCEPTION 'receipt_anchor_batches: build_job_id is not an anchor_build job'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_anchor_batches_check() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_build_job BEFORE INSERT ON "receipt_anchor_batches"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_batches_check();
--> statement-breakpoint
-- A leaf is its signature's (same action, hence same org) and fits its batch's tree: leaf_index
-- below tree_size, and the path one 32-byte hash per level, 32 × log2(tree_size) bytes. log2 of a
-- power of two is the position of its one set bit.
CREATE FUNCTION receipt_anchor_leaves_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  size integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.receipt_signatures s
                  WHERE s.id = NEW.signature_id AND s.org_id = NEW.org_id
                    AND s.action_id = NEW.action_id) THEN
    RAISE EXCEPTION 'receipt_anchor_leaves: the leaf does not name its signature''s org and action'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT b.tree_size INTO size FROM public.receipt_anchor_batches b WHERE b.id = NEW.batch_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key refuses it
  END IF;
  IF NEW.leaf_index >= size THEN
    RAISE EXCEPTION 'receipt_anchor_leaves: leaf_index is not below its batch''s tree_size'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.octet_length(NEW.path)
     <> 32 * (pg_catalog.length(pg_catalog.ltrim(size::bit(32)::text, '0')) - 1) THEN
    RAISE EXCEPTION 'receipt_anchor_leaves: path is not 32 × log2(tree_size) bytes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_anchor_leaves_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_proof BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_leaves_proof();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_same_org BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('signature_id:receipt_signatures', 'action_id:actions');
--> statement-breakpoint
-- A leaf of an erased org is refused under the erasure gate (0065), like its signature.
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- erasure_apply (0114) with one addition (ADR-023 §6): the orgs' anchor leaves, and with them
-- their salts, are deleted before the orgs' receipt signatures they reference, in the same pass
-- (levyrail.erasure on, the orgs marked erased). The batches and the chain records stay.
CREATE OR REPLACE FUNCTION erasure_apply(p_person uuid, p_orgs uuid[], p_by text, p_reason text, p_counts jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  at timestamptz := clock_timestamp();
  was_org text := current_setting('app.org_id', true);
  mail text;
  req uuid := gen_random_uuid();
  o uuid;
  k uuid;
  r record;
  n bigint;
  c jsonb := '{}'::jsonb;
  keys bigint := 0;
  shredded bigint := 0;
BEGIN
  SELECT p.email INTO STRICT mail FROM public.people p WHERE p.id = p_person;

  -- Credentials and sign-in material.
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT a.id FROM public.api_keys a WHERE a.org_id = o AND a.revoked_at IS NULL ORDER BY a.id LOOP
      IF public.revoke_api_key(k, at) <> 'revoked' THEN
        RAISE EXCEPTION 'erase_account: key % was not revoked', k USING ERRCODE = 'internal_error';
      END IF;
      keys := keys + 1;
    END LOOP;
  END LOOP;
  c := c || jsonb_build_object('api_keys_revoked', keys);
  -- 0072 (ADR-011 §2.9): the orgs' OAuth flows, the
  -- person's provider identities, and with the tokens of the address also the one-time tokens
  -- that carry one of those identities (their address can be another one, §2.3 rule 1).
  DELETE FROM public.oauth_flows f WHERE f.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('oauth_flows_deleted', n);
  DELETE FROM public.sessions s WHERE s.org_id = ANY (p_orgs) OR s.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('sessions_deleted', n);
  DELETE FROM public.magic_link_tokens m
    WHERE m.email = mail
       OR (m.identity_provider, m.identity_subject) IN
          (SELECT i.provider, i.subject FROM public.user_identities i WHERE i.person_id = p_person);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('magic_links_deleted', n);
  DELETE FROM public.user_identities i WHERE i.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('user_identities_deleted', n);
  -- 0077 (f2 §3, §5): the orgs' chat messages (a destination is a chat id or an address) and
  -- the prompts, before the identities they refer to.
  DELETE FROM public.chat_deliveries d WHERE d.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_deliveries_deleted', n);
  DELETE FROM public.approval_prompts p WHERE p.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('approval_prompts_deleted', n);
  -- 0074 (f2 §2): the orgs' linked chat accounts (handle and chat id are personal data) and
  -- their open link codes.
  DELETE FROM public.chat_link_codes l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_link_codes_deleted', n);
  DELETE FROM public.chat_identities i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_identities_deleted', n);
  -- 0075 (f2 §5): where the orgs' alerts went and the addresses they verified.
  DELETE FROM public.notification_destinations d WHERE d.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('notification_destinations_deleted', n);
  DELETE FROM public.email_checks e WHERE e.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('email_checks_deleted', n);
  -- 0079 (F3 §3): the orgs' report branding (a name, a logo address and a footer the agency wrote).
  DELETE FROM public.report_branding b WHERE b.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('report_branding_deleted', n);

  -- Mutable content that needs no marker: stored responses go, a wallet is closed (its key
  -- stays, ADR-010 §2.9).
  DELETE FROM public.idempotency_keys i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('idempotency_keys_deleted', n);
  DELETE FROM public.connector_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_secrets_deleted', n);
  -- 0104 (issue #130): the sealed WordPress credentials of the orgs' sites.
  DELETE FROM public.cms_site_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('cms_site_secrets_deleted', n);
  -- 0087 (f2 §6): the bot tokens of the orgs' Slack installations.
  DELETE FROM public.slack_installation_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('slack_installation_secrets_deleted', n);
  UPDATE public.wallet_limits w
    SET max_per_payment = 0, max_per_day = 0, max_per_month = 0, allowed_recipients = '{}'::text[],
        updated_at = at
    WHERE w.org_id = ANY (p_orgs)
      AND (w.max_per_payment, w.max_per_day, w.max_per_month, w.allowed_recipients)
          IS DISTINCT FROM (0::numeric, 0::numeric, 0::numeric, '{}'::text[]);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('wallet_limits_closed', n);

  -- The record and the markers, then the content of the ledgers.
  INSERT INTO public.erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
    VALUES (req, p_person, p_orgs, encode(sha256(convert_to(mail, 'UTF8')), 'hex'), p_by, p_reason, p_counts);
  INSERT INTO public.org_content_erasures (org_id, erased_at, erasure_request_id)
    SELECT x, at, req FROM unnest(p_orgs) AS x ORDER BY x;
  FOR r IN SELECT t.tbl, sum(t.rows)::bigint AS rows
             FROM unnest(p_orgs) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY t.tbl ORDER BY t.tbl LOOP
    c := c || jsonb_build_object('content:' || r.tbl, r.rows);
  END LOOP;

  PERFORM set_config('levyrail.erasure', 'on', true);
  UPDATE public.webhook_endpoints w SET url = 'https://erased.invalid/' || w.id::text, active = false
    WHERE w.org_id = ANY (p_orgs)
      AND (w.active OR w.url <> 'https://erased.invalid/' || w.id::text);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('webhook_endpoints_closed', n);
  UPDATE public.connector_accounts a
    SET label = 'erased',
        host = public.connector_erased_host(a.provider, a.id, a.host),
        revoked_at = coalesce(a.revoked_at, at),
        revoked_by_user_id = coalesce(a.revoked_by_user_id, a.created_by_user_id)
    WHERE a.org_id = ANY (p_orgs)
      AND (a.revoked_at IS NULL OR a.label <> 'erased'
           OR a.host IS DISTINCT FROM public.connector_erased_host(a.provider, a.id, a.host));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_accounts_closed', n);
  -- 0087: the installations are revoked and the workspace id goes (it names a customer).
  UPDATE public.slack_installations i
    SET team_id = public.slack_erased_team(i.id),
        revoked_at = coalesce(i.revoked_at, at),
        revoked_by_user_id = coalesce(i.revoked_by_user_id, i.installed_by_user_id)
    WHERE i.org_id = ANY (p_orgs)
      AND (i.revoked_at IS NULL OR i.team_id <> public.slack_erased_team(i.id));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('slack_installations_closed', n);
  -- 0122 (ADR-023 §6): the orgs' anchor leaves and their salts, before their signatures.
  DELETE FROM public.receipt_anchor_leaves l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('receipt_anchor_leaves_deleted', n);
  -- 0114 (ADR-018a §2.8): the orgs' receipt signatures.
  DELETE FROM public.receipt_signatures s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('receipt_signatures_deleted', n);
  PERFORM set_config('levyrail.erasure', 'off', true);

  -- The vault: every subject key of the orgs is destroyed (a legal hold was refused before).
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT s.id FROM public.pii_subject_keys s
              WHERE s.org_id = o AND s.wrapped_dek IS NOT NULL ORDER BY s.id LOOP
      IF public.shred_pii_subject(k, p_by, p_reason, at) <> 'shredded' THEN
        RAISE EXCEPTION 'erase_account: subject key % was not shredded', k USING ERRCODE = 'internal_error';
      END IF;
      shredded := shredded + 1;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', coalesce(was_org, ''), true);
  c := c || jsonb_build_object('pii_subjects_shredded', shredded);

  -- Identity.
  UPDATE public.people p SET email = 'erased+' || p.id::text || '@erased.invalid', deleted_at = at
    WHERE p.id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('people', n);
  UPDATE public.organizations g SET name = 'Erased account' WHERE g.id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('organizations', n);
  RETURN c;
END
$$;
