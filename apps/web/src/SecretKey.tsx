import { useState } from "react";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";

type Copy = (text: string) => Promise<void>;
const writeToClipboard: Copy = (text) => navigator.clipboard.writeText(text);

/**
 * A secret shown once (a new API key): the secret alone in its own block, so a triple-click selects
 * the key and nothing else, and a Copy key button that puts exactly the secret on the clipboard.
 * A missing or refusing clipboard is said as such; success is claimed only when the write resolved.
 */
export function SecretKey({ secret, copy = writeToClipboard }: { secret: string; copy?: Copy }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const copyKey = () => {
    // A clipboard that throws before it returns a promise (no Clipboard API) counts as a failure.
    let done: Promise<void>;
    try {
      done = copy(secret);
    } catch {
      done = Promise.reject(new Error("no clipboard"));
    }
    done.then(
      () => {
        setCopied("yes");
      },
      () => {
        setCopied("no");
      },
    );
  };
  return (
    <div className="lr-secret-box">
      <code className="lr-secret" data-testid="new-key">
        {secret}
      </code>
      <div className="lr-secret-copy">
        <Button icon={<Icon name="copy" />} onClick={copyKey}>
          Copy key
        </Button>
        <span aria-live="polite">
          {copied === "yes"
            ? "Copied."
            : copied === "no"
              ? "Could not copy: select the key and copy it."
              : ""}
        </span>
      </div>
    </div>
  );
}
