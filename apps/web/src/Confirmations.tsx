import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { isDefiniteRefusal } from "./api.js";
import {
  partyState,
  type ConfirmationLinkRequest,
  type ConfirmationList,
  type ConfirmationItem,
  type ConfirmationsApi,
  type PartyState,
} from "./confirmations.js";
import { LoadFailed } from "./PageState.js";
import { Badge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import { Skeleton } from "./ui/Skeleton.js";
import { AbsoluteTime } from "./ui/Time.js";

/** ADR-034 §3.3, word for word: it wraps rather than being shortened. */
export const CLIENT_CONFIRMED =
  "Confirmed through a link sent to the address the agency registered for the client";
/** api-spec §6.6j and ADR-034 as amended (#2209): the withdrawal words, and no more (rule 10). */
export const AGENCY_WITHDRAWN = "Withdrawn by the agency";
export const CLIENT_WITHDRAWN =
  "Withdrawn through a link sent to the address the agency registered for the client";
export const ADDRESS_CHANGED = "The agency changed that address after the confirmation.";
/** No answer: the write may have landed (hard rule 5), so the card reads again, never re-sends. */
export const OUTCOME_UNKNOWN =
  "No answer came back, so it is not known whether this was saved. The card was read again to show what is.";

/** `409 receipt_version_changed` (ADR-034 §3.2): nothing was saved, and the page shows the new one. */
const NEWER_LOADED =
  "Not confirmed: this receipt has a newer signed version. This page shows it now. Read it, then confirm.";
const NEWER_NOT_LOADED =
  "Not confirmed: this receipt has a newer signed version, and it could not be loaded. Reload the page to see it.";
const NO_SIGNED_VERSION = "This page shows no signed version of the receipt to confirm.";

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly list: ConfirmationList };

/** What the client row knows only from an answer this page got: no read gives it (ops note). */
type ClientNote =
  | { readonly kind: "none" }
  | { readonly kind: "sent"; readonly request: ConfirmationLinkRequest }
  | { readonly kind: "no_address" };

/** The words for a refusal (C9, ops 8048539806); anything else is not a refusal we can name. */
function refusalLine(err: unknown): string {
  if (!isDefiniteRefusal(err)) return OUTCOME_UNKNOWN;
  const { code, status, retryAfterSeconds } = err.problem;
  if (code === "confirmation_request_open") return "A link is already open for this receipt.";
  if (status === 429) {
    const after =
      retryAfterSeconds === undefined
        ? "a while"
        : new Date(Date.now() + retryAfterSeconds * 1000).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          });
    return `Too many links this hour. Try again after ${after}.`;
  }
  if (code === "insufficient_role" || code === "not_agency_member")
    return "Your role cannot do this. An approver of the agency can.";
  if (code === "not_confirmable") return "Only a verified, signed receipt can be confirmed.";
  return "Could not be saved. Reload the page and try again.";
}

/** " · for an earlier version (v<n>)" when a confirmation is not of the version shown (rule 4). */
function versionNote(version: number, current: number | null): string {
  return current !== null && version !== current ? ` · for an earlier version (v${version})` : "";
}

/** Every other confirmation of the party, newest first, each in the spec's own words. */
function History({ party, current }: { party: PartyState; current: number | null }) {
  if (party.history.length === 0) return null;
  const line = ({ confirmed, withdrawal }: ConfirmationItem) => {
    const agency = confirmed.as === "agency";
    const version = versionNote(confirmed.receipt_version, current);
    if (withdrawal === null)
      return (
        <>
          {agency ? "Confirmed by the agency" : CLIENT_CONFIRMED},{" "}
          <AbsoluteTime at={confirmed.confirmed_at} />
          {version}
        </>
      );
    return (
      <>
        {agency ? AGENCY_WITHDRAWN : CLIENT_WITHDRAWN},{" "}
        <AbsoluteTime at={withdrawal.confirmed_at} /> (confirmed{" "}
        <AbsoluteTime at={confirmed.confirmed_at} />){version}.
        {withdrawal.address_changed_since_confirmation && ` ${ADDRESS_CHANGED}`}
      </>
    );
  };
  return (
    // role="list": with list-style none, Safari and VoiceOver drop the list role otherwise (C7).
    <ul role="list" className="lr-confirm-history">
      {party.history.map((item) => (
        <li key={item.confirmed.id}>{line(item)}</li>
      ))}
    </ul>
  );
}

