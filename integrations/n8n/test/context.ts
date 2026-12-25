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
  /** n8n's id of the execution; a run of the same node again in it (Retry On Fail) has the same. */
  readonly executionId?: string;
  /** n8n's run index of the node in the execution: a loop runs it again with the next one. */
  readonly runIndex?: number;
  /** The json of each input item (default: empty). Nothing in it may reach a request. */
  readonly inputs?: readonly Record<string, unknown>[];
}
let executions = 0;

/** Every line any logger or console call wrote while the node ran. */
export const logs: string[] = [];

const node = new Levyrail();
const byName = new Map<string, INodeProperties>();
for (const p of node.description.properties) if (!byName.has(p.name)) byName.set(p.name, p);

/** The json of each output item. */
export const runNode = async (o: RunOptions): Promise<Record<string, unknown>[]> =>
  (await runNodeItems(o)).map((d) => d.json);

/** The output items whole, with their files (kept in memory as n8n's default mode does: base64). */
export async function runNodeItems(o: RunOptions): Promise<INodeExecutionData[]> {
  const executionId = o.executionId ?? `exec-${String(++executions)}`;
  const log = (...a: unknown[]) => logs.push(a.map((x) => JSON.stringify(x)).join(" "));
  const ctx = {
    getInputData: () => o.items.map((_, i) => ({ json: o.inputs?.[i] ?? {} })),
    getExecutionId: () => executionId,
    evaluateExpression: () => o.runIndex ?? 0, // only `{{ $runIndex }}` is asked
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
    helpers: {
      prepareBinaryData: (data: Buffer, fileName: string, mimeType: string) =>
        Promise.resolve({ data: data.toString("base64"), fileName, mimeType }),
    },
    logger: { debug: log, info: log, warn: log, error: log },
  } as unknown as IExecuteFunctions;
  const out: INodeExecutionData[][] = await node.execute.call(ctx);
  return out[0] ?? [];
}
