# Architecture

```text
official agy CLI
      | persistent stream-json via ctx.subprocess
      v
Session pool (one in-flight turn per owner/account) -> OfficialAgyExecutor -> RunManager -> RunLedger -> AntigravityDomainStore
                                      |                 |
                                      |                 +-- SQLite routed domain
                                      +-- DSH Jobs projection
                                      +-- owner-scoped Parent Digest
```

`run_events` is the source of truth. `runs` is a cacheable projection. Event-first writes are intentionally not described as a transaction: if the process stops between the two writes, startup replay repairs the projection.

Authentication is a launch-time policy. The plugin has no token-file reader, no private Cloud Code endpoint, and no account HOME isolation.

`external-worker` records a trusted worker reference but fails closed until a host composes a worker launcher. The local executor never silently falls back to a local AGY process for that mode.

All Cordis contributions are effect-scoped. Runtime teardown drains Jobs, process trees, Session brokers, waiters, listeners, and Store writes.
