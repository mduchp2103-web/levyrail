import { randomUUID } from "node:crypto";
import type { Json } from "@levyrail/contracts";
import { expect, it, vi } from "vitest";
import {
  actionSnapshot,
  createRegistry,
  type Adapter,
} from "../../packages/actions-core/src/index.js";
import {
  canonicalSearchConsoleSite,
  CONNECTOR_READ_PORT,
  searchConsoleSubmitSitemapAdapter,
  webflowPublishItemAdapter,
  type ConnectorRead,
  type SearchConsoleSitemapObject,
  type WebflowItemObject,
} from "../../packages/connectors-verified/src/index.js";

const issued = "2026-12-09T12:00:00.000Z";
const context = { token_issued_at: issued, reported_object_id: null };

async function observe<T>(
  adapter: Adapter,
  type: string,
  payload: Record<string, Json>,
  read: ConnectorRead<T>,
) {
  const prepared = adapter.prepare(payload);
  const orgId = randomUUID();
  const actionId = randomUUID();
  const { snapshot } = actionSnapshot({
    action_type: type,
    execution_mode: "delegated",
    org_id: orgId,
    agent_id: randomUUID(),
    payload_schema: prepared.payload_schema,
    payload: prepared.payload,
    target: prepared.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-10T12:00:00.000Z",
  });
  const port = vi.fn(() => Promise.resolve(read));
  const result = await adapter.observe_result?.({
    org_id: orgId,
    action_id: actionId,
    snapshot,
    credential_ref: null,
    ports: { [CONNECTOR_READ_PORT]: port },
  });
  expect(port).toHaveBeenCalledTimes(1);
  return { result, port, actionId };
}

it("Webflow uses the live-read operation and an absent or unpublished item provides no evidence", async () => {
  const adapter = webflowPublishItemAdapter;
  const type = "webflow.publish_item";
  const payload = {
    collection_id: "a".repeat(24),
    item_id: "b".repeat(24),
    fields: { name: "Fixture" },
  };
  expect(createRegistry([adapter]).resolve(type, "managed")).toMatchObject({
    refused: "execution_mode_not_allowed",
  });
  const fixture = (objects: WebflowItemObject[]) =>
    observe(adapter, type, payload, { result: "ok", context, objects, truncated: false });
  const missing = await fixture([]);
  expect(missing.result).toEqual({ kind: "inconclusive", code: "item_not_found" });
  const unpublished = await fixture([
    {
      id: payload.item_id,
      last_published: null,
      is_draft: false,
      is_archived: false,
      fields: { name: { kind: "string", value: "Fixture" } },
    },
  ]);
  expect(unpublished.result).toEqual({ kind: "inconclusive", code: "not_published" });
  expect(unpublished.port).toHaveBeenCalledWith({
    provider: "webflow",
    operation: "live_item",
    action_id: unpublished.actionId,
    params: {
      provider: "webflow",
      collection: { id: payload.collection_id },
      item: { id: payload.item_id },
      fields: { name: { kind: "string", value: "Fixture" } },
    },
  });
});

it("Search Console preserves property boundaries and offers only the sitemap read to its port", async () => {
  const adapter = searchConsoleSubmitSitemapAdapter;
  const type = "search_console.submit_sitemap";
  const variants = [
    "sc-domain:example.test",
    "https://EXAMPLE.test:443/shop",
    "https://example.test/Shop/",
    "https://example.test/shop-two/",
  ];
  expect(variants.map(canonicalSearchConsoleSite)).toEqual([
    "sc-domain:example.test",
    "https://example.test/shop/",
    "https://example.test/Shop/",
    "https://example.test/shop-two/",
  ]);
  const payload = {
    site_url: "https://example.test/shop/",
    feedpath: "https://example.test/shop/sitemap.xml",
  };
  expect(() => adapter.prepare({ ...payload, operation: "url_inspection" })).toThrow(
    expect.objectContaining({ code: "unknown_field" }),
  );
  const malformed: SearchConsoleSitemapObject = {
    path: payload.feedpath,
    last_submitted: issued,
    last_downloaded: issued,
    is_pending: false,
    errors: "1.5",
    warnings: "0",
  };
  const { result, port, actionId } = await observe(adapter, type, payload, {
    result: "ok",
    context,
    objects: [malformed],
    truncated: false,
  });
  expect(result).toEqual({ kind: "inconclusive", code: "malformed" });
  expect(port).toHaveBeenCalledWith({
    provider: "search_console",
    operation: "sitemap",
    action_id: actionId,
    params: {
      provider: "search_console",
      site: { url: payload.site_url },
      feedpath: payload.feedpath,
    },
  });
});
