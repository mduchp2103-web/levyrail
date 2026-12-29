import { useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { qrModules } from "./ReceiptQr.js";
import { rateLimitedLine } from "./rate-limited.js";
import { saveFile } from "./report-export.js";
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
import { Badge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import "./second-step.css";

/*
 * Customers' second step (ADR-041, draft #2853, Proposed; coordinator 8178195422 item 4): the setup
 * card, the recovery codes shown once, and the code step at sign-in. On a branch until the ADR is
 * accepted and C3's contract and C1's tables exist. Words are drafts for C9; the look is C12's
 * (docs/design/two-step/ on C12's branch).
 *
 * Left for the wiring: `SESSION_ASK` in api.ts must take `second-step/verify` and `confirm` with a
 * ticket (they answer with a session as the first step's verify does); the set-up and codes views
 * replace their history entry; a newer sign-in in another tab tells this one (BroadcastChannel);
 * the banner of the 15 minutes after a recovery sign-in needs `second_step_via` on the session.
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

/** A refusal in words, and how long the button waits when the API said (`Retry-After`). */
export interface Refusal {
  readonly text: string;
  readonly waitSeconds?: number;
}

export const WRONG_CODE = "That code is not right. Try again.";

/** C9's line for a 429: whole minutes, rounded up; "1 minute" for one. */
export function waitLine(seconds: number | undefined): string {
  if (seconds === undefined || seconds <= 0)
    return "Too many tries. Wait a few minutes, then try again.";
  const n = Math.ceil(seconds / 60);
  return `Too many tries. Wait ${n === 1 ? "1 minute" : `${String(n)} minutes`}, then try again.`;
}

/**
 * C9's line for a `429` at sign-in while the ticket can still take a code: app codes are capped,
 * a recovery code is not (ADR-041 §2.4 point 9), so the button is not held.
 */
export function appCodesWaitLine(seconds: number | undefined): string {
  const n = seconds !== undefined && seconds > 0 ? Math.ceil(seconds / 60) : undefined;
  const wait = n === undefined ? "a few minutes" : n === 1 ? "1 minute" : `${String(n)} minutes`;
  return `Too many tries with app codes. Wait ${wait}, or use a recovery code now.`;
}

/** Sessions too old to change the step (ADR-041 §2.3: only within minutes of a sign-in). */
export const SIGN_IN_AGAIN = "Sign in again to turn this on.";

/**
 * A failed call, in words. A wrong code is the person's to retry; a `429` says how long to wait;
 * "nothing was changed" only when the server itself refused (a definite 4xx). A lost answer may
 * have changed something: `lost` says what to do then.
 */
function why(
  err: unknown,
  lost = "We could not tell whether that worked. Reload the page.",
): Refusal {
  const code = problemCode(err);
  if (code === "invalid_second_step") return { text: WRONG_CODE };
  if (code === "second_step_required")
    return { text: "Your account requires two-step sign-in, so it cannot be turned off." };
  if (code === "sign_in_again") return { text: SIGN_IN_AGAIN };
  if (rateLimitedLine(err) !== null) {
    const s = err instanceof ApiProblem ? err.problem.retryAfterSeconds : undefined;
    return s !== undefined && s > 0
      ? { text: waitLine(s), waitSeconds: s }
      : { text: waitLine(undefined) };
  }
  if (isDefiniteRefusal(err)) return { text: "That did not work. Nothing was changed. Try again." };
  return { text: lost };
}

/**
 * One code field. `kinds` "app" takes the app's six digits only; "both" opens on the app's code (a
 * number pad on a phone) and switches to a recovery code on request.
 */
function CodeForm({
  label,
  action,
  kinds,
  onCode,
}: {
  label: string;
  action: string;
  kinds: "app" | "both";
  onCode: (code: string) => Promise<Refusal | null>;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  const field = useRef<HTMLInputElement>(null);
  const [recovery, setRecovery] = useState(false);
  const [raw, setRaw] = useState("");
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy || held) return;
    const read = readCode(raw);
    if (read === null || (read.kind === "recovery" && !recovery)) {
      setRefused(
        recovery ? "Enter a 12-character recovery code." : "Enter the 6 digits from your app.",
      );
      field.current?.focus();
      return;
    }
    setBusy(true);
    setRefused(null);
    void onCode(read.code).then((answer) => {
      // A code that worked keeps the form busy: the screen moves on, and a second press must not
      // send a used code and say "not right" to someone who is through.
      if (answer === null) return;
      setBusy(false);
      setRefused(answer.text);
      setRaw("");
      field.current?.focus();
      if (answer.waitSeconds !== undefined) {
        setHeld(true);
        window.setTimeout(() => {
          setHeld(false);
        }, answer.waitSeconds * 1000);
      }
    });
  };
  return (
    <form className="second-step-form" onSubmit={submit} noValidate>
      <label htmlFor={id}>{recovery ? "Recovery code" : label}</label>
      <input
        id={id}
        ref={field}
        autoComplete="one-time-code"
        inputMode={recovery ? "text" : "numeric"}
        autoCapitalize="characters"
        spellCheck={false}
        // Room for a pasted "123 456" or "ABCD-EFGH-2345"; readCode takes out spaces and dashes.
        maxLength={recovery ? 20 : 8}
        value={raw}
        aria-invalid={refused !== null || undefined}
        aria-describedby={refused !== null ? errorId : undefined}
        onChange={(e) => {
          setRaw(e.target.value);
        }}
      />
      <Button type="submit" variant="primary" loading={busy} disabled={held}>
        {action}
      </Button>
      {kinds === "both" && (
        <button
          type="button"
          className="lr-link second-step-switch"
          onClick={() => {
            setRecovery((r) => !r);
            setRaw("");
            setRefused(null);
            field.current?.focus();
          }}
        >
          {recovery ? "Use the code from your app instead" : "Use a recovery code instead"}
        </button>
      )}
      {refused !== null && (
        <p role="alert" id={errorId}>
          {refused}
        </p>
      )}
    </form>
  );
}

/** The words when a ticket can no longer finish a sign-in. */
export const TICKET_DEAD = "This sign-in has expired. Sign in again.";

/** A lost answer while signing in: it may have worked, so a retry could only say "not right". */
export const SIGN_IN_LOST = "We could not tell if that worked. Sign in again.";

/** A refused setup start: nothing is stored before `confirm` (C9 S3). */
export const SETUP_FAILED = "Could not start the setup. Nothing was changed. Try again.";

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
  /** True, and the ticket dead, when its minutes are over (whatever the answer said). */
  const timedOut = () => {
    const over = now() - issued.current >= minutes * 60_000;
    if (over) setDead(true);
    return over;
  };
  return { dead, refused, timedOut };
}

