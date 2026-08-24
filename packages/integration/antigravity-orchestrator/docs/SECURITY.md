# Security boundaries

- OAuth credentials belong to official AGY and the operating-system keyring.
- DSH durable records reject credential-shaped keys, token paths, HOME fields, and arbitrary environment maps.
- Public account DTOs omit CredentialRef, proxy references, and secret values.
- Only `GEMINI_API_KEY` may be resolved into a Gemini child environment; HOME, USERPROFILE, XDG, DSH, and arbitrary custom variables are rejected.
- Quota text is display-only and is never a routing or authentication gate.
- `external-worker` is fail-closed in this package until a trusted launcher seam is composed; no account can silently fall back to local `agy`.
- Dashboard API/export routes use the configured admin token; the static page never receives that secret. The browser can send a session-only token through `x-agy-admin-token`.
- Parent reads are fenced by Owner Session. A known Run requested by another Owner throws instead of becoming an ambiguous empty result.
- Exports contain sanitized normalized events and artifact references. Raw tool payload export is not enabled by default.
- Legacy import is source-read-only, secret-stripping, idempotent, and conflict-failing.
- HMR disposal awaits process-tree quiescence and Store write-chain drain.
- Persistent AGY session records contain only owner/account/status/conversation metadata; raw tool inputs are omitted unless the explicit payload policy is enabled.

Do not share an export without reviewing code, commands, paths, partial output, and artifact references.
