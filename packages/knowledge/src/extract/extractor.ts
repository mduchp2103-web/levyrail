import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import {
  type Rational,
  add,
  compare,
  div,
  mul,
  parseDecimal,
  rational,
  toDecimalString,
} from "@levyrail/money";
import { z } from "zod";
import { readYaml } from "../issues.js";
import type { Clock } from "../fetch/clock.js";
import { systemClock } from "../fetch/clock.js";
import { type KnowledgeDirs, toYaml } from "./dirs.js";
import type { Pack } from "./pack.js";
import { type RunFile, runAnswerSchema, runSchema } from "./runs.js";

/** What an extractor produced: a run file, or a hand-off to a Claude Code session. */
export type ExtractorOutcome =
  { kind: "handoff"; instructions: string } | { kind: "run"; file: string; run: RunFile };

export interface Extractor {
  readonly name: string;
  extract(pack: Pack, runId: string): Promise<ExtractorOutcome>;
}

/** Calls nothing: the pack's INSTRUCTIONS.md is worked by a Claude Code session. */
export class SessionExtractor implements Extractor {
  readonly name = "claude-code-session";
  extract(pack: Pack): Promise<ExtractorOutcome> {
    return Promise.resolve({ kind: "handoff", instructions: join(pack.dir, "INSTRUCTIONS.md") });
  }
}

// ---------- API extractor (from December; never run in CI) ----------

const decimalString = z.string().regex(/^\d+(\.\d+)?$/);

export const extractorConfigSchema = z.strictObject({
  model: z.string().min(1),
  /** Per-run ceiling, USD. The run is refused before the call if the estimate exceeds it. */
  max_cost_usd: decimalString,
  input_price_per_mtok: decimalString,
  output_price_per_mtok: decimalString,
  max_output_tokens: z.number().int().positive(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
  /** Rough characters-per-token used only for the pre-call cost estimate. */
  chars_per_token: z.number().int().positive().default(3),
});

export type ExtractorConfig = z.output<typeof extractorConfigSchema>;

export function loadExtractorConfig(dirs: KnowledgeDirs): ExtractorConfig {
  const { data, issues } = readYaml(dirs.extractorConfig, extractorConfigSchema);
  if (data === undefined)
    throw new Error(`Invalid ${dirs.extractorConfig}: ${issues.map((i) => i.message).join("; ")}`);
  return data;
}

export interface TransportRequest {
  model: string;
  maxTokens: number;
  effort: ExtractorConfig["effort"];
  system: string;
  user: string;
}

export interface TransportResponse {
  text: string;
  model: string;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
}

/** The one network seam: swapped for a fake client in tests. */
export type Transport = (req: TransportRequest) => Promise<TransportResponse>;

/** Real transport: Anthropic SDK, streaming (long input), ANTHROPIC_API_KEY from the environment. */
export function anthropicTransport(client: Anthropic = new Anthropic()): Transport {
  return async (req) => {
    const message = await client.beta.messages
      .stream({
        model: req.model,
        max_tokens: req.maxTokens,
        // On a policy refusal the API re-runs the request on a fallback model it picks.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: req.effort },
        system: req.system,
        messages: [{ role: "user", content: req.user }],
      })
      .finalMessage();
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    return {
      text,
      model: message.model,
      stopReason: message.stop_reason,
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
    };
  };
}

/** Shortest exact decimal form of a terminating rational (cost figures, not tax). */
function exactDecimal(r: Rational): string {
  for (let scale = 0; scale <= 30; scale++) {
    try {
      return toDecimalString(r, scale);
    } catch {
      // not representable at this scale yet
    }
  }
  throw new Error("cost is not a terminating decimal");
}

const MILLION = rational(1_000_000n);

export const costUsd = (
  cfg: ExtractorConfig,
  inputTokens: number,
  outputTokens: number,
): Rational =>
  add(
    div(mul(rational(BigInt(inputTokens)), parseDecimal(cfg.input_price_per_mtok)), MILLION),
    div(mul(rational(BigInt(outputTokens)), parseDecimal(cfg.output_price_per_mtok)), MILLION),
  );

const apiAnswersSchema = z.strictObject({ answers: z.array(runAnswerSchema) });

/** Pulls the JSON object out of the reply (bare, or inside a ```json fence). */
function parseAnswers(text: string): z.output<typeof apiAnswersSchema> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const body = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  return apiAnswersSchema.parse(JSON.parse(body));
}

/**
 * Sends the pack (instructions, questions, pinned snapshot texts) in one request and writes
 * knowledge/runs/<JUR>/<runId>.yaml with token counts and the estimated cost.
 */
export class ApiExtractor implements Extractor {
  readonly name: string;
  constructor(
    private readonly dirs: KnowledgeDirs,
    private readonly cfg: ExtractorConfig,
    private readonly transport: Transport,
    private readonly clock: Clock = systemClock,
  ) {
    this.name = `api:${cfg.model}`;
  }

  async extract(pack: Pack, runId: string): Promise<ExtractorOutcome> {
    const instructions = readFileSync(join(pack.dir, "INSTRUCTIONS.md"), "utf8");
    const questions = readFileSync(join(pack.dir, "questions.yaml"), "utf8");
    const snapshots = pack.snapshots
      .map(
        (s) =>
          `<snapshot source="${s.source}" sha="${s.snapshot}" tier="${String(s.tier)}">\n${readFileSync(join(this.dirs.root, s.path), "utf8")}\n</snapshot>`,
      )
      .join("\n\n");
    const user = [
      `Pack ${pack.packId}. Reply with one JSON object {"answers": [...]} using the run-file answer fields.`,
      "<questions>",
      questions,
      "</questions>",
      snapshots,
    ].join("\n");
    const estimate = costUsd(
      this.cfg,
      Math.ceil((instructions.length + user.length) / this.cfg.chars_per_token),
      this.cfg.max_output_tokens,
    );
    if (compare(estimate, parseDecimal(this.cfg.max_cost_usd)) > 0) {
      throw new Error(
        `estimated cost ${exactDecimal(estimate)} USD exceeds max_cost_usd ${this.cfg.max_cost_usd}`,
      );
    }
    const startedAt = new Date(this.clock.now()).toISOString();
    const res = await this.transport({
      model: this.cfg.model,
      maxTokens: this.cfg.max_output_tokens,
      effort: this.cfg.effort,
      system: instructions,
      user,
    });
    if (res.stopReason !== "end_turn")
      throw new Error(`model stopped with ${String(res.stopReason)}; no run written`);
    const run: RunFile = runSchema.parse({
      jurisdiction: pack.jurisdiction,
      run_id: runId,
      extractor: `api:${res.model}`,
      prompt_version: pack.promptVersion,
      pack_id: pack.packId,
      started_at: startedAt,
      finished_at: new Date(this.clock.now()).toISOString(),
      usage: {
        input_tokens: res.inputTokens,
        output_tokens: res.outputTokens,
        estimated_cost_usd: exactDecimal(costUsd(this.cfg, res.inputTokens, res.outputTokens)),
      },
      answers: parseAnswers(res.text).answers,
    });
    const file = join(this.dirs.runsDir, pack.jurisdiction, `${runId}.yaml`);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, toYaml(run), { flag: "wx" });
    return { kind: "run", file, run };
  }
}
