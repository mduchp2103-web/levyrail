import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import type { ChatApi, ChatIdentity, ChatLink } from "./notifications.js";
import { refocus } from "./focus.js";
import { Loading, LoadFailed } from "./PageState.js";
import { EmptyState } from "./EmptyState.js";
import { utcText } from "./ui/Time.js";

type Load = "loading" | "ready" | "failed" | "unavailable";

/** A bot username as Telegram allows it (5 to 32 characters); anything else is not used. */
const BOT = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
/** A link code as the API documents it (Crockford base-32, 10 characters). */
const CODE = /^[0-9A-HJKMNP-TV-Z]{10}$/;

/**
 * The caller's own chat accounts (F2 spec §2; api-spec §4.15). Linking is three steps: a code
 * made here, `/start <code>` sent to the bot in a private chat, then a confirmation here (the
 * account is pending until then). The code is shown once and kept in this component's memory
 * only; it is replaced only by a new code, never by a failed request. No call is repeated by the
 * page: an answer that was lost is followed by a reload of the list, and the person decides.
 */
export function ChatAccounts({
  api,
  bot,
  onList,
  shown = true,
}: {
  api: ChatApi;
  bot?: string | undefined;
  /**
   * Told the list each time it loads (`null` when it could not be loaded), so the page can offer
   * the linked chats as destinations.
   */
  onList?: (list: readonly ChatIdentity[] | null) => void;
  /**
   * False while the page holds this section back (it reads at once, but is shown later). A failed
   * read is then inserted only once shown, so that its alert is announced (an alert that only
   * becomes visible is not reliably read out).
   */
  shown?: boolean;
}) {
  const [load, setLoad] = useState<Load>("loading");
  const [identities, setIdentities] = useState<readonly ChatIdentity[]>([]);
  const [code, setCode] = useState<ChatLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; lost: boolean } | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const latest = useRef(0);
  const title = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const codeTitle = useRef<HTMLHeadingElement>(null);
  /** The request whose answer is on the page: every drawn answer sets it, so its effect runs. */
  const [drawn, setDrawn] = useState(0);
  /** The request "Refresh the list" started. A number, not a flag: the effect of an answer drawn
   * just before the press (still waiting to run, on a slow machine) must not take it (#1300). */
  const refreshed = useRef(0);
  const botName = bot !== undefined && BOT.test(bot) ? bot : null;
  const told = useRef(onList);
  useEffect(() => {
    told.current = onList;
  }, [onList]);

  const reload = useCallback(
    (fromRefresh = false) => {
      const mine = ++latest.current;
      // A newer request overtakes the refresh: its number then matches no later answer, as each
      // request has a larger one, so the focus is placed only by that request's own handling.
      if (fromRefresh) refreshed.current = mine;
      return api.listChatIdentities().then(
        ({ identities: list }) => {
          if (mine !== latest.current) return;
          setIdentities(list);
          setLoad("ready");
          setDrawn(mine);
          told.current?.(list);
        },
        (err: unknown) => {
          if (mine !== latest.current) return;
          setRevoking(null); // a question about a list that cannot be shown goes with it
          told.current?.(null);
          // A planned route that is not wired yet answers 404.
          setLoad(
            err instanceof ApiProblem && err.problem.status === 404 ? "unavailable" : "failed",
          );
          setDrawn(mine);
        },
      );
    },
    [api],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  // After the refresh's answer is drawn (a failure removes the button), the title takes the focus
  // if it was lost; running this before React commits would see the button still focused.
  useEffect(() => {
    if (drawn === 0 || drawn !== refreshed.current) return;
    refreshed.current = 0;
    refocus(title.current);
  }, [drawn]);

  const toRevoke = identities.find((i) => i.id === revoking && i.state !== "revoked");
  // The account was revoked or went away while the question was open: the question goes too.
  useEffect(() => {
    if (revoking !== null && toRevoke === undefined) setRevoking(null);
  }, [revoking, toRevoke]);
  useEffect(() => {
    if (toRevoke !== undefined) dialog.current?.focus();
  }, [toRevoke]);
  // The Link button is disabled while a code is shown: the focus goes to the code.
  useEffect(() => {
    if (code !== null) refocus(codeTitle.current);
  }, [code]);

  /** One request; the list is reloaded after it, whatever the answer. */
  async function run(
    work: () => Promise<unknown>,
    refused: (code: string) => string,
    lost: string,
  ) {
    setBusy(true);
    setMessage(null);
    try {
      await work();
    } catch (err) {
      setMessage(
        isDefiniteRefusal(err)
          ? { text: refused(err.problem.code), lost: false }
          : { text: lost, lost: true },
      );
    }
    await reload();
    setBusy(false);
    refocus(title.current); // the button that was pressed may be gone
  }

  async function newCode() {
    setBusy(true);
    setMessage(null);
    try {
      // The list does not change until the code is sent to the bot: no reload here.
      setCode(await api.createChatLink());
    } catch (err) {
      const c = isDefiniteRefusal(err) ? err.problem.code : null;
      setMessage({
        lost: false,
        text:
          c === "too_many_open_codes"
            ? "You have three codes open. Use one, or wait until they expire (10 minutes)."
            : c !== null
              ? `No code was made (${c}).`
              : "No clear answer arrived, so a code may have been made but cannot be shown. Make another if you need one.",
      });
    }
    setBusy(false);
  }
  const confirm = (id: string) =>
    run(
      () => api.confirmChatIdentity(id),
      (c) =>
        c === "identity_conflict"
          ? "Not confirmed: this Telegram account is linked to another person already, or you already have a linked Telegram account (revoke yours first)."
          : c === "not_found"
            ? "Not confirmed: this account is no longer waiting for confirmation."
            : `Not confirmed (${c}).`,
      "No clear answer arrived, so the account may or may not be confirmed.",
    );
  const revoke = (id: string) => {
    setRevoking(null);
    return run(
      () => api.revokeChatIdentity(id),
      (c) => `Not revoked (${c}).`,
      "No clear answer arrived, so the account may or may not be revoked.",
    );
  };

  const refresh = (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        // The effect above places the focus once the answer is drawn, and only if it was lost.
        void reload(true);
      }}
    >
      Refresh the list
    </button>
  );
  return (
    <section aria-labelledby="chat-accounts-title">
      <h2 id="chat-accounts-title" ref={title} tabIndex={-1}>
        Your chat accounts
      </h2>
      {load === "unavailable" && <p>Linking a chat account is not available yet.</p>}
      {load === "loading" && <Loading />}
      {load === "ready" && (
        <>
          <p>
            When approval requests in chat are on for this workspace, a linked Telegram account gets
            them as private messages. Some kinds of request can be approved or rejected in the chat;
            the others open in the dashboard. Only link your own account.
          </p>
          <button type="button" disabled={busy || code !== null} onClick={() => void newCode()}>
            Link a Telegram account
          </button>
        </>
      )}
      {/* Outside the list's states: a failed reload must not hide a code that was just made. */}
      {code !== null && (
        <div>
          <h3 ref={codeTitle} tabIndex={-1}>
            Your code
          </h3>
          <p>
            In Telegram, open a private chat with{" "}
            {botName === null ? "the Levyrail bot" : `@${botName}`} and send:
          </p>
          <code data-testid="chat-code">/start {code.code}</code>
          <p>
            The code works once, for 10 minutes (until {utcText(code.expires_at)}), and is not shown
            again.
            {botName !== null && CODE.test(code.code) && (
              <>
                {" "}
                Or{" "}
                {/* The code is in this URL, so in the browser's history: it works once, 10 minutes. */}
                <a
                  href={`https://t.me/${botName}?start=${encodeURIComponent(code.code)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  open the chat with the code
                </a>
                .
              </>
            )}{" "}
            Then come back and confirm the account below.
          </p>
          <button
            type="button"
            onClick={() => {
              setCode(null);
              void reload().then(() => {
                refocus(title.current);
              });
            }}
          >
            I have sent it
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setCode(null);
              title.current?.focus();
            }}
          >
            Hide this code
          </button>{" "}
          (hiding it does not cancel it: it works until it expires)
        </div>
      )}
      {load === "failed" && shown && (
        <LoadFailed onRetry={() => void reload()}>Could not load your chat accounts.</LoadFailed>
      )}
      {message !== null && (
        <p role="alert">
          {message.text}
          {message.lost && load === "ready" && " Its state below is what the server has now."}
        </p>
      )}
      {toRevoke !== undefined && load === "ready" && (
        // Away from the Revoke button, so the second click of a double click cannot confirm.
        <div role="alertdialog" aria-label="Confirm revoke" ref={dialog} tabIndex={-1}>
          Revoke {toRevoke.destination_label}?{" "}
          {toRevoke.state === "live"
            ? "It gets no more requests and can no longer approve."
            : "It will not be linked."}{" "}
          <button
            type="button"
            data-variant="danger"
            disabled={busy}
            onClick={() => void revoke(toRevoke.id)}
          >
            Confirm: revoke {toRevoke.destination_label}
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setRevoking(null);
              title.current?.focus();
            }}
          >
            Keep it
          </button>
        </div>
      )}
      {load === "ready" && (
        <>
          {identities.some((i) => i.state === "pending") && (
            <p>
              Confirm an account only if you sent the code from it yourself, just now. The name
              shown is chosen in Telegram, so anyone can use yours; if you do not recognise the
              account, revoke it.
            </p>
          )}
          {identities.length === 0 ? (
            <EmptyState>
              <p>No chat accounts linked.</p>
            </EmptyState>
          ) : (
            // Cards on a phone (styles.css, table.cards), with explicit roles for WebKit.
            <table
              role="table"
              className="cards"
              tabIndex={0}
              aria-labelledby="chat-accounts-title"
            >
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader" scope="col">
                    Account
                  </th>
                  <th role="columnheader" scope="col">
                    Linked
                  </th>
                  <th role="columnheader" scope="col">
                    State
                  </th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {identities.map((i) => (
                  <tr role="row" key={i.id}>
                    <td role="cell" data-label="Account">
                      Telegram {i.destination_label}
                    </td>
                    <td role="cell" data-label="Linked">
                      {utcText(i.linked_at)}
                    </td>
                    <td role="cell" data-label="State">
                      {i.state === "revoked" ? (
                        `revoked ${i.revoked_at === null ? "" : utcText(i.revoked_at)}`
                      ) : (
                        <>
                          {i.state === "pending" ? "waiting for your confirmation " : "linked "}
                          {i.state === "pending" && (
                            <button
                              type="button"
                              disabled={busy || revoking !== null}
                              onClick={() => void confirm(i.id)}
                            >
                              Confirm {i.destination_label} is mine
                            </button>
                          )}{" "}
                          <button
                            type="button"
                            disabled={busy || revoking !== null}
                            onClick={() => {
                              setRevoking(i.id);
                            }}
                          >
                            Revoke {i.destination_label}
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {refresh}
        </>
      )}
    </section>
  );
}
