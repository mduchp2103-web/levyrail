import type {
  CmsPost,
  CmsPublishRequest,
  CmsReader,
  CmsSiteRef,
  CmsWriter,
} from "@levyrail/contracts";
import {
  actionEvents,
  actions,
  claimJobs,
  jobs,
  proposeAction,
  publishAttempts,
  withOrg,
} from "@levyrail/db";
import { startWordPressFake } from "@levyrail/wordpress-fake";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect } from "vitest";
import { at, type Side, useFixture } from "./fixture.js";

type Reply = {
  id: number;
  status: string;
  modified_gmt: string;
  title: { raw: string };
  content: { raw: string };
  link: string;
};

async function parse(response: Response): Promise<CmsPost> {
  const data = (await response.json()) as Reply;
  return {
    postId: String(data.id),
    status: data.status,
    version: data.modified_gmt,
    title: data.title.raw,
    content: data.content.raw,
    link: data.link,
  };
}

export function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

/** The HTTP test double forwards one write to the main-branch fake, then changes only its reply. */
async function interruptedReply(mode: "500" | "reset", publish: () => Promise<Response>) {
  const server = createServer((_req, res) => {
    void publish()
      .then(async (upstream) => {
        const body = await upstream.text();
        if (!upstream.ok) {
          res.writeHead(upstream.status).end(body);
        } else if (mode === "500") {
          res.writeHead(500).end();
        } else {
          res.socket?.resetAndDestroy();
        }
      })
      .catch(() => {
        res.destroy();
      });
  });
  try {
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing reply socket");
    return await fetch(`http://127.0.0.1:${address.port}/`, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

export function useWorkerFixture() {
  const get = useFixture();
  let fake: Awaited<ReturnType<typeof startWordPressFake>>;
  const sides = ["A", "B"] as const;
  const slug = (side: Side) => side.toLowerCase();

  beforeEach(async () => {
    fake = await startWordPressFake({
      now: () => at(0),
      sites: sides.map((side) => ({
        id: slug(side),
        username: "editor",
        applicationPassword: `fixture-${side}`,
        posts: Array.from({ length: 4 }, (_, i) => ({
          id: i + 100,
          title: "Draft",
          content: `draft ${side}`,
        })),
      })),
    });
  });
  afterEach(async () => {
    await fake.close();
  });

  return () => {
    const f = get();
    let now = at(0);
    const sideFor = (site: CmsSiteRef) => {
      const side = sides.find((key) => f.tenants[key].site === site.id);
      if (!side) throw new Error("Unmapped site");
      return side;
    };
    const request = (site: CmsSiteRef, postId: string, write?: CmsPublishRequest) => {
      const side = sideFor(site);
      return fetch(`${fake.siteUrl(slug(side))}/wp-json/wp/v2/posts/${postId}?context=edit`, {
        method: write ? "POST" : "GET",
        headers: {
          authorization: `Basic ${Buffer.from(`editor:fixture-${side}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: write
          ? JSON.stringify({ title: write.title, content: write.content, status: "publish" })
          : null,
        signal: AbortSignal.timeout(write ? 500 : 5000),
      });
    };
    const reader: CmsReader = {
      readPost: async (site, postId) => parse(await request(site, postId)),
    };
    const apply = (site: CmsSiteRef, write: CmsPublishRequest) =>
      request(site, write.postId, write);
    const writer = (mode?: "500" | "reset"): CmsWriter => ({
      async publishPost(site, write) {
        try {
          const reply = mode
            ? await interruptedReply(mode, () => apply(site, write))
            : await apply(site, write);
          if (reply.status === 403)
            return { kind: "failed", errorClass: "http_403", httpStatus: 403 };
          if (!reply.ok) return { kind: "unknown", reason: `http_${reply.status}` };
          return { kind: "succeeded", post: await parse(reply) };
        } catch (error) {
          return {
            kind: "unknown",
            reason:
              error instanceof DOMException && error.name === "TimeoutError"
                ? "timeout"
                : "transport",
          };
        }
      },
    });

    const prepared = async (side: Side) => {
      const workflow = await f.open(side, "workflow");
      const agent = f.agent(side);
      const a = await withOrg(f.pg.app, agent.orgId, (tx) =>
        proposeAction(
          tx,
          reader,
          agent,
          {
            workflowId: workflow.workflowId,
            idempotencyKey: "proposal",
            title: "Approved title",
            content: "Approved content",
            expiresAt: at(600),
          },
          at(0),
        ),
      );
      await f.approve(side, a.actionId, a.snapshotHash);
      return a.actionId;
    };
    const claim = async (actionId: string) => {
      const job = (await claimJobs(f.pg.app, now, 60, 10)).find((j) => j.actionId === actionId);
      if (!job) throw new Error("No due claim for action");
      return job;
    };
    const rows = (side: Side, id: string) =>
      withOrg(f.pg.app, f.tenants[side].org, async (tx) => ({
        status: (await tx.select().from(actions)).find((row) => row.id === id)?.executionStatus,
        attempts: (await tx.select().from(publishAttempts)).filter((row) => row.actionId === id),
        events: (await tx.select().from(actionEvents)).filter((row) => row.actionId === id),
        jobs: (await tx.select().from(jobs)).filter((row) => row.actionId === id),
      }));
    return {
      setTime: (seconds: number) => {
        now = at(seconds);
      },
      deps: { db: f.pg.app, now: () => now, reader, writer: writer() },
      writer,
      prepared,
      claim,
      rows,
      drop: () => {
        fake.dropNextWriteResponse("a");
      },
      reject: () => {
        fake.rejectNextWrite("a");
      },
      writes: () => sides.map((side) => fake.writeCount(slug(side))),
      assertCommitted: async (id: string) => {
        const rows = (await f.pg.admin.select().from(publishAttempts)).filter(
          (row) => row.actionId === id,
        );
        expect(rows).toHaveLength(1);
      },
    };
  };
}
