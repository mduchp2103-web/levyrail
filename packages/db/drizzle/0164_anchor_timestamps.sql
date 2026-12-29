CREATE TABLE "receipt_anchor_timestamp_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"state" text NOT NULL,
	"attempt" integer NOT NULL,
	"made_by" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "receipt_anchor_timestamp_events_seq_key" UNIQUE("batch_id","seq"),
	CONSTRAINT "receipt_anchor_timestamp_events_seq" CHECK ("receipt_anchor_timestamp_events"."seq" >= 1),
	CONSTRAINT "receipt_anchor_timestamp_events_state_known" CHECK ("receipt_anchor_timestamp_events"."state" IN ('pending', 'stamped', 'failed')),
	CONSTRAINT "receipt_anchor_timestamp_events_made_by_known" CHECK ("receipt_anchor_timestamp_events"."made_by" IN ('worker', 'ops')),
	CONSTRAINT "receipt_anchor_timestamp_events_ops" CHECK ("receipt_anchor_timestamp_events"."made_by" = 'worker' OR "receipt_anchor_timestamp_events"."state" = 'pending')
);
--> statement-breakpoint
CREATE TABLE "receipt_anchor_timestamps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"nonce" "bytea" NOT NULL,
	"job_id" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"outcome" text,
	"reason" text,
	"token" "bytea",
	"token_sha256" "bytea",
	"gen_time" timestamp with time zone,
	"tsa" text,
	"made_by" text NOT NULL,
	CONSTRAINT "receipt_anchor_timestamps_attempt_key" UNIQUE("batch_id","attempt"),
	CONSTRAINT "receipt_anchor_timestamps_nonce_key" UNIQUE("batch_id","nonce"),
	CONSTRAINT "receipt_anchor_timestamps_attempt" CHECK ("receipt_anchor_timestamps"."attempt" >= 1),
	CONSTRAINT "receipt_anchor_timestamps_nonce" CHECK (octet_length("receipt_anchor_timestamps"."nonce") = 8),
	CONSTRAINT "receipt_anchor_timestamps_gen_time" CHECK ("receipt_anchor_timestamps"."gen_time" IS NULL OR isfinite("receipt_anchor_timestamps"."gen_time")),
	CONSTRAINT "receipt_anchor_timestamps_outcome_known" CHECK ("receipt_anchor_timestamps"."outcome" IS NULL OR "receipt_anchor_timestamps"."outcome" IN ('stamped', 'rejected', 'unknown')),
	CONSTRAINT "receipt_anchor_timestamps_reason_known" CHECK (CASE "receipt_anchor_timestamps"."outcome" WHEN 'rejected' THEN "receipt_anchor_timestamps"."reason" IN ('tsa_refused', 'malformed_token', 'imprint_mismatch', 'nonce_mismatch', 'policy_mismatch', 'time_out_of_range', 'no_signed_attributes', 'bad_content_type', 'weak_digest', 'digest_mismatch', 'signer_cert_mismatch', 'bad_signature', 'bad_eku', 'untrusted_tsa') WHEN 'unknown' THEN "receipt_anchor_timestamps"."reason" IN ('timeout', 'network') ELSE "receipt_anchor_timestamps"."reason" IS NULL END),
	CONSTRAINT "receipt_anchor_timestamps_settled" CHECK (CASE WHEN "receipt_anchor_timestamps"."outcome" IS NULL THEN "receipt_anchor_timestamps"."reason" IS NULL AND "receipt_anchor_timestamps"."token" IS NULL AND "receipt_anchor_timestamps"."token_sha256" IS NULL AND "receipt_anchor_timestamps"."gen_time" IS NULL AND "receipt_anchor_timestamps"."tsa" IS NULL WHEN "receipt_anchor_timestamps"."outcome" = 'stamped' THEN "receipt_anchor_timestamps"."token" IS NOT NULL AND "receipt_anchor_timestamps"."token_sha256" IS NOT NULL AND "receipt_anchor_timestamps"."gen_time" IS NOT NULL AND "receipt_anchor_timestamps"."tsa" IS NOT NULL ELSE "receipt_anchor_timestamps"."reason" IS NOT NULL AND "receipt_anchor_timestamps"."token" IS NULL AND "receipt_anchor_timestamps"."token_sha256" IS NULL AND "receipt_anchor_timestamps"."gen_time" IS NULL AND "receipt_anchor_timestamps"."tsa" IS NULL END),
	CONSTRAINT "receipt_anchor_timestamps_token_size" CHECK ("receipt_anchor_timestamps"."token" IS NULL OR octet_length("receipt_anchor_timestamps"."token") BETWEEN 1 AND 16384),
	CONSTRAINT "receipt_anchor_timestamps_token_sha256" CHECK ("receipt_anchor_timestamps"."token" IS NULL OR "receipt_anchor_timestamps"."token_sha256" = sha256("receipt_anchor_timestamps"."token")),
	CONSTRAINT "receipt_anchor_timestamps_tsa" CHECK ("receipt_anchor_timestamps"."tsa" IS NULL OR (char_length("receipt_anchor_timestamps"."tsa") BETWEEN 1 AND 256 AND "receipt_anchor_timestamps"."tsa" !~ '[^ -~]')),
	CONSTRAINT "receipt_anchor_timestamps_made_by_known" CHECK ("receipt_anchor_timestamps"."made_by" IN ('worker', 'ops'))
);
--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" DROP CONSTRAINT "receipt_anchor_jobs_kind_known";--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" DROP CONSTRAINT "receipt_anchor_jobs_key";--> statement-breakpoint
ALTER TABLE "receipt_anchor_timestamp_events" ADD CONSTRAINT "receipt_anchor_timestamp_events_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_timestamp_events" ADD CONSTRAINT "receipt_anchor_timestamp_events_attempt_fk" FOREIGN KEY ("batch_id","attempt") REFERENCES "public"."receipt_anchor_timestamps"("batch_id","attempt") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_timestamps" ADD CONSTRAINT "receipt_anchor_timestamps_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_timestamps" ADD CONSTRAINT "receipt_anchor_timestamps_job_id_receipt_anchor_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."receipt_anchor_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_anchor_timestamps_one_stamped" ON "receipt_anchor_timestamps" USING btree ("batch_id") WHERE "receipt_anchor_timestamps"."outcome" = 'stamped';--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_anchor_jobs_one_queued_timestamp" ON "receipt_anchor_jobs" USING btree ("batch_id") WHERE "receipt_anchor_jobs"."status" = 'queued' AND "receipt_anchor_jobs"."kind" = 'anchor_timestamp';--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" ADD CONSTRAINT "receipt_anchor_jobs_kind_known" CHECK ("receipt_anchor_jobs"."kind" IN ('anchor_build', 'anchor_send', 'anchor_check', 'anchor_timestamp'));--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" ADD CONSTRAINT "receipt_anchor_jobs_key" CHECK (CASE WHEN "receipt_anchor_jobs"."kind" = 'anchor_build' THEN "receipt_anchor_jobs"."batch_id" IS NULL AND "receipt_anchor_jobs"."chain" IS NULL WHEN "receipt_anchor_jobs"."kind" = 'anchor_timestamp' THEN "receipt_anchor_jobs"."batch_id" IS NOT NULL AND "receipt_anchor_jobs"."chain" IS NULL ELSE "receipt_anchor_jobs"."batch_id" IS NOT NULL AND "receipt_anchor_jobs"."chain" IS NOT NULL END);--> statement-breakpoint
-- Hand-written from here. ADR-035 §3.2, §3.3, §4 (PR 2 of §10, first part): the timestamp of a
-- batch's root. Its attempts, its state events, the anchor_timestamp job kind, and the worker's two
-- owner functions. The ops function that starts a new series (record_anchor_timestamp_manual) and
-- enqueue_anchor_timestamp(job, claim, batch), which the worker calls with record_anchor_batch in
-- one transaction, come in the second part; the receipt function that reads
-- these rows for anchors[] (§3.4) comes once the contract (PR 1) is on main.
--
-- Shape (where §4 leaves it to C1):
-- * receipt_anchor_timestamp_events holds "the state event" of §4: after each settled attempt the
--   batch's stamp state (§3.4): pending (a retry is queued), stamped or failed (the fifth attempt
--   of a series settled without a token); and the start of an ops series (made_by ops, state
--   pending, attempt the last attempt before the series). seq counts 1, 2, … per batch.
-- * A series is the attempts after the latest ops start (none: from attempt 1). Its rows say
--   made_by ops (§4); the worker records them all the same, under its claim.
-- * Refusals the worker must tell apart have their own SQLSTATE, class LRA (0125):
--   LRA08 anchor_timestamp_stamped  the batch has a stamped row: nothing more is asked;
--   LRA09 anchor_timestamp_open     the batch's last attempt is not settled; DETAIL attempt=N names
--                                   it, and the worker settles it (unknown, timeout) first;
--   LRA10 anchor_timestamp_series_done  5 attempts in the current series: the job ends; a person
--                                   may start another series by hand after each failed;
--   LRA11 anchor_timestamp_not_yours  settle by a job other than the one that recorded the attempt,
--                                   other than unknown/timeout after STALE_AFTER (below).
--   LRA14 anchor_timestamp_time_out_of_range  a stamped settle whose gen_time is outside the
--                                   window below (§3.3 6); the attempt stays open and the worker
--                                   settles it rejected, time_out_of_range. Raised after every
--                                   input check. (LRA12 and LRA13 are part 2's.)
--   Bad input is check_violation (a stamped token without this batch's imprint included); an
--   attempt that is not open is check_violation too; a claim that is not live is 55P03
--   (anchor_job_claim, 0123).
-- * Only the batch's last attempt is ever open, so settle names it; a settled row is refused.
-- * A lost reply: record_anchor_timestamp_attempt with the open attempt's own job and nonce returns
--   that attempt's number and records nothing; another nonce or another job is LRA09.
-- * An attempt names the job that recorded it (job_id, never changed). That job settles it with
--   any outcome. Another job of the batch (the recording one was lost and a new one queued) may
--   settle it only as unknown/timeout, and only once it was recorded more than STALE_AFTER =
--   60 seconds ago: four times the 15 s request timeout of §3.2, so a live request's token is
--   never discarded by a second job.
-- * A refused settle writes nothing: the attempt stays open. A stamped settle refused for its
--   gen_time is settled again by the worker as rejected, time_out_of_range.
-- * A stamped token holds the batch's imprint: position(sha256(root) in token) > 0, else bad
--   input (written pg_catalog.position(token, imprint), the function form of position(imprint in
--   token)). No CMS parsing here; the worker checks the token in full (§3.3). This only ties the
--   stored token to its batch, so a token answered for another batch is never stored as this one's.
-- * gen_time is finite (no 'infinity'), in the function and in the table.
-- * gen_time's window (LRA14): not before built_at (next point), not after the database's
--   clock_timestamp() + 10 minutes, not before the attempt's requested_at - 10 minutes (an answer
--   to a nonce recorded before the send is not older than the send). 10 minutes is the
--   checker's tolerance (packages/rfc3161).
-- * gen_time (§3.3 6, as amended by #2038): a gen_time without a fraction of a second is compared
--   with date_trunc('second', built_at), one with a fraction with built_at itself. "Without a
--   fraction" is gen_time = date_trunc('second', gen_time): the column keeps microseconds, so a
--   genTime given as .000 reads as one without.
-- * The next attempt after an unknown or rejected one is the same job deferred (defer_anchor_job,
--   0123) by 5, 15, 60 and 240 minutes after the 1st to 4th attempt of its series; after the 5th,
--   and after stamped, the job is done. State, event and job commit in one transaction (rule 3).
-- * One advisory lock per batch (receipt_anchor_timestamp:<batch>) serialises the two functions.
-- * The queue: anchor_timestamp has a batch and no chain (receipt_anchor_jobs_key), one queued per
--   batch (receipt_anchor_jobs_one_queued_timestamp). defer_anchor_job needs no change: its key
--   test compares chain, which is null here, so a deferred timestamp job hits the new index and
--   ends as done when one is already queued (its unique_violation branch). claim_anchor_jobs knows
--   the new kind below.
--
-- C1 choices (the ADR is silent or the conservative reading was taken):
-- * Neither table has a grant or a policy (ADR-035 §4 as amended, #2051): the worker reads through
--   owner functions, as for receipt_anchor_attempts. In this part the attempt number comes back
--   from record (and in LRA09's DETAIL for an open one); anchor_timestamp_input follows in part 2.
-- * A nonce is unique per batch (receipt_anchor_timestamps_nonce_key): "fresh per attempt" (§3.2).
-- * Every attempt of a series counts toward its 5 once recorded, settled or not (§3.2: "at most 5
--   attempts per batch"): each is a request that may have been answered and paid.
-- * The status code of a tsa_refused answer (§3.3 1) has no column: the worker logs it.
REVOKE ALL ON receipt_anchor_timestamps, receipt_anchor_timestamp_events FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_timestamps" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_timestamp_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Owner-only writes, as receipt_anchor_guard (0121, 0122): an attempt is inserted unsettled and its
-- time is the database's; its settled values are set once, together, from null, nothing else
-- changes; an event is never changed. No delete, no truncate.
CREATE FUNCTION receipt_anchor_timestamp_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  settled CONSTANT text[] := ARRAY['outcome', 'reason', 'token', 'token_sha256', 'gen_time', 'tsa'];
  o jsonb;
  n jsonb;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE', 'DELETE') AND current_user IS DISTINCT FROM (
       SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
        WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION '%: written by the anchoring owner functions only', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    n := pg_catalog.to_jsonb(NEW);
    IF TG_TABLE_NAME = 'receipt_anchor_timestamps' AND n -> 'outcome' <> 'null'::jsonb THEN
      RAISE EXCEPTION 'receipt_anchor_timestamps: an attempt is recorded before it is settled (outcome null)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN pg_catalog.jsonb_populate_record(NEW,
      pg_catalog.jsonb_build_object(TG_ARGV[0], pg_catalog.statement_timestamp()));
  END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'receipt_anchor_timestamps' THEN
    o := pg_catalog.to_jsonb(OLD);
    n := pg_catalog.to_jsonb(NEW);
    IF (n - settled) = (o - settled) AND o -> 'outcome' = 'null'::jsonb
       AND n -> 'outcome' <> 'null'::jsonb THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'receipt_anchor_timestamps: the outcome and its values are set once, together, from null; nothing else changes'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_anchor_timestamp_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_timestamps_0_writer BEFORE INSERT ON "receipt_anchor_timestamps"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_timestamp_guard('requested_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_timestamp_events_0_writer BEFORE INSERT ON "receipt_anchor_timestamp_events"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_timestamp_guard('recorded_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_timestamps_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_timestamps"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_timestamp_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_timestamp_events_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_timestamp_events"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_timestamp_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_timestamps_no_truncate BEFORE TRUNCATE ON "receipt_anchor_timestamps"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_timestamp_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_timestamp_events_no_truncate BEFORE TRUNCATE ON "receipt_anchor_timestamp_events"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_timestamp_guard();
--> statement-breakpoint
-- claim_anchor_jobs (0123), with anchor_timestamp among the known kinds. Nothing else changes.
CREATE OR REPLACE FUNCTION claim_anchor_jobs(p_limit integer, p_lease_seconds integer, p_kinds text[])
RETURNS TABLE (job_id uuid, kind text, batch_id uuid, chain text, claims integer, claim_token uuid,
               lease_until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600
     OR p_kinds IS NULL OR pg_catalog.cardinality(p_kinds) = 0
     OR pg_catalog.array_position(p_kinds, NULL) IS NOT NULL
     OR NOT (p_kinds <@ ARRAY['anchor_build', 'anchor_send', 'anchor_check', 'anchor_timestamp']::text[]) THEN
    RAISE EXCEPTION 'claim_anchor_jobs: limit 1-100, lease 1-3600 s, known kinds only'
      USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    SELECT * FROM public.receipt_anchor_jobs x
     WHERE x.kind = ANY(p_kinds)
       AND ((x.status = 'queued' AND x.run_after <= now_)
         OR (x.status = 'claimed' AND x.lease_until <= now_))
     ORDER BY x.run_after, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    token := pg_catalog.gen_random_uuid();
    UPDATE public.receipt_anchor_jobs
       SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1
     WHERE id = j.id;
    job_id := j.id; kind := j.kind; batch_id := j.batch_id; chain := j.chain;
    claims := j.claims + 1; claim_token := token; lease_until := lease;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION anchor_timestamp_claim(p_job uuid, p_claim uuid) RETURNS receipt_anchor_jobs
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  j := public.anchor_job_claim(p_job, p_claim);
  IF j.kind <> 'anchor_timestamp' THEN
    RAISE EXCEPTION 'anchor job %: only an anchor_timestamp job asks for a timestamp', p_job
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_anchor_timestamp:' || j.batch_id::text, 0));
  RETURN j;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_timestamp_claim(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION record_anchor_timestamp_attempt(p_job uuid, p_claim uuid, p_nonce bytea)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  last_ public.receipt_anchor_timestamps%ROWTYPE;
  start_ integer;
BEGIN
  j := public.anchor_timestamp_claim(p_job, p_claim);
  IF p_nonce IS NULL OR pg_catalog.octet_length(p_nonce) <> 8 THEN
    RAISE EXCEPTION 'record_anchor_timestamp_attempt: the nonce is 8 bytes' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_timestamps t
              WHERE t.batch_id = j.batch_id AND t.outcome = 'stamped') THEN
    RAISE EXCEPTION 'anchor_timestamp_stamped' USING ERRCODE = 'LRA08';
  END IF;
  SELECT * INTO last_ FROM public.receipt_anchor_timestamps t
   WHERE t.batch_id = j.batch_id ORDER BY t.attempt DESC LIMIT 1;
  -- A lost reply: the same job asking again with the same nonce gets its open attempt back, and
  -- nothing new is recorded. Another nonce or another job is refused while it is open.
  IF FOUND AND last_.outcome IS NULL AND last_.job_id = j.id AND last_.nonce = p_nonce THEN
    RETURN last_.attempt;
  END IF;
  IF FOUND AND last_.outcome IS NULL THEN
    RAISE EXCEPTION 'anchor_timestamp_open' USING ERRCODE = 'LRA09',
      DETAIL = 'attempt=' || last_.attempt::text;
  END IF;
  SELECT max(e.attempt) INTO start_ FROM public.receipt_anchor_timestamp_events e
   WHERE e.batch_id = j.batch_id AND e.made_by = 'ops';
  IF coalesce(last_.attempt, 0) - coalesce(start_, 0) >= 5 THEN
    RAISE EXCEPTION 'anchor_timestamp_series_done' USING ERRCODE = 'LRA10';
  END IF;
  INSERT INTO public.receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, made_by)
    VALUES (pg_catalog.gen_random_uuid(), j.batch_id, coalesce(last_.attempt, 0) + 1, p_nonce, j.id,
            CASE WHEN start_ IS NULL THEN 'worker' ELSE 'ops' END);
  RETURN coalesce(last_.attempt, 0) + 1;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_anchor_timestamp_attempt(uuid, uuid, bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_anchor_timestamp_attempt(uuid, uuid, bytea) TO levyrail_worker;
--> statement-breakpoint
CREATE FUNCTION settle_anchor_timestamp(p_job uuid, p_claim uuid, p_attempt integer,
  p_outcome text, p_reason text, p_token bytea, p_gen_time timestamptz, p_tsa text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  a public.receipt_anchor_timestamps%ROWTYPE;
  b public.receipt_anchor_batches%ROWTYPE;
  n integer;
  state_ text;
BEGIN
  j := public.anchor_timestamp_claim(p_job, p_claim);
  SELECT * INTO a FROM public.receipt_anchor_timestamps t
   WHERE t.batch_id = j.batch_id AND t.attempt = p_attempt;
  IF NOT FOUND OR a.outcome IS NOT NULL THEN
    RAISE EXCEPTION 'settle_anchor_timestamp: attempt % of the job''s batch is not open', p_attempt
      USING ERRCODE = 'check_violation';
  END IF;
  -- The closed sets of §3.3 and §4, and what goes with each outcome. The table checks the same.
  IF (CASE p_outcome
        WHEN 'stamped' THEN p_reason IS NULL AND p_token IS NOT NULL
          AND pg_catalog.octet_length(p_token) BETWEEN 1 AND 16384
          AND p_gen_time IS NOT NULL AND pg_catalog.isfinite(p_gen_time) AND p_tsa IS NOT NULL
          AND pg_catalog.char_length(p_tsa) BETWEEN 1 AND 256 AND p_tsa !~ '[^ -~]'
        WHEN 'rejected' THEN p_reason IN ('tsa_refused', 'malformed_token', 'imprint_mismatch',
          'nonce_mismatch', 'policy_mismatch', 'time_out_of_range', 'no_signed_attributes',
          'bad_content_type', 'weak_digest', 'digest_mismatch', 'signer_cert_mismatch',
          'bad_signature', 'bad_eku', 'untrusted_tsa')
          AND p_token IS NULL AND p_gen_time IS NULL AND p_tsa IS NULL
        WHEN 'unknown' THEN p_reason IN ('timeout', 'network')
          AND p_token IS NULL AND p_gen_time IS NULL AND p_tsa IS NULL
        ELSE false END) IS NOT TRUE THEN
    RAISE EXCEPTION 'settle_anchor_timestamp: % (%) is not an outcome with these values',
      coalesce(p_outcome, 'no outcome'), coalesce(p_reason, 'no reason') USING ERRCODE = 'check_violation';
  END IF;
  -- A stamped token is this batch's: it holds the imprint, sha256 of the batch's 32-byte root
  -- (§3.3 3 is the worker's full check; this ties the stored token to its batch).
  SELECT * INTO b FROM public.receipt_anchor_batches rb WHERE rb.id = j.batch_id;
  IF p_outcome = 'stamped' AND pg_catalog.position(p_token, pg_catalog.sha256(b.root)) = 0 THEN
    RAISE EXCEPTION 'settle_anchor_timestamp: the token does not hold the imprint of this batch''s root'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Another job settles it only as unknown/timeout, after STALE_AFTER (60 s, see the header).
  IF a.job_id <> j.id AND (p_outcome IS DISTINCT FROM 'unknown' OR p_reason IS DISTINCT FROM 'timeout'
       OR a.requested_at >= pg_catalog.clock_timestamp() - interval '60 seconds') THEN
    RAISE EXCEPTION 'anchor_timestamp_not_yours' USING ERRCODE = 'LRA11';
  END IF;
  -- §3.3 6 and the window: not before built_at (to the second for a gen_time without a fraction),
  -- not more than 10 minutes after the database's clock, not more than 10 minutes before the
  -- attempt was recorded. Refused with its own code (LRA14), after every input check, so bad
  -- input is never taken for the TSA's fault; the attempt stays open and the worker settles it
  -- rejected, time_out_of_range.
  IF p_outcome = 'stamped' AND (p_gen_time < (CASE
       WHEN p_gen_time = pg_catalog.date_trunc('second', p_gen_time)
         THEN pg_catalog.date_trunc('second', b.built_at) ELSE b.built_at END)
     OR p_gen_time > pg_catalog.clock_timestamp() + interval '10 minutes'
     OR p_gen_time < a.requested_at - interval '10 minutes') THEN
    RAISE EXCEPTION 'anchor_timestamp_time_out_of_range' USING ERRCODE = 'LRA14';
  END IF;
  UPDATE public.receipt_anchor_timestamps
     SET outcome = p_outcome, reason = p_reason, token = p_token,
         token_sha256 = pg_catalog.sha256(p_token), gen_time = p_gen_time, tsa = p_tsa
   WHERE id = a.id;
  -- The attempt's place in its series (after the latest ops start, if any).
  SELECT p_attempt - coalesce(max(e.attempt), 0) INTO n FROM public.receipt_anchor_timestamp_events e
   WHERE e.batch_id = j.batch_id AND e.made_by = 'ops';
  state_ := CASE WHEN p_outcome = 'stamped' THEN 'stamped' WHEN n >= 5 THEN 'failed' ELSE 'pending' END;
  INSERT INTO public.receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by)
  SELECT pg_catalog.gen_random_uuid(), j.batch_id, coalesce(max(e.seq), 0) + 1, state_, p_attempt,
         'worker'
    FROM public.receipt_anchor_timestamp_events e WHERE e.batch_id = j.batch_id;
  IF state_ = 'pending' THEN
    PERFORM public.defer_anchor_job(p_job, p_claim, pg_catalog.clock_timestamp()
      + CASE n WHEN 1 THEN interval '5 minutes' WHEN 2 THEN interval '15 minutes'
               WHEN 3 THEN interval '60 minutes' ELSE interval '240 minutes' END);
  ELSE
    PERFORM public.finish_anchor_job(p_job, p_claim);
  END IF;
  RETURN state_;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION settle_anchor_timestamp(uuid, uuid, integer, text, text, bytea, timestamptz, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION settle_anchor_timestamp(uuid, uuid, integer, text, text, bytea, timestamptz, text) TO levyrail_worker;
