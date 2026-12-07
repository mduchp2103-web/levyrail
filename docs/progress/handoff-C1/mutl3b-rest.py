import subprocess,sys
F='l1/packages/db/drizzle/0068_erasure_account.sql'
orig=open(F).read()
R=lambda a,b,n=1: (lambda s: s.replace(a,b,n))
M=[
 ("hook guard: no marker", R("IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)\n       AND NEW.url =","IF true\n       AND NEW.url =")),
 ("no erasure lock", R("    PERFORM public.erasure_lock(o);\n","    NULL;\n")),
 ("only account org locked", R("IF EXISTS (SELECT 1 FROM unnest(orgs) AS x WHERE NOT public.org_locked(x)) THEN","IF NOT public.org_locked(orgs[1]) AND NOT public.org_locked(orgs[2]) THEN")),
 ("ended hold still refuses", R("AND h.held_from <= clock_timestamp()\n                AND (h.held_until IS NULL OR h.held_until > clock_timestamp())) THEN",") THEN")),
 ("action under way ignored", R("a.execution_status IN ('QUEUED', 'DISPATCHING', 'UNKNOWN')) THEN","a.execution_status IN ('QUEUED')) THEN")),
 ("content of the child stays", R("FROM unnest(p_orgs) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY","FROM unnest(p_orgs[1:1]) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY")),
 ("connector guard: no marker", R("IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)\n       AND NEW.label = 'erased'","IF true\n       AND NEW.label = 'erased'")),
 ("hook guard: any url", R("AND NEW.url = 'https://erased.invalid/' || OLD.id::text AND NOT NEW.active","AND NOT NEW.active")),
]
for name,f in M:
    m=f(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    try:
        r=subprocess.run("cd l1/packages/db && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erase-account.pg.test.ts --testTimeout 15000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
        print(name,'=>',r.stdout.strip().replace('\n',' ')[-40:]); sys.stdout.flush()
    finally:
        open(F,'w').write(orig)
