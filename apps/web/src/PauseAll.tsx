import {
  type SyntheticEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isDefiniteRefusal } from "./api.js";
import { useOffline } from "./offline.js";
import {
  type AccountApi,
  type ApiKey,
  type KillSwitchStatus,
  listAllApiKeys,
} from "./planned-account.js";
import { Button, buttonClass } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import { Sheet } from "./ui/Sheet.js";
import { Time } from "./ui/Time.js";

type Api = Pick<AccountApi, "getKillSwitch" | "setKillSwitch" | "listApiKeys">;

/** Sent by any screen that changed a kill switch, so the bar and the banner read it again. */
export const KILL_SWITCH_CHANGED = "levyrail:kill-switch-changed";
export function killSwitchChanged(): void {
  window.dispatchEvent(new Event(KILL_SWITCH_CHANGED));
}

const UNKNOWN =
  "No clear answer arrived, so the agents may or may not be paused. The state shown is what the server has now.";

/**
 * IA v2 (brief 7857064738 §3, C12's map): "Pause all agents" in the top bar on every page, and a
 * red banner on every page while the org's kill switch is on, with "Resume". Both use the kill
 * switch API as it is (api-spec §4.6: `scope: "org"`, a reason a person can read). The state is
 * read when the page changes and after any switch changes; until it is read, no banner is shown
 * and nothing claims the agents run or stop. The caller keys this by org and user.
 */
export function usePauseAll(api: Api, path: string, who: string | null) {
  const offline = useOffline();
  // Every answer is kept with the session it was read under: another org or user never sees it.
  // `refused`: the API said no to the read (a locked org, a missing permission). Then the bar
  // offers no switch at all, since the API would refuse it too. Any other failure keeps the last
  // state read for this session: a lost read never turns "paused" into "running".
  const [read_, setRead] = useState<{
    who: string;
    value: KillSwitchStatus | null;
    refused: boolean;
  } | null>(null);
  const mine = read_ !== null && read_.who === who ? read_ : null;
  const status = mine?.value ?? null;
  const refused = mine?.refused === true;
  // The confirm sheet belongs to the session that opened it; it is not drawn under another.
  const [asking_, setAsking] = useState<{ who: string; turnTo: "on" | "off" } | null>(null);
  const asking = asking_ !== null && asking_.who === who ? asking_.turnTo : null;
  const barButton = useRef<HTMLButtonElement>(null);
  const statusLine = useRef<HTMLParagraphElement>(null);
  // Set when the confirmation closes: the focus goes back to the bar's button (or, without it, the
  // banner's status line). Not at once: the modal dialog is still open then, and the browser
  // ignores focus() outside it, so the focus fell to <body> when the dialog left the page. The
  // layout effect below runs after the commit that removed it. After a change (`read`: the answer
  // shown at close) the focus is checked again until the next answer has redrawn the bar.
  const focusBack = useRef<{ changed: boolean; read: unknown } | null>(null);
  // Only the newest read may answer: an older one (another page, before a change) is dropped.
  const latest = useRef(0);
  const read = useCallback(() => {
    if (who === null) return;
    const n = ++latest.current;
    api.getKillSwitch().then(
      (value) => {
        if (n === latest.current) setRead({ who, value, refused: false });
      },
      (err: unknown) => {
        if (n !== latest.current) return;
        const refusedNow = isDefiniteRefusal(err);
        setRead((was) =>
          refusedNow
            ? { who, value: null, refused: true }
            : was !== null && was.who === who
              ? { ...was, refused: false }
              : { who, value: null, refused: false },
        );
      },
    );
  }, [api, who]);
  useEffect(() => {
    read();
    return () => {
      latest.current++; // a session or page left: its read no longer answers
    };
  }, [read, path]);
  useEffect(() => {
    const again = () => {
      read();
    };
    window.addEventListener(KILL_SWITCH_CHANGED, again);
    return () => {
      window.removeEventListener(KILL_SWITCH_CHANGED, again);
    };
  }, [read]);
  useLayoutEffect(() => {
    const back = focusBack.current;
    if (back === null || asking_ !== null) return;
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected) {
      const target = barButton.current ?? statusLine.current;
      target?.focus();
    }
    if (!back.changed || read_ !== back.read) focusBack.current = null; // the new state is drawn
  }, [asking_, read_]);
  // `settled`: the first read for this session has answered (or there is nothing to read).
  if (who === null || refused) return { button: null, banner: null, dialog: null, settled: true };
  const paused = status?.org.state === "on";
  // R6-12h (C12): "Running" is a claim about now; offline it reads "Offline". "Paused" stays.
  const unknown = offline && !paused;
  const label = paused ? "Resume agents" : "Pause all agents";
  const ask = (turnTo: "on" | "off") => {
    setAsking({ who, turnTo });
  };
  // C12's top-bar kill switch look: a danger outline; on a phone its icon only, the name kept.
  const button = (
    <button
      ref={barButton}
      type="button"
      className={`${buttonClass("danger")} lr-topbar-kill`}
      aria-haspopup="dialog"
      title={label}
      data-on={paused || undefined}
      data-offline={unknown || undefined}
      onClick={() => {
        ask(paused ? "off" : "on");
      }}
    >
      {/* The state as a word, then the act (shell.html: "the pill says the state, the button says
          the act"). The state is seen; the name stays the act, and a paused org also has the
          banner below, which says it in words. */}
      <span className="lr-topbar-state" aria-hidden="true">
        <span className="lr-topbar-state-dot" />
        {paused ? "Paused" : unknown ? "Offline" : "Running"}
      </span>
      <span className="lr-topbar-kill-label">{label}</span>
    </button>
  );
  const banner = status !== null && status.org.state === "on" && (
    <div className="lr-paused-banner">
      <Icon name="power" />
      <p role="status" ref={statusLine} tabIndex={-1}>
        All agents are paused.{" "}
        {status.org.since !== null && (
          <>
            The switch went on <Time at={status.org.since} />.{" "}
          </>
        )}
        No new action is dispatched until they are resumed.
      </p>
      <Button
        size="sm"
        icon={<Icon name="play" />}
        aria-haspopup="dialog"
        onClick={() => {
          ask("off");
        }}
      >
        Resume
      </Button>
    </div>
  );
  // The banner's Resume may be gone after a change; the bar's button stays.
  const close = (changed: boolean) => {
    focusBack.current = { changed, read: read_ };
    setAsking(null);
  };
  const dialog = asking !== null && (
    <Confirm
      key={who}
      api={api}
      turnTo={asking}
      onClose={() => {
        close(false);
      }}
      onDone={() => {
        close(true);
        killSwitchChanged();
      }}
    />
  );
  return { button, banner, dialog, settled: mine !== null };
}

