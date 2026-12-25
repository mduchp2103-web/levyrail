import { type SyntheticEvent, useEffect, useId, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { setLeaveCheck } from "./router.js";
import {
  hostOf,
  WEBHOOK_EVENTS,
  type WebhookEndpoint,
  type WebhookEventType,
  type WebhooksApi,
} from "./webhooks.js";

export const NOT_AGAIN =
  "You will not see it again. To change it, add a new endpoint and switch this one off.";
export const LEAVE_QUESTION =
  "You have not copied the signing secret. You will not see it again. Leave anyway?";

const URL_WORDS =
  "This URL cannot be used. It must start with https://, use port 443, name a public host, and have no user name and no #fragment.";

/** What the server said about a create, in words (ADR-028 §2.6). */
function refusalWords(code: string): string {
  if (code === "validation_failed") return URL_WORDS;
  if (code === "too_many_endpoints")
    return "No room for another endpoint: at most five can be on, and at most 50 kept. Switch one off first. Nothing was added.";
  if (code === "insufficient_role")
    return "Only an admin or an owner can add an endpoint. Nothing was added.";
  return `Not added (${code}). Nothing was added.`;
}

type Shown =
  | { readonly kind: "form" }
  | {
      readonly kind: "secret";
      readonly host: string;
      readonly secret: string;
      readonly copied: "no" | "yes" | "failed";
      /** For a replace: what happened to the old endpoint, after the new one exists. */
      readonly replaced?: string;
    };

/**
 * Add an endpoint (ADR-028 AC-U2), or replace one (AC-U3): create the new one, then switch the old
 * one off, in that order. The signing secret is shown once, held only in this component's state,
 * never logged, stored or put in a URL, and dropped when the person is done or leaves. Leaving
 * before it is copied asks first. The create is one request, never resent (hard rule 5).
 */
export function AddWebhookEndpoint({
  api,
  replacing,
  onCreated,
  onOldSwitchedOff,
  onUnclear,
  onClose,
  copy = (text: string) => navigator.clipboard.writeText(text),
  confirmLeave = (question: string) => window.confirm(question),
}: {
  api: Required<Pick<WebhooksApi, "createWebhookEndpoint" | "setWebhookEndpointActive">>;
  /** The endpoint to replace, or null to add one. */
  replacing: WebhookEndpoint | null;
  onCreated: (endpoint: WebhookEndpoint) => void;
  onOldSwitchedOff: (endpoint: WebhookEndpoint) => void;
  /** No clear answer to the create: the parent reads the list again. */
  onUnclear: () => void;
  onClose: () => void;
  copy?: (text: string) => Promise<void>;
  confirmLeave?: (question: string) => boolean;
}) {
  const id = useId();
  const [url, setUrl] = useState(replacing?.url ?? "");
  const [types, setTypes] = useState<readonly WebhookEventType[]>(
    replacing === null
      ? []
      : WEBHOOK_EVENTS.map(([t]) => t).filter((t) => replacing.event_types.includes(t)),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<Shown>({ kind: "form" });
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const secretHeading = useRef<HTMLHeadingElement>(null);
  const errorEl = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // While a secret is shown and not copied: a link asks first, and so does closing the tab.
  const holding = shown.kind === "secret" && shown.copied !== "yes";
  useEffect(() => {
    if (!holding) return;
    setLeaveCheck(() => confirmLeave(LEAVE_QUESTION));
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      setLeaveCheck(null);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [holding, confirmLeave]);

  useEffect(() => {
    if (shown.kind === "secret") secretHeading.current?.focus();
  }, [shown.kind]);

  async function submit(e: SyntheticEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    const target = url.trim();
    if (target === "" || types.length === 0) {
      setError(target === "" ? "Type the endpoint's URL." : "Choose at least one event to send.");
      errorEl.current?.focus();
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const created = await api.createWebhookEndpoint(target, types);
      if (!mounted.current) return;
      onCreated(created.endpoint);
      let replaced: string | undefined;
      if (replacing !== null) {
        // The old one is switched off only now that the new one exists (AC-U3).
        try {
          onOldSwitchedOff(await api.setWebhookEndpointActive(replacing.id, false));
          replaced = `The old endpoint (${hostOf(replacing.url)}) is switched off.`;
        } catch {
          replaced = `The new endpoint was added, but the old one (${hostOf(replacing.url)}) may still be on: check it in the list and switch it off.`;
        }
      }
      setShown({
        kind: "secret",
        host: hostOf(created.endpoint.url),
        secret: created.secret,
        copied: "no",
        ...(replaced === undefined ? {} : { replaced }),
      });
    } catch (err) {
      if (!mounted.current) return;
      if (isDefiniteRefusal(err)) setError(refusalWords(err.problem.code));
      else {
        // Its secret cannot be shown again, so an endpoint that was added after all is of no use.
        setError(
          "No clear answer arrived, so the endpoint may or may not have been added. The list was read again: if a new endpoint is there, switch it off and add another, because its secret cannot be shown.",
        );
        onUnclear();
      }
      errorEl.current?.focus();
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  if (shown.kind === "secret")
    return (
      <section aria-labelledby={`${id}-secret`} className="webhook-secret">
        <h2 id={`${id}-secret`} ref={secretHeading} tabIndex={-1}>
          Signing secret for {shown.host}
        </h2>
        {shown.replaced !== undefined && <p role="status">{shown.replaced}</p>}
        <p>
          <code>{shown.secret}</code>
        </p>
        <p>{NOT_AGAIN}</p>
        <button
          type="button"
          onClick={() => {
            const secret = shown.secret;
            // A clipboard that throws before it returns a promise (no Clipboard API, a page that is
            // not a secure context) counts as a failure, as in SecretKey (C7 on ops #5).
            let done: Promise<void>;
            try {
              done = copy(secret);
            } catch {
              done = Promise.reject(new Error("no clipboard"));
            }
            done.then(
              () => {
                setShown((s) => (s.kind === "secret" ? { ...s, copied: "yes" } : s));
              },
              () => {
                setShown((s) => (s.kind === "secret" ? { ...s, copied: "failed" } : s));
              },
            );
          }}
        >
          Copy the secret
        </button>
        <p role="status">
          {shown.copied === "yes" && "Copied."}
          {shown.copied === "failed" && "Could not copy: select the text above and copy it."}
        </p>
        <button
          type="button"
          onClick={() => {
            if (shown.copied !== "yes" && !confirmLeave(LEAVE_QUESTION)) return;
            setShown({ kind: "form" }); // the secret is dropped here
            onClose();
          }}
        >
          Done
        </button>
      </section>
    );

  return (
    <form aria-labelledby={`${id}-title`} onSubmit={(e) => void submit(e)} noValidate>
      <h2 id={`${id}-title`}>
        {replacing === null ? "Add an endpoint" : `Replace ${hostOf(replacing.url)}`}
      </h2>
      {replacing !== null && (
        <p>
          The new endpoint is added first, then the old one is switched off. Until the old one is
          off, both receive deliveries.
        </p>
      )}
      <p role="alert" ref={errorEl} tabIndex={-1}>
        {error}
      </p>
      <label>
        URL (https only)
        <input
          type="url"
          value={url}
          maxLength={2048}
          autoCapitalize="none"
          spellCheck={false}
          onChange={(e) => {
            setUrl(e.target.value);
          }}
        />
      </label>
      <fieldset>
        <legend>Events to send</legend>
        {WEBHOOK_EVENTS.map(([t, words]) => (
          <label key={t}>
            <input
              type="checkbox"
              checked={types.includes(t)}
              onChange={(e) => {
                const on = e.target.checked;
                setTypes((l) =>
                  WEBHOOK_EVENTS.map(([x]) => x).filter((x) => (x === t ? on : l.includes(x))),
                );
              }}
            />
            {words}
          </label>
        ))}
      </fieldset>
      <button type="submit" aria-disabled={busy}>
        {busy ? "Adding…" : replacing === null ? "Add the endpoint" : "Add the new endpoint"}
      </button>
      <button
        type="button"
        aria-disabled={busy}
        onClick={() => {
          if (!busy) onClose();
        }}
      >
        Cancel
      </button>
    </form>
  );
}
