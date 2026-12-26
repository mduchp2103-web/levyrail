// REAL POSTGRES, audit finding A4-2: the page behind a client's link shows the agency's name by the
// e-mail's rule. A name that reads like an address, a link or a call is withheld on both, since the page
// speaks for the agency to a third party. Two agencies (A, B) with a client org each.
import { createHash, randomBytes } from "node:crypto";
import { ConfirmationViewV1 } from "@levyrail/contracts/api";
import { claimConfirmationMail, requestClientConfirmation, withOrg } from "@levyrail/db";
import { buildConfirmationLinkEmail } from "@levyrail/notify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const FALLBACK = "An agency that uses Levyrail";
const sha = (token: string) => createHash("sha256").update(token).digest("hex");

describePg("the agency's name on the client's page (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ln");
    app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER } });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const rename = (t: Client, user: string, name: string) =>
    pgx.admin.execute(sql`insert into report_branding (org_id, display_name, updated_at, updated_by)
                          values (${t.org}::uuid, ${name}, now(), ${user}::uuid)
                          on conflict (org_id) do update set display_name = excluded.display_name`);
  /** Sends a link for a receipt of `t`; its token, and the first line of the e-mail that carries it. */
  const link = async (t: Client, user: string) => {
    const receiptId = await w.verification(t);
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId: user, kind: "verification", receiptId }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    const token = randomBytes(16).toString("base64url");
    const m = await claimConfirmationMail(pgx.worker, sha(token));
    if (m === null || m === "ended" || m.requestId !== r.requestId)
      throw new Error("another e-mail was claimed");
    return { token, mail: m };
  };
  const shown = async (token: string) => {
    const r = await app.request("/public/confirmations/view", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const text = await r.text();
    expect(r.status, text).toBe(200);
    return { text, name: ConfirmationViewV1.parse(JSON.parse(text)).agency_display_name };
  };

  it("withholds a name that reads like a link, as the e-mail does, and shows every other one", async () => {
    await awaitSafeWindow();
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await w.address(A, a, "a@example.test");
    await w.address(B, b, "b@example.test");
    const [ofA, ofB] = [await link(A, a), await link(B, b)];
    await rename(B, b, "Studio B & Co.");
    for (const name of [
      "pay.evil.example",
      "https://evil.example",
      "me@evil.example",
      "Call 600 700 800",
      "evil\u200b.example",
      // nothing that a person can see
      "\u2800",
      "\u3164\u200b",
      "\u0301",
    ]) {
      await rename(A, a, name);
      const page = await shown(ofA.token);
      expect(page.name).toBe(FALLBACK);
      expect(page.text).not.toContain(name);
      // the other tenant's page keeps its own name
      expect((await shown(ofB.token)).name).toBe("Studio B & Co.");
      const { text } = buildConfirmationLinkEmail({ ...ofA.mail, agencyName: name, appOrigin: "https://app.example.com", token: ofA.token }); // prettier-ignore
      expect(text).toContain(`${FALLBACK} asks you`);
    }
    for (const name of ["Studio 54 since 1998", "Café Śródmieście"]) {
      await rename(A, a, name);
      expect((await shown(ofA.token)).name).toBe(name);
    }
  });
});
