# Decisions

- 2026-11-17: Name is Levyrail (formerly Correctsign).
- 2026-11-17: TypeScript monorepo (pnpm), Node 24 LTS, Vitest + fast-check.
- 2026-11-17: Money as bigint minor units + exact rationals; one rounding function only, used at document level.
- 2026-11-17: Postgres 17 + Drizzle; money columns are unconstrained numeric with integer checks (int8 is too small for wei).
- 2026-11-17: Tenant isolation via row-level security on app.org_id; platforms see their sellers.
- 2026-11-17: Append-only tables enforced by grants and by triggers; ledger is a per-org sha256 hash chain.
- 2026-11-17: Test scenarios are YAML files in scenarios/<JUR>/, money as strings parsed exactly; coverage is pairwise across jurisdiction, buyer kind, rail and edge case.
- 2026-11-17: Tax Knowledge sources live in knowledge/sources/<JUR>.yaml with 4 trust tiers; tier 1–2 must be on official domains.
- 2026-11-17: 42 fixed questions per jurisdiction; every answer needs a verbatim citation and two independent extractions before a profile can be active.
- 2026-11-17: Snapshots are append-only; change detection by text hash, with a structure-change flag and per-source health.
