CREATE TABLE "org_site_slowness" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"slow_until" timestamp with time zone NOT NULL,
	"strikes" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "org_site_slowness_strikes" CHECK ("org_site_slowness"."strikes" BETWEEN 0 AND 12)
);
--> statement-breakpoint
ALTER TABLE "org_site_slowness" ADD CONSTRAINT "org_site_slowness_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;

--> statement-breakpoint
-- Hand-written from here. F16-48 + L1-1 (audit rounds 3 and 5): an org whose own site is slow
-- must not hold back another org's work. The delay belongs to the org, not to a job.
-- * org_site_slowness: one row per org that was slow. Row-level security with no policy and no
--   grant: no runtime role reads or writes it; note_site_read writes it, claim_jobs reads it.
-- * note_site_read(job, claim_token, slow, now, lease): the worker's note after a site-reading
--   job (dispatch, reconcile, verify) of a job it holds. The org is the job row's own. Slow:
--   slow_until = now + lease x 2^strikes (at most 1 hour), strikes + 1. Not slow: strikes 0 and
--   slow_until ends now; strikes are forgotten after an hour past slow_until. "No job held"
--   is SQLSTATE P0002 (the worker then notes with the org's next held job). A note, not a job
--   state: no action changes, nothing is sent again.
-- * claim_jobs: the same body as 0039 but for its ORDER BY (see there). p_now is its clock, as
--   for every lease it gives.
REVOKE ALL ON org_site_slowness FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "org_site_slowness" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION note_site_read(p_job uuid, p_claim_token uuid, p_slow boolean, p_now timestamptz,
  p_lease_seconds integer) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.jobs%ROWTYPE;
  until_ timestamptz;
BEGIN
  IF p_job IS NULL OR p_claim_token IS NULL OR p_slow IS NULL OR p_now IS NULL
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'note_site_read: a job, its claim, slow or not, a time and a lease of 1-3600 s'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO j FROM public.jobs x
    WHERE x.id = p_job AND x.claim_token = p_claim_token AND x.status = 'claimed';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'note_site_read: no job held with this claim' USING ERRCODE = 'no_data_found';
  END IF;
  IF j.kind NOT IN ('dispatch', 'reconcile', 'verify') THEN
    RAISE EXCEPTION 'note_site_read: a % job reads no site', j.kind USING ERRCODE = 'check_violation';
  END IF;
  IF p_slow THEN
    INSERT INTO public.org_site_slowness AS s (org_id, slow_until, strikes, updated_at)
      VALUES (j.org_id, p_now + make_interval(secs => p_lease_seconds), 1, p_now)
      ON CONFLICT (org_id) DO UPDATE
        -- Strikes older than an hour of quiet are forgotten (a worker restarted since, say).
        SET slow_until = greatest(s.slow_until, p_now + make_interval(secs =>
              least(3600, p_lease_seconds * power(2, CASE WHEN s.slow_until < p_now - interval '1 hour'
                THEN 0 ELSE s.strikes END)::numeric)::double precision)),
            strikes = least(CASE WHEN s.slow_until < p_now - interval '1 hour' THEN 0 ELSE s.strikes END + 1, 12),
            updated_at = p_now
      RETURNING s.slow_until INTO until_;
    RETURN until_;
  END IF;
  UPDATE public.org_site_slowness s
    SET strikes = 0, slow_until = least(s.slow_until, p_now), updated_at = p_now
    WHERE s.org_id = j.org_id;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION note_site_read(uuid, uuid, boolean, timestamptz, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION note_site_read(uuid, uuid, boolean, timestamptz, integer) TO levyrail_worker;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION claim_jobs(p_limit integer, p_now timestamptz, p_lease_seconds integer, p_kinds text[])
RETURNS TABLE (job_id uuid, org_id uuid, kind text, action_id uuid, claims integer, claim_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.jobs%ROWTYPE;
  lease timestamptz := p_now + make_interval(secs => p_lease_seconds);
  token uuid;
  new_id uuid;
  exec text;
BEGIN
  PERFORM set_config('levyrail.job_change', 'on', true);
  IF 'dispatch' = ANY(p_kinds) THEN
    -- SKIP LOCKED: a job row another transaction holds (a worker inside its attempt) is left for
    -- the next call; claim_jobs never waits for a row lock (review of #496, F1).
    UPDATE public.jobs x SET status = 'queued', lease_until = NULL, claim_token = NULL
      WHERE x.id IN (
        SELECT y.id FROM public.jobs y
        WHERE y.kind = 'dispatch' AND y.status = 'claimed' AND y.lease_until <= p_now
          AND NOT EXISTS (SELECT 1 FROM public.publish_attempts pa WHERE pa.action_id = y.action_id)
          AND public.kill_switch_covering(y.org_id,
                (SELECT act.api_key_id FROM public.actions act WHERE act.id = y.action_id)) IS NOT NULL
        FOR UPDATE OF y SKIP LOCKED);
  END IF;
  FOR j IN
    SELECT * FROM public.jobs x
    WHERE x.kind = ANY(p_kinds)
      AND ((x.status = 'queued' AND x.run_after <= p_now)
        OR (x.status = 'claimed' AND x.lease_until <= p_now))
      AND NOT (x.kind = 'dispatch'
        AND NOT (x.status = 'claimed'
          AND EXISTS (SELECT 1 FROM public.publish_attempts pa WHERE pa.action_id = x.action_id))
        AND public.kill_switch_covering(x.org_id,
              (SELECT act.api_key_id FROM public.actions act WHERE act.id = x.action_id)) IS NOT NULL)
    -- 0195 (F16-48, L1-1): a site-reading job of an org whose own site was slow is handed out
    -- after every other due job, unless it has waited two leases already (no starvation: the
    -- worker reads at most one such job per lease, oldest first).
    ORDER BY (x.kind IN ('dispatch', 'reconcile', 'verify')
              AND x.run_after > p_now - 2 * make_interval(secs => p_lease_seconds)
              AND EXISTS (SELECT 1 FROM public.org_site_slowness s
                            WHERE s.org_id = x.org_id AND s.slow_until > p_now)),
             x.run_after, x.id
    LIMIT p_limit
    FOR UPDATE OF x SKIP LOCKED
  LOOP
    token := gen_random_uuid();
    IF j.status = 'claimed' AND j.kind = 'dispatch'
       AND EXISTS (SELECT 1 FROM public.publish_attempts a WHERE a.action_id = j.action_id) THEN
      UPDATE public.jobs SET status = 'cancelled', lease_until = NULL, claim_token = NULL WHERE id = j.id;
      SELECT a.execution_status INTO exec FROM public.actions a WHERE a.id = j.action_id;
      IF exec = 'DISPATCHING' THEN
        INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, actor_id, source, reason, occurred_at)
          VALUES (gen_random_uuid(), j.org_id, j.action_id, 'execution', 'DISPATCHING', 'UNKNOWN', 'system', NULL,
                  'claim_jobs', 'lease_expired', p_now);
      END IF;
      new_id := gen_random_uuid();
      INSERT INTO public.jobs (id, org_id, kind, action_id, status, run_after, lease_until, claim_token, claims)
        VALUES (new_id, j.org_id, 'reconcile', j.action_id, 'queued', p_now, NULL, NULL, 0);
      -- The reconcile job is handed out only to a worker that runs reconciles; otherwise it
      -- stays queued for one that does.
      IF NOT ('reconcile' = ANY(p_kinds)) THEN
        CONTINUE;
      END IF;
      UPDATE public.jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = 1 WHERE id = new_id;
      job_id := new_id; org_id := j.org_id; kind := 'reconcile'; action_id := j.action_id;
      claims := 1; claim_token := token;
    ELSE
      UPDATE public.jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1 WHERE id = j.id;
      job_id := j.id; org_id := j.org_id; kind := j.kind; action_id := j.action_id;
      claims := j.claims + 1; claim_token := token;
    END IF;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('levyrail.job_change', 'off', true);
END
$$;
