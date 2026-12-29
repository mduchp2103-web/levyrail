import {
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import { ChatAccounts } from "./ChatAccounts.js";
import { refocus } from "./focus.js";
import { formatMicros } from "./money.js";
import {
  ALERT_EVENTS,
  type Destination,
  type NotificationSettings as Settings,
  type NotificationsApi,
  type ChatApi,
  type ChatIdentity,
  toggleEvent,
  toMicros,
  WEEKLY_REPORT,
  WEEKLY_WORDS,
  weeklyAsSaved,
  weeklyOn,
} from "./notifications.js";
import { Loading, LoadFailed } from "./PageState.js";
import { EmptyState } from "./EmptyState.js";

export const NOTIFICATIONS_PATH = "/settings/approval-channels";

type Load = "loading" | "ready" | "failed";
interface Draft {
  chatEnabled: boolean;
  ceilingAmount: string;
  ceilingCurrency: string;
  destinations: Destination[];
}

function draftOf(s: Settings): Draft {
  return {
    chatEnabled: s.chat_enabled,
    ceilingAmount:
      s.chat_ceiling === null ? "" : (formatMicros(s.chat_ceiling.amount_micros) ?? ""),
    ceilingCurrency: s.chat_ceiling?.currency ?? "",
    destinations: s.destinations.map(({ channel, destination, events, enabled }) => ({
      channel,
      destination,
      events: [...events],
      enabled,
    })),
  };
}

const CHANNEL = { telegram: "Telegram chat", slack: "Slack channel", email: "E-mail" } as const;
const UNKNOWN_SAVE = "No clear answer arrived, so the settings may or may not be saved.";

/**
 * `/settings/approval-channels`, once `/settings/notifications` (F2 spec §5, api-spec §4.15): whether approval requests go to chat,
 * their limit, and where alerts go. The settings are edited here and sent whole with one PUT; a
 * save whose answer is lost is not sent again: the page reloads what the server has. The org and
 * the person come from the session (hard rule 2); amounts are micro-unit strings (hard rule 1).
 */
export function NotificationSettings({
  api,
  chat,
  bot,
}: {
  api: NotificationsApi;
  /** The caller's chat accounts, shown under the settings when given. */
  chat?: ChatApi;
  bot?: string | undefined;
}) {
  const [load, setLoad] = useState<Load>("loading");
  // The chat accounts below are shown once the first read of the settings has an answer: the
  // forms it brings would push them down (layout shift). Later reads keep the page as it is.
  // While hidden they are out of the accessibility tree too; a failure of their read is inserted
  // only once they are shown, so it is announced then.
  const [settled, setSettled] = useState(false);
  if (!settled && load !== "loading") setSettled(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  // The destinations as last read or saved: a refused save puts the weekly report back to these.
  const saved = useRef<readonly Destination[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    alert: boolean;
    text: string;
    unknown?: boolean;
  } | null>(null);
  const [email, setEmail] = useState("");
  const [emailNote, setEmailNote] = useState<{ alert: boolean; text: string } | null>(null);
  // The caller's own chat accounts as the section below last loaded them: `undefined` while it
  // loads, `null` when it could not.
  const [mine, setMine] = useState<readonly ChatIdentity[] | null | undefined>(undefined);
  const [chatPick, setChatPick] = useState("");
  const [chatNote, setChatNote] = useState<string | null>(null);
  const [added, setAdded] = useState(0);
  const alertsTitle = useRef<HTMLHeadingElement>(null);
  const onList = useCallback((list: readonly ChatIdentity[] | null) => {
    setMine(list);
    setChatNote(null); // an "Added" note may no longer be true of the new list
  }, []);
  useEffect(() => {
    // The form that held the focus is replaced once the chat is added: go to the list it joined.
    if (added > 0) alertsTitle.current?.focus();
  }, [added]);
  // The chats alerts can go to: live Telegram ones with the chat id the API shows (a server that
  // predates `destination` shows none).
  const chats = (mine ?? []).filter(
    (i) => i.provider === "telegram" && i.state === "live" && i.destination !== undefined,
  );
  const latest = useRef(0);
  const title = useRef<HTMLHeadingElement>(null);
  // Keyboard focus (WCAG 2.4.3): the form is disabled while a request is in flight, which drops
  // the focus of the button that was pressed. Once it is back, the answer takes the focus.
  const saveButton = useRef<HTMLButtonElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const currencyRef = useRef<HTMLInputElement>(null);
  const checkButton = useRef<HTMLButtonElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const emailNoteRef = useRef<HTMLParagraphElement>(null);
  const pressed = useRef<"save" | "check" | null>(null);
  useLayoutEffect(() => {
    if (busy || pressed.current === null) return;
    const which = pressed.current;
    pressed.current = null;
    if (which === "save") refocus(messageRef.current ?? saveButton.current);
    else refocus(emailNoteRef.current ?? checkButton.current);
  }, [busy]);

  const reload = useCallback(() => {
    const mine = ++latest.current;
    setLoad("loading");
    return api.getNotificationSettings().then(
      (s) => {
        if (mine !== latest.current) return;
        saved.current = s.destinations;
        setDraft(draftOf(s));
        setLoad("ready");
      },
      () => {
        if (mine === latest.current) setLoad("failed");
      },
    );
  }, [api]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const edit = (change: (d: Draft) => Draft) => {
    setDraft((d) => (d === null ? d : change(d)));
    setMessage(null);
    setChatNote(null);
  };
  const editDestination = (i: number, change: (d: Destination) => Destination) => {
    edit((d) => ({ ...d, destinations: d.destinations.map((x, j) => (j === i ? change(x) : x)) }));
  };

  async function save(e: SyntheticEvent) {
    e.preventDefault();
    if (draft === null) return;
    const amount = draft.ceilingAmount.trim();
    const currency = draft.ceilingCurrency.trim().toUpperCase();
    const micros = amount === "" ? null : toMicros(amount);
    if (amount !== "" && (micros === null || !/^[A-Z]{3}$/.test(currency))) {
      setMessage({
        alert: true,
        text: `${amount.includes(",") ? "Use a point for decimals, such as 1.5. " : ""}The chat limit needs an amount (at most six decimals) and a three-letter currency code, such as 50 and EUR. Leave the amount empty for no limit.`,
      });
      // The field to fix, as the wallet limits do: the person need not look for it.
      if (micros === null) amountRef.current?.focus();
      else currencyRef.current?.focus();
      return;
    }
    if (draft.destinations.some((d) => d.events.length === 0)) {
      // Never an empty list (a 400): keep one event, or stop the destination with its On switch.
      setMessage({
        alert: true,
        text: weeklyOn()
          ? "Each destination needs at least one alert or report. Keep one on it; to stop all messages to it, turn its On switch off, or remove it."
          : "Each destination needs at least one alert.",
      });
      return;
    }
    pressed.current = "save";
    setBusy(true);
    setMessage(null);
    setChatNote(null);
    try {
      const answer = await api.putNotificationSettings({
        chat_enabled: draft.chatEnabled,
        chat_ceiling: micros === null ? null : { amount_micros: micros, currency },
        destinations: draft.destinations,
      });
      saved.current = answer.destinations;
      setDraft(draftOf(answer));
      setLoad("ready");
      setMessage({ alert: false, text: "Saved." });
    } catch (err) {
      if (isDefiniteRefusal(err)) {
        // ADR-027 AC-S2: after a 400 or a 403 the weekly report shows its saved value again.
        const { status } = err.problem;
        if (status === 400 || status === 403)
          setDraft((d) =>
            d === null ? d : { ...d, destinations: weeklyAsSaved(d.destinations, saved.current) },
          );
        setMessage({
          alert: true,
          text:
            err.problem.code === "validation_failed"
              ? "Not saved. A destination may not be usable by this workspace: an e-mail address must be confirmed first (and be a valid address), and a Telegram chat must belong to a linked account. Nothing was changed."
              : `Not saved (${err.problem.code}). Nothing was changed.`,
        });
      } else {
        await reload();
        setMessage({ alert: true, text: UNKNOWN_SAVE, unknown: true });
        refocus(title.current); // the form was replaced while it reloaded
      }
    }
    setBusy(false);
  }

  async function sendCheck() {
    const address = email.trim();
    if (address === "") return;
    pressed.current = "check";
    setBusy(true);
    setEmailNote(null);
    try {
      const { expires_at } = await api.createEmailCheck(address);
      setEmailNote({
        alert: false,
        text: `A link is on its way to ${address}. If it does not arrive, send another. It works until ${expires_at}. Whoever opens it must be signed in to this workspace and press "Confirm this address". Then press "Add as destination" and save.`,
      });
    } catch (err) {
      const status = err instanceof ApiProblem ? err.problem.status : 0;
      const code = isDefiniteRefusal(err) ? err.problem.code : null;
      setEmailNote({
        alert: true,
        text:
          code === "too_many_open_checks"
            ? "You have three links waiting already. Use one, or wait until they expire (24 hours)."
            : status === 429
              ? "Too many links were sent. Try again later."
              : status === 404
                ? "Confirming an e-mail address is not available yet."
                : code === "validation_failed"
                  ? "This is not a valid e-mail address."
                  : code !== null
                    ? `No link was sent (${code}).`
                    : "No clear answer arrived, so a link may have been sent. Check the inbox before you send another.",
      });
    }
    setBusy(false);
  }

  function addEmail() {
    const address = email.trim();
    if (address === "" || draft === null) return;
    // The shape the API accepts (at most 254 characters, one "@" with text on both sides).
    if (address.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(address)) {
      setEmailNote({ alert: true, text: "This is not a valid e-mail address." });
      return;
    }
    const lower = address.toLowerCase();
    if (
      draft.destinations.some((d) => d.channel === "email" && d.destination.toLowerCase() === lower)
    ) {
      setEmailNote({ alert: true, text: "This address is a destination already." });
      return;
    }
    edit((d) => ({
      ...d,
      destinations: [
        ...d.destinations,
        {
          channel: "email",
          destination: address,
          events: ALERT_EVENTS.map(([e]) => e),
          enabled: true,
        },
      ],
    }));
    setEmail("");
    setEmailNote({ alert: false, text: "Added. Save to keep it." });
    // The emptied box disables the button that was pressed: go to the list the address joined.
    alertsTitle.current?.focus();
  }

  const addable =
    draft === null
      ? []
      : chats.filter(
          (i) =>
            !draft.destinations.some(
              (d) => d.channel === "telegram" && d.destination === i.destination,
            ),
        );
  const picked = addable.find((i) => i.destination === chatPick) ?? addable[0];

  function addChat() {
    if (picked?.destination === undefined || draft === null) return;
    const chatId = picked.destination;
    edit((d) => ({
      ...d,
      destinations: [
        ...d.destinations,
        {
          channel: "telegram",
          destination: chatId,
          events: ALERT_EVENTS.map(([e]) => e),
          enabled: true,
        },
      ],
    }));
    setChatPick("");
    setChatNote(`Added ${picked.destination_label}. Save to keep it.`);
    setAdded((n) => n + 1);
  }

  /** The caller's own account for a Telegram destination, a live one first. */
  const ownOf = (d: Destination) => {
    if (d.channel !== "telegram") return undefined;
    const same = (mine ?? []).filter(
      (i) => i.provider === "telegram" && i.destination === d.destination,
    );
    return same.find((i) => i.state === "live") ?? same[0];
  };
  /** A destination's short name: a linked chat by its handle, the rest as stored. */
  const labelOf = (d: Destination) => ownOf(d)?.destination_label ?? d.destination;
  const nameOf = (d: Destination) => {
    const own = ownOf(d);
    if (own === undefined) return d.destination;
    if (own.state === "live") return `${own.destination_label} (chat ${d.destination})`;
    const why = own.state === "revoked" ? "revoked" : "not confirmed";
    return `${own.destination_label} (chat ${d.destination}, ${why}: remove it before saving)`;
  };

  const toggle = toggleEvent;
  const weekly = weeklyOn();

  return (
    <section aria-labelledby="notifications-title">
      <h1 id="notifications-title" ref={title} tabIndex={-1}>
        Approval channels
      </h1>
      {load === "loading" && <Loading />}
      {load === "failed" && (
        <LoadFailed onRetry={() => void reload()}>
          Could not load the notification settings.
        </LoadFailed>
      )}
      {load === "ready" && draft !== null && (
        <>
          <form id="notification-settings" noValidate onSubmit={(e) => void save(e)}>
            {/* Nothing is edited while a save is on its way: its answer replaces the page. */}
            <fieldset disabled={busy} aria-label="Notification settings">
              <h2>Approval requests in chat</h2>
              <label className="tap-row">
                <input
                  type="checkbox"
                  checked={draft.chatEnabled}
                  onChange={(e) => {
                    const on = e.target.checked;
                    edit((d) => ({ ...d, chatEnabled: on }));
                  }}
                />{" "}
                Send approval requests to the linked chat accounts of this workspace
              </label>
              <p>
                Off by default; while it is off, nothing is sent to chat. When it is on, each
                request goes as a private message to every linked chat account of a person in this
                workspace. The message shows the action type, the agent&apos;s name, the estimate
                with its currency, when the request expires, and the agent&apos;s summary marked as
                the agent&apos;s own words. For some action types it also shows the fields that
                decide the action, with Approve and Reject buttons; other types only link to the
                dashboard. It never shows a token, a header or a document body. The chat provider
                can read these messages.
              </p>
              <fieldset>
                <legend>Estimated cost limit for chat</legend>
                <label>
                  Amount{" "}
                  <input
                    ref={amountRef}
                    inputMode="decimal"
                    value={draft.ceilingAmount}
                    onChange={(e) => {
                      const v = e.target.value;
                      edit((d) => ({ ...d, ceilingAmount: v }));
                    }}
                  />
                </label>{" "}
                <label>
                  Currency{" "}
                  <input
                    ref={currencyRef}
                    size={4}
                    value={draft.ceilingCurrency}
                    onChange={(e) => {
                      const v = e.target.value;
                      edit((d) => ({ ...d, ceilingCurrency: v }));
                    }}
                  />
                </label>
                <p>
                  A request whose estimate is above this amount is not sent to chat: decide it here.
                  The limit checks the estimate the agent declares, not the money actually moved,
                  and an estimate in another currency counts as above it. Leave the amount empty for
                  no limit.
                </p>
              </fieldset>
              <h2 id="alerts-title" ref={alertsTitle} tabIndex={-1}>
                Where alerts go
              </h2>
              {weekly && <p>Weekly report, e-mail only: {WEEKLY_WORDS}</p>}
              {draft.destinations.length === 0 && (
                <EmptyState>
                  <p>No destinations yet.</p>
                </EmptyState>
              )}
              {draft.destinations.length > 0 && (
                // Cards on a phone (styles.css, table.cards): the roles are explicit, so WebKit
                // keeps a table in its tree when the display changes; each cell names its column.
                <table role="table" className="cards" tabIndex={0} aria-labelledby="alerts-title">
                  <thead role="rowgroup">
                    <tr role="row">
                      <th role="columnheader" scope="col">
                        Destination
                      </th>
                      {ALERT_EVENTS.map(([e, label]) => (
                        <th role="columnheader" scope="col" key={e}>
                          {label}
                        </th>
                      ))}
                      {weekly && (
                        <th role="columnheader" scope="col">
                          Weekly report
                        </th>
                      )}
                      <th role="columnheader" scope="col">
                        On
                      </th>
                      <th role="columnheader" scope="col">
                        Remove
                      </th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup">
                    {draft.destinations.map((d, i) => (
                      <tr role="row" key={`${d.channel}:${d.destination}`}>
                        <td role="cell" data-label="Destination">
                          {CHANNEL[d.channel]} {nameOf(d)}
                        </td>
                        {ALERT_EVENTS.map(([e, label]) => (
                          <td role="cell" data-label={label} key={e}>
                            <label className="tap-row">
                              <input
                                type="checkbox"
                                aria-label={`${label} to ${labelOf(d)}`}
                                checked={d.events.includes(e)}
                                onChange={(ev) => {
                                  const on = ev.target.checked;
                                  editDestination(i, (x) => ({
                                    ...x,
                                    events: toggle(x.events, e, on),
                                  }));
                                }}
                              />
                            </label>
                          </td>
                        ))}
                        {weekly && (
                          <td role="cell" data-label="Weekly report">
                            {d.channel === "email" ? (
                              <label className="tap-row">
                                <input
                                  type="checkbox"
                                  aria-label={`Weekly report to ${labelOf(d)}`}
                                  checked={d.events.includes(WEEKLY_REPORT)}
                                  onChange={(ev) => {
                                    const on = ev.target.checked;
                                    editDestination(i, (x) => ({
                                      ...x,
                                      events: toggle(x.events, WEEKLY_REPORT, on),
                                    }));
                                  }}
                                />
                              </label>
                            ) : (
                              "Not offered on chat"
                            )}
                          </td>
                        )}
                        <td role="cell" data-label="On">
                          <label className="tap-row">
                            <input
                              type="checkbox"
                              aria-label={`Alerts on for ${labelOf(d)}`}
                              checked={d.enabled}
                              onChange={(ev) => {
                                const on = ev.target.checked;
                                editDestination(i, (x) => ({ ...x, enabled: on }));
                              }}
                            />
                          </label>
                        </td>
                        <td role="cell" data-label="Remove">
                          <button
                            type="button"
                            onClick={() => {
                              edit((x) => ({
                                ...x,
                                destinations: x.destinations.filter((_, j) => j !== i),
                              }));
                              // This button goes with its row: the list's heading takes the focus.
                              alertsTitle.current?.focus();
                            }}
                          >
                            Remove {labelOf(d)}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </fieldset>
          </form>
          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              addEmail();
            }}
          >
            <fieldset disabled={busy}>
              <legend>Add an e-mail address</legend>
              <label>
                Address{" "}
                <input
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setEmailNote(null);
                  }}
                />
              </label>{" "}
              <button
                type="button"
                ref={checkButton}
                disabled={busy || email.trim() === ""}
                onClick={() => void sendCheck()}
              >
                Send a confirmation link
              </button>{" "}
              <button
                type="submit"
                disabled={email.trim() === "" || draft.destinations.length >= 20}
              >
                Add as destination
              </button>
              <p>
                An address must be confirmed before alerts can go to it: send it a link first, then
                add it once the link has been used. At most 20 destinations.
              </p>
              {emailNote !== null && (
                <p role={emailNote.alert ? "alert" : "status"} ref={emailNoteRef} tabIndex={-1}>
                  {emailNote.text}
                </p>
              )}
            </fieldset>
          </form>
          {chat !== undefined && (
            <form
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                addChat();
              }}
            >
              <fieldset disabled={busy}>
                <legend>Add a Telegram chat</legend>
                {mine === undefined ? null : addable.length === 0 ? (
                  <p>
                    {mine === null
                      ? 'No chat can be added now: see "Your chat accounts" below.'
                      : chats.length > 0
                        ? "Your linked Telegram chats are destinations already."
                        : mine.some((i) => i.provider === "telegram" && i.state === "live")
                          ? "Your linked Telegram account cannot be added from here yet."
                          : 'No linked Telegram account to add. Link one under "Your chat accounts" below; once it is live, its chat can be added here.'}
                  </p>
                ) : (
                  <>
                    <label>
                      Chat{" "}
                      <select
                        value={picked?.destination ?? ""}
                        onChange={(e) => {
                          setChatPick(e.target.value);
                        }}
                      >
                        {addable.map((i) => (
                          <option key={i.id} value={i.destination}>
                            {i.destination_label}
                          </option>
                        ))}
                      </select>
                    </label>{" "}
                    <button type="submit" disabled={draft.destinations.length >= 20}>
                      Add this chat
                    </button>
                  </>
                )}
                <p>
                  Alerts go to your own private chat with the bot. Only chats of your linked
                  accounts are offered; one a teammate added stays as it is. At most 20
                  destinations.
                </p>
                {chatNote !== null && <p role="status">{chatNote}</p>}
              </fieldset>
            </form>
          )}
          <button type="submit" form="notification-settings" ref={saveButton} disabled={busy}>
            Save
          </button>{" "}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMessage(null);
              setChatNote(null);
              void reload().then(() => {
                refocus(title.current);
              });
            }}
          >
            Discard changes
          </button>
        </>
      )}
      {/* Outside the form: an unknown save must stay said even when the reload fails. */}
      {message !== null && (
        <p role={message.alert ? "alert" : "status"} ref={messageRef} tabIndex={-1}>
          {message.text}
          {message.unknown === true &&
            load === "ready" &&
            " The page now shows what the server has."}
        </p>
      )}
      {chat !== undefined && (
        // Mounted at once, so its read runs alongside the settings read; shown with them.
        <div hidden={!settled}>
          <ChatAccounts api={chat} bot={bot} onList={onList} shown={settled} />
        </div>
      )}
    </section>
  );
}
