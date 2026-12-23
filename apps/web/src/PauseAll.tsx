import { type SyntheticEvent, useCallback, useEffect, useId, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import {
  type AccountApi,
  type ApiKey,
  type KillSwitchStatus,
  listAllApiKeys,
} from "./planned-account.js";
import { Button } from "./ui/Button.js";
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
  // The state is kept with the session it was read under: another org or user never sees it.
  // `refused`: the API said no to the read (a locked org, a missing permission). Then the bar
  // offers no switch at all, since the API would refuse it too; any other failure keeps it.
  const [read_, setRead] = useState<{
    who: string;
    value: KillSwitchStatus | null;
    refused: boolean;
  } | null>(null);
  const status = read_ !== null && read_.who === who ? read_.value : null;
  const refused = read_ !== null && read_.who === who && read_.refused;
  const [asking, setAsking] = useState<"on" | "off" | null>(null);
  const read = useCallback(() => {
    if (who === null) return undefined;
    let live = true;
    api.getKillSwitch().then(
      (value) => {
        if (live) setRead({ who, value, refused: false });
      },
      (err: unknown) => {
        if (live) setRead({ who, value: null, refused: isDefiniteRefusal(err) });
      },
    );
    return () => {
      live = false;
    };
  }, [api, who]);
  useEffect(() => read(), [read, path]);
  useEffect(() => {
    const again = () => {
      read();
    };
    window.addEventListener(KILL_SWITCH_CHANGED, again);
    return () => {
      window.removeEventListener(KILL_SWITCH_CHANGED, again);
    };
  }, [read]);
  if (who === null || refused) return { button: null, banner: null, dialog: null };
  const paused = status?.org.state === "on";
  const button = (
    <Button
      variant="danger"
      size="sm"
      icon={<Icon name={paused ? "play" : "power"} />}
      aria-haspopup="dialog"
      onClick={() => {
        setAsking(paused ? "off" : "on");
      }}
    >
      {paused ? "Resume agents" : "Pause all agents"}
    </Button>
  );
  const banner = status !== null && status.org.state === "on" && (
    <div className="lr-paused-banner" role="status">
      <Icon name="power" />
      <p>
        All agents are paused
        {status.org.since !== null && (
          <>
            {" since "}
            <Time at={status.org.since} />
          </>
        )}
        . No new action is dispatched until they are resumed.
      </p>
      <Button
        size="sm"
        icon={<Icon name="play" />}
        aria-haspopup="dialog"
        onClick={() => {
          setAsking("off");
        }}
      >
        Resume
      </Button>
    </div>
  );
  const dialog = asking !== null && (
    <Confirm
      api={api}
      turnTo={asking}
      onClose={() => {
        setAsking(null);
      }}
      onDone={() => {
        setAsking(null);
        killSwitchChanged();
      }}
    />
  );
  return { button, banner, dialog };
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
  const [keys, setKeys] = useState<readonly ApiKey[] | null>(null);
  useEffect(() => {
    if (turnTo !== "on") return;
    let live = true;
    listAllApiKeys(api).then(
      (all) => {
        if (live) setKeys(all.filter((k) => k.revoked_at === null));
      },
      () => undefined,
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
      ? null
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
          ? "Every agent of this workspace stops: no new action is dispatched until they are resumed."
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
      <form id={formId} onSubmit={(e) => void send(e)}>
        {pausing && count !== null && <p>{count}</p>}
        <label>
          Reason
          <input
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
