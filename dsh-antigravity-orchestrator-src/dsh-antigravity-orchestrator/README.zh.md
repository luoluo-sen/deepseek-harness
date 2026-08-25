# dsh-antigravity-orchestrator

面向 DeepSeek Harness 的 **官方 AGY CLI 编排插件**：提供原生 `SubagentProvider`、模型可调用工具、多账号 Profile、页面内 Google OAuth 登录、账号轮换、官方模型配额观察、标准代理环境、实时运行监督、本地 Web 控制台和全量日志导出。

> 目标版本：DeepSeek Harness `0.1.1-rc.2`、Cordis `4.0.1`、Node.js `^22.19.0 || >=24.0.0`。

## 核心边界

本插件只执行本机安装的官方 `agy` CLI：

```text
DeepSeek Harness
       │
       ├── ctx.subagents / antigravity_run
       │
       ▼
DSH managed subprocess
       │
       ▼
official agy CLI
       │
       ├── Google/AGY 官方浏览器 OAuth
       ├── 官方模型、工具和权限引擎
       ├── 项目文件 / 命令 / 测试
       └── stream-json 输入与运行事件
```

它**不包含**：

- Antigravity 私有/未公开 HTTP API；
- 模型反向代理；
- 消费者 OAuth Client ID、Token 抓取或 Token 搬运；
- 设备指纹修改；
- 收到 429/额度错误后的自动换号、重试或规避；
- 自动修改自身源代码。

任务通过官方 `--input-format stream-json` 协议写入 AGY 标准输入，而不是放在命令行参数中；这避免 Prompt 出现在系统进程列表。标准输出使用官方 `--output-format stream-json` 事件流。

## 功能

### 页面内官方浏览器登录

控制台点击“浏览器登录”后，插件通过 DSH `spawnTerminal()` 启动官方交互式 `agy`，并自动完成登录方式选择：

- 默认自动选择 `Google OAuth`，不需要另开终端或手动按方向键；
- 官方 CLI 输出的授权 URL 会在页面中变成可点击链接；
- 浏览器返回授权码后，把授权码或完整回调 URL 粘贴到同一个页面，页面会自动提交给当前 CLI 登录进程；
- 首次登录出现官方“是否信任工作区”提示时，页面会自动确认默认的“信任此文件夹”选项；
- `/auth/callback` 支持把带 `code` 参数的完整回调 URL 直接回传到当前登录会话；
- 登录完成后可在控制台停止该终端，或者在 TUI 中输入 `/exit`；
- OAuth 登录和模型请求仍由 AGY 负责。为显示官方配额，插件只在内存中读取 AGY 已保存的当前 access token，调用官方 Cloud Code 配额接口；不会把 access/refresh token 写入插件状态或返回给页面/主 Agent。

### 多账号 Profile 与轮询

每个 Profile 可以配置：

- `command`、CLI 包装器参数；
- 独立 `HOME` / `USERPROFILE` / XDG 配置目录；
- HTTP/SOCKS 代理 URL；
- 额外环境变量；
- 默认 AGY model / effort / agent；
- 登录参数和额外运行参数；
- `agy models` / `agy agents` 探测结果。

调度模式：

- `manual`：固定默认账号，或者每次调用显式指定；
- `round-robin`：每个**新任务启动前**在健康账号中轮询一次；没有健康账号时回退到所有启用账号。
- `least-recently-used`：选择最久未使用的启用账号。

一个运行一旦选择账号，全生命周期保持不变。检测到配额/限流后，该运行直接失败并报告，不会透明切换账号。

账号参数不能覆盖插件拥有的 `--input-format`、`--output-format`、`--conversation`、`--model`、`--sandbox` 或 `--dangerously-skip-permissions` 等关键标志；凭据形参数也会被拒绝。秘密应放入受保护的 `env` 字段或包装器自身的安全配置。插件同时拒绝 `GOOGLE_GEMINI_BASE_URL`，不会配置自定义模型端点。

### DSH 父权限继承

父 Agent 委派 AGY 时，插件在 `RunManager.prepare()` 的第一次 `await` 之前同步捕获：

```text
ctx.sandboxPolicy.resolve({ session: parentAgent.session })
ctx.approval.overrideOf(parentAgent.session) ?? ctx.approval.config.policy
```

这份不可变快照是唯一权限事实源：

