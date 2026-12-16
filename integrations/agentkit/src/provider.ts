/**
 * The Levyrail action provider for AgentKit (ADR-024): the six tools of the MCP server as AgentKit
 * actions, over `@levyrail/sdk`. Their inputs and what each does are stated once in the SDK
 * (`TOOL_INPUTS`, `createToolCalls`), so an agent gets the same answers here as from the MCP server.
 * Every call goes to the public v1 API with the agent's key: the key decides whose actions these are,
 * and no action takes a tenant, a key or a token. The key never appears in an answer.
 */
import {
  createClient,
  createToolCalls,
  failure,
  redact,
  TOOL_DESCRIPTIONS,
  type ClientOptions,
  type LevyrailClient,
  type ToolAnswer,
  type ToolCalls,
  type ToolInput,
  type ToolName,
} from "@levyrail/sdk";
import { ActionProvider, type Action, type Network } from "./agentkit.js";
import { toolInput } from "./tool-inputs.js";

/** The actions, in this order, under exactly these names (not prefixed with the provider's name). */
export const ACTION_NAMES = [
  "propose_action",
  "check_budget",
  "get_action",
  "list_actions",
  "report_result",
  "get_receipt",
] as const satisfies readonly ToolName[];

/**
 * The networks of ADR-009 as amended by ADR-019a §3.1, by CAIP-2 id. Which of them Levyrail accepts,
 * and whether mainnet is on, is the server's answer.
 */
const EVM_CHAINS: Readonly<Record<string, string>> = {
  "8453": "eip155:8453",
  "84532": "eip155:84532",
};
const SOLANA_NETWORKS: Readonly<Record<string, string>> = {
  "solana-mainnet": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
};

/** AgentKit's description of a network as a CAIP-2 id, or `undefined` off the closed list. */
export function caip2(network: Network): string | undefined {
  const { protocolFamily, chainId, networkId } = network;
  if (protocolFamily === "evm" && chainId !== undefined && Object.hasOwn(EVM_CHAINS, chainId))
    return EVM_CHAINS[chainId];
  if (
    protocolFamily === "svm" &&
    networkId !== undefined &&
    Object.hasOwn(SOLANA_NETWORKS, networkId)
  )
    return SOLANA_NETWORKS[networkId];
  return undefined;
}

const X402_REPORT =
  "This is an x402.payment action: it is reported only by pay_x402, which pays it and reports what " +
  "was paid. Nothing was reported.";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The text an agent reads: the same texts as the MCP server's, a failure marked as one. */
const text = ({ isError, texts }: ToolAnswer): string =>
  (isError ? "Error: " : "") + texts.join("\n\n");

export class LevyrailActionProvider extends ActionProvider {
  readonly #apiKey: string;
  readonly #client: LevyrailClient;
  readonly #calls: ToolCalls;

  constructor(options: ClientOptions) {
    super("levyrail", []);
    this.#apiKey = options.apiKey;
    this.#client = createClient(options);
    this.#calls = createToolCalls(this.#client, { apiKey: options.apiKey });
  }

  supportsNetwork(network: Network): boolean {
    return caip2(network) !== undefined;
  }

  /**
   * The actions, listed here rather than by AgentKit's decorator, which renames them. None uses the
   * wallet provider AgentKit passes.
   */
  getActions(): Action[] {
    return ACTION_NAMES.map((name) => this.#action(name));
  }

  #action(name: ToolName): Action {
    const schema = toolInput(name);
    // each call's input type is its own tool's: the parse below gives exactly that
    const call = (
      name === "report_result"
        ? (i: ToolInput<"report_result">) => this.#report(i)
        : this.#calls[name]
    ) as (input: unknown) => Promise<ToolAnswer>;
    return {
      name,
      description: TOOL_DESCRIPTIONS[name],
      schema,
      // AgentKit hands over the arguments as the agent gave them: parsed here, whatever the framework
      invoke: async (args: unknown) => {
        const parsed = schema.safeParse(args);
        if (!parsed.success) {
          const errors = parsed.error.issues.map((i) => ({ path: i.path, message: i.message }));
          const f = { code: "invalid_request", status: null, retryable: false, errors };
          return text({ isError: true, texts: [redact(JSON.stringify(f), this.#apiKey)] });
        }
        return text(await call(parsed.data));
      },
    };
  }

  /** `report_result`, refused for an `x402.payment` action before anything is asked for (§2.2). */
  async #report(input: ToolInput<"report_result">): Promise<ToolAnswer> {
    let action: unknown;
    try {
      action = await this.#client.actions.get(input.action_id);
    } catch (e) {
      const f = { ...failure(e, null), step: "read" };
      return { isError: true, texts: [redact(JSON.stringify(f), this.#apiKey)] };
    }
    if (isRecord(action) && action.type === "x402.payment")
      return { isError: true, texts: [X402_REPORT] };
    return this.#calls.report_result(input);
  }
}

/** The Levyrail action provider for an agent's Levyrail key (`baseUrl` follows the SDK's rule). */
export const levyrailActionProvider = (options: ClientOptions): LevyrailActionProvider =>
  new LevyrailActionProvider(options);
