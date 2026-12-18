-- ADR-020 §2.1, §6 item 2: the stop of 0145, repeated with item 2 (0145's header says "in the
-- migration that brings propose_undo"; propose_undo itself is TypeScript, packages/db/src/actions,
-- so this migration of item 2 carries the stop, and it runs before any route can store a person's
-- key). A person's key (`user:<user id>:…`) is stored only by the undo route, which does not exist
-- yet; an agent's `user:` key is refused by the API since #1647. So no `idempotency_keys` row may
-- start with `user:` here: if one does, it was stored around the API check, and it must be decided
-- before a person's key can share the namespace. (`actions` needs no count: its CHECK
-- actions_idempotency_key_namespace of 0145 already keeps an agent's row out of `user:`.)
DO $$
DECLARE
  n_keys bigint;
BEGIN
  -- No key may be claimed while the stop counts; the lock is held until the migration commits.
  LOCK TABLE public.idempotency_keys IN SHARE MODE;
  SELECT count(*) INTO n_keys FROM public.idempotency_keys k WHERE starts_with(k.key, 'user:');
  IF n_keys > 0 THEN
    RAISE EXCEPTION '0147: % idempotency_keys rows have a key that starts with user:, the namespace of a person''s undo key; decide them first (ADR-020 §2.1)',
      n_keys USING ERRCODE = 'check_violation';
  END IF;
END
$$;
