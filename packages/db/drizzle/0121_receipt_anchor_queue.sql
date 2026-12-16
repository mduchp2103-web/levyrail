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
CREATE TABLE "receipt_anchor_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"chain" text,
	"seq" integer NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"from_address" text,
	"attempt_id" uuid,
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
	CONSTRAINT "receipt_anchor_events_reason_state" CHECK (CASE WHEN "receipt_anchor_events"."reason" IN ('insufficient_funds', 'fee_cap') THEN "receipt_anchor_events"."state" = 'pending' WHEN "receipt_anchor_events"."reason" IN ('nonce_consumed', 'key_alert_cleared') THEN "receipt_anchor_events"."state" = 'failed' AND "receipt_anchor_events"."chain" LIKE 'eip155:%' WHEN "receipt_anchor_events"."reason" IN ('not_found', 'sources_disagree') THEN "receipt_anchor_events"."state" IN ('pending', 'unknown') WHEN "receipt_anchor_events"."reason" IN ('manual_rebroadcast', 'manual_replacement') THEN "receipt_anchor_events"."state" = 'sent' ELSE true END),
	CONSTRAINT "receipt_anchor_events_from_address" CHECK (CASE WHEN "receipt_anchor_events"."from_address" IS NULL THEN "receipt_anchor_events"."reason" IS NULL OR "receipt_anchor_events"."reason" NOT IN ('nonce_consumed', 'key_alert_cleared') WHEN "receipt_anchor_events"."chain" LIKE 'eip155:%' THEN "receipt_anchor_events"."from_address" ~ '^0x[0-9a-f]{40}$' ELSE "receipt_anchor_events"."chain" IS NOT NULL AND "receipt_anchor_events"."from_address" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' END),
	CONSTRAINT "receipt_anchor_events_attempt" CHECK ("receipt_anchor_events"."attempt_id" IS NOT NULL OR "receipt_anchor_events"."state" IN ('built', 'pending') OR ("receipt_anchor_events"."state" = 'failed' AND "receipt_anchor_events"."reason" IS NOT NULL AND "receipt_anchor_events"."reason" IN ('nonce_consumed', 'key_alert_cleared'))),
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
ALTER TABLE "receipt_anchor_events" ADD CONSTRAINT "receipt_anchor_events_attempt_id_receipt_anchor_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."receipt_anchor_attempts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_anchor_attempts_from_idx" ON "receipt_anchor_attempts" USING btree ("chain","from_address","nonce");--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_anchor_attempts_worker_nonce" ON "receipt_anchor_attempts" USING btree ("chain","from_address","nonce") WHERE "receipt_anchor_attempts"."made_by" = 'worker' AND "receipt_anchor_attempts"."nonce" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "receipt_anchor_events_chain_idx" ON "receipt_anchor_events" USING btree ("batch_id","chain","seq");--> statement-breakpoint
CREATE INDEX "receipt_anchor_events_nonce_consumed_idx" ON "receipt_anchor_events" USING btree ("from_address") WHERE "receipt_anchor_events"."reason" = 'nonce_consumed';--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_anchor_jobs_one_queued" ON "receipt_anchor_jobs" USING btree ("batch_id","chain") WHERE "receipt_anchor_jobs"."status" = 'queued' AND "receipt_anchor_jobs"."kind" <> 'anchor_build';--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_anchor_jobs_one_queued_build" ON "receipt_anchor_jobs" USING btree ("kind") WHERE "receipt_anchor_jobs"."status" = 'queued' AND "receipt_anchor_jobs"."kind" = 'anchor_build';--> statement-breakpoint
CREATE INDEX "receipt_anchor_jobs_due_idx" ON "receipt_anchor_jobs" USING btree ("status","run_after");--> statement-breakpoint
-- Hand-written from here. ADR-023 §5.3, §6 (PR 3a-i of §10 item 3): the anchor transactions, the
-- anchor states and the anchor job queue, with their row-level security, grants and guards. The
-- batches and the leaves come in 0122 (PR 3a-ii); nothing writes any of them yet: the owner
-- functions (anchor_batch_input, record_anchor_batch, anchor_next_nonce, record_anchor_attempt,
-- record_anchor_state, record_anchor_manual) and the queue's claim functions come in PR 3b.
--
-- Shape (where §6 leaves it to C1):
-- * receipt_anchor_jobs is the anchor queue, global and apart from `jobs` (§6 "Jobs"): the columns
--   `jobs` uses to claim (status, run_after, lease_until, claim_token, claims). anchor_build has
--   no batch and no chain; anchor_send and anchor_check have both. One queued job per (batch,
--   chain) and one queued build, by two partial unique indexes (the pattern of 0115).
-- * receipt_anchor_events.seq counts 1, 2, … per batch across its chains (unique (batch_id, seq)).
-- * An event names what it is about (rule 5): attempt_id, the attempt (required with every state
--   about an attempt: sent, anchored, expired, unknown, and failed unless its reason is
--   nonce_consumed or key_alert_cleared, which can come before any attempt; the insert guard
--   checks it is of the event's batch, chain and, when given, from_address), and from_address,
--   the anchor address (required with nonce_consumed and key_alert_cleared, in the event's
--   chain's format), so the per-address checks of PR 3b read them from the events. Those two
--   reasons are Base only (§5.3: a nonce).
--
-- C1 choices (the ADR is silent or the conservative reading was taken):
-- * batch_id on all three tables has no foreign key here: receipt_anchor_batches does not exist
--   yet. 0122 creates it and adds the three foreign keys (ALTER TABLE). Nothing writes these
--   tables before then (no grant, owner functions only, and those come after 0122).
-- * "ops role" in the grants table of §6 is read as the ops script, which runs as the tables'
--   owner (as for receipt_signing_keys, 0114): levyrail_ops keeps no table privilege (0046). So
--   these three tables have RLS on, no policy and no grant: only their owner reads or writes them.
--   A read grant to an ops role, if one is wanted, is a later migration.
-- * chain is one of the four networks of §5.1 (Base, Base Sepolia, Solana, Solana devnet); another
--   network is a new migration. Per chain, from_address, tx_id, nonce (EVM) and the blockhash and
--   last_valid_block_height (Solana) are checked; EVM addresses and hashes are lower case.
-- * receipt_anchor_attempts.recent_blockhash (Solana) is stored, as §5.3 item 1 records it.
-- * receipt_anchor_events.made_by: `worker` or the person, as on attempts (§5.3 item 4: a manual
--   step is recorded with the person's name). Both are checked with kill_switch_note_ok (0037).
-- * The reasons are exactly those §6 lists; evidence is stored with `anchored` and only there.
-- * Each reason goes with the states it can explain (receipt_anchor_events_reason_state):
--   insufficient_funds and fee_cap with `pending` (a deferred send, §5.3 items 5, 6); nonce_consumed
--   and key_alert_cleared with `failed` (§5.3 items 4, 7); not_found and sources_disagree with
--   `pending` or `unknown` (a read that settles nothing); manual_rebroadcast and
--   manual_replacement with `sent` (§5.3 item 4). Another pair is a new migration.
-- * A worker attempt never reuses a nonce on its address (receipt_anchor_attempts_worker_nonce,
--   partial unique on (chain, from_address, nonce)); only a person's replacement does (§5.3 item 4).
-- * Times are the database's: recorded_at is statement_timestamp() of the insert, and sent_at the
--   statement_timestamp() of the update that sets it, whatever the writer passes. An attempt is
--   inserted with sent_at and fee_paid both null.
-- * "One live attempt per (batch, chain)" (§5.3 item 7) cannot be a partial unique index, though
--   §6 suggests one: whether an attempt is live depends on the events, not on the attempt row, and
--   a person's replacement (§5.3 item 4) is a second live attempt on purpose. record_anchor_attempt
--   enforces it under its advisory lock in PR 3b; here (batch, chain, attempt) is unique.
-- * For PR 3b: seq is per batch across its chains, so record_anchor_state (and every other writer
--   of events) locks the batch (an advisory lock on it, or its row FOR UPDATE) before it reads the
--   last seq; two chains of one batch must not take the same seq and fail on the unique key.
-- * The queue has no append-only guard (its jobs change status); no runtime role may touch it.
REVOKE ALL ON receipt_anchor_attempts, receipt_anchor_events, receipt_anchor_jobs FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Only the tables' owner inserts (the pattern of 0114): the writers are owner functions (PR 3b).
-- An event's attempt is of the event's batch and chain (attempts never change either).
-- Append-only: no update, delete or truncate, except that an attempt's sent_at and fee_paid are
-- each set once from null (§6), sent_at to the time of that update. TG_ARGV[0], when given, names
-- the column that takes the time of the insert.
CREATE FUNCTION receipt_anchor_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o jsonb;
  n jsonb;
BEGIN
  -- Inserts and the set-once update are the owner's alone, whatever grants or BYPASSRLS another
  -- role is given later.
  IF TG_OP IN ('INSERT', 'UPDATE') AND current_user IS DISTINCT FROM (
       SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
        WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION '%: written by the anchoring owner functions only', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    n := pg_catalog.to_jsonb(NEW);
    IF TG_TABLE_NAME = 'receipt_anchor_attempts'
       AND (n -> 'sent_at' <> 'null'::jsonb OR n -> 'fee_paid' <> 'null'::jsonb) THEN
      RAISE EXCEPTION 'receipt_anchor_attempts: an attempt is recorded before it is sent (sent_at and fee_paid null)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF TG_TABLE_NAME = 'receipt_anchor_events' AND n -> 'attempt_id' <> 'null'::jsonb
       AND NOT EXISTS (
         SELECT 1 FROM public.receipt_anchor_attempts a
          WHERE a.id = (n ->> 'attempt_id')::uuid
            AND a.batch_id = (n ->> 'batch_id')::uuid
            AND a.chain = n ->> 'chain'
            AND (n -> 'from_address' = 'null'::jsonb OR a.from_address = n ->> 'from_address')) THEN
      RAISE EXCEPTION 'receipt_anchor_events: the attempt is not one of the event''s batch, chain and address'
        USING ERRCODE = 'check_violation';
    END IF;
    IF TG_NARGS = 0 THEN
      RETURN NEW;
    END IF;
    RETURN pg_catalog.jsonb_populate_record(NEW,
      pg_catalog.jsonb_build_object(TG_ARGV[0], pg_catalog.statement_timestamp()));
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
CREATE TRIGGER receipt_anchor_attempts_0_writer BEFORE INSERT ON "receipt_anchor_attempts"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard('recorded_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_events_0_writer BEFORE INSERT ON "receipt_anchor_events"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard('recorded_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_attempts_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_attempts"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_events_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_events"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_attempts_no_truncate BEFORE TRUNCATE ON "receipt_anchor_attempts"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_events_no_truncate BEFORE TRUNCATE ON "receipt_anchor_events"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
