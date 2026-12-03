# Quickstart in TypeScript (LEV-005, BETA_SCOPE §1.4; SDK of #679)

`/start` already gives the first-run path with `curl` scripts (`docs/lev-005/screen-first-run.md`).
This spec adds the same three calls in TypeScript, next to the `curl` ones, using the SDK of C3
(`packages/sdk-ts`, `@levyrail/sdk`). No new API route, no API meaning changed: the web only
shows text. Spec first (rule 8); tests written red before the code.

## 1. Decision (founder, via the coordinator's answer on #278)

`packages/sdk-ts/README.md` says the package is **private, not published to npm**. The page says
so: "The TypeScript SDK is not on npm yet; in the closed beta you get the package from us." The
wording lives behind **one constant** (`SDK_PUBLISHED`, `false` for now), so that when
`@levyrail/sdk` is published (planned before the open beta of 22/12) the page switches to
`npm install @levyrail/sdk` by changing that one value and its test, without rewriting the page.
While the constant is `false` the page has no `npm install` line.

## 2. What the screen shows

On `/start`, under the `curl` scripts, a section **"TypeScript"** (a `<details>`, closed by default,
so the ten-minute path of `curl` keeps its place) with one `<pre>` that runs the same three steps
as the `curl` scripts:

1. propose an action (`actions.propose`) with the same `custom.hello` payload as the `curl`
   script (it names no target, so the sample touches nothing) and the estimate as a **string of
   micro-units** (hard rule 1: never a JS number);
2. after the person approved it in the dashboard: `actions.issueExecutionToken`;
3. report the result (`actions.reportResult`, `cost: { state: "unknown" }`: the page does not
   invent a cost, hard rule 7).

The snippet takes the key from `process.env.LEVYRAIL_API_KEY` (never the key itself, which stays
shown once, where it is today), and `baseUrl` from `window.location.origin`, like the `curl`
scripts. It catches `LevyrailError` and `LevyrailNetworkError`, and says in a comment that either
can mean the call may have been done: **check `outcomeUnknown`; do not resend a mutating call
blindly** (hard rule 5).

It does not show approve: approval is the person's step, done on the action page.

## 3. What it must not say

- no claim that the receipt is "verified": the text under it says the receipt stays "self-reported"
  until Levyrail has stored evidence from an independent read (hard rule 6);
- no "published" / `npm install` line while `SDK_PUBLISHED` is `false` (see §1);
- the key never appears in the snippet or in browser storage.

## 4. Tests (`apps/web/test/quickstart-ts.test.tsx`)

1. `/start` has a "TypeScript" section, closed by default; its snippet contains the page origin,
   `process.env.LEVYRAIL_API_KEY`, `actions.propose`, `issueExecutionToken`, `reportResult`.
2. After the key is created, the snippet does not contain the key's value, and nothing is written
   to `localStorage`/`sessionStorage`.
3. The estimate is written as a string (`amount_micros: "…"`), with no bare number.
4. With `SDK_PUBLISHED = false` the page says the SDK is not on npm and has no `npm install`; with
   `true` (the test passes the value in) it shows `npm install @levyrail/sdk` and not the "not on
   npm" line.
5. The snippet mentions `outcomeUnknown`, and the page contains no "Verified" word for the receipt.
6. Two tenants (hard rule 16): the origin comes from the page, not from a constant; a second
   sign-in in the same browser shows no key of the first user.
