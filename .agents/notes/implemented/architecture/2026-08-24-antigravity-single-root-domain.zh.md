# Agent Note: Antigravity uses one DSH-owned durable domain and official AGY authentication

Status: implemented

[English](2026-08-24-antigravity-single-root-domain.md) | 中文

## Problem

Antigravity 集成如果给每个账号分配插件自有 HOME，并在该目录写状态、运行日志、Token 派生配额和导出，看似实现了隔离。Google OAuth 的操作系统密钥环仍按用户共享，因此这种隔离并不成立；额外持久根还会重复 DSH 的所有权、分裂恢复来源，并使运行文件、Jobs 和父级通知互相不一致。读取厂商 Token 文件和私有配额端点也会让认证与路由依赖未公开格式。

## Decision

`@deepseek-ai/dsh-antigravity-orchestrator` 将全部 DSH 管理的耐久数据写入 Storage Domain `antigravity_orchestrator` version 1。领域包含 `accounts`、`settings`、`runs`、`run_events`、`agy_sessions` 和 `artifacts`，Profile 将其路由到 `$DSH_HOME/storage.sqlite3`；DSH SessionPersistence 使用不同的 `$DSH_HOME/sessions.sqlite3`。插件不解析这两个路径，也不创建自己的耐久目录。

`run_events` 是事实源。一次 Run 提交在同一串行 Store 写链中先写归一化事件，再写可重建的 `runs` 投影；两次写均完成后才发布内存状态。启动时通过重放修复中断的 event/snapshot 写入。Retention 在删除旧事件前先写完整投影 checkpoint。Secret、原始 Token Delta、任意环境映射和无限 stderr 不进入耐久事件 Schema。

认证按账号模式选择。`keyring-single` 使用操作系统用户当前的 Google 身份启动官方 AGY，不读取 Token 文件。`gemini-api-key` 每次启动解析一个 DSH CredentialRef，只向该子进程提供 `GEMINI_API_KEY`。`external-worker` 记录负责认证的可信启动器。HOME、USERPROFILE、XDG、DSH 和任意子进程环境覆盖都会被拒绝。

DSH Jobs 负责后台准入、Owner 隔离、取消、输出读取和完成通知。插件在不启动 AGY 的前提下准备 Run，仅在 Jobs Producer 完成 Preflight 后启动，再记录返回的 JobId。Progress 合并为一个可替换 Snapshot，`decision-required` 立即 Steer Owner，终态感知不受插件布尔参数控制。Persistent stream-json 进程同时只接收一个 Prompt，每轮恰好消费一个 Result；协议错误会销毁进程。

Quota 默认 `disabled`。`cli-text` 可以为管理员运行一次独立官方 `/usage` 命令，但文本不产生路由、账号禁用或认证投影。Export 将有界 Store Snapshot 写入 OS 临时目录并在交付后删除。Legacy Import 删除 Secret、验证重放、拒绝冲突，并将“校验后重命名为只读备份”作为独立操作；它不会删除源目录。

## Alternatives considered

**用每账号 HOME 支持多个 Google 身份。** 拒绝，因为文件系统配置无法隔离操作系统密钥环，还会继续承诺进程无法强制执行的轮换。独立 OS 用户、容器或可信 Worker 才是真实隔离边界。

**保留一个状态 JSON 和每 Run 一个目录。** 拒绝，因为这会为生命周期、日志、Jobs 和父级上下文建立多个事实源。归一化事件流与可重建投影让恢复只有一个来源，也明确表达分裂写入。

**继续解析厂商 Token 和私有配额端点。** 拒绝，因为其路径、Schema、过期行为和端点都不是公开 AGY 合约。只显示官方 CLI 文本可以让配额观察脱离路由正确性。

**通过插件 wake/follow-up 逻辑投递终态。** 拒绝，因为 DSH Jobs 已负责按 Owner 区分的 idle follow-up、busy inject、取消和 first-wins settlement。第二个通知器会重复终态投递和预算。

## Consequences

该集成获得一个 DSH 所有的耐久根、事件重放、Owner 隔离读取、确定性 Retention、真实认证模式和唯一完成通知所有者。崩溃恢复可能看到事件领先投影，因此所有消费者都把 `runs` 当作 Cache，并由 Store 在发布运行状态前修复。

该集成放弃同一用户下透明多 OAuth 轮换、解析后的配额百分比、永久每 Run 原始日志和耐久导出包。需要多个 Google 身份的管理员使用外部隔离；需要配额详情的用户查看官方文本；Export 和原始进程诊断保持短生命周期。

验证包含真实 Storage/Session SQLite integrity、真实 JobsLocal 组合、value-free HTTP、Loader/HMR Dispose、幂等旧数据导入、临时 Export 清理，以及五类竞态各 1,000 次。完整 Web 产品启动仍依赖仓库 Client 构建产物，这不属于本包运行时决策。
