import { useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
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
  const [clients, setClients] = useState<readonly Client[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const key = useRef<string | null>(null);
  const reads = useRef(0);

  const read = () => {
    const mine = ++reads.current;
    setFailed(false);
    api.listClients().then(
      (list) => {
        if (mine === reads.current) setClients(list);
      },
      () => {
        if (mine === reads.current) setFailed(true);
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
      if (!isDefiniteRefusal(err)) {
        setMessage(
          "No usable answer arrived, so it is not known whether the client changed. The page now shows the client the session is in.",
        );
        onUnknown();
      } else if (err.problem.code === "not_found") {
        setMessage("That client is no longer available.");
        read();
      } else if (err.problem.code === "rate_limited") {
        setMessage(
          afterAdd
            ? "The client was added, but too many changes were made for now. Choose it later."
            : "Too many changes for now. Try again later.",
        );
        if (afterAdd) read();
      } else if (err.problem.code !== "account_locked") {
        // A lock is shown by the app itself. Anything else was refused and changed nothing.
        setMessage(`The client was not changed (${err.problem.code}).`);
        if (afterAdd) read();
      }
    }
    setBusy(false);
  }

  async function add() {
    key.current ??= newKey();
    setBusy(true);
    setMessage(null);
    try {
      const created = await api.addClient(name, key.current);
      key.current = null;
      setAdding(false);
      setName("");
      await switchTo(created.id, true);
      return;
    } catch (err) {
      if (!isDefiniteRefusal(err)) {
        // The client may exist: the same key on the next try adds no second one.
        setMessage(
          "No usable answer arrived, so it is not known whether the client was added. Adding it again is safe.",
        );
      } else {
        const { code } = err.problem;
        if (code === "client_limit_reached")
          setMessage("You have reached the number of clients of the free plan.");
        else if (code === "rate_limited") setMessage("Too many changes for now. Try again later.");
        else if (code === "validation_failed")
          setMessage("The name must be 1 to 80 characters, on one line.");
        else if (code === "idempotency_key_mismatch")
          setMessage(
            "A client may already have been added under the earlier name: check the list before adding another.",
          );
        else if (code !== "account_locked") setMessage(`The client was not added (${code}).`);
        // Refused: nothing was added, so a new name may use a new key.
        key.current = null;
        if (code === "idempotency_key_mismatch") read();
      }
    }
    setBusy(false);
  }

  const toggle = (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => {
        setOpen(!open);
        setMessage(null);
        if (!open && clients === null) read(); // read once, when first opened
      }}
    >
      Clients
    </button>
  );
  if (!open) return <div className="client-picker">{toggle}</div>;
  if (clients === null)
    return (
      <div className="client-picker">
        {toggle}
        {failed ? (
          <LoadFailed onRetry={read}>Could not load the clients.</LoadFailed>
        ) : (
          <Loading>Loading the clients…</Loading>
        )}
      </div>
    );
  return (
    <div className="client-picker">
      {toggle}
      {clients.length > 1 && (
        <label>
          Client
          <select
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
          type="button"
          disabled={busy}
          onClick={() => {
            setAdding(true);
            setMessage(null);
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
              setName("");
              key.current = null;
            }}
          >
            Cancel
          </button>
        </form>
      )}
      {message !== null && <p role="alert">{message}</p>}
    </div>
  );
}
