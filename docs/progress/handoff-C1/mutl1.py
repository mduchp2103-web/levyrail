import subprocess,sys
F='l1/packages/db/drizzle/0064_erasure_marker.sql'
orig=open(F).read()
def nth(s,old,new,n):
    parts=s.split(old); assert len(parts)>n, (old,len(parts))
    return old.join(parts[:n])+new+old.join(parts[n:])
M=[
 ("pass: no hold share", lambda s: nth(s,"h WHERE h.org_id = p_org FOR SHARE;","h WHERE h.org_id = p_org;",2)),
 ("pass: no gate", lambda s: nth(s,"WHERE g.org_id = p_org FOR UPDATE;","WHERE g.org_id = p_org;",1)),
 ("pass: gate kept", lambda s: s.replace("      RAISE EXCEPTION 'release the gate' USING ERRCODE = 'LRW00';","      NULL;")),
 ("marked: no hold", lambda s: nth(s,"h WHERE h.org_id = p_org FOR SHARE;","h WHERE h.org_id = p_org;",1)),
 ("no mark", lambda s: s.replace("PERFORM pg_catalog.pg_try_advisory_xact_lock_shared(1163018579,","PERFORM pg_catalog.pg_try_advisory_xact_lock_shared(7,")),
 ("lock: no hold", lambda s: s.replace("WHERE h.org_id = p_org FOR UPDATE;","WHERE h.org_id = p_org;")),
 ("lock: no gate", lambda s: nth(s,"WHERE g.org_id = p_org FOR UPDATE;","WHERE g.org_id = p_org;",2)),
 ("lock: no passed check", lambda s: s.replace("  IF public.erasure_passed(p_org) THEN\n    -- Its shared","  IF false THEN\n    -- Its shared")),
 ("no hold flag update", lambda s: s.replace("UPDATE public.erasure_holds h SET erased = true WHERE h.org_id = NEW.org_id AND NOT h.erased;\n  IF NOT FOUND THEN","PERFORM 1;\n  IF false THEN")),
 ("pass reads marker not flag", lambda s: s.replace("  IF NOT gone THEN\n    RETURN NULL;\n  END IF;\n","").replace("  IF at IS NULL THEN\n    RAISE EXCEPTION 'erasure: the hold row of % is marked and its marker row is missing', p_org\n      USING ERRCODE = 'internal_error';\n  END IF;\n","")),
 ("hold guard any update", lambda s: s.replace("OLD.erased IS FALSE AND NEW.erased IS TRUE\n     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id) THEN","true THEN")),
 ("hold guard no marker check", lambda s: s.replace("\n     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id) THEN"," THEN")),
 ("lock: no RC", lambda s: s.replace("    RAISE EXCEPTION 'erasure: the lock is taken under READ COMMITTED only'\n      USING ERRCODE = 'invalid_parameter_value';","    NULL;")),
 ("policy true", lambda s: s.replace("USING (app_org_visible(org_id));","USING (true);")),
 ("no org trigger", lambda s: s.replace("CREATE TRIGGER organizations_erasure_lock_rows AFTER INSERT ON \"organizations\"\n  FOR EACH ROW EXECUTE FUNCTION create_erasure_lock_rows();","SELECT 1;")),
 ("mark not per org", lambda s: s.replace("|| ':' || p_org::text","")),
 ("no append-only marker", lambda s: s.replace("CREATE TRIGGER org_content_erasures_append_only BEFORE UPDATE OR DELETE ON \"org_content_erasures\"\n  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();","SELECT 1;")),
 ("grant select requests", lambda s: s.replace('GRANT SELECT ON "org_content_erasures" TO levyrail_app;','GRANT SELECT ON "org_content_erasures", "erasure_requests" TO levyrail_app;')),
 ("pass marker other org", lambda s: s.replace("SELECT e.erased_at INTO at FROM public.org_content_erasures e WHERE e.org_id = p_org;","SELECT e.erased_at INTO at FROM public.org_content_erasures e LIMIT 1;")),
]
for name,f in M:
    m=f(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    r=subprocess.run("cd l1/packages/db && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erasure-gate.pg.test.ts --testTimeout 12000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
    print(name,'=>',r.stdout.strip()); sys.stdout.flush()
    open(F,'w').write(orig)
