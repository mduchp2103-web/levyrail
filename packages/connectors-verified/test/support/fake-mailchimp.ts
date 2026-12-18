// A fake Mailchimp for the verification tests: accounts with their data center, stored audience ids
// and campaigns in memory, and the `connector_read` port the worker will supply, built on it. Like the
// real port (docs/connectors/mailchimp.md §1, §5) it reads only the account row's data center, never
// reads an audience that is not on the account's stored list (nothing sent), builds no URL for a
// reported id of another form, sends only a fixed GET, and finds a campaign of its own account only.
import type {
  ConnectorRead,
  MailchimpCampaignObject,
  MailchimpReadRequest,
} from "../../src/index.js";

export interface FakeCampaign {
  id: string;
  status: string;
  create_time: string;
  subject_line: string | null;
  list_id: string | null;
  /** A broken provider that answers another campaign's id under this path. */
  answer_id?: string;
}

export interface FakeMailchimpAccount {
  org: string;
  data_center: string;
  /** The audience ids the person entered at connect (D-m4). */
  list_ids: string[];
  campaigns: FakeCampaign[];
}

export type FakeMailchimpMode = "ok" | "unavailable" | "no_credential" | "truncated" | "two";

export const FIXED_FIELDS = "id,status,create_time,settings.subject_line,recipients.list_id";

export function fakeMailchimp(accounts: FakeMailchimpAccount[] = []) {
  const calls: { method: string; host: string; path: string; query: string }[] = [];
  const state = { mode: "ok" as FakeMailchimpMode };
  const port =
    (org: string, context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: MailchimpReadRequest): Promise<ConnectorRead<MailchimpCampaignObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const account = accounts.find((a) => a.org === org);
      if (account === undefined)
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      // The audience must be on the account's stored list: otherwise nothing is sent (spec §1).
      if (!account.list_ids.includes(req.params.list_id))
        return Promise.resolve({ result: "unavailable", code: "account_mismatch" });
      const id = context.reported_object_id;
      const empty = { result: "ok", context, objects: [], truncated: false } as const;
      // No reported id, or one of another form: no URL is built and nothing is sent (spec §4.1).
      if (id === null || !/^[A-Za-z0-9]{1,20}$/.test(id)) return Promise.resolve(empty);
      calls.push({
        method: "GET",
        host: `${account.data_center}.api.mailchimp.com`,
        path: `/3.0/campaigns/${id}`,
        query: `fields=${FIXED_FIELDS}`,
      });
      const found = account.campaigns.find((c) => c.id === id);
      const one = (c: FakeCampaign): MailchimpCampaignObject => ({
        id: c.answer_id ?? c.id,
        data_center: account.data_center,
        status: c.status,
        create_time: c.create_time,
        subject_line: c.subject_line,
        list_id: c.list_id,
      });
      const objects = found === undefined ? [] : [one(found)];
      return Promise.resolve({
        result: "ok",
        context,
        objects: state.mode === "two" ? [...objects, ...objects] : objects,
        truncated: state.mode === "truncated",
      });
    };
  return { accounts, calls, state, port };
}
