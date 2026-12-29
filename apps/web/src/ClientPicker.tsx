import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { refocus } from "./focus.js";
import { Icon } from "./ui/Icon.js";
import { Loading, LoadFailed } from "./PageState.js";
import type { SignedIn } from "./Callback.js";
import type { Client, ClientsApi } from "./clients.js";

/**
 * The agency's clients in the header (ADR-005 §12, api-spec §6.3a, #278 7596319712): which one the
 * session is in, a switch to another, and "Add a client". A switch replaces the session (the app
 * then shows Approvals of the new client, and nothing of the old one stays: `onSwitched` is the
 * sign-in path). The list is read only when the person opens the picker: a page load asks nothing
 * more of the API than before.
 *
 * An add carries one `Idempotency-Key` per client to add, made when the form opens and kept for
 * every retry, so a retry adds no second client (§1.6). A switch whose outcome is unknown is
 * never sent again: `onUnknown` asks the API which client the session is in now (hard rule 5).
 */
export function ClientPicker({
  api,
  current,
  onSwitched,
  onUnknown,
  newKey = () => crypto.randomUUID(),
}: {
  api: ClientsApi;
  /** The org of the session the page shows. */
  current: string;
  onSwitched: (session: SignedIn) => void;
  onUnknown: () => void;
  /** Makes an Idempotency-Key; replaced in tests. */
  newKey?: () => string;
}) {
  const [open, setOpen] = useState(false);
  const toggleButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  /** A first-load retry is out: its answer takes the focus (the list, or "Try again"). */
  const firstRetry = useRef(false);
  /** The focus waits on the Clients button for that retry's answer. */
  const parked = useRef(false);
  /** Closed, the picker leaves the focus where closing put it: a late answer moves nothing. */
  const forgetRetry = () => {
    firstRetry.current = false;
    parked.current = false;
  };
  const root = useRef<HTMLDivElement>(null);
  const [clients, setClients] = useState<readonly Client[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  // One key per client to add. `uncertain`: a request with this key got no usable answer, so the
  // client may exist; the key is then kept until a success or a key mismatch, whatever refusal a
  // later try gets (a 429 is answered before the replay: it says nothing of the earlier try).
  const key = useRef<string | null>(null);
  const uncertain = useRef(false);
  const reads = useRef(0);
  // Where the focus goes after the next render if the control that had it went away or was
  // disabled while a request was on its way (`refocus`: a person who moved on keeps their place).
  const focusNext = useRef<"input" | "add" | "select" | "retry" | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  // Runs only after the render that asked for the focus. An effect that ran after every render
  // could be one React still owed for an earlier render, run first when the button is pressed: it
  // would take the request while the button still has the focus, and the button's own render
  // would then drop the focus to <body> (main red at 885cedcc).
  // Each request has a number; only the effect of the render that carries the latest one acts. A
  // render for an earlier request that commits after a later one was made (a list answer that
  // came before React rendered the refusal) must not take the later request while the select is
  // still on the page: the render that removes it would then find nothing to do.
  // A layout effect (#1351): the focus is set in the commit that shows the message, so nothing
  // (a screen reader, a quick key press) sees the page with the focus still on <body>.
  const [focusAsked, setFocusAsked] = useState(0);
  const asks = useRef(0);
  const focusOn = (where: "input" | "add" | "select" | "retry") => {
    focusNext.current = where;
    asks.current += 1;
    setFocusAsked(asks.current);
  };
  useLayoutEffect(() => {
    if (focusAsked !== asks.current) return;
    // A first-load retry parked the focus on the Clients button: it moves on from there, unless
    // the person has already moved it elsewhere.
    if (parked.current && document.activeElement === toggleButton.current)
      toggleButton.current?.blur();
    parked.current = false;
    if (focusNext.current === "input") refocus(input.current);
    else if (focusNext.current === "add") refocus(addButton.current);
    else if (focusNext.current === "select")
      refocus(select.current ?? addButton.current ?? input.current);
    else if (focusNext.current === "retry") refocus(retryButton.current);
    focusNext.current = null;
  }, [focusAsked]);

  const read = () => {
    const mine = ++reads.current;
    setFailed(false);
    api.listClients().then(
      (list) => {
        if (mine !== reads.current) return;
        // A list that loses the select (one client left) must not drop the focus it had.
        const hadFocus = select.current !== null && document.activeElement === select.current;
        setClients(list);
        if (hadFocus || firstRetry.current) focusOn("select");
        firstRetry.current = false;
      },
      () => {
        if (mine !== reads.current) return;
        setFailed(true);
        if (firstRetry.current) focusOn("retry");
        firstRetry.current = false;
      },
    );
  };

  async function switchTo(clientId: string, afterAdd: boolean) {
    setBusy(true);
    setMessage(null);
    try {
      onSwitched(await api.switchClient(clientId));
      return;
    } catch (err) {
      // Still on this page (if the client did change, the app shows the new one, and focuses it).
      focusOn(afterAdd ? "add" : "select");
      const added = afterAdd ? "The client was added. " : "";
      if (!isDefiniteRefusal(err)) {
        setMessage(
          `${added}No usable answer arrived, so it is not known whether the client changed. Levyrail is asked which client this session is in.`,
        );
        onUnknown();
        if (afterAdd) read();
      } else if (err.problem.code === "not_found") {
        setMessage("That client is no longer available.");
        read();
      } else if (err.problem.code === "rate_limited") {
        setMessage(
          afterAdd
            ? "The client was added, but too many changes were made. Choose it from the list later."
            : "Too many changes for now. Try again later.",
        );
        if (afterAdd) read();
      } else if (err.problem.code !== "account_locked") {
        // A lock is shown by the app itself. Anything else was refused and changed nothing.
        setMessage(`${added}The client was not changed (${err.problem.code}).`);
        if (afterAdd) read();
      }
    }
    setBusy(false);
  }

  async function add() {
    if (busy) return;
    key.current ??= newKey();
    setBusy(true);
    setMessage(null);
    try {
      const created = await api.addClient(name, key.current);
      key.current = null;
      uncertain.current = false;
      setAdding(false);
      setName("");
      await switchTo(created.id, true);
      return;
    } catch (err) {
      if (!isDefiniteRefusal(err)) {
        // The client may exist: the same key on the next try adds no second one.
        uncertain.current = true;
        setMessage(
          "No usable answer arrived, so it is not known whether the client was added. Adding it again is safe.",
        );
      } else {
        const { code } = err.problem;
        if (code === "client_limit_reached")
          setMessage("You have reached the free plan's limit of clients.");
        else if (code === "rate_limited") setMessage("Too many changes for now. Try again later.");
        else if (code === "validation_failed")
          setMessage("The name must be 1 to 80 characters, on one line.");
        else if (code === "idempotency_key_mismatch")
          setMessage(
            "A client may already have been added under the earlier name: check the list before adding another.",
          );
        else if (code !== "account_locked")
          setMessage(
            uncertain.current
              ? `It is still not known whether the client was added (${code}). The list is read again.`
              : `The client was not added (${code}).`,
          );
        if (code === "idempotency_key_mismatch") {
          // The key was used for another name: that client is in the list or never was.
          key.current = null;
          uncertain.current = false;
          read();
        } else if (!uncertain.current)
          key.current = null; // nothing was ever added with it
        else if (code !== "rate_limited" && code !== "account_locked") read();
      }
    }
    setBusy(false);
  }

  /**
   * Escape closes the open list and gives the focus back to its button, as the ☰ menu does. What
   * is being typed stays (the picker keeps its state), and nothing closes while a switch or an add
   * is on its way: its answer still has to be shown.
   */
  const closeOnEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || busy) return;
    e.preventDefault();
    setOpen(false);
    forgetRetry();
    setMessage(null);
    toggleButton.current?.focus();
  };

  // Laid over the page, the open panel closes on a press outside it, as a popover does (C12 S1 on
  // #2008), without moving focus; never while a request is out.
  useEffect(() => {
    if (!open || busy) return;
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && root.current?.contains(e.target) !== true) {
        setOpen(false);
        forgetRetry();
        setMessage(null);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
    };
  }, [open, busy]);

  const closeSheet = () => {
    setOpen(false);
    forgetRetry();
    setMessage(null);
    toggleButton.current?.focus();
  };

  const toggle = (
    <button
      ref={toggleButton}
      type="button"
      className="client-toggle"
      aria-expanded={open}
      disabled={busy}
      onClick={() => {
        if (open) forgetRetry();
        setOpen(!open);
        setMessage(null);
        if (!open && clients === null) read(); // read once, when first opened
      }}
    >
      {/* A 16px icon on every control (C12, ops #5 8062778384); the word stays the name. */}
      <span className="lr-btn-icon" aria-hidden="true">
        <Icon name="clients" />
      </span>
      Clients
    </button>
  );
  if (!open) return <div className="client-picker">{toggle}</div>;
  if (clients === null)
    return (
      <div className="client-picker" ref={root} onKeyDown={closeOnEscape}>
        {toggle}
        <div className="client-sheet">
          {/* On a phone the sheet may outlive the Clients button's place on screen: it closes here too
            (styles.css shows this on a phone only). */}
          <button type="button" className="sheet-close" disabled={busy} onClick={closeSheet}>
            Close
          </button>

          {failed ? (
            <>
              <LoadFailed>Could not load the clients.</LoadFailed>
              {/* Not LoadFailed's retry: that one sends the focus to the page's heading, out of the
                open picker, where Escape no longer closes it (fourth first-user walk). While it reads,
                the focus waits on the Clients button; then the list, or this button again, takes it. */}
              <button
                ref={retryButton}
                type="button"
                onClick={() => {
                  firstRetry.current = true;
                  parked.current = true;
                  toggleButton.current?.focus();
                  read();
                }}
              >
                Try again
              </button>
            </>
          ) : (
            <Loading>Loading the clients…</Loading>
          )}
        </div>
      </div>
    );
  return (
    <div className="client-picker" ref={root} onKeyDown={closeOnEscape}>
      {toggle}
      {/* On a phone, a sheet from the bottom of the screen (styles.css). */}
      <div className="client-sheet">
        {/* On a phone the sheet may outlive the Clients button's place on screen: it closes here too
            (styles.css shows this on a phone only). */}
        <button type="button" className="sheet-close" disabled={busy} onClick={closeSheet}>
          Close
        </button>

        {clients.length > 1 && (
          <label>
            Client
            <select
              ref={select}
              value={current}
              disabled={busy}
              onChange={(e) => {
                if (e.target.value !== current) void switchTo(e.target.value, false);
              }}
            >
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {!adding && (
          <button
            ref={addButton}
            type="button"
            disabled={busy}
            onClick={() => {
              setAdding(true);
              setMessage(null);
              focusOn("input");
            }}
          >
            Add a client
          </button>
        )}
        {adding && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
          >
            <label>
              Name of the client
              <input
                ref={input}
                required
                maxLength={80}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                }}
              />
            </label>
            <button type="submit" disabled={busy}>
              Add and switch to it
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setAdding(false);
                focusOn("add");
                if (uncertain.current) {
                  // The client may exist: keep the name and the key for a later try, and show the
                  // list as it is now.
                  read();
                } else {
                  setName("");
                  key.current = null;
                }
              }}
            >
              Cancel
            </button>
          </form>
        )}
        {failed && (
          <>
            <LoadFailed>Could not read the list of clients again.</LoadFailed>
            {/* Not LoadFailed's retry: that one sends the focus to the page's heading, out of the
              picker. A list is shown, so the focus stays with it. */}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                focusOn("select");
                read();
              }}
            >
              Read the list again
            </button>
          </>
        )}
        {message !== null && <p role="alert">{message}</p>}
      </div>
    </div>
  );
}
