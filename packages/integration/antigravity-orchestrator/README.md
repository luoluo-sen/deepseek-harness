# @deepseek-ai/dsh-antigravity-orchestrator

English | [中文](README.zh.md)

Official Antigravity CLI integration for DeepSeek Harness.

## Ownership

- DSH owns normalized run events and rebuildable run projections in the `antigravity_orchestrator` Storage Domain v1.
- DSH Jobs owns background lifetime, cancellation, output reads, and terminal completion notices.
- Official `agy` owns Google OAuth and the operating-system keyring. The plugin never reads token files.
- A `gemini-api-key` account stores only a DSH `CredentialRef`; the key exists only in the child process environment for one launch.
- An `external-worker` account stores a trusted launcher reference, not a directory or credential.

## Durable layout

The profile routes this domain to `$DSH_HOME/storage.sqlite3` and routes DSH SessionPersistence to the per-session JSONL logs under `$DSH_HOME/sessions/`. The plugin does not resolve either path and does not create a plugin-owned directory.

Tables are `accounts`, `settings`, `runs`, `run_events`, `agy_sessions`, and `artifacts`. `run_events` is authoritative. Writes persist an event before its snapshot; startup replays events and repairs a split write.

## Quota

`quotaMode` defaults to `disabled`. Optional `cli-text` runs a separate official `/usage` command for administrator display only. The text is never parsed for routing, account health, or authentication decisions.

Per-turn token usage from official `result` events (`usageTokens`: input/output/thinking/cache-read/total) is recorded as an authoritative `usage` event and accumulated in the run projection. Usage is display-only accounting and never a routing, health, or authentication input.

## Execution modes

`executionMode` selects per deployment (and per request) between `persistent` and `oneshot`. A persistent run keeps one stream-json process per owner/account and supports multi-turn conversation resume through the official `conversation_id`; a cold resume that reports a different conversation id destroys the session instead of silently adopting the new one. A one-shot run executes a single official `--print` turn that exits with its result: it never resumes prior context and is the cheaper mode for independent, boundary-clear subtasks. One-shot runs may carry a Config-declared `--add-dir` workspace whitelist, an optional `--json-schema` enforced on the final result at the process boundary, and a `--print-timeout` bound.

## Jobs and sessions

Run preparation is process-free. A Jobs producer performs preflight, then starts the prepared Run and links the registry-issued JobId. Ordinary progress is coalesced; `decision-required` steers the owner immediately. Terminal delivery comes from Jobs exactly once.

Persistent stream-json sessions allow one in-flight prompt and exactly one result. A protocol error, abort, or process exit destroys the session. Cold recovery uses the official conversation id.

## Decisions

AGY's stream-json input defines no answer event, so an approval cannot resume a waiting turn. A pending decision is settled through the DSH approval seam (`ctx.approval`, fail-closed, audited in the owner session log): `allowed-once` steers the question to the owner and keeps the run alive; every other outcome — including the fail-closed `unavailable` — cancels the run, because with nobody to approve it the requested action must not proceed.

## Export and migration

Exports are generated from Store records into an OS temporary ZIP and deleted after delivery or timeout. They contain sanitized events and references, not raw credentials or a durable Run directory.

`tools/legacy_transform.py` is read-only and removes credential-shaped fields, home directories, and environment maps. `importLegacyBundle()` is idempotent and rejects conflicts. Only an explicit verified archive operation renames the old directory to a `.legacy-readonly.<timestamp>` backup; nothing auto-deletes it.

## Web dashboard

When the Web profile loads this package's client bundle, Settings includes an `AGY` section. Selecting it preserves browser history and opens the same-origin dashboard path configured by `routePrefix`; removing or disabling the package removes the entry. The dashboard remains a full page rather than an iframe inside Settings.

## Configuration

Use `cordis.patch.yml` in a profile that already provides `storage`, `storage-domain`, `credentials`, `subprocess`, `jobs`, and the owner-scoped `tool-jobs` preset controller.

## Model Experience

### Delegation tools and completion notices

#### What the model sees

The model sees the `antigravity_run`, `antigravity_status`, and `antigravity_cancel` schemas. A background start returns the owned RunId and JobId; DSH Jobs later supplies one terminal notice containing status, error, partial-output, artifact, and recommended-action fields. Parent pre-step context contains one bounded semantic Run snapshot, while `decision-required` arrives as an immediate steering message.

#### Token effect

Each request carries the three tool schemas. Active or unread terminal Runs add one bounded snapshot of at most 4,000 characters; event-sequence-only changes do not repeat it. A background Run adds one terminal Jobs notice, and ordinary progress adds no standalone model turn.

#### KV Cache effect

The stable tool schemas remain in the reusable request prefix. Run snapshots and completion notices are append-only suffix content; semantic fingerprints prevent diagnostic-only event changes from invalidating the suffix again.

## Known Limitations and Deferred Work

- **One Google identity per OS user** — `keyring-single` cannot rotate several Google OAuth identities inside one keyring. Use separate users, containers, or `external-worker` launchers for that isolation.
- **External-worker is fail-closed until a launcher is composed** — the account mode records and exposes a trusted `workerRef`, but this package does not invent a local or remote worker transport; it rejects a run rather than silently launching local `agy`.
- **Quota is not machine-routable** — `cli-text` is administrator display text. It provides no stable percentage or routing score.
- **Dashboard authentication is explicit** — the static page is public, while API/export routes require `x-agy-admin-token` when configured; enter it in the session-only Settings field or let a trusted reverse proxy inject it.
- **Full Web product boot depends on Client artifacts** — the package HTTP route and static console are tested directly, but the repository Web profile also requires the separately built DSH Client bundles.
- **Exports omit raw tool payloads** — exports contain normalized events and parent-session summaries. A future full-payload export needs a separate administrator authorization and disclosure design.
