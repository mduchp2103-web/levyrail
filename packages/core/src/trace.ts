import type { RulePack, RuleValue } from "@levyrail/knowledge";
import { type CodeName, CODES, code } from "./codes.js";
import type { ProcedureStep } from "./procedure.js";

export type HaltStatus = "needs_review" | "pending_validation" | "unsupported";

/** Stops the procedure: the engine never guesses past a gap. */
export class Halt extends Error {
  constructor(
    readonly status: HaltStatus,
    readonly reason: string,
  ) {
    super(reason);
  }
}

export interface RuleRef {
  rule_id: string;
  kind: "procedure" | "rule_pack";
  /** Rule pack refs: the country and the value's path in the pack. */
  jurisdiction?: string;
  path?: string;
  value?: unknown;
  /** Procedure refs: where the law says it. */
  article?: string;
  url?: string;
  source?: string;
  snapshot?: string;
  location?: string;
  citations?: readonly { source: string; snapshot: string; location: string }[];
}

export type Packs = Readonly<Record<string, RulePack>>;

const refKey = (r: RuleRef): string =>
  `${r.rule_id}\u0000${r.jurisdiction ?? ""}\u0000${r.path ?? ""}`;

/** Collects what the engine used and why, in a stable order. */
export class Trace {
  private readonly explanations = new Set<string>();
  private readonly reviews = new Set<string>();
  private readonly refs = new Map<string, RuleRef>();
  private readonly packsRead = new Set<string>();

  constructor(
    private readonly packs: Packs,
    /** YYYY-MM-DD of the tax point: packs must be in force on that day. */
    private readonly taxPointDay: string,
  ) {}

  explain(name: CodeName, detail?: string): void {
    this.explanations.add(code(name, detail));
  }

  /** Stops with a catalogued code; the code's kind decides the status. */
  halt(name: CodeName, detail?: string): never {
    const kind = CODES[name].kind;
    if (kind === "explanation") throw new Error(`${name} is not a stopping code`);
    const reason = code(name, detail);
    this.reviews.add(reason);
    throw new Halt(kind, reason);
  }

  procedure(step: ProcedureStep): void {
    const ref: RuleRef = {
      rule_id: step.rule_id,
      kind: "procedure",
      article: `${step.instrument}, ${step.article}`,
      url: step.url,
      source: step.source,
      snapshot: step.snapshot,
      location: step.location,
    };
    this.refs.set(refKey(ref), ref);
  }

  /** The pack of `jurisdiction`, in force on the tax point; halts otherwise. */
  pack(jurisdiction: string): RulePack {
    const pack = this.packs[jurisdiction];
    if (pack === undefined || pack.meta.jurisdiction !== jurisdiction) {
      return this.halt("NO_RULE_PACK", jurisdiction);
    }
    const { valid_from, valid_to } = pack.meta;
    if (valid_from > this.taxPointDay || (valid_to !== null && valid_to <= this.taxPointDay)) {
      return this.halt("NO_RULE_PACK", jurisdiction);
    }
    this.packsRead.add(jurisdiction);
    if (pack.meta.status !== "active") return this.halt("RULE_PACK_NOT_ACTIVE", jurisdiction);
    return pack;
  }

  /** Reads one value by its path ("b2b.reverse_charge"); halts if it is needs_review. */
  value(pack: RulePack, path: string): unknown {
    const jur = pack.meta.jurisdiction;
    let node: unknown = pack;
    for (const part of path.split(".")) {
      node =
        typeof node === "object" && node !== null
          ? (node as Record<string, unknown>)[part]
          : undefined;
    }
    const rv = node as RuleValue | undefined;
    if (rv === undefined || typeof rv !== "object" || !("status" in rv)) {
      return this.halt("RULE_VALUE_INVALID", `${jur}.${path}`);
    }
    this.refs.set(refKey({ rule_id: rv.rule_id, kind: "rule_pack", jurisdiction: jur, path }), {
      rule_id: rv.rule_id,
      kind: "rule_pack",
      jurisdiction: jur,
      path,
      value: rv.value,
      citations: rv.citations.map((c) => ({
        source: c.source,
        snapshot: c.snapshot,
        location: c.location,
      })),
    });
    if (rv.status === "needs_review") return this.halt("RULE_VALUE_NEEDS_REVIEW", `${jur}.${path}`);
    return rv.value;
  }

  /**
   * Reads a value only if the pack holds it as `ok`; otherwise undefined, without halting. For a
   * rule the engine can replace by a more cautious stop of its own.
   */
  peek(pack: RulePack, path: string): unknown {
    let node: unknown = pack;
    for (const part of path.split(".")) {
      node =
        typeof node === "object" && node !== null
          ? (node as Record<string, unknown>)[part]
          : undefined;
    }
    const rv = node as RuleValue | undefined;
    if (rv === undefined || typeof rv !== "object" || rv.status !== "ok") return undefined;
    return this.value(pack, path);
  }

  /** The rule_id of a value (read through `value` first, so it is in the refs). */
  ruleId(pack: RulePack, path: string): string {
    this.value(pack, path);
    let node: unknown = pack;
    for (const part of path.split(".")) node = (node as Record<string, unknown>)[part];
    return (node as RuleValue).rule_id;
  }

  bool(pack: RulePack, path: string): boolean {
    const v = this.value(pack, path);
    return typeof v === "boolean"
      ? v
      : this.halt("RULE_VALUE_INVALID", `${pack.meta.jurisdiction}.${path}`);
  }

  enumValue<T extends string>(pack: RulePack, path: string, allowed: readonly T[]): T {
    const v = this.value(pack, path);
    return typeof v === "string" && (allowed as readonly string[]).includes(v)
      ? (v as T)
      : this.halt("RULE_VALUE_INVALID", `${pack.meta.jurisdiction}.${path}`);
  }

  stringList(pack: RulePack, path: string): readonly string[] {
    const v = this.value(pack, path);
    return Array.isArray(v) && v.every((x) => typeof x === "string")
      ? v
      : this.halt("RULE_VALUE_INVALID", `${pack.meta.jurisdiction}.${path}`);
  }

  count(pack: RulePack, path: string): number {
    const v = this.value(pack, path);
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      ? v
      : this.halt("RULE_VALUE_INVALID", `${pack.meta.jurisdiction}.${path}`);
  }

  /** A decimal written as a string in the pack (rates are never numbers). */
  decimalString(pack: RulePack, path: string): string {
    const v = this.value(pack, path);
    return typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v)
      ? v
      : this.halt("RULE_VALUE_INVALID", `${pack.meta.jurisdiction}.${path}`);
  }

  get explanationCodes(): string[] {
    return [...this.explanations].sort();
  }

  get reviewReasons(): string[] {
    return [...this.reviews].sort();
  }

  get ruleRefs(): RuleRef[] {
    return [...this.refs.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, r]) => r);
  }

  get rulePacksRead(): string[] {
    return [...this.packsRead].sort();
  }
}
