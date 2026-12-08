import { describe, expect, it } from "vitest";
import { isPrivateChat } from "../src/index.js";

// ADR-013 §2.3 (C4 on #902): an approval prompt goes only to a private one-to-one chat, never to a
// group or a channel; alerts may go to groups, prompts may not.
describe("isPrivateChat", () => {
  it("a Telegram user's chat (a positive id) is private; a group or channel (negative) is not", () => {
    expect(isPrivateChat("telegram", "123456789")).toBe(true);
    expect(isPrivateChat("telegram", "-123456789")).toBe(false);
    expect(isPrivateChat("telegram", "-1001234567890")).toBe(false);
  });

  it("a Slack direct message (D…) is private; a channel (C…) or private group (G…) is not", () => {
    expect(isPrivateChat("slack", "D0123ABCD")).toBe(true);
    expect(isPrivateChat("slack", "C0123ABCD")).toBe(false);
    expect(isPrivateChat("slack", "G0123ABCD")).toBe(false);
  });

  it("anything malformed is not private", () => {
    for (const [p, d] of [
      ["telegram", "0"],
      ["telegram", "0123"],
      ["telegram", "12.5"],
      ["telegram", "@anna"],
      ["telegram", "1".repeat(21)],
      ["slack", "d0123abcd"],
      ["slack", "D01"],
      ["slack", "D0123ABCD "],
      ["email", "a@b.example"],
    ] as const)
      expect(isPrivateChat(p, d), `${p} ${d}`).toBe(false);
  });
});
