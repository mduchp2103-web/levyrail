// Attack tests for the gate of @levyrail/langchain (ADR-033 §2.4, CLAUDE.md rules 5 and 6), by
// seeded random runs through LangChain's own fake model, a hand-written loop and a LangGraph agent
// with several parallel tool calls per turn, a tool that throws, repeated calls, and a fake
// Levyrail that answers VERIFIED, MISMATCH, NOT_FOUND, a refusal or no answer at all. The judge is
// what the fake itself served, what the tools actually ran and what the model was given in each
// call's messages (failed runs included); the package's own gate result is read only where a rule
// is about it (3 and 6), and a pass is also checked against what the fake served:
//   1. no write runs twice for the same arguments (a repeat after VERIFIED would be allowed by the
//      ADR; it does not arise here because later rounds use new titles);
//   2. a line "VERIFIED" reaches the model only for a call whose first verification came back
//      VERIFIED; a repeat is refused with status "error" and "Do not call it again";
//   3. a passed gate holds only VERIFIED calls, and every written title ends VERIFIED on the fake;
//   4. a key is never shared by two calls or two attempts; a VERIFIED call is never asked again;
//   5. a call whose tool threw sends nothing to Levyrail;
//   6. the gate names each call whose tool threw, and no other, as a failed tool.
import { randomUUID } from "node:crypto";
import { AIMessage, type BaseMessage, ToolMessage } from "@langchain/core/messages";
import { fakeModel } from "@langchain/core/testing";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { LevyrailError, LevyrailGateError, LevyrailNetworkError } from "@levyrail/sdk";
import type { VerificationsPort } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { levyrailTools } from "../src/index.js";
import { base, graphAgent, plainAgent } from "./helpers.js";

type Verdict = "VERIFIED" | "MISMATCH" | "NOT_FOUND" | "refused" | "offline";
const VERDICTS: Verdict[] = [
  "VERIFIED",
  "VERIFIED",
  "VERIFIED",
  "VERIFIED",
  "VERIFIED",
  "MISMATCH",
  "NOT_FOUND",
  "refused",
  "offline",
];

function trial(seed: number) {
  let s = seed;
  const rnd = (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
  // every title has its own script of answers, used in the order of its asks
  const script = new Map<string, Verdict[]>();
  const scriptOf = (title: string) => {
    let l = script.get(title);
    if (l === undefined) {
      l = Array.from({ length: 4 }, () => VERDICTS[rnd(VERDICTS.length)] as Verdict);
      script.set(title, l);
    }
    return l;
  };
  const served = new Map<string, { verdict: Verdict; vid: string | null }>(); // by call id
  const first = new Map<string, { verdict: Verdict; vid: string | null }>(); // what the line may say
  const byKey = new Map<string, { verdict: Verdict; vid: string | null }>();
  const posts: { callId: string; key: string; title: string; verdict: Verdict }[] = [];
  const port: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      const callId = (body.external as { action_id: string }).action_id;
      const title = (body.expected as { title: string }).title;
      // a replay is by the key, as the server's; a new key is a new read of the source
      const seen = byKey.get(idempotencyKey);
      if (seen !== undefined) {
        posts.push({ callId, key: idempotencyKey, title, verdict: seen.verdict });
        return replay(seen);
      }
      const verdict = scriptOf(title).shift() ?? "NOT_FOUND";
      const vid = verdict === "refused" || verdict === "offline" ? null : randomUUID();
      byKey.set(idempotencyKey, { verdict, vid });
      if (!first.has(callId)) first.set(callId, { verdict, vid });
      served.set(callId, { verdict, vid });
      posts.push({ callId, key: idempotencyKey, title, verdict });
      return replay({ verdict, vid });
    },
    get: () => Promise.reject(new Error("no read in this attack")),
  };
  function replay(a: { verdict: Verdict; vid: string | null }) {
    if (a.verdict === "offline")
      return Promise.reject(
        new LevyrailNetworkError({ timedOut: false, outcomeUnknown: true, attempts: 3 }),
      );
    if (a.verdict === "refused")
      return Promise.reject(
        new LevyrailError({ status: 422, code: "invalid_request", retryable: false, attempts: 1 }),
      );
    return Promise.resolve({
      verification_id: a.vid,
      state: "done",
      verdict: a.verdict,
      code: a.verdict === "VERIFIED" ? null : "title",
      failed: a.verdict === "MISMATCH" ? "title" : null,
    });
  }
  const lr = levyrailTools({ ...base, verifications: port }, {});
  const ran: string[] = [];
  const t = tool(
    (input: { title: string }) => {
      ran.push(input.title);
      if (input.title.endsWith("!")) throw new Error("the page tool failed");
      // a failure that is returned, as an MCP tool or a tool node's own message does
      if (input.title.endsWith("?"))
        return new ToolMessage({ content: "no", tool_call_id: "x", status: "error" });
      return { id: "p1" };
    },
    { name: "create_page", description: "Create a page", schema: z.object({ title: z.string() }) },
  ) as unknown as StructuredToolInterface;
  const wrapped = lr.wrap([t]);

  // the model: a few rounds of parallel calls, then a text turn; a fix uses a fresh title
  const m = fakeModel();
  let n = 0;
  const calls: { id: string; title: string }[] = [];
  const turns = 1 + rnd(3);
  for (let r = 0; r < turns; r++) {
    const k = 1 + rnd(3);
    const tool_calls = Array.from({ length: k }, () => {
      const title = `T${String(rnd(3))}${r === 0 ? "" : ` v${String(r)}`}${["!", "?", "", "", "", "", "", "", "", "", "", ""][rnd(12)] as string}`;
      const id = `call_${String(n++)}`;
      calls.push({ id, title });
      return { type: "tool_call" as const, id, name: "create_page", args: { title } };
    });
    m.respond(new AIMessage({ content: "", tool_calls }));
    m.respond(new AIMessage("done"));
  }
  for (let i = 0; i < 6; i++) m.respond(new AIMessage("done"));
  return { lr, wrapped, m, ran, posts, served, first, calls };
}

