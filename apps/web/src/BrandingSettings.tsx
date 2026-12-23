import {
  type SyntheticEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { refocus } from "./focus.js";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import {
  type BrandingApi,
  type BrandingField,
  type BrandingForm,
  formOf,
  type ReportBranding,
  toBranding,
} from "./branding.js";
import { Loading, LoadFailed } from "./PageState.js";
import { buttonClass } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import "./branding.css";

type Loaded =
  | { readonly kind: "loading" | "failed" | "unavailable" }
  | { readonly kind: "ready"; readonly branding: ReportBranding | null };

/**
 * The name, logo, accent colour and footer of the client version of the report (F3 spec §3,
 * api-spec §4.12a). The values shown next to the form are always the server's: after every save,
 * also one whose answer was lost, they are read again. A save is never sent again by itself
 * (hard rule 5), although the API says a repeat is harmless.
 */
export function BrandingSettings({
  api,
  visible = true,
}: {
  api: BrandingApi;
  /**
   * False while the page holds this section back (it reads at once, but is shown later). A failed
   * read is then inserted only once shown, so that its alert is announced.
   */
  visible?: boolean;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const [form, setForm] = useState<BrandingForm | null>(null);
  const [error, setError] = useState<{ text: string; field: BrandingField } | null>(null);
  const [message, setMessage] = useState<{ text: string; alert: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const latest = useRef(0);
  const errorId = useId();
  // Keyboard focus (WCAG 2.4.3): the form is disabled while a save is in flight, which drops the
  // focus of its button. The answer takes it, which also has it read out.
  const messageRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (message !== null) refocus(messageRef.current);
  }, [message]);
  // A save refused before sending (WCAG 3.3.1): the field it is about takes the focus, as on the
  // wallet form. After the render that marks it aria-invalid with its reason, so both are read out.
  const fields = useRef<Partial<Record<BrandingField, HTMLElement | null>>>({});
  useLayoutEffect(() => {
    if (error !== null) fields.current[error.field]?.focus();
  }, [error]);

  /** `reset` puts the stored values in the form; after a save the form keeps what was typed. */
  const read = useCallback(
    (reset: boolean): Promise<boolean> => {
      const mine = ++latest.current;
      if (reset) setLoaded({ kind: "loading" });
      return api.getReportBranding().then(
        (branding) => {
          if (mine !== latest.current) return false;
          setLoaded({ kind: "ready", branding });
          if (reset) setForm(formOf(branding));
          return true;
        },
        (err: unknown) => {
          if (mine !== latest.current) return false;
          // Only the API's own word means the route is not served yet (it is `planned`).
          const apis404 =
            err instanceof ApiProblem &&
            err.problem.status === 404 &&
            err.problem.code === "not_found";
          setLoaded({ kind: apis404 ? "unavailable" : "failed" });
          return false;
        },
      );
    },
    [api],
  );
  useEffect(() => {
    setForm(null);
    void read(true);
  }, [read]);

  const set = (change: Partial<BrandingForm>) => {
    setForm((f) => (f === null ? f : { ...f, ...change }));
    setError(null);
    setMessage(null);
  };

  async function save(e: SyntheticEvent) {
    e.preventDefault();
    if (sending.current || form === null) return;
    const request = toBranding(form);
    if ("error" in request) {
      setError({ text: request.error, field: request.field });
      return;
    }
    sending.current = true;
    setBusy(true);
    setMessage(null);
    let said: { text: string; alert: boolean };
    try {
      await api.setReportBranding(request.body);
      said = { text: "Saved.", alert: false };
    } catch (err) {
      said = isDefiniteRefusal(err)
        ? {
            text:
              err.problem.code === "validation_failed"
                ? "Not saved: the server did not accept one of the values. Nothing was changed."
                : `Not saved (${err.problem.code}). Nothing was changed.`,
            alert: true,
          }
        : {
            text: "No clear answer arrived, so the branding may or may not have changed.",
            alert: true,
          };
    }
    const fresh = await read(false);
    setMessage({
      text: `${said.text} ${fresh ? "The values shown are what the server has now." : "The branding could not be read again, so check it before you save."}`,
      alert: said.alert || !fresh,
    });
    sending.current = false;
    setBusy(false);
  }

  /** Marks only the field the reason is about, and ties that field to the reason. */
  const fault = (field: BrandingField) => ({
    ref: (el: HTMLElement | null) => {
      fields.current[field] = el;
    },
    "aria-invalid": error?.field === field,
    "aria-describedby": error?.field === field ? errorId : undefined,
  });

  const stored = loaded.kind === "ready" ? loaded.branding : undefined;
  return (
    <Card title="Your brand on the client version">
      <p className="report-prose">
        The client version of this report will carry your name, not Levyrail&apos;s. Your logo will
        be shown from its own address and is never fetched by Levyrail.
      </p>
      {loaded.kind === "loading" && <Loading>Reading the branding…</Loading>}
      {loaded.kind === "unavailable" && <p>Branding is not available on this server yet.</p>}
      {loaded.kind === "failed" && visible && (
        <LoadFailed onRetry={() => void read(form === null)}>
          Could not read the branding, so it is not shown.
        </LoadFailed>
      )}
      {message !== null && (
        <p role={message.alert ? "alert" : "status"} ref={messageRef} tabIndex={-1}>
          {message.text}
        </p>
      )}
      {stored === null && <p data-testid="stored-branding">No branding saved yet.</p>}
      {stored !== undefined && stored !== null && (
        <p data-testid="stored-branding">
          Saved now: {stored.display_name}; logo {stored.logo_url ?? "none"}; accent{" "}
          {stored.accent_color ?? "none"}; footer {stored.footer_text === null ? "none" : "set"};
          last saved {stored.updated_at} UTC.
        </p>
      )}
      {stored !== undefined && form !== null && (
        <form className="branding-form" noValidate onSubmit={(e) => void save(e)}>
          <fieldset disabled={busy}>
            <legend>Branding</legend>
            <label>
              Name your client sees
              <input
                value={form.displayName}
                {...fault("name")}
                onChange={(e) => {
                  set({ displayName: e.target.value });
                }}
              />
            </label>
            <label>
              Logo address (https, optional)
              <input
                type="url"
                value={form.logoUrl}
                {...fault("logo")}
                onChange={(e) => {
                  set({ logoUrl: e.target.value });
                }}
              />
            </label>
            <label className="tap-row">
              <input
                type="checkbox"
                checked={form.useAccent}
                onChange={(e) => {
                  set({ useAccent: e.target.checked });
                }}
              />{" "}
              Use an accent colour
            </label>
            {form.useAccent && (
              <label>
                Accent colour
                <input
                  type="color"
                  value={form.accent}
                  {...fault("accent")}
                  onChange={(e) => {
                    set({ accent: e.target.value });
                  }}
                />
              </label>
            )}
            <label>
              Footer text (optional, at most 300 characters)
              <textarea
                value={form.footer}
                rows={3}
                {...fault("footer")}
                onChange={(e) => {
                  set({ footer: e.target.value });
                }}
              />
            </label>
            {error !== null && (
              <p role="alert" id={errorId}>
                {error.text}
              </p>
            )}
            <p>
              Saving replaces the whole branding. Another person&apos;s save made since you opened
              this page will be replaced by yours.
            </p>
            <button type="submit" className={buttonClass("primary")}>
              Save the branding
            </button>
          </fieldset>
        </form>
      )}
    </Card>
  );
}
