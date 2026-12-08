import subprocess, os
ROOT='/tmp/claude-0/s/759210590210/scratchpad/lm/packages/db'
F=ROOT+'/drizzle/0073_verification_mismatches.sql'
orig=open(F).read()
M=[
 ("org scope", "WHERE x.id = p_action AND x.org_id = org FOR UPDATE", "WHERE x.id = p_action FOR UPDATE"),
 ("erased org", "IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = org) THEN", "IF false THEN"),
 ("state in function", "  IF a.execution_status IS DISTINCT FROM 'SUCCEEDED' OR a.verification_status IS DISTINCT FROM 'FAILED' THEN\n    RETURN 'not_a_mismatch';", "  IF false THEN\n    RETURN 'not_a_mismatch';"),
 ("claim needs report", "WHEN a.execution_mode = 'delegated' AND src = 'report' THEN 'report'", "WHEN a.execution_mode = 'delegated' THEN 'report'"),
 ("claim needs dispatch", "WHEN a.execution_mode = 'managed' AND src = 'dispatch' THEN 'dispatch'", "WHEN a.execution_mode = 'managed' THEN 'dispatch'"),
 ("event seq", "IF ev.seq IS DISTINCT FROM p_event_seq OR ev.to_status IS DISTINCT FROM 'FAILED' THEN", "IF ev.to_status IS DISTINCT FROM 'FAILED' THEN"),
 ("failed checks compared", "IF cardinality(failed) = 0 OR given IS DISTINCT FROM failed THEN", "IF cardinality(failed) = 0 THEN"),
 ("only fail rows", "AND r.org_id = a.org_id AND r.result = 'fail'\n", "AND r.org_id = a.org_id\n"),
 ("only cited rows", "      AND r.id::text IN (SELECT jsonb_array_elements_text(ev.data->'results'));", ";"),
 ("trigger state", "  IF a.execution_status IS DISTINCT FROM 'SUCCEEDED' OR a.verification_status IS DISTINCT FROM 'FAILED' THEN\n    RAISE", "  IF false THEN\n    RAISE"),
 ("same-org trigger", "FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');", "FOR EACH ROW EXECUTE FUNCTION check_refs_same_org();"),
 ("append-only trigger", 'CREATE TRIGGER verification_mismatches_append_only BEFORE UPDATE OR DELETE ON "verification_mismatches"\n  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();', "SELECT 1;"),
 ("truncate trigger", 'CREATE TRIGGER verification_mismatches_no_truncate BEFORE TRUNCATE ON "verification_mismatches"\n  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();', "SELECT 1;"),
 ("grant insert", "GRANT SELECT ON verification_mismatches TO levyrail_app;", "GRANT SELECT, INSERT, UPDATE, DELETE ON verification_mismatches TO levyrail_app;"),
 ("rls", 'ALTER TABLE "verification_mismatches" ENABLE ROW LEVEL SECURITY;', "SELECT 1;"),
 ("revoke function", "REVOKE ALL ON FUNCTION record_verification_mismatch(uuid, text[], integer) FROM PUBLIC;", "SELECT 1;"),
 ("one row per action", "    ON CONFLICT (action_id) DO NOTHING;", "    ON CONFLICT DO NOTHING;"),
]
env=dict(os.environ, DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/postgres')
try:
    for name, old, new in M:
        assert orig.count(old)==1, name
        open(F,'w').write(orig.replace(old,new))
        r=subprocess.run(['pnpm','exec','vitest','run','test/verification-mismatch.pg.test.ts'],cwd=ROOT,env=env,capture_output=True,text=True)
        out=r.stdout+r.stderr
        failed=[l.strip() for l in out.splitlines() if ' × ' in l or l.strip().startswith('×')]
        print(('RED  ' if r.returncode else 'GREEN') , name, '|', len(failed), 'failed', flush=True)
finally:
    open(F,'w').write(orig)
