# Mẫu lỗi đã bắt trong review

Pattern 27 (09/12/2026, C4; an escape in #1077 and #1083, see `2026-12-09-1083-focus-passive-effect.md`).

| Cột       | Nội dung                                                                                                                                                                                                                                                                                                    |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mẫu       | A web test asserts `document.activeElement` (or anything else that a `useEffect` sets) right after `findBy…` or `waitFor` saw the DOM change. The effect runs after the commit, so the assertion can run first. A "must move" check then flakes, and a "must stay" check can pass without proving anything. |
| Ở đâu     | `apps/web/test/retry-focus.test.tsx` and `keyboard-moved-on.test.tsx` (fixed in #1089); `retry-focus.test.tsx:143` ("stays") is still open as a nit.                                                                                                                                                        |
| Cách kiểm | A "moves to X" check: `await waitFor(() => expect(focused()).toBe(X))`. A "stays on X" check: first flush the effects (`await act(async () => {})`), then assert. Inside a synchronous `act()`, the effects have already run.                                                                               |
