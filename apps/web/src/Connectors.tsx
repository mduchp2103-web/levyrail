import { ServiceMark } from "./ServiceMark.js";
import { type SyntheticEvent, useEffect, useId, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import {
  type ConnectorAccount,
  type ConnectorsApi,
  type ConnectResult,
  connectBackedByList,
  forgetConnectResult,
  isHttpsUrl,
  providerName,
  takeConnectResult,
} from "./connectors.js";
import { EmptyState } from "./EmptyState.js";
import { refocus } from "./focus.js";
import { MailchimpConnect } from "./MailchimpConnect.js";
import type { MailchimpConnectApi } from "./mailchimp-connect.js";
import { LoadFailed, Loading } from "./PageState.js";
import { Badge } from "./ui/Badge.js";
import { buttonClass } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import { type Column, Table } from "./ui/Table.js";
import { Time } from "./ui/Time.js";
import "./connectors.css";

export type { ConnectorsApi } from "./connectors.js";

const START_FAILED = "Could not start the connection. Try again.";
const UNCLEAR_REVOKE =
  "No clear answer arrived, so the connector may or may not be revoked. Its state below is what the server has now.";
const GONE = "This connector is no longer in the organization.";

/** The status and code of the server's own refusal, or of a 503; anything else is null. */
function refusal(err: unknown): { status: number; code: string } | null {
  if (isDefiniteRefusal(err)) return err.problem;
  if (err instanceof ApiProblem && err.problem.status === 503) return err.problem;
  return null;
}

/** Why a Notion start gave no address to open. */
export function notionSentence(err: unknown): string {
  const p = refusal(err);
  if (p === null) return START_FAILED;
  if (p.status === 404 || p.status === 503) return "Connecting Notion is not available yet.";
  if (p.code === "connector_exists")
    return "Notion is already connected. Revoke it first to connect it again.";
  if (p.code === "insufficient_role") return "Only an owner or an admin can connect an account.";
  return START_FAILED;
}

/** Why a WooCommerce start gave no address to open. */
export function storeSentence(err: unknown): string {
  const p = refusal(err);
  if (p === null) return START_FAILED;
  if (p.status === 404 || p.status === 503) return "Connecting a store is not available yet.";
  if (p.status === 400 && p.code === "validation_failed")
    return "That does not look like a public https store address.";
  if (p.status === 422 && p.code === "rest_unavailable")
    return "The store does not answer on the WooCommerce REST API. Turn on pretty permalinks and check that WooCommerce is active.";
  if (p.status === 409 && p.code === "connector_exists")
    return "This store is already connected. Revoke it first to connect it again.";
  if (p.status === 403 && p.code === "insufficient_role")
    return "Only an owner or an admin can connect a store.";
  return START_FAILED;
}

/** Everything shown, tied to the API (the session) it came from: a new session starts afresh. */
interface View {
  readonly api: ConnectorsApi;
  readonly load: "loading" | "ready" | "failed";
  readonly accounts: readonly ConnectorAccount[];
  readonly more: boolean;
  readonly busy: boolean; // a start or a revoke is in flight
  readonly confirming: string | null; // the account whose revoke is asked first
  readonly message: string; // the answer to the last start or revoke
  readonly result: ConnectResult | null; // what the address said after a connect
  /** The public links resting on the account being confirmed (ADR-037 §2), once asked. */
  readonly links: { readonly id: string; readonly count: number | "loading" | "failed" } | null;
  readonly withdraw: boolean; // "Also withdraw these links", off by default
}
const fresh = (api: ConnectorsApi, result: ConnectResult | null): View => ({
  api,
  load: "loading",
  accounts: [],
  more: false,
  busy: false,
  confirming: null,
  message: "",
  result,
  links: null,
  withdraw: false,
});

/** The public links resting on an account, before a revoke (ADR-037 §2; C9 8042939517). */
const linksRest = (n: number): string =>
  n === 1
    ? "1 public receipt link rests on this account. Revoking it leaves it up unless you withdraw it too."
    : `${n} public receipt links rest on this account. Revoking it leaves them up unless you withdraw them too.`;
const alsoWithdraw = (n: number): string =>
  n === 1 ? "Also withdraw this public link" : `Also withdraw these ${n} public links`;
const linksWithdrawn = (n: number): string =>
  n === 0
    ? "No public links were left to withdraw." // they went between the question and the revoke
    : n === 1
      ? "1 public link withdrawn."
      : `${n} public links withdrawn.`;

/** Opens a provider's page: a real navigation, away from the dashboard. */
const openPage = (url: string) => {
  window.location.assign(url);
};

/**
 * The org's connectors. Connecting goes through the provider's own page: the dashboard never sees
 * or holds a key. Who may connect or revoke is the server's decision (owner or admin): the page
 * shows the same controls to everyone and says so when the server refuses.
 */
export function Connectors({
  api,
  owner,
  open = openPage,
}: {
  api: ConnectorsApi & Partial<MailchimpConnectApi>;
  /** The session that reads the address after a connect (`connectResultOwner`): its result is not shown to another. */
  owner: object;
  /** Tests pass their own; the browser leaves for the address. */
  open?: (url: string) => void;
}) {
  const [view, setView] = useState(() => fresh(api, takeConnectResult(owner)));
  // Another session (org): nothing of the old one is shown, not even for one frame.
  const v = view.api === api ? view : fresh(api, null);
  if (view.api !== api) setView(v);
  // Every update checks that the answer still belongs to the session shown.
  const update = (f: (s: View) => View) => {
    setView((s) => (s.api === api ? f(s) : s));
  };
  useEffect(() => {
    forgetConnectResult(); // shown once: the next visit starts without it
  }, []);
  const storeId = useId();
  const [store, setStore] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  const messageEl = useRef<HTMLParagraphElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const settled = useRef(false);

  const reload = () =>
    api.listConnectorAccounts().then(
      (page) => {
        update((s) => ({ ...s, load: "ready", accounts: page.data, more: page.more }));
      },
      () => {
        update((s) => ({ ...s, load: "failed" }));
      },
    );
  useEffect(() => {
    update((s) => ({ ...s, load: "loading" }));
    void reload(); // one read per session (api)
  }, [api]);

  // Once a start or a revoke has settled: the answer takes the focus if the control was lost.
  useEffect(() => {
    if (v.busy || !settled.current) return;
    settled.current = false;
    refocus(v.message !== "" ? messageEl.current : title.current);
  });
  const asking = v.confirming;
  useEffect(() => {
    if (asking !== null) dialog.current?.focus();
  }, [asking]);
  // Before a revoke, the number of public links resting on the account (ADR-037 §2): read from the
  // server each time the question opens; a failed read guesses nothing.
  useEffect(() => {
    const ask = api.countPublicLinks;
    if (asking === null || ask === undefined) return;
    update((s) => ({ ...s, links: { id: asking, count: "loading" }, withdraw: false }));
    // An answer that lands after the question closed or the page went sets nothing.
    let live = true;
    ask(asking).then(
      (n) => {
        if (!live) return;
        update((s) => (s.links?.id === asking ? { ...s, links: { id: asking, count: n } } : s));
      },
      () => {
        if (!live) return;
        update((s) =>
          s.links?.id === asking ? { ...s, links: { id: asking, count: "failed" } } : s,
        );
      },
    );
    return () => {
      live = false;
    };
  }, [asking, api]);

  async function start(begin: () => Promise<string>, sentence: (err: unknown) => string) {
    update((s) => ({ ...s, busy: true, message: "", result: null }));
    let url: string | null = null;
    let message = START_FAILED;
    try {
      url = await begin();
    } catch (err) {
      message = sentence(err);
    }
    if (url !== null && isHttpsUrl(url)) {
      open(url); // the page is left; it stays busy so nothing is pressed twice
      return;
    }
    settled.current = true;
    update((s) => ({ ...s, busy: false, message }));
  }

  function connectStore(e: SyntheticEvent) {
    e.preventDefault();
    const value = store.trim();
    if (value === "") {
      settled.current = true;
      update((s) => ({
        ...s,
        message: "That does not look like a public https store address.",
      }));
      return;
    }
    void start(() => api.startWooCommerceConnect(value), storeSentence);
  }

  async function revoke(account: ConnectorAccount) {
    // What the question showed: a number of links, and whether the person asked to withdraw them.
    const shown = v.links?.id === account.id ? v.links.count : null;
    const withdrawAsked =
      v.withdraw &&
      typeof shown === "number" &&
      shown > 0 &&
      api.revokeAndWithdrawLinks !== undefined;
    update((s) => ({ ...s, busy: true, confirming: null, message: "", result: null, links: null }));
    let message = "";
    let saved: ConnectorAccount | null = null;
    try {
      if (withdrawAsked && api.revokeAndWithdrawLinks !== undefined) {
        const done = await api.revokeAndWithdrawLinks(account.id);
        saved = done.account;
        message = `Account revoked. ${linksWithdrawn(done.withdrawn)}`;
      } else {
        saved = await api.revokeConnectorAccount(account.id);
        if (typeof shown === "number" && shown > 0)
          message = "Account revoked. Its public links stay up.";
      }
    } catch (err) {
      message = !isDefiniteRefusal(err)
        ? UNCLEAR_REVOKE
        : err.problem.code === "insufficient_role"
          ? "Only an owner or an admin can revoke a connector."
          : err.problem.status === 404
            ? GONE
            : `The connector was not revoked (${err.problem.code}).`;
    }
    // Without a clear answer, or after a 404, the list is read again to show what holds now.
    const page =
      saved === null && (message === UNCLEAR_REVOKE || message === GONE)
        ? await api.listConnectorAccounts().catch(() => null)
        : undefined;
    settled.current = true;
    const revoked = saved;
    update((s) => ({
      ...s,
      busy: false,
      message,
      load: page === null ? "failed" : s.load,
      more: page?.more ?? s.more,
      accounts:
        page?.data ??
        (revoked === null
          ? s.accounts
          : s.accounts.map((a) => (a.id === account.id ? revoked : a))),
    }));
  }

  const toConfirm = v.accounts.find((a) => a.id === v.confirming && a.revoked_at === null);
  const columns: readonly Column<ConnectorAccount>[] = [
    {
      key: "account",
      header: "Connector",
      cell: (a) => (
        <>
          <span className="connector-label">{a.label}</span>
          {a.host !== null && <span className="connector-host">{a.host}</span>}
        </>
      ),
    },
    { key: "provider", header: "Provider", cell: (a) => providerName(a.provider) },
    { key: "created", header: "Connected", cell: (a) => <Time at={a.created_at} /> },
    {
      key: "state",
      header: "State",
      cell: (a) =>
        a.revoked_at !== null ? (
          <span className="connector-state">
            <Badge>Revoked</Badge> <Time at={a.revoked_at} />
          </span>
        ) : (
          <span className="connector-state">
            {/* Neutral, not green: the API cannot tell whether the provider still accepts the
                access, only that it was not revoked here (F16-22). */}
            <Badge>Live</Badge>{" "}
            <button
              type="button"
              className={buttonClass("secondary", "sm")}
              aria-label={`Revoke ${a.label}`}
              disabled={v.busy || v.confirming !== null}
              onClick={() => {
                update((s) => ({ ...s, confirming: a.id, message: "" }));
              }}
            >
              Revoke
            </button>
          </span>
        ),
    },
  ];
  const empty = v.load === "ready" && v.accounts.length === 0;

  return (
    <section className="connectors-page">
      <h1 ref={title} tabIndex={-1} id="connectors-title">
        Connections
      </h1>
      <p className="connectors-lede">
        A connector lets Levyrail read what an agent did in another service, so it can check the
        result. Connecting goes through that service&apos;s own page; Levyrail asks for read-only
        access{api.connectMailchimp === undefined ? "." : " where the service offers it."}
        {/* F16-23: Mailchimp issues no read-only key; its card says what the key can do. */}
        {api.connectMailchimp !== undefined &&
          " Mailchimp does not: its card says what its key can do."}
      </p>
      {/* The demo's workflow first, before the three connect cards (R7-12h). */}
      <p className="connectors-note">
        WordPress needs no connection here: Levyrail checks the public page your agent names, such
        as the published post.
      </p>
      {v.result !== null &&
        (v.result.kind === "error" ? (
          <p role="alert" className="connectors-result">
            {v.result.sentence}
          </p>
        ) : v.load === "loading" ? null : (
          <p role="status" className="connectors-result">
            {connectBackedByList(v.result, v.accounts)
              ? v.result.sentence
              : "Back from the connection page. The list below shows what is connected."}
          </p>
        ))}
      {v.message !== "" && (
        <p role="alert" tabIndex={-1} ref={messageEl}>
          {v.message}
        </p>
      )}
      <div className="connectors-connect">
        <Card
          title={
            <>
              <ServiceMark service="woocommerce" />
              Connect a WooCommerce store
            </>
          }
          description="Opens your store, where you approve a read-only key for Levyrail."
        >
          <form className="connectors-store" onSubmit={connectStore} noValidate>
            <label htmlFor={storeId}>Store address</label>
            <input
              id={storeId}
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://shop.example.com"
              value={store}
              onChange={(e) => {
                setStore(e.target.value);
              }}
            />
            <button type="submit" className={buttonClass("primary")} disabled={v.busy}>
              Connect store
            </button>
          </form>
        </Card>
        <Card
          title={
            <>
              <ServiceMark service="notion" />
              Connect Notion
            </>
          }
          description="Opens Notion, where you choose the pages to share."
        >
          <button
            type="button"
            className={buttonClass("primary")}
            disabled={v.busy}
            onClick={() => void start(() => api.startNotionConnect(), notionSentence)}
          >
            Connect Notion
          </button>
        </Card>
        {/* Its place is kept while the list loads, so nothing below moves when it comes (C12's
            end look, Connections CLS). Only when the card can be shown at all. */}
        {v.load === "loading" && api.connectMailchimp !== undefined && (
          <div className="mailchimp-slot mailchimp-slot--pending" aria-hidden="true" />
        )}
        {v.load === "ready" && (
          <MailchimpConnect
            connect={api.connectMailchimp}
            accounts={v.accounts}
            onSettled={() => void reload()}
          />
        )}
      </div>
      <h2>Connected accounts</h2>
      {toConfirm !== undefined && (
        // Away from the Revoke button, so the second click of a double click cannot confirm.
        <div
          role="alertdialog"
          aria-label="Confirm revoke"
          className="connectors-confirm"
          ref={dialog}
          tabIndex={-1}
        >
          <p>
            Revoke {toConfirm.label}? Levyrail stops reading from it at once, and its key is
            deleted.
          </p>
          {/* ADR-037 §2; words: C9 8042939517. No line and no box for 0 links. */}
          {v.links?.id === toConfirm.id &&
            typeof v.links.count === "number" &&
            v.links.count > 0 && (
              <>
                <p>{linksRest(v.links.count)}</p>
                <label className="connectors-withdraw">
                  <input
                    type="checkbox"
                    checked={v.withdraw}
                    disabled={v.busy}
                    onChange={(e) => {
                      const on = e.currentTarget.checked;
                      update((s) => ({ ...s, withdraw: on }));
                    }}
                  />{" "}
                  {alsoWithdraw(v.links.count)}
                </label>
              </>
            )}
          {v.links?.id === toConfirm.id && v.links.count === "loading" && (
            <p className="connectors-counting" role="status">
              Counting public links…
            </p>
          )}
          {v.links?.id === toConfirm.id && v.links.count === "failed" && (
            <p>The number of public links could not be read. Revoking leaves any links up.</p>
          )}
          <div className="connectors-confirm-actions">
            <button
              type="button"
              className={buttonClass("danger")}
              // Not before the count is in: the question exists to warn before links are left up.
              disabled={v.busy || v.links?.count === "loading"}
              onClick={() => void revoke(toConfirm)}
            >
              Confirm: revoke {toConfirm.label}
            </button>
            <button
              type="button"
              className={buttonClass("secondary")}
              onClick={() => {
                update((s) => ({ ...s, confirming: null, links: null, withdraw: false }));
                title.current?.focus(); // this button goes away
              }}
            >
              Keep it
            </button>
          </div>
        </div>
      )}
      {v.load === "loading" && <Loading />}
      {v.load === "failed" && (
        <LoadFailed
          onRetry={() => {
            update((s) => ({ ...s, load: "loading" }));
            void reload();
          }}
        >
          Could not load the connectors.
        </LoadFailed>
      )}
      {empty && (
        <EmptyState>
          <p>No connectors yet.</p>
        </EmptyState>
      )}
      {v.load === "ready" && !empty && (
        <Table
          caption="Connectors of this organization"
          captionHidden
          stack
          columns={columns}
          rows={v.accounts}
          rowKey={(a) => a.id}
        />
      )}
      {v.load === "ready" && v.more && <p>Only the 100 newest connectors are shown.</p>}
      {/* The page's last word is the next step on the path: verify (R7-12g). */}
      <NextStep live={v.load === "ready" ? v.accounts.filter((a) => a.revoked_at === null) : []} />
    </section>
  );
}

/** Where the verify calls are written: the landing's MCP, SDK, API and n8n tabs (C6's anchors). */
const VERIFY_DOCS = "https://levyrail.com/#ctabs-h";

/**
 * The provider named here: Notion. verify takes `shopify.*` too, but this page cannot connect
 * Shopify yet, so it is not named (C12, C9 8137410799).
 */
const VERIFIABLE: ReadonlySet<string> = new Set(["notion"]);

/**
 * "Next: check a result" (R7-12g): one live Notion account is named; none,
 * several or another provider's, none is. Words: C9.
 */
function NextStep({
  live,
}: {
  live: readonly { readonly label: string; readonly provider: string }[];
}) {
  const only = live.length === 1 && VERIFIABLE.has(live[0]?.provider ?? "") ? live[0] : undefined;
  return (
    <section aria-labelledby="connectors-next" className="connectors-next">
      <h2 id="connectors-next">Next: check a result</h2>
      <p>
        {only === undefined
          ? "Your agent can ask Levyrail to check what it wrote in a connected Notion workspace."
          : `Your agent can now ask Levyrail to check what it wrote in ${only.label}.`}
      </p>
      <p>
        It calls verify from where it runs: MCP, the Python or TypeScript SDK, the API, or n8n.{" "}
        <a href={VERIFY_DOCS}>How to call verify</a>
      </p>
    </section>
  );
}
