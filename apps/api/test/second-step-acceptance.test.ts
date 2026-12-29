// ADR-041 (customers' two-step sign-in, #2853, Proposed): the server-side acceptance list, as
// `it.todo` until C2's routes and C1's functions exist (coordinator 8178195422 item 4, C7's part).
// Each title is one assertion a route test must make; the §5 point it comes from is in brackets.
// Two organizations A and B, a person P in both, a person Q only in B; every case that touches a
// row checks the other tenant is untouched. The journey through the browser is C10's file; the
// database attacks on the tables are C14's. This file is for the routes of apps/api.
//
// When a route lands, turn its `it.todo` into an `it` in the same words; do not drop a line. A
// line that turns out wrong is changed with the reason in the commit, never deleted silently.
import { describe, it } from "vitest";

describe("ADR-041: the second step follows every first step (§2.2, §2.4)", () => {
  // [§5.1] each first step of a person with the step on ends in a ticket, never a session
  it.todo(
    "magic-link/verify for P with the step on: 200 {second_step: 'required', ticket}, no Set-Cookie of a session, no signed_in event",
  );
  it.todo(
    "sign-in-code/verify for P with the step on: the same answer as magic-link/verify, byte for byte apart from the ticket",
  );
  it.todo(
    "Google: the callback is unchanged, the page posts its token to magic-link/verify, the answer is a ticket, and no provider identity is linked",
  );
  it.todo("GitHub: as Google; a provider's own two-step check counts for nothing");
  it.todo(
    "the answer sets __Host-levyrail_second_step (HttpOnly, Secure, SameSite=Strict, Path=/, Max-Age 300) and nothing else",
  );
  it.todo(
    "a right code with the ticket and its cookie makes one session with second_step_at set and second_step_via 'app'",
  );
  it.todo(
    "P with the step off, in an account that does not require it: every first step makes a session as today",
  );
  // [§5.2, §5.17]
  it.todo(
    "no ticket in any URL, Location header, fragment or log line, across all four first steps",
  );
});

describe("ADR-041: bypasses that must fail (attack list, C7)", () => {
  it.todo(
    "an old session of P made before the step was turned on is revoked by confirm and answers 401 afterwards",
  );
  it.todo(
    "the session that called confirm stays; every other session of P, in A and in B, is revoked",
  );
  it.todo(
    "a session made by a client switch (ADR-005 §12) copies second_step_at and second_step_via, and a switch racing a revocation leaves no live session",
  );
  it.todo(
    "a ticket used as a Bearer token or as the session cookie on any other route answers 401",
  );
  it.todo(
    "a ticket of P with Q's cookie, or Q's ticket with P's cookie, answers 400 invalid_second_step",
  );
  it.todo("a ticket with no cookie, or a cookie with no ticket, answers 400 invalid_second_step");
  it.todo(
    "a second magic link or six-digit code for P while a ticket is live gives a new ticket, not a session, and the old ticket still counts tries against P's bucket",
  );
  it.todo(
    "the OAuth first step of an unknown subject for P's address links nothing until the second step passes; a ticket never passed leaves no identity [§5.15]",
  );
  it.todo(
    "API key creation, kill switch and approvals all refuse a ticket: only a session made after the second step reaches them",
  );
  it.todo(
    "an account locked, or P deleted, between the steps: the right code answers 400 invalid_second_step and no session [§5.14]",
  );
  it.todo(
    "P turns the step off in session S1 while a ticket from another browser is live: that ticket now answers 400 invalid_second_step",
  );
});

describe("ADR-041: one answer for every failure (§2.4.6, §5.4)", () => {
  it.todo(
    "wrong code, expired ticket, used ticket, missing cookie, wrong cookie, used time step, step turned off in between: the same status 400, the same body and the same headers",
  );
  it.todo(
    "the answer never says which of those it was, in the body, a header or the problem's detail",
  );
});

