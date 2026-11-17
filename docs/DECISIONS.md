# Decisions

- 2026-11-17: Name is Levyrail (formerly Correctsign).
- 2026-11-17: TypeScript monorepo (pnpm), Node 24 LTS, Vitest + fast-check.
- 2026-11-17: Money as bigint minor units + exact rationals; one rounding function only, used at document level.
- 2026-11-17: Postgres 17 + Drizzle; money columns are unconstrained numeric with integer checks (int8 is too small for wei).