| DSH 有效模式 | AGY 启动参数 | 结果 |
|---|---|---|
| `danger-full-access` | 不传 `--sandbox`，只传一次 `--dangerously-skip-permissions` | AGY 必须回显 `always-proceed` |
| `workspace-write` | 只传一次 `--sandbox`，不传 bypass | AGY 必须回显受限模式 |
| `read-only` | 不创建进程，返回 `AGY_DSH_READ_ONLY_UNSUPPORTED` | fail closed |

父权限之后的切换不会影响已运行的任务或持久 Session；取消并重新委派后才会取得新快照。摘要和控制台只展示安全权限事实，不保存凭据或未经脱敏的敏感命令参数。无父 Agent 的控制台/管理调用使用 `parentlessPermissionMode` fallback。

> 重要：AGY 官方认证使用操作系统原生安全钥匙串。改变 `HOME` 可以隔离普通配置文件，但不保证隔离系统钥匙串。需要可靠的多账号隔离时，请使用不同操作系统用户，或者给每个 Profile 配置你自己维护的包装器命令。

### 中国大陆代理环境

Profile 的代理 URL 会注入：

```text
HTTP_PROXY HTTPS_PROXY ALL_PROXY
http_proxy https_proxy all_proxy
```

并保留/建立 `NO_PROXY` 与 `no_proxy` 的本地回环例外。可填写：

```text
http://127.0.0.1:7890
http://user:password@proxy.example:8080
socks5://127.0.0.1:1080
```

部署可以通过 `defaultProxy` 为所有账号设置全局默认代理；账号显式填写的代理优先级更高。本机 FlClash 的 mixed-port 示例：

```yaml
defaultProxy: 'http://127.0.0.1:7890'
```

登录、`agy models`/`agy agents` 探测和后台任务都会使用同一套代理变量。

最终支持哪些代理协议，由官方 AGY CLI 及其网络实现决定。本插件不转发或解包模型请求。

### 代理 IP 管理

Web 控制台的“代理 IP”标签页维护插件自己的代理池，不依赖 FlClash。可以添加 SOCKS5/HTTP 节点、检测 TCP 可达性、设为默认节点，或在账号编辑中把账号绑定到某个池节点。登录、模型探测和任务启动都会使用账号绑定的节点；密码只写入插件状态文件，接口只返回 `passwordConfigured`。

### 官方模型配额

账号卡片的“刷新配额”会通过该账号的有效代理，依次调用官方 `loadCodeAssist`、`fetchAvailableModels` 和 `retrieveUserQuotaSummary` 接口。页面展示模型剩余百分比与重置时间；完整观察值也会通过 `antigravity_accounts` 和 `antigravity_quota` 提供给主 Agent。配额读取失败会保留明确的 `auth-required`/`error` 状态，不会把失败伪装成 0%，也不会触发自动换号。

### Token 与 TPS 遥测

插件在 AGY `stream-json` 边界读取每个已完成 `agent_response` 的 `usage` 与 `duration_seconds`，按 conversation/step 去重后实时累计输入、输出、Thinking、Cache Read、模型调用次数和模型活跃时间。最终 `result.usage` 是总量权威值，步骤累计用于运行中展示、逐调用序列和对账。

控制台概览展示 24 小时聚合，运行详情展示单次 Token、平均输出 TPS、非 Thinking 输出 TPS、端到端吞吐、P50/P90 与最近模型调用序列。`antigravity_status` 返回同一份实时/最终 `metrics`，`antigravity_usage` 支持按时间窗口、账号和模型汇总。

TPS 是 `AGY output_tokens / AGY agent_response duration_seconds` 的派生平均值，不声称是服务端纯解码速度；AGY 未报告 usage 的旧运行显示 unavailable，不会伪装成 0。Cache Read 独立展示，不重复加进 AGY `total_tokens`。

### 主 Agent 监督

`antigravity_run` 默认后台运行，返回 `runId`。主 Agent 可以：

- `antigravity_status`：查看状态、账号、模型、步骤、Token、TPS 和最终结果；
- `antigravity_usage`：按时间窗口、账号和模型聚合保留运行的 Token/TPS；
- `antigravity_logs`：读取有界、脱敏的实时事件；
- `antigravity_cancel`：取消并等待完整进程树退出；
- `antigravity_export`：导出原始 AGY NDJSON、stderr、Prompt、元数据和最终结果。

监督模式：

- `off`：不注入父 Agent；
- `errors`：仅错误与结束；
- `milestones`：每 N 个已完成工具步骤报告一次；
- `verbose`：每个工具步骤报告。

