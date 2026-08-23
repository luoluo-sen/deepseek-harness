# Architecture

```text
DeepSeek Harness
  ├─ ctx.subagents: native provider name `antigravity`
  ├─ ctx.tools: model-facing control and observation tools
  ├─ ctx.subprocess: official agy process and terminal ownership
  ├─ optional ctx.webServer: same-origin dashboard/API under /agy
  └─ Cordis Fiber: owns all registrations, routes, processes, and cleanup

Account profile
  ├─ command + wrapper arguments
  ├─ optional HOME/XDG directory isolation
  ├─ optional standard proxy environment
  ├─ default model / effort / agent
  └─ health and discovered `agy models` catalog

RunLedger (authoritative append-only normalized state)
  ├─ eventSeq cursor + waiters + replayable run-ledger.ndjson
  ├─ first-wins terminal claim across result/close/cancel/watchdog/dispose
  ├─ ownerSessionId authorization and restart orphan reconciliation
  ├─ DSH Job projection (when jobs + tool-jobs are mounted)
  ├─ coalesced parent progress + bounded idle followup/busy steer terminal delivery
  ├─ bounded pre-step parent snapshot persisted through DSH Session Log
  ├─ failed-with-output classification and structured artifact materialization
  ├─ Run ↔ Job ↔ Conversation identity kept distinct
  └─ full ZIP export on demand

One-shot run process
  ├─ `prepare()` resolves account/cwd/executable without spawning
  ├─ `startPrepared()` synchronously publishes the process inside Job `run()`
  ├─ official `stream-json` stdin/stdout and raw protocol evidence
  └─ DSH subprocess `waitForExit()` guarantees process-tree quiescence

Persistent AGY session
  ├─ one piped official process per session
  ├─ `IDLE ↔ BUSY` with exactly one outstanding serialized Turn
  ├─ each Turn has its own RunLedger/Job projection
  ├─ `conversation_id` is distinct from Session, Run, and Job ids
  └─ cancel uses process termination plus conversation-id cold resume; no undocumented control frames
```

## Responsibility boundaries

- **AGY owns authentication and model traffic.** The plugin does not proxy model traffic or call a private model endpoint; the quota observer reads the current AGY access token in memory only to call the official read-only Cloud Code quota endpoints.
- **DSH subprocess owns process-tree termination.** The plugin does not call `child_process` directly.
- **The account router selects exactly once.** There is no quota-error retry or transparent account failover.
- **The RunLedger is the only run authority.** Dashboard/SSE, DSH Job, parent digest, status waits, exports, and metrics are projections; none keeps an independent lifecycle state.
- **The parent Agent receives bounded, source-attributed observations.** Ordinary progress is latest-value coalesced and never opens a model turn. Terminal facts are delivered exactly once: idle `followup()` under a bounded wake budget, busy `steer()`, exhausted idle `inject()`. Real user input resets the budget. Messages use DSH `createUserMessage()` with `notice`/`snapshot` provenance.
- **Explicit artifacts are host-owned.** `output_path` is authorized before spawn; AGY returns schema-bound `artifact_content`; the host validates and atomically replaces the target. Failed output is preserved privately without changing the formal target.

## Iteration model

“Self-evolution” means:

1. versioned state migrations;
2. editable account/model/supervision/task-policy settings;
3. additive tool/provider/UI modules;
4. Cordis hot unload/reload with complete cleanup;
5. external review of exported logs.

It deliberately does **not** mean that the plugin rewrites or executes new versions of its own source code.
