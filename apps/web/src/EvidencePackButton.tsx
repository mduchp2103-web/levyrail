import { useState } from "react";
import { packWords, type PackApi, type PackTarget } from "./evidence-pack.js";
import { saveFile } from "./report-export.js";
import { Button } from "./ui/Button.js";
import "./evidence-pack.css";

/**
 * "Download evidence pack" (ADR-034 §4.1, DRAFT for January). One press asks once; while it runs
 * the button is busy and a second press does nothing. The status line keeps its place, so nothing
 * below it moves, and says only what happened to the request: never that the pack checks out.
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
  const [line, setLine] = useState("");
  const press = () => {
    if (busy) return;
    setBusy(true);
    setLine("Preparing the evidence pack…");
    void pack.downloadPack(target).then((a) => {
      setBusy(false);
      if (a.kind === "file") {
        save(a.blob, a.filename);
        setLine("Evidence pack downloaded.");
      } else setLine(packWords(a));
    });
  };
  return (
    <div className="evidence-pack">
      <Button loading={busy} onClick={press}>
        Download evidence pack
      </Button>
      <p role="status" className="evidence-pack-status">
        {line}
      </p>
    </div>
  );
}
