CREATE TABLE "org_claim_turns" (
	"lane" text NOT NULL,
	"org_id" uuid NOT NULL,
	"last_claimed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "org_claim_turns_lane_org_id_pk" PRIMARY KEY("lane","org_id"),
	CONSTRAINT "org_claim_turns_lane" CHECK ("org_claim_turns"."lane" IN ('verification'))
);
--> statement-breakpoint
ALTER TABLE "org_claim_turns" ADD CONSTRAINT "org_claim_turns_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_jobs_org_open_idx" ON "verification_jobs" USING btree ("org_id","run_after","id") WHERE "verification_jobs"."status" IN ('queued', 'claimed');--> statement-breakpoint
-- C-6 (ADR-032 §3.10): the verification claim serves organisations in turn. Above: what drizzle
-- generated from schema.ts. Below: privileges and the claim.
-- * org_claim_turns: row-level security on, no policy, no grant to any runtime role; only the
--   SECURITY DEFINER claim reads and writes it. One row per org and lane, the time of its last
--   job claimed or given up. It is stored, so the order survives a job's completion (a completed job keeps no
--   lease), which the first attempt missed.
-- * The claim: each round takes, for every org with a due job, in order of its last turn (never
--   served first, then by org id), that org's oldest due job (run_after, id), FOR UPDATE SKIP
--   LOCKED; rounds repeat until p_limit jobs are handled or a round finds nothing. No candidate cut.
-- * Claims serialise on the advisory lock 'claim:verification'. Without it parallel claimers cannot
--   see each other's uncommitted turns and all take the same org's job, and claims of several jobs
--   can deadlock on turn rows locked in different orders. Under READ COMMITTED each statement of
--   this function takes a new snapshot, so a claim that waited reads the committed turns.
-- * The orgs with open jobs are found by a skip scan of verification_jobs_org_open_idx (one probe
--   per org), not by reading every open job.
-- * One call handles at most p_limit jobs, claimed and given up together (as before), so it can
--   return fewer rows than p_limit, or none, when it gave jobs up.
-- * Unchanged: the arguments and columns, the lease, the give-up after five claims, the public
--   checks' own lane (ADR-038 §2.7).
REVOKE ALL ON "org_claim_turns" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "org_claim_turns" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION claim_verification_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer,
               verification_id uuid, org_id uuid, type text, provider text, account_id uuid,
               object_id text, since timestamptz, tier text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  j public.verification_jobs%ROWTYPE;
  v public.verifications%ROWTYPE;
  o record;
  now_ timestamptz;
  lease timestamptz;
  token uuid;
  handled integer := 0;
  moved boolean;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_verification_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  -- One claim at a time (held to commit; a claim takes milliseconds).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('claim:verification'));
  -- After the lock: a claim that waited stamps its turns later than the one it waited for.
  now_ := pg_catalog.clock_timestamp();
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  LOOP
    moved := false;
    FOR o IN
      WITH RECURSIVE orgs(id) AS (
        (SELECT x.org_id FROM public.verification_jobs x
          WHERE x.status IN ('queued', 'claimed') ORDER BY x.org_id LIMIT 1)
        UNION ALL
        SELECT (SELECT x.org_id FROM public.verification_jobs x
                 WHERE x.status IN ('queued', 'claimed') AND x.org_id > orgs.id
                 ORDER BY x.org_id LIMIT 1)
          FROM orgs WHERE orgs.id IS NOT NULL
      )
      SELECT orgs.id AS org FROM orgs
        LEFT JOIN public.org_claim_turns t ON t.lane = 'verification' AND t.org_id = orgs.id
       WHERE orgs.id IS NOT NULL
         -- checks of public pages have a lane of their own (ADR-038 §2.7)
         AND orgs.id <> '00000000-0000-4000-8000-000000000038'
       ORDER BY t.last_claimed_at NULLS FIRST, orgs.id
    LOOP
      EXIT WHEN handled >= p_limit;
      SELECT * INTO j FROM public.verification_jobs x
       WHERE x.org_id = o.org AND x.status IN ('queued', 'claimed')
         AND ((x.status = 'queued' AND x.run_after <= now_)
           OR (x.status = 'claimed' AND x.lease_until <= now_))
       ORDER BY x.run_after, x.id
       LIMIT 1
       FOR UPDATE OF x SKIP LOCKED;
      CONTINUE WHEN NOT FOUND;
      moved := true;
      handled := handled + 1;
      -- A given-up job uses the org's turn too, or one org's spent jobs would hold the others back.
      INSERT INTO public.org_claim_turns AS t (lane, org_id, last_claimed_at)
      VALUES ('verification', j.org_id, now_)
      ON CONFLICT (lane, org_id) DO UPDATE
        SET last_claimed_at = greatest(t.last_claimed_at, EXCLUDED.last_claimed_at);
      IF j.claims >= 5 THEN
        PERFORM public.verification_give_up(j.id);
        CONTINUE;
      END IF;
      token := pg_catalog.gen_random_uuid();
      UPDATE public.verification_jobs x
         SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1
       WHERE x.id = j.id;
      SELECT * INTO v FROM public.verifications y WHERE y.id = j.verification_id;
      job_id := j.id; claim_token := token; lease_until := lease; claims := j.claims + 1;
      verification_id := v.id; org_id := v.org_id; type := v.type; provider := v.provider;
      account_id := v.account_id; object_id := v.object_id; since := v.since; tier := v.tier;
      payload := v.payload;
      RETURN NEXT;
    END LOOP;
    EXIT WHEN handled >= p_limit OR NOT moved;
  END LOOP;
END
$$;
