// The first-run checklist (docs/api-spec-v1.md §4.17): six booleans, each computed when asked from
// the rows of the session's org alone, none stored. This file takes the session (any person of the
// org, no CSRF: a read), reads in one snapshot and checks the answer against the contract.
// Writes nothing. The org and the user come from the session, never from the request (hard rule 2).
import { OnboardingResponse } from "@levyrail/contracts/api";
import { readOnboarding, withOrgSnapshot } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { signedInPerson } from "./person-session.js";

export function registerOnboardingRoutes(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/v1/onboarding", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const { orgId, userId } = state.session;
    const steps = await withOrgSnapshot(deps.db, orgId, (tx) => readOnboarding(tx, { userId }));
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    const out = OnboardingResponse.safeParse({ steps });
    if (!out.success) throw new Error("the onboarding steps do not match their contract");
    return c.json(out.data, 200, { "Cache-Control": "no-store" });
  });
}
