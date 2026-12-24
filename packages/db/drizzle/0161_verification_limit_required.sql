-- #2032 (ADR-032 §3.8, C4's SF1 on #2056): the daily verification limit is no longer optional.
-- 0158 added create_verification(<0153's 17 arguments>, p_max_per_day) and kept 0153's
-- 17-argument signature granted to levyrail_app, so a create that left the limit out was not
-- counted. The route always passes it (#2090), and packages/db now requires it; this closes the
-- old signature to the API role, so a missing limit is a refusal (permission denied), never a free
-- pass. The function stays: 0158's overload calls it (as the owner), and nothing else does.
REVOKE EXECUTE ON FUNCTION create_verification(uuid, uuid, uuid, uuid, uuid, text, text, uuid, text,
  timestamptz, text, text, jsonb, text, text, text, jsonb) FROM levyrail_app;
