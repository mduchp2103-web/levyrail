-- R5-7 (LEV-012 spec §6.1, ADR-007 §2.2): 0051's check with INVALIDATED, the one ending it left out. An
-- approval that becomes INVALIDATED before a token releases its hold in the same transaction. Both paths
-- that do it release the hold already (stopBeforeDispatch); this refuses one that would forget. Grants and
-- the trigger stay (REPLACE).
CREATE OR REPLACE FUNCTION check_action_hold_released() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s text;
BEGIN
  SELECT a.authorization_status INTO s FROM public.actions a WHERE a.id = NEW.id;
  IF s IN ('DENIED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'INVALIDATED') AND EXISTS (
       SELECT 1 FROM public.model_operations o
         JOIN public.cost_reservations cr ON cr.operation_id = o.id
         WHERE o.action_id = NEW.id AND cr.status = 'RESERVED') THEN
    RAISE EXCEPTION 'action %: it is % and its hold is still RESERVED (release it in the same transaction)',
      NEW.id, s USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