function Confirm({
  api,
  turnTo,
  onClose,
  onDone,
}: {
  api: Api;
  turnTo: "on" | "off";
  onClose: () => void;
  onDone: () => void;
}) {
  const formId = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // The reason is the one thing to fill, so it takes the focus once the Sheet has opened (its
  // showModal runs in the child's effect, before this one), not the Close button (walk 11, 7).
  const reasonField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    reasonField.current?.focus();
  }, []);
  // null while counting; "failed" when the keys could not be listed (pausing still works).
  const [keys, setKeys] = useState<readonly ApiKey[] | "failed" | null>(null);
  useEffect(() => {
    if (turnTo !== "on") return;
    let live = true;
    listAllApiKeys(api).then(
      (all) => {
        if (live) setKeys(all.filter((k) => k.revoked_at === null));
      },
      () => {
        if (live) setKeys("failed");
      },
    );
    return () => {
      live = false;
    };
  }, [api, turnTo]);
  async function send(e: SyntheticEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      await api.setKillSwitch({ scope: "org", state: turnTo, reason: reason.trim() });
      onDone();
      return;
    } catch (err) {
      if (!isDefiniteRefusal(err)) {
        setMessage(UNKNOWN);
        killSwitchChanged(); // read the state again: it may have changed
      } else
        setMessage(
          err.problem.code === "validation_failed"
            ? "Give a reason a person can read (at most 500 characters)."
            : `Nothing was changed (${err.problem.code}).`,
        );
    }
    setBusy(false);
  }
  const pausing = turnTo === "on";
  const count =
    keys === null
      ? "Counting the active API keys…"
      : keys === "failed"
        ? "Could not count the active API keys. Pausing still stops every one of them."
        : keys.length === 0
          ? "No API key is active." // never "0 active API keys stop" (walk 4, finding 5)
          : keys.length === 1
            ? "1 active API key stops."
            : `${String(keys.length)} active API keys stop.`;
  return (
    <Sheet
      open
      onClose={onClose}
      title={pausing ? "Pause all agents?" : "Resume all agents?"}
      description={
        pausing
          ? "No new action of this workspace is dispatched until the agents are resumed. Tokens already issued are revoked; an action that was running may end as UNKNOWN. Pausing cannot stop a call your agent has already started."
          : "Agents may act again, within their policy and budget."
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant={pausing ? "danger" : "primary"}
            icon={<Icon name={pausing ? "power" : "play"} />}
            loading={busy}
          >
            {pausing ? "Pause all agents" : "Resume"}
          </Button>
        </>
      }
    >
      <form id={formId} className="lr-pause-form" onSubmit={(e) => void send(e)}>
        {pausing && <p aria-live="polite">{count}</p>}
        <label>
          Reason (required)
          <input
            ref={reasonField}
            value={reason}
            required
            maxLength={500}
            onChange={(e) => {
              setReason(e.target.value);
            }}
          />
        </label>
        {message !== null && <p role="alert">{message}</p>}
      </form>
    </Sheet>
  );
}
