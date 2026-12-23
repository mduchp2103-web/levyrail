import type { Adapter, VerifyObjectRule } from "./adapter.js";
import { ACTION_TYPE_PATTERN, type ExecutionMode } from "./snapshot.js";

export type RegistryRefusal = "unknown_action_type" | "execution_mode_not_allowed";

export interface AdapterRegistry {
  /** The adapter for a type in a mode, or why the proposal is refused (`422` / `403`). */
  resolve(type: string, mode: ExecutionMode): Adapter | { readonly refused: RegistryRefusal };
  /**
   * Whether `type` is a reverse type (ADR-020 §3.1), whatever the mode: the propose route asks
   * this before `resolve`, so its refusal (`undo_only_type`, amendment A1) never depends on a
   * mode. False for an unknown type.
   */
  undoOnly(type: string): boolean;
  /**
   * The adapter, provider and object rule of a type a verify-only call may name (ADR-032 §3.2);
   * `null` for an unknown type, a type with no verify-only declaration and a reverse type, which the route
   * answers as `422 type_not_verifiable`.
   */
  verifiable(type: string): Verifiable | null;
}

export interface Verifiable {
  readonly adapter: Adapter;
  readonly provider: string;
  readonly rule: VerifyObjectRule;
}

const PROVIDER_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const RULE_KINDS = ["in_payload", "from_caller", "by_key"];

const DOMAIN_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const isDomain = (t: Adapter["types"]): t is { readonly domain: string } => !Array.isArray(t);

/**
 * The list of action types that can be proposed lives here, in code (ADR-006 §2.1): the database
 * checks only the format. A wrong registration stops the process at start-up, never a request.
 */
export function createRegistry(adapters: readonly Adapter[]): AdapterRegistry {
  const exact = new Map<string, Adapter>();
  const verifiables = new Map<string, Verifiable>();
  const domains = new Map<string, Adapter>();
  for (const a of adapters) {
    if (a.modes.length === 0) throw new Error("adapter registry: an adapter has no mode");
    for (const m of a.modes as readonly string[])
      if (m !== "managed" && m !== "delegated")
        throw new Error(`adapter registry: unknown mode ${m}`);
    const c = a.capabilities;
    if (a.modes.includes("managed") && !(c.execute && typeof a.execute === "function"))
      throw new Error("adapter registry: managed mode needs the execute capability and method");
    if (c.execute !== (typeof a.execute === "function"))
      throw new Error("adapter registry: the execute capability and method must agree");
    if (c.observe !== (typeof a.observe_result === "function"))
      throw new Error("adapter registry: the observe capability and method must agree");
    if (c.report_cost !== (typeof a.report_cost === "function"))
      throw new Error("adapter registry: the report_cost capability and method must agree");
    // A reverse type is named exactly: a whole domain is never undo-only.
    if (a.undo_only !== undefined && ((a.undo_only as unknown) !== true || isDomain(a.types)))
      throw new Error("adapter registry: undo_only is true, on exact types only");
    if (a.verify_only !== undefined) {
      const v = a.verify_only as unknown;
      if (v === null || typeof v !== "object")
        throw new Error("adapter registry: verify_only is not an object");
      const r = (v as { rule?: unknown }).rule;
      if (r === null || typeof r !== "object")
        throw new Error("adapter registry: verify_only has an invalid object rule");
      if (isDomain(a.types) || a.undo_only !== undefined)
        throw new Error("adapter registry: verify_only is on exact forward types only");
      if (!c.verify || !c.observe)
        throw new Error("adapter registry: verify_only needs the verify and observe capabilities");
      const provider = (v as { provider?: unknown }).provider;
      if (typeof provider !== "string" || !PROVIDER_PATTERN.test(provider))
        throw new Error("adapter registry: verify_only has an invalid provider");
      const rule = r as {
        kind?: unknown;
        objectIdOf?: unknown;
        objectKeyOf?: unknown;
        canonicalObjectId?: unknown;
      };
      if (
        !RULE_KINDS.includes(rule.kind as string) ||
        (rule.kind === "in_payload") !== (typeof rule.objectIdOf === "function") ||
        (rule.kind === "by_key") !== (typeof rule.objectKeyOf === "function") ||
        (rule.canonicalObjectId !== undefined &&
          (rule.kind === "by_key" || typeof rule.canonicalObjectId !== "function"))
      )
        throw new Error("adapter registry: verify_only has an invalid object rule");
      // The value checked here is the one answered: a later change to the adapter is not seen.
      if (!isDomain(a.types))
        for (const t of a.types)
          verifiables.set(t, { adapter: a, provider, rule: r as VerifyObjectRule });
    }
    if (isDomain(a.types)) {
      const d = a.types.domain;
      if (!DOMAIN_PATTERN.test(d)) throw new Error(`adapter registry: invalid domain ${d}`);
      if (domains.has(d)) throw new Error(`adapter registry: two adapters for domain ${d}`);
      domains.set(d, a);
    } else {
      if (a.types.length === 0) throw new Error("adapter registry: an adapter has no type");
      for (const t of a.types) {
        if (!ACTION_TYPE_PATTERN.test(t)) throw new Error(`adapter registry: invalid type ${t}`);
        if (exact.has(t)) throw new Error(`adapter registry: two adapters for type ${t}`);
        exact.set(t, a);
      }
    }
  }
  // One answer per type: an exact type inside a served domain would be ambiguous.
  for (const t of exact.keys()) {
    const d = t.slice(0, t.indexOf("."));
    if (domains.has(d)) throw new Error(`adapter registry: type ${t} is inside domain ${d}`);
  }
  const find = (type: string) => exact.get(type) ?? domains.get(type.slice(0, type.indexOf(".")));
  return {
    undoOnly(type) {
      if (typeof type !== "string" || !ACTION_TYPE_PATTERN.test(type)) return false;
      return find(type)?.undo_only === true;
    },
    verifiable(type) {
      if (typeof type !== "string" || !ACTION_TYPE_PATTERN.test(type)) return null;
      return verifiables.get(type) ?? null;
    },
    resolve(type, mode) {
      if (typeof type !== "string" || !ACTION_TYPE_PATTERN.test(type)) {
        return { refused: "unknown_action_type" };
      }
      const adapter = find(type);
      if (adapter === undefined) return { refused: "unknown_action_type" };
      if (!adapter.modes.includes(mode)) return { refused: "execution_mode_not_allowed" };
      return adapter;
    },
  };
}
