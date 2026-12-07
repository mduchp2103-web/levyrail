import subprocess,sys
F='l1/packages/db/drizzle/0067_erasure_redact.sql'
orig=open(F).read()
R=lambda a,b: (lambda s: s.replace(a,b))
M=[
 ("guard: null becomes tombstone", R("AND (jsonb_typeof(p_old -> c.col) = 'null'\n            OR","AND (false\n            OR")),
]
for name,f in M:
    m=f(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    try:
        r=subprocess.run("cd l1/packages/db && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erasure-redact.pg.test.ts --testTimeout 12000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
        print(name,'=>',r.stdout.strip().replace('\n',' ')); sys.stdout.flush()
    finally:
        open(F,'w').write(orig)
