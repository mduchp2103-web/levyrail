import type { CredentialType } from "../n8n-types";

/**
 * An agent key. The key decides the tenant: nothing in this node names an organisation, a client
 * or an agent (docs/api-spec-v1.md §1.4). Use a key with the scopes the workflow needs and no
 * more; a human key is never needed here (nothing in this node approves an action).
 */
export class LevyrailApi implements CredentialType {
  name = "levyrailApi";
  displayName = "Levyrail API";
  documentationUrl = "https://levyrail.com/docs/integrations/quickstart";
  properties = [
    {
      displayName: "API Key",
      name: "apiKey",
      type: "string" as const,
      typeOptions: { password: true },
      default: "",
      required: true,
      description: "An agent key (lr_test_… or lr_live_…) from the dashboard.",
    },
    {
      displayName: "Base URL",
      name: "baseUrl",
      type: "string" as const,
      default: "https://api.levyrail.com",
      required: true,
      description: "Change it only for a local or staging stack.",
    },
  ];
  authenticate = {
    type: "generic" as const,
    properties: { headers: { Authorization: "=Bearer {{$credentials.apiKey}}" } },
  };
  test = {
    request: { baseURL: "={{$credentials.baseUrl}}", url: "/v1/usage" },
  };
}
