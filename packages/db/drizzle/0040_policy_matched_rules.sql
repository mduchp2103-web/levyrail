-- LEV-014, issue #526 (ADR-008 §2.2, amended 1/12): the ids of the rules that matched at propose,
-- on the action row. A REQUIRE_APPROVAL action writes no policy event (it stays PENDING), so the
-- receipt could not say which rule decided. Set in the insert, immutable (guard_actions lists
-- the columns that may change, and this is not among them); no function or trigger reads it.
-- Every existing row gets the empty array (the ids of an old REQUIRE_APPROVAL were never stored).
-- Same shape check as planned_checks (0034): at most 100 ids (a document has at most 100 rules),
-- each a rule id of api/receipt.ts, no NULL element, no comma inside an id; a rule is named once
-- (a CHECK cannot count distinct elements, so the insert trigger below does, as in 0034); and no
-- rule is named when no policy decided (version null), as the receipt contract has it.
ALTER TABLE "actions" ADD COLUMN "policy_matched_rules" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_policy_matched_rules_valid" CHECK (cardinality("actions"."policy_matched_rules") <= 100
        AND array_position("actions"."policy_matched_rules", NULL) IS NULL
        AND strpos(array_to_string("actions"."policy_matched_rules", '|'), ',') = 0
        AND (cardinality("actions"."policy_matched_rules") = 0
          OR array_to_string("actions"."policy_matched_rules", ',') ~ '^[a-z0-9][a-z0-9_-]{0,63}(,[a-z0-9][a-z0-9_-]{0,63})*$'));--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_policy_matched_rules_needs_version" CHECK ("actions"."policy_version" IS NOT NULL OR cardinality("actions"."policy_matched_rules") = 0);--> statement-breakpoint
CREATE FUNCTION check_action_matched_rules() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF cardinality(NEW.policy_matched_rules) <> (SELECT count(DISTINCT r) FROM unnest(NEW.policy_matched_rules) r) THEN
    RAISE EXCEPTION 'actions: policy_matched_rules names a rule twice' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_matched_rules BEFORE INSERT ON "actions"
  FOR EACH ROW EXECUTE FUNCTION check_action_matched_rules();
