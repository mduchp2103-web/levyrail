import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noHumanCheck = () => Promise.reject(new Error("not used"));

describe("app shell: a session check the API refused for a reason of its own", () => {
  it.each([
    ["a 500", 500, "internal"],
    ["a 503", 503, "service_unavailable"],
    ["a 403 that is not a locked account", 403, "forbidden_scope"],
  ])(
    "%s is 'could not reach', never the sign-in form and never a signed-in screen",
    async (_, status, code) => {
      const client = createApiClient(
        () => Promise.resolve(json(status, { code })),
        () => "",
      );
      render(<App client={client} humanCheck={noHumanCheck} />);
      await screen.findByText("Could not reach Levyrail.");
      expect(screen.queryByLabelText("E-mail")).toBeNull();
      expect(screen.queryByText(/Signed in as/)).toBeNull();
    },
  );
});