RunManager 的规范化 append-only RunLedger 是唯一运行事实源。挂载 DSH Jobs 时，后台运行同时返回 `runId` 与一对一 `jobId`，完成通知和 `job_output(wait=true)` 由 `tool-jobs` 负责；没有 Jobs 时使用插件 fallback broker。终态只投递一次：空闲父 Agent 使用有界 `followup()`，忙碌父 Agent 使用 `steer()`，唤醒预算耗尽后使用不唤醒的 `inject()`；真正领取用户消息后才重置预算。普通进度按时间/工具步数限流并替换旧 pending，不会打开模型轮次。`wake_parent` 仅保留为废弃兼容字段，不再决定终态正确性。

`antigravity_status(wait=true, since_event=...)` 是事件游标等待接口，不需要忙轮询。显式 `output_path` 会在启动前授权，AGY 通过有界 JSON Schema 返回 `artifact_content`，宿主验证后原子写入；失败但有响应或私有 artifact 时保持协议状态 `failed`，展示为 `failed-with-output`。

长驻多轮协议使用 `antigravity_session_start`、`antigravity_send`、`antigravity_session_status`、`antigravity_session_close` 与 `antigravity_cancel_turn`。同一 Session 同时只允许一个 Turn；Session、Conversation、Run、Job 四种 ID 分离，不能用一个 UUID 代替。

### 模型选择

主 Agent 可直接指定：

```json
{
  "task": "审查并修复认证模块，运行测试",
  "model": "gemini-3.7-flash-high",
  "effort": "high",
  "background": true,
  "supervision": "milestones",
  "output_path": "reports/auth-review.md"
}
```

后台结果会包含 `runId`、以及挂载 Jobs 时的 `jobId` 和初始 `eventSeq`。需要等待时使用 `antigravity_status` 的 `wait=true` 与 `since_event`，不要按固定时间轮询。

Web 控制台也能设置：

- 全局默认模型；
- 每账号默认模型；
- 每次运行的模型；
- effort 与 AGY agent。

点击“探测”会执行官方 `agy models` / `agy agents` 并填充模型候选。未知模型由 AGY 自己 fail-loud，不做静默回退。

## 安装

### 1. 安装官方 AGY CLI

按 Google Antigravity 官方文档安装，并确保：

```sh
agy --version
```

可以执行。

### 2. 安装预构建插件包

```sh
dsh plugin --profile web add ./dsh-antigravity-orchestrator-0.6.10.tgz
dsh --profile web
```

Bundle 会插入一个 ID 为 `antigravity-orchestrator` 的 Host 插件行。不要再用 `- insert:` 手工添加同一 ID，否则 Loader 会因重复 ID 拒绝启动。

### 3. 打开控制台

默认 Web Profile 地址通常为：

```text
http://127.0.0.1:3080/agy
```

真实端口以 DSH 启动输出为准。Headless Profile 没有 `webServer` 时，Provider 和模型工具仍可工作，只是不挂载控制台。

## 建议的 Profile 配置

安装 Bundle 后，在 `$DSH_HOME/profiles/web/cordis.patch.yml` 中按 ID 覆盖：

```yaml
- id: antigravity-orchestrator
  config:
    providerName: antigravity
    routePrefix: /agy
    defaultProxy: ''
    defaultRotationMode: round-robin
    defaultLoginMethod: google-oauth
    enableWeb: true

    # DSH 监听到非回环地址时强烈建议设置。
    adminToken: 'replace-with-a-long-random-token'
    rejectUnauthenticatedRemote: true

    # UI 发起的任务默认只能位于这些目录或 DSH 启动目录内。
    allowArbitraryCwd: false
    allowedRoots:
      - /path/to/projects

    # 仅用于没有父 Agent 的控制台/管理调用；父 Agent 委派始终继承 DSH 快照。
    parentlessPermissionMode: workspace-write
    enforceAgyPermissionEcho: true
    defaultSupervision: milestones
    defaultWakeParent: false  # 废弃兼容字段；终态投递始终由 Run/Job 所有权保证
    notifyEveryToolSteps: 5
    quotaTimeoutMs: 30000
    # quotaEndpointBase 留空时使用官方 Cloud Code endpoint；仅在受控 E2E 环境覆盖。
    printTimeout: 30m
    maxRunMs: 7200000
    disposeGraceMs: 5000
```

用户层 Patch 会替换该行的整个 `config`；Schema 会补回未填写字段的默认值，但已经偏离默认值的字段需要自行重述。

## 原生 SubagentProvider

插件注册：

```text
ctx.subagents provider = antigravity
```

如果你已有 `@deepseek-ai/dsh-tool-subagent`，可以把它绑定到该 Provider：

