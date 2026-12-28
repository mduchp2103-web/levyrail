import { useState } from "react";
import { packWords, type PackApi, type PackTarget } from "./evidence-pack.js";
import { saveFile } from "./report-export.js";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import "./evidence-pack.css";

/**
 * "Download evidence pack" (ADR-034 §4.1, DRAFT for January). One press asks once; while it runs
 * the button is busy and a second press does nothing. The status line stays mounted as the live
 * region but takes no room while empty (R7-12i), so a message moves what is below it down by one
 * line after a press. It says only what happened to the request: never that the pack checks out.
 */
export function EvidencePackButton({
  pack,
  target,
  save = saveFile,
}: {
  pack: PackApi;
  target: PackTarget;
  /** Hands the file to the browser; tests pass their own. */
  save?: (blob: Blob, filename: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<{ text: string; failed: boolean }>({ text: "", failed: false });
  const press = () => {
    if (busy) return;
    setBusy(true);
    setLine({ text: "Preparing the evidence pack…", failed: false });
    void pack.downloadPack(target).then((a) => {
      setBusy(false);
      if (a.kind !== "file") {
        setLine({ text: packWords(a, target), failed: true });
        return;
      }
      try {
        save(a.blob, a.filename);
        setLine({ text: "Evidence pack downloaded.", failed: false });
      } catch {
        // A browser that blocks the save (C7 nit): nothing was downloaded, and the line says so.
        setLine({ text: packWords({ kind: "failed" }, target), failed: true });
      }
    });
  };
  return (
    <div className="evidence-pack">
      <Button loading={busy} onClick={press} icon={<Icon name="download" />}>
        Download evidence pack
      </Button>
      {/* A private pack leaves the workspace with more than a public link shows (R10-F12). */}
      {target.kind !== "public" && (
        <p className="evidence-pack-private">
          The pack holds this receipt&apos;s private details, not only what a public link shows.
          Send it only to someone who may see them.
        </p>
      )}
      {/* A failure in the danger colour, so it does not read like a hint (C12 nit). */}
      <p role="status" className="evidence-pack-status" data-failed={line.failed || undefined}>
        {line.text}
      </p>
    </div>
  );
}
