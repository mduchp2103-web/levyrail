-- LEV-005a (#207): the tax-era scopes are retired. No route accepts them (the tax routes are
-- archived, #196); from here no NEW key may carry one. Rows written before are not touched and
-- stay valid under api_keys_scopes_known, which still lists the five: such a key can still be
-- read and revoked (an UPDATE re-checks a row against every check constraint, so taking the five
-- out of the constraint would refuse the revocation of an old key). Scopes cannot change after
-- the insert (guard_api_keys), so an insert trigger is the whole gate.
CREATE FUNCTION check_api_key_scopes_current() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.scopes && ARRAY['quotes:write', 'quotes:bind', 'events:write', 'connectors:write',
                         'settings:write']::text[] THEN
    RAISE EXCEPTION 'api_keys: a new key cannot carry a retired scope'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'api_keys_scopes_current';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_keys_scopes_current BEFORE INSERT ON "api_keys"
  FOR EACH ROW EXECUTE FUNCTION check_api_key_scopes_current();
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_api_key_scopes_current() FROM PUBLIC;
