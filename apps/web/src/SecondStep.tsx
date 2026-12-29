import { useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import { qrModules } from "./ReceiptQr.js";
import {
  inFours,
  isTotpAddress,
  readCode,
  type SecondStepApi,
  type SecondStepEnrolApi,
  type SecondStepSetup,
  type SecondStepSignInApi,
  type SecondStepStatus,
} from "./second-step.js";
import { LoadFailed, Loading } from "./PageState.js";
import { Button } from "./ui/Button.js";
import "./second-step.css";

/*
 * Customers' second step (ADR-041, draft #2853, Proposed; coordinator 8178195422 item 4): the setup
 * card, the recovery codes shown once, and the code step at sign-in. On a branch until the ADR is
 * accepted and C3's contract and C1's tables exist. Words are drafts for C9; the look is C12's.
 */

const QUIET = 4;

/**
 * The `otpauth://` address as a QR code, drawn here from the pinned encoder's module matrix (the
 * same as ReceiptQr): no image, no request to any host (ADR-041 §8: the address holds the secret).
 * Unlike ReceiptQr, the address is never put in an attribute.
 */
export function SecretQr({ url }: { url: string }) {
  if (!isTotpAddress(url)) return null;
  const { size, dark } = qrModules(url);
  const box = size + QUIET * 2;
  const parts: string[] = [];
  dark.forEach((row, r) => {
    row.forEach((on, c) => {
      if (on) parts.push(`M${String(c + QUIET)} ${String(r + QUIET)}h1v1h-1z`);
    });
  });
  return (
    <svg
      className="second-step-qr"
      viewBox={`0 0 ${String(box)} ${String(box)}`}
      role="img"
      aria-label="QR code to add Levyrail to your authenticator app"
      shapeRendering="crispEdges"
    >
      <rect width={box} height={box} fill="#fff" />
      <path d={parts.join("")} fill="#000" />
    </svg>
  );
}

/** One code field: six digits from the app, or, where `recovery` is true, a recovery code. */
function CodeForm({
  label,
  action,
  recovery,
  onCode,
}: {
  label: string;
  action: string;
  recovery: boolean;
  onCode: (code: string) => Promise<string | null>;
}) {
  const id = useId();
  const [raw, setRaw] = useState("");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    const read = readCode(raw);
    if (read === null || (read.kind === "recovery" && !recovery)) {
      setRefused(
        recovery
          ? "Enter the 6 digits from your app, or a 12-character recovery code."
          : "Enter the 6 digits from your app.",
      );
      return;
    }
    setBusy(true);
    setRefused(null);
    void onCode(read.code).then((why) => {
      setBusy(false);
      if (why !== null) {
        setRefused(why);
        setRaw("");
      }
    });
  };
  return (
    <form className="second-step-form" onSubmit={submit} noValidate>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        autoComplete="one-time-code"
        inputMode={recovery ? "text" : "numeric"}
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={recovery ? 20 : 6}
        value={raw}
        aria-invalid={refused !== null || undefined}
        onChange={(e) => {
          setRaw(e.target.value);
        }}
      />
      <Button type="submit" variant="primary" loading={busy}>
        {action}
      </Button>
      {refused !== null && <p role="alert">{refused}</p>}
    </form>
  );
}

/** A failed call, in words: a wrong code is the person's to retry; anything else is ours. */
function why(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "invalid_second_step") return "That code is not right. Try again.";
  if (code === "rate_limited") return "Too many tries for now. Wait a few minutes, then try again.";
  return "Something went wrong. Nothing was changed. Try again.";
}

/** The words when a ticket can no longer finish a sign-in. */
export const TICKET_DEAD = "This sign-in can no longer be finished. Go back and sign in again.";

/**
 * A ticket's life as the page can know it (ADR-041 §2.4, §2.7). The API answers a dead ticket
 * with the same `invalid_second_step` as a wrong code, so as not to say which; the page counts
 * the wrong answers and the time itself: past the ticket's minutes or its five tries, it says to
 * start again instead of asking for a code that can no longer work.
 */