function Row({
  name,
  badge,
  line,
  action,
  error,
  history,
  headRef,
}: {
  headRef: Ref<HTMLHeadingElement>;
  name: string;
  badge: ReactNode;
  line: ReactNode;
  action?: ReactNode;
  error: string | null;
  history: ReactNode;
}) {
  return (
    <li className="lr-confirm-row">
      <div className="lr-confirm-state">
        {/* Focus comes back here after an action, whatever the row now holds (C7 on #2220). */}
        <h3 ref={headRef} tabIndex={-1}>
          {name}
        </h3>
        <p>{badge}</p>
        <p className="lr-confirm-line">{line}</p>
        {history}
        {error !== null && (
          <p role="alert" className="lr-confirm-error">
            {error}
          </p>
        )}
      </div>
      {action !== undefined && <div className="lr-confirm-action">{action}</div>}
    </li>
  );
}

/**
 * The Confirmations card of an action receipt (ADR-034 §3, C12's visuals, C9's words). A
 * confirmation says a person has seen the receipt; it checks nothing new and adds no verification.
 * The receipt page shows it only on a verified, signed receipt, the only kind that can be
 * confirmed; on any other it would read nothing and its words would say "verified" on a receipt
 * that is not (first-run test).
 * The buttons are shown to everyone: no read says who may use them, so the server's 403 answers.
 */