/** A dead ticket: the sentence, and the way back to the first step. */
function TicketDead({ onRestart }: { onRestart: () => void }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    line.current?.focus();
  }, []);
  return (
    <>
      <p role="alert" ref={line} tabIndex={-1}>
        {TICKET_DEAD}
      </p>
      <Button variant="primary" onClick={onRestart}>
        Sign in again
      </Button>
    </>
  );
}

/** The codes as a text file a person can keep: one code a line, nothing else of the account. */
export function codesText(codes: readonly string[]): string {
  return `Levyrail recovery codes. Each signs you in once.\n\n${codes.join("\n")}\n`;
}

const askBeforeLeaving = (question: string) => window.confirm(question);
const saveCodes = (text: string) => {
  saveFile(new Blob([text], { type: "text/plain" }), "levyrail-recovery-codes.txt");
};
// Without a clipboard (an old browser, or no secure context) the copy fails in words, not a throw.
const copyText = (text: string): Promise<void> =>
  typeof (navigator as { clipboard?: Clipboard }).clipboard?.writeText === "function"
    ? navigator.clipboard.writeText(text)
    : Promise.reject(new Error("no clipboard"));

/**
 * The ten recovery codes, shown once: they go away only when the person says they are kept, and
 * leaving the page before that asks first (as a new API key does). Copy and download keep them
 * without writing them down; download is the one that works on a phone.
 */
