# Security and compliance notes

## Deliberate non-features

This package does not contain:

- a reverse proxy for Antigravity model traffic;
- a private or undocumented Antigravity model HTTP API client;
- embedded OAuth client secrets or plugin-owned refresh-token storage;
- device fingerprint manipulation;
- quota-triggered account switching, 429 retry, or rate-limit evasion;
- custom model endpoint overrides such as `GOOGLE_GEMINI_BASE_URL`;
- automatic prompt-driven self-modification.

## Credentials

AGY stores account sessions through its own native mechanisms. The plugin only starts the CLI. A configured account `homeDir` changes `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, and `XDG_CACHE_HOME`, but the operating-system native keyring may remain shared. Reliable separation can require separate OS users or a user-owned wrapper command.

Account profile configuration may contain proxy credentials or explicit environment secrets. It is stored under the plugin state directory with mode `0600` where the host filesystem honors POSIX permissions. API responses return only proxy-presence/masked values and environment key names.

Quota collection is read-only: the plugin reads the current AGY access token from the official credential file in memory, sends it only to the official Cloud Code quota endpoints through the account's effective proxy, and never persists or returns either OAuth token. An expired or missing credential is reported as `auth-required`.

Account `commandArgs` and `runArgs` cannot override the stream protocol,
conversation, model, sandbox, or unsafe-permission flags owned by the plugin.
They also reject credential-shaped options and URLs with embedded credentials;
use the protected environment map or a trusted wrapper's own configuration.

## Permissions

Parent-owned AGY runs use a delegation-time snapshot from the DSH `sandboxPolicy` and `approval` services. The snapshot is immutable for the lifetime of the run or persistent session. Standard translations are:

- `danger-full-access`: no `--sandbox`, exactly one `--dangerously-skip-permissions`, and an AGY `init.permission_mode` of `always-proceed`;
- `workspace-write`: exactly one `--sandbox`, no bypass flag, and a confined AGY permission mode;
- `read-only`: fail before process creation with `AGY_DSH_READ_ONLY_UNSUPPORTED`;
- any other sandbox/approval tuple: fail closed with `AGY_DSH_CUSTOM_PERMISSION_UNSUPPORTED`.

Model-facing tools expose no permission selectors. Legacy `sandbox` and `unsafe_skip_permissions` values are accepted only at the non-model parentless/admin compatibility boundary, where widening still requires the explicitly deprecated `allowUnsafeSkipPermissions` gate. They are rejected for a parent-owned snapshot. A parent permission switch never mutates an existing child; a new delegation is required.

Run, session, final, metadata, and dashboard projections carry only safe permission facts (`source`, DSH modes, workspace root, session id, translation booleans, AGY echo, and capture time). Credentials, environment values, complete argv, and permission request payloads are never persisted in this field.

## Dashboard

The dashboard API is loopback-only unless `adminToken` is configured. When the DSH web server listens on all interfaces, remote API requests without a token are rejected. The token is kept only in browser `sessionStorage`.

## Parent-Agent wake policy

Run terminal delivery is a correctness rule, not a per-call preference. The fallback broker sends an idle owner through bounded `followup()`, a busy owner through `steer()`, and an exhausted idle owner through non-waking `inject()`. Only a real user message claim resets the automatic wake budget. Ordinary progress is rate-limited and latest-value coalesced; it never opens a model turn. Jobs-present compositions delegate this policy to `tool-jobs` and suppress the plugin's duplicate terminal notice. Every model-visible message is created with DSH `createUserMessage()` and carries bounded `notice` or `snapshot` provenance.

## Owner and artifact boundaries

Every Run and Session captures `ownerSessionId`, parent cwd, and allowed-root policy at creation. Model-facing status, wait, log, cancel, export, follow-up, session send, and artifact operations reject another session and reject legacy ownerless Runs. The local/admin dashboard is a separate authorization plane.

An explicit `output_path` is checked before process spawn and must remain under an authorized root. AGY never receives permission to write that host path directly; it returns bounded JSON-schema `artifact_content`, which the host validates and writes through a same-directory private temp file with Windows replacement/rollback. Failed content goes only to the private Run directory and is labeled `failed-with-output` while the protocol status remains `failed`.

## Logs

Raw NDJSON, stderr, prompts, commands, code snippets, tool outputs, paths, and model responses can contain secrets. Export is intentionally complete. Review and redact archives before sharing.

`telemetry.ndjson` records only ingress time, event/step identity, state, text-delta character count, and whether usage was present. It deliberately does not duplicate prompts, model text, tool parameters, tool output, credentials, or raw usage payloads. Aggregated metrics contain counts, durations, and token totals.
