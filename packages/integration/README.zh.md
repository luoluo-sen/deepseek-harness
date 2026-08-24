# integration/：外部运行时集成

[English](README.md) | 中文

本组将外部运行时接入 DSH 能力接缝，同时让官方运行时继续负责厂商认证和协议。

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`antigravity-orchestrator/`](antigravity-orchestrator/README.zh.md) | 在所有者隔离的 DSH Job 和持久领域状态中运行官方 AGY 任务 | 使用 `ctx.storageDomain`、`ctx.credentials`、`ctx.jobs`、`ctx.subprocess`、`ctx.subagents` 和 `ctx.tools` |
