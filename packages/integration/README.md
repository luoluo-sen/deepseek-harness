# integration/ — external runtime integrations

English | [中文](README.zh.md)

This group adapts external runtimes to DSH capability seams while leaving vendor authentication and protocol ownership with the official runtime.

| Package | Role | ctx keys |
|---|---|---|
| [`antigravity-orchestrator/`](antigravity-orchestrator/README.md) | Runs official AGY work under owner-fenced DSH jobs and durable domain state | consumes `ctx.storageDomain`, `ctx.credentials`, `ctx.jobs`, `ctx.subprocess`, `ctx.subagents`, and `ctx.tools` |
