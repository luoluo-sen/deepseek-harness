# Agent Note: AGY headless 边界：经核实的一次性模式、决策处置与用量审计

Status: implemented

[English](2026-08-31-agy-headless-boundary.md) | 中文

## 问题

编排器当初是对着 AGY 0.6.x 时代的 stream-json 接口写的。对照本地 CLI 1.1.20（changelog 覆盖到 1.1.22）核实后，存在四个缺口：(1) 冷恢复时 CLI 报什么 conversation id 就采纳什么，resume 未命中时旧上下文被静默遗弃；(2) `decision-required` 是单向通知——问题能到达 Owner，但任何答复都无法送回 CLI，挂起的轮次只能靠超时或整个 Run 取消收场；(3) 官方 `result` 用量与 `subagent_info` 委派事件对审计链不可见（用量只存在于 display-only 的 `/usage` 文本里，子 Agent 坍缩进通用 diagnostic）；(4) 即使是 CLI 原生 `--print` 就能胜任的独立单轮子任务，也要付出持久会话的成本。

## 决策

**conversation 漂移 fail-closed。** 冷恢复后首个观察到的 conversation id 必须等于请求值，否则走既有的协议失败路径销毁会话（`agy-session.ts` 的 `verifyConversationId`）。后续轮次可自由采纳新 id——这是 resume 正确性校验，不是不可变性约束。

**决策经 `ctx.approval` 处置，拒绝是诚实的出口。** AGY 的 stream-json 输入协议没有应答事件（经 CLI help、changelog 与 1.1.12 "headless 自行决断" 的说明核实）。因此审批无法唤醒等待中的轮次，它裁决的是 Run 的命运：`allowed-once` 将问题 Steer 给 Owner 并保活 Run；`rejected`、`cancelled` 与 fail-closed 的 `unavailable` 都取消 Run。`unavailable` 取消而非暂缓，是因为无人批准即不得执行该动作——而被搁置的 AGY 轮次永远无人能应答。这复用了 DSH 审批缝的审计（Owner session 日志）与策略（`ask` 交互式、`never` 对 headless 确定性拒绝），不另造平行机制。终态 Run 的确认会丢弃残留决策（`dropDecisionsForRuns`），已完成的 Run 不会触发身后审批。

**用量与子 Agent 升为一等事件。** `result.usage` 解析为严格的 `usageTokens` 记录（输入/输出/思考/缓存命中/总计，全部校验为非负安全整数），以权威 `usage` 事件落盘并投影进 Run（`usageTokens` 列）。`subagent_info`/`subagent_update` 产出 `tool-start`/`subagent` 事件，关联 id（conversation id、log uri、name）由 `subagentPayload` 白名单保留——完整 payload 仍受 `persistToolPayloads` 门控。两者都只做展示/审计，遵守配额策略"绝不参与路由"的规则。

**Oneshot 是执行模式，不是另一个执行器。** `PreparedRun.executionMode`（`persistent` | `oneshot`，Config 默认值，可按请求与按工具调用覆盖）在 `OfficialAgyExecutor` 内部分支。Oneshot Run 派生一个 `--print --output-format stream-json` 进程，经同一个 `parseAgyLine` 流出同样的规范化事件，由 CLI 的终态 `result` 或退出码结算——无会话池、无 conversation 续接（`oneShotArgv` 刻意不带 `--conversation`）。Config 承载 `--add-dir` 白名单、可选的 `--json-schema`（CLI 对最终结果做 schema 校验——落在进程边界的校验，符合仓库的边界校验规则）与 `--print-timeout` 时限。

## 备选方案

暂缓决策（`unavailable` → 留队列）：否决——输入协议永远无法应答排队中的 AGY 轮次，暂缓把 fail-closed 状态变成带空闲进程的无界挂起。向 stdin 合成应答事件：否决——协议中不存在该事件，伪造会引入未定义的 CLI 行为与不可审计的偏差。从 `/usage` 文本解析用量：否决——配额策略禁止解析该文本用于展示以外，且 `result.usage` 才是权威。单独的 oneshot 执行器类：否决——两种模式共享 argv 解析、认证、解析器与 ledger，差异只在进程生命周期，`run.executionMode` 恰好表达的就是这个差异。

## 验证

26 文件 / 102 测试全绿（`pnpm vitest run packages/integration/antigravity-orchestrator`），包级 `tsc --noEmit` 干净，`gen-tool-catalog --check` 无漂移。新增覆盖：冷恢复不匹配销毁会话；匹配/后续 fork 的 id 采纳；四种审批结果各自的行为；用量解析含畸形拒绝；子 Agent 事件形状；one-shot argv 构造与空参数拒绝；one-shot 带用量事件的完成与非零退出失败。`verify-cordis-config` 的 acp profile 失败早于本次改动（干净 HEAD 上同样失败）。

## 影响

请求决策的 Run 现在在其 Owner session 日志里携带一对审批 ask/outcome，决策历史随会话可回放。使用审批策略 `never` 的 headless 部署会确定性取消需要决策的 Run，而不是挂死它们——失败模式从"空闲进程超时"变为即时、可审计的取消。Run 投影携带 `subagentCount` 与 `usageTokens`；两个字段都有默认值（0 与缺省），存量持久化行回放不变。公开 Run DTO 与 Owner digest 都展示这两个字段。`executionMode` 是 `PreparedRun` 的新必填字段，树外的 `RunManager.prepare` 调用方必须传入（树内调用经 Config 默认）。`--add-dir` 白名单保持由 Config 声明；按请求扩展目录需要针对该边界的独立安全评审。
