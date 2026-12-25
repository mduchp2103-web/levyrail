// The confirmation lists (docs/api-spec-v1.md §6.6j, ADR-034 §3): the API's answer unchanged, for
// each key its own, and no way to confirm from here. Two tenants.
import { describe, expect, expectTypeOf, it } from "vitest";
import { ConfirmationList } from "../../contracts/src/api/confirmations.js";
import { LevyrailError, createClient } from "../src/index.js";

const [KEY_A, KEY_B] = ["A", "B"].map((c) => "lr_test_abcd1234_" + c.repeat(43)) as [
  string,
  string,
];
const ID = "01900000-0000-7000-8000-000000000000";
const row = (n: number, kind: string, over: object = {}) => ({
  id: `01900000-0000-7000-8000-00000000000${String(n)}`,
  receipt_kind: kind,
  receipt_id: ID,
  receipt_version: 1,
  as: "agency",
  channel: "session",
  withdraws: null,
  confirmed_at: `2027-01-04T10:00:0${String(n)}.000Z`,
  signature_status: "pending",
  signatures: [],
  anchors: [],
  address_changed_since_confirmation: false,
  ...over,
});
/** A confirmation that was withdrawn: two rows, one state. */
const withdrawn = (kind: string) => ({
  data: [row(1, kind), row(2, kind, { withdraws: row(1, kind).id })],
  state: [{ confirmation_id: row(1, kind).id, as: "agency", status: "withdrawn" }],
});

function setup(answer: (key: string | undefined) => Response) {
  const seen: { url: string; key: string | undefined }[] = [];
  const at = (apiKey: string) =>
    createClient({
      apiKey,
      baseUrl: "https://api.example.test",
      sleep: () => Promise.resolve(),
      fetch: (url, init) => {
        const key = (init?.headers as Record<string, string>)["Authorization"];
        seen.push({ url: url as string, key });
        return Promise.resolve(answer(key));
      },
    });
  return { at, seen };
}
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const LISTS = {
  action: (c: ReturnType<typeof createClient>, id = ID) => c.actions.confirmations(id),
  verification: (c: ReturnType<typeof createClient>, id = ID) => c.getVerificationConfirmations(id),
};

describe.each(["action", "verification"] as const)(
  "the confirmations of one %s receipt",
  (kind) => {
    const WITHDRAWN = withdrawn(kind);

    it("come as the API gives them: a withdrawn one keeps both rows, and its state says so", async () => {
      // the fixture is an answer the contract allows
      expect(ConfirmationList.safeParse(WITHDRAWN).success).toBe(true);
      const { at, seen } = setup(() => json(WITHDRAWN));
      const list = await LISTS[kind](at(KEY_A));
      expect(list).toEqual(WITHDRAWN);
      expect(seen.map((s) => s.url)).toEqual([
        `https://api.example.test/v1/${kind}s/${ID}/confirmations`,
      ]);
    });

    it("each key asks for itself, and one that may not see the receipt gets the API's 404", async () => {
      const { at, seen } = setup((key) =>
        key === `Bearer ${KEY_A}`
          ? json(WITHDRAWN)
          : new Response(JSON.stringify({ code: "not_found", retryable: false }), {
              status: 404,
              headers: { "Content-Type": "application/problem+json" },
            }),
      );
      const [a, b] = await Promise.allSettled([LISTS[kind](at(KEY_A)), LISTS[kind](at(KEY_B))]);
      expect(a).toMatchObject({ status: "fulfilled", value: WITHDRAWN });
      expect(b).toMatchObject({ status: "rejected", reason: { status: 404, code: "not_found" } });
      expect((b as PromiseRejectedResult).reason).toBeInstanceOf(LevyrailError);
      expect(seen).toHaveLength(2);
    });

    it("an id is checked before anything is sent", async () => {
      const { at, seen } = setup(() => json(WITHDRAWN));
      await expect(LISTS[kind](at(KEY_A), "../x")).rejects.toBeInstanceOf(TypeError);
      expect(seen).toHaveLength(0);
    });
  },
);

it("the types come from the OpenAPI document", () => {
  type List = Awaited<ReturnType<(typeof LISTS)["action"]>>;
  expectTypeOf<Awaited<ReturnType<(typeof LISTS)["verification"]>>>().toEqualTypeOf<List>();
  expectTypeOf<List["state"][number]["status"]>().toEqualTypeOf<"active" | "withdrawn">();
  expectTypeOf<List["data"][number]>().toHaveProperty("address_changed_since_confirmation");
});
