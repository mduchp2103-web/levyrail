import subprocess,sys
M=[
("src/errors.ts",'if (text.length > MAX_BODY) throw new OAuthError("provider_unavailable");','','body bound 2'),
("src/id-token.ts",'header.alg !== "RS256" || ','','alg not checked'),
("src/id-token.ts",'if (!ok) return fail();','','signature ignored'),
("src/id-token.ts",'!check.issuers.includes(claims.iss)','false','issuer ignored'),
("src/id-token.ts",'} else if (aud !== check.audience) return fail();','}','audience ignored'),
("src/id-token.ts",'|| claims.azp !== check.audience','','azp ignored'),
("src/id-token.ts",'claims.exp <= now','claims.exp < now - 10','exp boundary'),
("src/id-token.ts",'claims.nonce !== check.nonce','false','nonce ignored'),
("src/id-token.ts",'const verified = claims.email_verified === true;','const verified = Boolean(claims.email_verified);','truthy verified'),
("src/id-token.ts",'claims.iat > now + SKEW_SECONDS','false','iat ignored'),
("src/exchange.ts",'e.primary === true && e.verified === true','e.primary === true','github unverified primary'),
("src/exchange.ts",'e.primary === true && e.verified === true','e.verified === true','github non-primary'),
("src/exchange.ts",' || json.error !== undefined','','github 200 error'),
("src/exchange.ts",'code_verifier: input.codeVerifier,','','no verifier sent'),
("src/errors.ts",'if (status >= 500) throw new OAuthError("provider_unavailable");','','5xx mapping'),
("src/errors.ts",'if (text.length > MAX_BODY) throw new OAuthError("provider_unavailable");','','body bound'),
("src/secrets.ts",'`oauth-pkce:${state}`','`oauth-nonce:${state}`','same label'),
("src/secrets.ts",'if (!isToken(a) || !isToken(b)) return false;\n  return timingSafeEqual(Buffer.from(a), Buffer.from(b));','return isToken(a);','binding compare'),
("src/shopify.ts",'if (values.length !== 1) return false;','','repeated param'),
("src/shopify.ts",'.filter((k) => k !== "hmac").sort()','.filter((k) => k !== "hmac" && k !== "shop").sort()','shop unsigned'),
("src/shopify.ts",'const SHOP = /^[a-z0-9][a-z0-9-]{0,60}\\.myshopify\\.com$/;','const SHOP = /^[a-z0-9][a-z0-9-]{0,60}\\.myshopify\\.com/;','shop unanchored'),
("src/providers.ts",'u.searchParams.set("code_challenge_method", "S256");','','no S256'),
("src/providers.ts",'scopes: ["openid", "email"],','scopes: ["openid", "email", "profile"],','extra scope'),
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
