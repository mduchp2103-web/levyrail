# Levyrail TypeScript SDK (`@levyrail/sdk`)

```sh
npm install @levyrail/sdk
```

Typed calls of the public v1 API ([`docs/api-spec-v1.md`](https://github.com/mduchp2103-web/levyrail/blob/main/docs/api-spec-v1.md)) with the retry rule of §1.8.
It has no runtime dependency, and needs an ES module project (`"type": "module"`) and Node.js 20 or later (22 or later
for the signature checks below). The types are generated from [`apps/api/openapi.json`](https://github.com/mduchp2103-web/levyrail/blob/main/apps/api/openapi.json).
Apache License 2.0 (see `LICENSE` and `NOTICE`). If npm does not find the package, its first release is not out yet:
[build it from the repository](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/npm-packages.md).

## First check: a write you made yourself (no policy, no approval)

`client.verify(body)` (spec §4.20) asks Levyrail to read the source after your agent wrote there with its
own tools, and `client.getVerification(id)` reads the answer again.

```ts
import { createClient } from "@levyrail/sdk";

const client = createClient({
  apiKey: process.env.LEVYRAIL_API_KEY!, // an agent key, not a sandbox one
  baseUrl: process.env.LEVYRAIL_BASE_URL!,
});
const since = new Date(Date.now() - 60_000).toISOString(); // a minute before the write
const page = await notion.pages.create({ parent: { page_id: parentId }, properties }); // your own call

const v = await client.verify({
  type: "notion.create_page",
  expected: { parent: { page_id: parentId }, title: "Launch notes" }, // the id in lower case, with dashes
  object: { id: page.id },
  since,
  tier: "lite",
  wait: "sync", // waits up to 10 seconds for the verdict
});
console.log(v.verdict, v.failed); // VERIFIED null, or MISMATCH title: the place that differs
```

- **Before the first call,** connect Notion in the dashboard under Connections, with read-only access. A
  Shopify store is connected [through the API](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/connectors.md#connect-your-read-only-key) for now.
  You need no policy, approval or budget for this.
- **What can be checked today, and what `expected` holds for each type,** is in the description of `verify` in
  `TOOL_INPUTS.verify`, which this package exports ([source](https://github.com/mduchp2103-web/levyrail/blob/main/packages/sdk-ts/src/tool-inputs.ts)). A type that is not there is `type_not_verifiable`. An `expected` that
  does not fit its type is `invalid_payload`, and `error.detail` names what is wrong, such as `invalid_parent`.
- **Only `verdict: "VERIFIED"` means it happened as claimed.** After any other answer, do not repeat the
  write: `MISMATCH`, `NOT_FOUND`, `PENDING` and `UNVERIFIABLE` are answers, not errors.
- **The receipt is on the dashboard** at `https://<your dashboard>/v/<verification_id>`, with the public link and
  the evidence pack.
- **`state: "reading"` (a `202`) has no verdict yet:** read it again with `getVerification`.
- **It is a write call with a key,** so the rules of [What it resends](#what-it-resends-and-what-it-never-does) hold. After an unknown outcome, resend with the
  same `idempotencyKey`.

[Verify after every write tool](#verify-after-every-write-tool) does this for an agent's tools.

## Quickstart: propose, approve, run, report (against the local mock)

In a clone of the repository:

```sh
pnpm install
pnpm exec tsx tests/contract/mock/cli.ts      # prints the URL and an agent key and a human key
LEVYRAIL_BASE_URL=<url> LEVYRAIL_API_KEY=<agent key> LEVYRAIL_HUMAN_KEY=<human key> \
  pnpm exec tsx packages/sdk-ts/examples/quickstart.ts
```

[`examples/quickstart.ts`](https://github.com/mduchp2103-web/levyrail/blob/main/packages/sdk-ts/examples/quickstart.ts) proposes an action, has a person approve it,
takes the execution token, reports the result and reads the receipt. The mock is a strict stand-in
that only answers what the frozen contract allows; it is **not** the API (one org, in memory, no
real policy language). Against a real deployment, point `LEVYRAIL_BASE_URL` at it and use its keys.

[`examples/stripe-refund.ts`](https://github.com/mduchp2103-web/levyrail/blob/main/packages/sdk-ts/examples/stripe-refund.ts) is the same flow for a connector action
(`stripe.refund`): the receipt shows the read Levyrail made of the refund
([`docs/integrations/connectors.md`](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/connectors.md)). Run it with
`LEVYRAIL_MOCK=1` against the mock.

```ts
import { createClient, LevyrailError, LevyrailNetworkError } from "@levyrail/sdk";

const client = createClient({ apiKey: process.env.LEVYRAIL_API_KEY!, baseUrl }); // the key decides the tenant

try {
  const action = await client.actions.propose({
    type: "http.request",
    payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
    estimate: { amount_micros: "250000", currency: "USD" }, // a string, never a number
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  console.log(action.policy.decision); // ALLOW, REQUIRE_APPROVAL or DENY
} catch (e) {
  // either error can say the call may have been done: check `outcomeUnknown` on both
  if (e instanceof LevyrailError)
    console.log(e.code, e.retryable, e.outcomeUnknown, e.remediation); // an answer
  else if (e instanceof LevyrailNetworkError) console.log(e.timedOut, e.outcomeUnknown); // no answer
}
```

A problem's own members come with it: `scope` of a `kill_switch_active`, and `limit` and `held` of a
`wallet_limit_exceeded` (`held` only for `per_day` or `per_month`, a decimal string of atomic units:
`BigInt(e.held)`), and `reason` of a `not_undoable` (why the action cannot be undone).

## What it resends, and what it never does

- Any `GET` is resent after a network error, a timeout, a problem with `retryable: true` or a gateway
  429/502/503/504 with no problem body.
- A call that creates (`actions.propose`, `actions.undo`, `actions.issueExecutionToken`,
  `actions.reportResult`, `verify`) carries an `Idempotency-Key` (made for you, or
  `{ idempotencyKey }`), the **same** on every attempt, so a resend is safe.
- A call that changes state and has no key (`cancel`, `decide`, `resolveUnknown`, `policy.publish`,
  `policy.put`, `killSwitch.set`, `anomaly.setSettings`) is **never** resent.
- **No answer is an unknown outcome**: after a network error or a timeout of a call that changes
  state, `outcomeUnknown` is `true`, because the server may have done it. The same holds for an answer
  that is not the API's own (a gateway's 5xx, 408 or 499), a 5xx of the API that does not say "nothing was
  written", and a success the SDK cannot read. If the call carried a key, the error hands it back as
  `idempotencyKey`: resend **with that key** (`actions.propose(body, { idempotencyKey: e.idempotencyKey })`)
  and the same body, and the server answers with what it already did (another body under the same key is
  `409 idempotency_key_mismatch`). A call with no key is settled by reading, not by
  repeating it. If any attempt of a call got no answer, a later answered attempt does not make the
  outcome known.
- A 2xx answer (a 202, an `UNKNOWN` execution) is returned as it is, never turned into an error.
- It waits at least `Retry-After` (seconds or an HTTP date); a longer wait than `maxWaitMs` (a daily
  quota asks for hours) is left to you (`error.retryAfterSeconds`). A `Retry-After` it cannot read ends
  the retrying.
- It never follows a redirect (`LevyrailError`, code `unexpected_redirect`), refuses an id that is not
  a UUID before sending, makes `listAll` throw `invalid_response` at a repeated or empty cursor, and does not read an answer over
  1 MiB (an evidence pack: 25 MiB).
- `actions.listAll` reads at most 1,000 pages. If the list goes on after them, it hands over all that they held and then throws
  `LevyrailError` with the code `page_limit_reached`: a loop that ends without an error has seen the whole list. To read more, pass
  a larger limit: `listAll(query, { maxPages: 5000 })`.

`tests/contract/vectors/retry.json` lists every case of the retry rule and `retry-after.json` how
the header is read; the Python SDK ([`sdks/python`](https://github.com/mduchp2103-web/levyrail/blob/main/sdks/python/README.md)) passes the same ones.

## Options

`createClient({ apiKey, baseUrl, fetch, maxRetries = 2, maxWaitMs = 10_000, timeoutMs = 30_000 })`:
`maxRetries` is a whole number from 0 to 10, the two times are numbers of milliseconds up to one day
(`timeoutMs` at least 1); anything else throws a `TypeError`. The API key goes to `baseUrl` with every
request, so `baseUrl` must be `https://` (or `http://` to `localhost`, `127.0.0.1` or `[::1]`) with no
user name, query or fragment.

## The public receipt

`getPublicReceipt(publicId, { baseUrl, fetch, maxRetries, maxWaitMs, timeoutMs })` reads
`GET /public/receipts/{public_id}` (spec §6.6): the receipt a person chose to publish, for anyone who
has the link. It takes **no key and no client**, and the request carries no credential (no
`Authorization`, no cookie). The id is 22 characters of base64url; anything else throws a `TypeError`
before a request is made. It is retried as every read is; a `404` (`not_found`) is the same for an
id that was never public, was withdrawn or is no longer eligible, and is not retried.

## Confirmations

_An API release from before these routes answers `404` (spec §6.6j)._

`client.actions.confirmations(actionId)` and `client.getVerificationConfirmations(verificationId)` list
which side (`agency` or `client`) confirmed a receipt. `data` has every confirmation and withdrawal,
oldest first, with its signatures once signed. `state` says for each confirmation whether it is `active`
or `withdrawn`. No person and no address is in the answer.

- **A confirmation is a person's statement that they have seen the receipt.** It is not that person's
  signature, and it verifies nothing: the receipt's own verdict does.
- **Read `state`, not the signature.** A withdrawn confirmation still has a valid signature.
- **`active` means not withdrawn, not current.** A confirmation is of the `receipt_version` on its row.
  Show an action's receipt as confirmed only when that equals the receipt's
  `signatures[0].receipt_version` and the receipt's `unsigned_reason` is `null`: with any other reason,
  or neither field, the content shown is not the signed version. A verification has one version, `1`.
- **`as: "client"` means** "Confirmed through a link sent to the address the agency registered for the
  client", and no more. When a withdrawal has `address_changed_since_confirmation: true`, the
  address was changed after the confirmation: show that too.
- **No API key can confirm.** The agency confirms in the dashboard, and the client through the link.

## The evidence pack

_An API release from before these routes answers `404` (spec §6.6i)._

`client.actions.evidencePack(actionId)`, `client.getVerificationEvidencePack(verificationId)` and, for
a published receipt and with no key, `getPublicEvidencePack(publicId, options)` give the pack's ZIP as
a `Uint8Array`, byte for byte as the API sent it. Keep those bytes: a pack that is unzipped and zipped
again is another file. **Nothing in the pack is checked by the download.** A pack over 25 MiB is not
built (`413 pack_too_large`). An answer that is not an `application/zip` file, or that
has a `Content-Encoding` other than `identity`, is an `invalid_response` error, and one that is cut off is a
`LevyrailNetworkError`: never bytes. One case is not seen: an answer with
neither a length nor chunks that the connection cuts short, because `fetch` reports it as complete. A pack
cut there fails its check. In a browser, a page of another origin may not be able to see `Content-Encoding`:
an encoded answer is then not refused, and the check of the pack is what tells. `timeoutMs` (30 seconds by default) covers the
whole download, and a retry starts again from the first byte: raise it for large packs or a slow line.

## Checking a receipt signature (off-line)

`await verifyReceipt(jws, jwks, { expectedIssuer })` checks one entry of a receipt's `signatures[]`
(ADR-018 §6) against a JWKS you saved from `GET /.well-known/levyrail-receipt-keys.json`, passed as the parsed
JSON object (passing the file's text gives `unknown_kid`, not an error). It makes no
request and never follows a URL from the JWS. `expectedIssuer` defaults to `LEVYRAIL_ISSUER`
(`https://api.levyrail.com`); the JWKS's `issuer` and the payload's `iss` must both equal it.

It returns one `result`, never throws for a bad input: `valid`, `valid_key_retired`, `key_revoked`,
`unknown_kid`, `invalid_signature`, `malformed` or `wrong_issuer`. It comes with the header's `kid` once readable, and
the `payload` only for `valid` and `valid_key_retired`. For `key_revoked` and `wrong_issuer` there is an
`untrusted_payload` instead: what the JWS says, never to be shown as signed. The stricter of a key's `status` label and its timestamps wins: `revoked_at` set,
or a missing or unknown `status`, means revoked; otherwise `retired_at` set or `status` `retired`
means retired. A key is absent (`unknown_kid`) unless it is the only one with that `kid` and has
`kty` `OKP`, `crv` `Ed25519`, `alg` `EdDSA` and a canonical 32-byte `x` that is not of small order. A key listed ahead of its use is absent too until its `activated_at`, by your clock (five minutes of difference allowed; a revoked key stays revoked); the same saved JWKS works from then on. A signature says Levyrail recorded the receipt as signed; it is not
`VERIFIED` and makes no compliance, tax or legal claim.

`verifyReceipt` takes no expected action id, unlike the verifiers of the other kinds: a receipt validly signed
for another action passes too (`valid` or `valid_key_retired`). Compare `payload.action_id` (a lowercase UUID
string) with the id you asked for before you show it as the proof of that action.

`await verifyReceiptSignatures(receipt, jwks, { expectedIssuer })` gives the verdict of a whole receipt
(ADR-018 §6) from its `signatures[]`: each entry is verified, the newest version decides, and its payload
is compared with the receipt you show. `result` is `unsigned`, one of the results above,
`payload_mismatch` or `older_version_signed` (or `key_revoked_anchored_before`, only with `anchors`: see
[Anchors of a whole receipt](#anchors-of-a-whole-receipt)). Beside it are the deciding `receipt_version`,
the receipt's `unsigned_reason` and, where they apply, `kid`, `payload`, `signed_result` (the signature's
own result under `payload_mismatch` and `older_version_signed`), `fields` (what differs) and
`earlier_revoked`. `valid` and `valid_key_retired` cover only the compared fields: show nothing else on the receipt (cost,
approval, the evidence link) as signed, and a host as signed only from `payload.target`.

`compareReceipt(payload, receipt, { fixedOnly })` is that compare alone, for a payload you have already
verified. It returns `{ result: "match" }` or `{ result: "payload_mismatch", fields }`. `fixedOnly` compares
only what no later version can change: use it when the receipt's own `unsigned_reason` is
anything but `null` or absent.

`await verifyVerificationReceipt(jws, jwks, { expectedVerificationId, expectedIssuer })` is the same
check for the receipt of a verification (ADR-032 §3.6: schema `levyrail.verification_receipt.v1`,
header type `levyrail-verification+jws`) and returns the same `result`, `kid`, and `payload` or
`untrusted_payload`. It is its own entry point, never one call for both kinds: an action receipt's JWS is `malformed` here at the header, and a
verification receipt's JWS is `malformed` in `verifyReceipt`. `expectedVerificationId` is required:
without a string it **throws a `TypeError`**, unlike `verifyReceipt`; a receipt validly signed for
another verification is `malformed`, never `valid`. It runs the shared cases of
`tests/contract/fixtures/verification-receipts/jws.json`, as the Python SDK does.

`canonicalize(value)` is the RFC 8785 canonicalizer that makes the signed bytes, and
`checkSignedReceiptPayload(value)` checks a payload of `levyrail.signed_receipt.v1` or `v2`.

Needs Web Crypto Ed25519: Node 22 or later, or a current Chrome, Firefox or Safari. Without it,
`verifyReceipt` throws.

## Checking a confirmation (off-line)

`await verifyConfirmation(jws, jwks, { expectedConfirmationId, expectedIssuer })` checks the JWS of one
confirmation (ADR-034 §3.3): a person's statement that they saw a receipt, recorded and signed by
Levyrail. The results, the keys and the issuer are as for `verifyReceipt`. `expectedConfirmationId` is required, in
lower case as signed; a JWS of another confirmation is `malformed`. `valid` says that Levyrail
signed this row, and no more:

- **It may be a withdrawal.** When `payload.withdraws` is set, the row withdraws that confirmation and
  confirms nothing.
- **It is not "still confirmed".** A later withdrawal is another row, so `status_not_checked` is always
  `true`. Read the receipt's live list or a newer pack.
- **It is not tied to the receipt you hold.** Compare `receipt_kind`, `receipt_id`, `receipt_version`
  and `receipt_payload_sha256` (the SHA-256 of the payload bytes of that receipt's own verified JWS).
- **`as: "client"` does not say who clicked.** It means: confirmed through a link sent to the address
  the agency registered for the client. Whether the agency changed that address later is on the
  receipt's list, not in the JWS.
- **It is not that person's signature,** and it holds no name, address or id of theirs.

## Checking an evidence pack (off-line)

`await verifyEvidencePack(bytes, jwks, { expectedKind, expectedReceiptId, expectedIssuer })` checks
an evidence pack's ZIP, its list `manifest.json`, the signature `manifest.jws` and every file against
the list (ADR-034 §4.2), for the receipt you expect. `jwks` is the issuer's key set you saved, never
the pack's own `jwks.json`. The first step that fails is the `result`: `malformed`, a signature
result as above, `manifest_mismatch` or `file_mismatch`; then `unsigned` (nobody signed the list:
never a pass), `valid` or `valid_key_retired`. A pass says only that Levyrail's key signed this list
of files: it does not date the list or show that it is the latest, and says nothing of the receipt. The
answer names the `audience` the list claims, which is signed only when the pack passes. **Read `result`
only:** `signature` is what `manifest.jws` gave alone, so `valid` there can sign another list, or stand
beside a changed file.

`await verifyEvidencePackProofs(…)`, with the same arguments, then checks what is inside, each with a
result of its own: `signatures` (one per line of `receipt.jws`), `confirmations` (one per line) and
`anchors` (one per entry, up to the period's root file). `not_checked` names the files whose content
it did not check, `receipt.json` and the timestamp token among them. An anchor entry is checked against
the signature it names, of the receipt or of a confirmation: `included` needs both the proof and that
signature to hold. An entry that may belong to a JWS not read here, such as a re-check's, is
`not_checked`.

Neither function throws for a bad pack. Without `expectedKind` and `expectedReceiptId` (lower case, as in
the list) both throw a `TypeError`, and without Web Crypto Ed25519 both throw too.
Both read the key set while they run: pass plain JSON, and do not change it before the promise settles.

The proofs step reads at most 4 MiB and 2000 lines of JWS files over a pack, 4 MiB and 2000 entries of
anchor files (1000 entries, and 10 000 `{` and `[` characters, in one file), and tries at most 2000 proofs.
A JWS file past that, or not ASCII, is one `malformed` line, and an anchor file or entry past it one
`too_many`; `not_checked` names every such file. Within these bounds, and the 25 MiB of a pack, a
hostile one can still take ten to fifteen seconds of CPU, so check packs from strangers in a worker,
away from a thread that must answer.

## Checking a webhook

`await verifyWebhook(headers, rawBody, { secrets })` checks a webhook from Levyrail (ADR-028; spec
§4.19), signed as Standard Webhooks: the `webhook-timestamp` must be within 5 minutes of your clock,
one `v1` signature of `webhook-signature` must match one of `secrets` (the endpoint's `whsec_…`;
give two while you replace an endpoint), and the body must be a `levyrail.webhook.v1` event whose
`id` is the `webhook-id`. Pass the raw bytes or text you received, never a re-serialised object.
`headers` is a `Headers` object or a plain record.

It returns `{ ok: true, id, timestamp, event }` or `{ ok: false, reason }`, with `reason` one of
`missing_headers`, `bad_timestamp`, `timestamp_out_of_tolerance`, `no_matching_signature` or
`bad_body`, and throws only for a malformed secret. Drop a repeat by `id`, order by
`event.occurred_at`, and read the action with your own key when you need its state: a webhook is a
notification, never evidence, and can arrive late, twice or not at all. The shared cases of
`tests/contract/fixtures/webhooks/vectors.json` hold this function and the Python SDK's together.

## Checking an anchor proof (off-line)

`await verifyAnchorProof(jws, anchor)` checks one entry of a receipt's `anchors[]` (ADR-023 §4.2):
that the JWS, with the entry's secret `salt`, is a leaf of the RFC 9162 Merkle tree whose `root` the
entry names. It returns `included` (with `root`, `period` and `tree_size`), `not_included`,
`label_mismatch` (the entry's `kid` or `receipt_version` is not the JWS's) or `malformed`, and never
throws for a bad input. It does not check the signature (use `verifyReceipt`) and reads no chain:
an anchor shows only that the JWS existed by the block's time once you have also checked the
transaction on chain, and it never turns an invalid signature into a valid one. `treeHash`,
`inclusionPath` and `rootFromInclusionPath` are the RFC 9162 functions it uses. Receipts carry
`anchors[]` only once anchoring runs on production.

A verification receipt and a confirmation have entries of their own (ADR-023 §4.1). Say which one you
hold: `verifyAnchorProof(jws, anchor, { kind: "verification" })`, or `"confirmation"`. A verification's
label is `kid` alone, and a confirmation's are `confirmation_id` and `kid`. An entry of another
kind, or a JWS whose header names one, is `malformed`. Neither is anchored yet, and
`checkAnchorOnChain` reads receipt entries only.

An entry may carry `timestamp`, what Levyrail states of the day's timestamp token (ADR-035 §3.4). Only its
form is checked: one out of form makes the entry `malformed`. It is outside every signature, so a
well-formed one changes no result and proves no time.

## Checking an anchor on chain

`await checkAnchorOnChain(anchor, chainEntry, { rpcUrl, expectedAnchorAddress, from, until })`
reads one entry of `anchor.chains[]` from a JSON-RPC endpoint you choose (ADR-023 §4.2) and checks,
in order, that the transaction exists and is final, that the anchor address you trust sent it in
a block inside that address's window (`from`, `until`: RFC 3339 times), that its data is exactly
the record of the entry (`evmAnchorData` on Base, `solanaAnchorMemo` on Solana) and that it
succeeded. On Base the record may be followed by exactly one ERC-8021 suffix that ends the data
(ADR-035 §5); anything else after it is `wrong_data`. It returns `anchored` (with `block_time` and `block`), `not_found`, `not_final`,
`wrong_sender`, `wrong_data`, `failed_tx` or `source_error`. It only reads, never takes a URL from
the receipt, and throws only for options out of form.

## Anchors of a whole receipt

`await verifyReceiptAnchors(receipt, jwks, { expectedIssuer, chains })` runs both checks above for
every signature of a receipt (ADR-023 §4.2). `chains` maps a CAIP-2 id to the RPC URL you choose
and the anchor addresses you trust, each with its `from` and optional `until`; a chain you leave
out is `not_checked`. For each signature it gives its own result, the proof, each chain's result
and `existed_by`: the earliest block time of an anchor checked on chain for the same payload signed
by a signature that checks out. A `key_revoked` signature is raised to
`key_revoked_anchored_before` only when an anchored block over the same payload, from a signature
whose key was trusted at that block, is before the key's `untrusted_from` in the JWKS (never for a
key without one, or without `revoked_at`). Do not derive the raise from `existed_by` yourself: it
can come from an anchor under a key already untrusted. An anchor never makes an invalid signature
valid. Pass the result as
`verifyReceiptSignatures(receipt, jwks, { anchors })` to use it in the receipt verdict; anchors
made for another receipt or JWKS throw a `TypeError`. Without `anchors` the verdict is unchanged.

## Verify after every write tool

`createVerifyAfter(options)` is the TypeScript form of the Python SDK's `create_verify_after` (ADR-033):
after an agent's write tool runs, it asks Levyrail whether the object is really at the source, and its gate
refuses a "done" that has no verified write. The Python guide
([`VERIFY_AFTER.md`](https://github.com/mduchp2103-web/levyrail/blob/main/sdks/python/VERIFY_AFTER.md)) explains the steps and what is not live yet. The
option and method names are the same here in camel case, except:

- **A tool in the map is a plain object** (type `MappedTool`): there is no `Tool` class.
- **`after`, `gate` and `finish` return promises:** await them. There is no `aafter` or `agate`.
- **There is no `raiseIfExhausted`.** After your loop on `gate()`, throw
  `new LevyrailGateError(result)` when `result.exhausted` is `true`, or the run ends with the model's
  "done". `await run.finish()` is for streamed output: it runs the gate once, with no further round, and
  throws that error itself when a `required` gate does not pass.
- **`source` is `sdk_ts` by default.**

The framework adapters in that guide are for Python. For TypeScript there are
[`@levyrail/claude-agent-sdk`](https://github.com/mduchp2103-web/levyrail/blob/main/packages/claude-agent-sdk/README.md),
[`@levyrail/openai-agents`](https://github.com/mduchp2103-web/levyrail/blob/main/packages/openai-agents/README.md), [`@levyrail/ai-sdk`](https://github.com/mduchp2103-web/levyrail/blob/main/packages/ai-sdk/README.md) and
[`@levyrail/langchain`](https://github.com/mduchp2103-web/levyrail/blob/main/packages/langchain/README.md); with any other framework, call the core yourself.