```yaml
- insert:
    - id: tool-subagent-antigravity
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: antigravity
        toolName: subagent_antigravity
        backgroundMode: one-shot
        maxDepth: provider-managed
```

该通用工具使用控制台里的账号/模型默认值。需要主 Agent **按调用选择模型或账号**时，使用本插件自带的 `antigravity_run`。

## 模型工具

| 工具 | 用途 |
|---|---|
| `antigravity_run` | 新建任务；按调用选择账号、模型、effort、agent、目录、监督模式和父 Agent 唤醒策略；权限继承父 DSH 快照 |
| `antigravity_followup` | 用 `conversation_id` 续接官方 AGY 对话 |
| `antigravity_status` | 查看一个运行或列出运行，包含实时/最终 Token、时延、TPS 和调用序列 |
| `antigravity_usage` | 按 24h/自定义时窗、账号或模型汇总保留运行的 Token 与派生吞吐 |
| `antigravity_logs` | 读取实时、脱敏的事件尾部 |
| `antigravity_cancel` | 终止完整 AGY 进程树 |
| `antigravity_accounts` | 列出账号、健康、模型目录、官方配额和代理配置状态；`refresh=true` 可刷新全部启用账号，不返回秘密 |
| `antigravity_quota` | 读取或刷新一个账号的官方模型剩余配额、重置时间和明确错误状态 |
| `antigravity_probe` | 执行官方 `agy models` / `agy agents` |
| `antigravity_login` | 启动官方交互登录终端 |
| `antigravity_export` | 生成完整 ZIP 日志包 |
| `antigravity_dashboard` | 返回控制台 URL |

## 日志

默认目录：

```text
$DSH_HOME/antigravity-orchestrator/
```

每个运行包括：

```text
runs/<run-id>/meta.json
runs/<run-id>/prompt.txt
runs/<run-id>/events.ndjson
runs/<run-id>/telemetry.ndjson
runs/<run-id>/stderr.log
runs/<run-id>/final.json
runs/<run-id>/antigravity-run-<run-id>.zip
```

`events.ndjson` 是 AGY stdout 的原始行；完整导出可能包含源码、命令、路径、工具参数/输出、Prompt、响应和秘密。分享给外部模型或人员前必须人工审查。

## 热插拔与“自我进化”

符合 Cordis 生命周期：

- Provider 注册由 `ctx.subagents.registerProvider()` 拥有；
- Tool 注册由当前 Fiber 拥有；
- Web 路由 disposer 进入 `ctx.effect()`；
- 登录终端和运行进程在插件卸载时终止并等待停稳；
- 状态格式带版本号，可加入迁移；
- 模型、账号、Prompt 前后缀、监督模式和父 Agent 唤醒策略可在控制台迭代。

这里的“自我进化”是配置、策略、状态迁移和模块版本的可迭代性，**不是运行时自行改写插件代码**。

## 权限建议

父 Agent 运行不再接受模型传入的 `sandbox` / `unsafe_skip_permissions` 参数，也不读取账号或仪表盘默认值；这些旧字段在 parentless/admin 的兼容边界只用于迁移，不能覆盖父快照。请通过 DSH 的 `sandbox/mode` 与 `approval/policy` 设置权限。`read-only` 会在 AGY 启动前明确拒绝，而不会被猜测成 AGY `--sandbox`。

## 验证状态

本包为预构建 ESM，无 `prepare`/`postinstall`，安装时不会执行源码构建脚本。交付验收以 `e2e/run.mjs` 黑盒端到端流程为准：它通过真实 DSH HTTP/PTY 边界验证自动 OAuth 选择、授权码 POST/GET 回调、登录后探测、健康账号轮换和代理环境；Playwright 还验证页面资源、授权链接和粘贴自动提交。`node --check` 只作为语法门槛，不替代端到端验收。

## 设计参考

- DeepSeek Harness 官方 `dsh-subagent-codex`：Provider/进程生命周期和 Bundle 分离；
- DeepSeek Harness 官方 `tool-bash`：结构化工具、沙箱、后台生命周期和 UI/模型结果分离；
- `ZEM17/dsh-subagent-agy`：社区 AGY 任务、续接、登录和日志需求；
- `umicorn07/dsh-subagent-agy`：轻量原生 `SubagentProvider` 方向；
- Google Antigravity 官方 CLI Headless、安装/鉴权和权限文档。

本实现重新分层编写，不依赖上述社区插件运行，也不包含其 OAuth/私有接口逻辑。
