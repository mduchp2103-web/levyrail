import collections, json, sys
def n(x):
    if isinstance(x, dict): return {k: n(v) for k, v in x.items() if v is not None and k != "problem"}
    if isinstance(x, list): return [n(v) for v in x]
    if isinstance(x, float) and x.is_integer(): return int(x)
    return x
cs, a, b = ([json.loads(l) for l in open(p)] for p in sys.argv[1:4])
assert len(cs) == len(a) == len(b), (len(cs), len(a), len(b))
res, diff = collections.Counter(), []
def head(r): 
    r = r.get("v", r); r = r.get("pack", r) if isinstance(r, dict) else r
    return r.get("result", r.get("reason", "ok" if r.get("ok") else "THREW")) if isinstance(r, dict) else str(r)
for c, x, y in zip(cs, a, b):
    X, Y = n(x["r"]), n(y["r"]); res[c["fn"], head(X)] += 1
    if c["fn"] in ("onchain", "webhook") and "THREW" in X and "THREW" in Y: continue
    if json.dumps(X, sort_keys=True) != json.dumps(Y, sort_keys=True) or "THREW" in X or "THREW" in Y: diff.append((c, X, Y))
for k, v in sorted(res.items()): print(*k, v)
print("DIFFERENT", len(diff))
for c, X, Y in diff[:int(sys.argv[4])]: print("---", c["id"], c["fn"], "|", c["name"], "\n TS", json.dumps(X)[:700], "\n PY", json.dumps(Y)[:700])
