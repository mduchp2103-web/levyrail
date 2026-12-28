// REAL POSTGRES, ADR-038 and PC-1 (C10, levyrail-ops #2 8153263310): the public check has its own switch
// and takes its human check and web origin from the same variables as the reservation route, but not
// from the reservation route's switch. Through `main()`, the only place where the wiring shows:
// `LEVYRAIL_PUBLIC_CHECK=on` with `LEVYRAIL_PLAN_RESERVATIONS` off asks (not 503) while the reservation
// route stays 503; with no Turnstile secret the check answers 503 and the start-up log says why, in one
// line, without a value; unset, the check is off whatever the reservation switch says.
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { main } from "../src/main.js";

const base = {
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "s".repeat(40),
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_ENV: "development",
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  PORT: "0",
};
const fake = { LEVYRAIL_SIGNUPS_ENABLED: "false", LEVYRAIL_HUMAN_CHECK: "fake" };
const ASK = {
  url: "https://www.example.org/news/launch",
  contains: "The library is open today",
  turnstile_token: "fake-human-token",
};

describePg(
  "the public check's human check does not need the reservation switch (PC-1, real Postgres)",
  () => {
    let pg: FreshPostgres;
    let url: string;
    beforeAll(async () => {
      pg = await freshPostgres();
      const r: unknown = await pg.admin.execute(sql`select current_database() as name`);
      const u = new URL(process.env.DATABASE_URL ?? "");
      u.pathname = `/${(r as { rows: { name: string }[] }).rows[0]?.name ?? ""}`;
      url = u.toString();
    });
    afterAll(async () => {
      await pg.close();
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const started = async (
      env: Record<string, string | undefined>,
      probe: (
        post: (path: string, body: unknown) => Promise<Response>,
        origin: string,
      ) => Promise<void>,
    ) => {
      const api = await main({ ...base, DATABASE_URL: url, ...env });
      try {
        const origin = `http://127.0.0.1:${String(api.port)}`;
        await probe(
          (path, body) =>
            fetch(`${origin}${path}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }),
          origin,
        );
      } finally {
        await api.close();
      }
    };
    const reservation = {
      email: "someone@example.com",
      plan: "plan_1",
      turnstile_token: "fake-human-token",
    };

    it("on with the reservations off: the check asks, the reservation route is still 503", async () => {
      const lines: string[] = [];
      vi.spyOn(console, "error").mockImplementation((m: unknown) => {
        lines.push(String(m));
      });
      await started({ ...fake, LEVYRAIL_PUBLIC_CHECK: "on" }, async (post) => {
        const asked = await post("/public/checks", ASK);
        expect(asked.status, await asked.clone().text()).toBe(202); // no worker runs: no verdict
        const r = await post("/public/plan-reservations", reservation);
        expect(r.status).toBe(503);
      });
      expect(lines.filter((l) => l.includes("LEVYRAIL_PUBLIC_CHECK"))).toEqual([]);
    }, 60_000);

    it("unset: the check is the router's 404 whatever the reservation switch says", async () => {
      await started({ ...fake, LEVYRAIL_PLAN_RESERVATIONS: "on" }, async (post) => {
        expect((await post("/public/checks", ASK)).status).toBe(404);
        expect((await post("/public/plan-reservations", reservation)).status).not.toBe(404);
      });
    }, 60_000);

    it("switched off, the result and the withdrawal still name the web origin for the browser; asking stays 404", async () => {
      await started({ ...fake }, async (post, origin) => {
        const id = "00000000-0000-4000-8000-000000000001";
        for (const path of [`/public/checks/${id}/result`, `/public/checks/${id}/withdrawal`]) {
          const res = await fetch(`${origin}${path}`, {
            method: "OPTIONS",
            headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST" },
          });
          expect(res.headers.get("access-control-allow-origin"), path).toBe(
            "http://localhost:5173",
          );
        }
        expect((await post("/public/checks", ASK)).status).toBe(404);
      });
    }, 60_000);

    it("on with no Turnstile secret: 503, and one start-up line says why, without a value", async () => {
      const lines: string[] = [];
      vi.spyOn(console, "error").mockImplementation((m: unknown) => {
        lines.push(String(m));
      });
      await started(
        { LEVYRAIL_SIGNUPS_ENABLED: "false", LEVYRAIL_PUBLIC_CHECK: "on" },
        async (post) => {
          expect((await post("/public/checks", ASK)).status).toBe(503);
        },
      );
      const said = lines.filter((l) => l.includes("LEVYRAIL_PUBLIC_CHECK"));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/no human check is configured/);
      expect(said[0]).not.toMatch(/localhost|postgres:/);
    }, 60_000);
  },
);
