// Independent tester (C10): a seeded model check of `tsaSetup` (ADR-035 §3.2), the one place the worker's
// environment reaches a paid authority. A plain oracle written from the header of anchor-tsa.ts decides
// for 6,000 environments whether the timestamp is on and why not; `tsaSetup` must agree, never throw,
// and never put the URL, the credential or a certificate into a note (a note is logged). No network.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tsaSetup } from "../src/anchor-tsa.js";

const vec = join(import.meta.dirname, "../../../packages/rfc3161/test/vectors");
const GOOD_CA = readFileSync(join(vec, "ca.crt"), "utf8");
const BAD_BLOCK = "-----BEGIN CERTIFICATE-----\nMIIBAAAAAAAA\n-----END CERTIFICATE-----\n";
const SECRET = "s3cr3t-token-9f2c";

let s = 20261225;
const rnd = (n: number) => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0), (s >>> 16) % n);
const pick = <T>(a: readonly T[]): T => a[rnd(a.length)] as T;

const URLS = [
  undefined, "", "   ", "https://tsa.example/tsa", "  https://tsa.example/tsa\n", "https://TSA.Example:8443/a/b?x=1",
  "http://tsa.example/tsa", "HTTPS://tsa.example/", "https://u:p@tsa.example/x", "https://u@tsa.example/x",
  "https://tsa.example/x#frag", "https://tsa.example/x#", "https://", "https:///x", "tsa.example/x", "ftp://tsa.example/x",
  "https://[::1]/x", "https://127.0.0.1/x", "https://tsa.example/x y", "https://tsa.example/\u0000", `https://tsa.example/?k=${SECRET}`,
  "javascript:alert(1)", "https://tsa.example:99999/x", "https://exa mple.com/",
]; // prettier-ignore
const AUTHS = [
  undefined, "", `Basic ${SECRET}`, `Bearer ${SECRET}`, SECRET, " lead", "trail ", " ", "a\r\nX: y", "a\nb", "a\tb", "a\u0000b",
  "caf\u00e9", "a\u007fb", "\u00a0nbsp", "x".repeat(2000), "a  b", "!", "~",
]; // prettier-ignore
const POLICIES = [undefined, "", "1.3.6.1.4.1.99999.1", "2.999.1", "0.4.0.2023.1.1", "1.x", "1", "1.", ".1.2", "3.1.2", "1.40.1", "01.2.3", "1.2.03", "1..2", "1.2.3 ", "-1.2", "1.2.99999999999999999999"]; // prettier-ignore
const TRUSTS = [undefined, "", "not pem", GOOD_CA, `${GOOD_CA}\n${GOOD_CA}`, BAD_BLOCK, `${GOOD_CA}\n${BAD_BLOCK}`, `${BAD_BLOCK}\n${GOOD_CA}`, `x\n${GOOD_CA}\ny`, GOOD_CA.slice(0, GOOD_CA.length - 40), GOOD_CA.replace("BEGIN", "BEGINN")]; // prettier-ignore

