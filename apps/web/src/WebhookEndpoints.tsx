import { useEffect, useRef, useState } from "react";
import { AddWebhookEndpoint } from "./AddWebhookEndpoint.js";
import { isDefiniteRefusal } from "./api.js";
import { EmptyState } from "./EmptyState.js";
import { Loading, LoadFailed } from "./PageState.js";
import { WebhookDeliveries } from "./WebhookDeliveries.js";
import {
  hostOf,
  WEBHOOK_EVENTS,
  type WebhookDeliveriesApi,
  type WebhookEndpoint,
  type WebhooksApi,
} from "./webhooks.js";

type View = {
  readonly api: WebhooksApi;
  readonly load: "loading" | "failed" | "ready";
  readonly endpoints: readonly WebhookEndpoint[];
  /** The endpoint whose switch is in flight: one at a time, never pressed twice. */
  readonly busy: string | null;
  readonly notes: Readonly<Record<string, string>>;
};
const fresh = (api: WebhooksApi): View => ({
  api,
  load: "loading",
  endpoints: [],
  busy: null,
  notes: {},
});

const UNCLEAR = "No clear answer arrived; the list below was read again and shows what holds now.";
const EVENT_WORDS: Readonly<Record<string, string>> = Object.fromEntries(WEBHOOK_EVENTS);

/** On, or off and why (AC-U1). */
export function stateWords(e: WebhookEndpoint): string {
  if (e.active) return "On";
  if (e.disabled_reason === "person") return "Off: switched off by a person";
  if (e.disabled_reason === "failing") return "Off: stopped after repeated failures";
  return "Off";
}

/** What the server said, in words (ADR-028 §2.6); the switch keeps its saved state. */
function refusalWords(code: string, status: number, active: boolean): string {
  if (code === "too_many_endpoints")
    return "At most five endpoints can be on at once. Nothing was changed.";
  if (code === "insufficient_role")
    return "Only an admin or an owner can switch an endpoint on or off. Nothing was changed.";
  if (status === 404) return "This endpoint is no longer there. The list was read again.";
  return `Not switched ${active ? "on" : "off"} (${code}). Nothing was changed.`;
}

/**
 * `/settings/webhooks`, the endpoints (ADR-028 AC-U1, AC-U6): each with its host, its events, on
 * or off and why. A switch is one request, never resent (hard rule 5); after an unclear answer, a
 * 404 or a refusal of the role, the list is read again so the page shows what holds now. The org is
 * the session's (hard rule 2).
 */
