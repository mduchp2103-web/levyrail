import { OpenWorkflowResponse, ProposeActionResponse } from "@levyrail/contracts";
import { actionEvents, actions, approvals, jobs, workflows } from "@levyrail/db";
import { expect, it } from "vitest";
import { json, useApiFixture } from "./api-fixture.js";
import { at, describePg } from "./fixture.js";

describePg("API idempotency on PostgreSQL", () => {
  const get = useApiFixture();

  it("replays concurrent creates and an expired offer, and rejects a changed payload", async () => {
    const f = get();
    const open = () => f.open(f.keys.agentA, f.A.site, "same workflow");
    const [one, two] = await Promise.all([open(), open()]);
    expect([one.status, two.status].sort()).toEqual([200, 201]);
    const workflow = OpenWorkflowResponse.parse(await json(one));
    expect(await json(two)).toEqual(workflow);
    const other = await f.open(f.keys.secondAgentA, f.A.site, "same workflow");
    expect(other.status).toBe(201);
    expect(OpenWorkflowResponse.parse(await json(other)).workflow_id).not.toBe(
      workflow.workflow_id,
    );
    const body = f.proposalBody(workflow.workflow_id);
    const send = (input: typeof body) =>
      f.post("/v1/actions", f.keys.agentA, input, "same proposal");
    const [first, second] = await Promise.all([send(body), send(body)]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    const proposed = ProposeActionResponse.parse(await json(first));
    expect(await json(second)).toEqual(proposed);

    f.setNow(at(120));
    const replay = await send({ ...body, expires_at: at(1).toISOString() });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toEqual(proposed);
    const changed = await send({ ...body, title: "Different proposal" });
    expect(changed.status).toBe(409);
    expect(await json(changed)).toMatchObject({ code: "idempotency_key_mismatch" });
    expect(await f.pg.admin.select().from(workflows)).toHaveLength(2);
    expect(await f.pg.admin.select().from(actions)).toHaveLength(1);
  });

  it("records one approval and one dispatch job for concurrent identical decisions", async () => {
    const f = get();
    const a = await f.prepare("A");
    const decide = () => f.decide(f.keys.humanA, a.action_id, a.snapshot_hash);
    const [first, second] = await Promise.all([decide(), decide()]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(await json(first)).toEqual(await json(second));
    expect(await f.pg.admin.select().from(approvals)).toHaveLength(1);
    expect(await f.pg.admin.select().from(jobs)).toHaveLength(1);
    const events = await f.pg.admin.select().from(actionEvents);
    expect(events.filter((row) => row.axis === "authorization")).toHaveLength(1);
    expect(events.filter((row) => row.axis === "execution")).toHaveLength(1);
  });
});
