import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import type { ChatApi, ChatIdentity, ChatLink } from "./notifications.js";

type Load = "loading" | "ready" | "failed" | "unavailable";

/** A bot username as Telegram allows it; anything else is not shown or linked. */
const BOT = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

/**
 * The caller's own chat accounts (F2 spec §2; api-spec §4.15). Linking is three steps: a code
 * made here, `/start <code>` sent to the bot in a private chat, then a confirmation here (the
 * account is pending until then). The code is shown once and kept in this component's memory
 * only. No call is repeated by the page: an answer that was lost is followed by a reload of the
 * list, and the person decides.
 */
export function ChatAccounts({ api, bot }: { api: ChatApi; bot?: string | undefined }) {
  const [load, setLoad] = useState<Load>("loading");
  const [identities, setIdentities] = useState<readonly ChatIdentity[]>([]);
  const [code, setCode] = useState<ChatLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const latest = useRef(0);
  const botName = bot !== undefined && BOT.test(bot) ? bot : null;

  const reload = useCallback(() => {
    const mine = ++latest.current;
    return api.listChatIdentities().then(
      ({ identities: list }) => {
        if (mine !== latest.current) return;
        setIdentities(list);
        setLoad("ready");
      },
      (err: unknown) => {
        if (mine !== latest.current) return;
        // A planned route that is not wired yet answers 404.
        setLoad(err instanceof ApiProblem && err.problem.status === 404 ? "unavailable" : "failed");
      },
    );
  }, [api]);
  useEffect(() => {
    void reload();
  }, [reload]);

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
      setMessage(isDefiniteRefusal(err) ? refused(err.problem.code) : lost);
    }
    await reload();
    setBusy(false);
  }

  const newCode = () =>
    run(
      async () => {
        setCode(null);
        setCode(await api.createChatLink());
      },
      (c) =>
        c === "too_many_open_codes"
          ? "You have three codes open. Use one, or wait until they expire (10 minutes)."
          : `No code was made (${c}).`,
      "No clear answer arrived, so a code may have been made but cannot be shown. Make another if you need one.",
    );
  const confirm = (id: string) =>
    run(
      () => api.confirmChatIdentity(id),
      (c) =>
        c === "identity_conflict"
          ? "Not confirmed: this Telegram account is linked to someone already, or you have a linked Telegram account. Revoke the other one first."
          : c === "not_found"
            ? "Not confirmed: this account is no longer waiting for confirmation."
            : `Not confirmed (${c}).`,
      "No clear answer arrived, so the account may or may not be confirmed. Its state below is what the server has now.",
    );
  const revoke = (id: string) => {
    setRevoking(null);
    return run(
      () => api.revokeChatIdentity(id),
      (c) => `Not revoked (${c}).`,
      "No clear answer arrived, so the account may or may not be revoked. Its state below is what the server has now.",
    );
  };

  const toRevoke = identities.find((i) => i.id === revoking && i.state !== "revoked");
  return (
    <section aria-labelledby="chat-accounts-title">
      <h2 id="chat-accounts-title">Your chat accounts</h2>
      {load === "unavailable" && <p>Linking a chat account is not available yet.</p>}
      {load === "failed" && (
        <p role="alert">
          Could not load your chat accounts.{" "}
          <button type="button" onClick={() => void reload()}>
            Try again
          </button>
        </p>
      )}
      {load === "loading" && <p role="status">Loading…</p>}
      {load === "ready" && (
        <>
          <p>
            A linked Telegram account gets approval requests as private messages, when they are on
            for this workspace, and can approve or reject them. Only link your own account.
          </p>
          <button type="button" disabled={busy} onClick={() => void newCode()}>
            Link a Telegram account
          </button>
          {code !== null && (
            <div role="status">
              <p>
                In Telegram, open a private chat with{" "}
                {botName === null ? "the Levyrail bot" : `@${botName}`} and send:
              </p>
              <code data-testid="chat-code">/start {code.code}</code>
              <p>
                The code works once, until {code.expires_at}, and is not shown again.
                {botName !== null && (
                  <>
                    {" "}
                    Or{" "}
                    <a
                      href={`https://t.me/${botName}?start=${code.code}`}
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
                  void reload();
                }}
              >
                I have sent it
              </button>
            </div>
          )}
          {toRevoke !== undefined && (
            <p role="alertdialog" aria-label="Confirm revoke">
              Revoke {toRevoke.destination_label}? It gets no more requests and can no longer
              approve.{" "}
              <button type="button" disabled={busy} onClick={() => void revoke(toRevoke.id)}>
                Confirm: revoke {toRevoke.destination_label}
              </button>{" "}
              <button
                type="button"
                onClick={() => {
                  setRevoking(null);
                }}
              >
                Keep it
              </button>
            </p>
          )}
          {identities.length === 0 ? (
            <p>No chat accounts linked.</p>
          ) : (
            <table aria-labelledby="chat-accounts-title">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">Linked</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {identities.map((i) => (
                  <tr key={i.id}>
                    <td>Telegram {i.destination_label}</td>
                    <td>{i.linked_at}</td>
                    <td>
                      {i.state === "revoked" ? (
                        `revoked ${i.revoked_at ?? ""}`
                      ) : (
                        <>
                          {i.state === "pending" ? "waiting for your confirmation " : "linked "}
                          {i.state === "pending" && (
                            <button
                              type="button"
                              disabled={busy}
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
        </>
      )}
      {message !== null && <p role="alert">{message}</p>}
    </section>
  );
}
