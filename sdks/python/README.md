# Levyrail Python SDK (`levyrail`)

Typed calls of the public v1 API ([`docs/api-spec-v1.md`](../../docs/api-spec-v1.md)) with its retry
rule ([what it resends](#what-it-resends-and-what-it-never-does)), the same as the TypeScript SDK ([`packages/sdk-ts`](../../packages/sdk-ts)). Python
3.10 or later, standard library only (the signature verifiers, `verify_receipt` among them, need the `verify` extra); the types
(`levyrail.schemas`, `TypedDict`s) are generated from
[`apps/api/openapi.json`](../../apps/api/openapi.json) by `python tools/generate_schemas.py` (for maintainers: you never need to run it).
Apache License 2.0 (see `LICENSE` and `NOTICE`). Published to PyPI as `levyrail` once the first release is approved
(`.github/workflows/publish.yml`); until then install it from this repository: `pip install ./sdks/python` (add the `[verify]` extra,
`pip install "./sdks/python[verify]"`, to check receipts).

## Words on this page

- **Agent key:** the secret an agent calls with (`lr_live_...` or `lr_test_...`). It decides the organization and the agent; nothing in a request can change that.
- **Sandbox key:** an agent key made as a sandbox key; its actions are marked SANDBOX and use a budget of their own, and it cannot ask for a check. `lr_test_` in a key does not mean sandbox.
- **Human key:** stands for the person who approves. In the product that is the dashboard.
- **Base URL:** the address of the API, without `/v1`.
- **Action type:** what the agent wants to do, by name, such as `stripe.refund`.
- **Policy:** your rules. For each action they answer `ALLOW`, `REQUIRE_APPROVAL` or `DENY`.
- **Execution token:** a one-time permission to do one approved action, valid for ten minutes at most.
- **Connected account:** the read-only access you give Levyrail to a source such as Notion or Stripe.
- **`tier` and `wait`** (of a check): which reads are made (`lite` by default), and whether the call waits up to 10 seconds for the verdict (`sync`) or answers at once (`async`).

Keys are made in the dashboard. Accounts open at launch ([early access](https://levyrail.com/early-access));
until then, the local mock below runs without one.

## First check (no policy, no approval)

The first thing to try is a check of a write your agent already made with its own tools: Levyrail
reads the source and answers `VERIFIED` only if the write is there as claimed. It needs a real (not
sandbox) agent key, a connected account of the source and a deployment where the verify route is
enabled (without `LEVYRAIL_VERIFY_HASH_KEY` it answers `503`); it has no policy, approval, execution or cost hold
(ADR-032 §3.1). It works for five action types today: `notion.create_page`, `notion.update_page`,
`shopify.publish_product`, `shopify.publish_article` and `shopify.refund_order` (the body is in
`docs/api-spec-v1.md` §4.20; a type that is not verifiable is `422 type_not_verifiable`).

Set two variables first: `LEVYRAIL_API_KEY`, your agent key, and `LEVYRAIL_BASE_URL`, the API's origin
without `/v1` (the SDK adds it), for example `https://api.levyrail.com`. To try it without an account,
start the local mock ([Quickstart](#quickstart-propose-approve-execute-against-the-local-mock)) and use
the URL and the agent key it prints. Replace both `<...>` values with real ids; on a
`validation_failed`, print `e.errors`: it names the field.

```py
import os
from datetime import datetime, timedelta, timezone

from levyrail import Client

client = Client(api_key=os.environ["LEVYRAIL_API_KEY"], base_url=os.environ["LEVYRAIL_BASE_URL"])
before = datetime.now(timezone.utc) - timedelta(minutes=1)  # a minute early: clocks differ
since = before.strftime("%Y-%m-%dT%H:%M:%S.000Z")
# ... your agent writes the Notion page with its own tools ...
v = client.verify(
    {
        "type": "notion.create_page",
        "expected": {"parent": {"page_id": "<lowercase page uuid>"}, "title": "Launch page"},
        "since": since,  # taken before the write began (the object must not be older)
        "tier": "lite",
        "wait": "sync",
        "object": {"id": "<the page id the tool returned>"},  # required for this type
    }
)
print(v["state"], v["verdict"], v["code"])  # only VERIFIED means it happened as claimed
```

A verified write prints `done VERIFIED None`: `code` is the reason of any other verdict.

`state` is `reading` while Levyrail still reads (ask again with `client.get_verification(v["verification_id"])`);
any `verdict` other than `VERIFIED` is not "done": do not repeat the write because of it.
A `MISMATCH` gives the failing check in `failed` (for example `title`). `v["signature"]` is
`"pending"` right after the call: read the verification again with
`client.get_verification(v["verification_id"])` and it holds `{"kid", "jws"}` once Levyrail has signed
it. That signed receipt is checked off-line with `verify_verification_receipt` ([below](#the-signed-receipt-payload-off-line)). To check every write tool of an agent, see
[`levyrail.verify_after`](VERIFY_AFTER.md).

## Quickstart: propose, approve, execute (against the local mock)

You need a clone of this repository, Python 3.10 or later, and Node.js 24 or later with pnpm
(`corepack enable`) for the mock. Run everything from the repository root:

```sh
python3 -m venv .venv && . .venv/bin/activate
pip install ./sdks/python
pnpm install
pnpm exec tsx tests/contract/mock/cli.ts      # keeps this terminal; prints the URL and two keys
# in a second terminal, from the repository root:
. .venv/bin/activate
export LEVYRAIL_BASE_URL='<url>'
export LEVYRAIL_API_KEY='<agent key>'
export LEVYRAIL_HUMAN_KEY='<human key>'
python sdks/python/examples/quickstart.py
```

Replace `<url>`, `<agent key>` and `<human key>` (brackets included) with the three values the mock
printed: `listening <url>`, `agent key ...` and `human key ...`. It prints:

```text
policy says REQUIRE_APPROVAL
receipt self_reported NOT_CHECKED
```

That is the expected result: the mock checks nothing for this action, so the receipt holds only the
agent's own report. (Without the `pip install`, put `PYTHONPATH=sdks/python/src` before the command.)

[`examples/quickstart.py`](examples/quickstart.py) proposes an action, has a person approve it,
takes the execution token, reports the result and reads the receipt. The mock is a strict stand-in
that only answers what the frozen contract allows; it is **not** the API (one org, in memory, no
real policy language). Against a real deployment, point `LEVYRAIL_BASE_URL` at it and use its keys.

[`examples/stripe_refund.py`](examples/stripe_refund.py) is the same flow for a connector action
(`stripe.refund`): the receipt shows the read Levyrail made of the refund
([`docs/integrations/connectors.md`](../../docs/integrations/connectors.md)). With the
same three variables set, against the mock:

```sh
LEVYRAIL_MOCK=1 python sdks/python/examples/stripe_refund.py
```

It prints `receipt verified VERIFIED`. Without `LEVYRAIL_MOCK=1` the mock has no refund to read, and
the receipt is `UNKNOWN`.

**Verify after every write tool.** [`levyrail.verify_after`](VERIFY_AFTER.md) (ADR-033) checks with Levyrail that an agent's write really landed, tells the model, and refuses a "done" without a verified write.

**Function calling.** `levyrail.tools` gives a model that calls functions the seven tools of the MCP
server (`propose_action`, `check_budget`, `get_receipt`, `get_action`, `list_actions`, `report_result`, `undo_action`) as Anthropic or OpenAI tool definitions, and
`run_tool` runs the call the model made, with strict inputs and the same answers; see
[`docs/integrations/function-calling.md`](../../docs/integrations/function-calling.md).

**Generated class names.** The receipt's `verification.results` gained a typed variant
(`connector_read`, with #800). In `levyrail.schemas` the name `ActionReceiptV1VerificationResultsOption3`
now means that variant, and the open fallback (a check the document does not name yet, evidence
`dict[str, Any]`) moved to `...Option6` (`Option4` is the typed on-chain payment variant and `Option5` a result
with no evidence). Code that imported `...Option3` still imports, but gets a
different, stricter type. Do not import a numbered name in your own code: the numbers are generated,
are not part of the contract and move when a variant is added.

## Handling answers and errors

With `LEVYRAIL_API_KEY` and `LEVYRAIL_BASE_URL` set as above, one proposal and the two errors to catch:

```python
import os
from datetime import datetime, timedelta, timezone

from levyrail import Client, LevyrailError, LevyrailNetworkError

# the key decides the tenant
client = Client(api_key=os.environ["LEVYRAIL_API_KEY"], base_url=os.environ["LEVYRAIL_BASE_URL"])
try:
    action = client.actions.propose(
        {
            "type": "http.request",
            "payload": {
                "method": "POST",
                "url": "https://api.example.com/v1/orders",
                "summary": "Create order",
            },
            "estimate": {"amount_micros": "250000", "currency": "USD"},  # a string, never a float
            # now < expires_at <= now + 7 days (spec 4.1)
            "expires_at": (datetime.now(timezone.utc) + timedelta(days=1)).strftime(
                "%Y-%m-%dT%H:%M:%S.000Z"
            ),
        }
    )
    print(action["policy"]["decision"])  # ALLOW, REQUIRE_APPROVAL or DENY
except LevyrailError as e:  # an answer: branch on e.code, never on the message
    print(e.code, e.retryable, e.outcome_unknown, e.remediation)
except LevyrailNetworkError as e:  # no answer
    print(e.timed_out, e.outcome_unknown, e.idempotency_key)
```

A problem's own members come with it: `scope` of a `kill_switch_active`, and `limit` and `held` of a
`wallet_limit_exceeded` (`held` only for `per_day` or `per_month`, a decimal string of atomic units:
`int(e.held)`), and `reason` of a `not_undoable` (why the action cannot be undone).

Answers are plain `dict`s; amounts are strings of micro-units, and a number with a fraction (the
contract has none) is read as a `Decimal`, never a `float`.

## What it resends, and what it never does

- Any `GET` is resent after a network error, a timeout, a problem with `retryable: true` or a gateway
  429/502/503/504 with no problem body.
- A call that creates (`actions.propose`, `actions.issue_execution_token`, `actions.report_result`,
  `actions.undo`, `verifications.create` and `client.verify`) carries an `Idempotency-Key` (made for you, or `idempotency_key=`), the **same** on every attempt.
- A call that changes state and has no key (`cancel`, `decide`, `resolve_unknown`, `policy.publish`, `policy.put`,
  `kill_switch.set`, `anomaly.set_settings`) is **never** resent.
- **No answer is an unknown outcome**: after a network error or a timeout of a call that changes
  state, `outcome_unknown` is `True`. The same holds for a gateway's 5xx, 408 or 499 or a final 1xx (an answer that is not the API's problem document), a 5xx of the API other than
  `cms_unavailable` and `kill_switch_busy`, and a success the SDK cannot read. Resend a create **with
  the key the error hands back** (`idempotency_key=e.idempotency_key`) and the same body; settle any
  other call by reading, not by repeating it. Once an attempt got no answer, a later answered one does
  not make the outcome known.
- A 2xx answer (a 202, an `UNKNOWN` execution) is returned as it is; an empty one only for a 204.
- It waits at least `Retry-After` (seconds or an HTTP date); a longer wait than `max_wait_ms` is left to
  you (`e.retry_after_seconds`), and one it cannot read ends the retrying.
- It never follows a redirect (code `unexpected_redirect`), refuses an id that is not a UUID before
  sending (a plain `ValueError`, not a `LevyrailError`), makes `client.actions.list_all` raise `invalid_response` at a repeated or empty cursor or at a page that is not a page, answers `invalid_response` to a 2xx that is not an object (no route of the API answers a list), and does not read an
  answer over 1 MiB (an evidence pack: 25 MiB). Only an `application/problem+json` answer is taken for the API's own.

The tests run the shared cases of `tests/contract/vectors/retry.json` and `retry-after.json`, and the
sample workflow against the mock (skipped without node and pnpm, never in CI).

## Options

`Client(api_key=, base_url="https://api.levyrail.com", max_retries=2, max_wait_ms=10_000, timeout_ms=30_000)`:
`max_retries` is a whole number from 0 to 10, the two times are milliseconds up to one day
(`timeout_ms` at least 1); anything else raises `ValueError`. The key goes to `base_url` with every
request, so it must be `https://` (or `http://` to `localhost`, `127.0.0.1` or `[::1]`) with no user
name, query or fragment. The key is never in an error or a `repr`.
Three more options are for tests: `now` (a clock), `new_idempotency_key` (makes the key of a create) and
`sleep` (waits between attempts).

Two things you might not expect:

- `LevyrailError` (the API answered) and `LevyrailNetworkError` (no usable answer) have **no common
  base class**, as in the TypeScript SDK: a handler for "the API said no" must not also swallow "we do
  not know whether it happened". Catch both when you mean both.
- It uses the standard library's `http.client`, which **ignores** `HTTPS_PROXY`/`HTTP_PROXY`. Behind a
  proxy, set up the route at network level (or tell us in an issue); the key is never sent anywhere but
  `base_url`.

**The public receipt.** `levyrail.get_public_receipt(public_id, base_url=..., timeout_ms=...,
max_retries=..., max_wait_ms=...)` reads `GET /public/receipts/{public_id}` (spec §6.6): the receipt a
person chose to publish, for anyone who has the link. It takes **no key and no client**, and the
request carries no `Authorization` header. The id is 22 characters of base64url, the last one of `A`, `Q`, `g` or `w` (128 bits); anything else is a
`ValueError` before a request is made. It is retried as every read is; a `404` (`not_found`) is the
same for an id that was never public, was withdrawn or is no longer eligible, and is not retried.

## Confirmations

_An API release from before these routes answers `404` (spec §6.6j)._

`client.actions.confirmations(action_id)` and `client.get_verification_confirmations(verification_id)` list
which side (`agency` or `client`) confirmed a receipt. `data` has every confirmation and withdrawal,
oldest first, with its signatures once signed. `state` says for each confirmation whether it is `active`
or `withdrawn`. No person and no address is in the answer.

- **A confirmation is a person's statement that they have seen the receipt.** It is not that person's
  signature, and it verifies nothing: the receipt's own verdict does.
- **Read `state`, not the signature.** A withdrawn confirmation still has a valid signature.
- **`active` means not withdrawn, not current.** A confirmation is of the `receipt_version` on its row.
  Show an action's receipt as confirmed only when that equals the receipt's
  `signatures[0]["receipt_version"]` and the receipt's `unsigned_reason` is `None`: with any other reason,
  or neither field, the content shown is not the signed version. A verification has one version, `1`.
- **`"as": "client"` means** "Confirmed through a link sent to the address the agency registered for the
  client", and no more. When a withdrawal has `address_changed_since_confirmation` true, the
  address was changed after the confirmation: show that too.
- **No API key can confirm.** The agency confirms in the dashboard, and the client through the link.

## The evidence pack

_An API release from before these routes answers `404` (spec §6.6i)._

`client.actions.evidence_pack(action_id)`, `client.get_verification_evidence_pack(verification_id)`
and, for a published receipt and with no key, `levyrail.get_public_evidence_pack(public_id, ...)`
(the options of `get_public_receipt`) give the pack's ZIP as `bytes`, exactly as the API sent it.
Keep those bytes: a pack that is unzipped and zipped again is another file. **Nothing in the pack is
checked by the download.** A pack over 25 MiB is not built (`413 pack_too_large`). An answer that is not
an `application/zip` file is an `invalid_response` error; one that is cut off, or whose end cannot be
known (an answer with two different `Content-Length` values too, as RFC 9110 §8.6 and RFC 9112 §6.3 say), is a
`LevyrailNetworkError`: never bytes. `timeout_ms` (30 seconds by default) covers the whole
download, and a retry starts again from the first byte: raise it for large packs or a slow line.

## The signed receipt payload (off-line)

A signed receipt (ADR-018) is a JWS over the JCS form (RFC 8785) of a small payload. The
canonicalizer and the payload check need no crypto library; checking the signature itself
(`verify_receipt` and the other signature verifiers) needs the optional extra: `pip install "levyrail[verify]"` (`cryptography`); until the package is
published, `pip install "./sdks/python[verify]"` from the repository.

Save the public keys, read a receipt and check it:

```py
import json
import os
import urllib.request

from levyrail import Client, verify_receipt_signatures

origin = os.environ["LEVYRAIL_BASE_URL"]
with urllib.request.urlopen(f"{origin}/.well-known/levyrail-receipt-keys.json") as answer:
    jwks = json.load(answer)  # keep a copy: the check itself needs no network

client = Client(api_key=os.environ["LEVYRAIL_API_KEY"], base_url=origin)
receipt = client.actions.receipt("<action id>")
# expected_issuer: the origin you trust; without it, https://api.levyrail.com
print(verify_receipt_signatures(receipt, jwks, expected_issuer=origin).result)
```

`valid` means the compared fields are the signed ones; `unsigned` that nothing is signed yet. Against any
host but production, leaving out `expected_issuer` gives `wrong_issuer`. One JWS alone is
`receipt["signatures"][0]["jws"]`, and a verification's is
`client.get_verification(...)["signature"]["jws"]`. The mock serves no keys, so this needs a real API.

- `levyrail.canonicalize(value)` returns the JCS text of a JSON value (`canonical_bytes` gives its
  UTF-8 bytes): keys in UTF-16 order, numbers as ECMAScript writes them, no spaces. It raises
  `CanonicalizeError` (a `ValueError`) for what JCS has no form for: NaN and infinities, lone
  surrogates, non-string keys, types other than `dict`, `list`, `str`, numbers, `bool` and `None`,
  and nesting deeper than 64. An integer beyond 2^53 is written as JavaScript would write that
  number, so it can lose digits, as it does there.
- `levyrail.check_signed_receipt_payload(value)` checks a decoded payload against
  `levyrail.signed_receipt.v1` or `.v2` (v2 adds `undoes`) and returns a `PayloadCheck`: `ok`, and
  either the `payload` or the JSON `path` and the `problem` of the first fault. It checks shape only
  and says nothing about who signed it.

- `levyrail.verify_receipt(jws, jwks, expected_issuer=...)` checks one compact JWS off-line
  against a JWKS you hold (a saved copy of `GET /.well-known/levyrail-receipt-keys.json`, passed as
  the parsed JSON object: passing the file's text gives `unknown_kid`, not an error); it never
  fetches a key; a JWKS key that lists a private member `d`, a `use` other than `sig` or `key_ops`
  other than exactly `["verify"]` is treated as absent (`unknown_kid`; the same for verification
  receipts and the receipts in an evidence pack). A key listed ahead of its use is absent too until its
  `activated_at`, by your clock (five minutes of difference allowed; a revoked key stays revoked); the same saved JWKS works from then on. `expected_issuer` defaults to `levyrail.LEVYRAIL_ISSUER`
  (`https://api.levyrail.com`, also when `None`); the JWKS's `issuer` and the payload's `iss` must
  both equal it. It returns a frozen `SignatureVerdict`: `result` (`valid`, `valid_key_retired`,
  `key_revoked`, `unknown_kid`, `invalid_signature`, `malformed` or `wrong_issuer`), the header's
  `kid` once readable, the `payload` only for `valid` and `valid_key_retired`, and for
  `key_revoked` and `wrong_issuer` an `untrusted_payload` that must never be shown as signed. Bad
  input is a result, never an exception; without `cryptography` installed the call raises
  `ImportError`, and `import levyrail` still works. A `cryptography` whose OpenSSL lacks Ed25519
  raises its `UnsupportedAlgorithm`, as the TypeScript SDK throws without Web Crypto Ed25519. On
  Python before 3.12, `kid` may be None for a header nested beyond about 1000 levels; the result
  is `malformed` either way. It takes no expected action id, unlike the verifiers of the other
  kinds: a receipt validly signed for another action passes too (`valid` or `valid_key_retired`),
  so compare `payload["action_id"]` (a lowercase UUID string) with the id you asked for before you
  show it as the proof of that action.
- `levyrail.verify_verification_receipt(jws, jwks, expected_verification_id=..., expected_issuer=...)`
  is the same check for the receipt of a verification (ADR-032 §3.6: schema
  `levyrail.verification_receipt.v1`, header type `levyrail-verification+jws`). It is its own entry
  point, never one call for both kinds: an action receipt's JWS is `malformed` here at the header,
  and a verification receipt's JWS is `malformed` in `verify_receipt`. `expected_verification_id`
  is required and must be a `str` (anything else raises `TypeError`): a receipt that is validly
  signed but for another verification is `malformed`, never `valid`. The results, the keys and the issuer are as for `verify_receipt`. The payload has
  exactly its 18 keys, and every value is a string or `null` apart from the `checks` list; it holds no `policy`, `approval`,
  `execution` or `cost`, because Levyrail ran and approved nothing. It runs the shared cases of
  `tests/contract/fixtures/verification-receipts/jws.json`, the same file the TypeScript SDK runs.

- `levyrail.verify_confirmation(jws, jwks, expected_confirmation_id=..., expected_issuer=...)`
  checks the JWS of a confirmation (ADR-034 §3.3: schema `levyrail.confirmation.v1`, header type
  `levyrail-confirmation+jws`): a person's statement that they saw a receipt, recorded and signed
  by Levyrail. It is its own entry point; every other kind's JWS is `malformed` here at the header,
  and a confirmation's JWS is `malformed` in the other verifiers. `expected_confirmation_id` is
  required and must be a `str`. The results, the keys and the issuer are as for `verify_receipt`.
  The answer always has `status_not_checked` true: a lone JWS cannot show that a later withdrawal
  exists (its `withdraws` names the confirmation it withdraws), so `valid` is never "still
  confirmed"; read the receipt's live list or a newer pack. It is not tied to the receipt you hold:
  before you show it beside one, compare `receipt_kind`, `receipt_id`, `receipt_version` and
  `receipt_payload_sha256` (the SHA-256 of the payload bytes of that receipt's own verified JWS). A
  `valid` row may be a withdrawal (`withdraws` set), which confirms nothing. It is not that
  person's signature and holds no name, address or id of theirs. Needs the `verify` extra.

- `levyrail.verify_evidence_pack(pack, jwks, ...)` checks an evidence pack off-line (ADR-034 §4.2),
  from the bytes you downloaded and for the receipt you expect (`expected_kind`,
  `expected_receipt_id`; `expected_issuer` as for `verify_receipt`). The ZIP is read as every reader reads it (25 MiB; the end
  record, the central directory and each local header agree, the entries tile the file with no
  byte before, between or after them, no path that
  leaves it, no link, no ZIP64, no extra field over 256 bytes); `manifest.json` must be in its exact form; `manifest.jws` must verify with a key of
  `jwks`, a key set from outside the pack (never the pack's own `jwks.json`) and sign this very
  list; every listed file must be present and exact, and no other, except a withheld snapshot (a null size and hash), which must be absent (a file is read only if it is
  listed and its header size is the listed size, and then its data must be exactly its sizes and CRC, or the pack is `malformed`; any other
  file is `file_mismatch`, whether or not its data is damaged). `result` is the first failing
  step: `malformed`, a signature result (`unknown_kid`, `invalid_signature`, `wrong_issuer`,
  `key_revoked`), `manifest_mismatch`, `file_mismatch`, then `unsigned` (no `manifest.jws`: never a
  pass), `valid` or `valid_key_retired`. A pass says only that Levyrail's key signed this list and
  the files are the listed ones: it does not check the receipt, its anchors or the timestamp
  token inside, it does not date the list, and it does not show that the list is the latest (an
  older pack, before a confirmation or its withdrawal, still verifies; read the live receipt for
  the current state). Needs the `verify` extra.

- `levyrail.verify_evidence_pack_proofs(pack, jwks, ...)` takes the same arguments, runs
  `verify_evidence_pack` and then, for a pack whose list holds (`valid`,
  `valid_key_retired` or `unsigned`), reads the pack's own proofs, each with its own result: one
  `verify_receipt` (or `verify_verification_receipt`) result per line of `receipt.jws`, where a
  signature for another receipt is `malformed`, and each anchor entry of
  `anchors/<period>.json`, by its own schema (ADR-023 §4.1 as amended: receipt, verification or
  confirmation), against the JWS of the pack whose kind and labels it names (`kid` and
  `receipt_version`; `kid`; `confirmation_id` and `kid`): `included` when its leaf-to-root path
  (ADR-023 §4.2) proves that line and its period and root are the file's and `anchors/<period>.root`'s,
  else `not_included`, `period_mismatch`, `root_mismatch` or `no_root`. An entry that names no JWS
  of the pack (another kind's schema, labels no line has, or a `confirmation_id` with no file) is
  `malformed`; `signature_not_valid` when it proves a line whose signature (or confirmation
  verdict) does not hold; a confirmation entry carries its `confirmation_id` and the line it
  includes. An entry that is not an entry of its schema is `malformed`, whatever else the pack
  holds. `not_checked` is an entry that may belong to a JWS that was not read here and proves none
  that was: a verification's entry in a pack that holds a `rechecks/<id>/receipt.jws` (a re-check
  is a verification signed by the same key, so its entry names the same `kid`; a folder of
  re-checks with no JWS leaves nothing unread), and an entry of a JWS file that is over a bound or is not ASCII text (one bad line, nothing checked against it).
  Never a pass. Two equal lines are one leaf. An anchor file is read as `JSON.parse` reads it
  (`NaN` or a repeated key: the whole file is `malformed`; a number too long to be an integer
  spoils its entry only). Bounds over the whole pack (ADR-034 §4.2, amended 25/12/2026, the same as the TypeScript verifier's): 4 MiB of
  JWS files and 4 MiB of anchor files, and 2000 units of work each for the lines of the JWS files,
  the entries of the anchor files and the proofs tried. A JWS file past them is one `malformed`
  line, an anchor file past them (or with over 1000 entries, or over 10 000 objects and arrays) is
  one `too_many` entry, and an entry that needs more proofs than are left is `too_many`. `not_checked` lists, sorted, the files of the pack's list that are in the ZIP (a withheld snapshot is not) whose content nothing here checked, or not all of it (`receipt.json`, `jwks.json`, timestamp tokens, evidence, re-checks, the summary, a file over a bound, a JWS file that is not ASCII, an anchor file with an entry that was not checked, a period's `.root` that no entry used): a pack that holds is not a pack whose every file was read. On Python 3.11 and
  earlier an entry nested over about 1000 levels spoils its whole file as `malformed`, not only itself
  (on 3.12 and 3.13 the same happens at about 9 990 levels). Such a file is then not in `not_checked`, and its period's `.root` may be. An anchor never
  turns an invalid signature into a valid one. The
  timestamp token (`.tst`) is not read: give it to the EU DSS validator (ADR-034 §4.4). Each
  line of a `confirmations/<uuid>.jws` (a re-signing adds a line, as in `receipt.jws`) gets its own
  `PackConfirmationCheck` with a `line` number and a `verify_confirmation` result for the id in the
  file's name and the receipt the pack is for (a confirmation of another receipt is `malformed`),
  with `status_not_checked` true and `receipt_match`: whether it names the version and payload hash of a
  signature of `receipt.jws` that verifies (`None` when it cannot be said). A confirmation file shares the 2000
  lines of all the JWS files (`receipt.jws` first, then the confirmations by name): one that does not
  fit in what is left is one `malformed` check. A withdrawal is read from
  `payload["withdraws"]` across the pack's confirmations, which this check does not do for you.

- `levyrail.verify_receipt_signatures(receipt, jwks, expected_issuer=...)` gives the verdict of a
  whole receipt (ADR-018 §6) from its `signatures[]`: each entry is verified, the newest version
  decides, and its payload is compared with the receipt shown. It returns a frozen
  `ReceiptVerdict`: `result` (`unsigned`, a `verify_receipt` result, `payload_mismatch` or
  `older_version_signed`), the deciding `receipt_version`, the receipt's `unsigned_reason`, and
  where they apply `signed_result`, `payload`, `fields` (what differs), `kid` and
  `earlier_revoked`. `valid` covers only the compared fields: show nothing else on the receipt
  (cost, approval, the evidence link) as signed, and a host as signed only from
  `payload["target"]`. Bad input is a result, never an exception.
- `levyrail.compare_receipt(payload, receipt, fixed_only=False)` is that compare alone, for a
  payload you hold already; `levyrail.instant_ms(t)` reads an RFC 3339 time as whole
  milliseconds, as the compare does.

The receipt functions run the shared cases of `tests/contract/fixtures/signed-receipts/`
(`canonicalize.json`, `payloads.json`, `jws.json`, `receipts.json`), the same files the TypeScript
SDK runs, so the two give the same answers; the verification receipts, confirmations and evidence packs
run those of `verification-receipts/`, `confirmations/` and `evidence-packs/` in the same directory.

## Checking a webhook

`verify_webhook(headers, body, secrets)` checks a webhook from Levyrail (ADR-028; spec §4.19),
signed as Standard Webhooks: the `webhook-timestamp` must be within 5 minutes of your clock (`now=`
takes Unix seconds), one `v1` signature of `webhook-signature` must match one of `secrets` (the
endpoint's `whsec_…`; give two while you replace an endpoint), and the body must be a
`levyrail.webhook.v1` event whose `id` is the `webhook-id`. Pass the raw bytes or text you received,
never a re-serialised object.

It returns a `WebhookCheck`: `ok` with `id`, `timestamp` and `event`, or not `ok` with a `reason`
(`missing_headers`, `bad_timestamp`, `timestamp_out_of_tolerance`, `no_matching_signature` or
`bad_body`). It raises `ValueError` only for no secret, a malformed secret, or a `tolerance_seconds` that is not a whole number of seconds, 0 or more. Drop a repeat by `id`, order by
`event["occurred_at"]`, and read the action with your own key when you need its state: a webhook is
a notification, never evidence, and can arrive late, twice or not at all. It runs the shared cases
of `tests/contract/fixtures/webhooks/vectors.json`, as the TypeScript SDK does.

## Checking an anchor proof (off-line)

`levyrail.verify_anchor_proof(jws, anchor, kind="receipt")` checks one entry of a receipt's `anchors[]` (ADR-023
§4.2): that the JWS, with the entry's secret `salt`, is a leaf of the RFC 9162 Merkle tree whose
`root` the entry names. It returns a frozen `AnchorProofVerdict`: `result` (`included`,
`not_included`, `label_mismatch` or `malformed`) and, for `included`, `root`, `period` and
`tree_size`. `kind` (`"receipt"`, `"verification"` or `"confirmation"`) names the JWS and so the schema the
entry must have: an entry of another schema is `malformed`. An entry may carry the day's `timestamp` (ADR-035 §3.4: `status` `pending`, `stamped` or `failed`, with `gen_time`, `tsa` and `token_sha256` set exactly when stamped); it is read in the contract's closed form, any other form is `malformed`, and it never changes whether a proof is `included`: the token itself is not checked here. Standard library only; bad input is a result, never an exception. It does not check
the signature (use `verify_receipt`) and reads no chain: an anchor shows only that the JWS existed
by the block's time once you have also checked the transaction on chain, and it never turns an
invalid signature into a valid one. `leaf_hash` and `root_from_inclusion_path` are the RFC 9162
functions it uses, and `tree_hash` and `inclusion_path` are the counterparts that build a root and a proof path. It runs the shared cases of
`tests/contract/fixtures/receipt-anchors/anchors.json`, the same file the TypeScript SDK runs.
Receipts carry `anchors[]` only once anchoring runs on production.

## Checking an anchor on chain

`levyrail.check_anchor_on_chain(anchor, chain_entry, rpc_url=..., expected_anchor_address=...,
from_=..., until=None)` reads one entry of `anchor["chains"]` from a JSON-RPC endpoint you choose
(ADR-023 §4.2) and checks, in order, that the transaction exists and is final, that the anchor
address you trust sent it in a block inside that address's window (RFC 3339 times), that its data
is exactly the record of the entry (`evm_anchor_data` on Base, `solana_anchor_memo` on Solana) and
that it succeeded. On Base the record may be followed by exactly one ERC-8021 suffix that ends the
data (ADR-035 §5); anything else after it is `wrong_data`. It returns a frozen `AnchorChainVerdict`: `result` (`anchored`, `not_found`,
`not_final`, `wrong_sender`, `wrong_data`, `failed_tx` or `source_error`), and for `anchored` the
`block_time` and `block`. It only reads, follows no redirect, never takes a URL from the receipt,
and raises `TypeError` only for arguments out of form. `post` replaces the HTTP call; `timeout` is
in seconds. The TypeScript SDK's `checkAnchorOnChain` gives the same results.

## Anchors of a whole receipt

`levyrail.verify_receipt_anchors(receipt, jwks, expected_issuer=..., chains=...)` runs both checks
above for every signature of a receipt (ADR-023 §4.2). `chains` maps a CAIP-2 id to an
`AnchorChainTrust(rpc_url, addresses)`, each address a `TrustedAnchorAddress(address, from_,
until)`; a chain you leave out is `not_checked`. For each signature it gives its own result, the
proof, each chain's result and `existed_by`: the earliest block time of an anchor checked on chain
for the same payload signed by a signature that checks out. A `key_revoked` signature is raised to
`key_revoked_anchored_before` only when an anchored block over the same payload, from a signature
whose key was trusted at that block, is before the key's `untrusted_from` in the JWKS (never for a
key without one, or without `revoked_at`). Do not derive the raise from `existed_by` yourself: it
can come from an anchor under a key already untrusted. An anchor never makes an invalid signature
valid. Pass the
result as `verify_receipt_signatures(receipt, jwks, expected_issuer=..., anchors=...)` to use it in
the receipt verdict; anchors made for another receipt or JWKS, or a copy of the result, raise
`TypeError`. Without `anchors` the verdict is unchanged. The TypeScript SDK's
`verifyReceiptAnchors` gives the same results.

## Checks

There is no `dev` extra. Install the tools CI uses first (versions as in `.github/workflows/ci.yml`):

```sh
python -m pip install pytest==9.2.0 coverage==7.16.2 mypy==2.4.1 ruff==0.17.6 cryptography==50.0.1
```

```sh
cd sdks/python && ruff check . && ruff format --check . && mypy && coverage run -m pytest -q && coverage report
```
