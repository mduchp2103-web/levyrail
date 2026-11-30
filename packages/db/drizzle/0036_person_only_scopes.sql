ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_scopes_known";--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_person_scopes_need_user" CHECK (NOT ("api_keys"."scopes" && ARRAY['policies:write', 'kill_switch:write']::text[]) OR "api_keys"."user_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_scopes_known" CHECK (cardinality("api_keys"."scopes") > 0 AND "api_keys"."scopes" <@ ARRAY['quotes:write', 'quotes:bind', 'events:write', 'connectors:write', 'receipts:read', 'settings:write', 'workflows:write', 'actions:write', 'actions:read', 'approvals:decide', 'policies:write', 'kill_switch:write']::text[]);--> statement-breakpoint
-- ADR-008 §2.1 and §2.5: a policy is written, and a switch is set, by a user of that org. The
-- principal check of 0013 also lets a user of the parent agency be the person of a client's key
-- (ADR-001 §2: an agency user approves for its client). That stays true for approvals:decide
-- only: a key holding policies:write or kill_switch:write belongs to a user of exactly the key's
-- org. Insert only: guard_api_keys keeps scopes, user_id and org_id as they were written.
CREATE FUNCTION check_api_key_person_scopes() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.scopes && ARRAY['policies:write', 'kill_switch:write']::text[]
     AND NEW.user_id IS NOT NULL  -- no user at all: the check api_keys_person_scopes_need_user answers
     AND NOT EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = NEW.user_id AND u.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'api_keys: a key with policies:write or kill_switch:write belongs to a user of the key''s own organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_keys_person_scopes_own_org BEFORE INSERT ON "api_keys"
  FOR EACH ROW EXECUTE FUNCTION check_api_key_person_scopes();
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_api_key_person_scopes() FROM PUBLIC;
