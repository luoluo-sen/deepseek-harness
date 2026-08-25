/**
 * DSH-parent permission capture and AGY flag translation.
 *
 * This module intentionally contains no I/O and no DSH package imports so its
 * security properties can be unit-tested in isolation. The caller MUST invoke
 * captureParentPermission() synchronously before its first await.
 */

export const DSH_SANDBOX_MODES = Object.freeze([
  'read-only',
  'workspace-write',
  'danger-full-access',
])

export const AGY_PERMISSION_MODES = Object.freeze([
  'request-review',
  'proceed-in-sandbox',
  'strict',
  'always-proceed',
])

export class UnsupportedDelegatedPermissionError extends Error {
  constructor(message, code = 'AGY_DSH_PERMISSION_UNSUPPORTED') {
    super(message)
    this.name = 'UnsupportedDelegatedPermissionError'
    this.code = code
  }
}

function serviceFrom(ctx, parent, name) {
  return parent?.ctx?.get?.(name) ?? ctx?.get?.(name) ?? ctx?.[name]
}

function effectiveApprovalPolicy(service, session) {
  if (!service) return 'unavailable'
  return service.overrideOf?.(session) ?? service.config?.policy ?? 'ask'
}

/**
 * Capture the parent's current effective DSH policy.
 *
 * Call synchronously before the first await in the delegation path.
 */
export function captureParentPermission(ctx, parentAgent, now = () => new Date().toISOString()) {
  if (!parentAgent) return undefined
  if (!parentAgent.session) {
    throw new UnsupportedDelegatedPermissionError(
      'Parent-owned Antigravity delegation requires a DSH parent session',
      'AGY_DSH_PARENT_SESSION_UNAVAILABLE',
    )
  }

  const sandboxPolicy = serviceFrom(ctx, parentAgent, 'sandboxPolicy')
  if (!sandboxPolicy?.resolve) {
    throw new UnsupportedDelegatedPermissionError(
      'Antigravity delegation requires ctx.sandboxPolicy',
      'AGY_DSH_SANDBOX_POLICY_UNAVAILABLE',
    )
  }

  const policy = sandboxPolicy.resolve({ session: parentAgent.session })
  if (!DSH_SANDBOX_MODES.includes(policy?.mode)) {
    throw new UnsupportedDelegatedPermissionError(
      `Unknown DSH sandbox mode: ${String(policy?.mode)}`,
      'AGY_DSH_SANDBOX_MODE_INVALID',
    )
  }

  const approval = serviceFrom(ctx, parentAgent, 'approval')
  const snapshot = {
    source: 'dsh-parent-snapshot',
    dshSandboxMode: policy.mode,
    dshApprovalPolicy: effectiveApprovalPolicy(approval, parentAgent.session),
    workspaceRoot: String(policy.workspaceRoot ?? parentAgent.session.header?.cwd ?? ''),
    sessionId: String(policy.sessionId ?? parentAgent.session.id ?? parentAgent.session.header?.id ?? ''),
    capturedAt: now(),
  }

  return Object.freeze(snapshot)
}

/**
 * Reject legacy model/plugin booleans when a parent DSH policy exists.
 */
export function assertNoParentPermissionOverride(snapshot, legacy = {}) {
  if (!snapshot) return
  const suppliedSandbox = legacy.sandbox !== undefined
  const suppliedBypass = legacy.unsafeSkipPermissions !== undefined
  if (suppliedSandbox || suppliedBypass) {
    throw new UnsupportedDelegatedPermissionError(
      'Parent-owned Antigravity runs inherit DSH permissions; sandbox and unsafe_skip_permissions overrides are not accepted',
      'AGY_DSH_PERMISSION_OVERRIDE_REJECTED',
    )
  }
}

/**
 * Translate one immutable DSH snapshot into AGY process flags.
 *
 * read-only fails closed because AGY headless mode has no documented flag that
 * faithfully disables workspace writes.
 */
