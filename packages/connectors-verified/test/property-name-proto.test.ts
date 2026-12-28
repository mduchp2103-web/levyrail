// F16-14: `__proto__` is a key like any other in a payload, but an assignment to it makes no key in a
// plan, so its value was approved and never compared. The three adapters with named fields refuse it,
// and a stored snapshot that has it gets no plan: no evidence, so no VERIFIED (hard rule 6).
import { AdapterPayloadError, actionSnapshot, canonicalPayload } from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  notionCreatePageAdapter,
  notionUpdatePageAdapter,
  webflowPublishItemAdapter,
} from "../src/index.js";

const PAGE = "59833787-2cf9-4fdf-8782-e53db20768a5";
const WF = "6512a3f4b5c6d7e8f9a0b1c2";
/** As a request body brings it: `JSON.parse` makes `__proto__` an own key. */
const values = (name: string) => JSON.parse(`{"Status":"Done","${name}":"x"}`) as object;

describe.each([
  ["notion.update_page", notionUpdatePageAdapter, "properties", { page_id: PAGE }],
  ["notion.create_page", notionCreatePageAdapter, "properties", { parent: { page_id: PAGE }, title: "Brief" }], // prettier-ignore
  ["webflow.publish_item", webflowPublishItemAdapter, "fields", { collection_id: WF, item_id: WF }],
] as const)("%s", (type, adapter, field, rest) => {
  const prepare = (name: string) =>
    adapter.prepare(canonicalPayload({ ...rest, [field]: values(name) }));
  const plan = (name: string) => {
    const p = prepare("Other");
    const { snapshot } = actionSnapshot({
      action_type: type,
      execution_mode: "delegated",
      org_id: "org-a",
      agent_id: "agent-a",
      payload_schema: p.payload_schema,
      payload: p.payload,
      target: p.target,
      estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
      expires_at: "2026-12-06T00:00:00Z",
    });
    return adapter.verification_plan({
      ...snapshot,
      payload: { ...snapshot.payload, [field]: values(name) as never },
    });
  };

  it("refuses the name `__proto__` and takes other names of an object's own", () => {
    let refusal: unknown;
    try {
      prepare("__proto__");
    } catch (e) {
      refusal = e;
    }
    expect(refusal).toBeInstanceOf(AdapterPayloadError);
    expect((refusal as AdapterPayloadError).path).toBe(`$.${field}.__proto__`);
    for (const name of ["constructor", "toString", "__proto", "hasOwnProperty"]) {
      const [planned] = plan(name);
      const params = (planned as unknown as { params: Record<string, object> }).params;
      expect(Object.keys(prepare(name).payload[field] as object)).toContain(name);
      expect(Object.keys(params[field] ?? {}), name).toEqual(["Status", name]);
    }
  });

  it("a stored snapshot with that name has no plan", () => {
    expect(plan("__proto__")).toEqual([]);
  });
});
