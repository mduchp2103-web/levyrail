# Codex review — 2026-11-24

| PR and reviewed head                                                                                   | Verdict                 | Evidence                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------ | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#58](https://github.com/mduchp2103-web/levyrail/pull/58) · `376223991c1e567da111381fa2e4902103513c8e` | No blocking findings    | [CI check passed](https://github.com/mduchp2103-web/levyrail/actions/runs/45485299880). PostgreSQL 17 app-role checks passed for deferred termination, approval evidence, claim fencing and lease expiry. [Review](https://github.com/mduchp2103-web/levyrail/pull/58#issuecomment-7144895463). |
| [#59](https://github.com/mduchp2103-web/levyrail/pull/59) · `728e04347db894de4cdc89dbad1a660ccd605ca5` | No blocking findings    | [CI check passed](https://github.com/mduchp2103-web/levyrail/actions/runs/45485303388). Repeated live delivery skipped, and lease expiry returned reconcile with execution UNKNOWN and one attempt. [Review](https://github.com/mduchp2103-web/levyrail/pull/59#issuecomment-7144896847).       |
| [#72](https://github.com/mduchp2103-web/levyrail/pull/72) · `5594f037fb8cc52dccaece99dfa190f1234a4d81` | Blocking docs follow-up | Enforce same-org agent ownership at lookup, commit expiration before returning the Problem response, and gate and sanitize public receipt fields.                                                                                                                                               |
| [#73](https://github.com/mduchp2103-web/levyrail/pull/73) · `46ba1657f5d27b84f1e85d9db19bbdb63ccb2172` | Blocking docs follow-up | An unchanged draft cannot establish that a delayed publish will never land. Clarify the worker transaction boundary, verifier evidence and development-only HTTPS configuration.                                                                                                                |

On both pins, frozen install, lint and typecheck passed locally. The full local workspace test command stopped on the 30-second allocation property-test timeout, which also reproduced on baseline `0be41a3`. The full workspace test step passed in exact-head CI.

The unmodified #66 suite passed all 11 tests after a temporary local merge into the #59 pin.
[The revised test matrix](https://github.com/mduchp2103-web/levyrail/pull/75) records the LEV-002b
API and LEV-003 worker, recovery and verifier assignments.

## First fixes for Claude

1. Preserve `UNKNOWN` after an unchanged draft read if the original publish could still land.
   Require evidence before recording a definitive no-write outcome. Keep the recorded attempt
   committed before the writer call. See the [#73 review](https://github.com/mduchp2103-web/levyrail/pull/73#issuecomment-7144522913).
2. Before implementing the API, specify exact ownership and a durable expired-decision response.
   Pin the public projection to an approved release with verified public evidence and sanitized URLs.
   See the [#72 review](https://github.com/mduchp2103-web/levyrail/pull/72#issuecomment-7144521383).

## Founder questions

None.