function useTicketLife(minutes: number, now: () => number) {
  const issued = useRef(now());
  const wrong = useRef(0);
  const [dead, setDead] = useState(false);
  /** One refusal of a well-formed code: true when the ticket is now known to be dead. */
  const refused = () => {
    wrong.current += 1;
    const over = wrong.current >= 5 || now() - issued.current >= minutes * 60_000;
    if (over) setDead(true);
    return over;
  };
  return { dead, refused };
}

/** The ten recovery codes, shown once: they go away when the person says they are kept. */
export function RecoveryCodesOnce({
  codes,
  onKept,
}: {
  codes: readonly string[];
  onKept: () => void;
}) {
  return (
    <section className="second-step-codes" aria-labelledby="second-step-codes-title">
      <h3 id="second-step-codes-title">Your recovery codes</h3>
      <p>
        Each code signs you in once if you lose your phone. They are shown only now: keep them
        somewhere safe, away from this device.
      </p>
      <ol className="second-step-code-list">
        {codes.map((c) => (
          <li key={c}>
            <code>{inFours(c.replace(/-/g, ""))}</code>
          </li>
        ))}
      </ol>
      <Button variant="primary" onClick={onKept}>
        I have kept them
      </Button>
    </section>
  );
}

/** The QR, the key in fours, and the field for the app's first code (never a recovery code). */
function ScanStep({
  setup,
  action,
  onCode,
}: {
  setup: SecondStepSetup;
  action: string;
  onCode: (code: string) => Promise<string | null>;
}) {
  return (
    <>
      <p>Scan this code with your authenticator app, or type the key by hand.</p>
      <SecretQr url={setup.otpauth_url} />
      <p className="second-step-key">
        Key: <code>{inFours(setup.secret)}</code>
      </p>
      <CodeForm
        label="Code from your authenticator app"
        action={action}
        recovery={false}
        onCode={onCode}
      />
    </>
  );
}

type Card =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; status: SecondStepStatus }
  | { kind: "setup"; setup: SecondStepSetup }
  | { kind: "codes"; codes: readonly string[] };

/** The settings card: on or off, turn on with the QR, turn off, new recovery codes. */
export function SecondStepCard({ api }: { api: SecondStepApi }) {
  const [card, setCard] = useState<Card>({ kind: "loading" });
  const read = () =>
    api.status().then(
      (status) => {
        setCard({ kind: "ready", status });
      },
      () => {
        setCard({ kind: "failed" });
      },
    );
  useEffect(() => {
    void read();
  }, [api]);
  const attempt = async (call: () => Promise<void>): Promise<string | null> => {
    try {
      await call();
      return null;
    } catch (err) {
      return why(err);
    }
  };
  return (
    <section className="v3-card second-step" aria-labelledby="second-step-title">
      <h2 id="second-step-title">Two-step sign-in</h2>
      {card.kind === "loading" && <Loading />}
      {card.kind === "failed" && (
        <LoadFailed
          onRetry={() => {
            setCard({ kind: "loading" });
            void read();
          }}
        >
          Could not read whether two-step sign-in is on.
        </LoadFailed>
      )}
      {card.kind === "ready" && !card.status.enabled && (
        <>
          <p>
            After the email link or Google, Levyrail also asks for a code from an authenticator app
            on your phone.
          </p>
          <Button
            variant="primary"
            onClick={() => {
              api.setup().then(
                (setup) => {
                  setCard({ kind: "setup", setup });
                },
                () => {
                  setCard({ kind: "failed" });
                },
              );
            }}
          >
            Turn on
          </Button>
        </>
      )}
      {card.kind === "setup" && (
        <ScanStep
          setup={card.setup}
          action="Turn on"
          onCode={(code) =>
            attempt(async () => {
              const { recovery_codes } = await api.confirm(code);
              setCard({ kind: "codes", codes: recovery_codes });
            })
          }
        />
      )}
      {card.kind === "codes" && (
        <RecoveryCodesOnce
          codes={card.codes}
          onKept={() => {
            setCard({ kind: "loading" });
            void read();
          }}
        />
      )}
      {card.kind === "ready" && card.status.enabled && (
        <>
          <p>On. {String(card.status.recovery_codes_left)} of 10 recovery codes left.</p>
          <CodeForm
            label="Code to make new recovery codes"
            action="New recovery codes"
            recovery
            onCode={(code) =>
              attempt(async () => {
                const { recovery_codes } = await api.newRecoveryCodes(code);
                setCard({ kind: "codes", codes: recovery_codes });
              })
            }
          />
          <CodeForm
            label="Code to turn two-step sign-in off"
            action="Turn off"
            recovery
            onCode={(code) =>
              attempt(async () => {
                await api.disable(code);
                setCard({ kind: "loading" });
                await read();
              })
            }
          />
        </>
      )}
    </section>
  );
}

