// LEV-017: the n8n node is a set of requests of the public API, and nothing more. These tests read
// the node as n8n would (its operations, the request each one routes, the body and query it sends)
// and hold it against the OpenAPI document: every route exists, a create route carries an
// Idempotency-Key and a read does not, every required member of a body is sent, an agent key may
// call everything, and nothing in it lets a workflow approve its own action or name a tenant.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { LevyrailApi } from "../../integrations/n8n/src/credentials/LevyrailApi.credentials.js";
import { Levyrail } from "../../integrations/n8n/src/nodes/Levyrail/Levyrail.node.js";
import type { NodeOption, NodeProperty } from "../../integrations/n8n/src/n8n-types.js";
import { loadDoc } from "./doc.js";

type Obj = Record<string, unknown>;
const doc = loadDoc() as unknown as {
  paths: Record<string, Record<string, Obj>>;
  components: { schemas: Record<string, Obj> };
};
const description = new Levyrail().description;
const credentials = new LevyrailApi();

/** The scopes of an agent key (spec §6.4). */
const AGENT_SCOPES = ["actions:write", "actions:read", "receipts:read"];

interface Operation {
  readonly resource: string;
  readonly value: string;
  readonly option: NodeOption;
  /** `POST /v1/actions/{x}/receipt`: parameters of the path are all `{x}`. */
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The parameters that are shown for this operation. */
  readonly params: readonly NodeProperty[];
}

const shows = (p: NodeProperty, resource: string, operation: string): boolean => {
  const show = p.displayOptions?.show;
  if (show === undefined) return true;
  return (
    (show.resource === undefined || show.resource.includes(resource)) &&
    (show.operation === undefined || show.operation.includes(operation))
  );
};
/** `=/v1/actions/{{ encodeURIComponent($parameter["actionId"]) }}/receipt` → `/v1/actions/{x}/receipt` */
const template = (url: string): string => url.replace(/^=/, "").replace(/\{\{.*?\}\}/g, "{x}");

const operations: Operation[] = description.properties
  .filter((p) => p.name === "operation")
  .flatMap((selector) =>
    (selector.options ?? []).map((option) => {
      const resource = selector.displayOptions?.show?.resource?.[0] ?? "";
      const value = String(option.value);
      const request = option.routing?.request;
      return {
        resource,
        value,
        option,
        method: request?.method ?? "",
        path: template(request?.url ?? ""),
        headers: request?.headers ?? {},
        params: description.properties.filter(
          (p) => p.name !== "operation" && p.name !== "resource" && shows(p, resource, value),
        ),
      };
    }),
  );

const docOperation = (op: Operation): Obj | undefined => {
  const key = Object.keys(doc.paths).find((p) => p.replace(/\{[^}]+\}/g, "{x}") === op.path);
  return key === undefined ? undefined : doc.paths[key]?.[op.method.toLowerCase()];
};
const resolve = (schema: unknown): Obj => {
  const s = (schema ?? {}) as Obj;
  const ref = s.$ref;
  return typeof ref === "string" ? resolve(doc.components.schemas[ref.split("/").pop() ?? ""]) : s;
};
/** The request schemas an operation accepts (a `oneOf` is its variants). */
const bodyVariants = (op: Obj): Obj[] => {
  const content = (op.requestBody as Obj | undefined)?.content as Obj | undefined;
  const schema = resolve((content?.["application/json"] as Obj | undefined)?.schema);
  const oneOf = schema.oneOf as unknown[] | undefined;
  return (oneOf ?? [schema]).map(resolve);
};
const hasPath = (schema: Obj, path: string[]): boolean => {
  const [head, ...rest] = path;
  const prop = (schema.properties as Obj | undefined)?.[head ?? ""];
  if (prop === undefined) return false;
  return rest.length === 0 || hasPath(resolve(prop), rest);
};

const sends = (op: Operation) =>
  op.params.flatMap((p) =>
    p.routing?.send === undefined ? [] : [{ param: p, ...p.routing.send }],
  );

