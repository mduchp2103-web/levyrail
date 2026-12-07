import subprocess
F="src/receipt-json.ts"
M=[
('const erasedAt = await contentErasedAt(tx, a.orgId);','const erasedAt = (await contentErasedAt(tx, a.orgId)) && null;','marker ignored'),
('content: erasedAt !== null ? null : (snap?.content ?? null),','content: snap?.content ?? null,','content returns tombstone'),
('erased_at: erasedAt === null ? null : iso(erasedAt),','erased_at: null,','erased_at never set'),
('display_name: erasedAt !== null ? null : readable(ap.name),','display_name: readable(ap.name),','display name kept'),
('erasedAt !== null && (e.recordedAt <= erasedAt || e.reason === ERASED_TEXT)','erasedAt !== null && e.reason === ERASED_TEXT','reasons before erasure shown'),
('erasedAt !== null && (e.recordedAt <= erasedAt || e.reason === ERASED_TEXT)','erasedAt !== null','system reason hidden'),
('erasedAt !== null && (e.recordedAt <= erasedAt || e.reason === ERASED_TEXT)','erasedAt !== null && (e.occurredAt <= erasedAt || e.reason === ERASED_TEXT)','occurred_at instead of recorded_at'),
('e.axis === "execution" && e.fromStatus === "DISPATCHING" && e.source === "dispatch",','e.axis === "execution" && e.fromStatus === "QUEUED",','outcome from wrong event'),
('if (erasedAt !== null && outcomeOf.size === 0) {','if (false as boolean) {','outcome not derived'),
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
