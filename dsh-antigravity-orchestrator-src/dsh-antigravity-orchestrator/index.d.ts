import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'

export declare const name = "antigravity-orchestrator"
export declare const inject: readonly ["subagents", "subprocess", "tools", "agents", "sandboxPolicy", "approval"]

export interface Config {
  providerName?: string
  stateDir?: string
  routePrefix?: string
  defaultProxy?: string
  defaultRotationMode?: "manual" | "round-robin" | "least-recently-used"
  defaultLoginMethod?: "google-oauth" | "google-cloud-project"
  enableWeb?: boolean
  adminToken?: string
  rejectUnauthenticatedRemote?: boolean
  allowArbitraryCwd?: boolean
  allowedRoots?: string[]
  /** @deprecated Only used by parentless/admin compatibility callers. */
  allowUnsafeSkipPermissions?: boolean
  maxRunMs?: number
  watchdogMarginMs?: number
  disposeGraceMs?: number
  loginGraceMs?: number
  probeTimeoutMs?: number
  quotaTimeoutMs?: number
  quotaEndpointBase?: string
  maxEventMemory?: number
  stderrTailChars?: number
  loginOutputChars?: number
  defaultModel?: string
  defaultEffort?: "" | "low" | "medium" | "high"
  defaultAgent?: string
  /** @deprecated Use parentlessPermissionMode. Parent-owned runs ignore this field. */
  defaultSandbox?: boolean
  parentlessPermissionMode?: "workspace-write" | "danger-full-access"
  enforceAgyPermissionEcho?: boolean
  readOnlyStrategy?: "reject"
  defaultSupervision?: "off" | "errors" | "milestones" | "verbose"
  defaultWakeParent?: boolean
  notifyEveryToolSteps?: number
  minProgressIntervalMs?: number
  minProgressToolSteps?: number
  maxConsecutiveWakes?: number
  runCheckpointIntervalMs?: number
  maxStatusWaitMs?: number
  parentDigestMaxChars?: number
  injectParentDigest?: boolean
  sessionIdleTimeoutMs?: number
  printTimeout?: string
  taskPreamble?: string
  taskSuffix?: string
  persistPrompts?: boolean
}

export declare const Config: Schema<Config>
export declare function apply(ctx: Context, config?: Config): Promise<void>
