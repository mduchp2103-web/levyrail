-- C-6 (should-fix; R7-9 for this queue). claim_verification_job took due read jobs across orgs in
-- due order, so one org's earlier backlog filled every claim and another org's job waited behind it.
-- It now takes them round robin across orgs, the org served least recently first, in due order
-- inside one org. The body of 0198 otherwise,
-- with the lines marked 0203; grants stay (REPLACE, same signature).
CREATE OR REPLACE FUNCTION claim_verification_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer,
               verification_id uuid, org_id uuid, type text, provider text, account_id uuid,
               object_id text, since timestamptz, tier text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_jobs%ROWTYPE;
  v public.verifications%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_verification_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    -- 0203 (C-6): round robin across orgs, each org's first due job, then each one's second; among
    -- the orgs, the one served least recently first; in due order inside one org. The candidates are chosen first (no row lock beside a window), then
    -- locked with the same conditions again, so a row another claim changed meanwhile is skipped.
    SELECT x.* FROM (
        SELECT y.id, pg_catalog.row_number() OVER (PARTITION BY y.org_id ORDER BY y.run_after, y.id) AS rn,
               y.run_after,
               -- when the org was last served: its latest claim's lease (none: never served)
               (SELECT max(z.lease_until) FROM public.verification_jobs z WHERE z.org_id = y.org_id) AS served
          FROM public.verification_jobs y
         WHERE ((y.status = 'queued' AND y.run_after <= now_)
            OR (y.status = 'claimed' AND y.lease_until <= now_))
           -- checks of public pages have a lane of their own (ADR-038 §2.7)
           AND y.org_id <> '00000000-0000-4000-8000-000000000038'
         ORDER BY 2, 4 ASC NULLS FIRST, y.run_after, y.id
         LIMIT p_limit * 4
      ) c
      JOIN public.verification_jobs x ON x.id = c.id
     WHERE ((x.status = 'queued' AND x.run_after <= now_)
        OR (x.status = 'claimed' AND x.lease_until <= now_))
       AND x.org_id <> '00000000-0000-4000-8000-000000000038'
     ORDER BY c.rn, c.served ASC NULLS FIRST, c.run_after, c.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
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
END
$$;
