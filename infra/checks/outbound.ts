// ADR-003 check 4 (deploy spec §8): an HTTPS request from the worker (the demo blog, the model
// API) completes with the DEFAULT certificate verification. Run it as a one-off job on
// `levyrail-worker`:
//
//   tsx infra/checks/outbound.ts https://blog.example.com/wp-json/ https://api.anthropic.com
//   (or LEVYRAIL_CHECK_OUTBOUND_URLS=comma,separated)
//
// It makes a HEAD request to each address (no body, redirects not followed) and passes a host once
// the TLS handshake verified, whatever the HTTP status (a 401 from the blog is still a verified
// host). It refuses to run when a CA override or switched-off verification is in the environment,
// so a pass cannot come from a weakened configuration. Output names the ORIGIN and an error CODE
// only: never a path, a query, a header or an error message (an address may carry a secret).
import tls from "node:tls";
import { RuntimeEnvError, checkRuntimeEnv } from "@levyrail/contracts";
import { isMain } from "../seed/seed.js";

type Env = Readonly<Record<string, string | undefined>>;

export interface OutboundResult {
  readonly origin: string;
  readonly ok: boolean;
  readonly detail: string;
}
export interface OutboundOptions {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** What the process trusts (tests inject it; the default asks Node). */
  readonly trust?: () => string[];
}

/** Why a pass here would prove nothing: the trust store or the verification was changed. */
export function outboundEnvProblems(
  env: Env,
  execArgv: readonly string[] = process.execArgv,
): string[] {
  const problems: string[] = [];
  if (env.NODE_EXTRA_CA_CERTS !== undefined)
    problems.push("NODE_EXTRA_CA_CERTS is set: the check must use the default trust store");
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    problems.push("NODE_TLS_REJECT_UNAUTHORIZED=0 switches certificate verification off");
  if (/--use-(openssl|system)-ca\b/.test(`${env.NODE_OPTIONS ?? ""} ${execArgv.join(" ")}`))
    problems.push(
      "--use-openssl-ca or --use-system-ca replaces the bundled trust store: the check must use the default trust store",
    );
  if (env.SSL_CERT_FILE !== undefined || env.SSL_CERT_DIR !== undefined)
    problems.push(
      "SSL_CERT_FILE or SSL_CERT_DIR is set: the check must use the default trust store",
    );
  return problems;
}

/**
 * What the process really trusts, whatever way it was changed (a flag, a variable, a build): the
 * default authorities must be the bundled ones. An older Node without the function relies on the
 * variable and flag checks above.
 */
export function trustStoreProblems(
  t: { getCACertificates?: (type: "default" | "bundled") => string[] } = tls,
): string[] {
  if (typeof t.getCACertificates !== "function") return [];
  const bundled = new Set(t.getCACertificates("bundled"));
  const given = t.getCACertificates("default");
  return given.length === bundled.size && given.every((c) => bundled.has(c))
    ? []
    : ["the process trusts a different set of certificate authorities than the bundled one"];
}

const REFUSED = "refused: not a plain https address";
const CERT_CODE =
  /^(CERT_[A-Z_]+|[A-Z_]*SELF_SIGNED_CERT[A-Z_]*|UNABLE_TO_[A-Z_]+|ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME_MISMATCH)$/;

function failure(e: unknown): string {
  if ((e as { name?: unknown } | null)?.name === "TimeoutError") return "timed out";
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{3,60}$/.test(code))
    return CERT_CODE.test(code)
      ? `certificate not trusted (${code})`
      : `connection failed (${code})`;
  return "failed (unknown)";
}

export async function checkOutbound(
  urls: readonly string[],
  options: OutboundOptions = {},
): Promise<OutboundResult[]> {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const results: OutboundResult[] = [];
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      results.push({ origin: "(not a url)", ok: false, detail: REFUSED });
      continue;
    }
    // A query or userinfo is where a secret would sit: refuse before any request, print the origin.
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== ""
    ) {
      results.push({ origin: url.origin, ok: false, detail: REFUSED });
      continue;
    }
    // An explicit controller and timer, not `AbortSignal.timeout`: undici holds the abort listener
    // weakly, so a signal nobody else references can be collected and a host that never answers
    // would stall the check for ever (C6, #360 and #410). The timer keeps the controller alive.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      // with a reason named "TimeoutError", so `failure()` says "timed out" (C6, F1 on #410)
      controller.abort(new DOMException("timed out", "TimeoutError"));
    }, timeoutMs);
    try {
      const res = await doFetch(url, {
        method: "HEAD",
        redirect: "manual",
        signal: controller.signal,
      });
      results.push({
        origin: url.origin,
        ok: true,
        detail: `verified (HTTP ${String(res.status)})`,
      });
    } catch (e) {
      results.push({ origin: url.origin, ok: false, detail: failure(e) });
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}

/** The command: exit 0 all verified, 1 a failure or a weakened environment, 2 no address. */
export async function outboundMain(
  args: readonly string[],
  env: Env,
  options: OutboundOptions = {},
): Promise<{ code: number; lines: string[] }> {
  const urls =
    args.length > 0
      ? [...args]
      : (env.LEVYRAIL_CHECK_OUTBOUND_URLS ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "");
  if (urls.length === 0)
    return {
      code: 2,
      lines: ["usage: outbound.ts <https address> ... (or LEVYRAIL_CHECK_OUTBOUND_URLS)"],
    };
  const problems = outboundEnvProblems(env);
  if (problems.length === 0) problems.push(...(options.trust ?? trustStoreProblems)());
  if (problems.length === 0) {
    try {
      checkRuntimeEnv(env);
    } catch (e) {
      if (!(e instanceof RuntimeEnvError)) throw e;
      problems.push(e.message);
    }
  }
  if (problems.length > 0)
    return { code: 1, lines: problems.map((p) => `REFUSED environment: ${p}`) };
  const results = await checkOutbound(urls, options);
  const lines = results.map((r) => `${r.ok ? "ok  " : "FAIL"} ${r.origin} ${r.detail}`);
  const bad = results.filter((r) => !r.ok).length;
  lines.push(`outbound: ${String(results.length - bad)} of ${String(results.length)} verified`);
  return { code: bad === 0 ? 0 : 1, lines };
}

if (isMain(process.argv[1], import.meta.url)) {
  outboundMain(process.argv.slice(2), process.env)
    .then(({ code, lines }) => {
      for (const l of lines) console.log(l);
      process.exit(code);
    })
    .catch(() => {
      console.error("outbound: stopped (details withheld)");
      process.exit(1);
    });
}
