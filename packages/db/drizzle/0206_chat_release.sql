-- Hand-written. F13-16 (f2 spec §2 step 5): a chat account can release its own links. No table changes.
-- release_chat_identity: called by the provider's webhook with no org, for the account the provider
-- names as the sender. It revokes every `pending` or `live` identity of that account, in whatever
-- org, for good, as revoke_chat_identity (0074) does for the person in the dashboard; an open prompt
-- of such an identity then decides nothing (0077, 0088). It returns nothing, so the caller cannot tell
-- whether a link existed. The row locks make it wait for a confirmation under way and release that too.
CREATE FUNCTION release_chat_identity(p_provider text, p_external_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- In one order, so that two releases of one account never wait for each other.
  PERFORM 1 FROM public.chat_identities i
    WHERE i.provider = p_provider AND i.external_id = p_external_id AND i.state IN ('pending', 'live')
    ORDER BY i.id FOR UPDATE;
  UPDATE public.chat_identities i SET state = 'revoked', revoked_at = clock_timestamp()
    WHERE i.provider = p_provider AND i.external_id = p_external_id AND i.state IN ('pending', 'live');
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION release_chat_identity(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION release_chat_identity(text, text) TO levyrail_app;
