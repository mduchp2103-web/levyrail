import subprocess
F="src/receipt-json.ts"
M=[
('''              sql`${verificationResults.recordedAt} = (select max(v.recorded_at) from verification_results v where v.org_id = ${a.orgId}::uuid and v.action_id = ${a.id}::uuid)`,''','''              sql`true`,''','rows of every run'),
('''  const results =
    erasedAt !== null
      ? rows.map((r) => ({''','''  const results =
    (erasedAt !== null && false)
      ? rows.map((r) => ({''','evidence built from the stored value'),
]
bad=0
for a,b,name in M:
    s=open(F).read()
    if a not in s: print("NOT FOUND",name); bad+=1; continue
    open(F,'w').write(s.replace(a,b,1))
    r=subprocess.run("npx vitest run test/receipt-erased.test.ts 2>&1 | grep -cE '×|FAIL'",shell=True,capture_output=True,text=True)
    red=int(r.stdout.strip() or 0)>0
    open(F,'w').write(s)
    print(("RED  " if red else "GREEN"),name); bad+=(not red)
print("survivors:",bad)