describe("ADR-041: tries are counted per person, before the code is compared (§2.4.7, §5.5, §5.6)", () => {
  it.todo(
    "20 parallel wrong tries for P on one ticket end at exactly 5 counted; the sixth try, right code or wrong, is 429 with Retry-After",
  );
  it.todo(
    "five wrong tries on ticket 1, then a new first step and ticket 2: the first try on ticket 2 is 429 (the bucket is the person's, not the ticket's)",
  );
  it.todo("Q's tries never spend P's bucket; P in A and P in B share one bucket");
  it.todo(
    "a counter that cannot be written answers 503 and the code is not compared (a right code does not sign in)",
  );
  it.todo(
    "the 21st wrong app code of a day is 400 even when right; a recovery code still signs in that day [§5.6]",
  );
  it.todo("the daily cap sends P the mail of §2.3 once, with no code and no secret in it");
  it.todo("a right code is never counted as wrong in the daily counter");
  it.todo(
    "second-step/verify counts in the same per-address verify bucket as magic-link/verify (30 an hour)",
  );
});

describe("ADR-041: a time step and a ticket work once (§5.3, §5.7)", () => {
  it.todo(
    "two concurrent right calls on one ticket make exactly one session; the other answers 400 invalid_second_step",
  );
  it.todo("one right code used on two tickets of P at once makes one session");
  it.todo(
    "a code of step n accepted once is refused at step n again and at n-1, across two API instances",
  );
  it.todo(
    "the step is taken from the database clock: an API clock 90 s ahead accepts nothing the database calls the future",
  );
});

describe("ADR-041: recovery codes and a lost phone (§2.5, §5.8)", () => {
  it.todo(
    "a right recovery code signs in once with second_step_via 'recovery'; the same code again is 400 invalid_second_step",
  );
  it.todo("a recovery code that signs in leaves the step on and sends the mail of §2.3");
  it.todo(
    "for 15 minutes after a recovery sign-in, setup and confirm need no code; at 15 minutes and 1 second they do",
  );
  it.todo("a new set voids every older code, used or not");
  it.todo("five wrong recovery codes end the ticket and do not touch P's app-code bucket");
  it.todo(
    "a mailbox holder who spends P's app-code allowance does not stop P's right recovery code",
  );
  it.todo(
    "a recovery code of P never signs in Q, even with the same 12 characters (the HMAC binds the person)",
  );
  it.todo(
    "GET /v1/auth/second-step answers {enabled, recovery_codes_left} and nothing of any secret or code",
  );
});

describe("ADR-041: setup, confirm, disable and a new set (§2.3, §5.9, §5.10, §5.11)", () => {
  it.todo(
    "setup with the step on and no code is refused, and the active secret is unchanged (byte for byte in the sealed column)",
  );
  it.todo(
    "setup, confirm, disable and recovery-codes each count a try and claim the time step as verify does",
  );
  it.todo("a verify ticket is refused by setup and confirm; a setup ticket is refused by verify");
  it.todo(
    "confirm with a pending secret older than 15 minutes is refused; a wrong code never turns the step on",
  );
  it.todo("setup answers the secret and the otpauth:// address once; a second GET answers neither");
  it.todo("disable is refused for a member of an account that requires the step");
  it.todo(
    "each change writes one auth event per organization of P (A and B), in the same transaction as the change, with no secret, code or address",
  );
});

describe("ADR-041: an account that requires the step (§2.7, §5.12)", () => {
  it.todo(
    "PUT /v1/account/two-step-requirement needs a session, CSRF and a current code, and only the account's holder may call it",
  );
  it.todo("a stolen session without a code cannot lift the requirement");
  it.todo(
    "a member of a client organization of A with no step gets second_step: 'setup' and reaches only setup and confirm; the session comes only after confirm",
  );
  it.todo("a member of B's account is not asked when A requires it");
  it.todo("turning the requirement on revokes no session");
  it.todo("the setup ticket lives 15 minutes and dies once the person has an active step");
});

describe("ADR-041: what an operator reset and erasure do (§2.5, §5.13, §5.18)", () => {
  it.todo(
    "an operator reset turns the step off, revokes every session of P, lists and revokes P's human keys, and sends the mail",
  );
  it.todo("no HTTP route reaches the operator reset");
  it.todo("erase_account removes P's rows of the three new tables");
  it.todo(
    "the runtime role has no grant and no policy on the three tables; the new functions are in the auth-role sweep",
  );
});

describe("ADR-041: what stays as it is (§5.16, §5.20)", () => {
  it.todo("GET /v1/session answers second_step: true | false and nothing else of the columns");
  it.todo("the owner's page keeps its own secret and cookie; owner-step-up.test.ts is unchanged");
  it.todo(
    "an API key made before the step was turned on still works (stated by §2.2, not solved): the test pins it so a change is seen",
  );
});
