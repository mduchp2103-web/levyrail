-- Undo an action, database part 1a (ADR-020 §2.1, §6 item 1). An undo is an ordinary actions
-- row that names the action it reverses:
-- * undoes_action_id and proposed_by_user_id: parent references of exactly the row's org, set at
--   insert and never changed (guard_actions of 0024 compares every column but the status ones);
-- * a person's idempotency key lives in `user:<proposed_by_user_id>:`, an agent's never starts
--   with `user:` (actions_idempotency_key_namespace);
-- * a person proposes only an undo: a forward action has no proposer (actions_proposer_only_on_undo).
-- The checks against the original and the live-undo index follow in 0145.
-- Order: the API's refusal of an agent's `user:` key (ADR-020 §2.1, #1647) is on main before this
-- migration, so an agent never reaches the CHECK below as a raw 23514; `idempotency_keys` holds a
-- person's `user:` key legitimately and has no proposer column, so its namespace is that refusal's,
-- and the stop below is repeated in the migration that brings propose_undo.
-- First, stop if a stored key already starts with `user:` (none is expected: no SDK makes one),
-- so no stored agent key can collide with a person's.
DO $$
DECLARE
  n_actions bigint;
  n_keys bigint;
BEGIN
  -- No key may be claimed while the stop counts; the lock is held until the migration commits.
  LOCK TABLE public.idempotency_keys IN SHARE MODE;
  SELECT count(*) INTO n_actions FROM public.actions a WHERE starts_with(a.idempotency_key, 'user:');
  SELECT count(*) INTO n_keys FROM public.idempotency_keys k WHERE starts_with(k.key, 'user:');
  IF n_actions > 0 OR n_keys > 0 THEN
    RAISE EXCEPTION '0144: % actions and % idempotency_keys rows have a key that starts with user:, the namespace of a person''s undo key; decide them first (ADR-020 §2.1)',
      n_actions, n_keys USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "undoes_action_id" uuid;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "proposed_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_undoes_action_id_actions_id_fk" FOREIGN KEY ("undoes_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_proposed_by_user_id_users_id_fk" FOREIGN KEY ("proposed_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_idempotency_key_namespace" CHECK (CASE WHEN "actions"."proposed_by_user_id" IS NULL THEN NOT starts_with("actions"."idempotency_key", 'user:')
        ELSE starts_with("actions"."idempotency_key", 'user:' || "actions"."proposed_by_user_id"::text || ':') END);--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_proposer_only_on_undo" CHECK ("actions"."proposed_by_user_id" IS NULL OR "actions"."undoes_action_id" IS NOT NULL);
--> statement-breakpoint
-- Both references name a row of exactly the action's org (strict since 0110). Its name sorts
-- after actions_policy_current (0031), so an org the session cannot see is refused with the
-- row-level-security error first (0037), and before actions_undo_original (0145), so another
-- org's action is refused as a cross-tenant reference and never reaches the checks of 0145.
CREATE TRIGGER actions_same_org_undo BEFORE INSERT ON "actions"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('undoes_action_id:actions', 'proposed_by_user_id:users');
