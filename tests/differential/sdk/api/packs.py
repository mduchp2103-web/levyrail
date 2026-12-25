import sys,json,hashlib,dataclasses
import levyrail as L
base,key,own,other,pub,iss,jwks=sys.argv[1:]; jwks=json.loads(jwks)
def info(b,**k):
    p=L.verify_evidence_pack_proofs(b,jwks,expected_issuer=iss,expected_kind="action",expected_receipt_id=own)
    return {"sha":hashlib.sha256(b).hexdigest(),"pack":p.pack.result,"audience":p.pack.audience,"sig":[x.result for x in p.signatures or []],"anchors":[x.result for x in p.anchors or []],"conf":[x.verdict.result for x in p.confirmations or []]}
def err(f):
    try: f(); return "no error"
    except L.LevyrailError as e: return [e.status,e.code]
c=L.Client(api_key=key,base_url=base)
print(json.dumps({"private":info(c.actions.evidence_pack(own)),"public":info(L.get_public_evidence_pack(pub,base_url=base)),
 "foreign":err(lambda:c.actions.evidence_pack(other)),"unknownPublic":err(lambda:L.get_public_evidence_pack("A"*22,base_url=base)),
 "badKey":err(lambda:L.Client(api_key=key[:-4]+"AAAA",base_url=base).actions.evidence_pack(own))}))
