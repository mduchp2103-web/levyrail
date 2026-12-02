# Dashboard: a request that never answers (ApiClient timeout)

Ticket: LEV-005 (dashboard). Owner: C5, `apps/web/src/api.ts`. Written before the code (hard rule
8). Found in the review of #637: `ApiClient` has no timeout, so one request that hangs keeps a
screen in "Loading…" or a button in "sending" for ever, and the person cannot tell the screen is
stuck from the server being slow.

## Behaviour

- Every request has a limit of **30 seconds** from the call to the end of the body (the answer's
  headers and its text), one value for reads and writes; `createApiClient(fetch, cookie, { timeoutMs })`
  can set another (tests, and a later per-route value if the API spec gives one).
- At the limit the request is **abandoned, not retried**: the promise rejects with `RequestTimeout`
  (a new `Error` subclass of `api.ts`, `name = "RequestTimeout"`, message = the path). The browser's
  request is aborted through an `AbortSignal` when `fetch` honours it.
- `RequestTimeout` is **not** an `ApiProblem`, so `isDefiniteRefusal` is false for it: every screen
  treats "no answer" as an unknown outcome and says so (hard rule 5: never "not applied"): decision,
  publish, keys, switches and cancel already did; this PR adds the two sign-in screens. A timed-out
  link request says "We could not confirm that the link was sent. Check your e-mail before asking for
  another one."; a timed-out verify says "We could not confirm that you are signed in. Open Levyrail
  again: if you are signed in you will see your workspace, otherwise request a new link." (the token
  may have been used: it is never called invalid or used).
  A timed-out write may have been applied or not; the page never sends it again by itself, and
  every screen that wrote reloads the state it has now (already so for decisions, publish, keys,
  switches, cancel).
- A late answer to an abandoned request is ignored: nothing is stored, no state is set, the
  scope check (`StaleResponse`) still applies first when the tenant changed meanwhile.
- A request that answers in time is not affected: same output, same errors, and the timer is
  cleared (no timer is left running after any outcome).

## Tests (`apps/web/test/api-timeout.test.ts`, fake timers)

1. A request whose `fetch` never settles rejects with `RequestTimeout` after exactly the limit
   (not before), for a read and for a write; the signal given to `fetch` is aborted.
2. A request whose headers arrive but whose body never ends (`text()` hangs) times out too.
3. An answer that arrives in time resolves as before, and no timer is pending afterwards
   (`vi.getTimerCount()` is 0), also after a problem answer and after a stale scope.
4. A late answer after the timeout changes nothing (no unhandled rejection, the rejection stays
   `RequestTimeout`).
5. `isDefiniteRefusal(new RequestTimeout(...))` is false; the write screens say "could not be
   confirmed": a decision (`ActionDetail`) and an API key create (`ApiKeys`) over a client whose
   `fetch` hangs end in their "unknown outcome" texts after the limit ("could not be confirmed" for a decision, "a key may have been created" for a key), with one request sent each.
