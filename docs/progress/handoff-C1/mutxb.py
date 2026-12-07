import subprocess,os
os.chdir('/tmp/claude-0/s/017390908600/scratchpad/xb/packages/db')
F="drizzle/0071_x402_report_block.sql"
M=[
("    IF NEW.outcome = 'succeeded'\n       AND EXISTS","    IF false\n       AND EXISTS","never refused"),
("    IF NEW.outcome = 'succeeded'\n       AND EXISTS","    IF true\n       AND EXISTS","failed and unknown refused too"),
("       AND EXISTS (SELECT 1 FROM public.wallet_spend x WHERE x.action_id = NEW.action_id) THEN","       THEN","every type refused"),
("RAISE EXCEPTION 'report_invalid: a succeeded","RAISE EXCEPTION 'x402_report: a succeeded","not a report_invalid"),
]
bad=0
for a,b,name in M:
    s=open(F).read()
    if a not in s: print("NOT FOUND",name); bad+=1; continue
    open(F,'w').write(s.replace(a,b,1))
    r=subprocess.run("npx vitest run test/x402-report.pg.test.ts test/x402-receipt.pg.test.ts 2>&1 | grep -cE '×|FAIL'",shell=True,capture_output=True,text=True,env={**os.environ,"DATABASE_URL":"postgres://postgres:postgres@127.0.0.1:5432/postgres"})
    red=int(r.stdout.strip() or 0)>0
    open(F,'w').write(s)
    print(("RED  " if red else "GREEN"),name,flush=True); bad+=(not red)
print("survivors:",bad)
