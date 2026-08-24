# Operations

## State directory

Default:

```text
$DSH_HOME/antigravity-orchestrator
```

or, when `DSH_HOME` is absent:

```text
~/.dsh/antigravity-orchestrator
```

Layout:

```text
state.json
runs/<run-id>/
  meta.json
  prompt.txt          # only when persistPrompts is enabled
  events.ndjson       # exact AGY stdout event lines
  run-ledger.ndjson   # normalized authoritative lifecycle/event ledger
  partial-artifact.txt # failed structured output, never the authorized target
  telemetry.ndjson    # plugin ingress timing metadata; no prompt/tool payload copies
  stderr.log
  final.json
  antigravity-run-<run-id>.zip
```

## Account selection

- `manual`: uses `defaultAccountId` unless a tool/UI call names another account.
- `round-robin`: advances once for each new run.

A selected account remains fixed for the entire run. Quota/rate-limit failures are recorded as terminal outcomes and never trigger a retry or account change.

## Permission inheritance

Parent-owned calls capture the DSH `sandboxPolicy` and `approval` facts synchronously at delegation. The capture happens before archive hydration, account selection, executable resolution, or any other asynchronous preparation. A run keeps that immutable snapshot even if the parent session later records a different mode. Persistent sessions capture once at process creation and reuse the same translation for every serialized turn.

For dashboard/admin calls with no parent Agent, set `parentlessPermissionMode` to `workspace-write` or `danger-full-access`. The deprecated `defaultSandbox` and `allowUnsafeSkipPermissions` fields are accepted only for migration/compatibility; they are never consulted for a parent-owned run. A `read-only` parent or a custom sandbox/approval tuple fails before AGY spawn. If AGY reports an unexpected `init.permission_mode`, the run is failed and the process is terminated before tool output is trusted.

## Supervision

For a leader Agent, start `antigravity_run` with `background: true` and one of:

- `errors`: terminal and error notices only;
- `milestones`: periodic completed-tool counts plus errors and terminal result;
- `verbose`: every completed tool step;
- `off`: no ordinary progress delivery; terminal ownership facts still settle through Jobs or the fallback broker.

When `tool-jobs` is mounted, the result includes a one-to-one `jobId`; use `job_output(wait=true)` for Job completion/output. `antigravity_status(wait=true, since_event=...)` remains the AGY telemetry/cursor view. Without Jobs, terminal delivery uses the plugin fallback broker and the same cursor API. Complete raw logs are available through `antigravity_export` or the dashboard.

`wake_parent` is retained only as a deprecated compatibility field. It does not disable terminal delivery or turn every progress event into a model wake. Parent snapshots are derived at `agent/pre-step`, so a model can recover current owned runs after a missed notification without polling.

Persistent sessions use:

- `antigravity_session_start` to create an owner-scoped piped process;
- `antigravity_send` for one turn at a time (each turn has a Run/Job id);
- `antigravity_session_status` to inspect Session/Conversation/Turn state;
- `antigravity_session_close` for graceful stdin close;
- `antigravity_cancel_turn` to terminate the process and cold-resume by conversation id when needed.

`antigravity_status` includes live/final token and throughput metrics. `antigravity_usage` aggregates retained runs. Output TPS is derived from AGY-reported output tokens divided by summed completed model-response durations; it is not a provider decoder benchmark. Final result usage is authoritative, while per-step usage supplies live progress and reconciliation.

## Proxy profiles

A proxy URL is copied to:

```text
HTTP_PROXY HTTPS_PROXY ALL_PROXY
http_proxy https_proxy all_proxy
```

`NO_PROXY`/`no_proxy` default to loopback hosts. HTTP and SOCKS URLs can be configured, but actual protocol support depends on the official AGY CLI and its networking stack.
