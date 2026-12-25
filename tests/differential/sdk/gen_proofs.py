"""Mutated receipts, confirmations, anchors and packs, re-signed with the public TEST keys."""
import base64, copy, io, json, random, sys, zipfile
from pathlib import Path
ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tests/contract/fixtures/evidence-packs"))
import generate as G  # it rewrites its own packs.json: restore that file afterwards
seed, n = int(sys.argv[1]), int(sys.argv[2])
R = random.Random(seed)
FX = G.HERE.parent
rd = lambda p: json.loads((FX / p).read_text("utf-8"))
J = G.jws
TK = [J.ACTIVE, J.RETIRED, J.REVOKED, J.UNLISTED]
KEYS = {k.kid: k for k in TK}
WEIRD = [None, True, False, 0, 1, -1, 2, 1.0, 1.5, 1e21, 2**53, 2**53 - 1, -0.0, "", " ", "0", "1", "x", [], {}, [None], [[]],
  {"a": 1}, "2026-12-16", "2026-12-16T14:00:00.000Z", "2026-12-16T14:00:00Z", "0000-01-01T00:00:00.000Z", "2026-02-30T00:00:00.000Z",
  "2026-12-16T24:00:00.000Z", "2026-12-16T23:59:60.000Z", "lr-202612-1a61e8bc", "lr-202612-2a264dfe", "lr-202612-611b1b3c", "\u00e9", "e\u0301", "\u2028", "\ud83d\ude00",
  "\x7f", "a\n", "\uff11", "__proto__", "constructor", "a" * 300, "a" * 5000, "https://api.levyrail.com", "https://api.levyrail.com/", "VERIFIED", "verified", "pass", "valid", "revoked", "active", "retired"]
NAMES = ["x", "__proto__", "constructor", "toString", "length", "", "schema", "note", "\u00e9", "timestamp", "\ud83d\ude00", "\ufffd", "withdraws", "hasOwnProperty"]
def spots(v, at=()):
    out = [at]
    if isinstance(v, dict):
        for k in v: out += spots(v[k], at + (k,))
    elif isinstance(v, list):
        for i, x in enumerate(v): out += spots(x, at + (i,))
    return out
def tweak(x):
    if isinstance(x, str) and x and R.random() < 0.75:
        i = R.randrange(len(x)); c = R.random()
        if c < .2: return x[:i] + x[i+1:]
        if c < .4: return x[:i] + R.choice("0aAZz9-_:. \n\té\uff11\u212a\u0130") + x[i:]
        if c < .6: return x[:i] + R.choice("0aAZz9-_:.\u017f") + x[i+1:]
        if c < .7: return x.upper()
        if c < .8: return x.lower()
        if c < .9: return x + R.choice([" ", "\n", "\r", "\x00", "\u2028"])
        return R.choice([" ", "\n", "\ufeff"]) + x
    if isinstance(x, (int, float)) and not isinstance(x, bool) and R.random() < .6:
        return R.choice([x + 1, x - 1, -x, float(x), str(x), x + 0.5, x * 2**40])
    return copy.deepcopy(R.choice(WEIRD))
def mutate(v, times=None):
    v = copy.deepcopy(v)
    for _ in range(times or R.choice([1, 1, 1, 2, 3])):
        s = [p for p in spots(v) if p]
        if not s: return v
        p = R.choice(s); o = v
        for k in p[:-1]: o = o[k]
        k, c = p[-1], R.random()
        if c < .55: o[k] = tweak(o[k])
        elif c < .7: del o[k]
        elif c < .85:
            if isinstance(o, dict): o[R.choice(NAMES)] = copy.deepcopy(R.choice(WEIRD + list(o.values())))
            else: o.insert(R.randrange(len(o) + 1), copy.deepcopy(o[k]))
        elif isinstance(o, list) and len(o) > 1:
            i, j = R.randrange(len(o)), R.randrange(len(o)); o[i], o[j] = o[j], o[i]
        else: o[k] = copy.deepcopy(R.choice(WEIRD))
    return v
def dec(s): return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
def body(jws):
    try:
        h, p, _ = jws.split("."); return json.loads(dec(h)), json.loads(dec(p))
    except Exception: return None
