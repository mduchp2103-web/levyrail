// ADR-022 §7, issue #1584: the placeholder consent text `plan-reservation-v0` leaves the closed list
// once the form sends `plan-reservation-v1` (#1600): a reservation that names it is refused, and
// the spec and the OpenAPI document no longer offer it.
import {
  CONSENT_TEXT_VERSIONS,
  PlanReservationRequest,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec } from "./doc.js";

const reservation = {
  email: "someone@example.com",
  plan: "plan_2",
  clients: 1,
  consent: true,
  consent_text_version: "plan-reservation-v1",
  human_check: "token",
};

describe("plan-reservation-v0 is no longer a consent text (ADR-022 §7)", () => {
  it("is not in the list and a reservation naming it is refused; v1 is taken", () => {
    expect(CONSENT_TEXT_VERSIONS).toEqual(["plan-reservation-v1"]);
    const v0 = { ...reservation, consent_text_version: "plan-reservation-v0" };
    expect(PlanReservationRequest.safeParse(v0).success).toBe(false);
    expect(PlanReservationRequest.safeParse(reservation).success).toBe(true);
  });

  it("is in neither the OpenAPI document nor the spec's example body", () => {
    expect(JSON.stringify(loadDoc())).not.toContain("plan-reservation-v0");
    const spec = loadSpec();
    const at = spec.indexOf("`POST /public/plan-reservations` reserves");
    expect(at).toBeGreaterThan(-1);
    const section = spec.slice(at, at + 2000); // §6.6c: the route's text and its example body
    expect(section).toContain('"consent_text_version": "plan-reservation-v1"');
    expect(section).not.toContain('"consent_text_version": "plan-reservation-v0"');
  });
});
