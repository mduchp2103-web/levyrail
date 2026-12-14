# Assessment: Farcaster and LinkedIn company pages

- Status: **Assessment**, not a spec (founder, #278 7685784813 point 3: assess the API cost, the app
  review and whether a legal entity is needed; **no code before the debut**).
- Owner: C3. Facts marked "to check" were not read from the current docs by the author (the
  research session saw only search summaries; docs.farcaster.xyz partly, learn.microsoft.com not
  at all).

## 1. Farcaster

| Question              | Answer                                                                                                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How Levyrail reads    | `GET /v1/castById?fid=&hash=` on a hub (Hubble or Snapchain node). Through Neynar's hosted hub with an API key (1 credit a call), or a self-run node.                                                                                    |
| Credential that reads | None for a public hub; a Neynar API key reads only. No tenant credential at all: the cast is public, the account is its `fid`.                                                                                                           |
| API cost              | Neynar: a free tier (10M credits a month, to check) or $249 a month; the cheaper plans are reported closed to new customers (to check). A self-run node costs a server and disk.                                                         |
| Time                  | The cast's timestamp is set by the client inside the signed message, so it is **not** trusted (like Bluesky's `createdAt`). The hub's first-seen time is not exposed by `castById` (to check): the "made after the token" check is weak. |
| App review            | None (to check).                                                                                                                                                                                                                         |
| Legal entity          | Not needed (to check).                                                                                                                                                                                                                   |
| Posting (the agent)   | Needs a Farcaster account (a yearly storage unit, paid on chain, about $7, to check) and a signer key added on chain.                                                                                                                    |

**Verdict:** cheap and open, but the time check is weak: Levyrail could prove "this cast exists with
this text from this account", not reliably "after approval". Proposal: a spec in January with the
time check `unknown` unless Levyrail saw the cast missing at the token and present later (two
reads), and an ownership proof at connect (a one-time code in the account's profile, as Bluesky),
since no credential ties the `fid` to the org (rule 2); low priority.

## 2. LinkedIn company pages

| Question              | Answer                                                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How Levyrail reads    | `GET /rest/posts/{urn}` (Posts API, Community Management API) with the `LinkedIn-Version` header (the `GET` and its fields to check).                                                                                                                             |
| Credential that reads | OAuth 3-legged by a page **administrator**, scope `r_organization_social` (read); writing is the separate `w_organization_social`. A read-only token exists. It is tied to that admin and expires (about 60 days, to check).                                      |
| API cost              | Free (to check).                                                                                                                                                                                                                                                  |
| App review            | Two stages: Development tier, then Standard tier (a use case, a verified business e-mail, a verified organisation and its LinkedIn page, the website and domain, a screen recording). Weeks (to check). The API may have to be the app's only product (to check). |
| Legal entity          | **Yes** (to check on the live page). LinkedIn's migration guide says the Community Management APIs are only for **registered legal organisations**, for commercial use cases.                                                                                     |

**Verdict:** technically clean (a real read-only scope), but blocked on a registered legal entity
and a long review. Proposal: no spec until there is a legal entity that LinkedIn accepts; then a
spec like `docs/connectors/meta.md`.

## 3. Summary

- **Farcaster:** possible from January, no paperwork; weak time proof.
- **LinkedIn company page:** needs a registered company first. Personal profiles are a different
  API and are not proposed.
