import { useEffect, useRef, useState } from "react";
import { exportWords, type ReportExportApi, saveFile } from "./report-export.js";
import { buttonClass } from "./ui/Button.js";
import { Card } from "./ui/Card.js";

type Notice =
  | { readonly kind: "none" }
  | { readonly kind: "busy"; readonly month: string }
  | { readonly kind: "saved"; readonly filename: string }
  | { readonly kind: "not_saved"; readonly words: string };

/**
 * "Download CSV for this month" (ADR-027 AC-S3 to S6). The month is the one the report shows. The
 * page states what the file is and is not; a success is the file handed to the browser, and the
 * page claims nothing about who received it. One download at a time: the guard is taken at the
 * click, before any await, so a second click in the same turn sends nothing.
 */
export function ReportExport({
  api,
  month,
  save = saveFile,
}: {
  api: ReportExportApi;
  month: string;
  save?: (blob: Blob, filename: string) => void;
}) {
  const [notice, setNotice] = useState<Notice>({ kind: "none" });
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function download() {
    if (inFlight.current) return;
    inFlight.current = true;
    const asked = month;
    setNotice({ kind: "busy", month: asked });
    try {
      const answer = await api.exportMonth(asked);
      if (!mounted.current) return; // the person left the page: no file appears unasked
      if (answer.kind === "file") {
        save(answer.blob, answer.filename);
        setNotice({ kind: "saved", filename: answer.filename });
      } else setNotice({ kind: "not_saved", words: exportWords(answer) });
    } catch {
      if (mounted.current) setNotice({ kind: "not_saved", words: exportWords({ kind: "failed" }) });
    } finally {
      inFlight.current = false;
    }
  }

  const busy = notice.kind === "busy";
  return (
    <Card title="Download">
      <p className="report-prose">
        The CSV is an extract of this report: every action of the month, one per row. Amounts are
        whole numbers in micro-units (millionths of the currency); a cost not known yet is empty,
        with its state <em>pending</em>.
      </p>
      <button
        type="button"
        className={buttonClass("secondary")}
        // Not `disabled`: a disabled button drops the focus of the person who pressed it.
        aria-disabled={busy}
        onClick={() => {
          void download();
        }}
      >
        Download CSV for this month
      </button>
      <p role="status">
        {notice.kind === "busy" && `Preparing the file for ${notice.month}…`}
        {notice.kind === "saved" && `${notice.filename} was handed to this browser to save.`}
      </p>
      {notice.kind === "not_saved" && <p role="alert">{notice.words}</p>}
    </Card>
  );
}
