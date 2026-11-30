// Real gpg, a stub pg_dump. backup.sh encrypts only to the key the operator pinned (C6, #383): the
// recipient is a full 40-hex fingerprint, never a name or an e-mail address, because gpg resolves
// those against whatever key in the keyring carries that user id (a key imported by anyone who can
// write to the job's GNUPGHOME, or fetched over the network), and `--trust-model always` accepts it.
// Two keys with the same user id are the two "tenants" of this test: the real backup key and a
// planted one. Needs gpg (skipped, loudly, without it).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const gpgOk = spawnSync("gpg", ["--version"], { encoding: "utf8" }).status === 0;
if (!gpgOk) console.warn("backup recipient cases SKIPPED: gpg is not installed");

const UID = "Levyrail backup <backup@levyrail.example>";
// GnuPG's agent socket path is limited to ~100 characters: keep the key homes short.
const work = mkdtempSync(join(tmpdir(), "lvr-"));
const realHome = join(work, "real");
const plantedHome = join(work, "bad");
const keyringHome = join(work, "ring");
const stubBin = join(work, "bin");
const marker = join(work, "pg_dump-ran");
const outDir = join(work, "out");

const gpg = (home: string, args: string[], input?: string) =>
  spawnSync("gpg", ["--batch", "--no-tty", "--quiet", "--passphrase", "", ...args], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH ?? "", HOME: work, GNUPGHOME: home },
  });
const fingerprints = (home: string) =>
  gpg(home, ["--list-keys", "--with-colons"])
    .stdout.split("\n")
    .filter((l) => l.startsWith("fpr:"))
    .map((l) => l.split(":")[9] ?? "");
/** key ids of the public-key-encrypted session-key packets of an archive */
const recipientsOf = (file: string): string[] =>
  [
    ...spawnSync("gpg", ["--list-packets", file], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: work, GNUPGHOME: keyringHome },
    }).stdout.matchAll(/pubkey enc packet:.*keyid ([0-9A-F]+)/g),
  ].map((m) => m[1] ?? "");

let realPrimary = "";
let realEncryptionKeyId = "";
let plantedKeyIds: string[] = [];
let plantedFingerprints: string[] = [];

const run = (recipient: string | undefined) => {
  rmSync(marker, { force: true });
  return spawnSync("bash", [resolve(root, "infra/backup/backup.sh")], {
    encoding: "utf8",
    env: {
      PATH: `${stubBin}:${process.env.PATH ?? ""}`,
      HOME: work,
      GNUPGHOME: keyringHome,
      BACKUP_DIR: outDir,
      PGDATABASE: "levyrail_stub",
      PG_STUB_MARKER: marker,
      ...(recipient === undefined ? {} : { BACKUP_GPG_RECIPIENT: recipient }),
    },
  });
};
const leftovers = () => (existsSync(outDir) ? readdirSync(outDir) : []);

