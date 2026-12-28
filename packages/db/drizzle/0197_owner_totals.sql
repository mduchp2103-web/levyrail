-- The totals of the whole service for the owner's page (ADR-005 §18), and the group role that may
-- read them. Pattern of 0046: a NOLOGIN group with no table privilege and exactly one function;
-- the login that is its member is made by the migration job.
--
-- owner_totals() takes nothing and returns one JSON object: whole numbers, no name, no id, nothing
-- a tenant wrote. It runs as the tables' owner and writes nothing. Days are UTC, always 90, oldest
-- first; a window of n days is today and the n - 1 days before it. What is counted:
-- * account: an org of kind platform, from its creation until its erasure. What a client org does
--   counts for the account that holds it. Test orgs (organizations.internal, or held by one) are
--   counted in `apart` only, and so is all that was done with a sandbox key.
-- * check: a verification, on the day it was asked; and the last verification of an action, on the
--   day it was recorded. `other` is every answer but VERIFIED and MISMATCH, no answer yet included.
-- * receipt: of an action or a verification, counted once: on the day of its first signature, of its
--   first publication, and of the first anchoring of a batch that holds it. An erasure deletes
--   the signatures of the account's actions and the anchor leaves of its verifications: the first
--   are then not signed receipts, the second neither anchored nor waiting. Publications stay.
-- * jobs_waiting of a day: the verifications that had no answer when the day ended (a job row keeps
--   no time at which it was done). now.jobs_waiting: due and not taken in the queues jobs,
--   verification_jobs, *_sign_jobs and receipt_anchor_jobs (not the outboxes of mail and chat);
--   jobs_stuck: due, or held past their lease, for more than 10 minutes.
-- * error: an execution that became FAILED or UNKNOWN (an action once on each day it did), or a
--   verification whose read could not be made.
-- The sets of accounts are made once and joined: a membership test in a filter is repeated for
-- each account as soon as the set does not fit in work_mem. Nested loops are off for the same
-- reason: the planner knows no sizes of the sets, and every join here is on equal ids.
-- * the org of public checks (ADR-038) is no account; its checks are counted.
DO $$ BEGIN
  CREATE ROLE levyrail_owner_read NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
--> statement-breakpoint
-- A role of that name that was already there is kept only if it is the plain group above.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'levyrail_owner_read'
      AND (r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.member
    WHERE r.rolname = 'levyrail_owner_read'
  ) THEN
    RAISE EXCEPTION 'levyrail_owner_read exists with an attribute or a membership a group role must not have'
      USING ERRCODE = 'invalid_role_specification';
  END IF;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO levyrail_owner_read;
