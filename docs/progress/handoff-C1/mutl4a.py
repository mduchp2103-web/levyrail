import subprocess,sys
R=lambda a,b: (lambda s: s.replace(a,b,1))
M=[
 ("packages/db/src/actions/dispatch.ts","dispatch check off",R('if ((await contentErasedAt(tx, a.orgId)) !== null) return stop("INVALIDATED", "content_erased");','')),
 ("packages/db/src/actions/dispatch.ts","other reason",R('return stop("INVALIDATED", "content_erased");','return stop("INVALIDATED", "erased content");')),
 ("apps/worker/src/run.ts","worker reads the draft",R("  if (t.erased) {","  if (false as boolean) {")),
 ("apps/worker/src/run.ts","reconcile reads",R("if (t.snapshot !== null && !t.erased) {","if (t.snapshot !== null) {")),
 ("packages/db/src/jobs/outcome.ts","reconcile concludes",R("if ((await contentErasedAt(tx, job.orgId)) !== null) {","if ((false as boolean)) {")),
 ("apps/worker/src/verify/run.ts","verify runs",R('if (kind?.erased === true) {','if ((false as boolean)) {')),
 ("packages/db/src/verify/record.ts","verify job left open",R("      await finish(tx, job);\n      return true;","      return true;")),
 ("packages/db/drizzle/0069_erasure_system_reason.sql","guard replaces the system reason",R("\n       AND (row_json -> col) IS DISTINCT FROM to_jsonb('content_erased'::text) THEN"," THEN")),
 ("packages/db/src/actions/erasure.ts","never erased",R("return at === undefined ? null : new Date(at);","return null;")),
]
for f,name,fn in M:
    F='l1/'+f; orig=open(F).read(); m=fn(orig)
    if m==orig: print("NOCHANGE",name); continue
    open(F,'w').write(m)
    try:
        r=subprocess.run("cd l1/apps/worker && DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npx vitest run test/erased-readers.pg.test.ts --testTimeout 15000 2>&1 | grep -E 'Tests '",shell=True,capture_output=True,text=True)
        print(name,'=>',r.stdout.strip().replace('\n',' ')[-40:]); sys.stdout.flush()
    finally:
        open(F,'w').write(orig)
