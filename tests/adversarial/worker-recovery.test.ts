import { expect, it } from "vitest";
import { runDispatch, runReconcile } from "../../apps/worker/src/index.js";
import { describePg } from "./fixture.js";
import { gate, useWorkerFixture } from "./worker-fixture.js";

describePg("worker recovery against two HTTP fixture sites", () => {
  const get = useWorkerFixture();

  async function ready() {
    const f = get();
    const b = await f.prepared("B");
    expect(await runDispatch(f.deps, await f.claim(b))).toBe("published");
    const a = await f.prepared("A");
    return { f, a, b, dispatch: await f.claim(a) };
  }

  it.each(["timeout", "500", "reset"] as const)(
    "reconciles a write after %s with exactly one applied publish",
    async (mode) => {
      const { f, a, b, dispatch } = await ready();
      if (mode === "timeout") f.drop();
      const writer = mode === "timeout" ? f.deps.writer : f.writer(mode);
      expect(await runDispatch({ ...f.deps, writer }, dispatch)).toBe("unknown");
      const open = await f.rows("A", a);
      expect(open.status).toBe("UNKNOWN");
      expect(open.attempts).toHaveLength(1);
      const outcome = open.events.find((event) => event.toStatus === "UNKNOWN");
      expect(outcome?.data).toMatchObject({
        reason: mode === "500" ? "http_500" : mode === "reset" ? "transport" : "timeout",
      });
      expect(await runReconcile(f.deps, await f.claim(a))).toBe("succeeded");
      expect((await f.rows("A", a)).status).toBe("SUCCEEDED");
      expect((await f.rows("B", b)).status).toBe("SUCCEEDED");
      expect(f.writes()).toEqual([1, 1]);
    },
  );

  it("keeps UNKNOWN while the first write is held", async () => {
    const { f, a, dispatch } = await ready();
    const resume = gate();
    const entered = gate();
    let pending: Promise<unknown> | undefined;
    expect(
      await runDispatch(
        {
          ...f.deps,
          writer: {
            publishPost(site, post) {
              pending = resume.ready.then(() => f.deps.writer.publishPost(site, post));
              entered.open();
              return Promise.resolve({ kind: "unknown", reason: "timeout" });
            },
          },
        },
        dispatch,
      ),
    ).toBe("unknown");
    await entered.ready;
    expect(await runReconcile(f.deps, await f.claim(a))).toBe("retry_scheduled");
    expect((await f.rows("A", a)).status).toBe("UNKNOWN");
    expect(f.writes()).toEqual([0, 1]);
    resume.open();
    await pending;
    f.setTime(61);
    expect(await runReconcile(f.deps, await f.claim(a))).toBe("succeeded");
    expect((await f.rows("A", a)).events.some((event) => event.toStatus === "FAILED")).toBe(false);
    expect(f.writes()).toEqual([1, 1]);
  });

  it("fences the outcome after lease expiry and skips a repeat of the live claim", async () => {
    const { f, a, dispatch } = await ready();
    const entered = gate();
    const resume = gate();
    const stale = runDispatch(
      {
        ...f.deps,
        writer: {
          async publishPost(site, post) {
            await f.assertCommitted(a);
            const result = await f.deps.writer.publishPost(site, post);
            entered.open();
            await resume.ready;
            return result;
          },
        },
      },
      dispatch,
    );
    try {
      await entered.ready;
      expect(await runDispatch(f.deps, dispatch)).toBe("skipped");
      expect((await f.rows("A", a)).attempts).toHaveLength(1);
      f.setTime(61);
      const reconcile = await f.claim(a);
      expect(reconcile.kind).toBe("reconcile");
      expect((await f.rows("A", a)).status).toBe("UNKNOWN");
      expect(await runReconcile(f.deps, reconcile)).toBe("succeeded");
    } finally {
      resume.open();
      expect(await stale).toBe("claim_lost");
    }
    expect((await f.rows("A", a)).attempts).toHaveLength(1);
    expect(f.writes()).toEqual([1, 1]);
  });

  it("does not start a publish after its dispatch lease was reclaimed before the writer", async () => {
    const { f, a, dispatch } = await ready();
    const result = await runDispatch(
      {
        ...f.deps,
        beforeWrite: async () => {
          f.setTime(61);
          expect((await f.claim(a)).kind).toBe("reconcile");
        },
      },
      dispatch,
    );
    expect(result).toBe("claim_lost");
    expect((await f.rows("A", a)).status).toBe("UNKNOWN");
    expect(f.writes()).toEqual([0, 1]);
  });

  it("records a definite pre-write rejection without applying it", async () => {
    const { f, a, dispatch } = await ready();
    f.reject();
    expect(await runDispatch(f.deps, dispatch)).toBe("failed");
    expect((await f.rows("A", a)).status).toBe("FAILED");
    expect(f.writes()).toEqual([0, 1]);
  });
});
