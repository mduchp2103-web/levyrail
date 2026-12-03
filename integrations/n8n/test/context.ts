// A stand-in for the n8n execute context (IExecuteFunctions): only what the node uses. It is NOT
// n8n: parameters are plain values (no expressions), defaults come from the node's description.
import type { IExecuteFunctions, INodeExecutionData, INodeProperties } from "n8n-workflow";
import { Levyrail } from "../src/index.js";

export interface RunOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** One map of parameters per input item. */
  readonly items: readonly Record<string, unknown>[];
  readonly continueOnFail?: boolean;
}

/** Every line any logger or console call wrote while the node ran. */
export const logs: string[] = [];

const node = new Levyrail();
const byName = new Map<string, INodeProperties>();
for (const p of node.description.properties) if (!byName.has(p.name)) byName.set(p.name, p);

export async function runNode(o: RunOptions): Promise<Record<string, unknown>[]> {
  const log = (...a: unknown[]) => logs.push(a.map((x) => JSON.stringify(x)).join(" "));
  const ctx = {
    getInputData: () => o.items.map(() => ({ json: {} })),
    getNodeParameter: (name: string, i: number, fallback?: unknown) => {
      const item = o.items[i] ?? {};
      if (Object.hasOwn(item, name)) return item[name];
      return byName.get(name)?.default ?? fallback;
    },
    getCredentials: () => Promise.resolve({ baseUrl: o.baseUrl, apiKey: o.apiKey }),
    continueOnFail: () => o.continueOnFail ?? false,
    getNode: () => ({
      id: "n1",
      name: "Levyrail",
      type: "levyrail",
      typeVersion: 1,
      position: [0, 0],
      parameters: {},
    }),
    logger: { debug: log, info: log, warn: log, error: log },
  } as unknown as IExecuteFunctions;
  const out: INodeExecutionData[][] = await node.execute.call(ctx);
  return (out[0] ?? []).map((d) => d.json);
}
