// T14 (C10), no database: the request budget of `POST /v1/verifications` is its sync wait plus 3 s
// (never less than the app's base budget); every other request, `GET /v1/verifications/{id}`
// included, keeps the base budget. The database of this app never answers, so a request lives until
// the budget ends it.
import { expect, it } from "vitest";
import { type ApiDeps, createApp } from "../src/index.js";
import { verifySyncBudgetMs } from "../src/routes/verifications.js";

const hanging: unknown = new Proxy(function hang() {}, {
  get: (_target, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
});
const app = (over: Partial<ApiDeps>) =>
  createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    ...over,
  } as unknown as ApiDeps);
const send = (a: ReturnType<typeof app>, method: string, path: string) =>
  a.request(path, {
    method,
    headers: {
      Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "k-1",
    },
    ...(method === "GET" ? {} : { body: "{}" }),
  });
const within = async (
  res: Response | Promise<Response>,
  ms: number,
): Promise<number | "pending"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => {
      resolve("pending");
    }, ms);
  });
  const answered = Promise.resolve(res).then((r) => r.status);
  const won = await Promise.race([answered, pending]);
  clearTimeout(timer);
  return won;
};

it("the formula: the sync wait plus 3 s, never below the base budget; the production defaults give 13 s", () => {
  expect(verifySyncBudgetMs({}, 10_000)).toBe(13_000);
  expect(verifySyncBudgetMs({ verifyWait: { syncWaitMs: 60_000 } }, 10_000)).toBe(63_000);
  expect(verifySyncBudgetMs({ verifyWait: { syncWaitMs: 100 } }, 10_000)).toBe(10_000);
  expect(verifySyncBudgetMs({ verifyWait: { syncWaitMs: 100 } }, 5_000)).toBe(5_000);
  expect(verifySyncBudgetMs({ verifyWait: { syncWaitMs: 100 } }, 50)).toBe(3_100);
});

it("POST /v1/verifications outlives the base budget; GET /v1/verifications/{id} and every other route end at it", async () => {
  const a = app({ timeoutMs: 50, verifyWait: { syncWaitMs: 100, pollMs: 10 } });
  const id = "00000000-0000-7000-8000-000000000000";
  for (const [method, path] of [
    ["GET", `/v1/verifications/${id}`],
    ["GET", "/v1/actions/00000000-0000-7000-8000-000000000000"],
    ["POST", "/v1/actions"],
  ] as const)
    expect([method, path, await within(send(a, method, path), 1_000)]).toEqual([method, path, 503]);
  // The verification call is still alive at 600 ms (its budget is 3.1 s here) ...
  const post = send(a, "POST", "/v1/verifications");
  expect(await within(post, 600)).toBe("pending");
  // ... and ends with the neutral 503 of the budget once that is spent.
  expect((await post).status).toBe(503);
}, 10_000);
