# dsh-antigravity-orchestrator

A DeepSeek Harness plugin that directly operates the official Google Antigravity `agy` CLI through DSH subprocess seams.

It provides:

- a native `SubagentProvider` named `antigravity`;
- model-facing run/follow-up/status/log/cancel/account/login/export tools;
- official Cloud Code model quota observations exposed to the dashboard and model-facing tools;
- live AGY-reported token usage, response-duration-derived TPS, historical replay, and retained-run aggregation;
- in-page official browser or remote-SSH AGY authentication with automatic OAuth selection and callback-code handoff;
- multiple account profiles with optional HOME/XDG isolation and wrapper commands;
- manual, healthy round-robin, or least-recently-used account selection;
- standard HTTP/SOCKS proxy environment variables;
- per-run AGY model, effort, agent, and timeout selection; parent-owned runs inherit the DSH permission snapshot;
- live NDJSON telemetry, bounded parent-Agent supervision, optional active parent wake/steering, and complete ZIP logs;
- a same-origin dashboard under `/agy` when `ctx.webServer` is available;
- Cordis-scoped hot unload and complete child-process cleanup.

## Compliance boundary

The package contains no Antigravity private model proxy, device fingerprint manipulation, or quota-triggered account failover. AGY owns browser OAuth, its callback, token storage, model requests, permissions, and tool behavior. For the read-only quota view, the plugin reads the current AGY access token in memory and calls the official Cloud Code quota endpoints; it never stores or returns access/refresh tokens.

Tasks use AGY's official `--input-format stream-json` protocol over stdin, so prompts are not placed in the operating-system process arguments. Progress and results use the official `--output-format stream-json` event stream.

Round-robin selection occurs before a new independent run. A 429/quota failure ends that run and is reported; the plugin never retries or switches accounts in response.

The dashboard automatically selects Google OAuth, exposes the CLI authorization URL, submits a pasted authorization code or full callback URL to the matching live CLI login process, and confirms the official first-run workspace trust prompt. No second terminal is required.

## Install

Install the official `agy` CLI first, then:

```sh
dsh plugin --profile web add ./dsh-antigravity-orchestrator-0.6.10.tgz
dsh --profile web
```

Open the actual DSH web port at `/agy`, commonly:

```text
http://127.0.0.1:3080/agy
```

The package is prebuilt ESM and has no installation build script.

## Proxy IP pool

The `/agy/` dashboard includes a Proxy IP tab owned by this plugin, independent of FlClash. Add SOCKS5/HTTP nodes, test TCP reachability, choose a default pool node, or pin an account to a specific node. Login, model probes, and runs resolve the account's pool selection before spawning the official CLI; passwords are stored locally and only `passwordConfigured` is returned.

The account view also shows official model quota. `antigravity_quota` refreshes one account; `antigravity_accounts` can refresh all enabled accounts. Quota errors remain explicit and do not trigger account switching.

Run detail and `antigravity_status` expose AGY-reported input/output/thinking/cache-read tokens plus throughput derived from completed `agent_response` durations. `antigravity_usage` aggregates retained runs by window/account/model. TPS is explicitly an AGY-observed average, not a provider decoder benchmark; cache-read tokens remain separate from AGY total tokens.

## Configuration

After installing the bundle, target its existing row in the profile `cordis.patch.yml`:

```yaml
- id: antigravity-orchestrator
  config:
    providerName: antigravity
    routePrefix: /agy
    defaultProxy: ''
    defaultRotationMode: round-robin
    defaultLoginMethod: google-oauth
    enableWeb: true
    adminToken: 'replace-with-a-long-random-token'
    rejectUnauthenticatedRemote: true
    allowArbitraryCwd: false
    allowedRoots:
      - /path/to/projects
    # Parent-owned runs always inherit DSH. This fallback is for dashboard/admin calls without a parent Agent.
    parentlessPermissionMode: workspace-write
    enforceAgyPermissionEcho: true
    defaultSupervision: milestones
    defaultWakeParent: false
    printTimeout: 30m
```

Do not insert the same entry id a second time.

Run state is authoritative in the normalized append-only RunLedger. When DSH Jobs are mounted, a background call returns both `runId` and `jobId`; `tool-jobs` owns completion delivery and `job_output(wait=true)` waits without polling. Without Jobs, the fallback broker delivers terminal facts exactly once (idle `followup`, busy `steer`, bounded wake budget) and `antigravity_status(wait=true, since_event=...)` provides cursor waiting. Ordinary progress is latest-value coalesced and does not open model turns. `wake_parent` remains a deprecated compatibility field and no longer controls terminal correctness.

Use `output_path` only for an explicitly authorized structured deliverable. The host passes a bounded JSON Schema to AGY, validates `artifact_content`, and atomically replaces the target. Failed runs retain usable response/artifact data as `failed-with-output` without overwriting the formal target.

Persistent multi-turn work uses `antigravity_session_start`, `antigravity_send`, `antigravity_session_status`, `antigravity_session_close`, and `antigravity_cancel_turn`. Each session has one outstanding serialized turn; Session, Conversation, Run, and Job IDs are distinct.

### Permission inheritance

Every parent-owned run captures `ctx.sandboxPolicy.resolve({ session: parentAgent.session })` and the effective `ctx.approval` policy before the first asynchronous preparation step. The immutable snapshot is translated as follows: `danger-full-access` becomes one `--dangerously-skip-permissions` flag (and no `--sandbox`); `workspace-write` becomes one `--sandbox` flag (and no bypass); `read-only` and non-standard sandbox/approval tuples fail before AGY process creation. A later parent switch never mutates an existing run or persistent session; cancel and delegate again to obtain a new snapshot. Safe permission facts are included in run/session summaries, while credentials and raw sensitive argv are excluded.

## Multi-account caveat

AGY uses the operating system's native secure keyring. A profile `homeDir` isolates ordinary HOME/XDG files but may not isolate the OS keyring. For strict account separation, use separate OS users or a user-owned wrapper command per account.

## Documentation

See:

- `README.zh.md` for the complete Chinese guide;
- `docs/ARCHITECTURE.md`;
- `docs/SECURITY.md`;
- `docs/OPERATIONS.md`.

## Validation

The delivered artifact is accepted by the black-box `e2e/run.mjs` flow: real DSH HTTP/PTY boundaries cover automatic OAuth selection, POST/GET callback-code handoff, post-login probing, healthy account rotation, and proxy environment propagation. Playwright covers the rendered dashboard, authorization link, and paste-to-submit flow. `node --check` is a syntax gate only, not the acceptance test.
