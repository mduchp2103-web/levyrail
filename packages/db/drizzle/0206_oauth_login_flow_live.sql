-- F14-4 (low). The sign-in callback called the provider before it knew a flow existed: an
-- invented state spent a provider call with our client secret. The auth role can now ask, read
-- only, whether a login flow of that provider is live. The consume in oauth_complete_login still
-- decides (ADR-011 §2.2, sentence added by the route's owner); a flow can end between the two.
-- Unknown, used, expired, another provider's and a connect flow all answer false, so the answer
-- tells a caller nothing the consume would not.
CREATE FUNCTION oauth_login_flow_live(p_state_hash text, p_provider text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$' AND p_provider IN ('google', 'github')) IS NOT TRUE THEN
    RAISE EXCEPTION 'oauth_login_flow_live: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.oauth_flows f
                  WHERE f.state_hash = p_state_hash AND f.purpose = 'login'
                    AND f.provider = p_provider AND f.consumed_at IS NULL
                    AND f.expires_at > pg_catalog.clock_timestamp());
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_login_flow_live(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION oauth_login_flow_live(text, text) TO levyrail_auth;
