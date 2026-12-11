import { describe, it } from "vitest";

// C1 and C4 interface on #278 (7622192242 and 7623001493).
describe("agent trust score (#278, proposed ADR-016)", () => {
  it.todo("#278 reports null below five finished actions and a score at five");
  it.todo(
    "#278 UNKNOWN lowers the score while denials and rejections stay outside the denominator",
  );
  it.todo("#278 only independent stored evidence counts toward verified");
  it.todo("#278 a self-report, agent metadata or sandbox work cannot inflate the verified score");
  it.todo("#278 a session cannot see counts or scores of agents in another tenant");
  it.todo("#278 a new agent does not inherit results from a deleted agent with the same name");
  it.todo("#278 uses the agreed window boundaries and the specified until time");
});
