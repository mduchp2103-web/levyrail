import { stringify } from "yaml";
import { join } from "node:path";
import { type KnowledgePaths, knowledgePaths } from "../validate.js";

/** Every folder of the knowledge tree (default root: ./knowledge). */
export interface KnowledgeDirs extends KnowledgePaths {
  root: string;
  snapshotsDir: string;
  packsDir: string;
  runsDir: string;
  promptsDir: string;
  extractorConfig: string;
}

export const knowledgeDirs = (root: string): KnowledgeDirs => ({
  ...knowledgePaths(root),
  root,
  snapshotsDir: join(root, "snapshots"),
  packsDir: join(root, "packs"),
  runsDir: join(root, "runs"),
  promptsDir: join(root, "prompts"),
  extractorConfig: join(root, "extractor.yaml"),
});

/** The 27 EU Member States: their packs also get the EU-level sources. */
export const EU_MEMBERS: readonly string[] = [
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
];

/** Collapse runs of whitespace (spaces, tabs, newlines) to one space. Nothing else changes. */
export const normalizeWhitespace = (s: string): string => s.replace(/\s+/g, " ").trim();

/** YYYY-MM-DD of a date, in UTC. */
export const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/** YAML for files people review: no &anchors / *aliases even when objects repeat. */
export const toYaml = (value: unknown): string =>
  stringify(value, { aliasDuplicateObjects: false });