export function WebhookEndpoints({
  api,
  deliveries,
}: {
  api: WebhooksApi;
  /** The deliveries, the test and the resend (AC-U4, AC-U5); absent, the section is not shown. */
  deliveries?: WebhookDeliveriesApi;
}) {
  const [view, setView] = useState<View>(() => fresh(api));
  // Another session (org): nothing of the old one is shown, not even for one frame.
  const v = view.api === api ? view : fresh(api);
  if (view.api !== api) setView(v);
  const update = (f: (s: View) => View) => {
    setView((s) => (s.api === api ? f(s) : s));
  };
  const inFlight = useRef(false);
  /** The add form: closed, open for a new endpoint, or open to replace one (AC-U2, AC-U3). */
  const [adding, setAdding] = useState<null | "new" | WebhookEndpoint>(null);
  // Another session: the form (and any secret in it) goes with the old one.
  const [formFor, setFormFor] = useState(api);
  if (formFor !== api) {
    setFormFor(api);
    setAdding(null);
  }

  /** Absent from the API: no "Add" and no "Replace" (AC-U2, AC-U3 need it). */
  const create = api.createWebhookEndpoint;

  const reload = (initial: boolean) => {
    if (initial) update((s) => ({ ...s, load: "loading" }));
    return api.listWebhookEndpoints().then(
      (endpoints) => {
        update((s) => ({ ...s, load: "ready", endpoints }));
        return true;
      },
      () => {
        update((s) => ({ ...s, load: "failed" }));
        return false;
      },
    );
  };
  useEffect(() => {
    void reload(true); // one read per session (api)
  }, [api]);

  async function flip(e: WebhookEndpoint) {
    // Taken at the press, before any await: a second press in the same turn sends nothing.
    if (inFlight.current) return;
    inFlight.current = true;
    const active = !e.active;
    update((s) => ({ ...s, busy: e.id, notes: { ...s.notes, [e.id]: "" } }));
    let note: string;
    let again = false;
    let saved: WebhookEndpoint | null = null;
    try {
      saved = await api.setWebhookEndpointActive(e.id, active);
      note = active ? "Switched on." : "Switched off. Nothing more is sent to it.";
    } catch (err) {
      if (isDefiniteRefusal(err)) {
        const { code, status } = err.problem;
        note = refusalWords(code, status, active);
        again = status === 404 || code === "insufficient_role";
      } else {
        note = UNCLEAR;
        again = true;
      }
    }
    if (again) await reload(false);
    inFlight.current = false;
    update((s) => ({
      ...s,
      busy: null,
      notes: { ...s.notes, [e.id]: note },
      endpoints: saved === null ? s.endpoints : s.endpoints.map((x) => (x.id === e.id ? saved : x)),
    }));
  }

  return (
    <section aria-labelledby="webhooks-title">
      <h1 id="webhooks-title">Webhooks</h1>
      <p>
        Levyrail sends a signed message to each endpoint that is on, for the events it lists.
        Deliveries can arrive late, twice or not at all: the receiver should drop repeats by their{" "}
        <code>webhook-id</code>.
      </p>
      {create === undefined ? null : adding === null ? (
        <button
          type="button"
          onClick={() => {
            setAdding("new");
          }}
        >
          Add an endpoint
        </button>
      ) : (
        <AddWebhookEndpoint
          key={adding === "new" ? "new" : adding.id}
          api={{
            createWebhookEndpoint: create,
            setWebhookEndpointActive: api.setWebhookEndpointActive,
          }}
          replacing={adding === "new" ? null : adding}
          onCreated={(created) => {
            update((s) => ({ ...s, endpoints: [created, ...s.endpoints] }));
          }}
          onOldSwitchedOff={(old) => {
            update((s) => ({
              ...s,
              endpoints: s.endpoints.map((x) => (x.id === old.id ? old : x)),
            }));
          }}
          onUnclear={() => void reload(false)}
          onClose={() => {
            setAdding(null);
          }}
        />
      )}
      {v.load === "loading" && <Loading />}
      {v.load === "failed" && (
        <LoadFailed onRetry={() => void reload(true)}>Could not load the endpoints.</LoadFailed>
      )}
      {v.load === "ready" && v.endpoints.length === 0 && (
        <EmptyState>
          <p>No endpoint yet.</p>
        </EmptyState>
      )}
      {v.load === "ready" && v.endpoints.length > 0 && (
        // Cards on a phone (styles.css, table.cards): the roles are explicit, so WebKit keeps a
        // table in its tree when the display changes; each cell names its column.
        <table role="table" className="cards" tabIndex={0} aria-labelledby="webhooks-title">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader" scope="col">
                Endpoint
              </th>
              <th role="columnheader" scope="col">
                Events
              </th>
              <th role="columnheader" scope="col">
                State
              </th>
              <th role="columnheader" scope="col">
                Switch
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {v.endpoints.map((e) => (
              <tr role="row" key={e.id}>
                <td role="cell" data-label="Endpoint">
                  {/* The URL as the server gave it: whole for an admin or owner, host only for
                      others (ADR-028 §2.1). The page never adds to it. */}
                  <strong>{hostOf(e.url)}</strong>
                  {e.url !== `https://${hostOf(e.url)}` && (
                    <>
                      <br />
                      <code>{e.url}</code>
                    </>
                  )}
                </td>
                <td role="cell" data-label="Events">
                  <ul>
                    {e.event_types.map((t) => (
                      <li key={t}>
                        {t === "*"
                          ? "Every event (set before this page existed)"
                          : (EVENT_WORDS[t] ?? t)}
                      </li>
                    ))}
                  </ul>
                </td>
                <td role="cell" data-label="State">
                  {stateWords(e)}
                </td>
                <td role="cell" data-label="Switch">
                  <button
                    type="button"
                    // Not `disabled`: a disabled button drops the focus of the person who pressed it.
                    aria-disabled={v.busy !== null}
                    aria-label={`${e.active ? "Switch off" : "Switch on"} ${hostOf(e.url)}`}
                    onClick={() => {
                      void flip(e);
                    }}
                  >
                    {v.busy === e.id ? "Saving…" : e.active ? "Switch off" : "Switch on"}
                  </button>
                  {e.active && create !== undefined && adding === null && (
                    <button
                      type="button"
                      aria-label={`Replace ${hostOf(e.url)}`}
                      onClick={() => {
                        setAdding(e);
                      }}
                    >
                      Replace
                    </button>
                  )}
                  <p role="status">{v.notes[e.id] ?? ""}</p>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {deliveries !== undefined && v.load === "ready" && (
        <WebhookDeliveries api={deliveries} endpoints={v.endpoints} />
      )}
    </section>
  );
}
