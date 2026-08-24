# Operations

Before enabling the profile:

1. Stop all DSH processes sharing the target DSH home.
2. Run `dsh --profile web --dump-config` and confirm one `storage-sqlite`, one `session-persistence-sqlite`, JSONL disabled, and distinct `storage.sqlite3`/`sessions.sqlite3` paths.
3. Run `tools/legacy_transform.py --source <legacy-dir> --output <bundle.json> --dry-run` and review warnings.
4. Apply `importLegacyBundle()` and record its source SHA-256 and mutation count.
5. Keep the legacy source read-only until the rollback period ends.

Maintenance uses `AntigravityDomainStore.maintain({ dryRun: true })` first. Active Runs are never deleted. Expired terminal data is removed in artifact, event, then run order. Oversized event streams receive a replay checkpoint before older events are removed.

An export path is temporary. The delivery owner must call `complete()` or `fail()` in a `finally` path; the export API never writes that path into Run state.
