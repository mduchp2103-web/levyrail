import subprocess,sys
F='l1/packages/db/drizzle/0065_erasure_guard.sql'
orig=open(F).read()
M=[
 ("guard never erased", lambda s: s.replace("IF public.erasure_pass(NEW.org_id) IS NULL THEN","IF true THEN")),
 ("guard reads marker without pass", lambda s: s.replace("IF public.erasure_pass(NEW.org_id) IS NULL THEN","IF NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id) THEN")),
 ("refuse stores", lambda s: s.replace("  IF TG_ARGV[0] = 'refuse' THEN\n    RAISE EXCEPTION 'content_erased: the content of this organization was erased; % takes no new row', TG_TABLE_NAME\n      USING ERRCODE = 'LRE01';\n  END IF;","  IF TG_ARGV[0] = 'refuse' THEN RETURN NEW; END IF;")),
 ("tombstone keeps row", lambda s: s.replace("RETURN jsonb_populate_record(NEW, patch);","RETURN NEW;")),
 ("text tombstone for json", lambda s: s.replace("THEN '{\"erased\":true}'::jsonb ELSE","THEN to_jsonb('erased'::text) ELSE")),
 ("null becomes tombstone", lambda s: s.replace("IF jsonb_typeof(row_json -> col) <> 'null' THEN","IF true THEN")),
 ("no events trigger", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"action_events\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'reason','data');","SELECT 1;")),
 ("events: data only", lambda s: s.replace("erasure_guard('tombstone', 'reason','data');\n--> statement-breakpoint\nCREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"action_observations\"","erasure_guard('tombstone', 'data');\n--> statement-breakpoint\nCREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"action_observations\"")),
 ("no reports trigger", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"execution_reports\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'usage_result');","SELECT 1;")),
 ("no users trigger", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"users\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');","SELECT 1;")),
 ("policies tombstone not refuse", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"policies\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');","CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"policies\"\n  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'document');")),
 ("guard first not last", lambda s: s.replace("CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON \"cost_alerts\"","CREATE TRIGGER aa_erasure_guard BEFORE INSERT ON \"cost_alerts\"")),
 ("switch: pass the gate", lambda s: s.replace("     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id) THEN\n    NEW.reason","     AND public.erasure_pass(NEW.org_id) IS NOT NULL THEN\n    NEW.reason")),
 ("switch: operator too", lambda s: s.replace("AND NEW.actor_kind = 'user' AND NEW.reason IS NOT NULL","AND NEW.reason IS NOT NULL")),
 ("switch: never", lambda s: s.replace("    NEW.reason := 'erased';","    NULL;")),
 ("switch: any org", lambda s: s.replace("     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id) THEN\n    NEW.reason","     AND EXISTS (SELECT 1 FROM public.org_content_erasures e) THEN\n    NEW.reason")),
 ("grant guard", lambda s: s.replace("REVOKE ALL ON FUNCTION erasure_guard(), erasure_guard_switch_reason() FROM PUBLIC;","SELECT 1;")),
]
for name,f in M:
    m=f(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    try:
        r=subprocess.run("cd l1/packages/db && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erasure-guard.pg.test.ts --testTimeout 12000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
        print(name,'=>',r.stdout.strip().replace('\n',' ')); sys.stdout.flush()
    finally:
        open(F,'w').write(orig)
