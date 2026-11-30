// The backup image (deploy spec §5): static checks of infra/backup/Dockerfile. The image build
// itself needs a Docker daemon (see docker.test.ts for the opt-in builds).
// Two-tenant data: N/A (no tenant data).
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const text = readFileSync(resolve(root, "infra/backup/Dockerfile"), "utf8");
const code = text
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l !== "" && !l.startsWith("#"));

describe("infra/backup/Dockerfile", () => {
  it("has the PostgreSQL 17 client tools, runs as postgres and starts no server", () => {
    expect(code[0]).toBe("FROM postgres:17-bookworm");
    expect(code).toContain("USER postgres");
    expect(code).toContain("ENTRYPOINT []");
    expect(code).toContain('CMD ["/opt/levyrail/infra/backup/daily.sh"]');
  });

  it("installs only what the job needs", () => {
    const install = code.filter((l) => l.includes("apt-get install")).join(" ");
    expect(install).toContain("gnupg");
    expect(install).toContain("rclone");
    expect(install).toContain("--no-install-recommends");
  });

  it("copies scripts that exist and are executable, and nothing else", () => {
    const copy = code.find((l) => l.startsWith("COPY "));
    const sources = copy?.split(/\s+/).slice(1, -1) ?? [];
    expect(sources.sort()).toEqual(
      [
        "infra/backup/backup.sh",
        "infra/backup/daily.sh",
        "infra/backup/restore.sh",
        "infra/backup/verify-restore.sh",
      ].sort(),
    );
    for (const s of sources) {
      expect(existsSync(resolve(root, s))).toBe(true);
      accessSync(resolve(root, s), constants.X_OK);
    }
  });

  it("holds no key, credential or remote setting", () => {
    const joined = code.join("\n");
    expect(joined).not.toMatch(
      /^(ARG|ENV)\s+\S*(SECRET|PASSWORD|TOKEN|KEY|URL|REMOTE|RCLONE|BACKUP|PG)/im,
    );
    expect(joined).not.toMatch(/BEGIN PGP|PRIVATE KEY/);
  });
});
