-- ADR-035 §6.1: the days of `GET /public/anchors` and `GET /public/anchors/{period}[.root|.tst]`.
-- The days strictly before p_before (every day when it is null), newest first, at most p_limit
-- (1 to 100, as the contract's list). A day is listed once a chain has a record of it, as
-- anchor_records (0183) gives it; a day with none is skipped and takes no place in the limit.
-- The answer holds only what a chain or a receipt already shows: no batch id, leaf, salt, path or
-- tenant data. SECURITY DEFINER because the anchor tables have no app grant (ADR-023 §6);
-- levyrail_worker inherits it through levyrail_app (0107), which is harmless: its output is public.
-- For the routes: one day is (period + 1 day, 1), served only when the row's period equals the
-- one asked (else 404, so a gap never serves the day before). `token` is for the `.tst` file; the
-- list route does not select it (up to 16 KiB a day).
CREATE FUNCTION public_anchor_periods(p_before date, p_limit integer)
RETURNS TABLE (period text, tree_size integer, root bytea, chains jsonb, stamp jsonb, token bytea)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'public_anchor_periods: limit is 1 to 100' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT r.period, r.tree_size, r.root, r.chains, r.stamp, r.token
      FROM public.anchor_records(ARRAY(
             SELECT b.id FROM public.receipt_anchor_batches b
              WHERE (p_before IS NULL OR b.period < p_before)
                AND EXISTS (SELECT 1 FROM public.receipt_anchor_events e
                             WHERE e.batch_id = b.id AND e.chain IS NOT NULL)
              ORDER BY b.period DESC
              LIMIT p_limit)) r
     ORDER BY r.period DESC;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public_anchor_periods(date, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public_anchor_periods(date, integer) TO levyrail_app;