describe("the operations of the node", () => {
  it("are the calls an agent workflow needs, and no more", () => {
    expect(operations.map((o) => `${o.resource}.${o.value}`)).toEqual([
      "action.propose",
      "action.get",
      "action.getMany",
      "action.getReceipt",
      "action.issueExecutionToken",
      "action.reportResult",
      "action.cancel",
      "budget.get",
    ]);
    expect(operations.map((o) => docOperation(o)?.operationId)).toEqual([
      "proposeAction",
      "getAction",
      "listActions",
      "getActionReceipt",
      "issueExecutionToken",
      "reportActionResult",
      "cancelAction",
      "getBudget",
    ]);
  });

  it("each route exists in the OpenAPI document with the same method, and is not internal", () => {
    for (const op of operations) {
      const found = docOperation(op);
      expect(found, `${op.method} ${op.path}`).toBeDefined();
      expect(found?.["x-levyrail-status"], op.value).not.toBe("internal");
    }
  });

  it("can all be called with an agent key: an alternative of scopes that an agent key has", () => {
    for (const op of operations) {
      const security = (docOperation(op)?.security ?? []) as Record<string, string[]>[];
      const callable = security.some(
        (alt) =>
          alt.apiKey !== undefined &&
          Object.keys(alt).length === 1 &&
          alt.apiKey.every((s) => AGENT_SCOPES.includes(s)),
      );
      expect(callable, `${op.value}: ${JSON.stringify(security)}`).toBe(true);
    }
  });

  it("never approves, resolves, changes a policy or a switch, or touches a key or an account", () => {
    const humanOnly = [
      "decideApproval",
      "resolveUnknownAction",
      "publishPolicy",
      "setKillSwitch",
      "createApiKey",
      "revokeApiKey",
      "listApiKeys",
      "setActionPublication",
      "requestMagicLink",
      "verifyMagicLink",
      "getSession",
      "endSession",
    ];
    const used = operations.map((o) => String(docOperation(o)?.operationId));
    for (const id of humanOnly) expect(used, id).not.toContain(id);
    for (const op of operations)
      expect(op.path, op.value).not.toMatch(
        /approval|resolution|policy|kill|api-keys|session|auth/,
      );
  });
});

