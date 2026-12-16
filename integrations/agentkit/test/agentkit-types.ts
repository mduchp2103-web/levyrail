// Not a test file: `tsc` checks it (pnpm typecheck). The stub of `src/agentkit.ts` must agree with
// the declarations of the pinned AgentKit version in `vendor/`, so a change on either side fails
// the type check (ADR-024 §2.1). `test/vendored.test.ts` checks that those declarations are the
// published ones.
import type * as AgentKit from "../vendor/agentkit-0.10.4/index.js";
import type * as Stub from "../src/agentkit.js";
import type { LevyrailActionProvider } from "../src/provider.js";

/**
 * False or `boolean` for a type that did not resolve (an import of a vendored file that fails is
 * not reported under `skipLibCheck`, and would make every check below hold), true otherwise.
 */
type Resolved<T> = T extends { readonly __unresolved: unique symbol } ? false : true;
/** Each assignable to the other (a strict `Equal` says no to two declarations of one shape). */
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;

export type Checks = [
  Holds<Resolved<AgentKit.Action["schema"]>>,
  Holds<Resolved<Parameters<AgentKit.ActionProvider["getActions"]>[0]>>,
  Holds<Resolved<Parameters<AgentKit.ActionProvider["supportsNetwork"]>[0]>>,
  Holds<Resolved<ReturnType<AgentKit.WalletProvider["getNetwork"]>>>,
  Holds<Mutual<Stub.Network, AgentKit.Network>>,
  Holds<Mutual<Stub.Action, AgentKit.Action>>,
  // the members of a wallet provider the stub names are exactly AgentKit's public ones, typed alike
  Holds<Mutual<keyof Stub.WalletProvider, keyof AgentKit.WalletProvider>>,
  Holds<AgentKit.WalletProvider extends Stub.WalletProvider ? true : false>,
  // a provider here is an AgentKit provider, and both bases have the same public members
  Holds<LevyrailActionProvider extends AgentKit.ActionProvider ? true : false>,
  Holds<Mutual<keyof Stub.ActionProvider, keyof AgentKit.ActionProvider>>,
  Holds<
    Mutual<
      ConstructorParameters<typeof Stub.ActionProvider>,
      ConstructorParameters<typeof AgentKit.ActionProvider>
    >
  >,
  Holds<
    Mutual<
      Parameters<Stub.ActionProvider["supportsNetwork"]>,
      Parameters<AgentKit.ActionProvider["supportsNetwork"]>
    >
  >,
  Holds<Mutual<ReturnType<Stub.ActionProvider["getActions"]>, AgentKit.Action[]>>,
];
