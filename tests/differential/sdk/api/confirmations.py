import sys,json,levyrail as L
base,key,a,v,fo=sys.argv[1:]; c=L.Client(api_key=key,base_url=base)
def err(f):
    try: f(); return "no error"
    except L.LevyrailError as e: return [e.status,e.code]
print(json.dumps({"action":c.actions.confirmations(a),"verification":c.get_verification_confirmations(v),"foreign":err(lambda:c.actions.confirmations(fo))}))