describe("what each operation sends", () => {
  it("an Idempotency-Key exactly on the routes whose document says to send one", () => {
    for (const op of operations) {
      const wants = ((docOperation(op)?.parameters ?? []) as Obj[]).some(
        (p) => p.name === "Idempotency-Key" && p.in === "header",
      );
      expect(Object.keys(op.headers).includes("Idempotency-Key"), op.value).toBe(wants);
    }
    // and those are the three that create something
    expect(operations.filter((o) => "Idempotency-Key" in o.headers).map((o) => o.value)).toEqual([
      "propose",
      "issueExecutionToken",
      "reportResult",
    ]);
  });

  it("the key is one RFC 9651 string, the same on every attempt of a node run", () => {
    const expression =
      operations.find((o) => o.value === "propose")?.headers["Idempotency-Key"] ?? "";
    expect(expression.startsWith("={{")).toBe(true);
    const evaluate = (idempotencyKey: string, item: number) =>
      runInNewContext(expression.slice(3, -2), {
        $parameter: { idempotencyKey },
        $execution: { id: "1234" },
        $nodeId: "abcd-ef",
        $itemIndex: item,
      }) as string;
    expect(evaluate("", 0)).toBe('"1234:abcd-ef:0"');
    expect(evaluate("", 0)).toBe(evaluate("", 0)); // the same on a retry
    expect(evaluate("", 1)).not.toBe(evaluate("", 0)); // another item, another action
    expect(evaluate("my-key-7", 3)).toBe('"my-key-7"'); // the user's own key wins
    // a quote and a backslash inside are escaped, so any printable key is a valid RFC 9651 string
    expect(evaluate('run "7" a\\b', 0)).toBe('"run \\"7\\" a\\\\b"');
    for (const key of [evaluate("", 0), evaluate("x", 0)])
      expect(key).toMatch(/^"[\x20-\x7E]{1,255}"$/);
  });

  it("every member the body sends exists in the request schema, and every required member is sent", () => {
    for (const op of operations) {
      const found = docOperation(op);
      const body = sends(op).filter((s) => s.type === "body");
      if (body.length === 0) {
        // (a body the route takes may be left out only if the route says it is optional)
        const required = (found?.requestBody as Obj | undefined)?.required;
        expect(required, `${op.value} sends no body`).not.toBe(true);
        continue;
      }
      const paths = body.map((s) => s.property.split("."));
      // the variant of the request that this operation sends: one that has every member it sends
      const variants = bodyVariants(found ?? {}).filter((v) => paths.every((p) => hasPath(v, p)));
      expect(
        variants.length,
        `${op.value}: a request schema with every member sent`,
      ).toBeGreaterThan(0);
      const variant = variants[0] ?? {};
      const required = (variant.required ?? []) as string[];
      for (const name of required) {
        const covering = body.filter((s) => s.property.split(".")[0] === name);
        expect(covering.length, `${op.value}: required "${name}" is sent`).toBeGreaterThan(0);
        for (const s of covering) expect(s.param.required, `${op.value}: ${s.property}`).toBe(true);
      }
      // a nested required member (the estimate has two)
      const estimate = resolve((variant.properties as Obj | undefined)?.estimate);
      if (paths.some((p) => p[0] === "estimate"))
        for (const name of (estimate.required ?? []) as string[])
          expect(
            paths.some((p) => p[0] === "estimate" && p[1] === name),
            `estimate.${name}`,
          ).toBe(true);
      // nothing else is required: an optional member is optional in the node
      for (const s of body) {
        if (!required.includes(s.property.split(".")[0] ?? "") && s.param.required === true)
          throw new Error(
            `${op.value}: ${s.property} is required in the node but optional in the API`,
          );
      }
    }
  });

  it("every query member is a query parameter of the route", () => {
    for (const op of operations) {
      const names = ((docOperation(op)?.parameters ?? []) as Obj[])
        .filter((p) => p.in === "query")
        .map((p) => String(p.name));
      for (const s of sends(op).filter((x) => x.type === "query"))
        expect(names, `${op.value}: ${s.property}`).toContain(s.property);
    }
  });

  it("a JSON parameter is sent as the object it holds, not as a string of JSON", () => {
    const json = description.properties.filter((p) => p.type === "json");
    expect(json.map((p) => p.name)).toEqual(["payload", "cost"]);
    for (const p of json) {
      expect(p.routing?.send?.value, p.name).toBe("={{ JSON.parse($value) }}");
      // and the default is JSON an object can be made of, so a workflow works untouched
      expect(typeof (JSON.parse(p.default) as unknown), p.name).toBe("object");
    }
  });

  it("the id of the path is a UUID or a fixed word, so it cannot climb out of its route", () => {
    // Reversal of an expectation of this unmerged branch ("the id is encoded": encodeURIComponent
    // leaves `.` and `..` alone, and the HTTP client collapses them: `..` reached `/v1/`). The
    // independent review of the SDKs found the same hole there.
    const idOf = (url: string | undefined, id: string): string => {
      const inner = /\{\{(.*?)\}\}/s.exec(url ?? "")?.[1] ?? "";
      return new Function("$parameter", `return (${inner});`)({ actionId: id }) as string;
    };
    const ops = operations.filter((o) => o.path.includes("{x}"));
    expect(ops.length).toBeGreaterThan(0);
    const uuid = "0190000a-aaaa-7bbb-8ccc-00000000000d";
    for (const op of ops) {
      const url = op.option.routing?.request?.url;
      expect(idOf(url, uuid), op.value).toBe(uuid);
      expect(idOf(url, uuid.toUpperCase()), op.value).toBe(uuid.toUpperCase());
      for (const bad of [
        "..",
        ".",
        "",
        "a/b",
        "x?y=1",
        "%2e%2e",
        " ",
        uuid + "/..",
        "../" + uuid,
        uuid.slice(1),
        uuid + "0",
        uuid.replace("0", "g"),
        uuid.replace("-", "."),
      ])
        expect(idOf(url, bad), `${op.value} ${JSON.stringify(bad)}`).toBe("not-a-uuid");
    }
  });
});

