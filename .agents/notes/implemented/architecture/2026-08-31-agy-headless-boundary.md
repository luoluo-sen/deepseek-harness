# Agent Note: AGY headless boundary: verified one-shot mode, decision settlement, and usage audit

Status: implemented

English | [中文](2026-08-31-agy-headless-boundary.zh.md)

## Problem

The orchestrator was written against the AGY 0.6.x-era stream-json surface. Verified against local CLI 1.1.20 (changelog through 1.1.22), four gaps held: (1) cold-resume adopted whatever conversation id the CLI reported, silently stranding the old context when resume missed; (2) `decision-required` was a one-way notice — the question reached the owner but no answer could ever reach the CLI, and the pending turn only ever resolved by timeout or whole-run cancel; (3) official `result` usage accounting and `subagent_info` delegation events were invisible to the audit chain (usage existed only as display-only `/usage` text, subagents collapsed into generic diagnostics); (4) every run paid persistent-session cost even for independent single-turn subtasks the CLI's `--print` mode serves natively.

## Decision

**Conversation drift fails closed.** The first conversation id observed after a cold resume must equal the requested id or the session is destroyed through the existing protocol-failure path (`verifyConversationId` in `agy-session.ts`). Later turns adopt new ids freely — the check is resume-correctness, not immutability.

**Decisions settle through `ctx.approval`, and rejection is the honest exit.** AGY's stream-json input protocol has no answer event (verified in CLI help, changelog, and the 1.1.12 note that headless runs settle choices themselves). So an approval cannot resume the waiting turn; it decides the run's fate: `allowed-once` steers the question to the owner and keeps the run alive; `rejected`, `cancelled`, and fail-closed `unavailable` all cancel the run. `unavailable` cancels rather than defers because with nobody to approve, the requested action must not proceed — and a deferred AGY turn is one nobody can ever answer. This reuses the DSH approval seam's audit (owner session log) and policies (`ask` interactive, `never` deterministic-reject for headless) instead of inventing a parallel mechanism. Terminal-run acknowledgement drops stale pending decisions (`dropDecisionsForRuns`) so a completed run cannot trigger a posthumous approval.

**Usage and subagents become first-class events.** `result.usage` parses into a strict `usageTokens` record (input/output/thinking/cache-read/total, all validated safe non-negative integers) emitted as an authoritative `usage` event and projected onto the run (`usageTokens` column). `subagent_info`/`subagent_update` emit `tool-start`/`subagent` events with correlation ids (conversation id, log uri, name) whitelisted in `subagentPayload` — full payloads still gated behind `persistToolPayloads`. Both stay display/audit-only, honoring the quota policy's "never a routing input" rule.

**One-shot is an execution mode, not a separate executor.** `PreparedRun.executionMode` (`persistent` | `oneshot`, Config default, per-request and per-tool-call override) branches inside `OfficialAgyExecutor`. A one-shot run spawns one `--print --output-format stream-json` process, streams the same normalized events through the same `parseAgyLine`, and settles from the CLI's terminal `result` or its exit code — no session pool, no conversation resume (`oneShotArgv` deliberately omits `--conversation`). Config carries the `--add-dir` whitelist, optional `--json-schema` (CLI enforces the schema on the final result — validation at the process boundary, per the repo's boundary-validation rule), and `--print-timeout` bound.

## Alternatives considered

Deferring decisions (`unavailable` → keep queued): rejected — the input protocol can never answer a queued AGY turn, so deferral converts a fail-closed state into an unbounded hang with an idle process. Synthesizing an answer event into stdin: rejected — no such event exists in the protocol; inventing one risks undefined CLI behavior and an unauditable divergence. Parsing usage out of `/usage` text: rejected — the quota policy forbids parsing that text for anything but display, and `result.usage` is authoritative. A separate one-shot executor class: rejected — the modes share argv resolution, auth, parsing, and the ledger; only process lifetime differs, and `run.executionMode` expresses exactly that difference.

## Verification

26 files / 102 tests green (`pnpm vitest run packages/integration/antigravity-orchestrator`), package `tsc --noEmit` clean, `gen-tool-catalog --check` up to date. New coverage: cold-resume mismatch destroys the session; matching/forked ids adopt; all four approval outcomes; usage parse including malformed rejection; subagent event shape; one-shot argv construction and empty-argument rejection; one-shot completion with usage event and non-zero-exit failure. The `verify-cordis-config` acp-profile failure pre-dates this change (fails identically on clean HEAD).

## Consequences

A run that requests a decision now carries an approval ask/outcome pair in its owner session log, so decision history is replayable with the session. Headless deployments using approval policy `never` deterministically cancel decision-requiring runs instead of hanging them — the failure mode shifts from idle-process timeout to an immediate, audited cancel. Run projections carry `subagentCount` and `usageTokens`; existing durable rows replay unchanged because both fields default (0 and absent). The public run DTO and owner digest surface both fields. `executionMode` is a new required `PreparedRun` field, so out-of-tree `RunManager.prepare` callers must pass it (in-tree callers default through the Config). A pending `--add-dir` whitelist stays Config-declared; per-request directory expansion would need its own security review against the same boundary the whitelist exists to hold.
