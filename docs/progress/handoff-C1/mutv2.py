import subprocess,os
env=dict(os.environ,DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/postgres")
p='drizzle/0063_vat_info.sql'; orig=open(p).read()
M=[
("as_of ignores org","\n     AND public.app_org_visible(e.org_id);",";"),
]
for name,a,b in M:
    if a not in orig: print("NOT FOUND",name); continue
    open(p,'w').write(orig.replace(a,b))
    r=subprocess.run("npx vitest run test/vat-info.pg.test.ts 2>&1 | grep -E '^ +Tests'",shell=True,env=env,capture_output=True,text=True)
    print(("RED  " if "failed" in r.stdout else "GREEN")+" "+name+" :: "+r.stdout.strip())
open(p,'w').write(orig)
