import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PlanReservationPage } from "../src/PlanReservation.js";
import { button, drop, press } from "./keyboard-helpers.js";

afterEach(cleanup);

const CONSENT =
  "Levyrail may keep my email address, the plan I chose and my number of clients for up to 12 months, to ask me to confirm the address and then to write to me once about this plan. Nothing is charged and nothing is promised.";

describe("the reservation form asks for its own human-check action (ADR-022 §4)", () => {
  it("asks the human check for the plan_reservation action, never the default magic_link", async () => {
    const asked: unknown[][] = [];
    const client = createApiClient(
      () =>
        Promise.resolve(
          new Response("{}", { status: 202, headers: { "Content-Type": "application/json" } }),
        ),
      () => "",
    );
    render(
      <PlanReservationPage
        client={client}
        humanCheck={(...a) => {
          asked.push(a);
          return Promise.resolve("tok-1");
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText<HTMLInputElement>("E-mail"), {
      target: { value: "someone@example.com" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Plan 2" }));
    fireEvent.change(screen.getByLabelText<HTMLInputElement>("Number of clients"), {
      target: { value: "3" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: CONSENT }));
    await act(async () => {
      press(button("Reserve a place"));
      drop();
      await Promise.resolve();
    });
    expect(asked).toEqual([["plan_reservation"]]);
  });
});