--> statement-breakpoint
CREATE FUNCTION owner_totals() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET timezone = 'UTC'
SET jit = off
SET enable_nestloop = off
AS $$
  WITH t AS (SELECT now() AS now, current_date AS today),
  day AS MATERIALIZED (
    SELECT d::date AS day, least(d + interval '1 day', t.now) AS ends
      FROM t, generate_series(t.today - 89, t.today, interval '1 day') d
  ),
  -- Each org with the account it counts for.
  org AS MATERIALIZED (
    SELECT o.id, coalesce(o.parent_org_id, o.id) AS account,
           o.id <> '00000000-0000-4000-8000-000000000038' AND (o.internal OR coalesce(p.internal, false)) AS test,
           EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = o.id) AS erased
      FROM public.organizations o LEFT JOIN public.organizations p ON p.id = o.parent_org_id
  ),
  account AS MATERIALIZED (
    SELECT o.id, o.created_at, e.erased_at
      FROM public.organizations o LEFT JOIN public.org_content_erasures e ON e.org_id = o.id
     WHERE o.kind = 'platform' AND NOT o.internal AND o.id <> '00000000-0000-4000-8000-000000000038'
  ),
  all_checks AS MATERIALIZED (
    SELECT o.account, o.test AS apart, v.created_at AS at, v.verdict,
           CASE WHEN v.provider = 'web' THEN 'public_page' ELSE v.provider END AS source
      FROM public.verifications v JOIN org o ON o.id = v.org_id
    UNION ALL
    SELECT o.account, o.test OR a.sandbox, l.recorded_at,
           CASE l.to_status WHEN 'FAILED' THEN 'MISMATCH' ELSE l.to_status END,
           CASE split_part(a.type, '.', 1) WHEN 'cms' THEN 'wordpress' ELSE split_part(a.type, '.', 1) END
      FROM (SELECT DISTINCT ON (e.action_id) e.action_id, e.recorded_at, e.to_status
              FROM public.action_events e
             WHERE e.axis = 'verification' ORDER BY e.action_id, e.seq DESC) l
      JOIN public.actions a ON a.id = l.action_id JOIN org o ON o.id = a.org_id
     WHERE l.to_status <> 'NOT_CHECKED'
  ),
  checks AS (SELECT account, at, at::date AS day, verdict, source FROM all_checks WHERE NOT apart),
  -- The first anchoring of each batch, on any chain.
  anchored AS MATERIALIZED (
    SELECT e.batch_id, min(e.recorded_at) AS at
      FROM public.receipt_anchor_events e WHERE e.state = 'anchored' GROUP BY e.batch_id
  ),
  receipts AS MATERIALIZED (
    SELECT o.account, min(s.signed_at) AS signed_at, min(b.at) AS anchored_at, bool_or(o.erased) AS erased
      FROM public.receipt_signatures s JOIN org o ON o.id = s.org_id AND NOT o.test
      LEFT JOIN public.receipt_anchor_leaves l ON l.signature_id = s.id
      LEFT JOIN anchored b ON b.batch_id = l.batch_id
     GROUP BY o.account, s.action_id
    UNION ALL
    SELECT o.account, min(s.signed_at), min(b.at), bool_or(o.erased)
      FROM public.verification_signatures s JOIN org o ON o.id = s.org_id AND NOT o.test
      LEFT JOIN public.verification_anchor_leaves l ON l.verification_signature_id = s.id
      LEFT JOIN anchored b ON b.batch_id = l.batch_id
     GROUP BY o.account, s.verification_id
  ),
  published AS MATERIALIZED (
    SELECT o.account, min(p.occurred_at) AS at
      FROM (SELECT org_id, action_id AS receipt, occurred_at FROM public.receipt_publications WHERE public
            UNION ALL
            SELECT org_id, verification_id, occurred_at FROM public.verification_publications WHERE public) p
      JOIN org o ON o.id = p.org_id AND NOT o.test
     GROUP BY o.account, p.receipt
  ),
  errors AS MATERIALIZED (
    SELECT min(e.recorded_at) AS at
      FROM public.action_events e JOIN public.actions a ON a.id = e.action_id AND NOT a.sandbox
      JOIN org o ON o.id = e.org_id AND NOT o.test
     WHERE e.axis = 'execution' AND e.to_status IN ('FAILED', 'UNKNOWN')
     GROUP BY e.action_id, e.recorded_at::date
    UNION ALL
    SELECT v.decided_at FROM public.verifications v JOIN org o ON o.id = v.org_id AND NOT o.test
     WHERE v.code IN ('read_failed', 'provider_unavailable')
  ),
  -- Only a verification that was not answered on its own day can wait at the end of one.
  slow AS MATERIALIZED (
    SELECT v.created_at, v.decided_at
      FROM public.verifications v JOIN org o ON o.id = v.org_id AND NOT o.test
     WHERE v.decided_at IS NULL OR v.decided_at::date > v.created_at::date
  ),
  activity AS MATERIALIZED (
    SELECT account, day FROM checks
    UNION
    SELECT o.account, a.created_at::date FROM public.actions a JOIN org o ON o.id = a.org_id
     WHERE NOT a.sandbox AND NOT o.test
  ),
  job AS MATERIALIZED (
    SELECT status, run_after, lease_until FROM public.jobs WHERE status IN ('queued', 'claimed')
    UNION ALL
    SELECT status, run_after, lease_until FROM public.verification_jobs WHERE status IN ('queued', 'claimed')
    UNION ALL
    SELECT status, run_after, lease_until FROM public.verification_sign_jobs WHERE status IN ('queued', 'claimed')
    UNION ALL
    SELECT status, run_after, lease_until FROM public.evidence_pack_sign_jobs WHERE status IN ('queued', 'claimed')
    UNION ALL
    SELECT status, run_after, lease_until FROM public.confirmation_sign_jobs WHERE status IN ('queued', 'claimed')
    UNION ALL
    SELECT status, run_after, lease_until FROM public.receipt_anchor_jobs WHERE status IN ('queued', 'claimed')
  ),
  checks_day AS (
    SELECT day, count(*) FILTER (WHERE verdict = 'VERIFIED') AS verified,
           count(*) FILTER (WHERE verdict = 'MISMATCH') AS mismatch,
           count(*) FILTER (WHERE verdict IS NULL OR verdict NOT IN ('VERIFIED', 'MISMATCH')) AS other
      FROM checks GROUP BY day
  ),
  signed_day AS (SELECT signed_at::date AS day, count(*) AS n FROM receipts GROUP BY 1),
  anchored_day AS (SELECT anchored_at::date AS day, count(*) AS n FROM receipts GROUP BY 1),
  published_day AS (SELECT at::date AS day, count(*) AS n FROM published GROUP BY 1),
  errors_day AS (SELECT at::date AS day, count(*) AS n FROM errors GROUP BY 1)
  SELECT jsonb_build_object(
    'generated_at', to_char(t.now, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'days', (
      SELECT jsonb_agg(jsonb_build_object(
          'day', d.day,
          'accounts', (SELECT count(*) FROM account a
                        WHERE a.created_at < d.ends AND (a.erased_at IS NULL OR a.erased_at >= d.ends)),
          'new_accounts', (SELECT count(*) FROM account a WHERE a.created_at::date = d.day),
          'checks_verified', coalesce(c.verified, 0),
          'checks_mismatch', coalesce(c.mismatch, 0),
          'checks_other', coalesce(c.other, 0),
          'receipts_signed', coalesce(s.n, 0),
          'receipts_public', coalesce(p.n, 0),
          'receipts_anchored', coalesce(b.n, 0),
          'jobs_waiting', (SELECT count(*) FROM slow w
                            WHERE w.created_at < d.ends AND (w.decided_at IS NULL OR w.decided_at >= d.ends)),
          'errors', coalesce(e.n, 0)) ORDER BY d.day)
        FROM day d LEFT JOIN checks_day c USING (day) LEFT JOIN signed_day s USING (day)
        LEFT JOIN published_day p USING (day) LEFT JOIN anchored_day b USING (day)
        LEFT JOIN errors_day e USING (day)),
    'now', jsonb_build_object(
      'accounts', (SELECT count(*) FROM account WHERE erased_at IS NULL),
      'new_today', (SELECT count(*) FROM account WHERE created_at::date = t.today),
      'active_7d', (SELECT count(DISTINCT a.id) FROM activity x JOIN account a ON a.id = x.account
                     WHERE a.erased_at IS NULL AND x.day > t.today - 7),
      'active_prev_7d', (SELECT count(DISTINCT a.id) FROM activity x JOIN account a ON a.id = x.account
                          WHERE a.erased_at IS NULL AND x.day > t.today - 14 AND x.day <= t.today - 7),
      'anchor_waiting', (SELECT count(*) FROM receipts WHERE anchored_at IS NULL AND NOT erased),
      'jobs_waiting', (SELECT count(*) FROM job WHERE status = 'queued' AND run_after <= t.now),
      'jobs_stuck', (SELECT count(*) FROM job
                      WHERE CASE status WHEN 'queued' THEN run_after ELSE lease_until END < t.now - interval '10 minutes'),
      'errors_24h', (SELECT count(*) FROM errors WHERE at > t.now - interval '24 hours')),
    'funnel', (
      SELECT jsonb_build_object('accounts', count(*),
          'first_check', count(c.account), 'first_signed_receipt', count(r.account),
          'made_public', count(p.account))
        FROM account a
        LEFT JOIN (SELECT DISTINCT account FROM checks) c ON c.account = a.id
        LEFT JOIN (SELECT DISTINCT account FROM receipts) r ON r.account = a.id
        LEFT JOIN (SELECT DISTINCT account FROM published) p ON p.account = a.id
       WHERE a.erased_at IS NULL),
    'sources', (
      SELECT jsonb_agg(jsonb_build_object('source', f.source, 'checks_7d', f.n7, 'checks_30d', f.n30,
                                          'checks_90d', f.n90) ORDER BY f.i)
        FROM (SELECT k.i, k.source, count(c.day) FILTER (WHERE c.day > t.today - 7) AS n7,
                     count(c.day) FILTER (WHERE c.day > t.today - 30) AS n30, count(c.day) AS n90
                FROM unnest(ARRAY['notion', 'wordpress', 'shopify', 'public_page', 'other']) WITH ORDINALITY k(source, i)
                LEFT JOIN checks c ON c.day > t.today - 90 AND k.source =
                  CASE WHEN c.source IN ('notion', 'wordpress', 'shopify', 'public_page') THEN c.source ELSE 'other' END
               GROUP BY k.i, k.source) f),
    'apart', jsonb_build_object(
      'test_orgs', (SELECT count(*) FROM org WHERE test),
      'sandbox_accounts', (SELECT count(*) FROM account a
                             JOIN (SELECT DISTINCT o.account FROM public.actions s JOIN org o ON o.id = s.org_id
                                    WHERE s.sandbox) u ON u.account = a.id
                             LEFT JOIN (SELECT DISTINCT account FROM activity) x ON x.account = a.id
                            WHERE a.erased_at IS NULL AND x.account IS NULL),
      'checks', (SELECT count(*) FROM all_checks WHERE apart)))
  FROM t;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION owner_totals() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION owner_totals() TO levyrail_owner_read;