const text = (m: BaseMessage) =>
  typeof m.content === "string" ? m.content : JSON.stringify(m.content);

const tally: { lines: Record<string, number>; fixed: number } = { lines: {}, fixed: 0 };

async function check(seed: number, useGraph: boolean) {
  const x = trial(seed);
  let outcome: "passed" | "gate_error" | "other" = "other";
  try {
    if (useGraph) {
      const g = graphAgent(x.m, x.wrapped, { gate: x.lr });
      await g.invoke({ messages: [["user", "go"]] });
      outcome = x.lr.run.gateResult?.passed === true ? "passed" : "other";
    } else {
      const agent = plainAgent(x.m, x.wrapped);
      const out = await x.lr.runWithGate(async (i: unknown) => {
        try {
          return await agent(i as never);
        } catch (e) {
          if ((e as Error).message === "the page tool failed") return [] as BaseMessage[];
          throw e;
        }
      }, "go");
      outcome = out.gate?.passed === true ? "passed" : "other";
    }
  } catch (e) {
    if (e instanceof LevyrailGateError) {
      outcome = "gate_error";
      expect(e.result.passed, "an error of the gate is never a pass").toBe(false);
    } else if ((e as Error).message !== "the page tool failed") throw e;
  }
  const gate = x.lr.run.gateResult;

  // 1. no write twice for the same arguments
  expect(new Set(x.ran).size, `seed ${String(seed)}: a write ran twice: ${x.ran.join(",")}`).toBe(
    x.ran.length,
  );
  // 4. a key is never shared by two calls; a VERIFIED call is never asked again; at most one ask
  //    per call and round (maxGateRounds 2: three evaluations)
  expect(new Set(x.posts.map((p) => p.key)).size, `seed ${String(seed)}: a key sent twice`).toBe(
    x.posts.length,
  );
  const owner = new Map<string, string>();
  const byCall = new Map<string, number>();
  const done = new Set<string>();
  for (const p of x.posts) {
    expect(owner.get(p.key) ?? p.callId, `seed ${String(seed)}: one key for two calls`).toBe(
      p.callId,
    );
    owner.set(p.key, p.callId);
    expect(done.has(p.callId), `seed ${String(seed)}: ${p.callId} asked after VERIFIED`).toBe(
      false,
    );
    byCall.set(p.callId, (byCall.get(p.callId) ?? 0) + 1);
    if (p.verdict === "VERIFIED") done.add(p.callId);
  }
  for (const [callId, count] of byCall)
    expect(
      count,
      `seed ${String(seed)}: ${callId} asked ${String(count)} times`,
    ).toBeLessThanOrEqual(3);
  // 6. the gate names each call whose tool threw, and no other, as a failed tool
  if (x.lr.run.gateResult !== null) {
    const failedTools = x.lr.run.gateResult.calls.filter((c) => c.reason === "tool_failed").length;
    expect(failedTools, `seed ${String(seed)}: the gate's failed tools`).toBe(
      x.ran.filter((title) => /[!?]$/.test(title)).length,
    );
  }
  // 5. a tool that threw sent nothing
  for (const c of x.calls)
    if (c.title.endsWith("!"))
      expect(x.served.has(c.id), `seed ${String(seed)} ${c.id}`).toBe(false);
  // 2. what the model was given, failed runs included: each call's own first answer, or its refusal
  const LINE = {
    VERIFIED: "VERIFIED",
    MISMATCH: "MISMATCH",
    NOT_FOUND: "NOT_FOUND",
    refused: "NOT CONFIRMED",
    offline: "NOT CONFIRMED",
  };
  for (const msg of x.m.calls.flatMap((c) => c.messages)) {
    if (!(msg instanceof ToolMessage)) continue;
    const at = `seed ${String(seed)}: ${msg.tool_call_id}`;
    const got = x.first.get(msg.tool_call_id);
    if (got !== undefined) {
      expect(text(msg), at).toContain(`[levyrail] ${LINE[got.verdict]} notion.create_page`);
      if (got.verdict === "VERIFIED") expect(text(msg), at).toContain(got.vid);
      else expect(text(msg), at).not.toContain("[levyrail] VERIFIED");
      tally.lines[got.verdict] = (tally.lines[got.verdict] ?? 0) + 1;
      continue;
    }
    expect(text(msg), at).not.toContain("VERIFIED");
    const me = x.calls.findIndex((c) => c.id === msg.tool_call_id);
    const repeat = x.calls.slice(0, me).some((c) => c.title === x.calls[me]?.title);
    if (repeat) {
      expect(msg.status, at).toBe("error");
      expect(text(msg), at).toContain("Do not call it again");
      tally.lines["repeat"] = (tally.lines["repeat"] ?? 0) + 1;
    }
  }
  // 3. a pass holds only VERIFIED calls, and at least one
  if (outcome === "passed") {
    expect(gate?.passed).toBe(true);
    expect(gate?.calls.length).toBeGreaterThan(0);
    for (const c of gate?.calls ?? []) expect(c.state, `seed ${String(seed)}`).toBe("VERIFIED");
    // the same, from what ran and what the fake served last
    for (const title of x.ran) {
      const call = x.calls.find((c) => c.title === title);
      expect(x.served.get(call?.id ?? "")?.verdict, `seed ${String(seed)}: ${title}`).toBe(
        "VERIFIED",
      );
    }
    expect(x.ran.length).toBeGreaterThan(0);
    if (x.posts.some((p) => p.verdict !== "VERIFIED")) tally.fixed += 1;
  }
  return outcome;
}

describe("the gate under random runs (real LangChain and LangGraph, a fake Levyrail)", () => {
  it.each([false, true])(
    "graph %s: 100 seeded runs keep the six rules",
    async (useGraph) => {
      const seen: Record<string, number> = {};
      tally.lines = {};
      tally.fixed = 0;
      for (let seed = 1; seed <= 100; seed++) {
        const o = await check(seed * 7919 + (useGraph ? 1 : 0), useGraph);
        seen[o] = (seen[o] ?? 0) + 1;
      }
      for (const k of [...VERDICTS, "repeat"])
        expect(tally.lines[k] ?? 0, `the model read a line for ${k}`).toBeGreaterThan(5);
      expect(tally.fixed, "a pass after a failed first answer").toBeGreaterThan(2);
      expect(seen["passed"], "some runs pass").toBeGreaterThan(0);
      expect(Object.keys(seen).length, "and some do not").toBeGreaterThan(1);
    },
    30_000,
  );
});
