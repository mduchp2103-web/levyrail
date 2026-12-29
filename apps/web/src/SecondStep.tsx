import { useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { qrModules } from "./ReceiptQr.js";
import { rateLimitedLine } from "./rate-limited.js";
import { setLeaveCheck } from "./router.js";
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
import { Button } from "./ui/Button.js";
import "./second-step.css";

/*
 * Customers' second step (ADR-041, draft #2853, Proposed; coordinator 8178195422 item 4): the setup
 * card, the recovery codes shown once, and the code step at sign-in. On a branch until the ADR is
 * accepted and C3's contract and C1's tables exist. Words are drafts for C9; the look is C12's.
 * When wired: `SESSION_ASK` in api.ts must take `second-step/verify` and `confirm` with a ticket,
 * which answer with a session as the first step's verify does.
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

/** The problem code of a failed call, or undefined when it is no answer of the API. */
function problemCode(err: unknown): string | undefined {
  return err instanceof ApiProblem ? err.problem.code : undefined;
}

/**
 * A failed call, in words. A wrong code is the person's to retry; a `429` says how long to wait;
 * "nothing was changed" only when the server itself refused (a definite 4xx). A lost answer may
 * have changed something: `lost` says what to do then.
 */
function why(
  err: unknown,
  lost = "We could not tell whether that worked. Reload the page.",
): string {
  const code = problemCode(err);
  if (code === "invalid_second_step") return "That code is not right. Try again.";
  if (code === "second_step_required")
    return "Your account requires two-step sign-in, so it cannot be turned off.";
  const limited = rateLimitedLine(err);
  if (limited !== null) return limited;
  if (isDefiniteRefusal(err)) return "That did not work. Nothing was changed. Try again.";
  return lost;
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
    void onCode(read.code).then((answer) => {
      // A code that worked keeps the form busy: the screen moves on, and a second press must not
      // send a used code and say "not right" to someone who is through.
      if (answer === null) return;
      setBusy(false);
      setRefused(answer);
      setRaw("");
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
        // Room for a pasted "123 456" or "ABCD-EFGH-2345"; readCode takes out spaces and dashes.
        maxLength={recovery ? 20 : 9}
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

/** The words when a ticket can no longer finish a sign-in. */
export const TICKET_DEAD =
  "This sign-in can no longer be finished: it is too old, or had too many wrong codes. Sign in again.";

/** The question before leaving while recovery codes are on the page. */
export const CODES_LEAVE_QUESTION =
  "Your recovery codes are shown only now. If you leave, they cannot be shown again. Leave anyway?";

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

/** A dead ticket: the sentence, and the way back to the first step. */
function TicketDead({ onRestart }: { onRestart: () => void }) {
  return (
    <>
      <p role="alert">{TICKET_DEAD}</p>
      <Button variant="primary" onClick={onRestart}>
        Sign in again
      </Button>
    </>
  );
}

/**
 * The ten recovery codes, shown once: they go away only when the person says they are kept, and
 * leaving the page before that asks first (as a new API key does).
 */
export function RecoveryCodesOnce({
  codes,
  onKept,
  confirmLeave = (question: string) => window.confirm(question),
}: {
  codes: readonly string[];
  onKept: () => void;
  confirmLeave?: (question: string) => boolean;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
    setLeaveCheck(() => confirmLeave(CODES_LEAVE_QUESTION));
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      setLeaveCheck(null);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [confirmLeave]);
  return (
    <section className="second-step-codes" aria-labelledby="second-step-codes-title">
      <h3 id="second-step-codes-title" ref={title} tabIndex={-1}>
        Your recovery codes
      </h3>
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
  const lead = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    lead.current?.focus();
  }, []);
  return (
    <>
      <p ref={lead} tabIndex={-1}>
        Scan this code with your authenticator app, or type the key by hand.
      </p>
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
  | { kind: "ready"; status: SecondStepStatus; note?: string | undefined }
  | { kind: "setup"; setup: SecondStepSetup }
  | { kind: "codes"; codes: readonly string[] };

/** The settings card: on or off, turn on with the QR, a new phone, turn off, new recovery codes. */
export function SecondStepCard({ api }: { api: SecondStepApi }) {
  const [card, setCard] = useState<Card>({ kind: "loading" });
  const [starting, setStarting] = useState(false);
  const [startFailed, setStartFailed] = useState<string | null>(null);
  // Only the latest read may set the card, and never over a set-up or codes on the page.
  const latest = useRef(0);
  const holding = useRef(false);
  holding.current = card.kind === "setup" || card.kind === "codes";
  const read = (note?: string) => {
    const mine = ++latest.current;
    return api.status().then(
      (status) => {
        if (mine === latest.current && !holding.current) setCard({ kind: "ready", status, note });
      },
      () => {
        if (mine === latest.current && !holding.current) setCard({ kind: "failed" });
      },
    );
  };
  useEffect(() => {
    void read();
    // One read per api (`read` is new on every render and only reads).
  }, [api]);
  const show = (next: Card) => {
    holding.current = next.kind === "setup" || next.kind === "codes";
    setCard(next);
  };
  const turnOn = () => {
    if (starting) return;
    setStarting(true);
    setStartFailed(null);
    api.setup().then(
      (setup) => {
        setStarting(false);
        show({ kind: "setup", setup });
      },
      (err: unknown) => {
        setStarting(false);
        setStartFailed(why(err, "Could not start the setup. Try again."));
      },
    );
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
      {card.kind === "ready" && card.note !== undefined && <p role="status">{card.note}</p>}
      {card.kind === "ready" && !card.status.enabled && (
        <>
          <p>
            After you sign in, with the email link, a code, Google or GitHub, Levyrail also asks for
            a code from an authenticator app on your phone.
          </p>
          <Button variant="primary" loading={starting} onClick={turnOn}>
            Turn on
          </Button>
          {startFailed !== null && <p role="alert">{startFailed}</p>}
        </>
      )}
      {card.kind === "setup" && (
        <ScanStep
          setup={card.setup}
          action="Turn on"
          onCode={async (code) => {
            try {
              const { recovery_codes } = await api.confirm(code);
              show({ kind: "codes", codes: recovery_codes });
              return null;
            } catch (err) {
              return why(err);
            }
          }}
        />
      )}
      {card.kind === "codes" && (
        <RecoveryCodesOnce
          codes={card.codes}
          onKept={() => {
            show({ kind: "loading" });
            void read();
          }}
        />
      )}
      {card.kind === "ready" && card.status.enabled && (
        <>
          <p>On. {String(card.status.recovery_codes_left)} of 10 recovery codes left.</p>
          <CodeForm
            label="Code to move to a new phone"
            action="Use a new phone"
            recovery
            onCode={async (code) => {
              try {
                show({ kind: "setup", setup: await api.setup(code) });
                return null;
              } catch (err) {
                return why(err);
              }
            }}
          />
          <CodeForm
            label="Code to make new recovery codes"
            action="New recovery codes"
            recovery
            onCode={async (code) => {
              try {
                const { recovery_codes } = await api.newRecoveryCodes(code);
                show({ kind: "codes", codes: recovery_codes });
                return null;
              } catch (err) {
                // The new set may exist and the old one be void: say so, never "nothing changed".
                return why(
                  err,
                  "We could not tell whether a new set was made. Your old codes may no longer work: make a new set.",
                );
              }
            }}
          />
          <CodeForm
            label="Code to turn two-step sign-in off"
            action="Turn off"
            recovery
            onCode={async (code) => {
              try {
                await api.disable(code);
                show({ kind: "loading" });
                await read();
                return null;
              } catch (err) {
                if (isDefiniteRefusal(err) || rateLimitedLine(err) !== null) return why(err);
                // A lost answer: read what is true now, and say we did not know.
                show({ kind: "loading" });
                await read("We could not tell whether that worked. This is how it is now.");
                return null;
              }
            }}
          />
        </>
      )}
    </section>
  );
}

/**
 * The code step at sign-in (ADR-041 §2.4): the ticket stays in memory, never in the address.
 * One field takes the app's six digits or a recovery code. An answer that comes after the person
 * left the step signs nobody in.
 */
export function SecondStepPrompt({
  api,
  ticket,
  onSignedIn,
  onRestart,
  now = Date.now,
}: {
  api: SecondStepSignInApi;
  ticket: string;
  onSignedIn: () => void;
  onRestart: () => void;
  now?: () => number;
}) {
  const life = useTicketLife(5, now);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  return (
    <section className="v3-card second-step" aria-labelledby="second-step-prompt-title">
      <h1 id="second-step-prompt-title">One more step</h1>
      {life.dead ? (
        <TicketDead onRestart={onRestart} />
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
                if (here.current) onSignedIn();
                return null;
              } catch (err) {
                if (problemCode(err) === "invalid_second_step" && life.refused()) return null;
                return why(err, "Could not reach Levyrail. Try again.");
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
  | { kind: "dead" }
  | { kind: "failed"; why: string }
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
  onRestart,
  now = Date.now,
}: {
  api: SecondStepEnrolApi;
  ticket: string;
  onSignedIn: () => void;
  onRestart: () => void;
  now?: () => number;
}) {
  const [step, setStep] = useState<Enrol>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const life = useTicketLife(15, now);
  useEffect(() => {
    let live = true;
    api.setup(ticket).then(
      (setup) => {
        if (live) setStep({ kind: "scan", setup });
      },
      (err: unknown) => {
        if (!live) return;
        // Only the API's refusal of the ticket means it is dead; anything else may pass.
        if (problemCode(err) === "invalid_second_step") setStep({ kind: "dead" });
        else setStep({ kind: "failed", why: why(err, "Could not reach Levyrail.") });
      },
    );
    return () => {
      live = false;
    };
  }, [api, ticket, attempt]);
  const dead = step.kind === "dead" || (step.kind === "scan" && life.dead);
  return (
    <section className="v3-card second-step" aria-labelledby="second-step-enrol-title">
      <h1 id="second-step-enrol-title">Set up two-step sign-in</h1>
      {step.kind === "loading" && <Loading />}
      {dead && <TicketDead onRestart={onRestart} />}
      {step.kind === "failed" && (
        <LoadFailed
          onRetry={() => {
            setStep({ kind: "loading" });
            setAttempt((n) => n + 1);
          }}
        >
          {step.why}
        </LoadFailed>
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
                if (problemCode(err) === "invalid_second_step" && life.refused()) return null;
                return why(err, "Could not reach Levyrail. Try again.");
              }
            }}
          />
        </>
      )}
      {step.kind === "codes" && <RecoveryCodesOnce codes={step.codes} onKept={onSignedIn} />}
    </section>
  );
}
