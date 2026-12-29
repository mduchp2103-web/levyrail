# Two-step screens at 390 px (C5's branch at `ba5df359`)

These pictures show C5's `SecondStep` components at 390 px, in light and dark. Each is mounted in a scratch harness with fake APIs. The screens are not yet wired to the API.

The states shown are the code step (`prompt`), the code step after a wrong code (`promptWrong`), the recovery-code mode (`promptRc`), setup, the recovery codes, the "on" card and setup at sign-in (`enrol`).

The measures were taken in Chromium at a 390 × 800 viewport, with touch on:

- axe (WCAG 2.1 AA) is clean on all 14 pictures;
- nothing scrolls sideways;
- every button is at least 44 px tall;
- focus is in the field after a wrong code.

Gaps found against C3's contract (`claude/c3-adr041-second-step-contract` at `28ed0e86`) are listed in the ops tracker.
