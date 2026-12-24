/**
 * The part of the Claude Agent SDK's hook types this package uses, written structurally, so the
 * package needs the SDK at neither build nor run time: the hooks are plain functions that take and
 * return JSON objects. Written from `@anthropic-ai/claude-agent-sdk` 0.3.358 (`sdk.d.ts`:
 * `HookCallback`, `HookCallbackMatcher`, `SyncHookJSONOutput`, `PreToolUseHookInput`,
 * `PostToolUseHookInput`, `PostToolUseFailureHookInput`, `PermissionDeniedHookInput`,
 * `StopHookInput`); each value here is
 * assignable to that version's own type. The README names the tested version.
 */

/** The fields of a hook's input this package reads; the SDK sends more, which are ignored. */
export interface HookInput {
  readonly hook_event_name: string;
  readonly session_id: string;
  /** Present only inside a subagent. */
  readonly agent_id?: string;
  readonly tool_name?: string;
  readonly tool_input?: unknown;
  readonly tool_response?: unknown;
  readonly tool_use_id?: string;
  readonly stop_hook_active?: boolean;
}

/** The outputs this package returns: the SDK's synchronous hook output, in part. */
export type HookJSONOutput =
  | Record<string, never>
  | {
      hookSpecificOutput: {
        hookEventName: "PreToolUse";
        permissionDecision: "deny";
        permissionDecisionReason: string;
      };
    }
  | { hookSpecificOutput: { hookEventName: "PostToolUse"; additionalContext: string } }
  | { hookSpecificOutput: { hookEventName: "PostToolUseFailure"; additionalContext: string } }
  | { decision: "block"; reason: string };

export type HookCallback = (
  input: HookInput,
  toolUseID: string | undefined,
  options: { signal: AbortSignal },
) => Promise<HookJSONOutput>;

export interface HookCallbackMatcher {
  matcher?: string;
  hooks: HookCallback[];
  /** What a failure of these hooks does (not on `Stop`). */
  onFailure?: "continue" | "block";
}