describe("what the node never lets a workflow do", () => {
  const all = description.properties;

  it("name a tenant or a principal", () => {
    const names = all.flatMap((p) => [p.name, p.routing?.send?.property ?? ""]);
    for (const name of names)
      expect(name.toLowerCase(), name).not.toMatch(/org|client|agent|user|tenant|site|principal/);
  });

  it("hold money as a number", () => {
    for (const p of all) expect(p.type, p.name).not.toBe("number" as never);
    const amount = all.find((p) => p.name === "estimateAmountMicros");
    expect(amount?.type).toBe("string");
    expect(amount?.routing?.send?.value).toBeUndefined(); // sent as typed: a string of digits
    expect(amount?.default).toMatch(/^(0|[1-9][0-9]*)$/);
  });

  it("send the token anywhere but the body of its report, or show it", () => {
    const token = all.find((p) => p.name === "executionToken");
    expect(token?.typeOptions).toEqual({ password: true });
    expect(token?.routing?.send).toEqual({ type: "body", property: "execution_token" });
    // the key travels in the credential's header and nowhere in the node's own requests
    const headers = [description.requestDefaults.headers, ...operations.map((o) => o.headers)];
    for (const h of headers)
      expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain("authorization");
  });

  it("take the human check of a cancel as a plain reason, never required", () => {
    const reason = all.find((p) => p.name === "reason");
    expect(reason?.required).not.toBe(true);
  });
});

describe("the credentials and the package", () => {
  it("send the key as a bearer token and test it on a route an agent key may read", () => {
    expect(credentials.name).toBe("levyrailApi");
    expect(description.credentials).toEqual([{ name: "levyrailApi", required: true }]);
    expect(credentials.authenticate.properties.headers).toEqual({
      Authorization: "=Bearer {{$credentials.apiKey}}",
    });
    const apiKey = credentials.properties.find((p) => p.name === "apiKey");
    expect(apiKey?.typeOptions).toEqual({ password: true });
    expect(apiKey?.default).toBe("");
    const baseUrl = credentials.properties.find((p) => p.name === "baseUrl");
    expect(baseUrl?.default).toBe("https://api.levyrail.com");
    expect(description.requestDefaults.baseURL).toBe("={{ $credentials.baseUrl }}");
    expect(credentials.test.request.url).toBe("/v1/usage");
    const usage = doc.paths["/v1/usage"]?.get;
    expect(usage?.security).toContainEqual({ apiKey: ["actions:read"] });
  });

  it("are the files the manifest names", () => {
    const here = (path: string) =>
      fileURLToPath(new URL(`../../integrations/n8n/${path}`, import.meta.url));
    const pkg = JSON.parse(readFileSync(here("package.json"), "utf8")) as {
      name: string;
      dependencies?: unknown;
      n8n: { credentials: string[]; nodes: string[] };
      keywords: string[];
    };
    expect(pkg.name).toBe("n8n-nodes-levyrail");
    expect(pkg.keywords).toContain("n8n-community-node-package");
    expect(pkg.dependencies).toBeUndefined(); // a community node has none
    for (const file of [...pkg.n8n.credentials, ...pkg.n8n.nodes])
      expect(existsSync(here(file.replace(/^dist\//, "src/").replace(/\.js$/, ".ts"))), file).toBe(
        true,
      );
    expect(existsSync(here("src/nodes/Levyrail/levyrail.svg"))).toBe(true);
    expect(description.icon).toBe("file:levyrail.svg");
    expect(description.name).toBe("levyrail");
    expect(description.inputs).toEqual(["main"]);
    expect(description.outputs).toEqual(["main"]);
  });
});
