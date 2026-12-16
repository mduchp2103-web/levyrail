/**
 * The part of AgentKit's types this package uses, stated here so AgentKit is a peer dependency and
 * not an install of this repository (ADR-024 §2.1). AgentKit finds a provider's actions by calling
 * `supportsNetwork` and `getActions`, by name, so a class with this shape is an AgentKit provider.
 * `test/agentkit-types.ts` checks these types against the declarations of the pinned version in
 * `vendor/`, so `tsc` fails when the two disagree.
 */
import type { z } from "zod";

/** The network a wallet provider is connected to. */
export interface Network {
  protocolFamily: string;
  networkId?: string;
  chainId?: string;
}

/** What this package may ask of the agent's wallet provider: AgentKit's public members. */
export interface WalletProvider {
  getAddress(): string;
  getNetwork(): Network;
  getName(): string;
  getBalance(): Promise<bigint>;
  nativeTransfer(to: string, value: string): Promise<string>;
}

/** One action an agent can call: its arguments are what `schema` parses. */
export interface Action<TActionSchema extends z.ZodSchema = z.ZodSchema> {
  name: string;
  description: string;
  schema: TActionSchema;
  invoke: (args: z.infer<TActionSchema>) => Promise<string>;
}

/** AgentKit's provider base class, without its decorator: each action is listed by `getActions`. */
export abstract class ActionProvider<TWalletProvider extends WalletProvider = WalletProvider> {
  readonly name: string;
  readonly actionProviders: ActionProvider<TWalletProvider>[];

  constructor(name: string, actionProviders: ActionProvider<TWalletProvider>[]) {
    this.name = name;
    this.actionProviders = actionProviders;
  }

  abstract getActions(walletProvider: TWalletProvider): Action[];
  abstract supportsNetwork(network: Network): boolean;
}
