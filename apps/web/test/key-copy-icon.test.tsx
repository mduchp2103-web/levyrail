// C12 S1 on #2010: every control has its 16px icon, so "Copy key" is the shared Button with the
// copy icon, as Settings → General's "Copy ID" is. Two keys, as two orgs would get them.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SecretKey } from "../src/SecretKey.js";

afterEach(cleanup);

describe.each(["lr_test_org_a_secret", "lr_test_org_b_secret"])(
  "the Copy key button (%s)",
  (key) => {
    it("carries the copy icon, hidden from the accessible name", () => {
      render(<SecretKey secret={key} copy={() => Promise.resolve()} />);
      const button = screen.getByRole("button", { name: "Copy key" });
      expect(button.querySelector("svg")).not.toBeNull();
    });
  },
);
