# The trusted forwarder: switching it on, checking it, rotating its secret

Written for the maintainer, as numbered steps (ADR-005 §13 item 2 (b), items 5 and 7; owner C2). It has
**not** been run: no front is deployed, and no variable named here is set anywhere. **If a step does not
show what this page says it shows, stop, roll that step back and say so on the private tracker; do not
guess.** Every value in angle brackets is a placeholder. A real secret is never pasted into a command
that is kept, a ticket, a PR or a chat.

## 1. What it is, and that it is off

The front is the host that the browser talks to for `/v1/*` and `/public/*`. It passes each request to
the API and adds two headers that it never copies from the incoming request:

- `X-Levyrail-Forwarder: <the shared secret>`
- `X-Levyrail-Client-Address: <the address of the connection the front received>`

The API reads them in one function, `countedClientAddress` (`apps/api/src/auth/client-address.ts`), and
only when `LEVYRAIL_CLIENT_ADDRESS_SOURCE=forwarder`:

| What arrives                                                     | What the API counts                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| No `X-Levyrail-Forwarder`                                        | The proxy chain (`LEVYRAIL_TRUSTED_PROXY_HOPS`), as today. `X-Levyrail-Client-Address` is not read     |
| `X-Levyrail-Forwarder` that is not the secret                    | The proxy chain, as if both headers were absent; the request is answered; one mismatch is counted      |
| The secret, and `X-Levyrail-Client-Address` that is an address   | That address, for every per-address limit, the stored `ip_hmac`, the sign-up count and the human check |
| The secret, and `X-Levyrail-Client-Address` absent or no address | Nothing: the request is refused with `503`. It never falls back to the chain                           |

