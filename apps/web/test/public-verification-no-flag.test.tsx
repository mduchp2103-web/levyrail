// The public page of a verification (`/rv/<public id>`) and Publish/Withdraw on the owner's page
// (`/v/<id>`) ship with the dashboard: no build flag hides them (coordinator, levyrail-ops #5
// 8082859093). Each case runs with the old flag unset, as a build that never heard of it, and with
// two public ids, one per workspace.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PUBLIC_VERIFICATION_TITLE } from "../src/PublicVerification.js";
import { Root } from "../src/Root.js";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
});

function client(asked: string[]) {
  return createApiClient(
    (url) => {
      asked.push(url instanceof Request ? url.url : url.toString());
      return Promise.resolve(
        new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } }),
      );
    },
    () => "",
  );
}

describe("no build flag hides the public verification", () => {
  it("the old flag is unset in this run", () => {
    expect(import.meta.env.VITE_PUBLIC_VERIFICATIONS).toBeUndefined();
  });

  it.each(["AbCdEfGhIjKlMnOpQrStUg", "QwErTyUiOpAsDfGhJkLzXw"])(
    "/rv/%s: Root mounts the page, names its tab and asks only that id",
    async (publicId) => {
      window.history.replaceState(null, "", `/rv/${publicId}`);
      const asked: string[] = [];
      render(
        <Root
          client={client(asked)}
          humanCheck={() => Promise.reject(new Error("not used"))}
          publicPages={{ publicMetrics: false, planReservations: false }}
        />,
      );
      await screen.findByRole("heading", { level: 1, name: "Levyrail verification" });
      expect(document.title).toBe(PUBLIC_VERIFICATION_TITLE);
      expect(asked.filter((u) => u.startsWith("/public/"))).toEqual([
        `/public/verifications/${publicId}`,
      ]);
    },
  );

  it("no source file reads the flag any more, and the owner's page always gets the publication API", () => {
    for (const file of ["App.tsx", "Root.tsx", "verification-publication.ts"]) {
      const src = readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");
      expect([file, src.includes("VITE_PUBLIC_VERIFICATIONS")]).toEqual([file, false]);
      expect([file, src.includes("verificationPublicationOn")]).toEqual([file, false]);
    }
    const app = readFileSync(join(import.meta.dirname, "..", "src", "App.tsx"), "utf8");
    expect(app).toMatch(/<VerificationPage[^>]*\bpublication=\{api\}/s);
  });
});
