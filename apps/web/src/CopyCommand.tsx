import { useState } from "react";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";

export type Copy = (text: string) => Promise<void>;
const writeToClipboard: Copy = (text) => navigator.clipboard.writeText(text);

/**
 * A Copy button for a command shown in a block above it (walk 18: on a phone the long curls are cut
 * at the edge, and their JSON has escaped quotes that are easy to get wrong by hand). It puts
 * exactly `text` on the clipboard; success is said only when the write resolved, as in SecretKey.
 */
export function CopyCommand({
  text,
  label,
  copy = writeToClipboard,
}: {
  text: string;
  /** The button's accessible name, e.g. "Copy the command that proposes". */
  label: string;
  copy?: Copy | undefined;
}) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const run = () => {
    // Cleared first: a second "Copied." is a change a screen reader announces.
    setCopied(null);
    let done: Promise<void>;
    try {
      done = copy(text);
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
    <div className="lr-secret-copy">
      <Button size="sm" icon={<Icon name="copy" />} aria-label={label} onClick={run}>
        Copy
      </Button>
      <span aria-live="polite">
        {copied === "yes"
          ? "Copied."
          : copied === "no"
            ? "Could not copy: select the command and copy it."
            : ""}
      </span>
    </div>
  );
}