**Off by default.** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` unset, empty or `chain` is the count that has always
been made, and neither header is read. It stays unset until the whole of §3 has passed. Any value other
than `chain`, `true-client-ip`, `cf-connecting-ip` or `forwarder` stops the API's start-up.

## 2. The variables on both ends

| Where     | Variable                         | Value                                                                    |
| --------- | -------------------------------- | ------------------------------------------------------------------------ |
| API       | `LEVYRAIL_WEB_FORWARD_SECRET`    | The shared secret                                                        |
| API       | `LEVYRAIL_CLIENT_ADDRESS_SOURCE` | Unset until step 5 of §3, then `forwarder`                               |
| The front | `FORWARD_SECRET`                 | The same value as `LEVYRAIL_WEB_FORWARD_SECRET`, character for character |
| The front | `UPSTREAM_ORIGIN`                | The API's origin: `https`, no path                                       |

The secret:

- 32 or more visible ASCII characters (`!` to `~`): no space, no line break, no quote marks around it.
  `openssl rand -base64 48` gives 64 such characters.
- Different from every other secret of the API, and from `LEVYRAIL_MCP_FORWARD_SECRET`.
- `sync: false` on Render (typed in the Dashboard, never in `render.yaml`); a secret binding on a Worker.
- Checked whenever it is set, also while the source is still `chain`. The API refuses to start with one
  of these messages, which name the variable and never the value:
  - `LEVYRAIL_WEB_FORWARD_SECRET must be at least 32 visible ASCII characters`
  - `LEVYRAIL_WEB_FORWARD_SECRET must differ from the other secrets`
  - `LEVYRAIL_WEB_FORWARD_SECRET must be set with LEVYRAIL_CLIENT_ADDRESS_SOURCE=forwarder`

## 3. Switching it on

Do the whole of this section on staging first, then on production. One step at a time; the check of a
step passes before the next step starts.

**The check tool (staging only).** `GET /public/diag/client-address` answers `counted_tag`: a short keyed
tag of the address the API counted for that very request. Equal tags are equal addresses; no address and
no header value is in the answer. It needs `LEVYRAIL_CLIENT_ADDRESS_DIAG=true` and
`Authorization: Bearer <E2E_SECRET>`, and the API refuses to start with that flag in production. Set the
flag on the staging API before step 1 and remove it after step 6. A `404` means the flag is off or the
bearer value is wrong.

```sh
# In a shell whose history is not kept. Type the value; do not paste it into a file.
read -rs E2E_SECRET
diag() { curl -sS -4 -H "Authorization: Bearer $E2E_SECRET" "$@" | jq -c '{counted_tag, forwarded_for_count}'; }
```

`-4` keeps every call on one address family, so that tags of the same machine can be compared.

1. **Record today's answers.** Nothing is changed in this step.

   ```sh
   diag "<API_ORIGIN>/public/diag/client-address"   # write down counted_tag as DIRECT
   diag "<WEB_ORIGIN>/public/diag/client-address"   # write down counted_tag as WEB_BEFORE
   curl -sS -o /dev/null -D - "<API_ORIGIN>/ready"   # 200; write down the Levyrail-* headers
   ```

   Rollback: none.

2. **Set `LEVYRAIL_WEB_FORWARD_SECRET` on the API** (the source stays unset) and deploy.

   Check: the deploy is live and `/ready` is `200`. Both `diag` calls of step 1 give the same
   `counted_tag` as in step 1. If the deploy fails with one of the three messages of §2, fix the value.

   Rollback: remove the variable and redeploy.

3. **Deploy the front** with `UPSTREAM_ORIGIN` and `FORWARD_SECRET`. The browser's `/v1/*` and
   `/public/*` do not go to it yet.

   Check: `diag "<FRONT_ORIGIN>/public/diag/client-address"` answers `200` with a `counted_tag` (not
   `null`). The API still counts the chain, so this tag is not yet the caller's. `/ready` on the API is
   `200` and the API's log has no line that starts with `client address:`.

   Rollback: remove the front. The API is unchanged.

4. **Send the browser's `/v1/*` and `/public/*` through the front** (a Worker route, or the rewrite
   destination of the web; the second is a `render.yaml` change and so its own reviewed PR).

   Check: sign in to the app in a browser and open the dashboard; no request answers `503`.
   `diag "<WEB_ORIGIN>/public/diag/client-address"` answers `200` with a `counted_tag` that is not
   `null`. A `null` tag, or `rate limit: client address unavailable` in the API's log, means the chain
   through the front is shorter than `LEVYRAIL_TRUSTED_PROXY_HOPS`: roll this step back.

   Rollback: point the route or the rewrite back to where it was.

5. **Set `LEVYRAIL_CLIENT_ADDRESS_SOURCE=forwarder` on the API** and deploy. Then make the four checks
   below. Every one is a "same answer as with no header" check. `198.51.100.7` and `203.0.113.9` are
   invented addresses, and `<INVENTED_VALUE>` is 40 random characters that are **not** the secret.

   a. Through the front, no extra header. Write down `counted_tag` as FRONT. It equals DIRECT of step 1
   (same machine, same network) and differs from WEB_BEFORE.

   ```sh
   diag "<FRONT_ORIGIN>/public/diag/client-address"
   ```

   b. Through the front, with an invented client address, an invented forwarder value and an invented
   chain. **Must show: the same `counted_tag` as (a).**

   ```sh
   diag "<FRONT_ORIGIN>/public/diag/client-address" \
     -H "X-Levyrail-Client-Address: 198.51.100.7" \
     -H "X-Levyrail-Forwarder: <INVENTED_VALUE>" \
     -H "X-Forwarded-For: 203.0.113.9" \
     -H "True-Client-IP: 198.51.100.7" \
     -H "CF-Connecting-IP: 198.51.100.7"
   ```

   Repeat it with `<WEB_ORIGIN>` in place of `<FRONT_ORIGIN>` when the two differ. Same requirement.

   c. On the API's own host, first with no header, then with the same invented headers. **Must show:
   both calls give DIRECT of step 1**, the chain address.

   ```sh
   diag "<API_ORIGIN>/public/diag/client-address"
   diag "<API_ORIGIN>/public/diag/client-address" \
     -H "X-Levyrail-Client-Address: 198.51.100.7" \
     -H "X-Levyrail-Forwarder: <INVENTED_VALUE>" \
     -H "True-Client-IP: 198.51.100.7"
   ```

   The second call is one mismatch: the API's log shows the line of §5 once. That line is expected here.

   d. Two visitors on two networks (for example an office line and a phone's mobile data), each running
   (a). **Must show: two different `counted_tag` values**, and each visitor gets its own value again on a
   second call.

   Also: `/ready` is `200`; the log has no
   `client address: the trusted front named an address that is none`; a browser sign-in works.

   If (b), (c) or (d) does not show what is required, roll this step back at once. The check is not
   repeated with a different expectation.

   Rollback, and **the rollback of the whole**: unset `LEVYRAIL_CLIENT_ADDRESS_SOURCE` on the API and
   redeploy. The chain count returns. Nothing else changes: the front may stay in place, the secret may
   stay set, no stored row is rewritten.

6. **Close.** Remove `LEVYRAIL_CLIENT_ADDRESS_DIAG` from the staging API and redeploy; the `diag` call
   then answers `404`. On production, where there is no diagnostic route, the checks after step 5 are:
   `/ready` is `200`, a browser sign-in works, and over the next hour the log shows no
   `client address:` line. The four interim limit values of ADR-005 §13 and the sign-up switch are
   **not** changed by this runbook; they are a separate decision on the tracker.

## 4. Rotating the secret

The API accepts one value at a time, so there is a gap while the two ends differ.

1. Make a new value by the rules of §2. Pick a quiet hour.
2. Set `LEVYRAIL_WEB_FORWARD_SECRET` on the API and deploy. Wait until the deploy is live.
3. At once, set `FORWARD_SECRET` on the front to the same value.
4. Check: (a) of §3 step 5 on staging, or on production a browser sign-in; the mismatch line of §5 stops
   within a minute or two of step 3.

**During the gap** (from the end of step 2 to the end of step 3) every request through the front carries
the old value. Each is answered and counted at the proxy-chain address, as if the two headers were
absent, so the visitors of the app share one bucket for that time. The API's log shows, at most once a
minute per API instance:

```
client address: a front header was sent that is not accepted (<N> more since the last line)
```

`<N>` is the number of mismatches since the line before, so during the gap it is close to the number of
requests through the front in that minute. After step 3 it is not written again. If the line keeps
coming with a large `<N>`, the two values differ: type both again (a pasted space or line break is the
usual cause on the front; the API refuses such a value at start-up).

If the old value may be known to someone else, do steps 1 to 4 now. If that cannot be done at once, use
the rollback of the whole (§3 step 5) first and rotate afterwards.

## 5. What to watch

**The mismatch count is in the API's log, not on `/ready`.** `apps/api/src/auth/request-address.ts`
writes three fixed lines at error level; none holds an address, a header value or the secret:

| Line                                                                                          | Meaning                                                                                                 |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `client address: a front header was sent that is not accepted (<N> more since the last line)` | A forwarder or MCP secret that did not match. At most one line a minute; `<N>` counts the ones left out |
| `client address: the trusted front named an address that is none`                             | The secret matched and the address was absent or not an address. That request was refused with `503`    |
| `rate limit: client address unavailable`                                                      | A per-address limit had no address to count (the line above, or a chain shorter than the hops): `503`   |

- The count is kept in the memory of one API instance: it starts at zero after every deploy or restart,
  and each instance writes its own line.
- A few mismatch lines with `<N>` of zero or near it are single calls with a wrong value, for example
  check (c) of §3. A steady line with a large `<N>` is the two ends holding different values: §4.
- The second line should never appear. If it does, the front is sending no usable address: use the
  rollback of the whole, then look at the front.

**`/ready` headers** (`curl -sS -o /dev/null -D - "<API_ORIGIN>/ready"`), compared with step 1 of §3:

- the status is `200`;
- `Levyrail-Errors-5m`: unexpected server errors of the last five minutes. A `503` is not counted in
  it, so it does not show a refused address; the log lines above do;
- `Levyrail-Signin-Code-Wrong-1h`, `Levyrail-Schema` and `Levyrail-Env`: unchanged by every step here.

`/health` and `/ready` are outside the per-address limits and do not read the two headers.

## 6. Which front: not decided here

ADR-005 §13 item 7 leaves the choice between the two fronts of item 2 (b) open, and so does this page.
Both need the two variables of §2 and must pass §3 unchanged. Either one must:

- be the host the browser connects to for `/v1/*` and `/public/*`, on the app's own origin (the session
  cookie and the same-origin calls of ADR-011 stay as they are);
- take the address only from its own connection, or from a header that its own edge sets and overwrites
  on every path that reaches it; with no such address it refuses the request and forwards nothing;
- remove an incoming `X-Levyrail-Forwarder` and `X-Levyrail-Client-Address` before it sets its own;
- log neither the secret nor the headers it sets.

| Front                                                          | What it needs                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Cloudflare Worker on `app.levyrail.com/v1/*` and `/public/*` | `app.levyrail.com` served through the Cloudflare zone; two Worker routes; `FORWARD_SECRET` as a Worker secret; a deploy path for the Worker and someone who holds the Cloudflare account. No `render.yaml` change for the routes                                                            |
| A small Render web service                                     | A new service in `render.yaml` (a reviewed PR) with both variables `sync: false`; the app's `/v1/*` and `/public/*` reaching it; a measurement, made with the diagnostic of §3 before it is chosen, of which value on that service's host is the visitor's connection address on every path |

When the front is down, the app's API calls are down: the browser has no other path to the API. The
rollback for that case is step 4 of §3 (the route or rewrite back to where it was) together with the
rollback of the whole.