describe.skipIf(!gpgOk)(
  "backup.sh encrypts only to the pinned key (real gpg, stub pg_dump)",
  () => {
    beforeAll(() => {
      for (const d of [realHome, plantedHome, keyringHome, stubBin, outDir]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
        chmodSync(d, 0o700);
      }
      writeFileSync(
        join(stubBin, "pg_dump"),
        '#!/bin/sh\ntouch "$PG_STUB_MARKER"\nprintf "PGDMP-stub-archive"\n',
        { mode: 0o755 },
      );
      // the real backup key: a sign-only primary (as `gpg --quick-gen-key ... sign` makes it) and an
      // encryption subkey; the planted key has the same user id and an encryption-capable primary.
      expect(gpg(realHome, ["--quick-gen-key", UID, "rsa3072", "sign", "never"]).status).toBe(0);
      realPrimary = fingerprints(realHome)[0] ?? "";
      expect(realPrimary).toMatch(/^[0-9A-F]{40}$/);
      expect(
        gpg(realHome, ["--quick-add-key", realPrimary, "rsa3072", "encr", "never"]).status,
      ).toBe(0);
      expect(gpg(plantedHome, ["--quick-gen-key", UID, "rsa3072", "encr", "never"]).status).toBe(0);
      plantedFingerprints = fingerprints(plantedHome);
      // the job's keyring: the real public key, then the planted one imported next to it
      for (const home of [realHome, plantedHome]) {
        const exported = spawnSync("gpg", ["--batch", "--export", "--armor"], {
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "", HOME: work, GNUPGHOME: home },
        }).stdout;
        expect(gpg(keyringHome, ["--import"], exported).status).toBe(0);
      }
      const ids = (home: string) =>
        gpg(home, ["--list-keys", "--keyid-format", "long", "--with-colons"])
          .stdout.split("\n")
          .filter((l) => l.startsWith("sub:") || l.startsWith("pub:"))
          .map((l) => l.split(":")[4] ?? "");
      realEncryptionKeyId = ids(realHome).at(-1) ?? "";
      plantedKeyIds = ids(plantedHome);
      expect(realEncryptionKeyId).toMatch(/^[0-9A-F]{16}$/);
      expect(plantedKeyIds).not.toContain(realEncryptionKeyId);
    }, 120_000);
    afterAll(() => {
      spawnSync("gpgconf", ["--kill", "all"], {
        env: { PATH: process.env.PATH ?? "", GNUPGHOME: keyringHome },
      });
      for (const d of [realHome, plantedHome, keyringHome]) {
        spawnSync("gpgconf", ["--kill", "all"], {
          env: { PATH: process.env.PATH ?? "", GNUPGHOME: d },
        });
      }
      rmSync(work, { recursive: true, force: true });
    });

    it("the keyring really holds two keys for one user id (the planted one is the trap)", () => {
      const listed = fingerprints(keyringHome);
      expect(listed).toContain(realPrimary);
      for (const f of plantedFingerprints) expect(listed).toContain(f);
      expect(plantedFingerprints.length).toBeGreaterThan(0);
    });

    it("an e-mail address, a name, a key id or a fingerprint with `!` is refused before pg_dump runs", () => {
      for (const recipient of [
        "backup@levyrail.example",
        "Levyrail backup",
        realPrimary.slice(-16), // a long key id
        `${realPrimary}!`,
        realPrimary.slice(0, 39),
        `${realPrimary}0`,
      ]) {
        const r = run(recipient);
        expect([recipient, r.status]).toEqual([recipient, 1]);
        expect(r.stderr).toContain("40-hex fingerprint");
        expect(existsSync(marker)).toBe(false); // pg_dump never started
        expect(leftovers()).toEqual([]);
        expect(r.stderr).not.toContain(recipient); // the refusal does not echo what it was given
      }
    });

    it("the full fingerprint (upper case, lower case or spaced as gpg prints it) encrypts to the real key only", () => {
      const spaced = realPrimary.replace(/(.{4})/g, "$1 ").trim();
      for (const recipient of [realPrimary, realPrimary.toLowerCase(), spaced]) {
        const r = run(recipient);
        expect([recipient, r.status, r.stderr]).toEqual([recipient, 0, ""]);
        const archive = r.stdout.trim();
        expect(archive).toMatch(/\.dump\.gpg$/);
        const keys = recipientsOf(archive);
        expect(keys).toEqual([realEncryptionKeyId]);
        for (const bad of plantedKeyIds) expect(keys).not.toContain(bad);
        rmSync(archive, { force: true });
        rmSync(`${archive}.sha256`, { force: true });
      }
    });

    it("without the pinned key in the keyring it fails and leaves nothing behind", () => {
      const missing = "0123456789ABCDEF0123456789ABCDEF01234567";
      const r = run(missing);
      expect(r.status).not.toBe(0);
      expect(leftovers()).toEqual([]);
    });

    it("gpg is told to look in the keyring only: no key lookup over the network", () => {
      const script = readFileSync(resolve(root, "infra/backup/backup.sh"), "utf8");
      expect(script).toContain("--auto-key-locate local");
      expect(script).toContain("--no-auto-key-retrieve");
      expect(script).toContain("--trust-model always");
    });
  },
);
