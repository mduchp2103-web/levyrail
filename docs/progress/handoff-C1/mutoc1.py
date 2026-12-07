import subprocess,sys
M=[
("src/errors.ts",'if (text.length > MAX_BODY) throw new OAuthError("provider_unavailable");','','body bound 2'),
]
bad=0
for f,a,b,name in M:
    s=open(f).read()
    if a not in s: print("NOT FOUND",name); bad+=1; continue
    open(f,'w').write(s.replace(a,b,1))
    r=subprocess.run("npx vitest run 2>&1 | grep -cE '×|FAIL|Error'",shell=True,capture_output=True,text=True)
    red=int(r.stdout.strip() or 0)>0
    open(f,'w').write(s)
    print(("RED  " if red else "GREEN"),name)
    bad+= (not red)
print("survivors:",bad)
