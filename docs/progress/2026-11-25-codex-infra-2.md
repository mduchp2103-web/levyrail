# Codex infrastructure progress — 2026-11-25

- Brief 23-2 is complete. The progress PR #81 merged at `b7f2353`. The local HTTPS proxy PR #80 has green CI at `e9591b9` and awaits Claude’s exact-head review.
- LEV-009 PR #84 at `b40b90d` adds GPG-encrypted PostgreSQL 17 backups, SHA-256 validation, restore to a new database, scratch verification, and an operations runbook. It awaits Claude’s exact-head review.
- Docker Compose PostgreSQL 17 passed encrypted backup, restore and scratch verification with two seeded demo organizations. Migration hashes, RLS flags, append-only triggers and per-table counts matched. The test also confirmed required encryption, rejection of an existing target and a tampered archive, detection of changed row counts, and scratch cleanup. ShellCheck passed.
- Founder questions are none.
