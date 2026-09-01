import assert from 'node:assert/strict'
import test from 'node:test'

import {
  appendAgyPermissionFlags,
  assertNoParentPermissionOverride,
  captureParentPermission,
  parentlessPermission,
  translateParentPermission,
  verifyAgyPermissionEcho,
} from '../lib/dsh-permission-policy.js'

function parent(mode, approval = 'ask') {
  const session = {
    id: 'session-1',
    header: { cwd: '/work/project' },
    events: [],
  }
  const sandboxPolicy = {
    resolve({ session: input }) {
      assert.equal(input, session)
      return { mode, workspaceRoot: '/work/project', sessionId: 'session-1' }
    },
  }
  const approvalService = {
    config: { policy: approval },
    overrideOf() { return approval },
  }
  return {
    agent: {
      id: 'agent-1',
      session,
      ctx: {
        get(name) {
          if (name === 'sandboxPolicy') return sandboxPolicy
          if (name === 'approval') return approvalService
          return undefined
        },
      },
    },
    ctx: {},
  }
}

test('Full access maps to AGY always-proceed without AGY sandbox', () => {
  const { ctx, agent } = parent('danger-full-access', 'never')
  const snapshot = captureParentPermission(ctx, agent, () => '2026-08-23T00:00:00.000Z')
  const plan = translateParentPermission(snapshot)

  assert.equal(plan.dshSandboxMode, 'danger-full-access')
  assert.equal(plan.agySandbox, false)
  assert.equal(plan.agySkipPermissions, true)
  assert.equal(plan.expectedAgyPermissionMode, 'always-proceed')
  assert.deepEqual(
    appendAgyPermissionFlags(['agy', '--output-format', 'stream-json'], plan),
    ['agy', '--output-format', 'stream-json', '--dangerously-skip-permissions'],
  )
})

test('Workspace Write maps to AGY sandbox without permission bypass', () => {
  const { ctx, agent } = parent('workspace-write', 'ask')
  const plan = translateParentPermission(captureParentPermission(ctx, agent))

  assert.equal(plan.agySandbox, true)
  assert.equal(plan.agySkipPermissions, false)
  assert.deepEqual(
    appendAgyPermissionFlags(['agy'], plan),
    ['agy', '--sandbox'],
  )
})

test('Read Only fails closed instead of widening to AGY workspace writes', () => {
  const { ctx, agent } = parent('read-only', 'ask')
  const snapshot = captureParentPermission(ctx, agent)
  assert.throws(
    () => translateParentPermission(snapshot),
    error => error.code === 'AGY_DSH_READ_ONLY_UNSUPPORTED',
  )
})


test('Custom DSH knob tuples fail closed instead of being guessed', () => {
  const fullAsk = parent('danger-full-access', 'ask')
  assert.throws(
    () => translateParentPermission(captureParentPermission(fullAsk.ctx, fullAsk.agent)),
    error => error.code === 'AGY_DSH_CUSTOM_PERMISSION_UNSUPPORTED',
  )

  const workspaceNever = parent('workspace-write', 'never')
  assert.throws(
    () => translateParentPermission(captureParentPermission(workspaceNever.ctx, workspaceNever.agent)),
    error => error.code === 'AGY_DSH_CUSTOM_PERMISSION_UNSUPPORTED',
  )
})

test('Parent-owned legacy permission overrides are rejected', () => {
  const { ctx, agent } = parent('workspace-write')
  const snapshot = captureParentPermission(ctx, agent)
  assert.throws(
    () => assertNoParentPermissionOverride(snapshot, { sandbox: false }),
    error => error.code === 'AGY_DSH_PERMISSION_OVERRIDE_REJECTED',
  )
  assert.throws(
    () => assertNoParentPermissionOverride(snapshot, { unsafeSkipPermissions: true }),
    error => error.code === 'AGY_DSH_PERMISSION_OVERRIDE_REJECTED',
  )
})

test('Permission snapshot is immutable and captures session identity', () => {
  const { ctx, agent } = parent('danger-full-access', 'never')
  const snapshot = captureParentPermission(ctx, agent)
  assert.ok(Object.isFrozen(snapshot))
  assert.equal(snapshot.workspaceRoot, '/work/project')
  assert.equal(snapshot.sessionId, 'session-1')
  assert.equal(snapshot.dshApprovalPolicy, 'never')
  assert.throws(() => { snapshot.dshSandboxMode = 'read-only' }, TypeError)
})

test('Full access requires AGY to echo always-proceed', () => {
  const { ctx, agent } = parent('danger-full-access', 'never')
  const plan = translateParentPermission(captureParentPermission(ctx, agent))
  const verified = verifyAgyPermissionEcho(plan, { init: { permission_mode: 'always-proceed' } })
  assert.equal(verified.agyPermissionMode, 'always-proceed')

  assert.throws(
    () => verifyAgyPermissionEcho(plan, { init: { permission_mode: 'request-review' } }),
    error => error.code === 'AGY_PERMISSION_ECHO_MISMATCH',
  )
})

test('Workspace Write refuses an AGY always-proceed widening', () => {
  const { ctx, agent } = parent('workspace-write', 'ask')
  const plan = translateParentPermission(captureParentPermission(ctx, agent))
  assert.throws(
    () => verifyAgyPermissionEcho(plan, { permission_mode: 'always-proceed' }),
    error => error.code === 'AGY_PERMISSION_ECHO_WIDENED',
  )
  assert.equal(
    verifyAgyPermissionEcho(plan, { permission_mode: 'request-review' }).agyPermissionMode,
    'request-review',
  )
})

test('Parentless fallback is explicit and separate from delegation', () => {
  const full = parentlessPermission('danger-full-access', '/admin/work')
  assert.equal(full.source, 'parentless-config')
  assert.equal(full.agySkipPermissions, true)

  const workspace = parentlessPermission('workspace-write', '/admin/work')
  assert.equal(workspace.agySandbox, true)

  assert.throws(
    () => parentlessPermission('read-only'),
    error => error.code === 'AGY_PARENTLESS_PERMISSION_INVALID',
  )
})

test('Translator owns permission flags and rejects duplicates', () => {
  const { ctx, agent } = parent('workspace-write', 'ask')
  const plan = translateParentPermission(captureParentPermission(ctx, agent))
  assert.throws(
    () => appendAgyPermissionFlags(['agy', '--sandbox'], plan),
    error => error.code === 'AGY_PERMISSION_FLAG_DUPLICATE',
  )
})