/**
 * The code step at sign-in (ADR-041 §2.4): the ticket stays in memory, never in the address.
 * One field takes the app's six digits or a recovery code.
 */
export function SecondStepPrompt({
  api,
  ticket,
  onSignedIn,
  now = Date.now,
}: {
  api: SecondStepSignInApi;
  ticket: string;
  onSignedIn: () => void;
  now?: () => number;
}) {
  const life = useTicketLife(5, now);
  return (
    <section className="v3-card second-step" aria-labelledby="second-step-prompt-title">
      <h1 id="second-step-prompt-title">One more step</h1>
      {life.dead ? (
        <p role="alert">{TICKET_DEAD}</p>
      ) : (
        <>
          <p>Enter the code from your authenticator app. Lost your phone? Use a recovery code.</p>
          <CodeForm
            label="Code from your app, or a recovery code"
            action="Sign in"
            recovery
            onCode={async (code) => {
              try {
                await api.verify(ticket, code);
                onSignedIn();
                return null;
              } catch (err) {
                const c = (err as { code?: unknown } | null)?.code;
                if (c === "invalid_second_step" && life.refused()) return null;
                return why(err);
              }
            }}
          />
        </>
      )}
    </section>
  );
}

type Enrol =
  | { kind: "loading" }
  | { kind: "expired" }
  | { kind: "scan"; setup: SecondStepSetup }
  | { kind: "codes"; codes: readonly string[] };

/**
 * The account requires the step and this person has none (ADR-041 §2.7): the first step answered
 * `second_step: "setup"` and a setup ticket (memory only, 15 minutes). The session exists only
 * once `confirm` succeeds; the person sees the recovery codes before going on.
 */
export function SecondStepEnrol({
  api,
  ticket,
  onSignedIn,
  now = Date.now,
}: {
  api: SecondStepEnrolApi;
  ticket: string;
  onSignedIn: () => void;
  now?: () => number;
}) {
  const [step, setStep] = useState<Enrol>({ kind: "loading" });
  const life = useTicketLife(15, now);
  useEffect(() => {
    let live = true;
    api.setup(ticket).then(
      (setup) => {
        if (live) setStep({ kind: "scan", setup });
      },
      () => {
        if (live) setStep({ kind: "expired" });
      },
    );
    return () => {
      live = false;
    };
  }, [api, ticket]);
  return (
    <section className="v3-card second-step" aria-labelledby="second-step-enrol-title">
      <h1 id="second-step-enrol-title">Set up two-step sign-in</h1>
      {step.kind === "loading" && <Loading />}
      {(step.kind === "expired" || (step.kind === "scan" && life.dead)) && (
        <p role="alert">{TICKET_DEAD}</p>
      )}
      {step.kind === "scan" && !life.dead && (
        <>
          <p>Your account asks everyone to use an authenticator app when they sign in.</p>
          <ScanStep
            setup={step.setup}
            action="Turn on and sign in"
            onCode={async (code) => {
              try {
                const { recovery_codes } = await api.confirm(ticket, code);
                setStep({ kind: "codes", codes: recovery_codes });
                return null;
              } catch (err) {
                const c = (err as { code?: unknown } | null)?.code;
                if (c === "invalid_second_step" && life.refused()) return null;
                return why(err);
              }
            }}
          />
        </>
      )}
      {step.kind === "codes" && <RecoveryCodesOnce codes={step.codes} onKept={onSignedIn} />}
    </section>
  );
}