export function translateParentPermission(snapshot) {
  if (!snapshot) {
    throw new TypeError('translateParentPermission requires a DSH permission snapshot')
  }

  switch (snapshot.dshSandboxMode) {
    case 'danger-full-access':
      if (snapshot.dshApprovalPolicy !== 'never') {
        throw new UnsupportedDelegatedPermissionError(
          `The DSH danger-full-access mapping requires the standard approval policy "never", got ${String(snapshot.dshApprovalPolicy)}`,
          'AGY_DSH_CUSTOM_PERMISSION_UNSUPPORTED',
        )
      }
      return Object.freeze({
        ...snapshot,
        agySandbox: false,
        agySkipPermissions: true,
        expectedAgyPermissionMode: 'always-proceed',
      })

    case 'workspace-write':
      if (snapshot.dshApprovalPolicy !== 'ask') {
        throw new UnsupportedDelegatedPermissionError(
          `The DSH workspace-write mapping requires the standard approval policy "ask", got ${String(snapshot.dshApprovalPolicy)}`,
          'AGY_DSH_CUSTOM_PERMISSION_UNSUPPORTED',
        )
      }
      return Object.freeze({
        ...snapshot,
        agySandbox: true,
        agySkipPermissions: false,
        expectedAgyPermissionMode: 'request-review-or-proceed-in-sandbox-or-strict',
      })

    case 'read-only':
      throw new UnsupportedDelegatedPermissionError(
        'DSH read-only cannot be represented faithfully by the documented AGY headless flags; refusing to widen the child',
        'AGY_DSH_READ_ONLY_UNSUPPORTED',
      )

    default:
      throw new UnsupportedDelegatedPermissionError(
        `Unknown DSH sandbox mode: ${String(snapshot.dshSandboxMode)}`,
        'AGY_DSH_SANDBOX_MODE_INVALID',
      )
  }
}

/**
 * Parentless/admin fallback. This is deliberately separate from delegation.
 */
export function parentlessPermission(mode, workspaceRoot = '', now = () => new Date().toISOString()) {
  if (!['workspace-write', 'danger-full-access'].includes(mode)) {
    throw new UnsupportedDelegatedPermissionError(
      'parentlessPermission mode must be workspace-write or danger-full-access',
      'AGY_PARENTLESS_PERMISSION_INVALID',
    )
  }
  return translateParentPermission(Object.freeze({
    source: 'parentless-config',
    dshSandboxMode: mode,
    dshApprovalPolicy: mode === 'danger-full-access' ? 'never' : 'ask',
    workspaceRoot: String(workspaceRoot),
    sessionId: '',
    capturedAt: now(),
  }))
}

/**
 * Verify that AGY echoed an effective permission mode compatible with the
 * launch plan. The full-access promise is fail-closed.
 */
export function verifyAgyPermissionEcho(plan, initPayload) {
  const mode = initPayload?.permission_mode ?? initPayload?.init?.permission_mode
  if (mode !== undefined && !AGY_PERMISSION_MODES.includes(mode)) {
    throw new UnsupportedDelegatedPermissionError(
      `AGY reported an unknown permission mode: ${String(mode)}`,
      'AGY_PERMISSION_ECHO_INVALID',
    )
  }

  if (plan.dshSandboxMode === 'danger-full-access' && mode !== 'always-proceed') {
    throw new UnsupportedDelegatedPermissionError(
      `AGY Full access translation did not take effect; expected always-proceed, got ${String(mode)}`,
      'AGY_PERMISSION_ECHO_MISMATCH',
    )
  }

  if (plan.dshSandboxMode === 'workspace-write') {
    if (mode === 'always-proceed') {
      throw new UnsupportedDelegatedPermissionError(
        'AGY widened a workspace-write delegation to always-proceed',
        'AGY_PERMISSION_ECHO_WIDENED',
      )
    }
    if (!['request-review', 'proceed-in-sandbox', 'strict'].includes(mode)) {
      throw new UnsupportedDelegatedPermissionError(
        `AGY did not report a recognized confined permission mode; got ${String(mode)}`,
        'AGY_PERMISSION_ECHO_MISMATCH',
      )
    }
  }

  return Object.freeze({
    ...plan,
    agyPermissionMode: mode ?? null,
  })
}

/**
 * Append the exact owned AGY flags once.
 */
export function appendAgyPermissionFlags(argv, plan) {
  const next = [...argv]
  if (next.includes('--sandbox') || next.includes('--dangerously-skip-permissions')) {
    throw new UnsupportedDelegatedPermissionError(
      'AGY permission flags must be owned by the DSH permission translator',
      'AGY_PERMISSION_FLAG_DUPLICATE',
    )
  }
  if (plan.agySandbox) next.push('--sandbox')
  if (plan.agySkipPermissions) next.push('--dangerously-skip-permissions')
  return next
}
