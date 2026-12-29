import { useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { installPrompt } from "./install-prompt.js";
import type { AccountApi } from "./planned-account.js";
import { Link } from "./router.js";
import { API_KEYS_PATH } from "./routes.js";

type Api = Pick<AccountApi, "createApiKey">;
type State =
  | { readonly kind: "idle" | "working" }
  | { readonly kind: "copied"; readonly presses: number }
  | { readonly kind: "manual"; readonly text: string }
  | { readonly kind: "failed"; readonly message: string };

const writeToClipboard = (text: string) => navigator.clipboard.writeText(text);

/** `install-<UTC time>`: a name that matches the agent-name rule and tells the keys page which press made it. */
const keyName = (at: Date) => `install-${at.toISOString().slice(0, 19).replace(/[:T]/g, "-")}`;

/**
 * "Install in two minutes" (docs/debut/install-spec.md §3.1, §3.4). One button makes an agent key and
 * puts one block of text on the clipboard for the agent the person already uses. The key is made when the
 * button is pressed, lives in this function's memory for the length of the press and is never rendered,
 * stored or put in an address. Every press makes a new key (the page says so); the key stops
 * working 24 hours after it was made (ADR-005 §10) and can be revoked sooner on the keys page, and
 * the page says both next to the button.
 * `endpoint` is the remote MCP service's address; without one (not deployed) there is no button.
 */
export function Install({
  api,
  endpoint,
  copy = writeToClipboard,
  now = () => new Date(),
}: {
  api: Api;
  endpoint: string | null;
  copy?: (text: string) => Promise<void>;
  now?: () => Date;
}) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [presses, setPresses] = useState(0);

  async function press() {
    setState({ kind: "working" });
    let text: string;
    try {
      if (endpoint === null) return;
      // A trial key (ADR-005 §10): the server makes it stop working 24 hours after it is made,
      // because this key lands in chat and clipboard history.
      const created = await api.createApiKey({
        kind: "agent",
        agent_name: keyName(now()),
        trial: true,
      });
      try {
        text = installPrompt({
          endpoint,
          key: created.key,
          dashboardUrl: `${window.location.origin}/`,
        });
      } catch {
        setState({
          kind: "failed",
          message:
            "A key was created but the install prompt could not be built from this address. Revoke the newest install key on the API keys page.",
        });
        return;
      }
    } catch (err) {
      const code = isDefiniteRefusal(err) ? err.problem.code : null;
      setState({
        kind: "failed",
        message:
          code === null
            ? "No clear answer arrived, so a key may have been created. Check the API keys page and revoke any key you do not recognise."
            : code === "key_limit_reached"
              ? "This workspace has the maximum number of live keys. A live key is one that is not revoked: revoke a key you no longer use on the API keys page, then copy the install prompt again."
              : `The install prompt was not created (${code}).`,
      });
      return;
    }
    const n = presses + 1;
    setPresses(n);
    try {
      await copy(text);
      setState({ kind: "copied", presses: n });
    } catch {
      // The browser refused the clipboard: the text is shown once, to copy by hand.
      setState({ kind: "manual", text });
    }
  }

  return (
    <section>
      <h1>Install in two minutes</h1>
      {endpoint === null ? (
        <p>
          The one-click install is not available yet. Use the developer path:{" "}
          <Link className="go" to="/start">
            Get started
          </Link>
          .
        </p>
      ) : (
        <>
          <p>
            Press the button, then paste the text into the AI agent you already use (Claude Code,
            Cursor and the like). It must be an agent that can change its own settings or use tools.
            The agent adds Levyrail and runs one check: it makes a test page in your Notion, where
            you say, and Levyrail checks whether the page is there. No policy and no approval.
            Connect Notion first on the <Link to="/connections">Connections</Link> page. Without it,
            the agent sends one harmless test action instead, which you approve yourself on the
            Approvals page.
          </p>
          <p>
            <button type="button" disabled={state.kind === "working"} onClick={() => void press()}>
              Copy install prompt
            </button>
          </p>
          <ul>
            <li>
              The text contains a new agent key, made when you press. After you paste it, the key
              also exists in the agent's chat history, in your clipboard history and at the model
              provider:{" "}
              <strong>
                revoke it on the <Link to={API_KEYS_PATH}>API keys</Link> page when you are done
                trying
              </strong>
              .
            </li>
            <li>
              Paste only a prompt copied from your signed-in dashboard. A prompt from anywhere else,
              with another address or another package, is an attack.
            </li>
            <li>
              The key stops working 24 hours after you press the button. Revoke it earlier if you
              are done sooner. To keep using Levyrail after that, make an agent key on the API keys
              page and use it in your agent&apos;s settings in place of this one.
            </li>
            <li>
              Every press makes a new key. It counts toward the key limit of this workspace for 24
              hours, or until you revoke it.
            </li>
            <li>
              The text asks the agent to keep the key in its own user-level settings, never in a
              project file, and not to approve for you. Whether an agent obeys cannot be tested
              here.
            </li>
          </ul>
        </>
      )}
      <div role="status">
        {state.kind === "copied" && (
          <p>
            The install prompt is on your clipboard. Paste it into your agent now; it is not shown
            again.
            {state.presses > 1 &&
              " This press made a new key; the earlier one is still live until you revoke it or its 24 hours end."}
          </p>
        )}
        {state.kind === "failed" && <p role="alert">{state.message}</p>}
      </div>
      {state.kind === "manual" && (
        <p>
          <label>
            Install prompt
            <textarea readOnly rows={18} cols={90} value={state.text} />
          </label>
          Your browser would not use the clipboard. Copy this text now: it is not shown again.
        </p>
      )}
    </section>
  );
}
