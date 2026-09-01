# @deepseek-ai/dsh-antigravity-orchestrator

[English](README.md) | 中文

面向 DeepSeek Harness 的官方 Antigravity CLI 集成。

## 责任边界

- DSH 在 `antigravity_orchestrator` Storage Domain v1 中保存归一化运行事件和可重建的运行快照。
- DSH Jobs 负责后台生命周期、取消、输出读取和终态完成通知。
- Google OAuth 与操作系统密钥环由官方 `agy` 负责；插件不读取令牌文件。
- `gemini-api-key` 账号只保存 DSH `CredentialRef`，密钥仅在一次子进程启动时进入环境。
- `external-worker` 账号保存可信启动器引用，不保存目录或凭据。

## 持久化布局

Profile 将该领域路由到 `$DSH_HOME/storage.sqlite3`，并将 DSH SessionPersistence 路由到 `$DSH_HOME/sessions/` 下的每会话 JSONL 日志。插件不解析这两个路径，也不创建自己的持久目录。

表为 `accounts`、`settings`、`runs`、`run_events`、`agy_sessions` 和 `artifacts`。`run_events` 是事实源；写入先持久化事件再更新快照，启动时通过重放修复分裂写入。

## 配额

`quotaMode` 默认 `disabled`。可选 `cli-text` 只运行独立官方 `/usage` 命令供管理员查看；文本不会参与路由、账号健康或认证判断。

官方 `result` 事件携带的每轮 token 用量（`usageTokens`：输入/输出/思考/缓存命中/总计）以权威 `usage` 事件落盘并累计进 Run 投影。用量只做记账展示，绝不参与路由、健康或认证判断。

## 执行模式

`executionMode` 按部署（及按请求）选择 `persistent` 或 `oneshot`。Persistent Run 按 owner/account 复用一个 stream-json 进程，支持通过官方 conversation id 多轮续接；冷恢复时若 CLI 报告了不同的 conversation id，将销毁 Session 而非静默采纳新 id。Oneshot Run 执行单次官方 `--print` 轮次后随结果退出：不续接任何上下文，是独立、边界清晰子任务的低成本模式。Oneshot 支持配置声明的 `--add-dir` 工作区白名单、在进程边界校验最终结果的 `--json-schema`，以及 `--print-timeout` 时长上限。

## Jobs 与 Session

Run 准备阶段不启动进程。Jobs Producer 先完成 Preflight，再启动已准备的 Run 并关联 JobId。普通进度合并为一个 Snapshot，`decision-required` 立即 Steer Owner，终态只由 Jobs 投递一次。

Persistent stream-json Session 同时只允许一个 Prompt，且每轮恰好一个 Result。协议错误、取消或进程退出后销毁 Session；冷恢复使用官方 conversation id。

## 决策

AGY 的 stream-json 输入协议没有应答事件，因此审批无法唤醒等待中的轮次。待决 Decision 经 DSH 审批缝（`ctx.approval`，fail-closed，审计写入 Owner Session 日志）处理：`allowed-once` 将问题 Steer 给 Owner 并保活 Run；其余任何结果——包括 fail-closed 的 `unavailable`——都会取消 Run，因为无人批准即不得执行该动作。

## 导出与迁移

导出从 Store 动态生成到 OS 临时 ZIP，交付成功或超时后删除；内容是脱敏事件和引用，不包含凭据或永久 Run 目录。

`tools/legacy_transform.py` 只读源目录，删除凭据字段、HOME 和环境映射。`importLegacyBundle()` 幂等且拒绝冲突。只有显式、校验过的归档操作会将旧目录重命名为 `.legacy-readonly.<timestamp>` 备份，不会自动删除。

## Web 控制面

Web Profile 加载本包的 Client Bundle 后，设置面板会出现 `AGY` 入口。选择该入口会保留浏览器历史，并打开 `routePrefix` 配置的同源控制面路径；移除或停用本包时入口随之消失。控制面保持为完整页面，不会以 iframe 嵌入设置面板。

## 配置

在已经提供 `storage`、`storage-domain`、`credentials`、`subprocess`、`jobs` 以及按 Owner 挂载的 `tool-jobs` Controller 的 Profile 中使用 `cordis.patch.yml`。

## Model Experience

### 委派工具与完成通知

#### What the model sees

模型看到 `antigravity_run`、`antigravity_status` 和 `antigravity_cancel` Schema。后台启动返回归属 RunId 与 JobId；DSH Jobs 随后提供一次包含状态、错误、部分输出、Artifact 和建议操作的终态通知。父级 pre-step 上下文包含一份有界语义 Run Snapshot，`decision-required` 则作为立即 Steering 消息到达。

#### Token effect

每次请求包含三个工具 Schema。活动 Run 或未观察终态 Run 增加最多 4,000 字符的有界 Snapshot；只有 event sequence 变化时不会重复注入。后台 Run 增加一次 Jobs 终态通知，普通 Progress 不增加独立模型轮次。

#### KV Cache effect

稳定工具 Schema 位于可复用请求前缀。Run Snapshot 和完成通知作为只追加后缀；语义 Fingerprint 防止仅 diagnostic event 变化再次使后缀失效。

## Known Limitations and Deferred Work

- **每个 OS 用户一个 Google 身份** — `keyring-single` 无法在同一密钥环中轮换多个 Google OAuth 身份；需要此隔离时使用独立用户、容器或 `external-worker` 启动器。
- **External-worker 在启动器接入前会 fail-closed** — 账号模式会记录并展示可信 `workerRef`，但本包不会臆造本地或远程 Worker Transport；运行会明确拒绝，不会悄悄启动本地 `agy`。
- **配额不可用于机器路由** — `cli-text` 是管理员显示文本，不提供稳定百分比或路由分数。
- **控制面认证是显式的** — 静态页面可加载；配置 `adminToken` 后 API/Export Route 要求 `x-agy-admin-token`。可在仅当前浏览器会话的设置字段中输入，或由可信反向代理注入。
- **完整 Web 产品启动依赖 Client Artifact** — 本包 HTTP Route 和静态控制台已直接测试，但仓库 Web Profile 还需要单独构建 DSH Client Bundle。
- **Export 不含原始 Tool Payload** — Export 包含归一化事件和父 Session 摘要；未来的全 Payload Export 需要独立的管理员授权与风险披露设计。
