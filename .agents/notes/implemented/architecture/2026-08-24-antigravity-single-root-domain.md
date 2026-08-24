# Agent Note: Antigravity uses one DSH-owned durable domain and official AGY authentication

Status: implemented

English | [中文](2026-08-24-antigravity-single-root-domain.zh.md)

## Problem

An Antigravity integration can appear isolated by assigning each account a plugin-owned HOME and writing state, run logs, token-derived quota data, and exports below that directory. The isolation is false for Google OAuth because the operating-system keyring remains user-scoped, while the extra root duplicates DSH ownership, fragments recovery, and lets run files disagree with Jobs and parent notifications. Reading vendor token files and private quota endpoints also makes authentication and routing depend on undocumented formats.

## Decision

`@deepseek-ai/dsh-antigravity-orchestrator` stores every DSH-managed durable value in Storage Domain `antigravity_orchestrator` version 1. The domain has `accounts`, `settings`, `runs`, `run_events`, `agy_sessions`, and `artifacts`; the profile routes it to `$DSH_HOME/storage.sqlite3`. DSH SessionPersistence uses the distinct `$DSH_HOME/sessions.sqlite3`. The plugin resolves neither path and creates no durable directory.

`run_events` is authoritative. A Run commit writes the normalized event before its rebuildable `runs` projection on one serialized Store chain, publishes memory only after both writes settle, and repairs an interrupted event/snapshot pair by replay during startup. Event retention writes a full projection checkpoint before deleting an old prefix. Secrets, raw token deltas, arbitrary environment maps, and unbounded stderr are not part of the durable event schema.

Authentication is selected by account mode. `keyring-single` starts official AGY with the operating-system user's current Google identity and reads no token file. `gemini-api-key` resolves one DSH CredentialRef per launch and exposes only `GEMINI_API_KEY` to that child. `external-worker` names a trusted launcher that owns its authentication. HOME, USERPROFILE, XDG, DSH, and arbitrary child-environment overrides are rejected.

DSH Jobs owns background admission, owner fencing, cancellation, output reads, and completion notices. The plugin prepares a Run without starting AGY, starts it only inside the Jobs producer after preflight, then records the issued JobId. Progress is one replaceable snapshot, `decision-required` steers the owner, and no plugin-specific boolean controls terminal awareness. Persistent stream-json processes admit one prompt at a time and consume exactly one result; a framing error destroys the process.

Quota mode defaults to `disabled`. `cli-text` can run one standalone official `/usage` command for administrator display, but its text has no route, account-disable, or authentication projection. Exports are bounded Store snapshots written to OS temporary storage and deleted after delivery. Legacy import strips secrets, validates replay, rejects conflicts, and exposes a separate verified rename to a read-only backup; it never deletes the source.

## Alternatives considered

**Keep per-account HOME directories for multiple Google identities.** Rejected because filesystem configuration does not isolate an operating-system keyring and would continue to promise rotation the process cannot enforce. Separate OS users, containers, or trusted workers provide the real isolation boundary.

**Persist one state JSON file and one directory per Run.** Rejected because it creates competing authorities for lifecycle, logs, Jobs, and parent context. A normalized event stream plus rebuildable projection gives recovery one source and makes split writes explicit.

**Continue parsing vendor tokens and private quota endpoints.** Rejected because their paths, schemas, expiry behavior, and endpoints are not public AGY contracts. A display-only official CLI invocation keeps quota observation outside routing correctness.

**Deliver terminal status through plugin wake/follow-up logic.** Rejected because DSH Jobs already owns owner-relative idle follow-up, busy injection, cancellation, and exactly-once settlement. A second notifier would duplicate terminal delivery and budgets.

## Consequences

The integration gains one DSH-owned durable root, event replay, owner-fenced reads, deterministic retention, truthful authentication modes, and one completion owner. Crash recovery can observe an event ahead of its projection, so every consumer treats `runs` as a cache and the Store repairs it before publishing runtime state.

The integration gives up transparent same-user multi-OAuth rotation, parsed quota percentages, permanent per-Run raw logs, and durable export archives. Administrators who need multiple Google identities use external isolation; users who need quota details inspect official text; exports and raw process diagnostics are intentionally short-lived.

Verification includes real Storage and Session SQLite integrity checks, a real JobsLocal composition, value-free HTTP tests, Loader/HMR disposal, idempotent legacy import, temporary export cleanup, and five race families with 1,000 iterations each. A complete Web product boot still depends on the repository's Client build artifacts, which are outside this package's runtime decision.
