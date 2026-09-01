# Architecture

```text
official agy CLI
      | persistent stream-json via ctx.subprocess        oneshot --print via ctx.subprocess
      v                                                            v
Session pool (one in-flight turn per owner/account) -> OfficialAgyExecutor -> RunManager -> RunLedger -> AntigravityDomainStore
                                      |                 |
                                      |                 +-- SQLite routed domain
                                      +-- DSH Jobs projection
                                      +-- owner-scoped Parent Digest
```

`run_events` is the source of truth. `runs` is a cacheable projection. Event-first writes are intentionally not described as a transaction: if the process stops between the two writes, startup replay repairs the projection.

Two execution modes share one executor and one ledger. `persistent` keeps one stream-json process per owner/account and resumes through the official conversation id; a cold resume reporting a different conversation id is a protocol failure that destroys the session, never a silent adoption. `oneshot` spawns one `--print` process per run that exits with its terminal result, optionally under a Config-declared `--add-dir` whitelist and a `--json-schema` enforced on the final result. Official `result` usage accounting is recorded as an authoritative `usage` event and projected into `usageTokens`; subagent delegation (`subagent_info`) is a first-class `tool-start`/`subagent` event with its correlation ids preserved. Both usage and subagent data are display/audit-only, never routing inputs.

Authentication is a launch-time policy. The plugin has no token-file reader, no private Cloud Code endpoint, and no account HOME isolation.

`external-worker` records a trusted worker reference but fails closed until a host composes a worker launcher. The local executor never silently falls back to a local AGY process for that mode.

Pending decisions settle through the DSH approval seam. AGY's stream-json input defines no answer event, so `allowed-once` steers the question to the owner while every other outcome — including fail-closed `unavailable` — cancels the run. Approval asks and outcomes are audited in the owner session log by the approval service itself.

All Cordis contributions are effect-scoped. Runtime teardown drains Jobs, process trees, Session brokers, waiters, listeners, and Store writes.
