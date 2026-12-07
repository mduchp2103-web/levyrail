import { ExecutionTokenResponse } from "@levyrail/contracts/api";
import { createApiKey } from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import {
  loadTokenKeys,
  parseExecutionToken,
} from "../../packages/actions-core/src/execution-token.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, proposeDelegated } from "../critical/delegated.js";
import { describePg } from "./fixture.js";

const signingKey = (byte: number) => Buffer.alloc(32, byte).toString("base64url");
const oldKey = `old=${signingKey(11)}`;
const newKey = `new=${signingKey(17)}`;
const pepper = "rotation-fixture-pepper".repeat(3);

describePg("execution token rotation", () => {
  const fixture = useApiFixture();

  it("replays an old kid unchanged after rotation and accepts results signed by either live kid", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const mintKey = async (side: "A" | "B") => {
      const t = f[side];
      return (
        await createApiKey(f.pg.admin, t.org, ["actions:write"], { pepper, agentId: t.agent })
      ).key;
    };
    const [aKey, bKey, a, b] = await Promise.all([
      mintKey("A"),
      mintKey("B"),
      proposeDelegated(f, "A", "rotated"),
      proposeDelegated(f, "B", "rotated"),
    ]);
    const app = (active: string, keys: string) =>
      createApp({
        db: f.pg.app,
        apiKey: { pepper },
        tokenKeys: loadTokenKeys({
          LEVYRAIL_TOKEN_KEYS: keys,
          LEVYRAIL_TOKEN_ACTIVE_KID: active,
        }),
      });
    const first = app("old", oldKey);
    const rotated = app("new", `${oldKey},${newKey}`);
    const post = (
      server: ReturnType<typeof app>,
      id: string,
      key: string,
      endpoint: string,
      body: unknown,
    ) =>
      server.request(`/v1/actions/${id}/${endpoint}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": '"rotation"',
        },
        body: JSON.stringify(body),
      });
    const issued = async (
      server: ReturnType<typeof app>,
      id: string,
      key: string,
      status: number,
    ) => {
      const res = await post(server, id, key, "execution-token", {});
      expect(res.status).toBe(status);
      return ExecutionTokenResponse.parse(await res.json());
    };
    const signedBefore = await issued(first, a, aKey, 201);
    expect(await issued(rotated, a, aKey, 200)).toEqual(signedBefore);
    const signedAfter = await issued(rotated, b, bKey, 201);
    expect(parseExecutionToken(signedBefore.execution_token)?.kid).toBe("old");
    expect(parseExecutionToken(signedAfter.execution_token)?.kid).toBe("new");

    const settled = async (id: string, key: string, token: string) => {
      const response = await post(rotated, id, key, "result", {
        execution_token: token,
        outcome: "succeeded",
        cost: { state: "unknown" },
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        action_id: id,
        execution_status: "SUCCEEDED",
        evidence_level: "self_reported",
      });
    };
    await Promise.all([
      settled(a, aKey, signedBefore.execution_token),
      settled(b, bKey, signedAfter.execution_token),
    ]);
  });
});