export function RecoveryCodesOnce({
  codes,
  onKept,
  confirmLeave = askBeforeLeaving,
  save = saveCodes,
  copy = copyText,
}: {
  codes: readonly string[];
  onKept: () => void;
  confirmLeave?: (question: string) => boolean;
  save?: (text: string) => void;
  copy?: (text: string) => Promise<void>;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Focus once, when the codes appear; never again at a parent's render.
  useEffect(() => {
    title.current?.focus();
  }, []);
  useEffect(() => {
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
  const text = codesText(codes);
  return (
    <section className="second-step-codes" aria-labelledby="second-step-codes-title">
      <h3 id="second-step-codes-title" ref={title} tabIndex={-1}>
        Your recovery codes
      </h3>
      <p>
        Each code signs you in once if you lose your phone. They are shown only now: keep them
        somewhere safe, away from this device.
      </p>
      <ul className="second-step-code-list">
        {codes.map((c) => (
          <li key={c}>
            <code>{inFours(c.replace(/-/g, ""))}</code>
          </li>
        ))}
      </ul>
      <div className="second-step-code-actions">
        <Button
          onClick={() => {
            copy(text).then(
              () => {
                setCopied("Copied.");
              },
              () => {
                setCopied("Could not copy. Download them instead.");
              },
            );
          }}
        >
          Copy all
        </Button>
        <Button
          onClick={() => {
            save(text);
          }}
        >
          Download as text
        </Button>
      </div>
      {copied !== null && <p role="status">{copied}</p>}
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
  onCode: (code: string) => Promise<Refusal | null>;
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
        kinds="app"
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

type OnAction = "phone" | "codes" | "off";

/** The settings card: on or off, turn on with the QR, a new phone, new recovery codes, turn off. */
export function SecondStepCard({
  api,
  onSignInAgain,
}: {
  api: SecondStepApi;
  /** To the first step, when the session is too old to change the step (`sign_in_again`). */
  onSignInAgain?: () => void;
}) {
  // One request at a time: while one is open the card's actions are off, so new codes can never
  // arrive unseen behind another action (C14 8179191871 point 2).
  const [pending, setPending] = useState(false);
  const [needSignIn, setNeedSignIn] = useState(false);
  const track = async (f: () => Promise<Refusal | null>): Promise<Refusal | null> => {
    setPending(true);
    try {
      const answer = await f();
      if (answer?.text === SIGN_IN_AGAIN) setNeedSignIn(true);
      return answer;
    } finally {
      setPending(false);
    }
  };
  const [card, setCard] = useState<Card>({ kind: "loading" });
  const [open, setOpen] = useState<OnAction | null>(null);
  const [starting, setStarting] = useState(false);
  const [startFailed, setStartFailed] = useState<string | null>(null);
  // Only the latest read may set the card, and never over a set-up or codes on the page.
  const latest = useRef(0);
  const holding = useRef(false);
  holding.current = card.kind === "setup" || card.kind === "codes";
  const readRef = useRef<() => Promise<void>>(() => Promise.resolve());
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
  readRef.current = read;
  useEffect(() => {
    void read();
    // One read per api (`read` is new on every render and only reads).
  }, [api]);
  // One action at a time: an answer for an action the person has since left does nothing.
  const action = useRef(0);
  const begin = () => ++action.current;
  const current = (mine: number) => mine === action.current && !holding.current;
  const show = (next: Card) => {
    holding.current = next.kind === "setup" || next.kind === "codes";
    setOpen(null);
    setCard(next);
  };
  // Leaving the page drops the secret and the codes from memory, so Back (or the back-forward
  // cache) on a shared computer shows none of them again.
  useEffect(() => {
    const drop = () => {
      if (!holding.current) return;
      holding.current = false;
      setCard({ kind: "loading" });
    };
    // Back to a page from the back-forward cache: read again instead of "Loading…" for ever.
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) void readRef.current();
    };
    window.addEventListener("pagehide", drop);
    window.addEventListener("pageshow", back);
    return () => {
      window.removeEventListener("pagehide", drop);
      window.removeEventListener("pageshow", back);
    };
  }, []);
  const startRefusal = (err: unknown): string => {
    if (problemCode(err) === "sign_in_again") {
      setNeedSignIn(true);
      return SIGN_IN_AGAIN;
    }
    if (rateLimitedLine(err) !== null)
      return waitLine(err instanceof ApiProblem ? err.problem.retryAfterSeconds : undefined);
    return SETUP_FAILED;
  };
  // A new phone: first without a code (the 15 minutes after a recovery sign-in need none,
  // ADR-041 §2.3); a definite refusal means a code is needed, and the field opens.
  const newPhone = () => {
    if (pending) return;
    setStartFailed(null);
    const mine = begin();
    setPending(true);
    api.setup().then(
      (setup) => {
        setPending(false);
        if (current(mine)) show({ kind: "setup", setup });
      },
      (err: unknown) => {
        setPending(false);
        if (!current(mine)) return;
        const code = problemCode(err);
        if (isDefiniteRefusal(err) && code !== "sign_in_again" && rateLimitedLine(err) === null)
          setOpen("phone");
        else setStartFailed(startRefusal(err));
      },
    );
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
        setStartFailed(startRefusal(err));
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
            <Badge>Off</Badge>
          </p>
          <p>
            After you sign in, with an email link or code, Google or GitHub, Levyrail also asks for
            a six-digit code from an authenticator app on your phone.
          </p>
          <Button variant="primary" loading={starting} onClick={turnOn}>
            Turn on
          </Button>
          {startFailed !== null && <p role="alert">{startFailed}</p>}
        </>
      )}
      {needSignIn && onSignInAgain !== undefined && (
        <Button variant="primary" onClick={onSignInAgain}>
          Sign in again
        </Button>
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
              return why(
                err,
                "We could not tell whether it was turned on. Reload the page, then make new recovery codes.",
              );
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
          <dl className="second-step-state">
            <dt>Status</dt>
            <dd>
              <Badge tone="success">On</Badge>
            </dd>
            <dt>Recovery codes left</dt>
            <dd>{card.status.recovery_codes_left} of 10</dd>
          </dl>
          <div className="second-step-actions">
            <Button
              aria-expanded={open === "phone"}
              disabled={pending}
              onClick={() => {
                if (open === "phone") setOpen(null);
                else newPhone();
              }}
            >
              Move to a new phone
            </Button>
            <Button
              aria-expanded={open === "codes"}
              disabled={pending}
              onClick={() => {
                setOpen(open === "codes" ? null : "codes");
              }}
            >
              New recovery codes
            </Button>
            <Button
              aria-expanded={open === "off"}
              disabled={pending}
              onClick={() => {
                setOpen(open === "off" ? null : "off");
              }}
            >
              Turn off
            </Button>
          </div>
          {open !== "phone" && startFailed !== null && <p role="alert">{startFailed}</p>}
          {open === "phone" && (
            <CodeForm
              label="Code from your current app"
              action="Continue"
              kinds="both"
              onCode={(code) =>
                track(async () => {
                  const mine = begin();
                  try {
                    const setup = await api.setup(code);
                    if (current(mine)) show({ kind: "setup", setup });
                    return null;
                  } catch (err) {
                    return why(err);
                  }
                })
              }
            />
          )}
          {open === "codes" && (
            <CodeForm
              label="Code to make new recovery codes"
              action="Make new codes"
              kinds="both"
              onCode={(code) =>
                track(async () => {
                  const mine = begin();
                  try {
                    const { recovery_codes } = await api.newRecoveryCodes(code);
                    // New codes are shown even if the person moved on: the old set is void.
                    if (mine === action.current || !holding.current)
                      show({ kind: "codes", codes: recovery_codes });
                    return null;
                  } catch (err) {
                    // The new set may exist and the old one be void: say so, never "nothing changed".
                    return why(
                      err,
                      "We could not tell whether a new set was made. Your old codes may no longer work: make a new set.",
                    );
                  }
                })
              }
            />
          )}
          {open === "off" && (
            <CodeForm
              label="Code to turn two-step sign-in off"
              action="Turn off two-step sign-in"
              kinds="both"
              onCode={(code) =>
                track(async () => {
                  begin();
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
                })
              }
            />
          )}
        </>
      )}
    </section>
  );
}

/**
 * The code step at sign-in (ADR-041 §2.4): the ticket stays in memory, never in the address.
 * The field opens on the app's six digits and switches to a recovery code. An answer that comes
 * after the person left the step signs nobody in.
 */
export function SecondStepPrompt(props: {
  api: SecondStepSignInApi;
  ticket: string;
  onSignedIn: () => void;
  onRestart: () => void;
  now?: () => number;
}) {
  // A new ticket on the same mount is a new sign-in: fresh life, and no late answer of the old.
  return <PromptFor key={props.ticket} {...props} />;
}

function PromptFor({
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
  const [lost, setLost] = useState(false);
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
            label="Code from your authenticator app"
            action="Sign in"
            kinds="both"
            onCode={async (code) => {
              try {
                await api.verify(ticket, code);
                if (here.current) onSignedIn();
                return null;
              } catch (err) {
                if (problemCode(err) === "invalid_second_step" && life.refused()) return null;
                if (rateLimitedLine(err) !== null) {
                  // Spent ticket: the recovery half is not true, so the dead line alone (C9).
                  if (life.timedOut()) return null;
                  const s = err instanceof ApiProblem ? err.problem.retryAfterSeconds : undefined;
                  return { text: appCodesWaitLine(s) };
                }
                const r = why(err, SIGN_IN_LOST);
                if (r.text === SIGN_IN_LOST) setLost(true);
                return r;
              }
            }}
          />
          {lost && <Button onClick={onRestart}>Sign in again</Button>}
          <p className="second-step-hint">Reloading this page means signing in again.</p>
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
export function SecondStepEnrol(props: {
  api: SecondStepEnrolApi;
  ticket: string;
  onSignedIn: () => void;
  onRestart: () => void;
  now?: () => number;
}) {
  return <EnrolFor key={props.ticket} {...props} />;
}

function EnrolFor({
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
  const [lost, setLost] = useState(false);
  // Leaving the page drops the secret and the codes; Back then offers a new sign-in.
  useEffect(() => {
    const drop = () => {
      setStep({ kind: "dead" });
    };
    window.addEventListener("pagehide", drop);
    return () => {
      window.removeEventListener("pagehide", drop);
    };
  }, []);
  // The api in a ref: a new api object must not run `setup` again and replace codes on screen.
  const apiRef = useRef(api);
  apiRef.current = api;
  useEffect(() => {
    let live = true;
    apiRef.current.setup(ticket).then(
      (setup) => {
        if (live) setStep({ kind: "scan", setup });
      },
      (err: unknown) => {
        if (!live) return;
        // Only the API's refusal of the ticket means it is dead; anything else may pass.
        if (problemCode(err) === "invalid_second_step") setStep({ kind: "dead" });
        else setStep({ kind: "failed", why: SETUP_FAILED });
      },
    );
    return () => {
      live = false;
    };
  }, [ticket, attempt]);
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
                const r = why(err, SIGN_IN_LOST);
                if (r.text === SIGN_IN_LOST) setLost(true);
                return r;
              }
            }}
          />
          {lost && <Button onClick={onRestart}>Sign in again</Button>}
        </>
      )}
      {step.kind === "codes" && <RecoveryCodesOnce codes={step.codes} onKept={onSignedIn} />}
    </section>
  );
}
