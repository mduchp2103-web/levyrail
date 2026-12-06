# F7 national tax domains: reachability check (C2, 6 Dec 2026)

The founder approved the 19 hostnames on #278 (7460170348). I opened each one once, from the cloud session
(plain `curl`, default client, public home page only, no workaround for any block).

| Country | Host                                                                              | Result                                                                                                 |
| ------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| BG      | nra.bg, www.nra.bg                                                                | connection reset by the site (TLS), no page                                                            |
| CY      | www.mof.gov.cy                                                                    | 302 to `http://mof.gov.cy/` (another hostname, plain http)                                             |
| CY      | www.tax.gov.cy                                                                    | 502 from the egress proxy (no page)                                                                    |
| CZ      | www.financnisprava.cz, www.mfcr.cz, www.e-sbirka.cz                               | 301/308 to `financnisprava.gov.cz`, `mf.gov.cz`, `e-sbirka.gov.cz` (other hostnames, not approved yet) |
| EL      | www.aade.gr, www.gov.gr                                                           | 403 "Access Denied" from the site's CDN (bot protection)                                               |
| LT      | www.vmi.lt, www.e-tar.lt                                                          | 403 from the site (bot protection)                                                                     |
| LU      | guichet.public.lu, legilux.public.lu                                              | 200                                                                                                    |
| LU      | aed.public.lu                                                                     | 302 to `pfi.public.lu` (another hostname, not approved yet)                                            |
| PT      | info.portaldasfinancas.gov.pt, www.portaldasfinancas.gov.pt, diariodarepublica.pt | 200                                                                                                    |
| SK      | www.financnasprava.sk, www.slov-lex.sk                                            | 200                                                                                                    |

Consequence for F7: LU, PT and SK can be read by the source module as it is. BG, CY, CZ, EL and LT cannot be read
from here; the source module would meet the same blocks from our servers. Decision for the founder: add the redirect
targets (`financnisprava.gov.cz`, `mf.gov.cz`, `e-sbirka.gov.cz`, `pfi.public.lu`, `mof.gov.cy`) to the approved list,
and accept that a country whose site refuses automated reads stays "second source = EU only" (TEDB) until a person
adds the national source by hand. We do not work around a block.