/** Why not, or "on", from the header of anchor-tsa.ts: URL, then auth, then policy, then trust. */
function oracle(env: Record<string, string | undefined>): string {
  const raw = env.LEVYRAIL_TSA_URL;
  if (raw === undefined || raw.trim() === "") return "url_unset";
  const t = raw.trim();
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return "url_malformed";
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.hash !== "") return "url_malformed"; // prettier-ignore
  const a = env.LEVYRAIL_TSA_AUTH;
  if (a !== undefined && a !== "") {
    let printable = true;
    for (let i = 0; i < a.length; i++) {
      const c = a.charCodeAt(i);
      if (c < 0x20 || c > 0x7e) printable = false;
    }
    const ok = printable && a[0] !== " " && a[a.length - 1] !== " ";
    if (!ok) return "auth_malformed";
  }
  const p = env.LEVYRAIL_TSA_POLICY_OID;
  if (p !== undefined && p !== "") {
    const arcs = p.split(".");
    const digits = arcs.every((x) => /^(0|[1-9][0-9]*)$/.test(x));
    const first = Number(arcs[0]);
    const second = Number(arcs[1]);
    const ok = digits && arcs.length >= 2 && first <= 2 && (first === 2 || second < 40) && arcs.every((x) => x.length < 15); // prettier-ignore
    if (!ok) return "policy_malformed";
  }
  const trust = env.LEVYRAIL_TSA_TRUST ?? "";
  const blocks = [
    ...trust.matchAll(/-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/g),
  ];
  if (blocks.length === 0) return "trust_unset";
  // readable: every block is a certificate (the good one is the only one we know to be)
  if (blocks.some((b) => b[0].replace(/\s+/g, "") !== GOOD_CA.replace(/\s+/g, "").slice(0, b[0].replace(/\s+/g, "").length) || !GOOD_CA.includes((b[1] ?? "").trim()))) return "trust_unparsable"; // prettier-ignore
  return "on";
}

describe("tsaSetup against an independent oracle (ADR-035 §3.2)", () => {
  it("6,000 seeded environments: on or off for the oracle's reason, no throw, nothing secret in a note", () => {
    const seen = new Map<string, number>();
    const disagreements: string[] = [];
    for (let i = 0; i < 6_000; i++) {
      const env: Record<string, string | undefined> = {};
      // most environments are good but for one field, so every later check is reached
      const good = rnd(3) !== 0;
      env.LEVYRAIL_TSA_URL = good && rnd(4) !== 0 ? "https://tsa.example/tsa" : pick(URLS);
      env.LEVYRAIL_TSA_AUTH = good && rnd(4) !== 0 ? `Bearer ${SECRET}` : pick(AUTHS);
      env.LEVYRAIL_TSA_POLICY_OID = good && rnd(4) !== 0 ? undefined : pick(POLICIES);
      env.LEVYRAIL_TSA_TRUST = good && rnd(4) !== 0 ? GOOD_CA : pick(TRUSTS);
      let r: ReturnType<typeof tsaSetup>;
      try {
        r = tsaSetup(env);
      } catch (e) {
        throw new Error(`tsaSetup threw for ${JSON.stringify(env)}: ${(e as Error).message}`, {
          cause: e,
        });
      }
      const want = oracle(env);
      const got =
        r.tsa !== null ? "on" : (/reason=(\w+)/.exec(r.notes[0] ?? "")?.[1] ?? `?${r.notes[0]}`);
      seen.set(want, (seen.get(want) ?? 0) + 1);
      if (got !== want)
        disagreements.push(`${want} vs ${got}: ${JSON.stringify(env).slice(0, 200)}`);
      // a note is logged: it holds the reason word and nothing the operator gave
      const note = r.notes.join("\n");
      for (const secret of [SECRET, "tsa.example", "BEGIN CERTIFICATE", "https://"]) expect(note).not.toContain(secret); // prettier-ignore
      expect(r.notes).toHaveLength(1);
      expect(note).toMatch(/^anchor_tsa_(on|off reason=[a-z_]+)$/);
      if (r.tsa !== null) {
        expect(Object.isFrozen(r.tsa)).toBe(true);
        expect(r.tsa.trustAnchorsPem).toBe(env.LEVYRAIL_TSA_TRUST);
        const p = env.LEVYRAIL_TSA_POLICY_OID;
        expect(r.tsa.policyOid).toBe(p === undefined || p === "" ? undefined : p);
      }
    }
    expect(disagreements.slice(0, 8)).toEqual([]);
    for (const reason of [
      "on",
      "url_unset",
      "url_malformed",
      "auth_malformed",
      "policy_malformed",
      "trust_unset",
      "trust_unparsable",
    ]) {
      expect(seen.get(reason) ?? 0, reason).toBeGreaterThan(50);
    }
  });
});
