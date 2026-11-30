-- LEV-006 (#191, asked by C2 for GET /v1/session): the e-mail address of the person signed in.
-- A separate function, not a new column of resolve_session(): that function runs on every
-- request and its row is pinned by a test; the address is personal data and only the session
-- route needs it.
--
-- session_email: same credential as resolve_session (the id AND the hash of the secret), and
-- the address comes back only while the session is active on the database clock (not revoked,
-- not expired, person not deleted). Anything else (wrong hash, unknown id, ended session, null
-- argument) returns NULL, so an ended session or a guessed id reveals no address.
CREATE FUNCTION session_email(p_id uuid, p_secret_hash text) RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p.email
  FROM public.sessions s
  JOIN public.people p ON p.id = s.person_id
  WHERE s.id = p_id AND s.secret_hash = p_secret_hash
    AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
    AND p.deleted_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION session_email(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION session_email(uuid, text) TO levyrail_app;