def raw_jcs(v):
    try: return J.jcs(v)
    except Exception: return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8", "surrogatepass")
def loose(v):
    c = R.random()
    if c < .85: return raw_jcs(v)
    if c < .9: return json.dumps(v).encode()
    b = bytearray(raw_jcs(v) or b" "); i = R.randrange(len(b))
    b[i:i + R.choice([0, 1])] = R.choice([b" ", b"\xff", b"\\u0061", b"0", b"\xc3\xa9", b"\xed\xa0\x80", b",", b"\xef\xbb\xbf", b"\n"])
    return bytes(b)
def resign(jws):
    b = body(jws)
    if b is None or not isinstance(b[0], dict) or not isinstance(b[1], dict): return mangle(jws)
    h, p = b; key = KEYS.get(h.get("kid")) or J.ACTIVE
    if R.random() < .1: h = mutate(h, 1)
    elif R.random() < .15: key = R.choice(TK); h = {**h, "kid": key.kid}
    if R.random() < .92: p = mutate(p)
    return key.sign(loose(p), loose(h) if R.random() < .1 else raw_jcs(h))
def mangle(s):
    if not s: return "x"
    i = R.randrange(len(s)); return R.choice([s[:i] + s[i+1:], s[:i] + R.choice("Aa0-_=.+/ \n") + s[i+1:], s + R.choice(["=", ".", "\n", "A"]), s[:i]])
OUT = []
def put(fn, name, **a): OUT.append({"id": len(OUT), "fn": fn, "name": name, **a})
sj, rc, vj, cj = rd("signed-receipts/jws.json"), rd("signed-receipts/receipts.json"), rd("verification-receipts/jws.json"), rd("confirmations/jws.json")
an, ve, pk = rd("receipt-anchors/anchors.json"), rd("receipt-anchors/verdicts.json"), rd("evidence-packs/packs.json")
_ts = FX / "receipt-anchors/timestamps.json"
ts = json.loads(_ts.read_text("utf-8")) if _ts.exists() else {"cases": []}
good = lambda cs: [c for c in cs if c["expected"]["result"].startswith("valid") or c["expected"]["result"] in ("key_revoked", "included")]
def keyset(doc, name):
    k = doc["jwks"][name]
    return mutate(k) if R.random() < .15 else k
def jw(j): return resign(j) if R.random() < .9 else mangle(j)
def receipts():
    c = R.choice(rc["cases"] + ve["cases"] * 2); r = copy.deepcopy(c["receipt"])
    x = R.random()
    if x < .5 and isinstance(r.get("signatures"), list) and r["signatures"]:
        s = R.choice(r["signatures"])
        if isinstance(s, dict) and isinstance(s.get("jws"), str): s["jws"] = resign(s["jws"])
    elif x < .6 and isinstance(r.get("signatures"), list):
        r["signatures"] = r["signatures"] * 2; R.shuffle(r["signatures"])
    if x > .3: r = mutate(r)
    return c, r