export function Confirmations({
  api,
  actionId,
  currentVersion,
  reloadReceipt,
}: {
  api: ConfirmationsApi;
  actionId: string;
  /** The newest signed version of the receipt shown; a confirmation of another says so. */
  currentVersion: number | null;
  /** Reads the receipt again and draws it: its newest signed version, null when it has or gave none. */
  reloadReceipt?: () => Promise<number | null>;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [busy, setBusy] = useState<"agency" | "withdraw" | "client" | null>(null);
  const [errors, setErrors] = useState<{ agency: string | null; client: string | null }>({
    agency: null,
    client: null,
  });
  const [client, setClient] = useState<ClientNote>({ kind: "none" });
  const [done, setDone] = useState("");
  const [asking, setAsking] = useState(false);
  const withdrawWrap = useRef<HTMLSpanElement>(null);
  // R10-F7: the client's link is sent only after one line says where it goes.
  const [askingLink, setAskingLink] = useState(false);
  const linkWrap = useRef<HTMLSpanElement>(null);
  const latest = useRef(0);
  const heads = {
    agency: useRef<HTMLHeadingElement>(null),
    client: useRef<HTMLHeadingElement>(null),
  };
  const [focusTo, setFocusTo] = useState<"agency" | "client" | null>(null);

  const read = useCallback(() => {
    const mine = ++latest.current;
    api.listConfirmations(actionId).then(
      (list) => {
        if (mine === latest.current) setLoad({ kind: "ready", list });
      },
      () => {
        if (mine === latest.current) setLoad({ kind: "failed" });
      },
    );
  }, [api, actionId]);
  useEffect(read, [read]);
  // In the draw that shows the new state, as in `ConfirmPage`: never <body> in between.
  useLayoutEffect(() => {
    if (focusTo === null) return;
    (focusTo === "agency" ? heads.agency : heads.client).current?.focus();
    setFocusTo(null);
  }, [focusTo, heads.agency, heads.client]);

  if (load.kind === "loading")
    return (
      <section aria-label="Confirmations" aria-busy="true" className="lr-card receipt-card">
        <h2>Confirmations</h2>
        {[0, 1].map((i) => (
          <p key={i} className="lr-confirm-row">
            <Skeleton shape="badge" width="1/4" />
            <Skeleton width="3/4" />
          </p>
        ))}
      </section>
    );
  if (load.kind === "failed")
    return (
      <section aria-label="Confirmations" className="lr-card receipt-card">
        <h2>Confirmations</h2>
        <LoadFailed
          onRetry={() => {
            setLoad({ kind: "loading" });
            read();
          }}
        >
          Could not load the confirmations.
        </LoadFailed>
      </section>
    );

  const agency = partyState(load.list, "agency");
  const clientParty = partyState(load.list, "client");

  async function act(
    which: "agency" | "withdraw" | "client",
    run: () => Promise<unknown>,
    message: string,
  ) {
    const row = which === "client" ? "client" : "agency";
    setBusy(which);
    setDone("");
    setErrors((e) => ({ ...e, [row]: null }));
    try {
      const answer = await run();
      if (which === "client")
        setClient({ kind: "sent", request: answer as ConfirmationLinkRequest });
      setDone(message);
      read();
    } catch (err) {
      if (isDefiniteRefusal(err) && err.problem.code === "confirmation_email_unchecked")
        setClient({ kind: "no_address" });
      else if (isDefiniteRefusal(err) && err.problem.code === "already_confirmed") read();
      else if (isDefiniteRefusal(err) && err.problem.code === "receipt_version_changed") {
        // The newer version is drawn and nothing more is sent: only a new click may confirm it.
        const drawn = (await reloadReceipt?.()) ?? null;
        const newer = drawn !== null && drawn !== currentVersion;
        setErrors((e) => ({ ...e, [row]: newer ? NEWER_LOADED : NEWER_NOT_LOADED }));
      } else {
        setErrors((e) => ({ ...e, [row]: refusalLine(err) }));
        // The write may have landed: read again (a GET), never send it twice (hard rule 5).
        if (!isDefiniteRefusal(err)) read();
      }
    } finally {
      setBusy(null);
      setFocusTo(row);
    }
  }

  const pending = (status: string) => (status === "pending" ? " · Signature pending" : "");
  const earlier = (version: number) => currentVersion !== null && version !== currentVersion;
  const active = agency.active;
  const clientActive = clientParty.active;

  const sendLink = (
    <span ref={linkWrap}>
      <Button
        icon={<Icon name="mail" />}
        loading={busy === "client"}
        onClick={() => {
          if (busy === null) setAskingLink(true);
        }}
      >
        Send a confirmation link
      </Button>
    </span>
  );
  const backToLink = () => {
    setAskingLink(false);
    linkWrap.current?.querySelector("button")?.focus();
  };

  return (
    <section aria-label="Confirmations" className="lr-card receipt-card">
      <h2>Confirmations</h2>
      <ul className="lr-confirm-rows">
        {active !== null ? (
          <Row
            name="Agency"
            badge={
              <Badge tone={earlier(active.receipt_version) ? "neutral" : "success"}>
                Confirmed by the agency
              </Badge>
            }
            line={
              <>
                at <AbsoluteTime at={active.confirmed_at} />
                {versionNote(active.receipt_version, currentVersion)}
                {pending(active.signature_status)}
              </>
            }
            action={
              <span ref={withdrawWrap}>
                <Button
                  variant="ghost"
                  icon={<Icon name="x" />}
                  loading={busy === "withdraw"}
                  onClick={() => {
                    if (busy === null) setAsking(true);
                  }}
                >
                  Withdraw
                </Button>
              </span>
            }
            error={errors.agency}
            history={<History party={agency} current={currentVersion} />}
            headRef={heads.agency}
          />
        ) : (
          <Row
            name="Agency"
            badge={<Badge>Not confirmed</Badge>}
            line={
              currentVersion === null
                ? NO_SIGNED_VERSION
                : "Confirming says you have seen this receipt. It checks nothing new."
            }
            action={
              currentVersion === null ? undefined : (
                <Button
                  icon={<Icon name="user-check" />}
                  loading={busy === "agency"}
                  onClick={() => {
                    if (busy === null)
                      void act(
                        "agency",
                        () => api.confirmAsAgency(actionId, currentVersion),
                        "Confirmed. It is on this receipt and in new evidence packs.",
                      );
                  }}
                >
                  Confirm as the agency
                </Button>
              )
            }
            error={errors.agency}
            history={<History party={agency} current={currentVersion} />}
            headRef={heads.agency}
          />
        )}
        {clientActive !== null ? (
          <Row
            name="Client"
            badge={
              <Badge tone={earlier(clientActive.receipt_version) ? "neutral" : "success"}>
                Confirmed
              </Badge>
            }
            line={
              <>
                {CLIENT_CONFIRMED}, <AbsoluteTime at={clientActive.confirmed_at} />
                {versionNote(clientActive.receipt_version, currentVersion)}
                {pending(clientActive.signature_status)}. The client can withdraw through a new
                link.
              </>
            }
            action={sendLink}
            error={errors.client}
            history={<History party={clientParty} current={currentVersion} />}
            headRef={heads.client}
          />
        ) : client.kind === "sent" && client.request.status === "open" ? (
          <Row
            name="Client"
            badge={<Badge tone="info">Link sent</Badge>}
            line={
              <>
                Sent <AbsoluteTime at={client.request.created_at} />. Valid until{" "}
                <AbsoluteTime at={client.request.expires_at} />. One link at a time.
              </>
            }
            error={errors.client}
            history={<History party={clientParty} current={currentVersion} />}
            headRef={heads.client}
          />
        ) : client.kind === "no_address" ? (
          <Row
            name="Client"
            badge={<Badge>No address</Badge>}
            line="An admin adds the client's address first."
            error={errors.client}
            history={<History party={clientParty} current={currentVersion} />}
            headRef={heads.client}
          />
        ) : (
          <Row
            name="Client"
            badge={<Badge>Not requested</Badge>}
            line="The link goes to the address the agency registered for the client."
            action={sendLink}
            error={errors.client}
            history={<History party={clientParty} current={currentVersion} />}
            headRef={heads.client}
          />
        )}
      </ul>
      {askingLink && client.kind !== "sent" && client.kind !== "no_address" && (
        // Away from the first button, so the second click of a double click cannot send (R10-F7).
        <div
          role="alertdialog"
          aria-labelledby="link-ask"
          className="lr-confirm-dialog"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            backToLink();
          }}
        >
          <p id="link-ask">
            Send the link by e-mail to the address the agency registered for this client? It is
            valid for 7 days.
          </p>
          <p>
            <Button
              variant="primary"
              onClick={() => {
                if (busy !== null) return;
                setAskingLink(false);
                void act(
                  "client",
                  () => api.requestConfirmationLink(actionId),
                  "Link sent to the client's address.",
                );
              }}
            >
              Send the link
            </Button>{" "}
            <Button
              autoFocus // the safe default takes the focus
              onClick={backToLink}
            >
              Cancel
            </Button>
          </p>
        </div>
      )}
      {asking && active !== null && (
        // Away from the first button, so the second click of a double click cannot confirm.
        <div
          role="alertdialog"
          aria-labelledby="withdraw-title"
          aria-describedby="withdraw-body"
          className="lr-confirm-dialog"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            setAsking(false);
            withdrawWrap.current?.querySelector("button")?.focus();
          }}
        >
          <p id="withdraw-title">
            <strong>Withdraw your confirmation?</strong>
          </p>
          <p id="withdraw-body">
            This page and new evidence packs will show it as withdrawn. A copy already shared still
            checks as signed, because a signed file cannot be recalled.
          </p>
          <p>
            <Button
              variant="danger"
              onClick={() => {
                if (busy !== null) return;
                setAsking(false);
                void act(
                  "withdraw",
                  () => api.withdrawConfirmation(actionId, active.id),
                  "Withdrawn. This page and new evidence packs show it.",
                );
              }}
            >
              Withdraw
            </Button>{" "}
            <Button
              autoFocus // the safe default takes the focus
              onClick={() => {
                setAsking(false);
                withdrawWrap.current?.querySelector("button")?.focus();
              }}
            >
              Keep it
            </Button>
          </p>
        </div>
      )}
      <p role="status" className="lr-confirm-done">
        {done}
      </p>
    </section>
  );
}
