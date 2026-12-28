-- F16-5 (ADR-034 §4.2, §4.3): a list whose build was given up is not served as current.
CREATE INDEX "evidence_pack_sign_jobs_ended_idx" ON "evidence_pack_sign_jobs" USING btree (coalesce("action_id", "verification_id"),"audience","created_at") WHERE "evidence_pack_sign_jobs"."status" IN ('done', 'cancelled');--> statement-breakpoint
-- 0177's body and one case more: also while the receipt's latest job was given up (its lease lapsed ten
-- times, claim_evidence_pack_sign_job). The change that asked for that list is in no list yet, so the
-- stored one is not the current one (§4.3). The pack is then served unsigned, and that download asks for a
-- new job, the latest from there on.
-- A job is given up while it is claimed, and a queued one waits for the claimed one, so the latest by
-- created_at is the last one handed out.
-- Each part reads one index of the receipt: the two of 0176 for a job that waits or runs, and the first row
-- of the new one for the ended ones. The new one holds ended jobs only: a day's anchor (0184) queues its jobs
-- at the cost it had. Building it blocks the writers of this table until the migration ends (0.5 s for
-- 600,000 jobs, measured).
CREATE OR REPLACE FUNCTION evidence_pack_pending(p_kind text, p_receipt uuid, p_audience text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.evidence_pack_sign_jobs j
                  WHERE j.org_id = public.app_current_org_id() AND j.audience = p_audience
                    AND coalesce(j.action_id, j.verification_id) = p_receipt
                    AND p_kind = CASE WHEN j.action_id IS NULL THEN 'verification' ELSE 'action' END
                    AND (j.status = 'queued' OR j.status = 'claimed'))
      OR coalesce((SELECT j.status = 'cancelled' AND j.lapses >= 10
                     FROM public.evidence_pack_sign_jobs j
                    WHERE j.org_id = public.app_current_org_id() AND j.audience = p_audience
                      AND coalesce(j.action_id, j.verification_id) = p_receipt
                      AND p_kind = CASE WHEN j.action_id IS NULL THEN 'verification' ELSE 'action' END
                      AND j.status IN ('done', 'cancelled')
                    ORDER BY j.created_at DESC LIMIT 1), false)
$$;
