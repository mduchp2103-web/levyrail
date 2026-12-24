/**
 * The connection: the API's address and an agent key, kept in n8n's credential store. Nothing here
 * sets an org, a client or an agent: the key alone says whose actions these are (spec §1.4). The
 * values are checked when the node runs (`connect`) and when the credential is saved (the credential
 * test, one `GET /v1/usage`), with messages that never repeat them.
 */
import type { ICredentialType, INodeProperties } from "n8n-workflow";

export class LevyrailApi implements ICredentialType {
  name = "levyrailApi";
  displayName = "Levyrail API";
  icon = "file:levyrail.svg" as const;
  properties: INodeProperties[] = [
    {
      displayName: "Base URL",
      name: "baseUrl",
      type: "string",
      default: "https://api.levyrail.com",
      description: "The API root without /v1: https, or http to localhost (a mock).",
    },
    {
      displayName: "API Key",
      name: "apiKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      description: "An agent key (lr_test_… or lr_live_…). Never a person's key.",
    },
  ];
}
