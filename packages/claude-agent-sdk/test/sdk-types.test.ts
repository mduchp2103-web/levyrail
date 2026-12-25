// The hooks against the real SDK's types (an exact dev dependency; types only, so nothing of the
// SDK runs here). `tsc` checks this file; vitest only needs it to load.
import type { HookInput as SdkHookInput, Options } from "@anthropic-ai/claude-agent-sdk";
import { expect, expectTypeOf, it } from "vitest";
import type { HookInput } from "../src/hook-types.js";
import type { LevyrailHooks } from "../src/index.js";

type SdkHooks = NonNullable<Options["hooks"]>;

it("the hooks fit the SDK's Options, and every SDK hook input fits ours", () => {
  expectTypeOf<LevyrailHooks["hooks"]>().toExtend<SdkHooks>();
  expectTypeOf<SdkHookInput>().toExtend<HookInput>();
  // a negative control: a decision the SDK does not know must not fit
  type Wrong = { PreToolUse: { hooks: (() => Promise<{ decision: "maybe" }>)[] }[] };
  expectTypeOf<Wrong>().not.toExtend<SdkHooks>();
  expect(true).toBe(true);
});
