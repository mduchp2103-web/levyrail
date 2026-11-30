/**
 * The part of n8n's node format that this package uses, written out so that the package has no
 * dependency at all (a community node must not have one). n8n reads these objects at run time; it
 * does not look at the types. The names are those of `n8n-workflow` (`INodeProperties`, ...).
 */

export interface Routing {
  readonly request?: {
    readonly method?: "GET" | "POST" | "DELETE" | "PUT" | "PATCH";
    readonly url?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly qs?: Readonly<Record<string, string>>;
  };
  readonly send?: {
    readonly type: "body" | "query" | "header";
    readonly property: string;
    readonly value?: string;
    readonly propertyInDotNotation?: boolean;
  };
}

export interface NodeOption {
  readonly name: string;
  readonly value: string | boolean;
  readonly description?: string;
  readonly action?: string;
  readonly routing?: Routing;
}

export interface NodeProperty {
  readonly displayName: string;
  readonly name: string;
  readonly type: "options" | "string" | "json" | "hidden";
  readonly default: string;
  readonly required?: boolean;
  readonly description?: string;
  readonly noDataExpression?: boolean;
  readonly typeOptions?: Readonly<Record<string, unknown>>;
  readonly displayOptions?: {
    readonly show?: Readonly<Record<string, readonly string[]>>;
  };
  readonly options?: readonly NodeOption[];
  readonly routing?: Routing;
}

export interface NodeDescription {
  readonly displayName: string;
  readonly name: string;
  readonly icon: string;
  readonly group: readonly string[];
  readonly version: number;
  readonly subtitle: string;
  readonly description: string;
  readonly defaults: { readonly name: string };
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly usableAsTool?: boolean;
  readonly credentials: readonly { readonly name: string; readonly required: boolean }[];
  readonly requestDefaults: {
    readonly baseURL: string;
    readonly headers: Readonly<Record<string, string>>;
  };
  readonly properties: readonly NodeProperty[];
}

export interface CredentialProperty {
  readonly displayName: string;
  readonly name: string;
  readonly type: "string";
  readonly default: string;
  readonly required?: boolean;
  readonly description?: string;
  readonly typeOptions?: Readonly<Record<string, unknown>>;
}

export interface CredentialType {
  readonly name: string;
  readonly displayName: string;
  readonly documentationUrl: string;
  readonly properties: readonly CredentialProperty[];
  readonly authenticate: {
    readonly type: "generic";
    readonly properties: { readonly headers: Readonly<Record<string, string>> };
  };
  readonly test: {
    readonly request: { readonly baseURL: string; readonly url: string };
  };
}