def pack():
    c = R.choice([c for c in pk["cases"] if c["expected"]["result"] in ("valid", "valid_key_retired", "unsigned")]) if R.random() < .85 else R.choice(pk["cases"])
    raw = base64.b64decode(c["pack"])
    if len(raw) > 200_000: return pack()
    if R.random() < .3 or c["expected"]["result"] not in ("valid", "valid_key_retired", "unsigned"):
        b = bytearray(raw)
        for _ in range(R.choice([1, 1, 2])):
            i = R.randrange(max(0, len(b) - 900), len(b)) if R.random() < .6 else R.randrange(len(b))
            b[i:i + R.choice([0, 1, 1, 1])] = R.choice([b"\0", b"\1", b"\xff", bytes([b[i] ^ 1 << R.randrange(8)]), b"P", b""])
        return c, bytes(b)
    z = zipfile.ZipFile(io.BytesIO(raw)); f = {n: z.read(n) for n in z.namelist()}
    m = json.loads(f.pop("manifest.json")); signed = "manifest.jws" in f; f.pop("manifest.jws", None)
    withheld = {e["path"]: e for e in m["files"] if e["path"] not in f}
    if f and R.random() < .8:
        for name in R.sample(list(f), 1):
            b = f[name]
            if name.endswith(".jws"):
                lines = b.decode("latin-1").split("\n"); i = R.randrange(len(lines)); y = R.random()
                if y < .6 and lines[i]: lines[i] = jw(lines[i])
                elif y < .8: lines.insert(i, R.choice(["", "x", R.choice(lines), " ", "\r"]))
                else: del lines[i]
                f[name] = "\n".join(lines).encode("utf-8", "replace")
            elif name.endswith(".json"):
                try: f[name] = loose(mutate(json.loads(b)))
                except Exception: f[name] = b + b" "
            else:
                b = bytearray(b)
                if b: b[R.randrange(len(b))] ^= 1 << R.randrange(8)
                f[name] = bytes(b) + R.choice([b"", b"", b"\n"])
        if R.random() < .15:
            nm = R.choice(list(f)); f[R.choice([nm + "x", "evidence/a.json", "anchors/2026-12-17.json", nm.upper(), "../x", "a//b", "confirmations/" + nm.split("/")[-1], "\u00e9"])] = f[nm]
    listing = sorted([G.entry(p, b) for p, b in f.items()] + list(withheld.values()), key=lambda e: e["path"])
    m = {**m, "files": listing}
    claims = {}
    if R.random() < .25: m = mutate(m)
    try: pay = {**G.payload(m), "iss": G.ISSUER}
    except Exception: return pack()
    if R.random() < .15: pay = mutate(pay, 1)
    out = {"manifest.json": raw_jcs(m) if R.random() < .95 else loose(m)}
    if signed or R.random() < .3: out["manifest.jws"] = G.sign(R.choice([G.ACTIVE] * 6 + [G.RETIRED, G.REVOKED, G.UNLISTED]), raw_jcs(pay))
    try: return c, G.zip_of([(k.encode("utf-8").decode("latin-1"), v if R.random() < .7 else G.deflated(v)) for k, v in {**out, **f}.items()])
    except Exception: return pack()
def draw():
    k = R.random()
    if k < .16:
        c = R.choice(good(sj["cases"])); put("receipt", c["name"], jws=jw(c["jws"]), jwks=keyset(sj, c["jwks"]), iss=c["expected_issuer"])
    elif k < .3:
        c = R.choice(good(vj["cases"])); put("verification", c["name"], jws=jw(c["jws"]), jwks=keyset(vj, c["jwks"]), iss=c["expected_issuer"], want=c["expected_verification_id"])
    elif k < .42:
        c = R.choice(good(cj["cases"])); put("confirmation", c["name"], jws=jw(c["jws"]), jwks=keyset(cj, c["jwks"]), iss=c["expected_issuer"], want=c["expected_confirmation_id"])
    elif k < .56:
        c = R.choice(ts["cases"] + an["cases"][:6]); put("anchor", c["name"], jws=c["jws"] if R.random() < .95 else mangle(c["jws"]), anchor=mutate(c["anchor"]), kind=c.get("kind", "receipt"))
    elif k < .8:
        c, r = receipts(); put("signatures", c["name"], receipt=r, jwks=keyset(sj, c["jwks"]), iss=c["expected_issuer"])
    else:
        c, b = pack(); put("pack", c["name"], pack=base64.b64encode(b).decode(), jwks=keyset(pk, c["jwks"]), iss=c["expected_issuer"], kind=c["expected_kind"], want=c["expected_receipt_id"])
skipped = 0
for e in (b"", b"PK", b"PK\x05\x06" + bytes(18)):
    put("pack", "an empty pack", pack=base64.b64encode(e).decode(), jwks=pk["jwks"]["main"], iss=G.ISSUER, kind="action", want=G.RID)
while len(OUT) < n:
    try: draw()
    except (ValueError, IndexError): skipped += 1
print("redrawn", skipped, file=sys.stderr)
with open(sys.argv[3], "w") as fh:
    for o in OUT: fh.write(json.dumps(o) + "\n")
