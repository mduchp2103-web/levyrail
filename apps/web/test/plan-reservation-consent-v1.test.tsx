import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PlanReservationPage } from "../src/PlanReservation.js";

afterEach(cleanup);

/** The consent sentence as approved for `plan-reservation-v1` (ADR-022 §7), verbatim. */
const CONSENT_V1 =
  "Levyrail may keep my email address, the plan I chose and my number of clients for up to 12 months, to ask me to confirm the address and then to write to me once about this plan. Nothing is charged and nothing is promised.";

function open() {
  const bodies: unknown[] = [];
  const client = createApiClient(
    (_url, init) => {
      bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : init?.body);
      return Promise.resolve(
        new Response("{}", { status: 202, headers: { "Content-Type": "application/json" } }),
      );
    },
    () => "",
  );
  render(<PlanReservationPage client={client} humanCheck={() => Promise.resolve("tok-1")} />);
  return bodies;
}

/** The privacy paragraph under the consent box. */
const privacy = () =>
  [...document.querySelectorAll("main p")].find((p) => p.textContent.startsWith("Privacy:"));

describe("/reserve: the approved consent wording, plan-reservation-v1", () => {
  it("shows the approved sentence next to the box and sends its id", async () => {
    const bodies = open();
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(screen.getByRole("radio", { name: "Plan 1" }));
    fireEvent.change(screen.getByLabelText("Number of clients"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("checkbox", { name: CONSENT_V1 }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reserve a place" }));
      await Promise.resolve();
    });
    await screen.findByText(/Your place is noted/);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ consent: true, consent_text_version: "plan-reservation-v1" });
  });

  it("the privacy summary matches the approved section: no claim that no IP data is kept", () => {
    open();
    const text = privacy()?.textContent ?? "";
    expect(text).not.toMatch(/no IP address/i);
    expect(text).toMatch(/one-way code made from your IP address/);
    expect(text).toMatch(/for at most three days\./);
    expect(text).not.toMatch(/one day/);
    expect(text).toMatch(/number of clients/);
  });

  it("links to the full privacy section on the landing", () => {
    open();
    const link = privacy()?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://levyrail.com/privacy#reserve");
    expect(link?.textContent).toBe("How we handle a reservation");
  });
});
