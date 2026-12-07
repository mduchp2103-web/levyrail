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

## Second check, after the founder approved the five redirect targets (7463847956)

| Host                                              | Result                                                                                   |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| financnisprava.gov.cz, mf.gov.cz, e-sbirka.gov.cz | 200 (CZ can now be read)                                                                 |
| pfi.public.lu                                     | 200 (LU: the redirect target of aed.public.lu answers 200)                               |
| mof.gov.cy                                        | 301 to `https://www.gov.cy/mof/`, the general government portal; not approved, not added |

Consequence for F7: one plain `curl` per host (default client, home page only) answered 200 for CZ, LU, PT and SK (the source module itself was not run).
BG, EL, LT and the CY tax site could not be read from this session; our servers may meet the same blocks, not tested
from them. A country whose site refuses automated reads stays "second source = EU only" (TEDB) until a person adds
the national source by hand. We do not work around a block. Open question for the founder: approve `www.gov.cy`
(it covers the whole Cyprus government portal, wider than the finance ministry) for the CY ministry pages?
